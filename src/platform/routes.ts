import { wholesalePath } from "../hosts";

export const surfaceHosts = {
  staff: "staffstrangerscoffee.com",
  rota: "rota.staffstrangerscoffee.com",
  admin: "admin.staffstrangerscoffee.com",
  trade: "strangerscoffee.trade",
  consumer: "preview.staffstrangerscoffee.com",
} as const;
export type Surface = keyof typeof surfaceHosts;

export const serviceEntrypoints = {
  CORE: "PlatformCoreV1",
  WORKFORCE: "WorkforceV1",
  TRADE: "TradeV1",
  CRM: "CrmV1",
  CONSUMER: "ConsumerV1",
} as const;
export type Service = keyof typeof serviceEntrypoints;

export const surfaceServices = {
  staff: ["CORE", "WORKFORCE", "TRADE", "CONSUMER"],
  rota: ["CORE", "WORKFORCE"],
  admin: ["CORE", "WORKFORCE", "TRADE", "CRM", "CONSUMER"],
  trade: ["TRADE"],
  consumer: ["CONSUMER"],
} as const satisfies Record<Surface, readonly Service[]>;

const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix + "/");
const isRetailPath = (path: string) =>
  ["/shop", "/consumer-preview", "/consumer-auth", "/consumer-social", "/consumer-media", "/consumer-product-media",
    "/signin-with-chatgpt", "/signout-with-chatgpt", "/account/receipts", "/api/account", "/api/retail"].some(prefix => under(path, prefix)) ||
  /^\/_releases\/[a-f0-9]{20}\/consumer-preview(?:\/|$)/.test(path);

export function canonicalSurface(url: URL): Surface | undefined {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return;
  return (Object.keys(surfaceHosts) as Surface[]).find(surface => surfaceHosts[surface] === url.hostname);
}

function classify(surface: Surface, path: string): Service | undefined {
  if (surface === "consumer") {
    // The branded handler resolves its public/editor slugs and checks consumer identity itself.
    if (under(path, "/api") && !isRetailPath(path)) return;
    if (["/admin", "/rota", "/orders", "/wholesale", "/wholesale-preview", "/_blob"].some(prefix => under(path, prefix))) return;
    return "CONSUMER";
  }
  if (isRetailPath(path)) return;
  if (surface === "trade") {
    if (under(path, "/api") && !under(path, "/api/wholesale") && path !== "/api/errors") return;
    if (["/admin", "/rota", "/orders", "/_blob"].some(prefix => under(path, prefix))) return;
    return "TRADE";
  }

  if (under(path, "/api/admin/crm") || under(path, "/admin/crm-media") || path === "/crm/unsubscribe") {
    return surface === "admin" ? "CRM" : undefined;
  }
  if (path === "/api/admin/search") return surface === "admin" ? "CORE" : undefined;

  // These public callback addresses are configured on Admin. The application
  // still verifies the signature, OAuth state or signed unsubscribe token.
  if (path === "/api/whatsapp/webhook" || under(path, "/api/quickbooks/webhook")) {
    return surface === "admin" ? "TRADE" : undefined;
  }
  if (path === "/api/email/resend-webhook") return surface === "admin" ? "CORE" : undefined;

  if (under(path, "/api/rota") || path === "/email/unsubscribe") return "WORKFORCE";
  if (["/api/auth", "/api/errors", "/api/live", "/api/changes"].some(prefix => under(path, prefix))) return "CORE";

  if (surface === "rota") {
    if (under(path, "/api") || under(path, "/_blob")) return;
    return "WORKFORCE";
  }
  if (surface === "staff") {
    if (["/api/wholesale", "/api/staff-orders", "/wholesale", "/orders"].some(prefix => under(path, prefix))) return "TRADE";
    if (under(path, "/rota")) return "WORKFORCE";
  }
  if (under(path, "/api/admin/wholesale")) return "TRADE";
  if (under(path, "/api/admin/consumer")) return "CONSUMER";
  if (under(path, "/api/admin/users") || under(path, "/api/admin/sites")) return "WORKFORCE";
  if (surface === "admin" && (under(path, "/_blob") || (under(path, "/api") && !under(path, "/api/admin")))) return;
  return "CORE";
}

export function serviceFor(surface: Surface, url: URL, method: string): Service | undefined {
  const canonical = (path: string) => method === "GET" || method === "HEAD" ? wholesalePath(path) : path;
  // A downstream asset router can decode a path. Reject ambiguous ownership and
  // encoded separators at this boundary. Query strings carry signed links unchanged.
  if (/%(?:2f|5c)/i.test(url.pathname)) return;
  let decoded: string;
  try { decoded = decodeURIComponent(url.pathname); } catch { return; }
  const service = classify(surface, canonical(url.pathname));
  return service === classify(surface, canonical(decoded)) ? service : undefined;
}

export function routeNotFound() {
  return new Response("Not found", { status: 404, headers: { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" } });
}
