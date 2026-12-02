import { cleanEmail, senderAddress } from "./email/address";
import { ApiError, invalid, type Env } from "./http";
import { crmExternalId } from "./crmRetail";
import { crmChannels, crmOccasions } from "./crmMessages";
import type { CrmMode, CrmSource } from "./crmTypes";

export const CRM_DELIVERY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_delivery_contacts (
    source TEXT NOT NULL, external_id TEXT NOT NULL, channel TEXT NOT NULL,
    destination TEXT NOT NULL, destination_hash TEXT NOT NULL, revision TEXT NOT NULL,
    verified_at INTEGER NOT NULL, verified_by TEXT NOT NULL, evidence TEXT NOT NULL,
    PRIMARY KEY(source,external_id,channel)
  )`,
  `CREATE TABLE IF NOT EXISTS crm_delivery_consent (
    source TEXT NOT NULL, external_id TEXT NOT NULL, channel TEXT NOT NULL, occasion TEXT NOT NULL,
    destination_hash TEXT NOT NULL, granted INTEGER NOT NULL CHECK(granted IN (0,1)),
    recorded_at INTEGER NOT NULL, recorded_by TEXT NOT NULL, evidence TEXT NOT NULL,
    PRIMARY KEY(source,external_id,channel,occasion)
  )`,
  `CREATE TABLE IF NOT EXISTS crm_delivery_optouts (
    channel TEXT NOT NULL, destination_hash TEXT NOT NULL, opted_at INTEGER NOT NULL,
    PRIMARY KEY(channel,destination_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS crm_delivery_outbox (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, external_id TEXT NOT NULL, channel TEXT NOT NULL,
    occasion TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('service','marketing')),
    request_key TEXT NOT NULL, intent_hash TEXT NOT NULL, event_key TEXT, event_at INTEGER,
    destination_hash TEXT NOT NULL, contact_revision TEXT NOT NULL, location_id TEXT,
    subject TEXT NOT NULL, text TEXT NOT NULL, html TEXT, unsubscribe TEXT, service_reason TEXT,
    state TEXT NOT NULL CHECK(state IN ('queued','sending','retry','paused','blocked','sent','cancelled','failed','unknown')),
    created_at INTEGER NOT NULL, created_by TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, first_provider_at INTEGER, lease_until INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT, uncertain INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, provider_id TEXT, last_error TEXT,
    UNIQUE(source,external_id,request_key)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS crm_delivery_event ON crm_delivery_outbox(source,external_id,occasion,event_key)
    WHERE event_key IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS crm_delivery_campaign_destination ON crm_delivery_outbox(request_key,destination_hash)
    WHERE substr(request_key,1,9)='campaign:'`,
  `CREATE INDEX IF NOT EXISTS crm_delivery_ready ON crm_delivery_outbox(state,next_attempt_at,id)`,
  `CREATE INDEX IF NOT EXISTS crm_delivery_recent ON crm_delivery_outbox(source,external_id,created_at DESC,id DESC)`,
  `CREATE INDEX IF NOT EXISTS crm_delivery_expiry ON crm_delivery_outbox(created_at,id)`,
  `CREATE TABLE IF NOT EXISTS crm_delivery_runtime (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, lease_until INTEGER NOT NULL)`,
];

export const DAY = 86_400_000;
export const SNAPSHOT_MAX_AGE = 45 * 60_000;
export const channelIds = ["email", "sms", "rcs", "whatsapp", "push"] as const;
export type DeliveryChannel = typeof channelIds[number];
export type Purpose = "service" | "marketing";
export type Actor = { id: string; name: string };
export type Identity = { source: CrmSource; externalId: string };
export type Profile = Identity & {
  name: string; email: string | null; status: string; mode: CrmMode;
  updatedAt: number | null; sourceError: string | null;
};
export type Destination = {
  channel: DeliveryChannel; destination: string; destination_hash: string;
  revision: string; verified_at: number; opted_out: number;
};
export type Consent = { channel: DeliveryChannel; occasion: string; destination_hash: string; granted: 0 | 1 };
export type Outbox = {
  id: string; source: CrmSource; external_id: string; channel: DeliveryChannel;
  occasion: string; purpose: Purpose; request_key: string; intent_hash: string;
  event_key: string | null; event_at: number | null; location_id: string | null;
  destination_hash: string; contact_revision: string; subject: string; text: string;
  html: string | null; unsubscribe: string | null; state: string; created_at: number;
  sent_at: number | null; next_attempt_at: number; attempts: number; first_provider_at: number | null;
  lease_until: number; uncertain: 0 | 1; last_error: string | null;
};

const hashBytes = new TextEncoder();
export async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", hashBytes.encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function deliveryIdentity(customerId: unknown): Identity {
  if (typeof customerId !== "string") throw invalid("Choose a CRM contact.");
  const [source, ...rest] = customerId.split(":");
  const externalId = rest.join(":");
  if ((source !== "consumer" && source !== "wholesale") || !crmExternalId.test(externalId)) throw invalid("Choose a CRM contact.");
  return { source, externalId };
}

export function deliveryChannel(value: unknown): DeliveryChannel {
  if (typeof value !== "string" || !channelIds.some(id => id === value)) throw invalid("Choose a delivery channel.");
  return value as DeliveryChannel;
}

export function deliveryOccasion(channel: DeliveryChannel, value: unknown) {
  const occasion = crmOccasions.find(item => item.id === value);
  if (!occasion?.channels.includes(channel)) throw invalid("Choose an occasion that supports this channel.");
  return occasion;
}

export async function deliveryProfile(env: Env, { source, externalId }: Identity): Promise<Profile | null> {
  if (source === "consumer" && env.CRM_CONSUMER_LIVE !== "1") {
    // Preview profiles may be inspected, but a hidden live snapshot is never reused in preview mode.
    return env.DB.prepare(`SELECT p.source,p.external_id AS externalId,p.name,p.email,p.status,s.mode,
      s.last_sync_at AS updatedAt,s.error AS sourceError FROM crm_profiles p JOIN crm_sources s
      ON s.id=p.source AND s.active_generation=p.generation WHERE p.source=? AND p.external_id=? AND s.mode='preview' AND s.active_generation>0`)
      .bind(source, externalId).first<Profile>();
  }
  return env.DB.prepare(`SELECT p.source,p.external_id AS externalId,p.name,p.email,p.status,s.mode,
    s.last_sync_at AS updatedAt,s.error AS sourceError FROM crm_profiles p JOIN crm_sources s
    ON s.id=p.source AND s.active_generation=p.generation WHERE p.source=? AND p.external_id=? AND s.active_generation>0`)
    .bind(source, externalId).first<Profile>();
}

export const deliveryIsCurrent = (profile: Profile, now = Date.now(), enabledSince = 0) =>
  !!profile.updatedAt && profile.updatedAt > enabledSince && profile.updatedAt <= now &&
  now - profile.updatedAt <= SNAPSHOT_MAX_AGE && !profile.sourceError;

export function deliveryActive(profile: Profile, now = Date.now(), enabledSince = 0) {
  if (profile.mode !== "live") return "Preview contacts cannot receive live messages.";
  if (!deliveryIsCurrent(profile, now, enabledSince)) return "Refresh this CRM source before sending.";
  if (profile.status.toLowerCase() !== "active") return "This contact is on hold or inactive.";
  return null;
}

export function canonicalDestination(channel: DeliveryChannel, value: unknown) {
  if (channel === "email") {
    const clean = cleanEmail(value);
    return clean && /^[\x21-\x7e]+$/.test(clean) ? clean : null;
  }
  if (typeof value !== "string") return null;
  const clean = value.trim();
  // Push uses the provider's opaque registration key, never a client-supplied endpoint URL.
  return (channel === "push" ? /^[A-Za-z0-9_:-]{16,4096}$/ : /^\+[1-9]\d{7,14}$/).test(clean) ? clean : null;
}

export function crmSender(env: Env) {
  const from = env.CRM_EMAIL_FROM?.trim();
  return from && from.length <= 160 && !/[\u0000-\u001f\u007f]/.test(from) && senderAddress(from) ? from : null;
}

export const deliveryConfigured = (env: Env, channel: DeliveryChannel) =>
  channel === "email" ? !!(env.RESEND_API_KEY && crmSender(env)) : !!env.CRM_MESSAGING;

const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const unsubscribeHost = (env: Env) => {
  const host = env.ADMIN_HOST?.trim().toLowerCase();
  return host && hostPattern.test(host) ? host : null;
};

export const deliveryFlags = (identity?: Identity, channel?: DeliveryChannel, occasion?: string) => [
  "workspace", "messages", "delivery",
  ...(identity ? [`sources.${identity.source}`] : []),
  ...(channel ? [`channel.${channel}`] : []),
  ...(occasion ? [`occasion.${occasion}`] : []),
];

export const deliveryChannels = crmChannels as readonly { id: DeliveryChannel; label: string }[];
export const deliveryNotFound = () => new ApiError(404, "not_found", "This CRM delivery record could not be found.");
export const deliveryUnavailable = (message: string) => new ApiError(409, "crm_delivery_unavailable", message);

export async function destinationsFor(env: Env, identity: Identity) {
  return (await env.DB.prepare(`SELECT c.channel,c.destination,c.destination_hash,c.revision,c.verified_at,
    o.opted_at IS NOT NULL AS opted_out FROM crm_delivery_contacts c LEFT JOIN crm_delivery_optouts o
    ON o.channel=c.channel AND o.destination_hash=c.destination_hash WHERE c.source=? AND c.external_id=?`)
    .bind(identity.source, identity.externalId).all<Destination>()).results;
}

export async function consentFor(env: Env, identity: Identity) {
  return (await env.DB.prepare(`SELECT channel,occasion,destination_hash,granted FROM crm_delivery_consent
    WHERE source=? AND external_id=?`).bind(identity.source, identity.externalId).all<Consent>()).results;
}
