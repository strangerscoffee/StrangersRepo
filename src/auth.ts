// Staff accounts, signed session cookies, first-admin setup and recovery.
import { audit } from "./audit";
import { consumeTransfer, issueTransfer } from "./staffTransfers";
import { appLinks, staffSessionOrigin } from "./hosts";
import { ApiError, Env, SQL_NOW_MS, invalid, json, readJson, safeEqual } from "./http";
import { STAGING, isStagingLink } from "./staging";

export type Role = "admin" | "manager" | "staff";
export const ROLES: Role[] = ["admin", "manager", "staff"];

export interface User {
  id: string;
  name: string; // shown on records
  role: Role;
}

export interface UserRow extends User {
  name_key: string;
  username: string;
  pin_hash: string; // password hash; the column names date from PINs
  pin_salt: string;
  must_change: number;
  active: number;
  session_ver: number;
  failed: number;
  locked_until: number;
  created_at: number;
  created_by: string | null;
  updated_at: number;
  last_login_at: number | null;
  quick_hash: string | null; // quick-switch PIN (see "quick switching" below)
  quick_salt: string | null;
}

const COOKIE = "sfbb_session";
const DEVICE_COOKIE = "sfbb_device"; // marks a device someone has signed in on with a password
const DEVICE_MS = 180 * 24 * 3600 * 1000;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_FAILS = 5; // wrong passwords in a row before the account locks
const LOCK_MS = 10 * 60 * 1000;
const IP_FAILS = 30; // failed sign-ins per IP per 15 minutes
const WINDOW_MS = 15 * 60 * 1000;
// PBKDF2 rounds for new hashes. Each hash records its own rounds, so this can be raised later without
// breaking existing passwords. Kept within the Workers CPU budget for a sign-in request.
const ROUNDS = 10000;

/* ---------- helpers ---------- */

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export function newId(bytes = 12): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A display name as shown on records, e.g. "Sam Patel". */
export function cleanName(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const name = s.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return name && name.length <= 60 ? name : null;
}

export const nameKey = (name: string) => name.toLowerCase();

/** Usernames: 3-32 characters, lower-case letters, digits, dots, dashes and underscores. */
export function checkUsername(u: unknown): string {
  const v = typeof u === "string" ? u.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(v)) {
    throw invalid("Usernames are 3 to 32 characters: letters, numbers, dots, dashes or underscores.");
  }
  return v;
}

/** A suggested username from a name: "Sam O'Brien" -> "sam.obrien". */
export function usernameFrom(name: string): string {
  const u = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 .-]/g, "").trim().replace(/\s+/g, ".");
  return (u.length >= 3 ? u : (u + "user").slice(0, 8)).slice(0, 32);
}

export function checkPassword(pw: unknown): string {
  if (typeof pw !== "string" || pw.length < 8) throw invalid("Passwords need at least 8 characters.");
  if (pw.length > 128) throw invalid("Passwords can be up to 128 characters.");
  return pw;
}

