import { audit } from "./audit";
import { ApiError, type Env, invalid, json, readJson } from "./http";
import { keyBytes, seal, unseal } from "./quickbooks/crypto";
import { bookingConnection, validRoyalMailCredential, validRoyalMailService } from "./royalMail";
import { readPublicTrackingPause } from "./wholesale/publicTrackingSchedule";
import { readRecentTrackingChecks } from "./wholesale/trackingCheckHistory";
import { object, text, version } from "./wholesaleStore";
import { publicTrackingAvailable } from "./workers/royalMailTrackingClient";

interface RoyalMailPolicy {
  enabled: number;
  version: number;
  booking_config: string | null;
}

interface BookingOptions {
  key: string | null;
  serviceCode: string | null;
  serviceRegisterCode?: string;
  shippingAccountName?: string;
}
type BookingCredentials = BookingOptions & { key: string; serviceCode: string };
const PURPOSE = "strangers/wholesale/royal-mail/credentials/v1";
const emptyBooking: BookingOptions = { key: null, serviceCode: null };

export async function readRoyalMailPolicy(env: Env): Promise<RoyalMailPolicy> {
  return await env.DB.prepare("SELECT enabled, version, booking_config FROM wholesale_royal_mail_settings WHERE id = 1").first<RoyalMailPolicy>()
    ?? { enabled: 0, version: 0, booking_config: null };
}

function hostingKey(env: Env) {
  try { return keyBytes(env.QUICKBOOKS_TOKEN_KEY?.trim() || ""); }
  catch { return null; }
}

async function credentialKey(hostKey: Uint8Array) {
  const rootKey = await crypto.subtle.importKey("raw", hostKey, "HKDF", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(PURPOSE),
  }, rootKey, 256);
  return btoa(String.fromCharCode(...new Uint8Array(derived)));
}

function workerBooking(env: Env): BookingOptions {
  const key = env.WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY?.trim();
  const serviceCode = env.WHOLESALE_ROYAL_MAIL_SERVICE_CODE?.trim();
  const serviceRegisterCode = env.WHOLESALE_ROYAL_MAIL_SERVICE_REGISTER_CODE?.trim() || undefined;
  const shippingAccountName = env.WHOLESALE_ROYAL_MAIL_SHIPPING_ACCOUNT?.trim() || undefined;
  return {
    key: validRoyalMailCredential(key) ? key : null,
    serviceCode: validRoyalMailService(serviceCode, serviceRegisterCode, shippingAccountName) ? serviceCode : null,
    serviceRegisterCode, shippingAccountName,
  };
}

function validBooking(value: unknown): value is BookingCredentials {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { key, serviceCode, serviceRegisterCode, shippingAccountName } = value as Partial<BookingOptions>;
  return validRoyalMailCredential(key) && (serviceRegisterCode === undefined || typeof serviceRegisterCode === "string") &&
    validRoyalMailService(serviceCode, serviceRegisterCode, shippingAccountName);
}

async function openBooking(encrypted: string | null, key: string | null): Promise<BookingCredentials | null> {
  if (!encrypted || !key) return null;
  try {
    const { generation, data } = JSON.parse(encrypted);
    if (typeof generation !== "string" || !/^[a-f0-9-]{36}$/.test(generation) || typeof data !== "string") return null;
    const value = await unseal<unknown>(data, key, "booking", generation, PURPOSE);
    return validBooking(value) ? value : null;
  } catch {
    return null;
  }
}

export async function loadRoyalMailConnections(env: Env, policy: RoyalMailPolicy) {
  const hostKey = hostingKey(env);
  const hasBookingOverride = policy.booking_config !== null;
  const key = hostKey && hasBookingOverride ? await credentialKey(hostKey) : null;
  const savedBooking = await openBooking(policy.booking_config, key);
  const booking = hasBookingOverride ? savedBooking ?? emptyBooking : workerBooking(env);
  return {
    booking,
    bookingConfigured: !!booking.key && !!booking.serviceCode,
    credentialSetup: {
      storageReady: !!hostKey,
      bookingSource: hasBookingOverride ? "admin" : booking.key || booking.serviceCode ? "worker" : null,
      bookingReadable: !hasBookingOverride || !!savedBooking,
      serviceRegisterCode: booking.serviceRegisterCode ?? null,
      shippingAccountName: booking.shippingAccountName ?? null,
    },
  };
}

function savedCredential(value: unknown, previous: string | null | undefined, label: string) {
  const candidate = text(value, label, 512) || previous;
  if (!validRoyalMailCredential(candidate)) throw invalid(`Enter a valid ${label}.`);
  return candidate;
}

