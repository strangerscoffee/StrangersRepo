import { signToken, readToken } from "./auth";
import { crmDisabled, crmEnabledSince, crmFeatureSQL, crmFeaturesEnabled, getCrmFeatures, requireCrmFeatures } from "./crmFeatures";
import { crmContactHeld } from "./crmFollowups";
import { crmOccasions, renderCrmMessage, type CrmMessageContext } from "./crmMessages";
import { verifyCrmCandidate } from "./crmTriggers";
import { audit } from "./audit";
import { recipientSuppressed } from "./email/delivery";
import { sendOutcome } from "./email/send";
import { FONT, colours, esc } from "./email/blocks";
import { ApiError, invalid, json, readBytes, readJson, type Env } from "./http";
import { siteOrigins } from "./staging";
import {
  canonicalDestination, consentFor, crmSender, DAY, deliveryActive, deliveryChannel, deliveryChannels,
  deliveryConfigured, deliveryFlags, deliveryIdentity, deliveryIsCurrent, deliveryNotFound, deliveryOccasion,
  deliveryProfile, deliveryUnavailable, destinationsFor, sha256, SNAPSHOT_MAX_AGE, unsubscribeHost,
  type Actor, type DeliveryChannel, type Identity, type Outbox, type Profile, type Purpose,
} from "./crmDeliveryModel";
export { CRM_DELIVERY_SCHEMA } from "./crmDeliveryModel";

const TOKEN_PREFIX = "crm-marketing-opt-out:v1:";
const REVIEW_PREFIX = "crm-delivery-review:v1:";
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const REQUEST_KEY = /^[A-Za-z0-9_.:-]{12,128}$/;
const EVENT_KEY = /^[A-Za-z0-9_.:-]{1,160}$/;
const MESSAGE_MAX = { email: 6000, sms: 640, rcs: 1600, whatsapp: 1600, push: 220 };
const SECONDS_30 = 30_000;
const LEASE = 2 * 60_000;
const MAX_RETRIES = 5;
const SAFE_REPLAY = 23 * 3600_000;
const MAX_QUEUE_AGE = 7 * DAY;
const MAX_OUTBOX_ROWS = 5000;
const MAX_ACTIVE_ROWS = 300;
const nowMs = () => Date.now();
const recordIdentity = (row: Outbox): Identity => ({ source: row.source, externalId: row.external_id });
const providerKey = (id: string) => "strangers-crm:" + id;
const MESSAGING = "https://crm-messaging.internal";
const SOURCE_SNAPSHOT_EPOCH = `(SELECT COALESCE(MAX(changed_at),0) FROM crm_features WHERE id IN ('workspace','sources.' || s.id))`;
const CAMPAIGN_FLAGS = ["campaigns", "segments", "drafts"];
const campaignOf = (requestKey: string) => requestKey.startsWith("campaign:") ? requestKey.slice("campaign:".length) : null;
const exactFields = (body: unknown, fields: string[]): body is Record<string, unknown> =>
  !!body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every(key => fields.includes(key));
const hasControl = (value: string) => /[\u0000-\u001f\u007f]/.test(value);
const malformedText = (value: string) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

type MessagingCapabilities = Partial<Record<DeliveryChannel, string[]>>;
const supportedOccasions = (channel: DeliveryChannel) => crmOccasions.filter(occasion => occasion.channels.includes(channel)).map(occasion => occasion.id);

async function messagingCapabilities(env: Env): Promise<MessagingCapabilities> {
  if (!env.CRM_MESSAGING) return {};
  try {
    const response = await env.CRM_MESSAGING.fetch(MESSAGING + "/v1/capabilities", {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {};
    }
    const data = JSON.parse(new TextDecoder().decode(await readBytes(response, 2048, "Provider response was too large.")));
    const capabilities: MessagingCapabilities = {};
    for (const { id } of deliveryChannels) {
      const configured = data?.occasions?.[id];
      if (id !== "email" && data?.channels?.[id] === true && Array.isArray(configured)) {
        capabilities[id] = supportedOccasions(id).filter(occasion => configured.includes(occasion));
      }
    }
    return capabilities;
  } catch { return {}; }
}

async function channelAvailable(env: Env, channel: DeliveryChannel, occasion: string) {
  return deliveryConfigured(env, channel) && (channel === "email" || (await messagingCapabilities(env))[channel]?.includes(occasion) === true);
}

async function form(req: Request, fields: string[], max = 4096) {
  const data = await readJson<unknown>(req, max);
  if (!exactFields(data, fields)) throw invalid("Check the CRM delivery fields.");
  return data;
}

function text(value: unknown, label: string, max: number, min = 1, multiline = false) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max ||
      (multiline ? malformedText(value) : hasControl(value))) throw invalid(`Check the ${label}.`);
  return value.trim();
}

function safeDestination(channel: DeliveryChannel, value: unknown) {
  const destination = canonicalDestination(channel, value);
  if (channel !== "email" || !destination) return destination;
  const domain = destination.split("@").at(-1)!;
  return /(?:^|\.)(?:example|invalid|test|localhost|local)$/.test(domain) ||
    /(?:^|\.)example\.(?:com|net|org)$/.test(domain) ? null : destination;
}

async function foundProfile(env: Env, identity: Identity) {
  const profile = await deliveryProfile(env, identity);
  if (!profile) throw deliveryNotFound();
  return profile;
}

const sourceEnabledSince = (env: Env, { source }: Identity) => crmEnabledSince(env, "workspace", `sources.${source}`);

async function checkActive(env: Env, profile: Profile) {
  const epoch = await sourceEnabledSince(env, profile);
  if (epoch === null) throw crmDisabled();
  const reason = deliveryActive(profile, nowMs(), epoch);
  if (reason) throw deliveryUnavailable(reason);
}

function checkOccasionSource(identity: Identity, occasion: { group: string }) {
  if ((occasion.group === "Wholesale care" && identity.source !== "wholesale") ||
      (occasion.group === "Retail marketing" && identity.source !== "consumer")) {
    throw deliveryUnavailable("This occasion does not apply to the contact’s source.");
  }
}

async function contactAccess(env: Env, identity: Identity, locationId?: string) {
  return crmContactHeld(env, identity.source, "live", identity.externalId, locationId);
}

