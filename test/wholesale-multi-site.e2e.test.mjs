import { openWholesaleAccount, openWholesaleBasket, openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// Order again starts on the site the original order went to, and "Send to more sites" places the same bags as one
// order per ticked location. Phone and iPad, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN, index = 0;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { body: data, cookie: cookieOf(r) };
}
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Wholesale Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
});
after(async () => { await browser?.close(); await srv?.stop(); });
async function buyer({ marketPostcode = "NR3 3AA" } = {}) {
  // All synthetic browsers share the fixture's loopback registration bucket.
  srv.sql("DELETE FROM rate_limits WHERE ip GLOB 'wholesale-register:*'");
  const username = "sites.buyer" + (++index), credentials = { username, password: username + "-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Three Sites Café " + index, contact: "Sam", email: username + "@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  const cookie = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, cookie)).body;
  const site = (name, address, postcode) => ({ name, contact: "Manager", phone: "01603 000000", address, postcode, deliveryNotes: "" });
  const saved = (await call("PUT", "/api/wholesale/account", { ifVersion: session.customer.version, orderingIdentity: session.me.id, address: "1 Main Street", postcode: "NR1 1AA",
    locations: [{ ...session.customer.locations[0], address: "1 Main Street", postcode: "NR1 1AA" }, site("Riverside", "2 River Street", "NR2 2AA"), site("Market", "3 Market Place", marketPostcode)] }, cookie)).body.customer;
  return { cookie, session, customer: saved };
}

test("review shows the full multi-site charge and blocks delivery when a selected site lacks a postcode", { timeout: 60000 }, async () => {
  const { cookie } = await buyer({ marketPostcode: "" });
  const context = await browser.newContext({ viewport: { width: 393, height: 852 } });
  try {
    const [name, value] = cookie.split("=");
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    await page.goto(srv.base + "/wholesale/");
    await page.locator(".product-config").first().locator('[type="submit"]').click();
    await openWholesaleBasket(page);
    await page.locator("#review-order").click();
    const order = page.locator("#submit-preview-order");
    const grand = page.locator("#review-grand");
    const total = page.locator("#review-all-sites");
    const charge = async selector => Number((await page.locator(selector).innerText()).replace(/[^0-9]/g, ""));
    await grand.waitFor();
    assert.equal(await total.isVisible(), false);
    const market = page.locator("#more-site-choices").getByRole("checkbox", { name: /Market/ });
    await market.check();
    assert.equal(await order.isEnabled(), false);
    assert.equal(await total.isVisible(), true);
    assert.match(await total.innerText(), /Total for 2 sites/);
    assert.equal(await charge("#review-all-sites-total"), 2 * await charge("#review-grand"));
    const deliveryTotal = await charge("#review-all-sites-total");
    await page.locator("#review-more-address-note").getByText(/postcode for Market/).waitFor();
    assert.equal((await call("GET", "/api/wholesale/orders", undefined, cookie)).body.orders.length, 0);

    await market.uncheck();
    assert.equal(await order.isEnabled(), true);
    assert.equal(await total.isVisible(), false);
    await market.check();
    await page.locator('#review-form input[value="collection"]').check();
    assert.equal(await order.isEnabled(), true);
    assert.equal(await page.locator("#review-more-address-note").isVisible(), false);
    assert.equal(await charge("#review-all-sites-total"), 2 * await charge("#review-grand"));
    assert.ok(await charge("#review-all-sites-total") < deliveryTotal, "collection removes each site's delivery charge");
    await order.click();
    await page.locator("#complete-message").getByText(/2 orders have been received/).waitFor();
    const orders = (await call("GET", "/api/wholesale/orders", undefined, cookie)).body.orders;
    assert.equal(orders.length, 2);
    assert.ok(orders.every(order => order.delivery === "Roastery collection" && order.deliveryPence === 0));
  } finally { await context.close(); }
});

test('a lost confirmation for the second site is recoverable from the basket without reloading or placing it twice', { timeout: 60000 }, async () => {
  const { cookie, customer } = await buyer();
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, reducedMotion: 'reduce' });
  const releaseLookup = Promise.withResolvers();
  let heldLookup;
  try {
    const [name, value] = cookie.split('=');
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    let submissions = 0;
    await page.route('**/api/wholesale/orders', async route => {
      if (route.request().method() !== 'POST' || ++submissions !== 2) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 201);
      await route.abort('connectionfailed');
    });
    await page.goto(srv.base + '/wholesale/');
    await page.locator('.product-config').first().locator('[type="submit"]').click();
    await openWholesaleBasket(page);
    await page.locator('#review-order').click();
    await page.locator('#more-site-choices').getByText('Riverside', { exact: true }).click();
    await page.locator('#more-site-choices').getByText('Market', { exact: true }).click();
    await page.getByRole('button', { name: 'Place 3 orders' }).click();
    await page.locator('#complete-problem').getByText(/couldn.t confirm the order for Riverside/i).waitFor();
    await page.locator('#preview-complete [data-close]').click();
    await openWholesaleBasket(page);
    const recover = page.locator('#review-order');
    assert.equal(await recover.innerText(), 'Check submitted order');
    assert.equal(await recover.isEnabled(), true);
    const lookup = Promise.withResolvers();
    let checks = 0;
    await page.route('**/api/wholesale/orders/WS-*', route => {
      checks++;
      lookup.resolve();
      heldLookup = releaseLookup.promise.then(() => route.continue());
      return heldLookup;
    });
    await recover.press('Enter');
    await lookup.promise;
    assert.equal(await recover.isDisabled(), true, 'one recovery check runs at a time');
    await page.keyboard.press('Enter');
    releaseLookup.resolve();
    await page.locator('#complete-location').getByText(/Riverside/).waitFor();
    await page.getByRole('button', { name: /Review the remaining orders for Market/ }).click();
    await page.locator('#review-location-name').getByText('Market').waitFor();
    await page.getByRole('button', { name: 'Place order', exact: true }).click();
    await page.locator('#complete-location').getByText(/Market/).waitFor();

    const orders = (await call('GET', '/api/wholesale/orders', undefined, cookie)).body.orders;
    assert.deepEqual(orders.map(order => order.locationId).sort(), customer.locations.map(site => site.id).sort());
    assert.equal(submissions, 3);
    assert.equal(checks, 1);
  } finally { releaseLookup.resolve(); await heldLookup; await context.close(); }
});