async function trackingSettings(env: Env, connections: Awaited<ReturnType<typeof loadRoyalMailConnections>>) {
  const key = connections.booking.key;
  const scheduled = env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING === "yes";
  const noCheckData = { lastCheckedAt: null, lastMatchedAt: null, pauseUntil: null, pauseReason: null };
  if (!publicTrackingAvailable(env) || !key) {
    const state = !scheduled ? "off" : !publicTrackingAvailable(env) ? "browser-unavailable"
      : connections.credentialSetup.bookingReadable ? "missing-key" : "unreadable-key";
    return { publicTrackingEnabled: false, publicTrackingHealth: { state, ...noCheckData } };
  }
  try {
    const now = Date.now(), account = await bookingConnection(key);
    const [checks, pause] = await Promise.all([readRecentTrackingChecks(env, account, now), readPublicTrackingPause(env, now)]);
    const { lastCheckedAt, lastMatchedAt } = checks ?? noCheckData;
    const state = pause ? "paused" : lastCheckedAt === null ? "waiting" : lastCheckedAt === lastMatchedAt ? "matched" : "check-failed";
    const pauseReason = pause && (/^(browser|carrier|unknown)-(blocked|rate-limited|page-unavailable|different-page|status-unreadable|reference-mismatch)$/.test(pause.reason)
      ? pause.reason : "tracking-unavailable");
    return { publicTrackingEnabled: true, publicTrackingHealth: {
      state, lastCheckedAt, lastMatchedAt, pauseUntil: pause?.until ?? null, pauseReason,
    } };
  } catch {
    // Tracking diagnostics are independent of booking settings and their writes.
    return { publicTrackingEnabled: true, publicTrackingHealth: { state: "unavailable", ...noCheckData } };
  }
}

async function settingsView(env: Env, policy: RoyalMailPolicy, connections: Awaited<ReturnType<typeof loadRoyalMailConnections>>) {
  return json({
    enabled: policy.enabled === 1, version: policy.version, bookingConfigured: connections.bookingConfigured,
    ...await trackingSettings(env, connections),
    serviceCode: connections.booking.serviceCode,
    credentialSetup: connections.credentialSetup,
  });
}

export async function handleRoyalMailSettings(req: Request, env: Env, actor: string, credentials = false): Promise<Response> {
  if (req.method !== "PUT" && (credentials || req.method !== "GET")) {
    throw new ApiError(405, "method_not_allowed", credentials ? "Use PUT to save Royal Mail credentials." : "Use GET or PUT for Royal Mail setup.");
  }
  const policy = await readRoyalMailPolicy(env);
  const current = await loadRoyalMailConnections(env, policy);
  if (req.method === "GET") return settingsView(env, policy, current);
  const body = object(await readJson(req, credentials ? 4096 : 1024));
  const expected = version(body.ifVersion);
  const conflict = () => new ApiError(409, "conflict", "Royal Mail setup changed on another device. Reload it before saving.");
  if (policy.version !== expected) throw conflict();

  if (!credentials) {
    if (typeof body.enabled !== "boolean") throw invalid("Choose whether new Royal Mail bookings are on or off.");
    if (body.enabled && !current.bookingConfigured) {
      throw new ApiError(409, "royal_mail_not_configured", "Configure the Click & Drop key and service before turning on bookings.");
    }
    if (policy.enabled === Number(body.enabled)) return settingsView(env, policy, current);
    const saved = await env.DB.prepare(`UPDATE wholesale_royal_mail_settings SET enabled = ?, version = version + 1, updated_at = ?
      WHERE id = 1 AND version = ? RETURNING enabled,version`).bind(Number(body.enabled), Date.now(), expected).first<Pick<RoyalMailPolicy, "enabled" | "version">>();
    if (!saved) throw conflict();
    await audit(env, "wholesale_royal_mail", actor, `New Royal Mail bookings turned ${saved.enabled ? "on" : "off"}.`);
    return settingsView(env, { ...policy, ...saved }, current);
  }

  if (body.kind !== "booking") throw invalid("Only Click & Drop booking credentials can be saved.");
  const hostKey = hostingKey(env);
  if (!hostKey) throw new ApiError(409, "royal_mail_encryption_required", "Set up the site's existing encryption key before saving Royal Mail credentials.");
  const previous = current.credentialSetup.bookingSource === "admin" ? current.booking.key : null;
  const key = savedCredential(body.key, previous, "Click & Drop key");
  const serviceCode = text(body.serviceCode, "booking service code", 10);
  const serviceRegisterCode = text(body.serviceRegisterCode, "service register code", 2) || undefined;
  const shippingAccountName = text(body.shippingAccountName, "shipping account name", 50) || undefined;
  if (!validRoyalMailService(serviceCode, serviceRegisterCode, shippingAccountName)) {
    throw invalid("Check the Royal Mail booking service, optional service register code and account name.");
  }
  const values: BookingCredentials = { key, serviceCode, serviceRegisterCode, shippingAccountName };
  const generation = crypto.randomUUID();
  const data = await seal(values, await credentialKey(hostKey), "booking", generation, PURPOSE);
  const saved = await env.DB.prepare(`UPDATE wholesale_royal_mail_settings SET booking_config = ?, version = version + 1, updated_at = ?
    WHERE id = 1 AND version = ? RETURNING enabled, version, booking_config`)
    .bind(JSON.stringify({ generation, data }), Date.now(), expected).first<RoyalMailPolicy>();
  if (!saved) throw conflict();
  await audit(env, "wholesale_royal_mail", actor, "Royal Mail Click & Drop credentials saved.");
  return settingsView(env, saved, await loadRoyalMailConnections(env, saved));
}