async function verifyContact(req: Request, env: Env, identity: Identity, actor: Actor) {
  const data = await form(req, ["channel", "destination", "evidence", "confirmed"], 8192);
  const channel = deliveryChannel(data.channel);
  const flags = deliveryFlags(identity, channel);
  await requireCrmFeatures(env, ...flags);
  if (data.confirmed !== true) throw invalid("Confirm how this destination was verified.");
  const evidence = text(data.evidence, "verification evidence", 500, 8);
  const destination = safeDestination(channel, data.destination);
  if (!destination) throw invalid("Use a verified address for this channel.");
  const profile = await foundProfile(env, identity);
  await checkActive(env, profile);
  if (channel === "email" && destination !== safeDestination("email", profile.email)) {
    throw deliveryUnavailable("The verified email must match this contact’s current source email.");
  }
  const at = nowMs(), hash = await sha256(channel + "\n" + destination);
  const [saved] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO crm_delivery_contacts(source,external_id,channel,destination,destination_hash,revision,verified_at,verified_by,evidence)
      SELECT ?,?,?,?,?,?,?,?,? WHERE ${crmFeatureSQL(...flags)}
      ON CONFLICT(source,external_id,channel) DO UPDATE SET destination=excluded.destination,
      destination_hash=excluded.destination_hash,revision=excluded.revision,verified_at=excluded.verified_at,
      verified_by=excluded.verified_by,evidence=excluded.evidence`)
      .bind(identity.source, identity.externalId, channel, destination, hash, crypto.randomUUID(), at, actor.id, evidence),
    env.DB.prepare("INSERT INTO audit_log(at,kind,actor,text) SELECT ?,'crm',?,'Verified a CRM delivery destination' WHERE changes()=1")
      .bind(at, actor.name),
  ]);
  if (!saved.meta.changes) throw deliveryUnavailable("The channel was disabled before the destination was saved.");
  return json({ channel, destination: displayDestination(channel, destination), verifiedAt: at });
}

function displayDestination(channel: DeliveryChannel, destination: string) {
  return channel === "push" ? "Registered device • " + destination.slice(-4) : destination;
}

async function recordConsent(req: Request, env: Env, identity: Identity, actor: Actor) {
  const data = await form(req, ["channel", "occasion", "granted", "evidence", "confirmed"]);
  const channel = deliveryChannel(data.channel), occasion = deliveryOccasion(channel, data.occasion);
  checkOccasionSource(identity, occasion);
  if (!occasion.marketing || typeof data.granted !== "boolean" || data.confirmed !== true) {
    throw invalid("Confirm the customer's specific marketing preference.");
  }
  const evidence = text(data.evidence, "consent evidence", 500, 8);
  const flags = deliveryFlags(identity, channel, occasion.id);
  // A revoked preference can always be recorded from the protected Admin endpoint.
  if (data.granted) await requireCrmFeatures(env, ...flags);
  const profile = await foundProfile(env, identity);
  if (data.granted) await checkActive(env, profile);
  const destination = (await destinationsFor(env, identity)).find(row => row.channel === channel);
  if (!destination || (data.granted && (destination.opted_out || (channel === "email" && destination.destination !== safeDestination("email", profile.email))))) {
    throw deliveryUnavailable("Verify the destination and check its opt-out before recording marketing consent.");
  }
  const at = nowMs();
  const [saved] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO crm_delivery_consent(source,external_id,channel,occasion,destination_hash,granted,recorded_at,recorded_by,evidence)
      SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM crm_delivery_contacts WHERE source=? AND external_id=? AND channel=? AND revision=?)
        ${data.granted ? `AND ${crmFeatureSQL(...flags)} AND NOT EXISTS(SELECT 1 FROM crm_delivery_optouts WHERE channel=? AND destination_hash=?)` : ""}
      ON CONFLICT(source,external_id,channel,occasion) DO UPDATE SET destination_hash=excluded.destination_hash,
        granted=excluded.granted,recorded_at=excluded.recorded_at,recorded_by=excluded.recorded_by,evidence=excluded.evidence`)
      .bind(identity.source, identity.externalId, channel, occasion.id, destination.destination_hash, Number(data.granted), at, actor.id, evidence,
        identity.source, identity.externalId, channel, destination.revision, ...(data.granted ? [channel, destination.destination_hash] : [])),
    env.DB.prepare("INSERT INTO audit_log(at,kind,actor,text) SELECT ?,'crm',?,? WHERE changes()=1")
      .bind(at, actor.name, data.granted ? "Recorded scoped CRM marketing consent" : "Revoked scoped CRM marketing consent"),
  ]);
  if (!saved.meta.changes) throw deliveryUnavailable("The destination or its settings changed. Review the current preference.");
  return json({ channel, occasion: occasion.id, granted: data.granted });
}

async function qualifiedDestination(env: Env, profile: Profile, channel: DeliveryChannel, occasion: string, purpose: Purpose, locationId?: string) {
  await checkActive(env, profile);
  if (await contactAccess(env, profile, locationId)) throw deliveryUnavailable("This contact has an active outreach hold.");
  const destination = (await destinationsFor(env, profile)).find(row => row.channel === channel);
  if (!destination || safeDestination(channel, destination.destination) !== destination.destination ||
      (channel === "email" && destination.destination !== safeDestination("email", profile.email))) {
    throw deliveryUnavailable("Verify this contact’s current destination before sending.");
  }
  if (channel === "email" && await recipientSuppressed(env, destination.destination)) {
    throw deliveryUnavailable("Email delivery is suppressed for this destination.");
  }
  if (purpose === "marketing") {
    const consent = (await consentFor(env, profile)).find(row => row.channel === channel && row.occasion === occasion);
    if (destination.opted_out || !consent?.granted || consent.destination_hash !== destination.destination_hash) {
      throw deliveryUnavailable("This occasion needs current marketing consent for the verified destination.");
    }
  }
  return destination;
}

type Candidate = {
  customerId: string; channel: DeliveryChannel; occasion: string; eventKey: string; occurredAt: number;
  context?: CrmMessageContext; locationId?: string;
};
type Intent = {
  identity: Identity; channel: DeliveryChannel; occasion: string; purpose: Purpose; requestKey: string;
  subject?: string; body?: string; serviceReason?: string; candidate?: Candidate;
  expectedDestination?: { hash: string; revision: string };
  reviewToken?: string;
  reviewedAt?: number;
};

function officialContext(profile: Profile): CrmMessageContext {
  return profile.source === "consumer" ? {
    firstName: profile.name.trim().split(/\s+/)[0],
    links: { shop: siteOrigins.publicShop + "/", contact: siteOrigins.publicShop + "/contact" },
  } : {
    businessName: profile.name,
    links: { wholesaleAccount: siteOrigins.wholesale + "/", contact: siteOrigins.publicShop + "/contact" },
  };
}

