// The Sample data page used as an admin would, then every main screen of each app opened with what it made. Run with
// `npm run test:e2e`; set STAGING_SHOTS to a folder to keep pictures.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { ORIGIN, PASSWORD, places, startStaging, watch } from "./staging-fixture.mjs";
import { openWholesaleAccountMenu, openWholesaleBasket } from "./wholesale-ui-helpers.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

const PAGE = ORIGIN + "/staging/data";
const PHONE = { width: 390, height: 844 }, IPAD = { width: 820, height: 1180 }, DESKTOP = { width: 1366, height: 900 };
let site, browser;

before(async () => {
  site = await startStaging({ https: true });
  await site.open();
  const { port } = await site.runtime.ready;
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    // Every address, whatever it is, leads to this machine, so a mistake here can't reach a real site.
    args: ["--no-proxy-server", `--host-resolver-rules=MAP * 127.0.0.1:${port}`],
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name))),
  });
});
after(async () => {
  await browser?.close();
  await site?.stop();
  assert.deepEqual(site?.outside, []);
});

async function open(options = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: DESKTOP, ...options });
  const page = await context.newPage(), faults = watch(context);
  page.setDefaultTimeout(20_000);
  return { context, page, faults };
}
/** The closed page's form. */
async function openStaging(page) {
  await page.getByLabel("Username").fill("strangers");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
}
/** As someone who has opened staging and signed out of its admin. */
async function signIn(page, username, url = ORIGIN + "/signin") {
  const [name, value] = site.door.split("=");
  await page.context().addCookies([{ name, value, domain: ".dev.staffstrangerscoffee.com", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
  await page.goto(url);
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(PASSWORD);
  await page.locator("#password").press("Enter");
  await page.waitForURL((address) => !address.pathname.endsWith("/signin"));
}
let shots = 0;
async function shoot(page, name) {
  if (process.env.STAGING_SHOTS) await page.screenshot({ path: `${process.env.STAGING_SHOTS}/${String(++shots).padStart(2, "0")}-${name.replace(/\W+/g, "-")}.png` });
}
async function shootBoth(page, name) {
  for (const colorScheme of ["dark", "light"]) { await page.emulateMedia({ colorScheme }); await page.waitForTimeout(500); await shoot(page, `${name} ${colorScheme}`); }
}
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
/** Opens each address, waits for the page to go quiet, and checks it shows what was made, without a fault or a spill. */
async function visit(page, faults, app, screens) {
  for (const [hash, text] of screens) {
    await page.goto(app + hash);
    const [words, frame] = [].concat(text); // a second value names the frame it's in
    const shown = (frame ? page.frameLocator(frame) : page).locator("body").getByText(words).locator("visible=true").first();
    await shown.waitFor().catch(() => assert.fail(`${app}${hash} doesn't show ${text}`));
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {}); // the embedded rota keeps one request open
    assert.ok(await wide(page) <= 0, `${app}${hash} is wider than the screen`);
    assert.equal(await page.locator("#sc-error").count(), 0, `${app}${hash} shows an error`);
    assert.deepEqual(faults, [], app + hash);
    await shoot(page, (new URL(app).pathname.replace(/\W/g, "") || "diary") + hash);
  }
}

for (const [size, options] of Object.entries({ phone: { viewport: PHONE, isMobile: true, hasTouch: true }, desktop: { viewport: DESKTOP } })) {
  test(`the first sign-in fills staging by itself, then opens the page asked for: ${size}`, async () => {
    await (await site.db()).prepare("DROP TABLE IF EXISTS staging_seed").run(); // as if nothing had been filled
    let { context, page, faults } = await open(options);
    // One answer lost on the way back, as when the signal drops: the server did the work, the page never heard. (Done in
    // the page, because a request replayed by the test itself would leave from this machine, not the test browser.)
    await page.addInitScript(() => {
      if (location.pathname !== "/staging/data") return;
      const real = window.fetch; let steps = 0;
      window.fetch = async (...args) => { const answer = await real(...args); if (++steps === 4) throw new TypeError("Failed to fetch"); return answer; };
    });
    await page.goto(ORIGIN + "/orders"); await shootBoth(page, "closed " + size);
    await openStaging(page);
    await page.waitForURL(PAGE + "?next=**");
    await page.getByRole("heading", { name: "Getting staging ready" }).waitFor();
    await page.waitForFunction(() => document.getElementById("bar")?.value > 0);
    assert.equal(await page.getByLabel("Password").count(), 0, "it asks for nothing");
    await page.getByText("tilly.marsh").waitFor(); await page.getByText("larkspur.hotel").waitFor();
    assert.ok(await wide(page) <= 0); await shootBoth(page, "filling " + size);

    // The tab closed part way, then staging opened as usual: it carries on by itself.
    const at = await page.evaluate(() => document.getElementById("bar").value);
    await page.close();
    page = await context.newPage(); page.setDefaultTimeout(20_000);
    await page.goto(ORIGIN + "/orders#customers"); await page.waitForURL(PAGE + "?next=**");
    await page.waitForFunction((before) => document.getElementById("bar")?.value >= before, at);
    await page.waitForURL(ORIGIN + "/orders#customers", { timeout: 120_000 }); // the part asked for, as well
    await page.getByText("Windmill Street Social").locator("visible=true").first().waitFor();
    assert.ok(await wide(page) <= 0); await shootBoth(page, "first screen " + size);
    // The page that did it isn't behind the Back button.
    await page.goto(PAGE); await page.getByRole("heading", { name: "Sample data" }).waitFor();
    assert.equal(await page.locator("#working").isVisible(), false);
    assert.ok(await wide(page) <= 0); await shootBoth(page, "sample data " + size);
    assert.deepEqual(faults, []);
    await context.close();
  });
}

test("a problem while filling says so, and offers to try again or start again", async () => {
  const { context, page } = await open({ viewport: PHONE });
  await signIn(page, "strangers");
  await page.goto(PAGE);
  let refuse = true;
  await page.route(PAGE, (route) => route.request().method() === "POST" && refuse ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "seed_failed", message: "Rota: something went wrong" }) }) : route.fallback());
  const again = page.getByRole("button", { name: "Start again" });
  await again.click();
  assert.equal(await page.locator("#problem").isVisible(), false, "not without its confirmation");
  await page.getByLabel("Clear everything on staging and fill it again").check(); await again.click();
  await page.getByRole("alert").getByText("Rota: something went wrong").waitFor();
  await page.getByRole("button", { name: "Try again" }).waitFor(); await again.waitFor();
  assert.equal(await page.getByRole("link", { name: "Open staging as it is" }).getAttribute("href"), "/");
  assert.ok(await wide(page) <= 0); await shoot(page, "problem");
  refuse = false;
  await page.unroute(PAGE);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForURL(ORIGIN + "/", { timeout: 120_000 });
  await context.close();
});