/** A temporary password that's easy to read out and type: e.g. "k7mp-2rqx-h9tw". */
export function tempPassword(): string {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o, 1/l/i
  const b = crypto.getRandomValues(new Uint8Array(12));
  const s = [...b].map((x) => abc[x % abc.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

export async function hashPassword(pw: string, salt = newId(16), rounds = ROUNDS): Promise<{ hash: string; salt: string }> {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: rounds }, key, 256);
  return { hash: `p${rounds}:${hex(bits)}`, salt };
}

async function passwordMatches(pw: string, row: { pin_hash: string; pin_salt: string }): Promise<boolean> {
  const rounds = Number(/^p(\d+):/.exec(row.pin_hash)?.[1]) || ROUNDS;
  const { hash } = await hashPassword(pw, row.pin_salt, rounds);
  return safeEqual(hash, row.pin_hash);
}

/* ---------- sessions ---------- */

// Cache the resolved key, never request-owned pending I/O. Other requests must
// be able to load the persisted key if an earlier request was interrupted.
const sessionKeys = new WeakMap<Env["DB"], CryptoKey>();

/** HMAC key for session cookies, generated on first use and kept in the secrets table. */
async function sessionKey(env: Env): Promise<CryptoKey> {
  const cached = sessionKeys.get(env.DB);
  if (cached) return cached;
  const read = env.DB.prepare("SELECT v FROM secrets WHERE k = 'session_key'");
  let row = await read.first<{ v: string }>();
  if (!row) {
    await env.DB.prepare("INSERT OR IGNORE INTO secrets (k, v) VALUES ('session_key', ?)").bind(newId(32)).run();
    row = await read.first<{ v: string }>();
    if (!row) throw new Error("Could not load the persisted session key.");
  }
  const key = await crypto.subtle.importKey("raw", enc.encode(row.v), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  sessionKeys.set(env.DB, key);
  return key;
}

/* Cookies are shared across COOKIE_DOMAIN (wrangler.jsonc: staffstrangerscoffee.com), so one sign-in covers the
 * diary and the rota (rota.staffstrangerscoffee.com). On any other host (local dev, previews) they stay host-only. */
function sharedCookieDomain(req: Request, env: Env): string {
  const d = (env.COOKIE_DOMAIN || "").trim().toLowerCase().replace(/^\./, "");
  const h = new URL(req.url).hostname.toLowerCase();
  return d && (h === d || h.endsWith("." + d)) ? d : "";
}

function cookieDomain(req: Request, env: Env): string {
  return staffSessionOrigin(new URL(req.url), env) ? "" : sharedCookieDomain(req, env);
}

function cookieProof(req: Request, env: Env, name: string, prefix: string) {
  const origin = staffSessionOrigin(new URL(req.url), env);
  const mode = env.STAFF_HOST_SESSIONS === "2" ? "staff-broker-v1" : "staff-host";
  return origin ? { name: "__Host-" + name, prefix: `${mode}:${origin}:${prefix}` } : { name, prefix };
}

function setCookie(name: string, value: string, domain: string, age: number): [string, string] {
  return ["set-cookie", `${name}=${value}; Path=/${domain ? "; Domain=" + domain : ""}; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`];
}

/** Drop the old host-only copy before setting a shared cookie, in browser application order. */
function cookieHeaders(req: Request, env: Env, name: string, value: string, maxAgeSec: number): [string, string][] {
  const domain = sharedCookieDomain(req, env);
  if (staffSessionOrigin(new URL(req.url), env)) {
    const local = setCookie("__Host-" + name, value, "", maxAgeSec);
    if (name !== COOKIE) return [local];
    // Active browsers can retire legacy employee cookies at their next sign-in
    // or sign-out. Existing origin-bound sessions on other hosts stay separate.
    const headers = [local, ...[COOKIE, DEVICE_COOKIE].flatMap(old => [setCookie(old, "", "", 0), setCookie(old, "", domain, 0)])];
    if (env.STAFF_HOST_SESSIONS === "2") headers.push(setCookie(TRANSFER_COOKIE, "", "", 0));
    return headers;
  }
  const next = setCookie(name, value, domain, maxAgeSec);
  return domain ? [setCookie(name, "", "", 0), next] : [next];
}

/** Every signed value a cookie of this name carries, newest first. A request can carry both a host-only copy from
 * before cookies were shared and a shared one (say the diary and the rota were signed in as different people on a
 * shared iPad); browsers list same-path cookies oldest first, so the shared one, set since, is last and wins. */
function cookieValues(req: Request, name: string): { payload: string; sig: string }[] {
  const re = new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]+)`, "g");
  return [...(req.headers.get("cookie") || "").matchAll(re)].map((m) => ({ payload: m[1], sig: m[2] })).reverse();
}

/** A cookie's newest value with a good signature and expiry: its raw value, parsed payload and time left. */
async function verifiedCookie(req: Request, env: Env, name: string, prefix: string): Promise<{ value: string; data: any; leftSec: number } | null> {
  let key: CryptoKey | undefined;
  for (const { payload, sig } of cookieValues(req, name)) {
    let signature;
    try { signature = unb64url(sig); } catch { continue; }
    if (signature.length !== 32) continue;
    key ??= await sessionKey(env);
    if (!(await crypto.subtle.verify("HMAC", key, signature, enc.encode(prefix + payload)))) continue;
    let data;
    try { data = JSON.parse(new TextDecoder().decode(unb64url(payload))); } catch { continue; }
    if (!Number.isFinite(data?.e) || data.e <= Date.now()) continue;
    return { value: `${payload}.${sig}`, data, leftSec: Math.floor((data.e - Date.now()) / 1000) };
  }
  return null;
}

/** A signed token (base64url JSON, then its HMAC with the session key), for links sent outside the site, such as an
 *  email's unsubscribe link. `prefix` keeps one kind of token from being used as another. */
export async function signToken(env: Env, prefix: string, data: unknown): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(data)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await sessionKey(env), enc.encode(prefix + payload)));
  return `${payload}.${b64url(sig)}`;
}
/** The data in a token from signToken with the same prefix, or null if it isn't one. */
export async function readToken(env: Env, prefix: string, token: unknown): Promise<any | null> {
  const m = typeof token === "string" ? token.match(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/) : null;
  if (!m) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await sessionKey(env), unb64url(m[2]), enc.encode(prefix + m[1])))) return null;
    return JSON.parse(new TextDecoder().decode(unb64url(m[1])));
  } catch { return null; }
}

async function sessionCookie(req: Request, env: Env, user: { id: string; session_ver: number },
  grant?: { sid: string; exp: number }): Promise<[string, string][]> {
  if (env.STAFF_HOST_SESSIONS === "2" && !grant) {
    // Switching users on one device must also end that browser's previous
    // brokered session on any other employee hosts.
    const previous = await staffSessionForWrite(req, env);
    if (previous?.sid) await env.DB.prepare("INSERT OR IGNORE INTO revoked_sessions (sid, exp) VALUES (?, ?)")
      .bind(previous.sid, previous.exp).run();
  }
  // s: this session's own id, so signing out can end just this one (revoked_sessions) and not the person's others.
  const proof = cookieProof(req, env, COOKIE, "");
  const exp = grant?.exp ?? Date.now() + SESSION_MS;
  const token = await signToken(env, proof.prefix, { u: user.id, v: user.session_ver, s: grant?.sid ?? newId(16), e: exp });
  return cookieHeaders(req, env, COOKIE, token, grant ? Math.max(0, Math.floor((exp - Date.now()) / 1000)) : SESSION_MS / 1000);
}

/** A device someone has signed in on with a username and password. Quick switching (a 4-digit PIN) only
 * works on such a device, so a PIN alone can't sign anyone in from elsewhere. */
async function deviceCookie(req: Request, env: Env, user: { id: string; session_ver: number }): Promise<[string, string][]> {
  // Tied to the person who signed in and their session version, so "sign out everywhere", a new password or
  // switching them off also stops the device being trusted.
  const proof = cookieProof(req, env, DEVICE_COOKIE, "device.");
  const token = await signToken(env, proof.prefix, { d: newId(8), u: user.id, v: user.session_ver, e: Date.now() + DEVICE_MS });
  return cookieHeaders(req, env, DEVICE_COOKIE, token, DEVICE_MS / 1000);
}

export async function trustedDevice(req: Request, env: Env, session?: StaffSession | null): Promise<boolean> {
  const proof = cookieProof(req, env, DEVICE_COOKIE, "device.");
  const c = await verifiedCookie(req, env, proof.name, proof.prefix);
  if (!c || typeof c.data.u !== "string") return false;
  // The signed device may belong to a different person on a shared tablet.
  if (session && c.data.u === session.user.id) return c.data.v === session.sessionVersion;
  const u = await env.DB.prepare("SELECT session_ver FROM users WHERE id = ? AND active = 1").bind(c.data.u).first<{ session_ver: number }>();
  return !!u && u.session_ver === c.data.v;
}

/** Response headers for a password sign-in: the session, and this device marked as trusted. */
async function signedIn(req: Request, env: Env, user: { id: string; session_ver: number }): Promise<[string, string][]> {
  return [...(await sessionCookie(req, env, user)), ...(await deviceCookie(req, env, user))];
}

/** The signed-in person, or null. Checks the signature, expiry, and that the account is still active and
 * hasn't been signed out everywhere since (session_ver). */
export async function sessionUser(req: Request, env: Env): Promise<User | null> {
  return (await staffSessionForWrite(req, env))?.user ?? null;
}

/** The DB-backed identity and signed expiry to recheck during a guarded write. */
export interface StaffSession {
  user: User;
  sessionVersion: number;
  sid: string | null;
  exp: number;
  account?: AccountFlags;
  changes?: ChangeCounters;
}

type AccountFlags = { has: number; notif_seen: number; staff_orders: number };
type ChangeCounters = { docs: number; rota: number; accounts: number };
export type SessionRead = "account" | "changes";
// Fetch just the projections needed by each poll alongside its live session and revocation checks.
const SESSION_READ_COLUMNS = {
  account: `quick_hash IS NOT NULL AS has, notif_seen,
    EXISTS (SELECT 1 FROM staff_order_access WHERE user_id = users.id AND enabled = 1) AS staff_orders`,
  changes: `COALESCE((SELECT v FROM meta WHERE k = 'seq'), 0) AS docs,
    COALESCE((SELECT v FROM meta WHERE k = 'rota'), 0) AS rota,
    COALESCE((SELECT v FROM meta WHERE k = 'accounts'), 0) AS accounts`,
};

export class SessionUnavailableError extends Error {
  constructor(cause: unknown) {
    super(String((cause as Error)?.message || cause), { cause });
    this.name = "SessionUnavailableError";
  }
}

export async function staffSessionForWrite(req: Request, env: Env, read?: SessionRead): Promise<StaffSession | null> {
  try {
    // The packing desk can piggyback an access check on its existing
    // identity proof. Other proofs retain the minimal indexed projection.
    const orderProof = !read && req.headers.get("x-sc-order-access") === "1" &&
      req.headers.get("x-sc-session-check") === "1" && req.method === "GET" &&
      new URL(req.url).pathname === "/api/auth/me";
    return await currentSession(req, env, orderProof ? "account" : read);
  } catch (error) {
    throw new SessionUnavailableError(error);
  }
}

/** The exact signed session that currently authorizes the request. */
async function currentSession(req: Request, env: Env, read?: SessionRead): Promise<StaffSession | null> {
  if (env.STAFF_HOST_SESSIONS === "2" && !staffSessionOrigin(new URL(req.url), env)) return null;
  let key: CryptoKey | undefined;
  const extraColumns = read ? SESSION_READ_COLUMNS[read] + ", " : "";
  const proof = cookieProof(req, env, COOKIE, "");
  for (const { payload, sig } of cookieValues(req, proof.name)) {
    let signature;
    try { signature = unb64url(sig); } catch { continue; }
    if (signature.length !== 32) continue;
    key ??= await sessionKey(env);
    if (!(await crypto.subtle.verify("HMAC", key, signature, enc.encode(proof.prefix + payload)))) continue;
    let s;
    try {
      s = JSON.parse(new TextDecoder().decode(unb64url(payload)));
    } catch { continue; }
    if (typeof s?.u !== "string" || !Number.isFinite(s.e) || s.e <= Date.now()) continue;
    const sid = typeof s.s === "string" ? s.s : null;
    // Database errors must reach the Worker so the request can recover instead of appearing signed out.
    const row = await env.DB.prepare(
      `SELECT id, name, role, active, session_ver, ${extraColumns}
       EXISTS (SELECT 1 FROM revoked_sessions WHERE sid = ?) AS revoked FROM users WHERE id = ?`,
    ).bind(sid, s.u).first<User & { active: number; session_ver: number; revoked: number } & AccountFlags & ChangeCounters>();
    // The selected signed cookie fixes the identity even when that session has ended.
    if (!row || !row.active || row.session_ver !== s.v || row.revoked || s.e <= Date.now()) return null;
    if (sid && await finishInterruptedLogout(req, env, sid, s.e)) return null;
    const session: StaffSession = { user: { id: row.id, name: row.name, role: row.role }, sessionVersion: row.session_ver, sid, exp: s.e };
    if (read === "account") session.account = { has: row.has, notif_seen: row.notif_seen, staff_orders: row.staff_orders };
    if (read === "changes") session.changes = { docs: row.docs, rota: row.rota, accounts: row.accounts };
    return session;
  }
  return null;
}

/* A browser first visits the destination. Its verifier and return path stay in
 * an HttpOnly host cookie. Only a signed request challenge travels to the diary.
 * The diary returns a random 30-second code, usable once with that verifier.
 * All hosts then recheck the same revocable session ID on every request. */
const TRANSFER_COOKIE = "__Host-sfbb_transfer";
const TRANSFER_MS = 5 * 60 * 1000;
const TRANSFER_PREFIX = "staff-transfer-request:v1.";
const hashTransfer = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const issuer = (env: Env) => "https://" + (env.COOKIE_DOMAIN || "").trim().toLowerCase().replace(/^\./, "");
const logoutPending = (req: Request) => /(?:^|;\s*)sfbb_logout_pending=[^;]+/.test(req.headers.get("cookie") || "");

// An opaque, session-specific name for a non-credential logout flag. A
// shared cookie can only end the matching, independently authenticated
// session. Never derive its target from an account ID or from the flag.
const logoutTag = (sid: string) => hashTransfer("staff-logout:v1:" + sid);

export async function staffLogoutScope(req: Request, env: Env, session?: StaffSession | null) {
  if (env.STAFF_HOST_SESSIONS !== "2" || !session?.sid || !staffSessionOrigin(new URL(req.url), env)) return {};
  return { logoutScope: { domain: sharedCookieDomain(req, env), tag: await logoutTag(session.sid) } };
}

async function finishInterruptedLogout(req: Request, env: Env, sid: string, exp: number): Promise<boolean> {
  if (env.STAFF_HOST_SESSIONS !== "2") return false;
  const cookies = req.headers.get("cookie") || "";
  if (!cookies.includes("sfbb_end_") || (req.method === "POST" && new URL(req.url).pathname === "/api/auth/logout")) return false;
  const marker = "sfbb_end_" + await logoutTag(sid) + "=1";
  if (!cookies.split(";").some(part => part.trim() === marker)) return false;
  // Persist before returning an anonymous response. An interrupted write
  // remains covered by the browser marker and can safely repeat.
  await env.DB.prepare("INSERT OR IGNORE INTO revoked_sessions (sid, exp) VALUES (?, ?)").bind(sid, exp).run();
  return true;
}

function transferRedirect(location: string, cookies: [string, string][] = []): Response {
  return new Response(null, {status: 303, headers: [
    ["location", location], ["cache-control", "private, no-store"], ["referrer-policy", "no-referrer"], ...cookies,
  ]});
}

function transferDestination(next: string | null, audience: string) {
  if (!next || next.length > 1400 || !next.startsWith("/") || next.startsWith("//")) return "/";
  try {
    const url = new URL(next, audience);
    if (url.origin !== audience || url.username || url.password || url.pathname.startsWith("//") ||
      /^\/(?:api|_blob|signin(?:\.html)?)(?:\/|$)/.test(url.pathname)) return "/";
    const path = url.pathname + url.search + url.hash;
    return path.length <= 1400 ? path : "/";
  } catch { return "/"; }
}

export async function beginStaffTransfer(req: Request, env: Env): Promise<Response | null> {
  if (env.STAFF_HOST_SESSIONS !== "2" || req.method !== "GET" || logoutPending(req)) return null;
  const url = new URL(req.url);
  const audience = staffSessionOrigin(url, env);
  // A spent/expired code or a second tab replacing the verifier must
  // land on the normal local form, never restart the same redirect chain.
  if (!audience || audience === issuer(env) || url.searchParams.get("transfer") === "ended" ||
    await staffSessionForWrite(req, env)) return null;
  const e = Date.now() + TRANSFER_MS;
  const verifier = newId(32);
  const challenge = await hashTransfer(verifier);
  const next = transferDestination(url.searchParams.get("next"), audience);
  const state = await signToken(env, "staff-transfer-cookie:v1:" + audience, {e, verifier, next});
  const target = new URL("/api/auth/transfer/issue", issuer(env));
  target.searchParams.set("request", await signToken(env, TRANSFER_PREFIX, {e, audience, challenge}));
  return transferRedirect(target.href, [setCookie(TRANSFER_COOKIE, state, "", TRANSFER_MS / 1000)]);
}

async function transfer(req: Request, env: Env, route: string, session: StaffSession | null): Promise<Response> {
  const url = new URL(req.url);
  const origin = staffSessionOrigin(url, env);
  const failed = () => transferRedirect("/signin?transfer=ended");
  if (!origin || logoutPending(req)) return failed();
  if (route === "transfer/issue" && origin === issuer(env)) {
    const token = url.searchParams.get("request");
    const flow = await readToken(env, TRANSFER_PREFIX, token);
    if (!flow || !Number.isSafeInteger(flow.e) || flow.e <= Date.now() || !/^[a-f0-9]{64}$/.test(flow.challenge)) return failed();
    const audience = staffSessionOrigin(new URL(flow.audience), env);
    if (!audience || audience === origin || audience !== flow.audience) return failed();
    if (!session) {
      const next = "/api/auth/transfer/issue?request=" + token;
      return transferRedirect("/signin?next=" + encodeURIComponent(next));
    }
    if (audience === "https://" + env.ADMIN_HOST?.toLowerCase() && session.user.role !== "admin") return transferRedirect("/");
    const code = newId(32);
    if (!session.sid || !await issueTransfer(env, session, audience, flow.challenge, await hashTransfer(code), flow.e)) return failed();
    return transferRedirect(audience + "/api/auth/transfer/accept?code=" + code);
  }
  if (route === "transfer/accept" && origin !== issuer(env)) {
    // Never replace a session established while the sign-in was in flight.
    if (session) return transferRedirect("/");
    const state = await verifiedCookie(req, env, TRANSFER_COOKIE, "staff-transfer-cookie:v1:" + origin);
    const code = url.searchParams.get("code");
    if (!state || !code || !/^[a-f0-9]{64}$/.test(code)) return failed();
    const grant = await consumeTransfer(env, origin, await hashTransfer(state.data.verifier), await hashTransfer(code),
      url.hostname === env.ADMIN_HOST?.toLowerCase());
    if (!grant || await finishInterruptedLogout(req, env, grant.sid, grant.exp)) return failed();
    return transferRedirect(transferDestination(state.data.next, origin), await sessionCookie(req, env, grant, grant));
  }
  return failed();
}

/* ---------- sign-in rate limits ---------- */

/**
 * Take one attempt from this connection's allowance before checking anything, in one statement, so attempts
 * sent at the same moment can't all see the old count. A right answer gives it back (`refundIpAttempt`).
 */
export async function takeIpAttempt(env: Env, ip: string, message: string, mayWait = false, limit = IP_FAILS): Promise<number> {
  const window = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
  // Refused attempts must not occupy more slots while valid sign-ins
  // from the same network are waiting to refund their reservations.
  const r = await env.DB.prepare(`INSERT INTO rate_limits (ip, window, n) VALUES (?, ?, 1)
      ON CONFLICT (ip, window) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n`)
    .bind("login:" + ip, window, limit).first<{ n: number }>();
  // A crowded shift can have 30 *correct* logins still in progress.
  // Queue a password sign-in once before refusing. The same atomic limit
  // must admit it before any username lookup or credential comparison.
  if (!r && mayWait) {
    await new Promise(resolve => setTimeout(resolve, 300 + Math.floor(Math.random() * 300)));
    return takeIpAttempt(env, ip, message, false, limit);
  }
  if (!r) throw new ApiError(429, "rate_limited", message);
  return window;
}
export async function refundIpAttempt(env: Env, ip: string, window: number): Promise<void> {
  await env.DB.prepare("UPDATE rate_limits SET n = MAX(0, n - 1) WHERE ip = ? AND window = ?").bind("login:" + ip, window).run();
}
/**
 * Take one of the account's tries, atomically: refused while it's locked or while five tries are already
 * counted (including ones still being checked). Returns how many tries that makes.
 */
async function takeAccountAttempt(env: Env, row: UserRow, now: number, what: string): Promise<number> {
  const quick = what === "tries";
  const pinGuard = quick ? " AND quick_hash IS ? AND quick_salt IS ? AND role = ? AND must_change = 0" : "";
  const pinArgs = quick ? [row.quick_hash, row.quick_salt, row.role] : [];
  const r = await env.DB.prepare(
    `UPDATE users SET failed = failed + 1 WHERE id = ? AND active = 1 AND pin_hash = ? AND pin_salt = ?
     AND locked_until <= ? AND failed < ?${pinGuard} RETURNING failed`,
  ).bind(row.id, row.pin_hash, row.pin_salt, now, MAX_FAILS, ...pinArgs).first<{ failed: number }>();
  if (r) return r.failed;
  const cur = await env.DB.prepare(
    `SELECT locked_until FROM users WHERE id = ? AND active = 1 AND pin_hash = ? AND pin_salt = ?${pinGuard}`,
  ).bind(row.id, row.pin_hash, row.pin_salt, ...pinArgs).first<{ locked_until: number }>();
  if (!cur) {
    throw new ApiError(409, "conflict", "This account changed. Sign in again.");
  }
  const mins = Math.max(1, Math.ceil(((cur.locked_until || now + LOCK_MS) - now) / 60000));
  throw new ApiError(423, "locked", `Too many wrong ${what}. Try again in ${mins} minute${mins === 1 ? "" : "s"}${what === "passwords" ? ", or ask an admin to reset your password" : ", or sign in with a password"}.`);
}

/** Why setup can't start, naming the text settings the Worker can see (names only, never values) so a
 * secret saved under a slightly different name, or in the wrong place, is easy to spot. Only reachable
 * before the first admin exists. */
function missingTokenMessage(env: Env): string {
  const seen = Object.entries(env as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === "string")
    .map(([k]) => JSON.stringify(k));
  return "The site can't see a SETUP_CODE secret, so there's no setup code yet. Add it in Cloudflare under " +
    "Workers & Pages → strangers-kitchen-diary → Settings → Variables and Secrets (not the Build section). " +
    `Settings the site can see: ${seen.length ? seen.join(", ") : "none"}.`;
}

/* ---------- routes: /api/auth/* ---------- */

const publicUser = (u: User & { username?: string }) => ({
  id: u.id, name: u.name, role: u.role, recordId: "web:" + u.name, ...("username" in u ? { username: u.username } : {}),
});

async function needsSetup(env: Env): Promise<boolean> {
  return (await env.DB.prepare("SELECT 1 FROM users LIMIT 1").first()) === null;
}

/** The setup code: the SETUP_CODE secret (SYNC_TOKEN, its older name, still works). Staging's is its private link. */
const setupCode = (env: Env) => env.SETUP_CODE || env.SYNC_TOKEN || "";

async function checkSetupCode(env: Env, ip: string, code: unknown): Promise<void> {
  if (!STAGING && !setupCode(env)) throw new ApiError(503, "no_setup_code", missingTokenMessage(env));
  const window = await takeIpAttempt(env, ip, "Too many attempts. Wait 15 minutes.");
  if (STAGING ? !(await isStagingLink(env, code)) : typeof code !== "string" || !(await safeEqual(code.trim(), setupCode(env)))) {
    await audit(env, "signin_failed", null, STAGING ? "Wrong private link" : "Wrong setup code");
    throw new ApiError(403, "wrong_setup_code", STAGING ? "That isn't the link that opens staging now." : "That setup code isn't right. It's the secret saved in Cloudflare.");
  }
  await refundIpAttempt(env, ip, window);
}

/** Checks a username and password, counting failures per account and per IP. Returns the account. */
async function verifyLogin(env: Env, ip: string, username: unknown, password: unknown, signingIn = false): Promise<UserRow> {
  const window = await takeIpAttempt(env, ip, "Too many wrong attempts from this connection. Wait 15 minutes.", signingIn);
  const u = typeof username === "string" ? username.trim().toLowerCase() : "";
  const pw = typeof password === "string" ? password : "";
  const row = u ? await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(u).first<UserRow>() : null;
  const wrong = new ApiError(401, "wrong_password", "That username and password don't match. Check both and try again.");
  if (!row || !row.active) {
    await hashPassword(pw || "x"); // same work as a real check, so timing doesn't reveal which usernames exist
    // Never the username typed: it could be someone's password typed in the wrong box.
    await audit(env, "signin_failed", null, row ? `Sign-in to ${row.name}'s switched-off account` : "Sign-in with a username that doesn't exist");
    throw wrong;
  }
  return verifyAccountPassword(env, ip, window, row, pw, signingIn);
}