async function message(env: Env, profile: Profile, intent: Intent, id: string | null, destinationHash: string) {
  const verified = officialContext(profile);
  const context: CrmMessageContext & { links: NonNullable<CrmMessageContext["links"]> } = {
    ...verified, ...intent.candidate?.context,
    ...(intent.subject ? { subject: intent.subject } : {}), ...(intent.body ? { body: intent.body } : {}),
    links: { ...verified.links, ...intent.candidate?.context?.links },
  };
  let unsubscribe: string | null = null;
  if (intent.purpose === "marketing") {
    const host = unsubscribeHost(env);
    if (!host) throw deliveryUnavailable("The unsubscribe host is not configured for marketing delivery.");
    const query = id ? "t=" + encodeURIComponent(await signToken(env, TOKEN_PREFIX, { c: intent.channel, h: destinationHash, j: id }))
      : "preview=1";
    unsubscribe = `https://${host}/crm/unsubscribe?${query}`;
    context.links.unsubscribe = unsubscribe;
  }
  const rendered = renderCrmMessage(intent.occasion, intent.channel, context);
  const { subject } = rendered;
  let plain = rendered.text;
  if (unsubscribe && intent.channel !== "push" && !plain.includes(unsubscribe)) plain += "\n\nUnsubscribe: " + unsubscribe;
  const html = rendered.html && unsubscribe && !rendered.html.includes(unsubscribe)
    ? rendered.html.replace("</body>", `<p><a href="${esc(unsubscribe)}">Unsubscribe</a></p></body>`)
    : rendered.html ?? null;
  if (!plain.trim() || plain.length > MESSAGE_MAX[intent.channel]) throw invalid("This message is too long for the selected channel.");
  return { subject, plain, html, unsubscribe };
}

async function reviewFingerprint(env: Env, profile: Profile, intent: Intent, destinationHash: string) {
  const rendered = await message(env, profile, intent, null, destinationHash);
  const fingerprint = await sha256(JSON.stringify([rendered.subject, rendered.plain, rendered.html]));
  return { ...rendered, fingerprint };
}

function reviewFields(intent: Intent, actor: Actor, hash: string, revision: string, fingerprint: string, flagsSince: number) {
  const { identity, channel, occasion } = intent;
  return [actor.id, identity.source, identity.externalId, channel, occasion, hash, revision, fingerprint, flagsSince];
}

const outboxFields = `id,channel,occasion,purpose,subject,state,created_at AS createdAt,sent_at AS sentAt,
  last_error AS lastError,attempts,uncertain`;
type PublicOutbox = { id: string; channel: DeliveryChannel; occasion: string; purpose: Purpose; subject: string; state: string;
  createdAt: number; sentAt: number | null; lastError: string | null; attempts: number; uncertain: number };

async function publicJob(env: Env, id: string) {
  return env.DB.prepare(`SELECT ${outboxFields} FROM crm_delivery_outbox WHERE id=?`).bind(id).first<PublicOutbox>();
}

function candidateFlags(intent: Intent) {
  return [...deliveryFlags(intent.identity, intent.channel, intent.occasion), ...(intent.candidate ? ["automations"] : []),
    ...(campaignOf(intent.requestKey) ? CAMPAIGN_FLAGS : [])];
}

function flagsForJob(row: Outbox) {
  return [...deliveryFlags(recordIdentity(row), row.channel, row.occasion), ...(row.event_key ? ["automations"] : []),
    ...(campaignOf(row.request_key) ? CAMPAIGN_FLAGS : [])];
}

async function requireCampaignMembership(env: Env, identity: Identity, requestKey: string) {
  const draftId = campaignOf(requestKey);
  if (draftId === null) return;
  const { crmDraftIncludes } = await import("./crmCampaigns");
  if (identity.source !== "consumer" || !ID.test(draftId) || !await crmDraftIncludes(env, draftId, identity.externalId)) {
    throw deliveryUnavailable("This contact is outside the reviewed campaign audience.");
  }
}

async function existingIntent(env: Env, intent: Intent, intentHash: string) {
  const { identity, requestKey, candidate } = intent;
  if (candidate) {
    return env.DB.prepare(`SELECT id FROM crm_delivery_outbox WHERE source=? AND external_id=? AND occasion=? AND event_key=?`)
      .bind(identity.source, identity.externalId, intent.occasion, candidate.eventKey).first<{ id: string }>();
  }
  const row = await env.DB.prepare("SELECT id,intent_hash FROM crm_delivery_outbox WHERE source=? AND external_id=? AND request_key=?")
    .bind(identity.source, identity.externalId, requestKey).first<{ id: string; intent_hash: string }>();
  if (row && row.intent_hash !== intentHash) throw deliveryUnavailable("This request key is already used for different message details.");
  const draftId = campaignOf(requestKey);
  if (row || !draftId) return row;
  return env.DB.prepare(`SELECT outbox_id AS id FROM crm_campaign_recipients WHERE draft_id=?
    AND (external_id=? OR destination_hash=?) LIMIT 1`)
    .bind(draftId, identity.externalId, intent.expectedDestination?.hash ?? null).first<{ id: string }>();
}

