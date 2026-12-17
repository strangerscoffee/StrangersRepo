import { openWholesaleBasket, openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// Asking for a standing order at checkout (the owner's request, 7 Dec 2026): the customer ticks "Repeat this order" in
// the review and chooses how often; My orders says it's waiting. Admin finds the request in Orders, sets it up with a
// dispatch day ("Set up every 2 weeks" ticks Standing order), or declines it. Phone and iPad, light and dark.
// Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, BUYER;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const ukDay = (ms) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(new Date(ms));
async function page(cookie, viewport, colorScheme) {
  const ctx = await b.newContext({ viewport, isMobile: viewport.width < 1000, hasTouch: viewport.width < 1000, colorScheme });
  const [n, v] = cookie.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  return { ctx, p, errors };
}
const sideways = (p) => p.evaluate(() => Math.max(...[document.documentElement, ...document.querySelectorAll("dialog[open], #sheet")].map(e => e.scrollWidth - e.clientWidth)));
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "repeat.buyer", password: "repeat-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Repeat", contact: "Sam", email: "repeat@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  BUYER = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, BUYER)).body;
  await call("PUT", "/api/wholesale/account", { ifVersion: session.customer.version, address: "1 Market Place, Norwich", postcode: "NR2 1AA" }, BUYER);
});
after(async () => { await b?.close(); await srv?.stop(); });

