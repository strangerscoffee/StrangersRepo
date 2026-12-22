// The private staging copy of the site, https://dev.staffstrangerscoffee.com (README-deploy.md, "Staging").
//
// STRANGERS_STAGING is a build-time constant that only scripts/deploy-staging.mjs sets, so no variable or secret can
// switch any of this on in the live Worker: there, STAGING is false and stagingSite returns the site as it is.
// This is the only module that reads it, and src/index.ts imports it first so the guard is in place before any
// other module loads. No static imports from the site: src/crmMessages.ts and others take addresses from here.
import type { Env } from "./http";
import { dataPage, dataScript, doorPage, doorScript, jobsPage, messagePage, noticePage, outboxPage, stripCss, stripHtml, tradeHint, type JobRow, type SavedEmail } from "./stagingPages.ts";

declare const STRANGERS_STAGING: boolean | undefined;
export const STAGING: boolean = typeof STRANGERS_STAGING !== "undefined" && STRANGERS_STAGING === true;

const ROOT = "dev.staffstrangerscoffee.com";
const PREFIX = "dev_"; // every staging cookie's name starts with this, so a live one can never be taken for it
const STAGING_ORIGINS = {
  staff: `https://${ROOT}`, rota: `https://rota.${ROOT}`, admin: `https://admin.${ROOT}`,
  wholesale: `https://trade.${ROOT}`, shop: `https://shop.${ROOT}`,
};
const HOSTS = new Set(Object.values(STAGING_ORIGINS).map(origin => new URL(origin).hostname));
const LIVE_ORIGINS = {
  staff: "https://staffstrangerscoffee.com", rota: "https://rota.staffstrangerscoffee.com", admin: "https://admin.staffstrangerscoffee.com",
  wholesale: "https://strangerscoffee.trade", shop: "https://preview.staffstrangerscoffee.com", publicShop: "https://strangerscoffee.com",
};

/** The site's own addresses, for code that writes them into links and checks. `publicShop` is the current online shop. */
export const siteOrigins = STAGING ? { ...STAGING_ORIGINS, publicShop: STAGING_ORIGINS.shop } : LIVE_ORIGINS;

const FOR_LIVE_HOST = new Map(Object.entries(LIVE_ORIGINS).flatMap(([name, origin]) => {
  const { hostname } = new URL(origin), ours = name === "publicShop" ? STAGING_ORIGINS.shop : STAGING_ORIGINS[name as keyof typeof STAGING_ORIGINS];
  return [[hostname, ours], ["www." + hostname, ours]];
}));
/** Where a link to one of the live site's own addresses goes on staging, or null for any other link. */
export function stagingLink(link: string): string | null {
  try {
    const url = new URL(link, "https://relative.invalid"), ours = FOR_LIVE_HOST.get(url.hostname);
    return ours ? ours + url.pathname + url.search + url.hash : null;
  } catch { return null; }
}

/* ---------- nothing leaves staging ---------- */

/** Outside hosts staging may call: exact names, https only. Empty until a payment provider's test mode is added. */
export const ALLOWED_HOSTS: string[] = [];

const EMAIL_SEND = new Set(["https://api.resend.com/emails", "https://api.resend.com/emails/batch"]);

function refuse(host: string): TypeError {
  // The host only: a path, body or header could hold someone's details.
  console.warn(JSON.stringify({ event: "staging_outbound_refused", host }));
  return new TypeError(`Staging can't contact ${host}. Nothing was sent.`);
}

async function guardedFetch(network: typeof fetch, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.method === "POST" && EMAIL_SEND.has(url.href)) return saveEmails(request);
  if (url.protocol === "https:" && !url.port && ALLOWED_HOSTS.includes(url.hostname)) {
    // The runtime would follow a redirect to any host by itself, so the caller gets the redirect instead.
    return network(new Request(request, { redirect: "manual" }));
  }
  throw refuse(url.hostname);
}

if (STAGING) {
  // Bindings (ASSETS, Durable Objects) have a fetch of their own and aren't affected.
  const network = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => guardedFetch(network, input, init);
  // For the shop editor's modules, which the browser shares (public/consumer-preview/assets/editor-model.js).
  Object.assign(globalThis, { strangersShopOrigin: STAGING_ORIGINS.shop });
  // The other ways out the runtime offers. The site uses none of them (test/staging-config.test.mjs also checks that
  // the build imports no sockets or email module).
  for (const name of ["WebSocket", "EventSource"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: class { constructor() { throw refuse(name); } } });
  }
  if (typeof navigator !== "undefined") {
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, value() { refuse("sendBeacon"); return false; } });
  }
}

