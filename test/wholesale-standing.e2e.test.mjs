import { openBillingPolicy, saveBillingPolicy } from "./wholesale-ui-helpers.mjs";
import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// Standing orders in a browser: Admin sets a dispatch day and a repeat on a customer order, edits its bags, marks it
// dispatched and finds the next run; the customer sees the day, the schedule and the change on My orders. On a desktop,
// and on a phone and an iPad in light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, A, orderId;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const ukDay = (ms) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(new Date(ms));
const shot = (p, name) => process.env.WHOLESALE_SCREENSHOT_DIR && p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/standing-${name}.png` });
async function page(cookie, viewport, extra = {}) {
  const ctx = await b.newContext({ viewport, ...extra });
  const [n, v] = cookie.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  return { ctx, p, errors };
}
async function placeOrder() {
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  const r = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }], delivery: "Delivery", reference: "Weekly", customerVersion: session.customer.version }, A);
  assert.equal(r.status, 201, r.text); return r.body.order.id;
}
async function openOrder(p, id) {
  await p.goto(srv.base + "/admin#wholesale");
  await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
  await p.locator("#sheet .w-order-sheet").waitFor();
}
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "standing.buyer", password: "standing-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Standing", contact: "Sam", email: "standing@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  await call("PUT", "/api/wholesale/account", { ifVersion: session.customer.version, address: "1 Market Place, Norwich", postcode: "NR2 1AA" }, A);
  orderId = await placeOrder();
});
after(async () => { await b?.close(); await srv?.stop(); });

test("Admin: dispatch day, standing order, edit bags, dispatch makes the next run; the customer sees it", async () => {
  const { ctx, p, errors } = await page(ADMIN, { width: 1280, height: 900 });
  const reads = [];
  p.on("request", request => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/api/admin/wholesale")) reads.push(url);
  });
  await openOrder(p, orderId);
  assert.equal(reads.filter(url => url.pathname === "/api/admin/wholesale/orders").length, 1);
  assert.equal(reads.some(url => ["/api/admin/wholesale", "/api/admin/wholesale/customers/names"].includes(url.pathname) || url.pathname.endsWith("/bag-options")), false);
  const day = ukDay(Date.now() + 3 * 864e5);
  await p.locator("#wDispatchDate").fill(day);
  await p.locator("#wStanding").check();
  await p.locator("#wEvery").selectOption("2");
  // Edit bags keeps what was typed on the order.
  await p.locator('#sheet [data-sheet="edit-lines"]').click();
  await p.locator(".w-lines-sheet").waitFor();
  assert.equal(reads.filter(url => url.pathname === "/api/admin/wholesale/orders/" + orderId + "/bag-options").length, 1);
  assert.equal(reads.some(url => url.pathname === "/api/admin/wholesale"), false);
  await p.locator("[data-line-qty='0']").fill("4");
  await p.locator("#wAddCoffee").selectOption({ label: await p.locator("#wAddCoffee option").nth(1).textContent() });
  await p.locator("#wAddQty").fill("3");
  await p.locator('#sheet [data-sheet="add-line"]').click();
  assert.equal(await p.locator(".w-edit-line").count(), 2);
  assert.match(await p.locator("#wLinesTotal").innerText(), /7 bags/);
  await p.locator('.w-lines-sheet button[type="submit"]').click();
  await p.locator("#sheet .w-order-sheet").waitFor();
  assert.equal(await p.locator("#wDispatchDate").inputValue(), day, "the typed dispatch day came back");
  assert.equal(await p.locator("#wStanding").isChecked(), true);
  assert.match(await p.locator(".w-amended").innerText(), /Bags changed by Admin/);
  assert.equal(await p.locator(".w-packing-line").count(), 2);
  await p.locator('#sheet button[type="submit"]').click();
  await p.locator("#sheet .w-order-sheet").waitFor({ state: "detached" });
  const row = p.locator(`[data-act="wh-order"][data-id="${orderId}"]`);
  await row.locator(".w-dispatch").waitFor(); // the list reloads after saving
  assert.match(await row.innerText(), /Dispatch .* · Standing order, every 2 weeks/);
  // Pack this run and record its delivery with the other courier.
  await row.click();
  const details = p.locator("#sheet .w-order-sheet");
  await details.waitFor();
  assert.equal((await details.locator("#wStatus option").allTextContents()).includes("Dispatched"), false);
  const note = details.locator("#wNote");
  const originalNote = await note.inputValue();
  await note.fill("Draft note while checking the delivery");
  const skip = details.getByRole("button", { name: "Skip this delivery" });
  await skip.press("Enter");
  const confirmation = p.getByRole("dialog", { name: /Skip this delivery for/ });
  await confirmation.waitFor();
  await p.keyboard.press("Escape");
  await confirmation.waitFor({ state: "hidden" });
  await p.waitForFunction(() => document.activeElement.matches('[data-sheet="skip-run"]'));
  assert.equal(await note.inputValue(), "Draft note while checking the delivery");
  await note.fill(originalNote);
  await details.getByRole("button", { name: "Open packing list" }).click();
  const packing = p.locator("#wPackSheet");
  await packing.getByRole("button", { name: "Start preparing" }).click();
  await packing.getByRole("button", { name: "Mark all coffees as bagged" }).click();
  await packing.getByRole("button", { name: "Mark ready" }).click();
  const shipping = p.locator("#wRoyalMailForm");
  await shipping.getByText("Other delivery options", { exact: true }).click();
  await shipping.getByRole("button", { name: "Use another courier" }).click();
  const dispatch = p.locator("#wDispatchOrderForm");
  const trackingUrl = "https://tracking.example.org/parcels/standing-run-1";
  await dispatch.locator("#wDispatchTracking").fill(trackingUrl);
  await dispatch.getByRole("button", { name: "Confirm dispatch" }).click();
  await dispatch.waitFor({ state: "detached" });
  const orders = (await call("GET", "/api/admin/wholesale")).body.orders;
  const sent = orders.find((o) => o.id === orderId);
  assert.equal(sent.status, "Dispatched");
  assert.equal(sent.trackingUrl, trackingUrl);
  const followingRuns = orders.filter((o) => o.previousRunId === orderId);
  assert.equal(followingRuns.length, 1);
  const [next] = followingRuns;
  assert.equal(sent.nextRunId, next.id);
  assert.equal(next.status, "New"); assert.equal(next.dispatchDate, ukDay(Date.parse(day + "T12:00:00Z") + 14 * 864e5));
  assert.equal(next.packs, 7);
  await p.locator(`[data-act="wh-order"][data-id="${next.id}"]`).click();
  assert.match(await p.locator(".w-schedule").innerText(), /run 2/);
  assert.deepEqual(errors, []);
  await ctx.close();

  // The customer's My orders.
  const c = await page(A, { width: 390, height: 844 }, { isMobile: true, hasTouch: true });
  await c.p.goto(srv.base + "/wholesale/"); await c.p.locator(".product-card").first().waitFor();
  await openWholesaleOrders(c.p);
  const card = c.p.locator(`[data-history-order="${orderId}"]`); await card.waitFor();
  assert.match(await card.innerText(), /Dispatch day: .*Standing order, every 2 weeks/);
  assert.match(await card.innerText(), /Updated by Strangers on/);
  assert.doesNotMatch(await card.innerText(), /Admin/);
  assert.equal(await card.locator("[data-order-tracking]").getAttribute("href"), trackingUrl);
  await c.p.locator(`[data-history-order="${next.id}"]`).waitFor();
  await shot(c.p, "customer-phone");
  assert.deepEqual(c.errors, []);
  await c.ctx.close();
});

test("on a phone and an iPad, light and dark", async () => {
  const id = await placeOrder();
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
    const { ctx, p, errors } = await page(ADMIN, viewport, { isMobile: true, hasTouch: true, colorScheme });
    await openOrder(p, id);
    await p.locator(".w-schedule").scrollIntoViewIfNeeded();
    await shot(p, `order-${name}-${colorScheme}`);
    await p.locator('#sheet [data-sheet="edit-lines"]').click(); await p.locator(".w-lines-sheet").waitFor();
    await shot(p, `lines-${name}-${colorScheme}`);
    const overflow = await p.evaluate(() => { const s = document.querySelector("#sheet"); return Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, s.scrollWidth - s.clientWidth); });
    assert.ok(overflow <= 1, `${name} ${colorScheme}: nothing scrolls sideways (${overflow}px)`);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("Admin bag totals follow edits and a late save leaves a newer sheet untouched", async t => {
  const id = await placeOrder();
  const { ctx, p, errors } = await page(ADMIN, {width:1440,height:900});
  t.after(() => ctx.close());
  await p.goto(srv.base + "/admin#wholesale/orders?order=" + id);
  await p.locator('#sheet [data-sheet="edit-lines"]').click();
  const form = p.locator("#sheet .w-lines-sheet");
  const quantity = form.locator('[data-line-qty="0"]');
  await quantity.fill("2.5");
  assert.match(await form.locator("#wLinesTotal").innerText(),/whole bags/);
  await quantity.fill("9");
  assert.equal(await form.locator("#wLinesTotal").innerText(),"9 bags · 9 kg");
  const path = "/api/admin/wholesale/orders/"+id+"/lines";
  await p.route("**"+path,route => route.fulfill({json:{}}),{times:1});
  const save = form.getByRole("button",{name:"Save bags"});
  await save.click();
  await form.getByRole("alert").filter({hasText:"could not be confirmed"}).waitFor();
  assert.equal(await quantity.inputValue(),"9");
  const release = Promise.withResolvers();
  await p.route("**"+path,async route => {
    await release.promise;
    await route.continue();
  },{times:1});
  try {
    const original = await form.elementHandle();
    await Promise.all([p.waitForRequest("**"+path), save.click()]);
    assert.equal(await quantity.isDisabled(),true);
    await p.keyboard.press("Escape");
    await p.locator("#whoBtn").click();
    const close = p.getByRole("button",{name:"Close account menu"});
    await close.waitFor();
    const reply = p.waitForResponse("**"+path);
    release.resolve();
    assert.equal((await reply).status(),200);
    await p.waitForFunction(node => !node.dataset.whBusy, original);
    assert.ok(await close.isVisible());
    assert.deepEqual(errors,[]);
  } finally { release.resolve(); }
});

test("Admin: Every month, Never invoice and Free delivery (the owner's request, 26 Nov 2026)", async () => {
  const id = await placeOrder();
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
    const { ctx, p, errors } = await page(ADMIN, viewport, { isMobile: true, hasTouch: true, colorScheme });
    await openOrder(p, id);
    await p.locator("#wStanding").check();
    assert.ok((await p.locator("#wEvery option").allInnerTexts()).includes("Every month (same date)"));
    assert.deepEqual(errors, []);
    await shot(p, `monthly-${name}-${colorScheme}`);
    await ctx.close();
  }
  const { ctx, p, errors } = await page(ADMIN, { width: 1280, height: 900 });
  await openOrder(p, id);
  const first = ukDay(Date.now()).slice(0, 8) + "01", next = new Date(Date.parse(first + "T12:00:00Z")); next.setUTCMonth(next.getUTCMonth() + 1);
  const day = next.toISOString().slice(0, 10);
  await p.locator("#wDispatchDate").fill(day);
  await p.locator("#wStanding").check();
  await p.locator("#wEvery").selectOption("month");
  await p.locator('#sheet button[type="submit"]').click();
  await p.locator("#sheet .w-order-sheet").waitFor({ state: "detached" });
  const row = p.locator(`[data-act="wh-order"][data-id="${id}"]`);
  await row.locator(".w-dispatch").waitFor();
  assert.match(await row.innerText(), /Standing order, every month/);
  const saved = (await call("GET", `/api/wholesale/orders/${id}`)).body.order;
  assert.equal(saved.standing.every, "month"); assert.equal(saved.dispatchDate, day);
  // The customer's two switches.
  const customerId = saved.customerId;
  await p.goto(srv.base + "/admin#wholesale/customers");
  await p.locator(`[data-act="wh-customer"][data-id="${customerId}"]`).click();
  await p.locator("#wFreeDelivery").check();
  // Their own Royal Mail service, from the choice sheet like payment terms.
  await p.locator('[data-sheet="customer-choice"][data-choice="wRoyalMailService"]').click();
  await p.locator('[data-sheet="customer-choice-apply"][data-value="TPS48"]').click();
  await p.locator("#wRoyalMailServiceValue", { hasText: "TPS48" }).waitFor();
  assert.equal(await p.locator("#wFreeDelivery").isChecked(), true, "choosing a service keeps the other changes");
  await p.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/customer-royal-mail-service.png`, fullPage: false });
  await p.locator('#wCustomerForm button[type="submit"]').first().click();
  await p.locator("#wCustomerForm").waitFor({ state: "detached" });
  await p.locator(`[data-act="wh-customer"][data-id="${customerId}"]`).click();
  const policy = await openBillingPolicy(p);
  await policy.locator('[name="noInvoice"]').check();
  await saveBillingPolicy(p, policy);
  await p.goBack();
  const customer = (await call("GET", "/api/admin/wholesale")).body.customers.find((c) => c.id === customerId);
  assert.equal(customer.noInvoice, true); assert.equal(customer.freeDelivery, true); assert.equal(customer.royalMailService, "TPS48");
  await p.locator(`[data-act="wh-customer"][data-id="${customerId}"]`, { hasText: "Never invoiced · Free delivery · Royal Mail TPS48" }).waitFor(); // after the list reloads
  assert.deepEqual(errors, []);
  await ctx.close();
});