test('a rejected second site is recoverable after reload without repeating completed locations', { timeout: 60000 }, async () => {
  const { cookie, customer } = await buyer();
  const context = await browser.newContext({ viewport: { width: 393, height: 852 } });
  try {
    const [name, value] = cookie.split('=');
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    const attempts = [];
    await page.route('**/api/wholesale/orders', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 2) return route.fulfill({ status: 409, json: { message: "The account changed. Review the remaining locations." } });
      return route.continue();
    });
    await page.goto(srv.base + '/wholesale/');
    await page.locator('.product-config').first().locator('[type="submit"]').click();
    await openWholesaleBasket(page);
    await page.locator('#review-order').click();
    await page.locator('#more-site-choices').getByText('Riverside', { exact: true }).click();
    await page.locator('#more-site-choices').getByText('Market', { exact: true }).click();
    await page.getByRole('button', { name: 'Place 3 orders' }).click();
    await page.locator('#complete-problem').getByText(/order for Riverside wasn't placed/i).waitFor();
    await page.reload();
    const stale = await context.newPage();
    await stale.goto(srv.base + '/wholesale/');
    let duplicatePosts = 0;
    await stale.route('**/api/wholesale/orders', route => {
      if (route.request().method() === 'POST') duplicatePosts++;
      return route.continue();
    });
    for (const tab of [page, stale]) {
      await openWholesaleBasket(tab);
      await tab.getByRole('button', { name: 'Review remaining sites', exact: true }).click();
      await tab.locator('#remaining-site-note').getByText(/Already ordered/).waitFor();
      await tab.locator('#review-location-name').getByText('Riverside').waitFor();
      assert.equal(await tab.locator('#more-site-choices .more-site').count(), 1);
    }
    await page.getByRole('button', { name: 'Place 2 orders' }).click();
    await page.locator('#complete-message').getByText(/2 orders have been received/).waitFor();
    await stale.getByRole('button', { name: 'Place 2 orders' }).click();
    await stale.locator('#preview-submit-error').getByText(/remaining orders changed in another tab/).waitFor();
    assert.equal(duplicatePosts, 0, 'the stale tab did not submit a duplicate order or recreate the plan');
    const orders = (await call('GET', '/api/wholesale/orders', undefined, cookie)).body.orders;
    assert.deepEqual(orders.map(order => order.locationId).sort(), customer.locations.map(site => site.id).sort());
    assert.equal(attempts[1].requestId, attempts[2].requestId);
  } finally { await context.close(); }
});

