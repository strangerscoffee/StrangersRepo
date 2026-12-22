// The ordering site's shared wording, window titles and order flow (22 Dec 2026): one name and one look for each thing,
// the order bar on phones, Place order always in view, and nothing typed in Business details lost by a stray tap.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { chooseWholesalePack, openWholesaleAccount, openWholesaleAccountMenu, openWholesaleBasket, openWholesaleOrders } from "./wholesale-ui-helpers.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value)) || "").split(";")[0];
async function call(method, path, body, cookie) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body && JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return { body: result, cookie: cookieOf(response) };
}
const inDays = (n) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + n * 864e5));
const shot = async (page, name) => {
  if (!process.env.WHOLESALE_SCREENSHOT_DIR) return;
  await mkdir(process.env.WHOLESALE_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/consistency-${name}.png` });
};
const layouts = [
  ["phone-light", { viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true, colorScheme: "light" }],
  ["phone-dark", { viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true, colorScheme: "dark" }],
  ["small-phone", { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "light" }],
  ["ipad", { viewport: { width: 820, height: 1180 }, hasTouch: true, colorScheme: "light" }],
  ["desktop", { viewport: { width: 1440, height: 900 }, colorScheme: "dark" }],
];
before(async () => {
  srv = await startServer({ writeLimit: 5000, vars: { WHOLESALE_MINIMUM_ORDER_GRAMS: "6000" } });
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE })).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function customerPage(name, options, { address = "1 Main Street, Norwich", postcode = "NR1 1AA" } = {}) {
  const username = `consistency.${name}`, business = `Riverside ${name}`;
  const customer = (await call("POST", "/api/admin/wholesale/customers", { business, contact: "Sam", email: `${username}@example.test`, status: "Active", paymentTerms: "net-30", address, postcode }, ADMIN)).body.customer;
  const account = (await call("POST", `/api/admin/wholesale/customers/${customer.id}/account`, { username }, ADMIN)).body;
  const { cookie } = await call("POST", "/api/wholesale/auth/change-password", { username, password: account.temporaryPassword, newPassword: `${username}-password` });
  const session = (await call("GET", "/api/wholesale/session", undefined, cookie)).body;
  const { products } = (await call("GET", "/api/wholesale/catalogue", undefined, cookie)).body;
  const order = async (productId, quantity, delivery = "Delivery") => (await call("POST", "/api/wholesale/orders", {
    requestId: crypto.randomUUID(), orderingIdentity: session.me.id, customerVersion: session.customer.version, locationId: "primary",
    lines: [{ productId, pack: "kilo", grind: "beans", quantity, price: products.find((p) => p.id === productId).prices.kilo }], delivery, reference: "",
  }, cookie)).body.order;
  const update = async (id, fields) => {
    const row = (await call("GET", "/api/admin/wholesale", undefined, ADMIN)).body.orders.find((o) => o.id === id);
    return call("PATCH", "/api/admin/wholesale/orders/" + id, { ifVersion: row.version, status: row.status, customerId: row.customerId, note: "", trackingUrl: "", ...fields }, ADMIN);
  };
  const context = await browser.newContext({ reducedMotion: "reduce", ...(process.env.WHOLESALE_SCREENSHOT_DIR ? { deviceScaleFactor: 2 } : {}), ...options });
  const [cookieName, value] = cookie.split("=");
  await context.addCookies([{ name: cookieName, value, url: srv.base }]);
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  const home = async () => { await page.goto(srv.base + "/wholesale/"); await page.locator('#products[aria-busy="false"] .product-card').first().waitFor(); };
  const saved = async () => (await call("GET", "/api/wholesale/session", undefined, cookie)).body.customer;
  return { context, page, errors, order, update, home, saved, business, products };
}
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const inView = (locator) => locator.evaluate((node) => {
  const box = node.getBoundingClientRect(), hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return box.top >= 0 && box.bottom <= innerHeight && (hit === node || node.contains(hit));
});
const titleSize = (page, selector) => page.locator(selector).evaluate((node) => getComputedStyle(node).fontSize);

for (const [name, options] of layouts) {
  const barShown = name !== "desktop";
  test(`${name}: basket progress, Place order in view and a short order number`, { timeout: 120000 }, async () => {
    const { context, page, errors, home } = await customerPage(name, options);
    const title = name === "small-phone" ? "20px" : "22px"; // every pop-up title is one size on a screen
    try {
      await home();
      const bar = page.locator("#mobile-basket"), text = page.locator("#mobile-progress-text"), track = page.locator("#mobile-progress-track");
      assert.equal(await bar.isVisible(), false, "no bar with nothing in the basket");
      assert.equal(await page.getByText("In stock", { exact: true }).count(), 0, "stock is mentioned only when there's a problem");
      const card = page.locator('article[data-product="brazil"]');
      const add = async (quantity) => { await card.locator('input[type="number"]').fill(String(quantity)); await card.locator('button[type="submit"]').click(); };
      await add(2);
      assert.equal(await page.locator("#toast").textContent(), "2 bags of Fazenda Bom Jesus added to your basket.");
      assert.equal(await bar.isVisible(), barShown);
      assert.equal(await text.textContent(), "Add 4 kg to reach the 6 kg minimum");
      if (barShown) {
        assert.equal(await page.locator("#mobile-packs").textContent(), "2 bags · 2 kg");
        assert.equal(await page.locator("#toast").evaluate((node) => getComputedStyle(node).opacity), "0", "the bar shows it, so the message doesn't cover the Add button");
        assert.ok(await track.isVisible());
        await shot(page, `${name}-1-minimum`);
      }
      await add(6);
      assert.equal(await text.textContent(), "Add £106.00 for free delivery");
      if (barShown) await shot(page, `${name}-2-delivery`);
      await openWholesaleBasket(page);
      await page.getByRole("radio", { name: "Collect from the Roastery" }).check();
      assert.equal(await text.textContent(), "Ready to order", "collection is free, so there's nothing to add");
      await page.getByRole("radio", { name: "Delivery", exact: true }).check();
      await page.locator("#basket-dialog [data-close]").click();
      await add(8);
      assert.equal(await text.textContent(), "Free delivery");
      assert.equal(await track.isHidden(), true);
      if (barShown) { await shot(page, `${name}-3-free`); await bar.getByRole("button", { name: "View basket" }).click(); } else await openWholesaleBasket(page);
      assert.equal(await titleSize(page, "#order-title"), title);
      await page.locator("#review-order").click();
      const review = page.getByRole("dialog", { name: "Review your order" });
      await review.waitFor();
      assert.equal(await titleSize(page, "#review-title"), title);
      const place = page.getByRole("button", { name: "Place order" });
      assert.ok(await inView(place), "Place order is in view as the review opens");
      assert.equal(await page.locator("#review-bar-total").textContent(), "£288.00");
      await shot(page, `${name}-4-review`);
      await page.locator("#review-dialog").evaluate((node) => { node.scrollTop = node.scrollHeight; });
      assert.ok(await inView(place), "and still in view at the end");
      await shot(page, `${name}-5-review-end`);
      await place.click();
      const received = page.getByRole("dialog", { name: "Order received" });
      await received.waitFor();
      assert.match(await page.locator("#complete-message").textContent(), /^Thank you\. WS-[0-9A-F]{6} has been received by Strangers\./);
      assert.equal(await page.locator("#review-title").isHidden(), true);
      await shot(page, `${name}-6-received`);
      await received.getByRole("button", { name: "View my orders" }).click();
      await page.getByRole("dialog", { name: "My orders" }).waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 1, "the review and the empty basket are closed");
      assert.ok(await fits(page));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${name}: business details keep what you typed and save locations in one step`, { timeout: 120000 }, async () => {
    const { context, page, errors, home, saved } = await customerPage(`details-${name}`, options);
    try {
      await home();
      const openAccount = async () => { await openWholesaleAccount(page); await page.locator("#account-dialog[open]").waitFor(); };
      const account = page.locator("#account-dialog"), unsaved = page.getByRole("dialog", { name: "Save your changes?" });
      await openAccount();
      await page.locator("#account-dialog [data-close]").first().click();
      await account.waitFor({ state: "hidden" });
      await openAccount();
      const contact = page.locator('#account-form [name="contact"]');
      await contact.fill("Jo Baker");
      await page.locator("#account-dialog [data-close]").first().click();
      await unsaved.waitFor(); await shot(page, `${name}-7-unsaved`);
      await unsaved.getByRole("button", { name: "Keep editing" }).last().click();
      assert.equal(await contact.inputValue(), "Jo Baker");
      await page.keyboard.press("Escape"); await unsaved.waitFor();
      await unsaved.getByRole("button", { name: "Close without saving" }).click();
      await account.waitFor({ state: "hidden" });
      assert.equal((await saved()).contact, "Sam");
      await openAccount();
      assert.equal(await contact.inputValue(), "Sam");
      await contact.fill("Jo Baker");
      await page.locator("#account-dialog [data-close]").first().click();
      await unsaved.getByRole("button", { name: "Save details" }).click();
      await account.waitFor({ state: "hidden" });
      assert.equal((await saved()).contact, "Jo Baker");

      await openAccount();
      await page.locator("#add-location").click();
      for (const [field, value] of Object.entries({ name: "Market Café", address: "3 Market Place", postcode: "NR3 3AA" })) await page.locator(`#location-form [name="${field}"]`).fill(value);
      await page.getByRole("button", { name: "Save location" }).click();
      const note = page.locator("#account-save-note");
      await note.filter({ hasText: "Market Café saved." }).waitFor();
      const market = (await saved()).locations.find((l) => l.name === "Market Café");
      assert.ok(market, "one press saves the location");
      assert.equal(await account.isVisible(), true, "and Business details stays open");
      await shot(page, `${name}-8-location`);
      await page.locator(`[data-location-default="${market.id}"]`).click();
      await note.filter({ hasText: "Market Café is now your default location." }).waitFor();
      assert.equal((await saved()).defaultLocationId, market.id);
      await page.locator(`[data-location-remove="${market.id}"]`).click();
      await page.getByRole("button", { name: "Remove location", exact: true }).click();
      await note.filter({ hasText: "Market Café removed." }).waitFor();
      assert.equal((await saved()).locations.length, 1);
      await page.locator("#account-dialog [data-close]").first().click();
      await account.waitFor({ state: "hidden" });

      // A refused save keeps the location in the form, says so, and can be tried again.
      await openAccount();
      await page.route("**/api/wholesale/account", (route) => route.fulfill({ status: 503, json: { message: "Try again shortly." } }), { times: 1 });
      await page.locator("#add-location").click();
      for (const [field, value] of Object.entries({ name: "Station Café", address: "4 Station Road", postcode: "NR1 1EF" })) await page.locator(`#location-form [name="${field}"]`).fill(value);
      await page.getByRole("button", { name: "Save location" }).click();
      await page.locator("#account-error").filter({ hasText: "Try again shortly." }).waitFor();
      await page.getByText("Not saved yet. Choose Save details.").waitFor();
      await page.locator("#save-account").click();
      await account.waitFor({ state: "hidden" });
      assert.ok((await saved()).locations.some((l) => l.name === "Station Café"));
      assert.ok(await fits(page));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${name}: My orders shows finished orders, standing order steppers and the same names`, { timeout: 120000 }, async () => {
    const { context, page, errors, home, order, update } = await customerPage(`orders-${name}`, options);
    try {
      const standing = await order("house", 8), sent = await order("brazil", 6), collect = await order("brazil", 6, "Roastery collection");
      await update(standing.id, { schedule: { dispatchDate: inDays(3), every: 2 } });
      await update(sent.id, { status: "Dispatched", trackingUrl: "https://example.com/track/1" });
      await home(); await openWholesaleOrders(page);
      const card = (id) => page.locator(`[data-history-order="${id}"]`);
      const last = card(sent.id).locator(".history-progress li").last();
      assert.match(await last.textContent(), /✓Dispatched, completed/);
      assert.equal(await last.getAttribute("aria-current"), "step");
      assert.match(await card(sent.id).locator(".history-summary").first().textContent(), new RegExp(`^${sent.id.slice(0, 9)} · 6 bags · Delivery`));
      assert.match(await card(collect.id).locator(".history-summary").first().textContent(), /Collect from the Roastery/);
      assert.equal(await card(collect.id).locator(".order-state").first().textContent(), "Received");
      await card(sent.id).locator("summary").first().click();
      assert.ok((await card(sent.id).locator(".history-details").textContent()).includes(sent.id), "the full number stays in the details");
      const height = async () => Math.round((await page.locator("#orders-dialog").boundingBox()).height);
      const tall = await height();
      await page.locator("#history-invoices").click();
      await page.locator("#customer-invoices-list a", { hasText: "Contact Strangers" }).waitFor();
      assert.equal(await height(), tall, "the window keeps its height from tab to tab");
      await page.locator("#history-upcoming").click();
      await page.locator("#upcoming-calendar").getByText(standing.id.slice(0, 9), { exact: true }).waitFor();
      assert.equal(await height(), tall);
      assert.equal(await page.locator("#orders-title").textContent(), "My orders");
      await page.locator("#history-orders").click();

      await page.locator(`[data-standing-change="${standing.id}"]`).click();
      await page.locator("#standing-dialog[open]").waitFor();
      assert.equal(await page.locator("#standing-pack").inputValue(), "kilo", "starts on the size the shop shows");
      assert.equal(await page.locator('#standing-coffee option[value="brazil"]').textContent(), "Fazenda Bom Jesus");
      const line = page.locator(".standing-line").first(), input = line.locator("input");
      await line.getByRole("button", { name: /^Increase/ }).click();
      assert.equal(await input.inputValue(), "9");
      assert.match(await page.locator("#standing-total").textContent(), /^9 bags · 9 kg/);
      await page.locator("#standing-add-options button").click();
      assert.equal(await page.locator(".standing-line").count(), 2);
      await page.locator(".standing-line").nth(1).locator("input").fill("6");
      await input.fill("1");
      await line.getByRole("button", { name: /^Decrease/ }).click();
      assert.equal(await input.inputValue(), "0");
      assert.equal(await line.getByText("Left out").isVisible(), true);
      assert.equal(await line.getByRole("button", { name: /^Decrease/ }).isDisabled(), true);
      await shot(page, `${name}-9-standing`);
      await page.getByRole("button", { name: "Save changes" }).click();
      await page.locator("#standing-dialog").waitFor({ state: "hidden" });
      await page.locator(`[data-standing-skip="${standing.id}"]`).click();
      const [skip, danger] = await page.locator("#standing-skip-confirm").evaluate((node) => {
        const probe = Object.assign(document.createElement("i"), { style: "color:var(--sc-bad)" }); document.body.append(probe);
        const colour = getComputedStyle(probe).color; probe.remove();
        return [getComputedStyle(node).backgroundColor, colour];
      });
      assert.equal(skip, danger, "skipping looks as serious as removing");
      await page.locator("#standing-dialog [data-close]").first().click();
      await page.locator("#orders-dialog [data-close]").first().click();
      const footer = page.getByRole("navigation", { name: "Wholesale footer" });
      assert.equal(await footer.getByRole("link", { name: "Help" }).getAttribute("href"), "mailto:sales@strangerscoffee.com");
      await openWholesaleAccountMenu(page);
      assert.equal(await page.locator("#account-help").isVisible(), true);
      await page.keyboard.press("Escape");
      await footer.getByRole("link", { name: "Privacy" }).click();
      await page.waitForURL(/\/wholesale\/privacy$/);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("typed limits still apply to the shop's quantity boxes", { timeout: 60000 }, async () => {
  const { context, page, errors, home } = await customerPage("limits", layouts[0][1]);
  try {
    await home();
    const card = page.locator('article[data-product="brazil"]');
    await chooseWholesalePack(page, card, "quarter");
    await card.locator('input[type="number"]').fill("0");
    assert.equal(await card.locator('button[type="submit"]').isDisabled(), true);
    await page.getByText(/Choose a whole number of bags, from 1 to 999/).first().waitFor();
    assert.equal(await page.locator("#mobile-basket").isHidden(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a wrong number is outlined in red, on the coffee and in the basket", { timeout: 60000 }, async () => {
  for (const [name, options] of [["wrong-light", layouts[0][1]], ["wrong-dark", layouts[4][1]]]) {
    const { context, page, errors, home } = await customerPage(name, options);
    const ring = (input) => input.evaluate((node) => {
      const probe = Object.assign(document.createElement("i"), { style: "color:var(--sc-bad)" }); node.closest("dialog,body").append(probe);
      const bad = getComputedStyle(probe).color, look = getComputedStyle(node); probe.remove();
      return look.borderTopStyle === "solid" && look.borderTopWidth === "2px" && look.borderTopColor === bad;
    });
    try {
      await home();
      const card = page.locator('article[data-product="brazil"]'), typed = card.locator('input[type="number"]');
      await card.locator('button[type="submit"]').click();
      assert.equal(await ring(typed), false);
      await typed.fill("0"); await typed.press("Tab");
      assert.equal(await ring(typed), true, "the coffee's own box");
      await shot(page, `${name}-card`);
      await openWholesaleBasket(page);
      const line = page.locator("#line-qty-0");
      assert.equal(await ring(line), false);
      await line.fill("0"); await line.press("Tab");
      assert.equal(await line.getAttribute("aria-invalid"), "true");
      assert.equal(await ring(line), true, "and the one in the basket");
      assert.equal(await page.locator("#review-order").isDisabled(), true);
      await shot(page, `${name}-basket`);
      await line.fill("6");
      assert.equal(await ring(line), false, "gone once it's right");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

// Each screen, and the size of ordinary words set in the browser (16 is usual).
for (const [width, height, text] of [[390, 844, 24], [390, 664, 24], [390, 664, 16], [320, 568, 16], [844, 390, 16], [1280, 600, 16]]) {
  test(`${width} by ${height} with ${text}px words: coffees in the basket can be seen and changed`, { timeout: 60000 }, async () => {
    const { context, page, errors, home } = await customerPage(`room-${width}-${height}-${text}`, { viewport: { width, height }, hasTouch: width < 1000, isMobile: width < 1000 });
    try {
      await (await context.newCDPSession(page)).send("Page.setFontSizes", { fontSizes: { standard: text, fixed: 13 } });
      await home();
      for (const id of ["brazil", "house"]) await page.locator(`article[data-product="${id}"] button[type="submit"]`).click();
      await openWholesaleBasket(page);
      // How much of something shows, after everything it's inside has cut it.
      const shown = (selector) => page.locator(selector).evaluate((node) => {
        const own = node.getBoundingClientRect(); let top = Math.max(0, own.top), bottom = Math.min(innerHeight, own.bottom);
        for (let around = node.parentElement; around; around = around.parentElement) if (getComputedStyle(around).overflowY !== "visible") { const box = around.getBoundingClientRect(); top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
        return Math.round(bottom - top);
      });
      const list = await shown("#order-items");
      await shot(page, `room-${width}-${height}-${text}`);
      assert.ok(list >= Math.min(190, height - 130), `${list}px of the coffees show as the basket opens`);
      if (height > 500) for (const part of ["input", "[data-remove]"]) assert.ok(await inView(page.locator(`#order-items [data-line] ${part}`).first()), `the first coffee's ${part} needs no scrolling`);
      for (const line of [0, 1]) {
        const input = page.locator(`#line-qty-${line}`), more = page.locator("#order-items [data-line]").nth(line).locator('[data-step="1"]');
        await more.scrollIntoViewIfNeeded(); await more.click();
        assert.equal(await input.inputValue(), "2");
        await input.scrollIntoViewIfNeeded(); assert.ok(await inView(input), `bags of coffee ${line + 1}`);
      }
      await page.getByRole("radio", { name: "Collect from the Roastery" }).check();
      const review = page.locator("#review-order");
      await review.scrollIntoViewIfNeeded(); assert.ok(await inView(review), "and Review order can be reached");
      assert.ok(await inView(page.locator("#basket-dialog [data-close]")), "Close stays in view");
      for (let left = 2; left; left--) {
        const remove = page.locator("#order-items [data-remove]").last();
        await remove.scrollIntoViewIfNeeded(); assert.ok(await inView(remove)); await remove.click();
        assert.equal(await page.locator("#order-items [data-line]").count(), left - 1);
      }
      assert.ok(await fits(page));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("the coffee search is big enough that an iPad doesn't zoom in", { timeout: 60000 }, async () => {
  const { context, page, home } = await customerPage("search", layouts[3][1]);
  try {
    await home();
    await page.locator("#search-toggle").click();
    const search = page.locator("#coffee-search");
    assert.ok(parseFloat(await search.evaluate((node) => getComputedStyle(node).fontSize)) >= 16);
    await page.locator(".catalogue-search").evaluate((node) => Promise.all(node.getAnimations().map((moving) => moving.finished)));
    const [words, room] = await search.evaluate((node) => {
      const pen = document.createElement("canvas").getContext("2d"), look = getComputedStyle(node); pen.font = `${look.fontWeight} ${look.fontSize} ${look.fontFamily}`;
      return [pen.measureText(node.placeholder).width, node.clientWidth];
    });
    assert.ok(words <= room, `what to search for isn't cut off: ${Math.round(words)}px in ${room}px`);
    await shot(page, "search-ipad");
  } finally { await context.close(); }
});

test("signing in with forced colours: a button's outline stands clear of its words", { timeout: 60000 }, async () => {
  const context = await browser.newContext({ ...layouts[0][1], forcedColors: "active" }), page = await context.newPage();
  try {
    await page.goto(srv.base + "/wholesale/signin");
    const button = page.getByRole("button", { name: "Request a wholesale account" });
    await button.waitFor();
    assert.ok(parseFloat(await button.evaluate((node) => getComputedStyle(node).paddingInlineStart)) >= 8);
    await shot(page, "signin-forced");
  } finally { await context.close(); }
});