async function enqueue(env: Env, intent: Intent, actor: Actor) {
  const { identity, channel, occasion, purpose, requestKey, candidate } = intent;
  checkOccasionSource(identity, deliveryOccasion(channel, occasion));
  const flags = candidateFlags(intent);
  const enabledSince = await crmEnabledSince(env, ...flags);
  if (enabledSince === null) throw crmDisabled();
  if (intent.reviewedAt !== undefined && enabledSince > intent.reviewedAt) {
    throw deliveryUnavailable("The campaign settings changed. Review the recipients again.");
  }
  const intentHash = await sha256(JSON.stringify([channel, occasion, purpose, intent.subject, intent.body, intent.serviceReason]));
  const existing = await existingIntent(env, intent, intentHash);
  if (existing) return { id: existing.id, duplicate: true };
  await requireCampaignMembership(env, identity, requestKey);
  if (!await channelAvailable(env, channel, occasion)) throw deliveryUnavailable("Set up this channel’s provider before queueing a message for this occasion.");
  if (candidate) {
    if (candidate.occurredAt < enabledSince || !await verifyCrmCandidate(env, candidate)) {
      throw deliveryUnavailable("The qualifying event could not be confirmed for this contact.");
    }
  }
  const profile = await foundProfile(env, identity);
  const destination = await qualifiedDestination(env, profile, channel, occasion, purpose, candidate?.locationId);
  if (intent.expectedDestination && (destination.revision !== intent.expectedDestination.revision ||
      destination.destination_hash !== intent.expectedDestination.hash)) {
    throw deliveryUnavailable("The verified destination changed since the campaign review.");
  }
  if (intent.reviewToken !== undefined) {
    const review = await readToken(env, REVIEW_PREFIX, intent.reviewToken);
    const at = nowMs();
    if (!review || !Number.isSafeInteger(review.e) || review.e <= at || review.e > at + 10 * 60_000) {
      throw deliveryUnavailable("The review expired. Check the current copy and verified recipient again.");
    }
    const { fingerprint } = await reviewFingerprint(env, profile, intent, destination.destination_hash);
    const expected = reviewFields(intent, actor, destination.destination_hash, destination.revision, fingerprint, enabledSince);
    if (JSON.stringify(review.f) !== JSON.stringify(expected)) {
      throw deliveryUnavailable("The reviewed message or verified destination changed. Review it again.");
    }
  }
  const id = crypto.randomUUID(), at = nowMs();
  const content = await message(env, profile, intent, id, destination.destination_hash);
  const [insert] = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO crm_delivery_outbox(
        id,source,external_id,channel,occasion,purpose,request_key,intent_hash,event_key,event_at,destination_hash,contact_revision,location_id,
        subject,text,html,unsubscribe,service_reason,state,created_at,created_by,next_attempt_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?
      WHERE ${crmFeatureSQL(...flags)} AND NOT EXISTS(SELECT 1 FROM crm_features WHERE changed_at>? AND id IN (SELECT value FROM json_each(?)))
        AND EXISTS(SELECT 1 FROM crm_sources s JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation
          WHERE p.source=? AND p.external_id=? AND s.mode='live' AND s.error IS NULL AND lower(p.status)='active'
            AND s.last_sync_at BETWEEN ? AND ? AND s.last_sync_at>${SOURCE_SNAPSHOT_EPOCH}
            ${channel === "email" ? "AND lower(trim(p.email))=?" : ""})
        AND EXISTS(SELECT 1 FROM crm_delivery_contacts WHERE source=? AND external_id=? AND channel=? AND revision=?)
        ${purpose === "marketing" ? `AND EXISTS(SELECT 1 FROM crm_delivery_consent WHERE source=? AND external_id=? AND channel=?
          AND occasion=? AND destination_hash=? AND granted=1)
          AND NOT EXISTS(SELECT 1 FROM crm_delivery_optouts WHERE channel=? AND destination_hash=?)` : ""}
        AND (SELECT COUNT(*) FROM crm_delivery_outbox)<${MAX_OUTBOX_ROWS}
        AND (SELECT COUNT(*) FROM crm_delivery_outbox WHERE state IN ('queued','sending','retry','paused'))<${MAX_ACTIVE_ROWS}`)
      .bind(id, identity.source, identity.externalId, channel, occasion, purpose, requestKey, intentHash, candidate?.eventKey ?? null,
        candidate?.occurredAt ?? null, destination.destination_hash, destination.revision, candidate?.locationId ?? null, content.subject,
        content.plain, content.html, content.unsubscribe, intent.serviceReason ?? null, at, actor.id, at, enabledSince, JSON.stringify(flags),
        identity.source, identity.externalId, at - SNAPSHOT_MAX_AGE, at, ...(channel === "email" ? [destination.destination] : []),
        identity.source, identity.externalId, channel, destination.revision, ...(purpose === "marketing" ?
          [identity.source, identity.externalId, channel, occasion, destination.destination_hash, channel, destination.destination_hash] : [])),
    env.DB.prepare("INSERT INTO audit_log(at,kind,actor,text) SELECT ?,'crm',?,'Queued a CRM message' WHERE changes()=1")
      .bind(at, actor.name),
  ]);
  if (insert.meta.changes) return { id, duplicate: false };
  const raced = await existingIntent(env, intent, intentHash);
  if (raced) return { id: raced.id, duplicate: true };
  throw deliveryUnavailable("The contact, permissions or queue capacity changed before saving. Review and try again.");
}

export async function enqueueCrmCandidate(env: Env, candidate: Candidate) {
  if (!EVENT_KEY.test(candidate.eventKey) || !Number.isSafeInteger(candidate.occurredAt) ||
      candidate.occurredAt > nowMs() || candidate.occurredAt < nowMs() - MAX_QUEUE_AGE) return { queued: false, reason: "Invalid event." };
  try {
    const identity = deliveryIdentity(candidate.customerId), channel = deliveryChannel(candidate.channel);
    const occasion = deliveryOccasion(channel, candidate.occasion);
    const requestKey = "event:" + await sha256(occasion.id + "\n" + candidate.eventKey);
    const result = await enqueue(env, { identity, channel, occasion: occasion.id, purpose: occasion.marketing ? "marketing" : "service", requestKey, candidate },
      { id: "system", name: "CRM automation" });
    return { queued: !result.duplicate, id: result.id };
  } catch (error) {
    if (error instanceof ApiError) return { queued: false, reason: error.message };
    throw error;
  }
}

export async function reviewCrmRecipient(env: Env, customerId: string, candidateChannel: string, occasionId: string) {
  try {
    const identity = deliveryIdentity(customerId), channel = deliveryChannel(candidateChannel);
    const occasion = deliveryOccasion(channel, occasionId);
    if (identity.source !== "consumer" || !occasion.marketing) throw deliveryUnavailable("Choose a live consumer contact and a marketing occasion.");
    await requireCrmFeatures(env, ...deliveryFlags(identity, channel, occasion.id), ...CAMPAIGN_FLAGS);
    if (!await channelAvailable(env, channel, occasion.id)) throw deliveryUnavailable("Set up this channel’s provider before queueing a message for this occasion.");
    if (!unsubscribeHost(env)) throw deliveryUnavailable("The unsubscribe host is not configured for marketing delivery.");
    const destination = await qualifiedDestination(env, await foundProfile(env, identity), channel, occasion.id, "marketing");
    return { eligible: true, reason: "Verified channel and scoped marketing consent.", destinationHash: destination.destination_hash, revision: destination.revision };
  } catch (error) {
    if (error instanceof ApiError) return { eligible: false, reason: error.message };
    throw error;
  }
}

export async function queueCrmCampaignContact(env: Env, data: {
  customerId: string; channel: DeliveryChannel; draftId: string; subject: string; body: string; destinationHash: string; revision: string;
  reviewedAt?: number;
}, actor: Actor) {
  const identity = deliveryIdentity(data.customerId), channel = deliveryChannel(data.channel);
  if (identity.source !== "consumer" || !ID.test(data.draftId) || !ID.test(data.revision) || !/^[0-9a-f]{64}$/.test(data.destinationHash) ||
      (data.reviewedAt !== undefined && (!Number.isSafeInteger(data.reviewedAt) || data.reviewedAt <= 0 || data.reviewedAt > nowMs()))) {
    throw deliveryUnavailable("This campaign review could not be verified.");
  }
  const occasion = deliveryOccasion(channel, "general");
  if (!occasion.marketing) throw deliveryUnavailable("This campaign occasion is unavailable.");
  return enqueue(env, { identity, channel, occasion: occasion.id, purpose: "marketing", requestKey: "campaign:" + data.draftId,
    subject: text(data.subject, "subject", 150), body: text(data.body, "message", MESSAGE_MAX[channel], 1, true),
    expectedDestination: { hash: data.destinationHash, revision: data.revision }, reviewedAt: data.reviewedAt }, actor);
}

async function queueContact(req: Request, env: Env, identity: Identity, actor: Actor) {
  const data = await form(req, ["channel", "occasion", "purpose", "requestKey", "reviewed", "reviewToken", "serviceReason", "subject", "body"], 28_000);
  const channel = deliveryChannel(data.channel), occasion = deliveryOccasion(channel, data.occasion);
  const purpose = occasion.marketing ? "marketing" : "service";
  if (data.reviewed !== true || typeof data.requestKey !== "string" || !REQUEST_KEY.test(data.requestKey) || data.requestKey.startsWith("event:") || campaignOf(data.requestKey) !== null ||
      typeof data.reviewToken !== "string" || !data.reviewToken || data.reviewToken.length > 1200 ||
      (data.purpose !== undefined && data.purpose !== purpose)) throw invalid("Review the message and confirm this delivery.");
  const subject = data.subject === undefined ? undefined : text(data.subject, "subject", 150);
  const body = data.body === undefined ? undefined : text(data.body, "message", MESSAGE_MAX[channel], 1, true);
  const serviceReason = purpose === "service" ? text(data.serviceReason, "service reason", 500, 8) : undefined;
  const result = await enqueue(env, { identity, channel, occasion: occasion.id, purpose, requestKey: data.requestKey,
    reviewToken: data.reviewToken, subject, body, serviceReason }, actor);
  return json({ ...result, message: await publicJob(env, result.id) }, result.duplicate ? 200 : 201);
}

async function previewContact(req: Request, env: Env, identity: Identity, actor: Actor) {
  const query = new URL(req.url).searchParams;
  const data = req.method === "POST" ? await form(req, ["channel", "occasion", "subject", "body"], 28_000)
    : { channel: query.get("channel"), occasion: query.get("occasion"), subject: undefined, body: undefined };
  const channel = deliveryChannel(data.channel), occasion = deliveryOccasion(channel, data.occasion);
  checkOccasionSource(identity, occasion);
  const purpose = occasion.marketing ? "marketing" : "service";
  const flagsSince = await crmEnabledSince(env, ...deliveryFlags(identity, channel, occasion.id));
  if (flagsSince === null) throw crmDisabled();
  if (!await channelAvailable(env, channel, occasion.id)) throw deliveryUnavailable("Set up this channel’s provider before queueing a message for this occasion.");
  const subject = data.subject === undefined ? undefined : text(data.subject, "subject", 150);
  const body = data.body === undefined ? undefined : text(data.body, "message", MESSAGE_MAX[channel], 1, true);
  const intent: Intent = { identity, channel, occasion: occasion.id, purpose, requestKey: "preview", subject, body };
  const profile = await foundProfile(env, identity);
  const destination = await qualifiedDestination(env, profile, channel, occasion.id, purpose);
  const rendered = await reviewFingerprint(env, profile, intent, destination.destination_hash);
  const reviewToken = await signToken(env, REVIEW_PREFIX, {
    e: nowMs() + 10 * 60_000,
    f: reviewFields(intent, actor, destination.destination_hash, destination.revision, rendered.fingerprint, flagsSince),
  });
  return json({ subject: rendered.subject, text: rendered.plain, ...(rendered.html ? { html: rendered.html } : {}),
    destination: displayDestination(channel, destination.destination), reviewToken });
}

async function contactDetails(env: Env, identity: Identity, cursor: string | null) {
  await requireCrmFeatures(env, "workspace", "messages", `sources.${identity.source}`);
  const profile = await foundProfile(env, identity);
  let earlier: { at: number; id: string } | undefined;
  if (cursor) {
    const [at, id, extra] = cursor.split(":");
    if (extra !== undefined || !ID.test(id || "") || !/^\d{1,16}$/.test(at) || !Number.isSafeInteger(Number(at))) {
      throw invalid("Check the message history page.");
    }
    earlier = { at: Number(at), id };
  }
  const [destinations, consents, held, history, epoch] = await Promise.all([
    profile.mode === "live" ? destinationsFor(env, identity) : [],
    profile.mode === "live" ? consentFor(env, identity) : [],
    profile.mode === "live" ? contactAccess(env, identity) : false,
    env.DB.prepare(`SELECT ${outboxFields} FROM crm_delivery_outbox WHERE source=? AND external_id=?
      ${earlier ? "AND (created_at,id)<(?,?)" : ""} ORDER BY created_at DESC,id DESC LIMIT 21`)
      .bind(identity.source, identity.externalId, ...(earlier ? [earlier.at, earlier.id] : [])).all<PublicOutbox>(),
    sourceEnabledSince(env, identity),
  ]);
  const outbox = history.results.slice(0, 20);
  const last = outbox.at(-1);
  return json({
    contact: { id: identity.source + ":" + identity.externalId, mode: profile.mode, status: profile.status,
      current: epoch !== null && deliveryIsCurrent(profile, nowMs(), epoch), held },
    destinations: destinations.map(row => ({
      channel: row.channel, destination: displayDestination(row.channel, row.destination), verifiedAt: row.verified_at, marketingOptOut: !!row.opted_out,
      scopes: consents.filter(c => c.channel === row.channel && c.destination_hash === row.destination_hash && c.granted && !row.opted_out)
        .map(c => c.occasion),
    })),
    outbox, nextCursor: history.results.length > 20 && last ? last.createdAt + ":" + last.id : null,
  });
}

async function changeJob(req: Request, env: Env, id: string, command: "retry" | "cancel", actor: Actor) {
  const data = await form(req, ["confirmed"], 256);
  if (data.confirmed !== true) throw invalid("Confirm the change to this message.");
  const row = await jobRow(env, id);
  if (!row) throw deliveryNotFound();
  if (command === "retry") {
    const identity = recordIdentity(row);
    const since = await crmEnabledSince(env, ...flagsForJob(row));
    if (since === null) throw crmDisabled();
    if (row.created_at < since) throw deliveryUnavailable("The delivery settings changed. Review and queue a new message.");
    if (!await channelAvailable(env, row.channel, row.occasion)) throw deliveryUnavailable("Set up the channel’s provider for this occasion before retrying.");
    await requireCampaignMembership(env, identity, row.request_key);
    const destination = await qualifiedDestination(env, await foundProfile(env, identity), row.channel, row.occasion, row.purpose, row.location_id ?? undefined);
    if (destination.revision !== row.contact_revision || destination.destination_hash !== row.destination_hash) {
      throw deliveryUnavailable("The verified destination changed. Review and queue a new message instead.");
    }
  }
  const at = nowMs();
  const retry = command === "retry";
  const [changed] = await env.DB.batch([
    env.DB.prepare(`UPDATE crm_delivery_outbox SET state=?, next_attempt_at=?, last_error=NULL,
      ${retry ? "attempts=0, first_provider_at=NULL," : ""} lease_token=NULL,lease_until=0
      WHERE id=? AND uncertain=0 AND lease_until<=? AND created_at>=? AND state IN
      (${retry ? "'retry','paused','blocked','failed'" : "'queued','retry','paused','blocked','failed'"})`)
      .bind(retry ? "queued" : "cancelled", at, id, at, retry ? at - MAX_QUEUE_AGE : 0),
    env.DB.prepare("INSERT INTO audit_log(at,kind,actor,text) SELECT ?,'crm',?,? WHERE changes()=1")
      .bind(at, actor.name, retry ? "Queued a CRM message for retry" : "Cancelled a queued CRM message"),
  ]);
  if (!changed.meta.changes) throw deliveryUnavailable("The message is already delivered, expired, in progress or awaiting delivery reconciliation.");
  return json({ message: await publicJob(env, id) });
}

export async function handleCrmDelivery(req: Request, env: Env, route: string, actor: Actor): Promise<Response> {
  const url = new URL(req.url);
  if (req.method !== "GET" && req.headers.get("origin") !== url.origin) {
    throw new ApiError(403, "bad_origin", "Make CRM changes from the Admin site.");
  }
  const path = route.replace(/^\/?delivery\/?/, "").replace(/^\//, "");
  const contact = /^contacts\/([^/]+)(?:\/(verify|consent|queue|preview))?$/.exec(path);
  const job = /^outbox\/([0-9a-f-]{36})\/(retry|cancel)$/.exec(path);
  if (req.method === "GET" && path === "capabilities") {
    await requireCrmFeatures(env, "workspace", "messages");
    const {features} = await getCrmFeatures(env);
    const active = new Set(features.filter(feature => feature.effective).map(feature => feature.id));
    const enabled = active.has("delivery");
    const channels = deliveryChannels.map(({id,label}) => ({id,label,enabled:enabled && active.has("channel."+id)}));
    const messaging = channels.some(channel => channel.enabled && channel.id !== "email") ? await messagingCapabilities(env) : {};
    return json({ enabled, channels: channels.map(channel => {
      const occasions = channel.id === "email" && deliveryConfigured(env, "email") ? supportedOccasions("email") : messaging[channel.id] ?? [];
      return { ...channel, configured: occasions.length > 0, occasions };
    }) });
  }
  if (contact) {
    let id: string;
    try { id = decodeURIComponent(contact[1]); } catch { throw deliveryNotFound(); }
    const identity = deliveryIdentity(id);
    const action = contact[2];
    if (req.method === "GET" && !action) return contactDetails(env, identity, url.searchParams.get("cursor"));
    if ((req.method === "GET" || req.method === "POST") && action === "preview") return previewContact(req, env, identity, actor);
    if (req.method === "POST" && action === "verify") return verifyContact(req, env, identity, actor);
    if (req.method === "POST" && action === "consent") return recordConsent(req, env, identity, actor);
    if (req.method === "POST" && action === "queue") return queueContact(req, env, identity, actor);
  }
  if (req.method === "POST" && job && ID.test(job[1])) return changeJob(req, env, job[1], job[2] === "retry" ? "retry" : "cancel", actor);
  throw deliveryNotFound();
}

async function jobRow(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM crm_delivery_outbox WHERE id=?").bind(id).first<Outbox>();
}

type FinalState = "sent" | "retry" | "paused" | "blocked" | "failed" | "unknown";
type DeliveryResult = { kind: "accepted"; providerId?: string } |
  { kind: "retry" | "failed" | "paused"; reason: string; uncertain?: boolean; retryIn?: number };

async function settle(env: Env, row: Outbox, token: string, state: FinalState, options: {
  reason?: string; delay?: number; uncertain?: boolean; providerId?: string;
} = {}) {
  const at = nowMs();
  await env.DB.prepare(`UPDATE crm_delivery_outbox SET state=?,next_attempt_at=?,lease_token=NULL,lease_until=0,
    uncertain=?,last_error=?,sent_at=?,provider_id=? WHERE id=? AND lease_token=?`)
    .bind(state, at + (options.delay ?? 0), Number(!!options.uncertain), options.reason ?? null,
      state === "sent" ? at : null, options.providerId ?? null, row.id, token).run();
}

async function liveDestination(env: Env, row: Outbox) {
  const identity = recordIdentity(row);
  const occasion = deliveryOccasion(row.channel, row.occasion);
  checkOccasionSource(identity, occasion);
  if (occasion.marketing !== (row.purpose === "marketing")) throw deliveryUnavailable("This occasion’s permissions changed. Review and queue a new message.");
  const flags = flagsForJob(row);
  const since = await crmEnabledSince(env, ...flags);
  if (since === null) throw crmDisabled();
  if (row.created_at < since) throw deliveryUnavailable("The delivery settings changed. Review and queue a new message.");
  await requireCampaignMembership(env, identity, row.request_key);
  if (row.event_key) {
    if (row.event_at === null || row.event_at < since ||
        !await verifyCrmCandidate(env, { customerId: identity.source + ":" + identity.externalId, channel: row.channel,
          occasion: row.occasion, eventKey: row.event_key, occurredAt: row.event_at })) {
      throw deliveryUnavailable("The source no longer confirms the event for this message.");
    }
  }
  if (row.purpose === "marketing" && (!row.unsubscribe || !row.unsubscribe.startsWith(`https://${unsubscribeHost(env)}/crm/unsubscribe?t=`))) {
    throw deliveryUnavailable("The unsubscribe address changed. Review the message again.");
  }
  const profile = await foundProfile(env, identity);
  const destination = await qualifiedDestination(env, profile, row.channel, row.occasion, row.purpose, row.location_id ?? undefined);
  if (destination.revision !== row.contact_revision || destination.destination_hash !== row.destination_hash) {
    throw deliveryUnavailable("The verified destination changed after this message was reviewed.");
  }
  return { profile, destination: destination.destination, flags };
}