async function verifyAccountPassword(env: Env, ip: string, window: number, row: UserRow, pw: string, signingIn = false): Promise<UserRow> {
  const now = Date.now();
  const failed = await takeAccountAttempt(env, row, now, "passwords");
  if (!(await passwordMatches(pw, row))) {
    const lock = failed >= MAX_FAILS;
    // A session revocation leaves this password's failure count in place. A replacement password starts a new count.
    const locked = lock && (await env.DB.prepare(
      "UPDATE users SET failed = 0, locked_until = ? WHERE id = ? AND pin_hash = ? AND pin_salt = ?",
    ).bind(now + LOCK_MS, row.id, row.pin_hash, row.pin_salt).run()).meta.changes > 0;
    await audit(env, "signin_failed", null, `Wrong password for ${row.name}`);
    if (locked) await audit(env, "locked", null, `${row.name} was locked out after 5 wrong passwords`);
    if (lock) throw new ApiError(423, "locked", "Too many wrong passwords. Try again in 10 minutes, or ask an admin to reset your password.");
    const left = MAX_FAILS - failed;
    throw new ApiError(401, "wrong_password", `That username and password don't match. ${left} ${left === 1 ? "try" : "tries"} left before a 10-minute lock.`);
  }
  // Record the verified sign-in and release its IP slot together. A
  // temporary password only authorises the separate password-change step.
  const markLogin = signingIn && !row.must_change ? `, locked_until = 0, last_login_at = ${SQL_NOW_MS}` : "";
  const [saved] = await env.DB.batch([
    env.DB.prepare(`UPDATE users SET failed = 0${markLogin}
      WHERE id = ? AND active = 1 AND session_ver = ? AND pin_hash = ? AND pin_salt = ?
        AND username = ? AND role = ? AND must_change = ? AND locked_until <= ${SQL_NOW_MS}`)
      .bind(row.id, row.session_ver, row.pin_hash, row.pin_salt, row.username, row.role, row.must_change),
    env.DB.prepare("UPDATE rate_limits SET n = MAX(0, n - 1) WHERE ip = ? AND window = ?").bind("login:" + ip, window),
  ]);
  if (!saved.meta.changes) {
    // Revocation can race a correct fifth try. Release that reservation
    // on the unchanged credential so failed=5 cannot strand the account.
    if (failed === MAX_FAILS) await env.DB.prepare(`UPDATE users SET failed=failed-1
      WHERE id=? AND pin_hash=? AND pin_salt=? AND failed=? AND locked_until <= ${SQL_NOW_MS}`)
      .bind(row.id, row.pin_hash, row.pin_salt, MAX_FAILS).run();
    throw new ApiError(409, "conflict", "This account changed. Sign in again.");
  }
  return row;
}

