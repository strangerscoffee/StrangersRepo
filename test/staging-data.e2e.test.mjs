// The Sample data page used as an admin would, then every main screen of each app opened with what it made. Run with
// `npm run test:e2e`; set STAGING_SHOTS to a folder to keep pictures.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { origins, PASSWORD, startStaging } from "./staging-fixture.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

const PAGE = origins.diary + "/staging/data";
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
  const page = await context.newPage(), faults = [];
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => faults.push(`${page.url()} ${error.message}`));
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) faults.push(`${page.url()} ${message.text()}`); });
  // Not 503: that is a provider staging refuses to call (the shop, support enquiries), and the pages say so.
  page.on("response", (response) => { if (response.status() === 500) faults.push(`${page.url()} ${response.status()} ${new URL(response.url()).pathname}`); });
  return { context, page, faults };
}
/** The closed page's form. */
async function openStaging(page) {
  await page.getByLabel("Username").fill("strangers");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
}
/** As someone who has opened staging and signed out of its admin. */
async function signIn(page, username, url = origins.diary + "/signin") {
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
    await shoot(page, new URL(app).host.split(".")[0] + hash);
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
    await page.goto(origins.diary + "/orders"); await shootBoth(page, "closed " + size);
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
    await page.goto(origins.diary + "/orders"); await page.waitForURL(PAGE + "?next=**");
    await page.waitForFunction((before) => document.getElementById("bar")?.value >= before, at);
    await page.waitForURL(origins.diary + "/orders", { timeout: 120_000 });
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
  assert.equal(await page.getByRole("link", { name: "Open staging as it is" }).getAttribute("href"), origins.diary + "/");
  assert.ok(await wide(page) <= 0); await shoot(page, "problem");
  refuse = false;
  await page.unroute(PAGE);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForURL(origins.diary + "/", { timeout: 120_000 });
  await context.close();
});

const DIARY = [["#day", /Opening/], ["#week", /End-of-week checks/], ["#history", /./], ["#extras", "Extra checks"], ["#cleaning", /Cleaning/], ["#prove", /Prove it/], ["#allergens", /Allergens/], ["#templog", /Temperature/], ["#deliveries", /Deliver/], ["#maintenance", /Maintenance/], ["#fire", /Fire/], ["#accidents", /Accident/], ["#staff", /Training/i], ["#more", /More/]];
const DIARY_MANAGERS = [["#inspect", /./], ["#eho", /EHO|inspection/i], ["#plans", /HACCP/], ["#suppliers", /Supplier/], ["#contacts", /Contacts/], ["#onboarding", /Onboarding/i], ["#review", /review/i], ["#setup", /Setup|Settings/i]];
const ROTA_STAFF = [["#mine", /My shifts/], ["#leave", "Holidays"], ["#swaps", "Open shifts"], ["#avail", "When I can work"], ["#profile", "My profile"], ["#sick", /sick/i], ["#extra", /extra hours/i]];

test("staff on a phone: the diary, their rota and wholesale orders", async () => {
  const { context, page, faults } = await open({ viewport: PHONE, hasTouch: true, isMobile: true });
  await signIn(page, "tilly.marsh");
  await visit(page, faults, origins.diary + "/", DIARY);
  await visit(page, faults, origins.diary + "/orders", [["", "Windmill Street Social"], ["#tabs", "Tide Table"], ["#customers", "Larkspur Hotel"], ["#email", "Coffee order for this week"]]);
  await visit(page, faults, origins.rota + "/", ROTA_STAFF);
  await context.close();
});

test("a manager on an iPad in the dark: the diary's management pages and their own rota", async () => {
  const { context, page, faults } = await open({ viewport: IPAD, colorScheme: "dark" });
  await signIn(page, "marlow.finch");
  await visit(page, faults, origins.diary + "/", [...DIARY.slice(0, 2), ...DIARY_MANAGERS]);
  await visit(page, faults, origins.rota + "/", ROTA_STAFF.slice(0, 3));
  await context.close();
});

test("an admin: the whole rota and every section of Admin", async () => {
  const { context, page, faults } = await open();
  await signIn(page, "rowan.ashby");
  await visit(page, faults, origins.diary + "/", [["#firelog", /Fire safety records/], ["#accidents", /Accident/]]);
  await visit(page, faults, origins.rota + "/", [["#week", "Tilly Marsh"], ["#requests", "Elsie Thorne"], ["#leave", "Callum Wick"], ["#leave-admin", "Holiday management"], ["#hours", "Fergus Holt"], ["#settings", "Roastery"]]);
  await visit(page, faults, origins.admin + "/", [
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
  await page.goto(origins.wholesale + "/signin"); await page.getByText("sign in as larkspur.hotel").waitFor();
  assert.ok(await wide(page) <= 0); await shootBoth(page, "ordering sign-in");
  await page.getByRole("link", { name: "More businesses" }).click(); await page.waitForURL(PAGE);
  assert.deepEqual(faults, []);
  await context.close();
});

test("wholesale customers: their coffee, their orders, and the ones with something different", async () => {
  for (const [username, viewport, look] of [
    ["harbour.lamp", DESKTOP, async (page) => { await page.getByText("Sample announcement").waitFor(); await page.goto("about:blank"); await page.goto(origins.wholesale + "/#orders"); await page.getByText("PO-5013").first().waitFor(); }],
    ["bramble.and", PHONE, async (page) => { await page.getByText("Bramble and Slate House Blend").first().waitFor(); }],
    ["nettle.row", IPAD, async (page) => { assert.equal(await page.locator("main").getByText(/£\d/).locator("visible=true").count(), 0, "no prices"); }],
  ]) {
    const { context, page, faults } = await open({ viewport });
    await signIn(page, username, origins.wholesale + "/signin");
    await page.getByText("Fazenda Bom Jesus").first().waitFor();
    await look(page);
    await page.waitForLoadState("networkidle");
    await shoot(page, "wholesale " + username);
    assert.ok(await wide(page) <= 0, username); assert.deepEqual(faults, [], username);
    await context.close();
  }
});