const DIARY = [["#day", /Opening/], ["#week", /End-of-week checks/], ["#history", /./], ["#extras", "Extra checks"], ["#cleaning", /Cleaning/], ["#prove", /Prove it/], ["#allergens", /Allergens/], ["#templog", /Temperature/], ["#deliveries", /Deliver/], ["#maintenance", /Maintenance/], ["#fire", /Fire/], ["#accidents", /Accident/], ["#staff", /Training/i], ["#more", /More/]];
const DIARY_MANAGERS = [["#inspect", /./], ["#eho", /EHO|inspection/i], ["#plans", /HACCP/], ["#suppliers", /Supplier/], ["#contacts", /Contacts/], ["#onboarding", /Onboarding/i], ["#review", /review/i], ["#setup", /Setup|Settings/i]];
const ROTA_STAFF = [["#mine", /My shifts/], ["#leave", "Holidays"], ["#swaps", "Open shifts"], ["#avail", "When I can work"], ["#profile", "My profile"], ["#sick", /sick/i], ["#extra", /extra hours/i]];

test("staff on a phone: the diary, their rota and wholesale orders", async () => {
  const { context, page, faults } = await open({ viewport: PHONE, hasTouch: true, isMobile: true });
  await signIn(page, "tilly.marsh");
  await visit(page, faults, ORIGIN + "/", DIARY);
  await visit(page, faults, ORIGIN + "/orders", [["", "Windmill Street Social"], ["#tabs", "Tide Table"], ["#customers", "Larkspur Hotel"], ["#email", "Coffee order for this week"]]);
  await visit(page, faults, places.rota, ROTA_STAFF);
  await context.close();
});

