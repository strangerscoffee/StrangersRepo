// The Sample data page used as an admin would, then every main screen of each app opened with what it made. Run with
// `npm run test:e2e`; set STAGING_SHOTS to a folder to keep pictures.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { SETUP_CODE } from "./harness.mjs";
import { origins, PASSCODE, startStaging } from "./staging-fixture.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

const PASSWORD = "made-up-password-1", PAGE = origins.diary + "/staging/data";
const PHONE = { width: 390, height: 844 }, IPAD = { width: 820, height: 1180 }, DESKTOP = { width: 1366, height: 900 };
let site, browser;

before(async () => {
  site = await startStaging({ https: true });
  await site.open();
  const made = await site.json("POST", origins.diary + "/api/auth/setup", { name: "Staging Admin", username: "tester", password: "tester-password", code: SETUP_CODE });
  assert.equal(made.status, 200, made.raw);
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
async function signIn(page, username, password = PASSWORD, url = origins.diary + "/") {
  await page.goto(url);
  const passcode = page.getByLabel("Staging passcode");
  await passcode.or(page.locator("#username")).first().waitFor();
  if (await passcode.isVisible()) { await passcode.fill(PASSCODE); await page.getByRole("button", { name: "Open staging" }).click(); }
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("#password").press("Enter");
  await page.waitForURL((address) => !address.pathname.endsWith("/signin"));
}
let shots = 0;
async function shoot(page, name) {
  if (process.env.STAGING_SHOTS) await page.screenshot({ path: `${process.env.STAGING_SHOTS}/${String(++shots).padStart(2, "0")}-${name.replace(/\W+/g, "-")}.png` });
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

test("an admin fills it from the page, with progress, and a lost answer is picked up", async () => {
  const { context, page, faults } = await open({ viewport: PHONE });
  await signIn(page, "tester", "tester-password", PAGE);
  await page.waitForURL(PAGE);
  const go = page.getByRole("button", { name: "Fill with sample data" });
  assert.ok(await wide(page) <= 0); await shoot(page, "data before");
  await page.locator("#password").fill("too-short"); await go.click();
  assert.equal(await page.locator("#password").evaluate((box) => box.checkValidity()), false);
  assert.equal(await page.locator("#working").isVisible(), false, "nothing started");

  // One answer lost on the way back, as when the signal drops: the server did the work, the page never heard. (Done in
  // the page, because a request replayed by the test itself would leave from this machine, not the test browser.)
  await page.evaluate(() => {
    const real = window.fetch; window.steps = 0;
    window.fetch = async (...args) => { const answer = await real(...args); if (++window.steps === 4) throw new TypeError("Failed to fetch"); return answer; };
  });
  await page.locator("#password").fill(PASSWORD); await go.click();
  await page.locator("#bar").waitFor(); await shoot(page, "data working");
  await page.locator("#done").waitFor({ timeout: 120_000 });
  assert.ok(await page.evaluate(() => window.steps) > 20); assert.equal(await page.locator("#problem").isVisible(), false);
  await shoot(page, "data done");
  assert.ok(await wide(page) <= 0);
  await page.reload();
  await page.getByRole("button", { name: "Start again" }).waitFor();
  await page.getByText("tilly.marsh").waitFor(); await page.getByText("larkspur.hotel").waitFor();
  assert.deepEqual(faults, []);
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
    ["#roasting", /SAMPLE-HB-1/], ["#payment-hub", "Payment Hub"], ["#payment-hub/invoices", "SAMPLE001014"], ["#payment-hub/accounts", "Larkspur Hotel"], ["#payment-hub/payments", /Payment/], ["#wholesale/tabs", "Tide Table"],
    ["#crm", /Customers/], ["#crm/customers", "Harbour Lamp Cafe"], ["#consumer", /Online shop|Shop/], ["#activity", /Activity/], ["#settings", "Settings"], ["#settings/sites", "Roastery"], ["#settings/data", /Backup/i],
  ]);
  await context.close();
});

test("wholesale customers: their coffee, their orders, and the ones with something different", async () => {
  for (const [username, viewport, look] of [
    ["harbour.lamp", DESKTOP, async (page) => { await page.getByText("Sample announcement").waitFor(); await page.goto("about:blank"); await page.goto(origins.wholesale + "/#orders"); await page.getByText("PO-5013").first().waitFor(); }],
    ["bramble.and", PHONE, async (page) => { await page.getByText("Bramble and Slate House Blend").first().waitFor(); }],
    ["nettle.row", IPAD, async (page) => { assert.equal(await page.locator("main").getByText(/£\d/).locator("visible=true").count(), 0, "no prices"); }],
  ]) {
    const { context, page, faults } = await open({ viewport });
    await signIn(page, username, PASSWORD, origins.wholesale + "/signin");
    await page.getByText("Fazenda Bom Jesus").first().waitFor();
    await look(page);
    await page.waitForLoadState("networkidle");
    await shoot(page, "wholesale " + username);
    assert.ok(await wide(page) <= 0, username); assert.deepEqual(faults, [], username);
    await context.close();
  }
});