async function startProviderAttempt(env: Env, row: Outbox, token: string, destination: string, flags: string[]) {
  const at = nowMs();
  const claimed = await env.DB.prepare(`UPDATE crm_delivery_outbox SET attempts=attempts+1,
    first_provider_at=COALESCE(first_provider_at,?),uncertain=1 WHERE id=? AND lease_token=? AND lease_until>?
    AND ${crmFeatureSQL(...flags)}
    AND NOT EXISTS(SELECT 1 FROM crm_features WHERE changed_at>crm_delivery_outbox.created_at AND id IN (SELECT value FROM json_each(?)))
    AND EXISTS(SELECT 1 FROM crm_sources s JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation
      WHERE s.id=crm_delivery_outbox.source AND p.external_id=crm_delivery_outbox.external_id AND s.mode='live'
        AND s.error IS NULL AND lower(p.status)='active' AND s.last_sync_at BETWEEN ? AND ?
        AND s.last_sync_at>${SOURCE_SNAPSHOT_EPOCH}
        ${row.channel === "email" ? "AND lower(trim(p.email))=? AND NOT EXISTS(SELECT 1 FROM email_suppressions WHERE email=? AND active=1)" : ""})
    AND EXISTS(SELECT 1 FROM crm_delivery_contacts c WHERE c.source=crm_delivery_outbox.source
      AND c.external_id=crm_delivery_outbox.external_id AND c.channel=crm_delivery_outbox.channel
      AND c.revision=crm_delivery_outbox.contact_revision)
    AND (purpose='service' OR (
      EXISTS(SELECT 1 FROM crm_delivery_consent g WHERE g.source=crm_delivery_outbox.source
        AND g.external_id=crm_delivery_outbox.external_id AND g.channel=crm_delivery_outbox.channel
        AND g.occasion=crm_delivery_outbox.occasion AND g.destination_hash=crm_delivery_outbox.destination_hash AND g.granted=1)
      AND NOT EXISTS(SELECT 1 FROM crm_delivery_optouts o WHERE o.channel=crm_delivery_outbox.channel
        AND o.destination_hash=crm_delivery_outbox.destination_hash)))`)
    .bind(at, row.id, token, at, JSON.stringify(flags), at - SNAPSHOT_MAX_AGE, at,
      ...(row.channel === "email" ? [destination, destination] : [])).run();
  if (!claimed.meta.changes) throw deliveryUnavailable("The current settings no longer allow this delivery.");
}