test("a manager on an iPad in the dark: the diary's management pages and their own rota", async () => {
  const { context, page, faults } = await open({ viewport: IPAD, colorScheme: "dark" });
  await signIn(page, "marlow.finch");
  await visit(page, faults, ORIGIN + "/", [...DIARY.slice(0, 2), ...DIARY_MANAGERS]);
  await visit(page, faults, places.rota, ROTA_STAFF.slice(0, 3));
  await context.close();
});

test("an admin: the whole rota and every section of Admin", async () => {
  const { context, page, faults } = await open();
  await signIn(page, "rowan.ashby");
  await visit(page, faults, ORIGIN + "/", [["#firelog", /Fire safety records/], ["#accidents", /Accident/]]);
  await visit(page, faults, places.rota, [["#week", "Tilly Marsh"], ["#requests", "Elsie Thorne"], ["#leave", "Callum Wick"], ["#leave-admin", "Holiday management"], ["#hours", "Fergus Holt"], ["#settings", "Roastery"]]);
  await visit(page, faults, places.admin, [
    ["#overview", /Needs attention/i], ["#schedule/week", ["Tilly", "iframe"]], ["#schedule/requests", ["Elsie Thorne", "iframe"]], ["#people", "Tilly Marsh"], ["#sickness", "Nora Quill"],
    ["#wholesale/orders", "Windmill Street Social"], ["#wholesale/orders/all", "Larkspur Hotel"], ["#wholesale/catalogue", "House Blend"], ["#wholesale/insights", /site orders since/],
    ["#roasting", /SAMPLE-HB-1/], ["#payment-hub", "Payment Hub"], ["#payment-hub/invoices", /SAMPLE0010\d\d/], ["#payment-hub/accounts", "Larkspur Hotel"], ["#payment-hub/payments", /Payment/], ["#wholesale/tabs", "Tide Table"],
    ["#crm", /Customers/], ["#crm/customers", "Harbour Lamp Cafe"], ["#consumer", /Online shop|Shop/], ["#activity", /Activity/], ["#settings", "Settings"], ["#settings/sites", "Roastery"], ["#settings/data", /Backup/i],
  ]);
  await context.close();
});

test("a made-up person can look up who else to sign in as, from the yellow bar", async () => {
  const { context, page, faults } = await open({ viewport: PHONE, isMobile: true, hasTouch: true });
  await signIn(page, "tilly.marsh");
  await page.locator("#sc-staging").getByRole("link", { name: "Logins", exact: true }).click();
  await page.waitForURL(PAGE); await page.getByText("larkspur.hotel").waitFor();
  assert.equal(await page.getByRole("button").count(), 0, "only strangers can start again");
  assert.ok(await wide(page) <= 0); await shootBoth(page, "sample data for anyone");
  // And the ordering site says it where it's needed.
  await page.goto(ORIGIN + "/wholesale/signin"); await page.getByText("sign in as larkspur.hotel").waitFor();
  assert.ok(await wide(page) <= 0); await shootBoth(page, "ordering sign-in");
  await page.getByRole("link", { name: "More businesses" }).click(); await page.waitForURL(PAGE);
  assert.deepEqual(faults, []);
  await context.close();
});

test("wholesale customers: their coffee, their orders, and the ones with something different", async () => {
  for (const [username, viewport, look] of [
    ["harbour.lamp", DESKTOP, async (page) => { await page.getByText("Sample announcement").waitFor(); await page.goto("about:blank"); await page.goto(places.wholesale + "#orders"); await page.getByText("PO-5013").first().waitFor(); }],
    ["bramble.and", PHONE, async (page) => { await page.getByText("Bramble and Slate House Blend").first().waitFor(); }],
    ["nettle.row", IPAD, async (page) => { assert.equal(await page.locator("main").getByText(/£\d/).locator("visible=true").count(), 0, "no prices"); }],
  ]) {
    const { context, page, faults } = await open({ viewport });
    await signIn(page, username, ORIGIN + "/wholesale/signin");
    await page.getByText("Fazenda Bom Jesus").first().waitFor();
    await look(page);
    await page.waitForLoadState("networkidle");
    await shoot(page, "wholesale " + username);
    assert.ok(await wide(page) <= 0, username); assert.deepEqual(faults, [], username);
    await context.close();
  }
});