/* ---------- the outbox: emails are kept here instead of being sent ---------- */

// Staging's own table, made here on first use. It isn't a numbered migration, so live never has it.
const OUTBOX_TABLE = "CREATE TABLE IF NOT EXISTS staging_outbox (id TEXT PRIMARY KEY, at INTEGER NOT NULL, request_key TEXT UNIQUE, data TEXT NOT NULL)";
const KEEP_MS = 30 * 864e5;

// Staging's database, known from the first request on. Emails are only sent while answering one or running the jobs
// (the one Durable Object that could needs a QuickBooks connection, which staging can't have); before that they are
// refused.
let outbox: Env["DB"] | undefined;

/** Answers like Resend's send endpoints, with a made-up id, after saving the message in the outbox. */
async function saveEmails(request: Request): Promise<Response> {
  const db = outbox;
  if (!db) throw refuse(new URL(request.url).hostname);
  const body = await request.json<unknown>().catch(() => null);
  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as Record<string, any>[];
  if (!messages.length || messages.some(m => !m || typeof m !== "object" || !m.from || !m.to || !m.subject)) {
    return Response.json({ statusCode: 422, name: "validation_error", message: "Missing `from`, `to` or `subject`." }, { status: 422 });
  }
  const key = request.headers.get("idempotency-key");
  const at = Date.now();
  const saved = messages.map((m, i) => ({
    id: "staging-" + crypto.randomUUID(), key: key && `${key}#${i}`,
    data: JSON.stringify({
      from: m.from, to: [m.to].flat(), subject: m.subject, replyTo: m.reply_to, html: m.html, text: m.text,
      attachments: [m.attachments ?? []].flat().map((a: { filename?: string }) => a?.filename || "attachment"),
    }),
  }));
  await db.batch([
    db.prepare(OUTBOX_TABLE),
    db.prepare("DELETE FROM staging_outbox WHERE at < ?").bind(at - KEEP_MS),
    // As with Resend, the same idempotency key is the same email.
    ...saved.map(m => db.prepare("INSERT OR IGNORE INTO staging_outbox (id, at, request_key, data) VALUES (?, ?, ?, ?)").bind(m.id, at, m.key, m.data)),
  ]);
  const ids = await Promise.all(saved.map(async m => m.key
    ? (await db.prepare("SELECT id FROM staging_outbox WHERE request_key = ?").bind(m.key).first<{ id: string }>())!.id : m.id));
  return Response.json(batch ? { data: ids.map(id => ({ id })) } : { id: ids[0] });
}

async function savedEmails(env: Env, id?: string): Promise<SavedEmail[]> {
  const [, { results }] = await env.DB.batch<{ id: string; at: number; data: string }>([
    env.DB.prepare(OUTBOX_TABLE),
    id ? env.DB.prepare("SELECT id, at, data FROM staging_outbox WHERE id = ?").bind(id)
      : env.DB.prepare("SELECT id, at, data FROM staging_outbox ORDER BY at DESC, rowid DESC LIMIT 200"),
  ]);
  return results.map(row => ({ id: row.id, at: row.at, ...JSON.parse(row.data) }));
}

/* ---------- cookies ---------- */

// Live's shared cookies have Domain=staffstrangerscoffee.com, so browsers send them to staging's addresses too. Only
// staging's own names get past here, in either direction. __Host- cookies keep that prefix, which browsers enforce.
const HOST_PREFIX = "__Host-";
const stagingName = (name: string) => name.startsWith(HOST_PREFIX) ? HOST_PREFIX + PREFIX + name.slice(HOST_PREFIX.length) : PREFIX + name;
const siteName = (name: string) => {
  const prefix = name.startsWith(HOST_PREFIX) ? HOST_PREFIX : "";
  if (!name.startsWith(prefix + PREFIX)) return null;
  const rest = name.slice(prefix.length + PREFIX.length);
  // Browsers only enforce __Host- and __Secure- at the very start, so "dev___Host-x" could be anyone's.
  return /^__(?:host|secure)-/i.test(rest) ? null : prefix + rest;
};