function failureOf(status: number | undefined, retryAfter?: string | null): DeliveryResult {
  if (status === 429) {
    const wait = retryAfter && /^\d{1,7}$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
    return { kind: "retry", reason: "The delivery provider rate limit was reached.", retryIn: Math.max(5 * 60_000, Math.min(MAX_QUEUE_AGE, wait)) };
  }
  if (status === 401 || status === 403) return { kind: "paused", reason: "The provider rejected the connection settings.", retryIn: 15 * 60_000 };
  if (status && [400, 404, 410, 413, 422].includes(status)) return { kind: "failed", reason: "The delivery provider rejected this message." };
  return { kind: "retry", reason: "Provider acceptance could not be confirmed.", uncertain: true };
}

async function toMessageProvider(env: Env, row: Outbox, to: string, beforeSend: () => Promise<void>): Promise<DeliveryResult> {
  const binding = env.CRM_MESSAGING;
  if (!binding) return { kind: "paused", reason: "The channel provider is not configured." };
  await beforeSend();
  try {
    const key = providerKey(row.id);
    const response = await binding.fetch(MESSAGING + "/v1/deliver", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ channel: row.channel, occasion: row.occasion, purpose: row.purpose, destination: to,
        message: { subject: row.subject, text: row.text }, idempotencyKey: key,
        ...(row.unsubscribe ? { unsubscribeUrl: row.unsubscribe } : {}) }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return failureOf(response.status, response.headers.get("retry-after"));
    }
    const data = JSON.parse(new TextDecoder().decode(await readBytes(response, 2048, "Provider response was too large.")));
    if (data?.accepted === true && typeof data.providerId === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(data.providerId)) {
      return { kind: "accepted", providerId: data.providerId };
    }
  } catch { /* The provider may have accepted this same idempotent attempt. */ }
  return { kind: "retry", reason: "Provider acceptance could not be confirmed.", uncertain: true };
}