const at = (page) => page.url().slice(ORIGIN.length);
const marker = (page) => page.locator("#sc-staging");
const shielded = (page) => page.locator("#sc-session-shield[open]");
/** Signs in on the wholesale site's own page, whoever else is signed in. */
async function asCustomer(page, username) {
  await page.goto(ORIGIN + "/wholesale/signin");
  await page.locator("#username").fill(username); await page.locator("#password").fill(PASSWORD); await page.locator("#password").press("Enter");
  await page.waitForURL(places.wholesale); await page.locator('#products[aria-busy="false"]').waitFor();
}

for (const [size, options] of Object.entries({ phone: { viewport: PHONE, isMobile: true, hasTouch: true }, iPad: { viewport: IPAD, hasTouch: true, colorScheme: "dark" }, desktop: { viewport: DESKTOP } })) {
  test(`a customer's order reaches staff and Admin, and its emails open the right pages: ${size}`, async () => {
    const { context, page, faults } = await open(options);
    // Staging's own admin is signed in to the staff sites as well, as the owner would be.
    await page.goto(ORIGIN + "/wholesale/signin"); await openStaging(page); await page.waitForURL(ORIGIN + "/wholesale/signin");
    await asCustomer(page, "larkspur.hotel");
    const card = page.locator(".product-card").first();
    await card.locator("input[type=number]").fill("9"); await card.locator("button[type=submit]").click();
    await openWholesaleBasket(page);
    await page.locator("#review-order").click(); await page.locator("#review-dialog[open]").waitFor();
    await page.locator("#submit-preview-order").click();
    const receipt = page.locator("#preview-complete:not([hidden])"); await receipt.waitFor();
    const short = /WS-[A-F0-9]{6}/.exec(await receipt.innerText())[0];
    assert.ok(await wide(page) <= 0); await shoot(page, "order placed " + size);
    const { id } = await (await site.db()).prepare("SELECT id FROM wholesale_preview WHERE id LIKE ?").bind(short + "%").first();

    await page.goto(places.orders);
    await page.locator(`[data-order-id="${id}"]`).locator("visible=true").first().waitFor(); await shoot(page, "order on staff orders " + size);
    await page.goto(places.admin + "#wholesale/orders");
    await page.locator(`[data-id="${id}"]`).locator("visible=true").first().waitFor(); await shoot(page, "order in Admin " + size);

    await page.goto(ORIGIN + "/staging/outbox");
    for (const [subject, link, opens] of [["Order confirmed: 9 bags", places.wholesale + "#orders", "My orders"], ["New wholesale order: Larkspur Hotel · 9 bags", `${ORIGIN}/orders#${id}`, "Order details"]]) {
      await page.getByRole("link", { name: subject }).first().click();
      const [designed] = await Promise.all([context.waitForEvent("page"), page.getByRole("link", { name: "See it as designed" }).click()]);
      await designed.locator(`a[href="${link}"]`).first().click();
      const dialog = (designed.url().includes("/staging/") ? await context.waitForEvent("page") : designed).locator("dialog[open]:not(#sc-session-shield)").first();
      await dialog.getByText(opens).first().waitFor(); await dialog.getByText(short).first().waitFor();
      await dialog.page().close(); await designed.close().catch(() => {});
      await page.goBack(); await page.getByRole("heading", { name: "Emails" }).waitFor();
    }
    assert.deepEqual(faults, []);
    await context.close();
  });
}