/** The Cookie header the site sees: staging's cookies under their usual names, and nothing else. */
export function incomingCookies(header: string | null): string {
  return (header || "").split(";").flatMap(part => {
    const [name, ...value] = part.trim().split("=");
    const known = value.length && name !== DOOR_COOKIE ? siteName(name) : null;
    return known ? [known + "=" + value.join("=")] : [];
  }).join("; ");
}

/** A Set-Cookie from the site under its staging name, or null for one that would reach beyond staging. */
export function outgoingCookie(header: string): string | null {
  const [pair, ...attributes] = header.split(";");
  const at = pair.indexOf("=");
  if (at < 1) return null;
  const domains = attributes.map(a => /^\s*domain\s*=\s*\.?(.*?)\s*$/i.exec(a)?.[1]).filter(d => d !== undefined);
  if (domains.some(d => d!.toLowerCase() !== ROOT)) return null;
  return [stagingName(pair.slice(0, at).trim()) + pair.slice(at), ...attributes].join(";");
}

/* ---------- the door ---------- */

const DOOR_COOKIE = PREFIX + "staging_door";
const DOOR_DAYS = 30;
/** The built-in login's salt and hash, from staging-login.json. Without good ones staging stays closed. */
const hasLogin = (env: Env) => typeof env.STAGING_LOGIN_SALT === "string" && /^[a-f0-9]{32}$/.test(env.STAGING_LOGIN_SALT) &&
  typeof env.STAGING_LOGIN_HASH === "string" && /^p10000:[a-f0-9]{64}$/.test(env.STAGING_LOGIN_HASH);

/** Tied to the login, so a new one shuts everyone out, and signed with staging's own key. */
const doorToken = (env: Env) => `staging-door:v3:${env.STAGING_LOGIN_SALT}:${env.STAGING_LOGIN_HASH}.`;