async function sendClaim(env: Env, row: Outbox, token: string) {
  const previousUncertain = !!row.uncertain;
  let started = false;
  try {
    if (row.channel === "email" && row.first_provider_at) {
      const accepted = await env.DB.prepare("SELECT provider_id FROM email_delivery_messages WHERE id=? AND stream='crm'")
        .bind(providerKey(row.id)).first<{ provider_id: string | null }>();
      if (accepted) {
        await settle(env, row, token, "sent", { providerId: accepted.provider_id ?? undefined });
        return;
      }
    }
    if (row.channel === "email" && !deliveryConfigured(env, "email")) {
      await settle(env, row, token, "paused", { reason: "The channel provider is not configured.", delay: 15 * 60_000, uncertain: previousUncertain });
      return;
    }
    // Refresh consent, source, contact and held state again immediately before a provider attempt.
    const settings = await liveDestination(env, row);
    let blocked: ApiError | null = null;
    const beforeSend = async () => {
      try {
        await liveDestination(env, row);
        if (!await channelAvailable(env, row.channel, row.occasion)) {
          throw new ApiError(409, "crm_provider_unavailable", "The channel provider is not configured for this occasion.");
        }
        await startProviderAttempt(env, row, token, settings.destination, settings.flags);
        started = true;
      } catch (error) {
        if (error instanceof ApiError) blocked = error;
        throw error;
      }
    };
    let result: DeliveryResult;
    if (row.channel === "email") {
      const outcome = await sendOutcome(env, {
        kind: "crm",
        to: { id: row.external_id, name: settings.profile.name, email: settings.destination, email_prefs: "{}", active: 1 },
        mail: { subject: row.subject, text: row.text, html: row.html ?? "" },
        about: row.occasion, from: crmSender(env)!, ...(row.unsubscribe ? { crmUnsubscribe: row.unsubscribe } : {}),
      }, providerKey(row.id), beforeSend);
      if (blocked) throw blocked;
      result = outcome.status === "sent" ? { kind: "accepted", providerId: outcome.providerId }
        : outcome.status === "limit" ? { kind: "retry", reason: "The shared daily email limit was reached.", retryIn: 3600_000 }
        : outcome.status === "off" ? { kind: "paused", reason: "Email delivery is not configured." }
        : outcome.permanent ? { kind: "failed", reason: "Email delivery is suppressed for this destination." }
        : outcome.uncertain ? { kind: "retry", reason: "Provider acceptance could not be confirmed.", uncertain: true }
        : !started ? { kind: "retry", reason: "The email delivery check could not complete." }
        : failureOf(outcome.providerStatus);
    } else {
      result = await toMessageProvider(env, row, settings.destination, beforeSend);
    }
    if (result.kind === "accepted") {
      await settle(env, row, token, "sent", { providerId: result.providerId });
      return;
    }
    const uncertain = previousUncertain || !!result.uncertain;
    const total = row.attempts + Number(started);
    const terminal = result.kind === "failed" || total >= MAX_RETRIES;
    const state = terminal ? (uncertain ? "unknown" : "failed") : result.kind;
    const delay = result.retryIn ?? Math.min(30 * 60_000, SECONDS_30 * 2 ** total);
    await settle(env, row, token, state, { reason: result.reason, delay, uncertain });
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.code === "crm_provider_unavailable") {
        await settle(env, row, token, "paused", { reason: error.message, delay: 15 * 60_000, uncertain: previousUncertain });
      } else if (error.code === "crm_feature_off") {
        await settle(env, row, token, "paused", { reason: error.message, delay: 5 * 60_000, uncertain: previousUncertain });
      } else if (error.message.includes("Refresh this CRM source")) {
        await settle(env, row, token, "paused", { reason: error.message, delay: 5 * 60_000, uncertain: previousUncertain });
      } else {
        await settle(env, row, token, previousUncertain ? "unknown" : "blocked", { reason: error.message, uncertain: previousUncertain });
      }
    } else {
      await settle(env, row, token, "retry", { reason: "The delivery worker could not confirm this attempt.", delay: 5 * 60_000, uncertain: previousUncertain || started });
    }
  }
}

