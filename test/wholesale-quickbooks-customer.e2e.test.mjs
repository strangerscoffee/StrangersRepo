// Add customer on Customers → Directory, Find in QuickBooks on the customer form, and a Try again that shows it's
// working (the owner's requests, 16 Dec 2026). Phone and iPad, light and dark. QuickBooks is stood in by page routes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { openPaymentHub } from "./admin-workspace-helpers.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sfbb_session=[\w-]/.test(value)) || "").split(";")[0];
async function api(method, path, body, cookie = ADMIN) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", origin: srv.base, ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${result}`);
  return { body: JSON.parse(result), cookie: cookieOf(response) };
}
before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  ADMIN = (await api("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password-1", code: SETUP_CODE }, null)).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const k of ["workspace", "customers", "sources.wholesale", "account.people", "account.access"]) await api("PUT", "/api/admin/crm/features/" + k, { enabled: true });
  srv.sql(`UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=${Date.now()}`);
  const at = Date.now();
  srv.sql(`INSERT INTO wholesale_auto_invoices(source,customer_id,business,state,reason,retry_at,created_at,updated_at) VALUES('order:WS-${"B".repeat(32)}','x','Rumour Cafe','held','QuickBooks couldn''t be reached to choose the next invoice number.',${at + 3600000},${at},${at})`);
});
after(async () => { await browser?.close(); await srv?.stop(); });

const runs = [["phone", { width: 390, height: 844 }, "dark"], ["phone", { width: 320, height: 700 }, "light"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]];
const quickbooks = { customers: [
  { id: "41", name: "Corner Cafe Norwich", company: "Corner Cafe Ltd", email: "accounts@corner.example", postcode: "NR2 1AA", town: "Norwich", active: true, gbp: true },
  { id: "42", name: "Corner Cafe (old)", company: "", email: "", postcode: "", town: "", active: true, gbp: true, linkedTo: "Another Business" },
], linkedId: "" };

for (const [label, viewport, scheme] of runs) test(`Add customer from the Directory and find them in QuickBooks on a ${label} ${viewport.width}px (${scheme})`, { timeout: 90000 }, async () => {
  const context = await browser.newContext({ viewport, colorScheme: scheme, isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const [name, value] = ADMIN.split("="); await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage(), errors = [], searches = [], links = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/admin/wholesale/customers/quickbooks?*", route => { searches.push(new URL(route.request().url()).searchParams.get("q")); return route.fulfill({ json: quickbooks }); });
  await page.route(/\/api\/admin\/wholesale\/customers\/[a-f0-9-]{36}\/quickbooks$/, route => { links.push(route.request().postDataJSON()); return route.fulfill({ json: { linked: true, quickbooksName: "Corner Cafe Norwich", quickbooksCustomer: { id: "41", name: "Corner Cafe Norwich" } } }); });
  try {
    await page.goto(srv.base + "/admin#crm/customers");
    const add = page.getByRole("link", { name: "Add customer", exact: true });
    await add.waitFor({ timeout: 20000 });
    const box = await add.boundingBox(); assert.ok(box.height >= 40 && box.x + box.width <= viewport.width + 1, "a tappable button on screen");
    await add.click();
    const form = page.locator("#wCustomerForm");
    await form.waitFor({ timeout: 20000 });
    assert.equal(await page.locator("#sheetTitle").textContent(), "Add customer");
    const business = `Corner Cafe ${label} ${viewport.width} ${scheme}`;
    await page.locator("#wBusiness").fill(business);
    await page.locator("#wQbSearch").fill("Corner Cafe");
    await page.locator("#wQbSearch").press("Enter");
    const result = form.locator(".w-qb-result").first();
    await result.waitFor();
    assert.deepEqual(searches, ["Corner Cafe"], "Enter searches, and doesn't save the customer");
    assert.equal(await form.isVisible(), true);
    assert.match(await result.textContent(), /Corner Cafe Norwich.*accounts@corner\.example/);
    const taken = form.locator(".w-qb-result").nth(1);
    assert.ok(await taken.isDisabled(), "a QuickBooks customer linked elsewhere can't be chosen");
    assert.match(await taken.textContent(), /Already linked to Another Business/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing spills sideways");
    if (process.env.WHOLESALE_SCREENSHOT_DIR) { await result.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/qb-customer-${label}-${viewport.width}-${scheme}.png` }); }
    await result.click();
    assert.match(await form.locator("#wQbPicked").textContent(), /Will link to Corner Cafe Norwich in QuickBooks/);
    assert.equal(await result.getAttribute("aria-pressed"), "true");
    await form.getByRole("button", { name: "Save customer" }).click();
    await page.waitForURL(url => url.hash.startsWith("#crm/customers/wholesale"), { timeout: 20000 });
    assert.deepEqual(links, [{ quickbooksCustomer: "41" }], "linked once it was saved");
    await page.locator("#toast").getByText("Customer saved and linked to Corner Cafe Norwich in QuickBooks.").waitFor();
    const saved = (await api("GET", "/api/admin/wholesale/customers?q=" + encodeURIComponent(business))).body;
    assert.ok(JSON.stringify(saved).includes(business), "the business itself was saved");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [label, viewport, scheme] of runs.slice(0, 3)) test(`Try again shows it's working until the retry finishes on a ${label} ${viewport.width}px (${scheme})`, { timeout: 90000 }, async () => {
  const context = await browser.newContext({ viewport, colorScheme: scheme, isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const [name, value] = ADMIN.split("="); await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let posts = 0, release, polls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await page.goto(srv.base + "/admin#wholesale");
    await openPaymentHub(page);
    await page.getByRole("link", { name: "Automatic invoices", exact: true }).click();
    await page.getByRole("button", { name: /Rumour Cafe/ }).click();
    const held = page.locator('.wi-auto-item[data-state="held"]').filter({ hasText: "Rumour Cafe" });
    await held.waitFor();
    // The retry is still going when the server answers, so the page keeps checking.
    const real = (await api("GET", "/api/admin/wholesale/auto-invoicing")).body;
    const withItem = (patch) => ({ ...real, items: real.items.map(item => item.business === "Rumour Cafe" ? { ...item, ...patch } : item) });
    await page.route("**/api/admin/wholesale/auto-invoicing/*/retry", async route => { posts++; await gate; return route.fulfill({ json: withItem({ working: true }) }); });
    await page.route("**/api/admin/wholesale/auto-invoicing", route => route.request().method() === "GET" && posts ? (polls++, route.fulfill({ json: withItem({ working: polls < 2, reason: "QuickBooks is busy." }) })) : route.fallback());
    const retry = held.getByRole("button", { name: "Try again" });
    await retry.click();
    const busy = held.getByRole("button", { name: "Trying again…" });
    await busy.waitFor();
    assert.equal(await held.getAttribute("aria-busy"), "true");
    assert.ok(await busy.isDisabled(), "can't be clicked twice");
    assert.ok(await held.getByRole("button", { name: "Do by hand" }).isDisabled());
    assert.match(await held.locator(".wi-auto-state").textContent(), /Trying again…/);
    await busy.click({ force: true }).catch(() => {});
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/try-again-${label}-${viewport.width}-${scheme}.png` });
    release();
    await page.locator("#toast").getByText("Tried again. It still needs attention").waitFor({ timeout: 15000 });
    assert.equal(posts, 1, "one retry only");
    assert.ok(polls >= 2, "kept checking while it was still working");
    assert.deepEqual(errors, []);
  } finally { release?.(); await page.unrouteAll({ behavior: "ignoreErrors" }); await context.close(); }
});
