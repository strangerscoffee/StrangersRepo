// Zettle (PayPal Point of Sale) connection check (the owner's request, 22 Dec 2026).
// Stage one of shop sales in Insights: an admin-only, read-only look at a few days of
// Zettle receipts to learn how a multi-site account marks which shop each sale came
// from. Nothing is saved. The API key (READ:PURCHASE only) and client ID are Worker
// secrets added by the host; neither is ever returned, logged or stored.
import { ApiError, json, type Env } from "./http";

const OAUTH = "https://oauth.zettle.com";
const PURCHASES = "https://purchase.izettle.com";
const PRODUCTS = "https://products.izettle.com";
const FINANCE = "https://finance.izettle.com";
const SITE_WORDS = /site|location|store|shop|unit|register|device|terminal|organi[sz]ation|venue|branch/i;

export function zettleBases(env: Env) {
  const test = env.SLACK_TEST_HOOKS === "1" && env.ZETTLE_TEST_URL;
  return test ? { oauth: env.ZETTLE_TEST_URL!, purchases: env.ZETTLE_TEST_URL!, products: env.ZETTLE_TEST_URL!, finance: env.ZETTLE_TEST_URL! } : { oauth: OAUTH, purchases: PURCHASES, products: PRODUCTS, finance: FINANCE };
}

export function zettleConfigured(env: Env) {
  return !!(env.ZETTLE_CLIENT_ID && env.ZETTLE_API_KEY);
}

export async function zettleToken(env: Env): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    // Pasted secrets can pick up spaces or a new line at either end.
    client_id: env.ZETTLE_CLIENT_ID!.trim(), assertion: env.ZETTLE_API_KEY!.replace(/\s+/g, ""),
  });
  const res = await fetch(zettleBases(env).oauth + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  if (!res.ok) {
    // Zettle's own reason code (such as invalid_grant or invalid_client), letters and underscores only: never the key.
    const reason = String((await res.json<{ error?: unknown }>().catch(() => ({} as { error?: unknown }))).error || "").replace(/[^a-z_]/gi, "").slice(0, 40);
    throw new ApiError(502, "zettle_refused", `Zettle refused the API key (${res.status}${reason ? `, ${reason}` : ""}). Check the client ID and API key in Cloudflare: they must come from the same key.`);
  }
  const data = await res.json<{ access_token?: string }>().catch(() => ({} as { access_token?: string }));
  if (!data.access_token) throw new ApiError(502, "zettle_refused", "Zettle gave no access token.");
  return data.access_token;
}

type Tally = Record<string, Record<string, number>>;
function add(t: Tally, field: string, value: unknown) {
  if (value === undefined || value === null || value === "") return;
  const v = typeof value === "object" ? JSON.stringify(value).slice(0, 300) : String(value).slice(0, 120);
  (t[field] ||= {})[v] = (t[field][v] || 0) + 1;
}

// Every field that could name a site, with how often each value appears. Money,
// products and payment details are left out: only what can tell the shops apart.
export function siteClues(purchases: Record<string, unknown>[]) {
  const keys: Record<string, number> = {}, values: Tally = {};
  for (const p of purchases) {
    for (const [k, v] of Object.entries(p)) {
      keys[k] = (keys[k] || 0) + 1;
      if (SITE_WORDS.test(k) || k === "userDisplayName" || k === "userId" || k === "source") add(values, k, v);
    }
    const gps = p.gpsCoordinates as { latitude?: number; longitude?: number } | undefined;
    if (gps && typeof gps.latitude === "number" && typeof gps.longitude === "number")
      add(values, "gpsCoordinates (3 dp)", `${gps.latitude.toFixed(3)},${gps.longitude.toFixed(3)}`);
    for (const line of (p.products as Record<string, unknown>[] | undefined) || []) {
      for (const [k, v] of Object.entries(line)) if (SITE_WORDS.test(k)) add(values, "products." + k, v);
    }
  }
  return { keys, values };
}

export async function zettleCheck(env: Env, now = Date.now()) {
  if (!zettleConfigured(env)) throw new ApiError(409, "zettle_not_configured", "Add the ZETTLE_CLIENT_ID and ZETTLE_API_KEY secrets in Cloudflare first.");
  const access = await zettleToken(env);
  const auth = { authorization: "Bearer " + access };
  const self = await fetch(zettleBases(env).oauth + "/users/self", { headers: auth }).then(r => r.ok ? r.json<Record<string, unknown>>() : null).catch(() => null);
  const startDate = new Date(now - 3 * 86400000).toISOString().slice(0, 16);
  const res = await fetch(`${zettleBases(env).purchases}/purchases/v2?startDate=${encodeURIComponent(startDate)}&limit=1000&descending=true`, { headers: auth });
  if (!res.ok) throw new ApiError(502, "zettle_refused", `Zettle refused to list purchases (${res.status}). Check the key can read purchases.`);
  const data = await res.json<{ purchases?: Record<string, unknown>[] }>();
  const purchases = data.purchases || [];
  return {
    from: startDate, purchases: purchases.length,
    account: self ? { organizationUuid: self.organizationUuid ?? null } : null,
    ...siteClues(purchases),
  };
}

export async function handleZettle(req: Request, env: Env, route: string): Promise<Response | null> {
  if (route !== "insights/zettle/check") return null;
  if (req.method !== "GET") throw new ApiError(405, "method_not_allowed", "Use GET.");
  return json(await zettleCheck(env));
}