async function doorOpen(req: Request, env: Env): Promise<boolean> {
  const values = (req.headers.get("cookie") || "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(DOOR_COOKIE + "=")).map(part => part.slice(DOOR_COOKIE.length + 1));
  if (!values.length) return false;
  const [{ readToken }, { ensureSchema }] = await Promise.all([import("./auth"), import("./schema")]);
  await ensureSchema(env);
  for (const value of values) if ((await readToken(env, doorToken(env), value))?.e > Date.now()) return true;
  return false;
}

/** Only a path on this same address. */
function safeNext(value: unknown, url: URL): string {
  try {
    const next = new URL(typeof value === "string" ? value : "/", url.origin);
    if (next.origin === url.origin && !next.username && !next.password && !next.pathname.startsWith("//") &&
      !/^\/(?:api|_blob|staging\/door)(?:\/|$)/.test(next.pathname)) return next.pathname + next.search;
  } catch { /* not an address */ }
  return "/";
}

/** The same, on any of staging's addresses. */
function stagingNext(value: string | null): string {
  try {
    const { origin } = new URL(value!);
    if (Object.values(STAGING_ORIGINS).includes(origin)) return origin + safeNext(value, new URL(origin));
  } catch { /* not an address */ }
  return STAGING_ORIGINS.staff + "/";
}

/** Whose tries these are. One connection has a whole IPv6 /64 of addresses, so its first half is what counts. */
function caller(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip || "local";
  const [start, end] = ip.split("::"), groups = start.split(":"), last = end ? end.split(":") : [];
  while (end !== undefined && groups.length + last.length < 8) groups.push("0");
  return [...groups, ...last].slice(0, 4).map(group => (parseInt(group, 16) || 0).toString(16)).join(":") + "::/64";
}
// Every 15 minutes, besides each caller's own limit. High, so that using it up to keep the owner out isn't easy: the
// password is far too long to guess at this rate.
const WRONG_FROM_EVERYONE = 5000;

async function enter(req: Request, env: Env, url: URL, hooks: Hooks): Promise<Response> {
  if (req.headers.get("origin") !== url.origin) return page(noticePage("Sign in again", "That form came from another page. Open staging again and sign in there."), 403);
  const [auth, http, login, { ensureSchema }] = await Promise.all([import("./auth"), import("./http"), import("./stagingLogin"), import("./schema")]);
  const form = new URLSearchParams(new TextDecoder().decode(await http.readBytes(req, 8 * 1024, "That form was too large.")));
  const next = safeNext(form.get("next"), url), username = (form.get("username") || "").slice(0, 64);
  // On a new database, another first visit may be making the tables at this moment.
  for (let tries = 0; ; tries++) {
    try { await ensureSchema(env); break; }
    catch (error) { if (tries === 9) throw error; await new Promise(done => setTimeout(done, 500)); }
  }
  const ip = "staging-door:" + caller(req.headers.get("cf-connecting-ip") || ""), everyone = "staging-door:everyone";
  const taken: [string, number][] = [];
  const giveBack = () => Promise.all(taken.map(([key, window]) => auth.refundIpAttempt(env, key, window)));
  // Counted before the password is checked, like any sign-in, so guesses sent at once can't get past the limits.
  try {
    for (const [key, limit] of [[ip], [everyone, WRONG_FROM_EVERYONE]] as [string, number?][]) {
      taken.push([key, await auth.takeIpAttempt(env, key, "Too many wrong tries. Wait 15 minutes.", false, limit)]);
    }
  } catch (error) {
    await giveBack();
    if ((error as { code?: string }).code !== "rate_limited") throw error;
    return closedPage(env, url, next, 429, { problem: (error as Error).message, username });
  }
  if (!await login.isStagingLogin(env, username, form.get("password"))) return closedPage(env, url, next, 401, { problem: "That username or password isn't right. Check both and try again.", username });
  await giveBack();
  // Signed in to the site as well, as staging's admin.
  const inside = new Request(url.origin, { headers: { cookie: incomingCookies(req.headers.get("cookie")) } });
  const [admin, seed] = await Promise.all([login.builtInAdmin(env), hooks.sampleData().then(data => data.seedStatus(env))]);
  const signedIn = new Headers(await auth.signedIn(inside, env, admin));
  const token = await auth.signToken(env, doorToken(env), { e: Date.now() + DOOR_DAYS * 864e5 });
  const out = new Response(null, { status: 303, headers: {
    // An empty staging site fills itself first.
    location: seed?.phase === "done" ? next : fillFirst(url.origin + next),
    "cache-control": "no-store",
    "set-cookie": `${DOOR_COOKIE}=${token}; Path=/; Domain=${ROOT}; HttpOnly; Secure; SameSite=Lax; Max-Age=${DOOR_DAYS * 86400}`,
  } });
  for (const cookie of signedIn.getSetCookie()) { const mapped = outgoingCookie(cookie); if (mapped) out.headers.append("set-cookie", mapped); }
  return out;
}

/** The sign-in form. It says which commit staging is serving, for scripts/go-live.mjs and deploy-staging.mjs. */
async function closedPage(env: Env, url: URL, next: string, status: number, shown: { problem?: string; username?: string } = {}): Promise<Response> {
  const { releaseSource } = await import("./siteAssets");
  return page(doorPage({ next, ...shown, release: await releaseSource(env, url) }), status, {
    "content-security-policy": pagePolicy + "; script-src 'self'", ...(status === 429 ? { "retry-after": "900" } : {}),
  });
}

/** What someone who hasn't signed in gets: the form on a page, a plain 401 for everything else. */
async function shut(req: Request, env: Env, url: URL): Promise<Response> {
  const api = /^\/(?:api|_blob)\//.test(url.pathname) || !["GET", "HEAD"].includes(req.method) || req.headers.has("upgrade");
  if (api) return Response.json({ code: "staging_closed", message: "Sign in to staging first." }, { status: 401, headers: { "cache-control": "no-store" } });
  if (!(req.headers.get("accept") || "").includes("text/html")) return new Response("Sign in to staging first.", { status: 401, headers: { "cache-control": "no-store" } });
  return closedPage(env, url, safeNext(url.pathname + url.search, url), 401);
}

/* ---------- staging's own pages ---------- */

/** True only on staging, for a signed-in staging admin. Pass the request a /staging/ page or the site was given (its
 *  cookies are already under their usual names). For made-up data and anything else only staging may do. */
export async function seedAllowed(env: Env, req: Request): Promise<boolean> {
  if (!STAGING || env.COOKIE_DOMAIN !== ROOT) return false;
  const { sessionUser } = await import("./auth");
  return (await sessionUser(req, env))?.role === "admin";
}

export type JobTick = { cron: string; scheduledTime: number };
interface Hooks {
  runJobs(env: Env, tick: JobTick): Promise<void>;
  /** Loaded only when it is needed, and from src/index.ts, because it uses the whole site. */
  sampleData(): Promise<typeof import("./stagingSeed")>;
}

// The names src/index.ts knows each group of jobs by (scheduledJob in src/scheduledJobs.ts passes these through).
const JOBS: Record<string, { label: string; cron: string }> = {
  "five-minute": { label: "Five-minute jobs", cron: "*/5 * * * *" },
  "quarter-hour": { label: "Quarter-hour jobs", cron: "*/15 * * * *" },
  weekly: { label: "Monday summary", cron: "30 6,7 * * 1" },
  nightly: { label: "Nightly backup and tidy", cron: "17 3 * * *" },
};

async function stagingPage(req: Request, env: Env, url: URL, hooks: Hooks, ctx: ExecutionContext, site: Site): Promise<Response> {
  const path = url.pathname, get = req.method === "GET" || req.method === "HEAD";
  if (path === "/staging/strip.css" && get) return new Response(stripCss, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "private, max-age=60" } });
  // One address for these pages: the diary's, where staff sign in.
  if (url.origin !== STAGING_ORIGINS.staff) return get ? redirect(STAGING_ORIGINS.staff + path + url.search) : page(noticePage("Not found", ""), 404);
  const { ensureSchema } = await import("./schema");
  await ensureSchema(env);
  if (path === "/staging/data" && get) {
    // Anyone past the door may see who they can sign in as. Only staging's own admin can fill it.
    const [{ sessionUser }, { ADMIN }, seed] = await Promise.all([import("./auth"), import("./stagingLogin"), hooks.sampleData()]);
    const admin = (await sessionUser(req, env))?.id === ADMIN.id;
    return page(dataPage(await seed.seedStatus(env), admin, stagingNext(url.searchParams.get("next")), seed.sampleStaff, seed.sampleBusinesses), 200, { "content-security-policy":
      "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" });
  }
  if (!await seedAllowed(env, req)) {
    const { sessionUser } = await import("./auth");
    if (get && !await sessionUser(req, env)) return redirect("/signin?next=" + encodeURIComponent(path + url.search));
    return page(noticePage("Admins only", "Sign in to staging as an admin to open this."), 403);
  }
  if (path === "/staging" || path === "/staging/") return redirect("/staging/outbox");
  if (path === "/staging/outbox" && get) return page(outboxPage(await savedEmails(env)));
  const message = /^\/staging\/outbox\/(staging-[0-9a-f-]{36})(\/html)?$/.exec(path);
  if (message && get) {
    const [email] = await savedEmails(env, message[1]);
    if (!email) return page(noticePage("Email not found", "Emails are kept for 30 days."), 404);
    if (!message[2]) return page(messagePage(email));
    // The email as designed, by itself: no scripts, and nothing loaded from outside.
    return new Response(email.html || "", { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation" } });
  }
  if (path === "/staging/jobs" && get) {
    const at = Number(url.searchParams.get("at")) || 0;
    const { results } = await env.DB.prepare("SELECT id, status, finished_at FROM scheduled_job_health WHERE slot = ? ORDER BY finished_at").bind(at).all<JobRow>();
    return page(jobsPage(JOBS, at, results));
  }
  if (path === "/staging/jobs" && req.method === "POST") {
    if (req.headers.get("origin") !== url.origin) return page(noticePage("Not run", "That request came from another page."), 403);
    const name = new URLSearchParams(await req.text()).get("job");
    const chosen = name ? (Object.hasOwn(JOBS, name) ? [JOBS[name]] : []) : Object.values(JOBS);
    if (!chosen.length) return page(noticePage("Not run", "Choose one of the jobs listed."), 400);
    const scheduledTime = Date.now();
    // The Monday summary otherwise only goes out at 7am.
    for (const { cron } of chosen) await hooks.runJobs({ ...env, WEEKLY_ANY_TIME: "1" }, { cron, scheduledTime });
    return redirect("/staging/jobs?at=" + scheduledTime, 303);
  }
  if (path === "/staging/data.js" && get) return new Response(dataScript, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
  if (path === "/staging/data" && req.method === "POST") {
    if (req.headers.get("origin") !== url.origin) return Response.json({ code: "permission_denied", message: "That request came from another page." }, { status: 403, headers: { "cache-control": "no-store" } });
    return (await hooks.sampleData()).seedRequest(req, env, ctx, site.fetch);
  }
  return page(noticePage("Not found", ""), 404);
}

const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location, "cache-control": "no-store" } });