/** Confirm the password for the account in this session before managing passkeys. */
export async function reauthenticateStaffPassword(req: Request, env: Env, session: StaffSession, ip: string, password: unknown): Promise<UserRow> {
  const changed = new ApiError(409, "session_changed", "The signed-in account changed. Reload to continue.");
  const row = await env.DB.prepare(
    "SELECT * FROM users WHERE id = ? AND active = 1 AND must_change = 0 AND session_ver = ? AND role = ?",
  ).bind(session.user.id, session.sessionVersion, session.user.role).first<UserRow>();
  if (!row) throw changed;
  const window = await takeIpAttempt(env, ip, "Too many wrong attempts from this connection. Wait 15 minutes.");
  await verifyAccountPassword(env, ip, window, row, typeof password === "string" ? password : "");
  const current = await staffSessionForWrite(req, env);
  if (current?.user.id !== row.id || current.user.role !== row.role || current.sessionVersion !== row.session_ver || current.sid !== session.sid) throw changed;
  return row;
}

/** Passkeys use the ordinary staff session. Quick PIN device trust remains password-based. */
export async function completePasskeySignIn(req: Request, env: Env, user: Pick<UserRow, "id" | "name" | "role" | "username" | "session_ver">): Promise<Response> {
  return json({ user: publicUser(user) }, 200, await sessionCookie(req, env, user));
}