test("staff, customer and shop sign-ins share the address without disturbing each other", async () => {
  const { context, page: diary, faults } = await open();
  await signIn(diary, "strangers");
  // The shop's accounts are kept outside staging, so its cookie is put here as signing in would leave it.
  const shopCookie = "__Host-dev_strangers_consumer_session";
  await context.addCookies([{ name: shopCookie, value: "A".repeat(43), url: ORIGIN, secure: true, httpOnly: true, sameSite: "Lax" }]);
  const tab = async (url) => { const page = await context.newPage(); page.setDefaultTimeout(20_000); if (url) await page.goto(url); return page; };
  const rota = await tab(places.rota), admin = await tab(places.admin); let trade = await tab();
  await asCustomer(trade, "harbour.lamp");
  const signedIn = async () => { const names = (await context.cookies()).filter((c) => c.value).map((c) => c.name); return ["dev_sfbb_session", "dev_sf_wholesale_session", shopCookie].map((name) => names.includes(name)); };
  /** Each tab as someone going back to it finds it: still on its page, and uncovered. */
  const still = async (pages) => {
    for (const [page, path] of pages) {
      await page.bringToFront(); await page.evaluate(() => dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => !!window.SC && !document.querySelector("#sc-session-shield[open]"));
      assert.equal(at(page).split("#")[0], path);
    }
  };
  const staff = [[diary, "/"], [rota, "/rota/"], [admin, "/admin"]];
  assert.deepEqual(await signedIn(), [true, true, true]); await still([...staff, [trade, "/wholesale/"]]);

  // The customer signs out: back to the ordering sign-in, and everyone else stays.
  await trade.bringToFront(); await openWholesaleAccountMenu(trade); await trade.locator("#preview-sign-out").click();
  await trade.waitForURL(ORIGIN + "/wholesale/signin"); await trade.locator("#username").waitFor();
  assert.deepEqual(await signedIn(), [true, false, true]); await still(staff);

  // Staff sign out of the rota: every staff tab goes to Staff Login, and the customer's basket stays open.
  await trade.close(); trade = await tab(); await asCustomer(trade, "harbour.lamp");
  await rota.bringToFront(); await rota.locator("#avatarBtn").click(); await rota.getByRole("menuitem", { name: "Sign out" }).click();
  for (const [page] of staff) await page.waitForURL((url) => url.pathname === "/signin");
  assert.deepEqual(await signedIn(), [false, true, true]); await still([[trade, "/wholesale/"]]);
  await trade.reload(); await trade.locator('#products[aria-busy="false"]').waitFor(); assert.equal(at(trade), "/wholesale/");
  assert.equal(await shielded(trade).count(), 0);

  // The shop asks its own account service, which staging can't reach. It says so, and signs nobody else out.
  const shop = await tab(places.shop + "account/"); await shop.getByText("The preview account service is temporarily unavailable.").first().waitFor();
  // Someone else signs in as staff, and the customer isn't interrupted.
  await diary.bringToFront(); await diary.locator("#username").fill("rowan.ashby"); await diary.locator("#password").fill(PASSWORD); await diary.locator("#password").press("Enter");
  await diary.waitForURL((url) => url.pathname === "/"); assert.deepEqual(await signedIn(), [true, true, true]);
  await still([[diary, "/"], [trade, "/wholesale/"]]);
  assert.deepEqual(faults, []);
  await context.close();
});