export async function runCrmDelivery(env: Env): Promise<void> {
  if (!await crmFeaturesEnabled(env, ...deliveryFlags())) return;
  const at = nowMs(), runToken = crypto.randomUUID();
  const acquired = await env.DB.prepare(`INSERT INTO crm_delivery_runtime(id,token,lease_until) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET token=excluded.token,lease_until=excluded.lease_until WHERE crm_delivery_runtime.lease_until<=?`)
    .bind(runToken, at + 5 * 60_000, at).run();
  if (!acquired.meta.changes) return;
  try {
    // Cap housekeeping reads per pass. An older ambiguous submission must never be replayed with a new provider key.
    await env.DB.batch([
      env.DB.prepare(`UPDATE crm_delivery_outbox SET state='sent',lease_token=NULL,lease_until=0,uncertain=0,last_error=NULL,
        sent_at=(SELECT accepted_at FROM email_delivery_messages WHERE id='strangers-crm:' || crm_delivery_outbox.id AND stream='crm'),
        provider_id=(SELECT provider_id FROM email_delivery_messages WHERE id='strangers-crm:' || crm_delivery_outbox.id AND stream='crm')
        WHERE id IN (SELECT o.id FROM crm_delivery_outbox o JOIN email_delivery_messages m ON m.id='strangers-crm:' || o.id AND m.stream='crm'
          WHERE o.channel='email' AND o.uncertain=1 AND o.lease_until<=? AND o.state IN ('queued','sending','retry','paused','unknown') LIMIT 40)`)
        .bind(at),
      env.DB.prepare(`UPDATE crm_delivery_outbox SET state='unknown',lease_token=NULL,lease_until=0,
        last_error='Provider acceptance is unknown. Reconcile with the provider before any new message.'
        WHERE id IN (SELECT id FROM crm_delivery_outbox WHERE uncertain=1 AND lease_until<=? AND state IN ('queued','sending','retry','paused')
          AND (first_provider_at<? OR attempts>=? OR created_at<?) ORDER BY created_at LIMIT 40)`)
        .bind(at, at - SAFE_REPLAY, MAX_RETRIES, at - MAX_QUEUE_AGE),
      env.DB.prepare(`UPDATE crm_delivery_outbox SET state='failed',lease_token=NULL,lease_until=0,
        last_error='The reviewed delivery expired.' WHERE id IN (SELECT id FROM crm_delivery_outbox
        WHERE uncertain=0 AND lease_until<=? AND state IN ('queued','sending','retry','paused','blocked') AND created_at<? ORDER BY created_at LIMIT 40)`)
        .bind(at, at - MAX_QUEUE_AGE),
      env.DB.prepare(`DELETE FROM crm_delivery_outbox WHERE id IN (SELECT id FROM crm_delivery_outbox
        WHERE state IN ('sent','failed','blocked','cancelled') AND created_at<? ORDER BY created_at LIMIT 100)`).bind(at - 90 * DAY),
    ]);
    const ready = await env.DB.prepare(`SELECT * FROM crm_delivery_outbox WHERE state IN ('queued','sending','retry','paused') AND lease_until<=?
      AND next_attempt_at<=? AND created_at>=? AND attempts<?
      AND (uncertain=0 OR first_provider_at>=?) ORDER BY next_attempt_at,id LIMIT 6`)
      .bind(at, at, at - MAX_QUEUE_AGE, MAX_RETRIES, at - SAFE_REPLAY).all<Outbox>();
    for (const row of ready.results) {
      const token = crypto.randomUUID();
      const claim = await env.DB.prepare(`UPDATE crm_delivery_outbox SET state='sending',lease_token=?,lease_until=?
        WHERE id=? AND state=? AND attempts=? AND lease_until<=? AND next_attempt_at<=?
          AND EXISTS(SELECT 1 FROM crm_delivery_runtime WHERE id=1 AND token=? AND lease_until>?)`)
        .bind(token, nowMs() + LEASE, row.id, row.state, row.attempts, nowMs(), nowMs(), runToken, nowMs()).run();
      if (claim.meta.changes) await sendClaim(env, row, token);
    }
  } finally {
    await env.DB.prepare("DELETE FROM crm_delivery_runtime WHERE id=1 AND token=?").bind(runToken).run();
  }
}

const unsubscribeHTML = (title: string, description: string, action = "", status = 200) => new Response(
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(title)} · Strangers Coffee</title><style>body{background:${colours.page};color:${colours.text};font:1rem/1.5 ${FONT};margin:0;padding:12vh 1rem}main{max-width:30rem;margin:auto;padding:1.5rem;background:${colours.surface};border:1px solid ${colours.line};border-radius:16px}h1{line-height:1.25}button{border:0;border-radius:99px;background:${colours.accent};color:${colours.onAccent};font:inherit;font-weight:700;padding:.8rem 1.4rem;cursor:pointer}button:focus-visible{outline:2px solid ${colours.quiet};outline-offset:2px}</style>
  </head><body><main><p>Strangers Coffee</p><h1>${esc(title)}</h1><p>${esc(description)}</p>${action}</main></body></html>`,
  { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "x-robots-tag": "noindex, nofollow" } },
);

export async function handleCrmUnsubscribe(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const host = unsubscribeHost(env);
  if (!host || url.hostname !== host || url.pathname !== "/crm/unsubscribe") throw deliveryNotFound();
  if (req.method !== "GET" && req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  const token = url.searchParams.get("t") ?? "";
  const payload = token.length <= 512 && token.includes(".") &&
    await env.DB.prepare("SELECT 1 FROM secrets WHERE k='session_key'").first() ? await readToken(env, TOKEN_PREFIX, token) : null;
  if (!payload || !/^[0-9a-f]{64}$/.test(payload.h) || !ID.test(payload.j) ||
      !deliveryChannels.some(channel => channel.id === payload.c)) {
    return unsubscribeHTML("This link has expired", "Use the unsubscribe link from a recent Strangers Coffee message.", "", 400);
  }
  if (req.method === "GET") {
    return unsubscribeHTML("Unsubscribe from marketing", "This stops Strangers Coffee marketing on the channel that received your message.",
      `<form method="post" action="/crm/unsubscribe?t=${esc(encodeURIComponent(token))}"><button type="submit" name="confirm" value="1">Unsubscribe</button></form>`);
  }
  const contentType = req.headers.get("content-type") ?? "";
  if (!/^(application\/x-www-form-urlencoded|multipart\/form-data)(?:;|$)/i.test(contentType)) throw invalid("Confirm the unsubscribe request.");
  const bytes = await readBytes(req, 2048, "Unsubscribe request was too large.");
  const data = await new Response(bytes, { headers: { "content-type": contentType } }).formData().catch(() => null);
  if (!data || (data.get("confirm") !== "1" && data.get("List-Unsubscribe") !== "One-Click")) throw invalid("Confirm the unsubscribe request.");
  const now = nowMs();
  const inserted = await env.DB.prepare("INSERT OR IGNORE INTO crm_delivery_optouts(channel,destination_hash,opted_at) VALUES(?,?,?)")
    .bind(payload.c, payload.h, now).run();
  if (inserted.meta.changes) await audit(env, "crm", null, "A customer opted out of CRM marketing on a delivery channel.").catch(() => {});
  return unsubscribeHTML("You’re unsubscribed", "Your marketing preference is saved.");
}