for (const [device, viewport] of [["phone", { width: 393, height: 852 }], ["iPad", { width: 1180, height: 820 }]]) for (const color of ["light", "dark"]) {
  test(`order again follows the original site and sends to more sites (${device}, ${color})`, { timeout: 120000 }, async () => {
    const { cookie, session, customer } = await buyer();
    const riverside = customer.locations.find((l) => l.name === "Riverside"), market = customer.locations.find((l) => l.name === "Market");
    const price = (await call("GET", "/api/wholesale/catalogue", undefined, cookie)).body.products.find((p) => p.prices?.kilo).prices.kilo;
    const productId = (await call("GET", "/api/wholesale/catalogue", undefined, cookie)).body.products.find((p) => p.prices?.kilo).id;
    // A past order to Riverside.
    const first = (await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId, pack: "kilo", grind: "beans", quantity: 3, price }], delivery: "Delivery", customerVersion: customer.version, locationId: riverside.id }, cookie)).body.order;
    const ctx = await browser.newContext({ viewport, colorScheme: color, isMobile: device === "phone", hasTouch: true });
    const [n, v] = cookie.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const page = await ctx.newPage(), errors = []; page.on("pageerror", (e) => errors.push(e.message));
    try {
      await page.goto(srv.base + "/wholesale/"); await page.locator(".product-card").first().waitFor(); await page.locator('#products[aria-busy="false"]').waitFor();
      await openWholesaleOrders(page);
      await page.locator(`[data-reorder="${first.id}"]`).click();
      await page.locator("#reorder-dialog[open]").waitFor();
      await page.locator("#confirm-reorder").click();
      await page.locator("#reorder-dialog").waitFor({ state: "hidden" });
      await openWholesaleBasket(page);
      await page.locator("#review-order").click(); await page.locator("#review-dialog[open]").waitFor();
      // Starts on the site the original order went to.
      assert.equal(await page.locator("#review-location-name").innerText(), "Riverside");
      // The other two sites are offered; tick Market.
      const choices = page.locator("#more-site-choices .more-site");
      assert.equal(await choices.count(), 2);
      assert.equal(await page.locator("#submit-preview-order").innerText(), "Place order");
      await choices.filter({ hasText: "Market" }).click();
      assert.equal(await page.locator("#submit-preview-order").innerText(), "Place 2 orders");
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/multi-site-review-${device}-${color}.png`, fullPage: false });
      await page.locator("#submit-preview-order").click();
      await page.locator("#preview-complete:not([hidden])").waitFor();
      await page.locator("#complete-orders:not([hidden])").waitFor();
      const receipt = await page.locator("#preview-complete").innerText();
      assert.match(receipt, /2 orders have been received/);
      assert.match(receipt, /Riverside[\s\S]*Market/);
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/multi-site-receipt-${device}-${color}.png` });
      const mine = (await call("GET", "/api/wholesale/orders", undefined, cookie)).body.orders.filter((o) => o.id !== first.id);
      assert.deepEqual(mine.map((o) => o.locationSnapshot?.name).sort(), ["Market", "Riverside"]);
      assert.ok(mine.every((o) => o.lines[0].quantity === 3), "the same bags for each site");
      assert.equal(new Set(mine.map((o) => o.id)).size, 2);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, true);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

