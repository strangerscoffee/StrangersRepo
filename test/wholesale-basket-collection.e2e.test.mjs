import { openWholesaleBasket } from './wholesale-ui-helpers.mjs';
// The basket asks how the customer will get their order: Delivery (with its charge) or Collect from the Roastery
// (free, and the total says so). The choice carries into the review, is remembered on the device, and the order is
// placed with it. Phone and iPad, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, BUYER;
const buyerCredentials = { username: "collector", password: "collector-password" };
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
before(async () => {
  srv = await startServer({ writeLimit: 2000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Wholesale Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = buyerCredentials;
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Collect Café", contact: "Cal", email: "cal@collect.example" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((row) => row.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  // Starts with no address, as businesses that applied before 17 Dec 2026 did, for the no-delivery-address case.
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.address','','$.postcode','') WHERE kind='customer' AND id='${account.customerId}'`);
  BUYER = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
});
after(async () => { await b?.close(); await srv?.stop(); });

const screens = [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]];
for (const [name, viewport] of screens) for (const colorScheme of ["light", "dark"]) {
  test(`basket: delivery or collect from the Roastery on a ${name} (${colorScheme})`, async () => {
    const ctx = await b.newContext({ viewport, isMobile: true, hasTouch: true, colorScheme });
    const [n, v] = BUYER.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(e.message));
    try {
      await p.goto(srv.base + "/wholesale/"); await p.locator(".product-card").first().waitFor();
      await p.locator('#products[aria-busy="false"]').waitFor();
      const card = p.locator(".product-card").first();
      await card.locator("input[type=number]").fill("1"); await card.locator("button[type=submit]").click();
      await p.locator("#basket-count").waitFor();
      await openWholesaleBasket(p);
      // Delivery first: its charge is shown and explained, and collection is offered.
      assert.equal(await p.locator('input[name="basket-method"][value="dispatch"]').isChecked(), true);
      assert.equal(await p.locator("#basket-delivery-label").innerText(), "Delivery");
      assert.match(await p.locator("#basket-delivery").innerText(), /£7\.44/);
      assert.match(await p.locator("#delivery-note").innerText(), /Collecting from the Roastery is free/);
      // Collect: no charge, and the total is just the coffee.
      await p.locator("#basket-method label", { hasText: "Collect from the Roastery" }).click();
      assert.equal(await p.locator("#basket-delivery-label").innerText(), "Collect from the Roastery");
      assert.equal(await p.locator("#basket-delivery").innerText(), "Free");
      assert.equal(await p.locator("#basket-estimate").innerText(), await p.locator("#subtotal").innerText());
      assert.match(await p.locator("#delivery-note").innerText(), /No delivery charge when you collect from the Roastery/);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/basket-collect-${name}-${colorScheme}.png` });
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, "no sideways scroll");
      // Remembered on this device after a reload.
      await p.reload(); await p.locator(".product-card").first().waitFor(); await p.locator('#products[aria-busy="false"]').waitFor();
      await openWholesaleBasket(p);
      assert.equal(await p.locator('input[name="basket-method"][value="collection"]').isChecked(), true);
      // The review starts on Roastery collection, with no delivery charge, and the order is placed that way.
      await p.locator("#review-order").click(); await p.locator("#review-dialog[open]").waitFor();
      assert.equal(await p.locator('#review-form input[name="delivery"][value="collection"]').isChecked(), true);
      assert.equal(await p.locator("#review-delivery").innerText(), "Free");
      await p.locator("#submit-preview-order").click();
      await p.locator("#preview-complete:not([hidden])").waitFor();
      const orders = (await call("GET", "/api/admin/wholesale")).body.orders.filter((o) => o.business === "Collect Café");
      assert.equal(orders[0].delivery, "Roastery collection");
      assert.equal(orders[0].deliveryPence, 0);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

// Delivery to a location with no address (the owner's report, 26 Nov 2026): the review says so before Place order and
// offers collection, and switching to collection there lets the order go without reopening the basket.
for (const [name, viewport, colorScheme] of [["phone", { width: 390, height: 844 }, "dark"], ["ipad", { width: 820, height: 1180 }, "light"]]) {
  test(`review: no delivery address, switch to collection and order on a ${name} (${colorScheme})`, async () => {
    const ctx = await b.newContext({ viewport, isMobile: true, hasTouch: true, colorScheme });
    const [n, v] = BUYER.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(e.message));
    let posted = 0; p.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/api/wholesale/orders")) posted++; });
    try {
      await p.goto(srv.base + "/wholesale/"); await p.locator('#products[aria-busy="false"]').waitFor();
      const card = p.locator(".product-card").first();
      await card.locator("input[type=number]").fill("1"); await card.locator("button[type=submit]").click();
      await openWholesaleBasket(p);
      await p.locator("#basket-method label", { hasText: "Delivery" }).first().click();
      await p.locator("#review-order").click();
      await p.locator("#review-dialog[open]").waitFor();
      const note = p.locator("#review-address-note");
      await note.waitFor();
      assert.match(await note.innerText(), /no delivery address/);
      assert.equal(await p.locator("#submit-preview-order").isDisabled(), true, "no doomed submission");
      if (process.env.SHOT_DIR) { await note.scrollIntoViewIfNeeded(); await p.waitForTimeout(400); await p.screenshot({ path: `${process.env.SHOT_DIR}/review-no-address-${name}-${colorScheme}.png` }); }
      // Switching to collection in the review itself is enough.
      await p.locator("#review-form .delivery-options label", { hasText: "Collect from the Roastery" }).click();
      assert.equal(await note.isHidden(), true);
      assert.equal(await p.locator("#submit-preview-order").isDisabled(), false);
      // And the note's own button does the same after going back to delivery.
      await p.locator("#review-form .delivery-options label", { hasText: "Delivery" }).click();
      assert.equal(await p.locator("#submit-preview-order").isDisabled(), true);
      await p.locator("#review-collect-instead").click();
      assert.equal(await p.locator('#review-form input[name="delivery"][value="collection"]').isChecked(), true);
      assert.equal(posted, 0);
      await p.locator("#submit-preview-order").click();
      await p.locator("#preview-complete").waitFor({ state: "visible" });
      assert.equal(posted, 1);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

test('editing a basket line keeps the next control usable on the first click', async () => {
  const ctx = await b.newContext({ viewport: { width: 1100, height: 800 } });
  const [name, value] = BUYER.split('=');
  await ctx.addCookies([{ name, value, url: srv.base }]);
  try {
    const page = await ctx.newPage();
    await page.goto(srv.base + '/wholesale/');
    await page.locator('#products[aria-busy="false"]').waitFor();
    const add = page.locator('.product-card:visible button[type=submit]:enabled');
    await add.nth(0).click();
    await add.nth(1).click();
    await openWholesaleBasket(page);
    const lines = page.locator('#order-items [data-line]');
    assert.equal(await lines.count(), 2);
    await lines.first().locator('input').fill('3');
    await lines.nth(1).getByRole('button', { name: /^Remove / }).click();
    assert.equal(await lines.count(), 1, 'a single click commits the first edit and removes the other coffee');
    assert.equal(await lines.first().locator('input').inputValue(), '3');
    assert.equal(await page.locator('#basket-count').textContent(), '3');
    await lines.first().locator('input').fill('4');
    await lines.first().locator('[data-step="1"]').click();
    assert.equal(await lines.first().locator('input').inputValue(), '5');
    assert.equal(await page.locator('#basket-count').textContent(), '5');
    const quantity = lines.first().locator('input');
    await quantity.fill('');
    assert.equal(await page.locator('#review-order').isDisabled(), true);
    assert.equal(await page.locator('#basket-count').textContent(), '5', 'a temporary empty field preserves the last valid quantity');
    await quantity.fill('5');
    assert.equal(await page.locator('#review-order').isEnabled(), true, 'correcting an invalid entry re-enables review');
    await quantity.fill('2');
    const decrease = lines.first().locator('[data-step="-1"]');
    await decrease.focus();
    await page.keyboard.press('Enter');
    assert.equal(await quantity.inputValue(), '1');
    assert.equal(await quantity.evaluate(input => input === document.activeElement), true, 'at the lower limit, focus moves from the disabled step to its quantity');
  } finally { await ctx.close(); }
});

test('a basket change in another tab keeps keyboard focus on the same coffee', async () => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const [name, value] = BUYER.split('=');
  await ctx.addCookies([{ name, value, url: srv.base }]);
  try {
    const page = await ctx.newPage();
    await page.goto(srv.base + '/wholesale/');
    await page.locator('#products[aria-busy="false"]').waitFor();
    const add = page.locator('.product-card:visible button[type=submit]:enabled');
    for (let i = 0; i < 3; i++) await add.nth(i).click();
    const other = await ctx.newPage();
    await other.goto(srv.base + '/wholesale/');
    await other.locator('#products[aria-busy="false"]').waitFor();
    await openWholesaleBasket(page);
    await openWholesaleBasket(other);
    const lines = page.locator('#order-items [data-line]');
    const quantity = lines.nth(1).locator('input');
    const label = await quantity.getAttribute('aria-label');
    await quantity.focus();
    const otherLines = other.locator('#order-items [data-line]');
    await otherLines.first().locator('[data-remove]').click();
    await page.waitForFunction(() => document.querySelectorAll('#order-items [data-line]').length === 2);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), label, 'focus stays on the second coffee after the first is removed elsewhere');
    await otherLines.first().locator('[data-remove]').click();
    await page.waitForFunction(() => document.querySelectorAll('#order-items [data-line]').length === 1);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'your-order', 'when the focused coffee is removed, focus returns to the basket heading');
  } finally { await ctx.close(); }
});

function watchOrderSubmissions(page) {
  let submitted = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/wholesale/orders")) submitted++;
  });
  return () => submitted;
}

async function holdNextBasketCatalogue(page) {
  const held = Promise.withResolvers(), release = Promise.withResolvers(), settled = Promise.withResolvers();
  let request;
  const settleRequest = result => { if (result === request) settled.resolve(); };
  page.on("requestfinished", settleRequest);
  page.on("requestfailed", settleRequest);
  await page.route("**/api/wholesale/catalogue", async route => {
    request = route.request();
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  return {
    held: held.promise,
    release: release.resolve,
    async settle() {
      release.resolve();
      await settled.promise;
      page.off("requestfinished", settleRequest);
      page.off("requestfailed", settleRequest);
      // Let the application handle the fulfilled or aborted fetch.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    },
  };
}

for (const [input, viewport] of [["touch", { width: 390, height: 844 }], ["keyboard", { width: 1200, height: 900 }]]) {
  test(`leaving a basket during Review order on ${input} cancels that review`, async () => {
    const touch = input === "touch";
    const ctx = await b.newContext({ viewport, isMobile: touch, hasTouch: touch });
    const [name, value] = BUYER.split("=");
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage();
    const errors = [];
    const submissions = watchOrderSubmissions(page);
    page.on("pageerror", error => errors.push(error.message));
    let catalogue;
    const openBasket = page.locator(".site-header [data-basket]");
    const basket = page.locator("#basket-dialog");
    const review = page.locator("#review-dialog");
    const reviewOrder = basket.getByRole("button", { name: "Review order" });
    async function activate(control) {
      if (touch) await control.tap();
      else {
        await control.focus();
        await page.keyboard.press("Enter");
      }
    }

    try {
      await page.goto(srv.base + "/wholesale/");
      await page.locator('#products[aria-busy="false"]').waitFor();
      await activate(page.locator(".product-card:visible button[type=submit]:enabled").first());
      await activate(openBasket);
      await basket.waitFor();
      catalogue = await holdNextBasketCatalogue(page);
      await activate(reviewOrder);
      await catalogue.held;
      assert.equal(await reviewOrder.isDisabled(), true, "review is waiting for a fresh catalogue");
      if (touch) await activate(basket.getByRole("button", { name: "Close basket" }));
      else await page.keyboard.press("Escape");
      await basket.waitFor({ state: "hidden" });

      let reference;
      let every;
      if (!touch) {
        await activate(openBasket);
        await basket.waitFor();
        const collect = basket.getByRole("radio", { name: "Collect from the Roastery" });
        await collect.focus();
        await page.keyboard.press("Space");
        await activate(reviewOrder);
        await review.waitFor();
        reference = review.getByRole("textbox", { name: /Purchase reference/ });
        every = review.getByRole("combobox", { name: "How often" });
        await reference.pressSequentially("PO-NEW-42");
        await review.getByRole("checkbox", { name: /Repeat this order/ }).focus();
        await page.keyboard.press("Space");
        await every.focus();
        await page.keyboard.press("ArrowDown");
        assert.equal(await every.inputValue(), "4");
      }

      await catalogue.settle();
      if (touch) {
        assert.equal(await review.isVisible(), false, "the discarded review must not open over the catalogue");
        assert.equal(await openBasket.evaluate(button => button === document.activeElement), true);
      } else {
        assert.equal(await reference.inputValue(), "PO-NEW-42", "the older catalogue must not reset the new review");
        assert.equal(await every.inputValue(), "4");
        assert.equal(await every.isVisible(), true);
        assert.equal(await every.evaluate(select => select === document.activeElement), true);
      }
      assert.deepEqual(errors, []);
      assert.equal(submissions(), 0);
    } finally {
      catalogue?.release();
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await ctx.close();
    }
  });
}

test("a catalogue 401 only redirects the active basket review", { timeout: 30000 }, async () => {
  const ctx = await b.newContext();
  const page = await ctx.newPage();
  const submissions = watchOrderSubmissions(page);
  const held = Promise.withResolvers(), checkPrevious = Promise.withResolvers();
  const previousStatus = Promise.withResolvers(), releasePrevious = Promise.withResolvers();
  const signIn = /\/wholesale\/signin$/;
  async function renewSession() {
    const { cookie } = await call("POST", "/api/wholesale/auth/login", buyerCredentials, null);
    const [name, value] = cookie.split("=");
    await ctx.addCookies([{ name, value, url: srv.base }]);
    return cookie;
  }

  try {
    const previous = await renewSession();
    await page.addInitScript(() => {
      const send = window.fetch;
      let tracking = false;
      window.addEventListener("fixture:hold-previous-review", () => { tracking = true; }, { once: true });
      window.fetch = async function (input, options) {
        if (!tracking || input !== "/api/wholesale/catalogue") return send.call(this, input, options);
        tracking = false;
        // Let the old response reach the shared fetch wrapper after its signal is aborted.
        const response = await send.call(this, input, { ...options, signal: undefined });
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.documentElement.dataset.previousReviewSettled = "true";
        }));
        return response;
      };
    });
    await page.goto(srv.base + "/wholesale/");
    await page.locator('#products[aria-busy="false"]').waitFor();
    await page.locator(".product-card:visible button[type=submit]:enabled").first().click();
    await openWholesaleBasket(page);
    await page.evaluate(() => dispatchEvent(new Event("fixture:hold-previous-review")));
    await page.route("**/api/wholesale/catalogue", async route => {
      held.resolve();
      await checkPrevious.promise;
      const response = await route.fetch();
      previousStatus.resolve(response.status());
      await releasePrevious.promise;
      await route.fulfill({ response });
    }, { times: 1 });

    const reviewOrder = page.getByRole("button", { name: "Review order" });
    await reviewOrder.click();
    await held.promise;
    await call("POST", "/api/wholesale/auth/logout", {}, previous);
    checkPrevious.resolve();
    assert.equal(await previousStatus.promise, 401);
    await page.getByRole("button", { name: "Close basket" }).click();

    const current = await renewSession();
    await openWholesaleBasket(page);
    await page.getByRole("radio", { name: "Collect from the Roastery" }).check();
    await reviewOrder.click();
    const review = page.getByRole("dialog", { name: "Review your order" });
    await review.waitFor();
    const previousFinished = Promise.any([
      page.waitForURL(signIn, { timeout: 5000 }),
      page.locator("html[data-previous-review-settled]").waitFor({ state: "attached", timeout: 5000 }),
    ]);
    releasePrevious.resolve();
    await previousFinished;
    assert.equal(new URL(page.url()).pathname, "/wholesale/", "an old 401 leaves the renewed session in place");
    assert.ok(await review.isVisible());

    await page.getByRole("button", { name: "Close order review" }).click();
    await call("POST", "/api/wholesale/auth/logout", {}, current);
    await Promise.all([page.waitForURL(signIn), reviewOrder.click()]);
    assert.equal(submissions(), 0);
  } finally {
    checkPrevious.resolve();
    releasePrevious.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await ctx.close();
  }
});

test("editing a quantity during a touch review keeps the invalid entry and keyboard focus", async () => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const [name, value] = BUYER.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  const submissions = watchOrderSubmissions(page);
  let catalogue;
  try {
    await page.goto(srv.base + "/wholesale/");
    await page.locator('#products[aria-busy="false"]').waitFor();
    await page.locator(".product-card:visible button[type=submit]:enabled").first().tap();
    await page.locator(".site-header [data-basket]").tap();
    const reviewOrder = page.getByRole("button", { name: "Review order" });
    catalogue = await holdNextBasketCatalogue(page);
    await reviewOrder.tap();
    await catalogue.held;
    const quantity = page.locator('#order-items input[type="number"]');
    await quantity.fill("0");
    assert.equal(await quantity.getAttribute("aria-invalid"), "true");
    await catalogue.settle();
    assert.equal(await page.locator("#review-dialog").isVisible(), false);
    assert.equal(await quantity.inputValue(), "0");
    assert.equal(await quantity.getAttribute("aria-invalid"), "true");
    assert.equal(await quantity.evaluate(input => input === document.activeElement), true);
    assert.equal(await reviewOrder.isDisabled(), true);
    await quantity.fill("2");
    await reviewOrder.tap();
    await page.getByRole("dialog", { name: "Review your order" }).waitFor();
    assert.match(await page.locator("#review-items").innerText(), /2 ×/);
    assert.equal(submissions(), 0);
  } finally {
    catalogue?.release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await ctx.close();
  }
});

test("a fresh catalogue removing one of two coffees requires a second review", async () => {
  const ctx = await b.newContext({ viewport: { width: 1100, height: 800 } });
  const [name, value] = BUYER.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  const submissions = watchOrderSubmissions(page);
  try {
    await page.goto(srv.base + "/wholesale/");
    await page.locator('#products[aria-busy="false"]').waitFor();
    const forms = page.locator(".product-config:visible").filter({ has: page.locator('button[type="submit"]:enabled') });
    const removed = await forms.nth(1).getAttribute("data-product");
    const removedName = await page.locator(`[id="name-${removed}"]`).innerText();
    const kept = await forms.first().getAttribute("data-product");
    const keptName = await page.locator(`[id="name-${kept}"]`).innerText();
    await forms.first().locator('button[type="submit"]').click();
    await forms.nth(1).locator('button[type="submit"]').click();
    await openWholesaleBasket(page);
    const lines = page.locator("#order-items [data-line]");
    assert.equal(await lines.count(), 2);
    await page.route("**/api/wholesale/catalogue", async route => {
      const response = await route.fetch();
      const catalogue = await response.json();
      catalogue.products = catalogue.products.filter(product => product.id !== removed);
      await route.fulfill({ response, json: catalogue });
    });

    const reviewOrder = page.getByRole("button", { name: "Review order" });
    const review = page.locator("#review-dialog");
    await reviewOrder.click();
    await lines.nth(1).waitFor({ state: "detached" });
    assert.equal(await review.isVisible(), false, "a smaller basket needs the buyer's confirmation");
    assert.ok(await page.locator("#basket-dialog").isVisible());
    assert.ok((await lines.first().innerText()).includes(keptName));
    await page.getByRole("status").filter({ hasText: removedName }).first().waitFor();
    assert.equal(submissions(), 0);

    await reviewOrder.click();
    await review.waitFor();
    assert.deepEqual(await review.locator("#review-items h3").allTextContents(), [keptName]);
    assert.equal(submissions(), 0);
  } finally {
    await ctx.close();
  }
});