/** Replace only the credential and eligible account state this request verified. */
async function replacePassword(req: Request, env: Env, row: UserRow, password: string, revokePasskeys = false): Promise<Response> {
  const { hash, salt } = await hashPassword(password);
  const replace = env.DB.prepare(
    `UPDATE users SET pin_hash = ?, pin_salt = ?, must_change = 0, failed = 0, locked_until = 0,
       session_ver = session_ver + 1, updated_at = ${SQL_NOW_MS}, last_login_at = ${SQL_NOW_MS}
     WHERE id = ? AND active = 1 AND role = ? AND username = ? AND session_ver = ?
       AND pin_hash = ? AND pin_salt = ? AND must_change = ?
     RETURNING id, name, role, username, session_ver`,
  ).bind(hash, salt, row.id, row.role, row.username, row.session_ver, row.pin_hash, row.pin_salt, row.must_change);
  type Saved = Pick<UserRow, "id" | "name" | "role" | "username" | "session_ver">;
  // Match the newly generated salt so a concurrent replacement that defeated the update keeps its credentials.
  const saved = revokePasskeys ? (await env.DB.batch<Saved>([
    replace,
    env.DB.prepare("DELETE FROM staff_passkeys WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND pin_salt = ?)")
      .bind(row.id, row.id, salt),
    env.DB.prepare("DELETE FROM staff_passkey_challenges WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND pin_salt = ?)")
      .bind(row.id, row.id, salt),
  ]))[0].results[0] : await replace.first<Saved>();
  if (!saved) throw new ApiError(409, "conflict", "This account changed while you were choosing a password. Start again.");
  return json({ user: publicUser(saved) }, 200, await signedIn(req, env, saved));
}