for (const [size, options] of Object.entries({ phone: { viewport: PHONE, isMobile: true, hasTouch: true }, iPad: { viewport: IPAD, hasTouch: true } })) {
  test(`the shop, from its first page to the checkout and back: ${size}`, async () => {
    const { context, page, faults } = await open(options), main = page.locator("main");
    await page.goto(places.shop + "coffee/p/house-blend/"); await openStaging(page); // a link to one coffee, through the door
    await page.waitForURL(places.shop + "coffee/p/house-blend/"); await page.getByRole("heading", { name: "House Blend", level: 1 }).waitFor();
    await page.goto(places.shop);
    await main.locator('a[href="/shop/coffee/"]').locator("visible=true").first().click(); await page.waitForURL(places.shop + "coffee/");
    await main.locator('a[href="/shop/coffee/p/house-blend/"]').locator("visible=true").first().click();
    await page.waitForURL(places.shop + "coffee/p/house-blend/"); await page.reload();
    await main.getByRole("button", { name: "Add to cart" }).first().click();
    const cart = page.getByRole("dialog").filter({ hasText: "Your cart" }); await cart.getByText("£10.50").first().waitFor(); await shoot(page, "shop cart " + size);
    await cart.getByRole("link", { name: "Checkout" }).click(); await page.waitForURL(places.shop + "checkout/**");
    await page.reload(); await page.goBack(); await page.waitForURL(places.shop + "coffee/p/house-blend/"); await page.goForward(); await page.waitForURL(places.shop + "checkout/**");
    await page.getByRole("button", { name: "Fill sample details" }).click();
    await page.getByRole("button", { name: "Review order" }).locator("visible=true").first().click();
    await page.getByRole("button", { name: "Place test order" }).click();
    await page.getByText("We couldn’t confirm your order.").first().waitFor(); await shoot(page, "shop checkout " + size); // the shop's own service takes orders
    assert.ok(await wide(page) <= 0);

    await page.goto(places.shop + "account/");
    await main.getByLabel("Email address").locator("visible=true").first().fill("sam@example.com"); await main.getByLabel("Password", { exact: true }).locator("visible=true").first().fill("made-up-password-1");
    await main.getByRole("button", { name: "Sign in", exact: true }).click(); await main.getByText("The preview account service is temporarily unavailable.").waitFor();
    // Addresses without /shop, as saved or typed, and an old one of the live shop's (preview…/shop/brew-guides/).
    for (const [from, to] of [["/coffee/?x=1#shelf-title", "/shop/coffee/?x=1#shelf-title"], ["/brewguides", "/shop/brewguides/"], ["/shop/shop/brew-guides/", "/shop/brewguides/"], ["/shop/location", "/shop/location/"], ["/shop", "/shop/"]]) {
      await page.goto(ORIGIN + from); assert.equal(at(page), to);
    }
    // Every coffee's page opens from the shelf, with its picture.
    await page.goto(places.shop + "coffee/");
    await page.waitForFunction(() => document.querySelectorAll('main a[href^="/shop/coffee/p/"]').length > 12);
    const broken = await page.evaluate(async () => { const all = [...document.querySelectorAll("main img[src]")].filter((image) => image.checkVisibility()); for (const image of all) { image.loading = "eager"; await image.decode().catch(() => {}); } return all.filter((image) => !image.naturalWidth).map((image) => image.src); });
    assert.deepEqual(broken, []);
    assert.deepEqual(faults, []);
    await context.close();
  });
}

test("a change to the shop, published in Admin, shows at /shop", async () => {
  const { context, page, faults } = await open();
  await page.goto(places.admin + "#consumer/editor"); await openStaging(page); // the door keeps the page, not what follows #
  await page.waitForURL(places.admin + "**"); await page.goto(places.admin + "#consumer/editor");
  const canvas = page.frameLocator("iframe"), panel = page.locator(".ce-direct");
  await canvas.locator("#hero-title").click(); await panel.locator("[data-direct-kind=text]").fill("Coffee for staging"); await panel.locator("[data-direct-action=done]").click();
  await canvas.locator("#hero-title").filter({ hasText: "Coffee for staging" }).waitFor();
  // The address someone copies from the shop here is saved as the shop's own path.
  await canvas.locator(".home-hero-shop").click(); await panel.locator("[data-direct-kind=link]").fill(places.shop + "about/"); await panel.locator("[data-direct-action=done]").click();
  await shoot(page, "shop editor");
  await page.getByRole("button", { name: "Publish", exact: true }).click(); await page.getByRole("button", { name: "Publish storefront" }).click();
  await page.getByText("Published to the consumer storefront.").first().waitFor();
  const [shop] = await Promise.all([context.waitForEvent("page"), page.getByRole("link", { name: "Open storefront" }).click()]);
  await shop.getByRole("heading", { name: "Coffee for staging" }).waitFor(); assert.equal(shop.url(), places.shop); await shoot(shop, "shop published");
  await shop.locator(".home-hero-shop").click(); await shop.waitForURL(places.shop + "about/");
  assert.deepEqual(faults, []);
  await context.close();
});

