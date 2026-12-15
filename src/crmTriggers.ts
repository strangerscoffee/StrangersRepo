import { enqueueCrmCandidate } from "./crmDelivery";
import { deliveryConfigured, SNAPSHOT_MAX_AGE } from "./crmDeliveryModel";
import { crmEnabledSince, crmFeaturesEnabled, crmFeatureSQL } from "./crmFeatures";
import { crmExternalId } from "./crmRetail";
import { crmOrderEvents, scheduledOccasions, type ScheduledOccasion, type TriggerProfile } from "./crmTriggerRules";
import type { Env } from "./http";

export const CRM_TRIGGER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_trigger_cursor (
     id INTEGER PRIMARY KEY CHECK(id=1), after_id TEXT NOT NULL, revision INTEGER NOT NULL
   )`,
  `INSERT OR IGNORE INTO crm_trigger_cursor(id,after_id,revision) VALUES(1,'',0)`,
];

const baseFlags = ["workspace", "messages", "automations", "delivery", "sources.consumer", "channel.email"];
const flagsFor = (occasion: ScheduledOccasion) => [...baseFlags, "occasion." + occasion];
const marketing = new Set<ScheduledOccasion>(["second-order", "refill", "vip", "winback"]);
const PAGE_SIZE = 64;
const QUEUE_BUDGET = 6;

type Profile = TriggerProfile & { external_id: string; verified_at: number; last_sync_at: number; granted: string; opted_out: number };
type CandidateCheck = { customerId: string; channel?: string; occasion: string; eventKey: string; occurredAt: number };

// Read only verified email identities from the last completed, live, fresh snapshot.
// Queueing and provider delivery independently check suppression, destination and permission.
const profileSql = `SELECT p.external_id, p.order_count, p.last_order_at, p.orders_json, s.last_sync_at, c.verified_at,
   EXISTS (SELECT 1 FROM crm_delivery_optouts o WHERE o.channel=c.channel AND o.destination_hash=c.destination_hash) AS opted_out,
   (SELECT json_group_object(k.occasion,k.recorded_at) FROM crm_delivery_consent k
     WHERE k.source=c.source AND k.external_id=c.external_id AND k.channel=c.channel
       AND k.destination_hash=c.destination_hash AND k.granted=1) AS granted
   FROM crm_delivery_contacts c JOIN crm_sources s ON s.id=c.source
   JOIN crm_profiles p ON p.source=c.source AND p.generation=s.active_generation AND p.external_id=c.external_id
   WHERE c.source='consumer' AND c.channel='email' AND s.mode='live' AND s.error IS NULL
     AND s.active_generation>0 AND s.last_sync_at BETWEEN ? AND ?
     AND lower(p.status)='active' AND lower(trim(p.email))=lower(c.destination)`;

function eligible(profile: Profile, event: ReturnType<typeof crmOrderEvents>[number], since: number | null) {
  if (since === null || event.evidenceAt <= since || profile.last_sync_at < event.occurredAt ||
      profile.verified_at > event.occurredAt) return false;
  if (!marketing.has(event.occasion)) return true;
  const grantedAt = JSON.parse(profile.granted)[event.occasion];
  return !profile.opted_out && Number.isSafeInteger(grantedAt) && grantedAt <= event.occurredAt;
}

export async function verifyCrmCandidate(env: Env, data: CandidateCheck): Promise<boolean> {
  if (env.CRM_CONSUMER_LIVE !== "1" || data.channel !== "email" || !data.customerId.startsWith("consumer:") ||
      !scheduledOccasions.some(id => id === data.occasion)) return false;
  const externalId = data.customerId.slice("consumer:".length);
  if (!crmExternalId.test(externalId)) return false;
  const occasion = data.occasion as ScheduledOccasion;
  const since = await crmEnabledSince(env, ...flagsFor(occasion));
  if (since === null) return false;
  const now = Date.now();
  const profile = await env.DB.prepare(profileSql + " AND c.external_id=?").bind(now - SNAPSHOT_MAX_AGE, now, externalId).first<Profile>();
  return !!profile && crmOrderEvents(profile, now).some(event => event.occasion === occasion &&
    event.eventKey === data.eventKey && event.occurredAt === data.occurredAt && eligible(profile, event, since));
}

// Welcome and basket need a distinct opt-in or an authoritative outstanding cart.
// General campaigns, care cases, wholesale reorder and invoice checks require an
// individual Admin review. A newly imported account or old order cannot prove them.
export async function runCrmTriggers(env: Env): Promise<void> {
  if (env.CRM_CONSUMER_LIVE !== "1" || !await crmFeaturesEnabled(env, ...baseFlags) || !deliveryConfigured(env, "email")) return;
  const watermarks = await Promise.all(scheduledOccasions.map(id => crmEnabledSince(env, ...flagsFor(id))));
  if (watermarks.every(since => since === null)) return;
  const cursor = await env.DB.prepare("SELECT after_id,revision FROM crm_trigger_cursor WHERE id=1")
    .first<{ after_id: string; revision: number }>();
  if (!cursor) throw new Error("CRM trigger cursor is missing");
  const now = Date.now();
  // A slash cannot appear in an external ID. Keep legacy profile-only cursors
  // and use the suffix to resume after an attempted event within a profile.
  const separator = cursor.after_id.indexOf("/");
  const afterId = separator < 0 ? cursor.after_id : cursor.after_id.slice(0, separator);
  const afterEvent = separator < 0 ? "" : cursor.after_id.slice(separator + 1);
  const comparison = afterEvent ? ">=" : ">";
  const { results } = await env.DB.prepare(profileSql + ` AND c.external_id${comparison}? ORDER BY c.external_id LIMIT ?`)
    .bind(now - SNAPSHOT_MAX_AGE, now, afterId, PAGE_SIZE).all<Profile>();
  const page = results.map(profile => ({ profile, events: crmOrderEvents(profile, now)
    .map(event => ({ ...event, position: event.occasion + " " + event.eventKey }))
    .filter(event => (profile.external_id !== afterId || event.position > afterEvent) &&
      eligible(profile, event, watermarks[scheduledOccasions.indexOf(event.occasion)]))
    .sort((a, b) => a.position < b.position ? -1 : Number(a.position > b.position)) }));
  const keys = page.flatMap(({ profile, events }) => events.map(event => [profile.external_id, event.occasion, event.eventKey]));
  const handled = new Set<string>();
  if (keys.length) {
    const rows = await env.DB.prepare(`SELECT json_array(o.external_id,o.occasion,o.event_key) AS key
      FROM json_each(?) k JOIN crm_delivery_outbox o ON o.source='consumer'
        AND o.external_id=json_extract(k.value,'$[0]') AND o.occasion=json_extract(k.value,'$[1]')
        AND o.event_key=json_extract(k.value,'$[2]')`).bind(JSON.stringify(keys)).all<{ key: string }>();
    for (const row of rows.results) handled.add(row.key);
  }
  let completed = 0, attempts = 0, partial = "";
  profiles: for (const { profile, events } of page) {
    let lastAttempt = "";
    for (const event of events) {
      if (handled.has(JSON.stringify([profile.external_id, event.occasion, event.eventKey]))) continue;
      if (attempts >= QUEUE_BUDGET) {
        if (lastAttempt) partial = profile.external_id + "/" + lastAttempt;
        break profiles;
      }
      attempts++;
      await enqueueCrmCandidate(env, { customerId: "consumer:" + profile.external_id, channel: "email",
        occasion: event.occasion, eventKey: event.eventKey, occurredAt: event.occurredAt, context: event.context });
      // A suppressed candidate may never have an outbox row. Resume after
      // the attempt so its profile cannot monopolise the next invocation.
      lastAttempt = event.position;
    }
    completed++;
  }
  const more = completed < page.length || page.length === PAGE_SIZE;
  const next = partial || (more ? page[completed - 1].profile.external_id : "");
  if (next !== cursor.after_id) {
    // Overlapping workers can process the same page (the outbox deduplicates it),
    // but a slow invocation cannot rewind the cursor after another advances it.
    await env.DB.prepare(`UPDATE crm_trigger_cursor SET after_id=?,revision=revision+1
      WHERE id=1 AND revision=? AND ${crmFeatureSQL(...baseFlags)}`).bind(next, cursor.revision).run();
  }
}