export async function handleAuth(req: Request, env: Env, route: string, session: StaffSession | null, passkeysAvailable = false): Promise<Response> {
  const ip = req.headers.get("cf-connecting-ip") || "local";
  const current = session?.user ?? null;
  if (env.STAFF_HOST_SESSIONS === "2") {
    if (!staffSessionOrigin(new URL(req.url), env)) throw new ApiError(404, "not_found", "Unknown route.");
    if (req.method === "GET" && route.startsWith("transfer/")) return transfer(req, env, route, session);
  }

  if (route === "me" && req.method === "GET") {
    const domain = cookieDomain(req, env);
    const logout = await staffLogoutScope(req, env, session);
    // No setup or trust queries and no cookie renewal on identity proof.
    if (req.headers.get("x-sc-session-check") === "1") {
      const response = json({
        user: current ? { id: current.id, role: current.role } : null,
        ...logout,
        ...(domain ? { cookieDomain: domain } : {}),
      });
      if (req.headers.get("x-sc-order-access") === "1") {
        const allowed = current?.role === "admin" || session?.account?.staff_orders === 1;
        response.headers.set("x-sc-order-access", allowed ? "1" : "0");
      }
      return response;
    }
    const [quick, setupNeeded, quickSwitch] = await Promise.all([
      session ? session.account ?? env.DB.prepare(`SELECT ${SESSION_READ_COLUMNS.account} FROM users WHERE id = ?`)
        .bind(session.user.id).first<AccountFlags>() : null,
      current ? false : needsSetup(env),
      trustedDevice(req, env, session),
    ]);
    return json({
      user: current ? { ...publicUser(current), quickPin: !!quick?.has, notifSeen: quick?.notif_seen ?? 0 } : null,
      ...(current ? { links: appLinks(new URL(req.url), env.ROTA_HOST, env.ADMIN_HOST, env.PREVIEW_HOST, env.LEGACY_PREVIEW_HOST), capabilities: {staffOrders: current.role==="admin"||quick?.staff_orders===1} } : {}),
      setupNeeded,
      passkeysAvailable,
      quickSwitch, // this device can switch person with a quick PIN
      ...logout,
      ...(domain ? { cookieDomain: domain } : {}), // non-secret pending sign-out across apps
    }); // Reads must never restore a previous identity through a delayed Set-Cookie response.
  }

  if (route === "logout" && req.method === "POST") {
    const expected = req.headers.get("x-expected-logout-tag");
    if (env.STAFF_HOST_SESSIONS === "2" && expected && (!session?.sid || expected !== await logoutTag(session.sid))) {
      throw new ApiError(409, "session_changed", "The signed-in account changed. Reload to continue.");
    }
    // Ends this session on the server too, so a copy of the cookie (another tab, a shared device's backup) stops
    // working: kept until it would have expired anyway. The person's other sessions carry on.
    if (session?.sid) {
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO revoked_sessions (sid, exp) VALUES (?, ?)").bind(session.sid, session.exp),
        env.DB.prepare("DELETE FROM revoked_sessions WHERE exp < ?").bind(Date.now()),
      ]);
    }
    // A logout on the receiving host must also cancel an unspent hand-off,
    // even if this host has not yet acquired a session.
    if (env.STAFF_HOST_SESSIONS === "2") {
      const state = await verifiedCookie(req, env, TRANSFER_COOKIE, "staff-transfer-cookie:v1:" + new URL(req.url).origin);
      if (state) await env.DB.prepare("UPDATE staff_transfers SET code_hash='' WHERE challenge=?")
        .bind(await hashTransfer(state.data.verifier)).run();
    }
    return json({ ok: true }, 200, cookieHeaders(req, env, COOKIE, "", 0));
  }

  // First admin. Guarded by the setup code, which only the host has. On staging, only someone with its private link gets here.
  if (route === "setup" && req.method === "POST") {
    const body = await readJson<any>(req, 4096);
    if (!(await needsSetup(env))) throw new ApiError(409, "already_set_up", "An admin already exists. Sign in instead.");
    if (!STAGING) await checkSetupCode(env, ip, body.code);
    const name = cleanName(body.name);
    if (!name) throw invalid("Enter your name (up to 60 characters).");
    const username = checkUsername(body.username);
    const { hash, salt } = await hashPassword(checkPassword(body.password));
    const id = newId();
    const res = await env.DB.prepare(
      `INSERT INTO users (id, name, name_key, username, role, pin_hash, pin_salt, created_at, created_by, updated_at, last_login_at)
       SELECT ?, ?, ?, ?, 'admin', ?, ?, ${SQL_NOW_MS}, 'setup', ${SQL_NOW_MS}, ${SQL_NOW_MS} WHERE NOT EXISTS (SELECT 1 FROM users)`,
    ).bind(id, name, nameKey(name), username, hash, salt).run();
    if (!res.meta.changes) throw new ApiError(409, "already_set_up", "An admin already exists. Sign in instead.");
    return json({ user: publicUser({ id, name, role: "admin" }) }, 200, await signedIn(req, env, { id, session_ver: 1 }));
  }

  // An admin who has forgotten their password sets a new one with the setup code.
  if (route === "recover" && req.method === "POST") {
    const body = await readJson<any>(req, 4096);
    await checkSetupCode(env, ip, body.code);
    const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const row = username
      ? await env.DB.prepare("SELECT * FROM users WHERE username = ? AND role = 'admin' AND active = 1").bind(username).first<UserRow>()
      : null;
    if (!row) throw new ApiError(404, "not_admin", "There's no active admin with that username.");
    return replacePassword(req, env, row, checkPassword(body.password), true);
  }

  // Sign in. A temporary password (set by an admin, or carried over from a PIN) signs nobody in: the
  // page then asks for a new password and calls /change.
  if (route === "login" && req.method === "POST") {
    const body = await readJson<any>(req, 4096);
    const row = await verifyLogin(env, ip, body.username, body.password, true);
    if (row.must_change) return json({ mustChange: true, name: row.name });
    return json({ user: publicUser(row) }, 200, await signedIn(req, env, row));
  }

  // Change password (needs the current one). Ends the person's other sessions and signs them in here.
  if (route === "change" && req.method === "POST") {
    const body = await readJson<any>(req, 4096);
    const row = await verifyLogin(env, ip, body.username, body.password);
    const next = checkPassword(body.newPassword);
    if (next === body.password) throw invalid("Choose a password different from the current one.");
    return replacePassword(req, env, row, next);
  }

  /* ---------- quick switching ----------
   * On a shared device where someone has signed in with a password, staff and managers can switch to
   * themselves with a 4-digit PIN. Admins always use their password. Wrong PINs count towards the same
   * 5-tries lock as passwords, and per-IP limits apply. */

  // Set or remove your own quick PIN: {pin: "1234"} or {pin: null}.
  if (route === "pin" && req.method === "POST") {
    if (!session) throw new ApiError(401, "unauthenticated", "Sign in to continue.");
    const { user, sessionVersion, exp, sid } = session;
    if (user.role === "admin") throw new ApiError(403, "permission_denied", "Admins sign in with their password, so they don't have a quick PIN.");
    const body = await readJson<any>(req, 1024);
    if (body.pin !== null && (typeof body.pin !== "string" || !/^\d{4}$/.test(body.pin))) throw invalid("A quick PIN is 4 digits.");
    if (body.pin !== null && /^(\d)\1{3}$|^(0123|1234|2345|3456|4567|5678|6789|9876|8765|7654|6543|5432|4321|3210)$/.test(body.pin)) {
      throw invalid("Choose a PIN that's harder to guess than repeated or running digits.");
    }
    const { hash, salt } = body.pin === null ? { hash: null, salt: null } : await hashPassword(body.pin);
    // If a fifth guess was still being checked, let the replacement PIN start without that pending attempt.
    const saved = await env.DB.prepare(
      `UPDATE users SET quick_hash = ?, quick_salt = ?, failed = CASE WHEN failed >= ? THEN 0 ELSE failed END, updated_at = ${SQL_NOW_MS}
       WHERE id = ? AND active = 1 AND role = ? AND must_change = 0 AND session_ver = ?
         AND ? >= ${SQL_NOW_MS} AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE sid = ?)`,
    ).bind(hash, salt, MAX_FAILS, user.id, user.role, sessionVersion, exp, sid).run();
    if (!saved.meta.changes) throw new ApiError(409, "session_changed", "The signed-in account changed. Sign in again.");
    return json({ ok: true });
  }

  // Everyone with an active account: names and roles only (never usernames), so the page can assign maintenance
  // jobs to people and add new accounts to Staff training. Any signed-in person may read it.
  // The diary's notifications: {at} marks everything up to then as seen, for this person on every device.
  if (route === "notifications/seen" && req.method === "POST") {
    if (!session) throw new ApiError(401, "unauthenticated", "Sign in to continue.");
    const b = await readJson<any>(req, 1024);
    const at = Number(b?.at);
    if (!Number.isFinite(at) || at < 0) throw invalid("at is a time in milliseconds.");
    // Never later than now (a device with its clock ahead can't hide what's still to come), never backwards.
    const r = await env.DB.prepare(`UPDATE users SET notif_seen = MAX(notif_seen, ?)
      WHERE id = ? AND active = 1 AND session_ver = ? AND role = ? AND ? > ${SQL_NOW_MS}
        AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE sid = ?) RETURNING notif_seen`)
      .bind(Math.min(Math.floor(at), Date.now()), session.user.id, session.sessionVersion,
        session.user.role, session.exp, session.sid).first<{ notif_seen: number }>();
    if (!r) throw new ApiError(409, "session_changed", "The signed-in account changed. Sign in again.");
    return json({ seen: r.notif_seen });
  }
  if (route === "team" && req.method === "GET") {
    if (!current) throw new ApiError(401, "unauthenticated", "Sign in to continue.");
    if (current.role === "admin") {
      const { results } = await env.DB.prepare("SELECT id, name, role, active FROM users ORDER BY active DESC, name_key").all<{ id: string; name: string; role: string; active: number }>();
      return json({ team: results.map((r) => ({ id: "web:" + r.name, userId: r.id, name: r.name, role: r.role, active: !!r.active })) });
    }
    const { results } = await env.DB.prepare("SELECT name, role FROM users WHERE active = 1 ORDER BY name_key").all<{ name: string; role: string }>();
    return json({ team: results.map((r) => ({ id: "web:" + r.name, name: r.name, role: r.role })) });
  }

  // Who can switch in on this device: names only, for the "Switch person" list.
  if (route === "people" && req.method === "GET") {
    if (!(await trustedDevice(req, env))) return json({ people: [] });
    const { results } = await env.DB.prepare(
      "SELECT id, name FROM users WHERE active = 1 AND role != 'admin' AND quick_hash IS NOT NULL AND must_change = 0 ORDER BY name_key",
    ).all<{ id: string; name: string }>();
    return json({ people: results });
  }

  // Switch to someone with their quick PIN: {id, pin}.
  if (route === "switch" && req.method === "POST") {
    if (!(await trustedDevice(req, env))) {
      throw new ApiError(403, "untrusted_device", "Quick switching only works on a device someone has signed in on with a password.");
    }
    const body = await readJson<any>(req, 1024);
    const window = await takeIpAttempt(env, ip, "Too many wrong attempts from this connection. Wait 15 minutes.");
    const row = typeof body.id === "string" ? await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(body.id).first<UserRow>() : null;
    if (!row || !row.active || row.role === "admin" || !row.quick_hash || row.must_change) {
      throw new ApiError(404, "not_found", "That person can't switch in with a PIN. Sign in with a password instead.");
    }
    const now = Date.now();
    const failed = await takeAccountAttempt(env, row, now, "tries");
    const pin = typeof body.pin === "string" ? body.pin : "";
    if (!(await passwordMatches(pin, { pin_hash: row.quick_hash, pin_salt: row.quick_salt || "" }))) {
      const lock = failed >= MAX_FAILS;
      // Five wrong PINs in a row also switch the PIN off, so it can't be guessed slowly, 5 tries every 10 minutes,
      // on a shared device: the person signs in with their password and sets a new one.
      const locked = lock && (await env.DB.prepare(
        `UPDATE users SET failed = 0, locked_until = ?, quick_hash = NULL, quick_salt = NULL
         WHERE id = ? AND pin_hash = ? AND pin_salt = ? AND quick_hash IS ? AND quick_salt IS ? AND failed >= ?`,
      ).bind(now + LOCK_MS, row.id, row.pin_hash, row.pin_salt, row.quick_hash, row.quick_salt, MAX_FAILS).run()).meta.changes > 0;
      await audit(env, "signin_failed", null, `Wrong quick PIN for ${row.name}`);
      if (locked) await audit(env, "locked", null, `${row.name} was locked out after 5 wrong quick PINs, and their PIN was switched off`);
      if (locked) throw new ApiError(423, "locked", "Too many wrong tries, so this quick PIN is switched off. Sign in with your password (after 10 minutes) and set a new one.");
      if (lock) throw new ApiError(409, "conflict", "This account changed. Sign in with a password.");
      const left = MAX_FAILS - failed;
      throw new ApiError(401, "wrong_pin", `Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left.`);
    }
    // Only if the PIN is still the one just checked (it may have been switched off by a lock meanwhile).
    const ok = await env.DB.prepare(
      `UPDATE users SET failed = 0, locked_until = 0, last_login_at = ${SQL_NOW_MS}
       WHERE id = ? AND active = 1 AND role = ? AND must_change = 0 AND session_ver = ?
         AND pin_hash = ? AND pin_salt = ? AND quick_hash IS ? AND quick_salt IS ?`,
    ).bind(row.id, row.role, row.session_ver, row.pin_hash, row.pin_salt, row.quick_hash, row.quick_salt).run();
    if (!ok.meta.changes) throw new ApiError(423, "locked", "This quick PIN was just switched off. Sign in with your password.");
    await refundIpAttempt(env, ip, window);
    return json({ user: publicUser(row) }, 200, await sessionCookie(req, env, row));
  }

  throw new ApiError(404, "not_found", "Unknown route.");
}
