import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { appForHost, appLinks, wholesalePath, isWholesaleCode, isPublicCode } from "../src/hosts.ts";

const canonical = "strangerscoffee.trade", legacy = "preview.staffstrangerscoffee.com";
const rota = "rota.staffstrangerscoffee.com", admin = "admin.staffstrangerscoffee.com";
let srv, customerCookie;
async function call(method, path, body, cookie) {
  const response = await fetch(srv.base + path, { method, redirect: "manual", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text(); let data; try { data = JSON.parse(text); } catch {}
  return { response, data, text };
}
before(async () => { srv = await startServer({ host: canonical, vars: { PREVIEW_HOST: canonical, LEGACY_PREVIEW_HOST: legacy, ADMIN_HOST: admin } }); });
after(async () => { await srv?.stop(); });

test("wholesale domain: only the canonical customer hostname serves wholesale and staff links stay on the staff domain", () => {
  for (const host of [canonical, canonical.toUpperCase()]) {
    assert.equal(appForHost(host, rota, admin, canonical, legacy), "preview");
    assert.deepEqual(appLinks(new URL(`https://${host}/`), rota, admin, canonical, legacy), { rota: `https://${rota}/`, admin: `https://${admin}/`, diary: "https://staffstrangerscoffee.com/", preview: "/" });
  }
  for (const host of [legacy, legacy.toUpperCase()]) {
    assert.equal(appForHost(host, rota, admin, canonical, legacy), "retail");
    assert.equal(appLinks(new URL(`https://${host}/`), rota, admin, canonical, legacy).preview, undefined);
    assert.equal(isPublicCode("retail", "/wholesale/wholesale.js"), false);
  }
  assert.equal(appLinks(new URL(`https://${admin}/`), rota, admin, canonical, legacy).preview, `https://${canonical}/`);
  assert.equal(appForHost("strangerscoffee.trade.evil.example", rota, admin, canonical, legacy), "diary");
  assert.equal(wholesalePath("/wholesale-preview/order.js"), "/wholesale/order.js");
  assert.equal(wholesalePath("/wholesale-preview-other/order.js"), "/wholesale-preview-other/order.js");
  for (const path of ["/wholesale/catalogue.js", "/wholesale/index.html", "/wholesale/images/brazil.webp", "/admin/admin.js"]) assert.equal(isWholesaleCode(path), false, path);
  for (const [app, available] of [["preview", true], ["diary", true], ["retail", false], ["admin", false], ["rota", false]]) {
    assert.equal(isPublicCode(app, "/wholesale/account-details.js"), available, app);
  }
  assert.equal(isPublicCode("diary", "/wholesale/catalogue.js"), false, "source prices are not public bootstrap code");
  assert.equal(isPublicCode("diary", "/wholesale/images/catalogue-photo.png"), false, "a catalogue photo never enters the generic public code allowlist");
});

test("wholesale assets: expired sessions can load the entire app graph at new and cached URLs without exposing data", async () => {
  for (const path of ["/shop/", "/shop/catalogue.json", "/shop/instagram.json"]) {
    assert.equal((await call("GET", path)).response.status, 404, "the retail preview is served only on its own address");
  }
  for (const prefix of ["/wholesale/", "/wholesale-preview/"]) {
    for (const file of ["wholesale.js", "order.js", "grinds.js", "shipping.js", "limits.js", "catalogue-ui.js", "account-details.js", "signin.js", "terms.js", "wholesale.css", "catalogue.css"]) {
      const result = await call("GET", prefix + file + "?v=cached-version");
      assert.equal(result.response.status, 200, prefix + file);
      assert.match(result.response.headers.get("content-type"), file.endsWith(".js") ? /javascript/ : /text\/css/);
      assert.doesNotMatch(result.text, /<!doctype html>/i);
      assert.equal(result.response.headers.get("location"), null);
      assert.match(result.response.headers.get("cache-control"), /private.*immutable/);
      if (file === "order.js") assert.doesNotMatch(result.text, /from\s+["']\.\/catalogue\.js["']/);
    }
    for (const privateFile of ["catalogue.js", "images/brazil.webp"]) {
      const result = await call("GET", prefix + privateFile);
      assert.equal(result.response.status, 302); assert.equal(result.response.headers.get("location"), "/signin");
      assert.match(result.response.headers.get("cache-control"), /no-store/);
    }
    const head = await call("HEAD", prefix + "wholesale.js");
    assert.equal(head.response.status, 200); assert.match(head.response.headers.get("content-type"), /javascript/); assert.equal(head.text, "");
  }
  for (const path of ["/api/wholesale/catalogue", "/api/wholesale/orders", "/api/wholesale/invoices"]) assert.equal((await call("GET", path)).response.status, 401, path);
  const source = await call("GET", "/wholesale-preview/order.js?v=old");
  const canonical = await call("GET", "/wholesale/order.js?v=new");
  assert.equal(source.text, canonical.text, "one physical copy serves the compatibility alias");
});

test("wholesale paths: old page links retain reset, invitation and order queries at their new address", async () => {
  for (const suffix of ["?reset=" + "a".repeat(64), "?invite=" + "b".repeat(64), "?order=WS-existing"]) {
    const result = await call("GET", "/wholesale-preview/signin" + suffix);
    assert.equal(result.response.status, 302); assert.equal(result.response.headers.get("location"), "/wholesale/signin" + suffix);
    assert.match(result.response.headers.get("cache-control"), /no-store/);
    assert.equal(result.response.headers.get("referrer-policy"), "no-referrer");
  }
  const page = await call("GET", "/wholesale-preview/?order=WS-existing");
  assert.equal(page.response.headers.get("location"), "/wholesale/?order=WS-existing");
  const signin = await call("GET", "/signin");
  assert.equal(signin.response.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await call("GET", "/wholesale/signin?reset=legacy-fixture")).response.headers.get("referrer-policy"), "no-referrer");
  assert.doesNotMatch(signin.text, /\/wholesale-preview\//);
  assert.match(signin.text, /src="(?:\/wholesale\/signin\.js\?v=[a-zA-Z0-9_-]+|\/_releases\/[a-f0-9]{20}\/wholesale\/signin\.js)"/);
  assert.match(signin.text, /data-sc-app="wholesale"/);
});

test("wholesale domain: customer-only sign-in and approval work without exposing staff setup or data", async () => {
  const home = await call("GET", "/");
  assert.equal(home.response.status, 302); assert.equal(home.response.headers.get("location"), "/signin");
  const icon = await call("GET", "/favicon.ico"); assert.equal(icon.response.status,200); assert.match(icon.response.headers.get("content-type"),/^image\//);
  const signin = await call("GET", "/signin");
  assert.equal(signin.response.status, 200); assert.match(signin.text, /Wholesale sign-in/);
  // The privacy policy is public: QuickBooks and anyone requesting an account read it signed out.
  assert.match(signin.text, /href="privacy">Privacy</);
  for (const path of ["/privacy", "/privacy.html"]) {
    const privacy = await call("GET", path);
    assert.equal(privacy.response.status, 200, path); assert.match(privacy.text, /<h1 id="privacy-title">Privacy policy<\/h1>/);
    assert.match(privacy.response.headers.get("cache-control"), /no-store/);
    assert.match(privacy.text, /href="\.\/">Back to Strangers Wholesale/);
  }
  // So are the terms (Intuit asks for an end-user licence page): the same wording as the pop-up, from terms.js.
  for (const path of ["/terms", "/terms.html"]) {
    const terms = await call("GET", path);
    assert.equal(terms.response.status, 200, path); assert.match(terms.text, /Wholesale Coffee Order Terms and Conditions<\/h1>/);
    assert.match(terms.text, /id="terms-page"/); assert.match(terms.text, /src="(?:\/wholesale\/terms\.js\?v=[a-zA-Z0-9_-]+|\/_releases\/[a-f0-9]{20}\/wholesale\/terms\.js)"/);
    assert.match(terms.response.headers.get("cache-control"), /no-store/);
  }
  const focus = await call("GET", "/shared/focus.js");
  assert.equal(focus.response.status, 200); assert.match(focus.response.headers.get("content-type"), /javascript/);
  assert.match(focus.text, /data-sc-pointer/);
  // The shared colours, parts and mark hold no data, so they load on this address before anyone signs in too.
  for (const [path, type, words] of [["/shared/tokens.css", /css/, /--sc-text/], ["/shared/parts.css", /css/, /\.sc-panel/], ["/shared/parts.js", /javascript/, /SCParts/], ["/mark.svg", /svg/, /<svg/]]) {
    const shared = await call("GET", path);
    assert.equal(shared.response.status, 200, path); assert.match(shared.response.headers.get("content-type"), type); assert.match(shared.text, words);
  }
  const staff = await call("GET", "/wholesale/staff-signin");
  const target = new URL(staff.response.headers.get("location"));
  assert.equal(target.origin, "https://staffstrangerscoffee.com"); assert.equal(target.pathname, "/signin"); assert.equal(target.searchParams.get("next"), "https://staffstrangerscoffee.com/wholesale/");
  assert.equal((await call("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE })).response.status, 404);
  const credentials = { address: "1 Test Street, Norwich", postcode: "NR1 1AA", username: "trade.buyer", password: "trade-buyer-password", business: "Trade café", contact: "Buyer", email: "buyer@example.com" };
  assert.equal((await call("POST", "/api/wholesale/auth/register", credentials)).response.status, 201);
  assert.equal((await call("POST", "/api/wholesale/auth/login", credentials)).data.code, "approval_pending");
  // Only this isolated test database: emulate the existing Admin approval on the staff host.
  srv.sql("UPDATE wholesale_accounts SET approval_status = 'approved', active = 1; UPDATE wholesale_preview SET data = json_set(data, '$.status', 'Active') WHERE kind = 'customer';");
  const login = await call("POST", "/api/wholesale/auth/login", credentials);
  assert.equal(login.response.status, 200, login.text);
  const cookie = login.response.headers.getSetCookie().find((value) => value.startsWith("sf_wholesale_session="));
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Lax/); assert.doesNotMatch(cookie, /Domain=/i);
  customerCookie = cookie.split(";")[0];
  const profile = await call("GET", "/api/wholesale/session", undefined, customerCookie);
  assert.equal(profile.data.customer.business, "Trade café"); assert.equal(profile.data.me.role, "wholesale"); assert.equal(profile.data.links.admin, undefined);
  assert.equal((await call("GET", "/", undefined, customerCookie)).response.status, 200);
  assert.equal((await call("GET", "/api/wholesale/catalogue", undefined, customerCookie)).data.products.length, 14);
  for (const prefix of ["/wholesale/", "/wholesale-preview/"]) {
    const source = await call("GET", prefix + "catalogue.js", undefined, customerCookie);
    assert.equal(source.response.status, 200, "old cached module imports still work with a valid session");
    assert.match(source.response.headers.get("content-type"), /javascript/);
    assert.match(source.response.headers.get("cache-control"), /private.*no-store/);
    assert.match(source.text, /export const products = /);
    assert.match(source.text, /"id":"brazil"/);
  }
  for (const asset of ["catalogue.css", "catalogue-ui.js"]) {
    const loaded = await call("GET", "/wholesale/" + asset, undefined, customerCookie);
    assert.equal(loaded.response.status, 200, asset);
    assert.doesNotMatch(loaded.text, /<!doctype html>/i, asset + " serves code rather than a redirect page");
  }
  for (const path of ["/api/auth/me", "/api/admin/wholesale", "/api/admin/users", "/api/db/get", "/api/rota/week", "/api/staff-orders/orders", "/api/live"]) {
    assert.equal((await call("GET", path, undefined, customerCookie)).response.status, 404, path);
  }
  const payload = { requestId: crypto.randomUUID(), lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 1, price: 1800 }], delivery: "Roastery collection", customerVersion: profile.data.customer.version };
  const ordered = await call("POST", "/api/wholesale/orders", payload, customerCookie);
  assert.equal(ordered.response.status, 201, ordered.text); assert.equal(ordered.data.order.business, "Trade café");
  assert.equal((await call("POST", "/api/wholesale/orders", payload, customerCookie)).data.order.id, ordered.data.order.id);
  assert.equal((await call("GET", "/api/wholesale/orders", undefined, customerCookie)).data.orders.length, 1);
  assert.equal((await call("GET", "/api/wholesale/invoices", undefined, customerCookie)).response.status, 200);
  assert.equal((await call("POST", "/api/wholesale/auth/logout", {}, customerCookie)).response.status, 200);
  assert.equal((await call("GET", "/api/wholesale/catalogue", undefined, customerCookie)).response.status, 401);
});

test("staff can use wholesale on the staff hostname after signing in", async () => {
  const fixture = await startServer({
    host: "staffstrangerscoffee.com",
    vars: { PREVIEW_HOST: canonical, LEGACY_PREVIEW_HOST: legacy, ADMIN_HOST: admin },
  });
  try {
    const setup = await fetch(fixture.base + "/api/auth/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }),
    });
    assert.equal(setup.status, 200);
    const cookie = setup.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(";")[0];
    const headers = { cookie };
    const page = await fetch(fixture.base + "/wholesale/", { headers, redirect: "manual" });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /data-sc-app="wholesale"/);
    const session = await (await fetch(fixture.base + "/api/wholesale/session", { headers })).json();
    assert.equal(session.me.role, "admin");
    assert.equal(session.preview, true);
    const foreignCheckout = await fetch(fixture.base + "/api/wholesale/orders", {
      method: "POST",
      headers: { cookie, origin: `https://${legacy}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(foreignCheckout.status, 403);
    assert.equal((await foreignCheckout.json()).code, "bad_origin");
  } finally {
    await fixture.stop();
  }
});