// The sign-in form can end on another of staging's addresses (the rota's sign-in is the diary's), and browsers check
// every step of the way there.
const pagePolicy = `default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'self' ${Object.values(STAGING_ORIGINS).join(" ")}; base-uri 'none'; frame-ancestors 'none'`;

function page(html: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(html, { status, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin", "x-content-type-options": "nosniff",
    "content-security-policy": pagePolicy, ...headers,
  } });
}

/* ---------- the way in and out ---------- */

// What the site may see of the Worker's settings. A provider's key added to staging by mistake is left out here (and
// its calls would be refused above).
const SETTINGS = ["DB", "FILES", "ASSETS", "LIVE", "CONSUMER_EDITOR", "QUICKBOOKS_RECEIPTS", "WORKER_VERSION", "STAGING_LOGIN_SALT", "STAGING_LOGIN_HASH",
  "WRITE_LIMIT_PER_15_MIN", "COOKIE_DOMAIN", "ROTA_HOST", "ADMIN_HOST", "PREVIEW_HOST", "LEGACY_PREVIEW_HOST"] as const;
const siteSettings = new WeakMap<object, Env>();
function settingsFor(raw: Env): Env {
  let env = siteSettings.get(raw);
  if (!env) {
    env = Object.fromEntries(SETTINGS.filter(name => raw[name] !== undefined).map(name => [name, raw[name]])) as unknown as Env;
    env.RESEND_API_KEY = "staging-outbox"; // not a key: it makes the mail code run, into the outbox
    siteSettings.set(raw, env);
  }
  return env;
}