for (const [size, options] of Object.entries({ phone: { viewport: PHONE, isMobile: true, hasTouch: true }, desktop: { viewport: DESKTOP } })) {
  test(`each site's own menus lead to the others: ${size}`, async () => {
    const { context, page, faults } = await open(options), phone = size === "phone";
    await signIn(page, "strangers");
    const go = async (link, path) => { await link.locator("visible=true").first().click(); await page.waitForURL((url) => url.pathname === path); await page.waitForFunction(() => !document.querySelector("#sc-session-shield[open]")); await marker(page).waitFor(); };
    const own = page.locator(":not(#sc-staging a)"), link = (name) => page.getByRole("link", { name, exact: true }).and(own); // not the yellow bar's
    const account = async (choice, path) => { await page.locator("#avatarBtn").locator("visible=true").first().click(); await go(page.getByRole("menuitem", { name: choice, exact: true }), path); };
    await go(link("Rota"), "/rota/"); await go(link("Wholesale"), "/orders"); await go(link("Kitchen Diary"), "/");
    await account("Admin", "/admin"); await page.goBack(); await page.waitForURL(places.diary);
    await account("Passkeys", "/signin"); await go(page.getByRole("link", { name: "Back to workspace" }), "/");
    await page.goto(places.rota); await account("Admin", "/admin");
    for (const [name, path] of [["Staff rota", "/rota/"], [phone ? "Staff Wholesale" : "Staff Wholesale orders", "/orders"], ["Kitchen Diary", "/"]]) {
      await page.goto(places.admin); await page.locator("#sc-session-shield[open]").waitFor({ state: "detached" }).catch(() => {});
      if (phone) await page.getByRole("button", { name: "More", exact: true }).click();
      await go(link(name), path);
    }
    await page.goto(places.wholesale); await openWholesaleAccountMenu(page); await go(page.locator("#admin-wholesale-link"), "/admin");
    assert.deepEqual(faults, []);
    await context.close();
  });
}

test("every link in the emails staging saves opens a page of staging's", async () => {
  const { context, page, faults } = await open();
  await signIn(page, "strangers");
  // Besides what filling saved: a forgotten password, an application and an invitation, then everything the jobs send.
  await page.goto(ORIGIN + "/wholesale/signin"); await page.getByRole("button", { name: "Forgotten your details?" }).click();
  await page.getByLabel("Username or order email").fill("larkspur.hotel"); await page.getByRole("button", { name: "Email me a reset link" }).click(); await page.getByText("Check your inbox.").waitFor();
  const post = (path, body) => page.evaluate(async ([path, body]) => { const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(path + " " + r.status); return r.json(); }, [path, body]);
  const business = { contact: "Ivy Sample", address: "2 Example Street", postcode: "NR1 1AB" };
  await post("/api/wholesale/auth/register", { ...business, business: "Applying Cafe", email: "apply@example.com", username: "applyingcafe", password: PASSWORD });
  const { customer, id } = await post("/api/admin/wholesale/customers", { ...business, business: "Invited Cafe", email: "invited@example.com", status: "Active" });
  await post(`/api/admin/wholesale/customers/${id ?? customer.id}/invite`, {});
  await page.goto(ORIGIN + "/staging/jobs"); await page.getByRole("button", { name: "Run all of them" }).click(); await page.getByText(/^Ran /).waitFor();
  const { results } = await (await site.db()).prepare("SELECT data FROM staging_outbox").all(), links = new Map();
  for (const { subject, html = "", text = "" } of results.map((row) => JSON.parse(row.data))) {
    for (const [link] of (html.replaceAll("&amp;", "&") + "\n" + text).matchAll(/https?:\/\/[^\s"'<>)]+/g)) {
      const url = new URL(link);
      if (url.hostname === "tracking.example.com") continue; // a made-up courier's
      assert.equal(url.origin, ORIGIN, `${link} in ${subject}`);
      links.set(url.pathname + (/^#(?:reset|invite|WS)\b/.exec(url.hash)?.[0] ?? url.hash), link); // one of each kind
    }
  }
  for (const kind of ["/", "/rota/", "/admin", "/wholesale/#orders", "/orders#WS", "/wholesale/signin#reset", "/wholesale/signin#invite", "/email/unsubscribe"]) assert.ok(links.has(kind), `${kind} among ${[...links.keys()]}`);
  for (const link of links.values()) {
    await page.goto("about:blank");
    assert.equal((await page.goto(link)).status(), 200, link);
    await marker(page).waitFor(); assert.equal(new URL(page.url()).pathname, new URL(link).pathname);
    if (link.includes("#invite")) await page.getByText("Invited Cafe").first().waitFor();
    if (link.includes("#reset")) await page.getByText("Choose a new password").first().waitFor();
  }
  assert.deepEqual(faults, []);
  await context.close();
});
