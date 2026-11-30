// "Mark dispatched without a scan" (the owner's request, 30 Nov 2026): a Ready delivery order whose postage was bought
// in Click & Drop (no booking on the website) is marked dispatched by an admin from the Royal Mail shipping sheet with
// its Royal Mail tracking link, which "Use another courier" refuses. Phone, iPad and desktop, light and dark.
// Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, A;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
async function readyOrder() {
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  const placed = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }], delivery: "Delivery", customerVersion: session.customer.version }, A);
  assert.equal(placed.status, 201, placed.text);
  let order = placed.body.order;
  for (const status of ["Preparing", "Ready"]) {
    const r = await call("PATCH", `/api/admin/wholesale/orders/${order.id}`, { ifVersion: order.version, status, customerId: order.customerId, note: "" });
    assert.equal(r.status, 200, r.text); order = r.body.order;
  }
  return order.id;
}
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "manual.buyer", password: "manual-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { ...credentials, business: "Café Manual", contact: "Sam", email: "manual@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  await call("PUT", "/api/wholesale/account", { ifVersion: session.customer.version, address: "1 Market Place, Norwich", postcode: "NR2 1AA" }, A);
});
after(async () => { await b?.close(); await srv?.stop(); });

const screens = [
  ["phone", { width: 390, height: 844 }, { isMobile: true, hasTouch: true }, "light"],
  ["iPad", { width: 820, height: 1180 }, { isMobile: true, hasTouch: true }, "dark"],
  ["desktop", { width: 1280, height: 900 }, {}, "dark"],
  ["desktop", { width: 1280, height: 900 }, {}, "light"],
];
for (const [name, viewport, extra, colorScheme] of screens) {
  test(`Admin marks a Click & Drop parcel dispatched without a scan (${name}, ${colorScheme})`, async () => {
    const id = await readyOrder();
    const ctx = await b.newContext({ viewport, colorScheme, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale");
    await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
    const details = p.locator("#sheet .w-order-sheet");
    await details.waitFor();
    await details.locator("#wAdminJourney button").first().click();
    const shipping = p.locator("#wRoyalMailForm");
    await shipping.getByText("Other delivery options", { exact: true }).click();
    await shipping.getByRole("button", { name: "Mark dispatched without a scan" }).click();
    const dispatch = p.locator("#wDispatchOrderForm");
    await dispatch.waitFor();
    assert.match(await p.locator("#sheetTitle").innerText(), /Dispatched without a scan/);
    const link = "https://www.royalmail.com/track-your-item#/tracking-results/PK006165419GB";
    await dispatch.locator("#wDispatchTracking").fill(link);
    await dispatch.getByRole("button", { name: "Mark dispatched" }).click();
    assert.match(await dispatch.locator("#wErr").innerText(), /Tick to confirm/);
    await dispatch.locator("#wManualConfirm").check();
    // The confirmation and button stay inside the screen.
    const box = await dispatch.getByRole("button", { name: "Mark dispatched" }).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width);
    await dispatch.getByRole("button", { name: "Mark dispatched" }).click();
    await dispatch.waitFor({ state: "detached" });
    const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Dispatched");
    assert.equal(saved.trackingUrl, link);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

// "Local delivery (no tracking)" (the owner's request, 30 Nov 2026): delivered by us or a local courier, nothing to
// enter; the order is dispatched with no tracking link and invoicing follows as usual. Admin and the staff orders page.
for (const [name, viewport, extra, colorScheme] of [screens[0], screens[1], screens[2]]) {
  test(`Admin records a local delivery with no tracking (${name}, ${colorScheme})`, async () => {
    const id = await readyOrder();
    const ctx = await b.newContext({ viewport, colorScheme, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale");
    await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
    await p.locator("#sheet .w-order-sheet #wAdminJourney button").first().click();
    const shipping = p.locator("#wRoyalMailForm");
    await shipping.getByText("Other delivery options", { exact: true }).click();
    await shipping.getByRole("button", { name: "Local delivery (no tracking)" }).click();
    const dispatch = p.locator("#wDispatchOrderForm");
    await dispatch.waitFor();
    assert.match(await p.locator("#sheetTitle").innerText(), /Local delivery/);
    assert.equal(await dispatch.locator("#wDispatchTracking").count(), 0, "nothing to enter");
    await dispatch.getByRole("button", { name: "Confirm dispatch" }).click();
    await dispatch.waitFor({ state: "detached" });
    const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Dispatched");
    assert.ok(!saved.trackingUrl);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
  test(`Staff orders page records a local delivery with no tracking (${name}, ${colorScheme})`, async () => {
    const id = await readyOrder();
    const ctx = await b.newContext({ viewport, colorScheme, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/orders");
    await p.locator(`[data-order-id="${id}"]`).click();
    await p.locator(extra.isMobile ? "#orderDialog" : "#packingDesk").locator("[data-royal-mail]").click();
    await p.getByRole("dialog", { name: "Royal Mail" }).getByRole("button", { name: "Local delivery (no tracking)" }).click();
    const dispatch = p.getByRole("dialog", { name: "Local delivery" });
    assert.equal(await dispatch.locator("#deskTracking").count(), 0, "nothing to enter");
    const confirm = dispatch.getByRole("button", { name: "Mark dispatched" });
    assert.equal(await confirm.isEnabled(), true);
    const box = await confirm.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width);
    await confirm.click();
    await dispatch.waitFor({ state: "hidden" });
    const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Dispatched");
    assert.ok(!saved.trackingUrl);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}