async function respond(req: Request, raw: Env, ctx: ExecutionContext, site: Site, hooks: Hooks): Promise<Response> {
  const url = new URL(req.url);
  if (!HOSTS.has(url.hostname)) return new Response("Not a staging address.", { status: 404 });
  if (url.protocol === "http:") { url.protocol = "https:"; return redirect(url.href, 301); }
  if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
  if (!hasLogin(raw)) return page(noticePage("Staging is closed", "It has no login. Ask Claude to make one and update staging."), 503);
  const env = settingsFor(raw);
  outbox = env.DB;
  if (url.pathname === "/staging/door" && req.method === "POST") return enter(req, env, url, hooks);
  if (url.pathname === "/staging/door.js" && ["GET", "HEAD"].includes(req.method)) return new Response(doorScript, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  if (!await doorOpen(req, env)) return shut(req, env, url);
  if (url.pathname === "/staging/door") return redirect("/");

  const headers = new Headers(req.headers), cookies = incomingCookies(req.headers.get("cookie"));
  if (cookies) headers.set("cookie", cookies); else headers.delete("cookie");
  let inside = new Request(req, { headers });
  if (url.pathname === "/staging" || url.pathname.startsWith("/staging/")) return leave(await stagingPage(inside, env, url, hooks, ctx, site), req, url);
  if (req.method === "GET" && isPage(req, url) && (req.headers.get("accept") || "").includes("text/html") && await stillFilling(inside, env, hooks)) return redirect(fillFirst(url.href));
  if (req.method === "POST" && /^\/api\/auth\/(?:setup|recover)$/.test(url.pathname)) {
    return Response.json({ code: "permission_denied", message: "Staging has one built-in admin. Ask Claude for a new login." }, { status: 403, headers: { "cache-control": "no-store" } });
  }
  if (req.method === "POST" && /^\/api\/(?:wholesale\/)?auth\/login$/.test(url.pathname)) {
    inside = await (await import("./stagingLogin")).siteLogin(inside, env, url.pathname === "/api/auth/login");
  }
  return leave(await site.fetch(inside, env, ctx), req, url);
}

/** Something someone is looking at: not in a frame (the planner, the shop editor), nor HTML a script asked for. */
const isPage = (req: Request, url: URL) => (req.headers.get("sec-fetch-dest") || "document") === "document" && !url.pathname.startsWith("/api/");
const fillFirst = (next: string) => `${STAGING_ORIGINS.staff}/staging/data?next=${encodeURIComponent(next)}`;

/** True for staging's own admin while the sample data is part way, as when the page doing it was closed. One that
 *  stopped at a problem lets them past, to put it right. */
async function stillFilling(req: Request, env: Env, hooks: Hooks): Promise<boolean> {
  const seed = await (await hooks.sampleData()).seedStatus(env);
  if (seed?.phase === "done" || seed?.failed) return false;
  const [{ sessionUser }, { ADMIN }] = await Promise.all([import("./auth"), import("./stagingLogin")]);
  return (await sessionUser(req, env))?.id === ADMIN.id;
}

/** A response from the site, with staging's cookie names and, on a page someone is looking at, the marker. */
function leave(res: Response, req: Request, url: URL): Response {
  if (res.status === 101) return res; // an opened live connection can't be copied
  const out = new Response(res.body, res);
  const cookies = out.headers.getSetCookie();
  out.headers.delete("set-cookie");
  for (const cookie of cookies) {
    const mapped = outgoingCookie(cookie);
    if (mapped) out.headers.append("set-cookie", mapped);
    else console.error(JSON.stringify({ event: "staging_cookie_refused", name: cookie.split("=")[0] }));
  }
  const savedEmail = url.pathname.startsWith("/staging/outbox/") && url.pathname.endsWith("/html"); // shown exactly as it was made
  if (!out.body || savedEmail || !/^text\/html(?:;|$)/i.test(out.headers.get("content-type") || "")) return out;
  out.headers.delete("etag"); out.headers.delete("last-modified");
  const rewriter = new HTMLRewriter().on("html", { element(html) {
    // For the page's own scripts: public/shared/core.js, public/signin.js, Admin's Consumer and CRM pages, the shop editor.
    html.setAttribute("data-cookie-prefix", PREFIX);
    html.setAttribute("data-shop-origin", STAGING_ORIGINS.shop);
    html.setAttribute("data-admin-origin", STAGING_ORIGINS.admin);
  } });
  // A page's links to the live site's own addresses lead to staging's instead. Links made by a page's scripts use the
  // attributes above. The shop editor's canvas (/api/) isn't followed and must show what is saved.
  if (!url.pathname.startsWith("/api/")) {
    for (const [selector, name] of [["a[href], area[href]", "href"], ["form[action]", "action"]]) {
      rewriter.on(selector, { element(element) { const ours = stagingLink(element.getAttribute(name)!); if (ours) element.setAttribute(name, ours); } });
    }
    let inside = ""; // what is in <noscript> arrives as text, in pieces
    rewriter.on("noscript", { text(piece) {
      inside += piece.text;
      if (!piece.lastInTextNode) { piece.remove(); return; }
      piece.replace(inside.replace(/(\s(?:href|action)=")([^"]*)/g, (all, start, link) => { const ours = stagingLink(link); return ours ? start + ours : all; }), { html: true });
      inside = "";
    } });
  }
  // Staging's admin is built in, so there is no setup code to reset a password with.
  if (url.origin === STAGING_ORIGINS.staff && url.pathname === "/signin") rewriter.on('[data-go="recover"]', { element(button) { button.setAttribute("hidden", ""); } });
  if (isPage(req, url)) {
    rewriter.on("head", { element(head) { head.append('<link rel="stylesheet" href="/staging/strip.css">', { html: true }); } })
      .on("body", { element(body) { body.prepend(stripHtml(STAGING_ORIGINS), { html: true }); } });
    if (url.origin === STAGING_ORIGINS.wholesale && url.pathname === "/signin") rewriter.on("#login-intro", { element(intro) { intro.after(tradeHint(STAGING_ORIGINS.staff), { html: true }); } });
  }
  return rewriter.transform(out);
}

type Site = {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  scheduled?: unknown; queue?: unknown; email?: unknown;
};

/** The Worker's handlers: exactly the site's own when live, and the site behind all of the above on staging. */
export function stagingSite<T extends Site>(site: T, hooks: Hooks): T {
  if (!STAGING) return site;
  return {
    async fetch(req: Request, env: Env, ctx: ExecutionContext) {
      let res: Response;
      try { res = await respond(req, env, ctx, site, hooks); }
      catch (error) {
        // Never open because something failed, and never a raw error message.
        console.error(JSON.stringify({ event: "staging_failed", error: (error as Error)?.name }));
        res = new Response("Staging is unavailable for a moment. Try again shortly.", { status: 503, headers: { "retry-after": "15", "cache-control": "no-store" } });
      }
      if (res.status === 101) return res;
      const out = new Response(res.body, res);
      out.headers.set("x-robots-tag", "noindex, nofollow");
      return out;
    },
    // Staging has no schedule, queues or email address: its jobs run from /staging/jobs. If one is ever added by
    // mistake, nothing happens.
    async scheduled() {}, async queue() {},
    async email(message: ForwardableEmailMessage) { message.setReject("Staging doesn't take email."); },
  } as unknown as T;
}