for (const width of [393, 1440]) {
  test(`a removed coffee cannot silently shrink an interrupted split order (${width}px)`, { timeout: 60000 }, async () => {
    const { cookie, customer } = await buyer();
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    const catalogueRequested = Promise.withResolvers(), catalogueRelease = Promise.withResolvers();
    try {
      const [name, value] = cookie.split('=');
      await context.addCookies([{ name, value, url: srv.base }]);
      const page = await context.newPage();
      const attempts = [];
      await page.route('**/api/wholesale/orders', route => {
        if (route.request().method() !== 'POST') return route.continue();
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 2) return route.fulfill({ status: 409, json: { message: 'The account changed. Review the remaining locations.' } });
        return route.continue();
      });
      await page.goto(srv.base + '/wholesale/');
      const first = page.locator('.product-config').nth(0), second = page.locator('.product-config').nth(1);
      const removedId = await second.getAttribute('data-product');
      const removedName = await page.locator('#name-' + removedId).innerText();
      await first.locator('[type="submit"]').click();
      await second.locator('[type="submit"]').click();
      await openWholesaleBasket(page);
      await page.locator('#review-order').click();
      await page.locator('#more-site-choices').getByText('Riverside', { exact: true }).click();
      await page.getByRole('button', { name: 'Place 2 orders' }).click();
      await page.locator('#complete-problem').getByText(/order for Riverside wasn't placed/i).waitFor();
      await page.locator('#preview-complete [data-close]').click();
      let hideProduct = true;
      await page.route('**/api/wholesale/catalogue', async route => {
        if (!hideProduct) return route.continue();
        const response = await route.fetch();
        const catalogue = await response.json();
        catalogue.products = catalogue.products.filter(product => product.id !== removedId);
        catalogueRequested.resolve();
        await catalogueRelease.promise;
        return route.fulfill({ response, json: catalogue });
      });
      await openWholesaleBasket(page);
      const review = page.getByRole('button', { name: 'Review remaining sites', exact: true });
      await review.press('Enter');
      await catalogueRequested.promise;
      // A queued close event from the first site's receipt can arrive during the next review.
      await page.locator('#review-dialog').evaluate(dialog => new Promise(resolve => {
        dialog.dispatchEvent(new Event('close'));
        requestAnimationFrame(resolve);
      }));
      catalogueRelease.resolve();
      await page.locator('#name-' + removedId).waitFor({ state: 'detached' });
      assert.equal(await page.locator('#review-dialog').isVisible(), false, 'a reduced basket is not offered for the remaining site');
      const notice = page.locator('#remaining-sites-problem');
      await notice.waitFor();
      assert.equal(await notice.evaluate(node => node === document.activeElement), true, 'the blocked keyboard action focuses the notice');
      await page.keyboard.press('Tab');
      assert.equal(await review.evaluate(node => node === document.activeElement), true, 'Tab from the notice reaches Review');
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('#leave-remaining-sites').evaluate(node => node === document.activeElement), true, 'the next Tab reaches Leave');
      assert.ok((await notice.innerText()).includes(removedName), 'the stopped review identifies the missing coffee');
      const confirmed = customer.locations[0];
      assert.match(await notice.innerText(), /This review didn’t send any orders/);
      assert.ok((await notice.innerText()).includes(`Already ordered: ${confirmed.name}`));
      assert.match(await notice.innerText(), /Existing orders won’t change/);
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/trade-continuation-${width}.png` });
      assert.equal(attempts.length, 2);
      const before = (await call('GET', '/api/wholesale/orders', undefined, cookie)).body.orders;
      assert.deepEqual(before.map(order => order.locationId), [confirmed.id]);
      if (width === 1440) {
        const leave = page.locator('#leave-remaining-sites');
        const opened = page.waitForEvent('dialog');
        const clicking = leave.click();
        const confirm = await opened;
        const message = confirm.message();
        await confirm.accept();
        await clicking;
        assert.match(message, /Orders already received by Strangers will not change/);
        await leave.waitFor({ state: 'hidden' });
        assert.equal(await notice.isVisible(), false);
        assert.equal(attempts.length, 2, 'leaving the unplaced sites did not submit another order');
        assert.deepEqual((await call('GET', '/api/wholesale/orders', undefined, cookie)).body.orders, before);
        return;
      }
      hideProduct = false;
      await page.getByRole('button', { name: 'Review remaining sites', exact: true }).click();
      await page.locator('#remaining-site-note').getByText(/Already ordered/).waitFor();
      assert.equal(await notice.isVisible(), false);
      assert.equal(await page.locator('#review-items .review-line').count(), 2);
      await page.getByRole('button', { name: 'Place order', exact: true }).click();
      await page.locator('#complete-location').getByText(/Riverside/).waitFor();
      assert.equal(attempts.length, 3);
      assert.equal(attempts[2].requestId, attempts[1].requestId, 'the original remaining request reference is preserved');
      assert.deepEqual(attempts[2].lines, attempts[1].lines, 'the original coffee lines are preserved');
      const orders = (await call('GET', '/api/wholesale/orders', undefined, cookie)).body.orders;
      assert.deepEqual(orders.map(order => order.locationId).sort(), customer.locations.filter(site => site.name !== 'Market').map(site => site.id).sort());
    } finally { catalogueRelease.resolve(); await context.close(); }
  });
}

for (const [device, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 980 }]]) {
  test(`repeat cancellation keeps the original order and checkout uses the current saved default (${device})`, { timeout: 60000 }, async () => {
    const { cookie, customer } = await buyer();
    const riverside = customer.locations.find(location => location.name === "Riverside");
    const market = customer.locations.find(location => location.name === "Market");
    const { products } = (await call("GET", "/api/wholesale/catalogue", undefined, cookie)).body;
    const product = products.find(entry => entry.prices?.kilo);
    const original = (await call("POST", "/api/wholesale/orders", {
      requestId: crypto.randomUUID(), lines: [{ productId: product.id, pack: "kilo", grind: "beans", quantity: 3, price: product.prices.kilo }],
      delivery: "Delivery", customerVersion: customer.version, locationId: riverside.id,
    }, cookie)).body.order;
    assert.equal(original.locationSnapshot.address, "2 River Street");
    const mobile = device === "phone";
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
    try {
      const [name, value] = cookie.split("=");
      await context.addCookies([{ name, value, url: srv.base }]);
      const page = await context.newPage();
      const act = locator => mobile ? locator.tap() : locator.click();
      const orders = async () => (await call("GET", "/api/wholesale/orders", undefined, cookie)).body.orders;
      const errors = [];
      const submissions = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/wholesale/orders") submissions.push(request.postDataJSON());
      });
      await page.goto(srv.base + "/wholesale/");
      await openWholesaleAccount(page);
      await act(page.locator(`[data-location-default="${market.id}"]`));
      await act(page.locator(`[data-location-remove="${riverside.id}"]`));
      await act(page.getByRole("button", { name: "Remove location", exact: true }));
      await act(page.getByRole("button", { name: "Save details", exact: true }));
      await page.locator("#account-dialog").waitFor({ state: "hidden" });
      const latest = (await call("GET", "/api/wholesale/session", undefined, cookie)).body.customer;
      assert.equal(latest.defaultLocationId, market.id);
      assert.ok(!latest.locations.some(location => location.id === riverside.id));

      await openWholesaleOrders(page);
      const history = page.locator(`[data-history-order="${original.id}"]`);
      await act(history.locator("summary"));
      const details = await history.locator("details").innerText();
      assert.match(details, /Riverside/);
      assert.match(details, /2 River Street/);
      const repeatAction = history.getByRole("button", { name: "Order again" });
      const repeat = page.getByRole("dialog", { name: "Build a repeat basket" });
      for (const dismiss of [
        () => act(repeat.getByRole("button", { name: "Keep current basket" })),
        () => act(repeat.getByRole("button", { name: "Close repeat order" })),
        () => page.keyboard.press("Escape"),
      ]) {
        await act(repeatAction);
        await repeat.waitFor();
        await dismiss();
        await repeat.waitFor({ state: "hidden" });
        assert.equal(await page.locator("#orders-dialog").isVisible(), true);
        assert.equal(await history.locator("details").getAttribute("open"), "");
        await page.waitForFunction(() => document.activeElement?.matches("#orders-dialog [data-reorder]"));
        assert.equal(await repeatAction.evaluate(node => node === document.activeElement), true);
        assert.equal(await page.locator("#basket-count").textContent(), "0");
        assert.equal(submissions.length, 0);
      }
      await act(repeatAction);
      await repeat.getByText(/3 bags available to add/).waitFor();
      await act(repeat.getByRole("button", { name: "Add 3 bags to basket" }));
      await page.locator("#basket-dialog[open]").waitFor();
      assert.equal(await page.locator("#orders-dialog").isVisible(), false);
      assert.equal(await page.locator("#order-items input[type=number]").first().inputValue(), "3");
      await act(page.getByRole("button", { name: "Review order", exact: true }));
      const review = page.getByRole("dialog", { name: "Review your order" });
      await review.waitFor();
      const reviewAddress = await review.locator("#delivery-summary").innerText();
      assert.equal(await review.locator("#review-location-name").innerText(), "Market");
      assert.match(reviewAddress, /3 Market Place.*NR3 3AA/);
      assert.doesNotMatch(reviewAddress, /2 River Street/);
      const choose = review.getByRole("button", { name: "Market" });
      await act(choose);
      const picker = page.locator("#location-choice-dialog[open]");
      assert.equal(await picker.getByRole("radio", { name: /Riverside/ }).count(), 0);
      assert.equal(await picker.getByRole("radio", { name: /Market/ }).isChecked(), true);
      await act(picker.getByRole("button", { name: "Use this location" }));
      const place = review.getByRole("button", { name: "Place order", exact: true });
      assert.equal((await orders()).length, 1);
      assert.equal(submissions.length, 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      if (process.env.SHOT_DIR) {
        await choose.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.SHOT_DIR}/review-${device}.png` });
      }
      await act(place);
      await page.locator("#complete-location", { hasText: /Market/ }).waitFor();
      const saved = await orders();
      assert.equal(saved.length, 2);
      assert.equal(submissions.length, 1);
      assert.equal(submissions[0].locationId, market.id);
      const repeated = saved.find(order => order.id !== original.id);
      assert.equal(repeated.locationSnapshot.address, "3 Market Place");
      assert.equal(repeated.lines[0].quantity, 3);
      assert.equal(saved.find(order => order.id === original.id).locationSnapshot.address, "2 River Street");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
