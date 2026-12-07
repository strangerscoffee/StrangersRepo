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
  await call("POST", "/api/wholesale/auth/register", { ...credentials, business: "Café Repeat", contact: "Sam", email: "repeat@example.com" }, null);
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