const screens = [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]];
const placed = [];
for (const [name, viewport] of screens) for (const colorScheme of ["light", "dark"]) {
  test(`customer asks for a standing order at checkout on a ${name} (${colorScheme})`, async () => {
    const { ctx, p, errors } = await page(BUYER, viewport, colorScheme);
    try {
      await p.goto(srv.base + "/wholesale/"); await p.locator(".product-card").first().waitFor();
      await p.locator('#products[aria-busy="false"]').waitFor();
      const card = p.locator(".product-card").first();
      await card.locator("input[type=number]").fill("1"); await card.locator("button[type=submit]").click();
      await p.locator("#basket-count").waitFor();
      await openWholesaleBasket(p);
      await p.locator("#review-order").click(); await p.locator("#review-dialog[open]").waitFor();
      const box = p.locator("#review-standing");
      assert.equal(await box.isVisible(), true);
      assert.equal(await p.locator("#review-standing-every").isVisible(), false, "how often shows once ticked");
      await box.locator(".standing-toggle").click();
      await p.locator("#review-standing-every").waitFor();
      assert.equal(await p.locator('select[name="standingEvery"]').inputValue(), "2");
      await p.locator('select[name="standingEvery"]').selectOption("4");
      await box.scrollIntoViewIfNeeded();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/standing-request-${name}-${colorScheme}.png` });
      assert.ok(await sideways(p) <= 1, "no sideways scroll");
      await p.locator("#submit-preview-order").click();
      await p.locator("#preview-complete:not([hidden])").waitFor();
      assert.match(await p.locator("#complete-note").innerText(), /You asked for this to repeat every 4 weeks/);
      const order = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.business === "Café Repeat" && !placed.includes(o.id));
      placed.push(order.id);
      assert.deepEqual([order.standingRequest.every, order.standingRequest.status, order.standing], [4, "requested", undefined]);
      await p.locator("#review-dialog [data-close]").last().click();
      await openWholesaleOrders(p);
      const history = p.locator(`[data-history-order="${order.id}"]`); await history.waitFor();
      assert.match(await history.innerText(), /You asked for this to repeat every 4 weeks\. Strangers will confirm/);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

test("Admin sets one up with a dispatch day and declines another; on a phone and an iPad, light and dark", async () => {
  for (const [name, viewport] of screens) for (const colorScheme of ["light", "dark"]) {
    const { ctx, p, errors } = await page(ADMIN, viewport, colorScheme);
    await p.goto(srv.base + "/admin#wholesale");
    const panel = p.locator("#wStandingRequests"); await panel.waitFor();
    assert.match(await panel.innerText(), new RegExp(`${placed.length} standing order requests to review`));
    if (process.env.SHOT_DIR) await panel.screenshot({ path: `${process.env.SHOT_DIR}/standing-requests-panel-${name}-${colorScheme}.png` });
    assert.ok(await sideways(p) <= 1);
    await panel.getByRole("button").first().click();
    const sheet = p.locator("#sheet .w-order-sheet"); await sheet.waitFor();
    const request = sheet.locator("#wStandingRequest"); await request.scrollIntoViewIfNeeded();
    assert.match(await request.innerText(), /Café Repeat asked for this order to repeat every 4 weeks/);
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/standing-request-sheet-${name}-${colorScheme}.png` });
    assert.ok(await sideways(p) <= 1);
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  const { ctx, p, errors } = await page(ADMIN, { width: 1280, height: 900 }, "light");
  await p.goto(srv.base + "/admin#wholesale");
  // Approve the first: Set up ticks Standing order at the asked frequency; the admin picks the day and saves.
  await p.locator(`#wStandingRequests [data-id="${placed[0]}"]`).click();
  let sheet = p.locator("#sheet .w-order-sheet"); await sheet.waitFor();
  await sheet.getByRole("button", { name: "Set up every 4 weeks" }).click();
  assert.equal(await p.locator("#wStanding").isChecked(), true);
  assert.equal(await p.locator("#wEvery").inputValue(), "4");
  assert.equal(await p.evaluate(() => document.activeElement.id), "wDispatchDate");
  const day = ukDay(Date.now() + 4 * 864e5);
  await p.locator("#wDispatchDate").fill(day);
  await sheet.locator('button[type="submit"]').click();
  await sheet.waitFor({ state: "detached" });
  await p.locator(".toast, #toast", { hasText: "Standing order set up" }).first().waitFor();
  const approved = (await call("GET", `/api/wholesale/orders/${placed[0]}`)).body.order;
  assert.deepEqual([approved.standing.every, approved.dispatchDate, approved.standingRequest.status], [4, day, "approved"]);

  // Decline the second.
  await p.locator(`#wStandingRequests [data-id="${placed[1]}"]`).click();
  sheet = p.locator("#sheet .w-order-sheet"); await sheet.waitFor();
  await sheet.getByRole("button", { name: "Decline request" }).click();
  const confirm = p.getByRole("dialog", { name: /Decline Café Repeat's standing order request/ }); await confirm.waitFor();
  await confirm.getByRole("button", { name: "Decline request" }).click();
  await p.locator("#sheet .w-schedule", { hasText: "Declined by Admin" }).waitFor();
  const declined = (await call("GET", `/api/wholesale/orders/${placed[1]}`)).body.order;
  assert.deepEqual([declined.standingRequest.status, declined.standing], ["declined", undefined]);
  assert.deepEqual(errors, []);
  await ctx.close();

  // The customer sees the declined one on My orders.
  const c = await page(BUYER, { width: 390, height: 844 }, "light");
  await c.p.goto(srv.base + "/wholesale/"); await c.p.locator(".product-card").first().waitFor();
  await openWholesaleOrders(c.p);
  await c.p.locator(`[data-history-order="${placed[1]}"]`).waitFor();
  assert.match(await c.p.locator(`[data-history-order="${placed[1]}"]`).innerText(), /hasn't been set up as a standing order/);
  assert.match(await c.p.locator(`[data-history-order="${placed[0]}"]`).innerText(), /Standing order, every 4 weeks/);
  assert.deepEqual(c.errors, []);
  await c.ctx.close();
});

async function placeRequest() {
  const { customer } = (await call("GET", "/api/wholesale/session", undefined, BUYER)).body;
  const placed = await call("POST", "/api/wholesale/orders", {
    requestId: crypto.randomUUID(), customerVersion: customer.version, delivery: "Delivery",
    lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }],
    standingRequest: { every: 2 },
  }, BUYER);
  assert.equal(placed.status, 201, placed.text);
  return placed.body.order;
}

async function confirmDecline(p) {
  await p.locator('#sheet [data-sheet="standing-decline"]').click();
  await p.getByRole("dialog", { name: /Decline Café Repeat's standing order request/ }).getByRole("button", { name: "Decline request" }).click();
}

async function openDesktopOrder(p, id) {
  await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
  await p.locator(`[data-act="wh-edit-preview"][data-id="${id}"]`).click();
}

async function holdDecline(p, id) {
  const committed = Promise.withResolvers(), release = Promise.withResolvers();
  await p.route(`**/api/admin/wholesale/orders/${id}`, async route => {
    const response = await route.fetch();
    if (route.request().postDataJSON()?.standingRequest === "decline") {
      committed.resolve(await response.json());
      await release.promise;
    }
    await route.fulfill({ response });
  });
  return { committed: committed.promise, release: release.resolve };
}

test("declining on a phone keeps the order draft, including edits made while it saves", async () => {
  const { id } = await placeRequest();
  const { ctx, p, errors } = await page(ADMIN, { width: 390, height: 844 }, "light");
  const pending = await holdDecline(p, id);
  try {
    await p.goto(srv.base + "/admin#wholesale/orders");
    await p.locator(`#wStandingRequests [data-id="${id}"]`).click();
    const sheet = p.locator("#sheet .w-order-sheet");
    await sheet.getByRole("button", { name: "Set up every 2 weeks" }).click();
    const dispatchDay = ukDay(Date.now() + 4 * 864e5);
    await sheet.locator("#wDispatchDate").fill(dispatchDay);
    await sheet.locator("#wStatus").selectOption("Preparing");
    await confirmDecline(p);
    const { order } = await pending.committed;
    assert.deepEqual([order.standingRequest.status, order.status, order.dispatchDate], ["declined", "New", undefined]);
    // An untouched field should use the latest saved value. A field edited during the request stays a draft.
    await sheet.locator("#wNote").fill("Use the side door");
    const concurrent = await call("PATCH", `/api/admin/wholesale/orders/${id}`, {
      ifVersion: order.version, status: order.status, customerId: order.customerId, trackingUrl: "https://example.com/parcel",
    });
    assert.equal(concurrent.status, 200, concurrent.text);
    pending.release();
    await sheet.locator(".w-schedule", { hasText: "Declined by Admin" }).waitFor();
    assert.equal(await sheet.locator("#wStatus").inputValue(), "Preparing", "the status is still a draft");
    assert.equal(await sheet.locator("#wDispatchDate").inputValue(), dispatchDay);
    assert.equal(await sheet.locator("#wNote").inputValue(), "Use the side door");
    assert.equal(await sheet.locator("#wTrackingUrl").inputValue(), "https://example.com/parcel");
    assert.equal(await p.evaluate(() => document.activeElement.id), "wNote");
    assert.equal(await sheet.locator("#wStanding").isChecked(), false);
    await sheet.getByRole("button", { name: "Save order" }).click();
    await sheet.waitFor({ state: "detached" });
    const saved = (await call("GET", `/api/admin/wholesale/orders?q=${id}`)).body.orders[0];
    assert.deepEqual([saved.status, saved.dispatchDate, saved.note, saved.trackingUrl, saved.standing], ["Preparing", dispatchDay, "Use the side door", "https://example.com/parcel", undefined]);
    assert.deepEqual(errors, []);
  } finally { pending.release(); await ctx.close(); }
});

test("a late decline on desktop leaves the replacement order editor and its draft open", async () => {
  const { id } = await placeRequest();
  const other = await placeRequest();
  const { ctx, p, errors } = await page(ADMIN, { width: 1440, height: 900 }, "light");
  const pending = await holdDecline(p, id);
  try {
    await p.goto(srv.base + "/admin#wholesale/orders");
    await openDesktopOrder(p, id);
    await confirmDecline(p);
    assert.equal((await pending.committed).order.standingRequest.status, "declined");
    await p.keyboard.press("Escape");
    const sheet = p.locator("#sheet .w-order-sheet");
    await sheet.waitFor({ state: "detached" });
    await openDesktopOrder(p, other.id);
    await sheet.locator("#wNote").fill("Draft for the other order");
    pending.release();
    await p.locator(".toast, #toast", { hasText: "Standing order request declined" }).first().waitFor();
    assert.equal(await sheet.locator(".w-id").textContent(), other.id);
    assert.equal(await sheet.locator("#wNote").inputValue(), "Draft for the other order");
    assert.equal(await p.evaluate(() => document.activeElement.id), "wNote");
    assert.deepEqual(errors, []);
  } finally { pending.release(); await ctx.close(); }
});

test("declining still updates the open editor when the order leaves the filtered queue", async () => {
  const { id } = await placeRequest();
  const { ctx, p, errors } = await page(ADMIN, { width: 1440, height: 900 }, "light");
  const pending = await holdDecline(p, id);
  try {
    await p.goto(srv.base + "/admin#wholesale/orders");
    await p.locator('#wOrderStatus').selectOption("New");
    const entry = p.locator(`[data-act="wh-order"][data-id="${id}"]`);
    await openDesktopOrder(p, id);
    const sheet = p.locator("#sheet .w-order-sheet");
    await confirmDecline(p);
    const { order } = await pending.committed;
    const concurrent = await call("PATCH", `/api/admin/wholesale/orders/${id}`, {
      ifVersion: order.version, status: "Preparing", customerId: order.customerId,
    });
    assert.equal(concurrent.status, 200, concurrent.text);
    pending.release();
    await entry.waitFor({ state: "detached" });
    await sheet.locator(".w-schedule", { hasText: "Declined by Admin" }).waitFor({ timeout: 5000 });
    assert.equal(await sheet.locator("#wStatus").inputValue(), "Preparing");
    assert.deepEqual(errors, []);
  } finally { pending.release(); await ctx.close(); }
});

test("a stale decline can reload the current order without losing the draft or overwriting a conflicting edit", async () => {
  const order = await placeRequest();
  const { id, version, customerId } = order;
  const { ctx, p, errors } = await page(ADMIN, { width: 390, height: 844 }, "light");
  try {
    await p.goto(srv.base + "/admin#wholesale/orders");
    await p.locator(`#wStandingRequests [data-id="${id}"]`).click();
    const sheet = p.locator("#sheet .w-order-sheet"), note = sheet.locator("#wNote");
    const draftNote = "Draft note\nUse the <strong>marked</strong> door";
    const savedNote = `Other admin's note\n${"longreference".repeat(22)}`;
    const dispatchDay = ukDay(Date.now() + 4 * 864e5);
    await note.fill(draftNote);
    await sheet.locator("#wDispatchDate").fill(dispatchDay);
    const concurrent = await call("PATCH", `/api/admin/wholesale/orders/${id}`, {
      ifVersion: version, customerId, status: "Preparing", note: savedNote,
    });
    assert.equal(concurrent.status, 200, concurrent.text);
    await confirmDecline(p);
    const reload = sheet.getByRole("button", { name: "Reload latest order" });
    await reload.waitFor({ timeout: 5000 });
    assert.equal(await note.inputValue(), draftNote);
    await reload.click();
    const review = p.getByRole("dialog", { name: "Review conflicting order edits" });
    const reviewText = await review.innerText();
    assert.match(reviewText, /internal note/);
    assert.ok(reviewText.includes(savedNote));
    assert.ok(reviewText.includes(draftNote));
    assert.ok(await sideways(p) <= 1);
    await review.getByRole("button", { name: "Cancel" }).click();
    await p.waitForFunction(() => document.activeElement?.dataset.sheet === "standing-reload" && !document.activeElement.disabled);
    assert.equal(await note.inputValue(), draftNote);
    assert.equal((await call("GET", `/api/admin/wholesale/orders?q=${id}`)).body.orders[0].note, savedNote);
    await reload.click();
    await review.getByRole("button", { name: "Use saved values" }).click();
    await reload.waitFor({ state: "hidden" });
    assert.equal(await sheet.locator("#wStatus").inputValue(), "Preparing");
    assert.equal(await note.inputValue(), savedNote);
    assert.equal(await sheet.locator("#wDispatchDate").inputValue(), dispatchDay);
    await confirmDecline(p);
    await sheet.locator("#wStandingDecision", { hasText: "Declined by Admin" }).waitFor();
    assert.equal(await note.inputValue(), savedNote);
    assert.equal(await sheet.locator("#wDispatchDate").inputValue(), dispatchDay);
    const saved = (await call("GET", `/api/admin/wholesale/orders?q=${id}`)).body.orders[0];
    assert.deepEqual([saved.standingRequest.status, saved.note, saved.dispatchDate], ["declined", savedNote, undefined]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
