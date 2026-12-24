import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";
// Payment Hub Sales reports and Wholesale Insights: import a QuickBooks "Sales by Product/Service Detail" Excel export and a
// "Sales by Customer Detail" CSV, confirm the product matches, then the tiles, charts, forecast, roast plan (with
// stock taken off), CSV download and printing; on a desktop, and on a phone and an iPad in light and dark.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { addDays, ukDay } from "../src/insightsMath.ts";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
const XLSX = fileURLToPath(new URL("./fixtures/qb-sales-by-product.xlsx", import.meta.url));
let srv, b, ADMIN;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
async function adminPage(viewport, extra = {}) {
  const ctx = await b.newContext({ viewport, acceptDownloads: true, ...extra });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  await ctx.addInitScript(() => { window.print = () => { window.__printed = document.getElementById("wPrintArea")?.innerText || ""; }; });
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(srv.base + "/admin#wholesale/insights");
  await p.locator(".ins-workspace").waitFor();
  assert.equal(await p.getByRole("heading", { name: "Insights", exact: true }).count(), 1);
  return { ctx, p, errors };
}
async function openSalesReports(page) {
  await page.getByRole("link", { name: "Sales reports", exact: true }).click();
  await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=sales");
  await page.getByRole("heading", { name: "Sales reports", exact: true }).waitFor();
  await page.locator(".ins-viewbar").waitFor();
}
// Sales reports: the view is a row of buttons, or a list on a phone; the dates and Compare with are lists everywhere.
async function salesView(p, id) {
  const list = p.locator("#insView");
  if (await list.isVisible()) await list.selectOption(id); else await p.locator(`[data-act="wh-ins-sales-view"][data-id="${id}"]`).click();
  await settled(p);
}
const settled = p => p.waitForFunction(() => { const r = document.querySelector(".ins-sales .ins-results"); return r && !r.hasAttribute("aria-busy"); });
async function salesDates(p, id) { await p.locator("#insPeriod").selectOption(id); await settled(p); }
async function compareWith(p, id) { await p.locator("#insCompare").selectOption(id); await settled(p); }
async function openInsights(page) {
  await page.locator('#sideNav [data-go="wholesale"]:visible, #tabBar [data-go="wholesale"]:visible').click();
  if (new URL(page.url()).hash !== "#wholesale/insights") await selectWholesaleSection(page, "insights");
  await page.getByRole("heading", { name: "Insights", exact: true }).waitFor();
}
const CUSTOMER_CSV = [
  "Strangers Coffee Company", "Sales by Customer Detail", "January - October 2026", "",
  "Date,Transaction Type,Num,Product/Service,Memo/Description,Qty,Sales Price,Amount,Balance",
  "Market Stall Co,,,,,,,,",
  "05/10/2026,Invoice,M-1,Campo Santo 1kg,,4,24.00,96.00,96.00",
  "12/10/2026,Invoice,M-2,Campo Santo 1kg,,4,24.00,96.00,192.00",
  "12/10/2026,Payment,,,,,,\"(96.00)\",96.00",
  "19/10/2026,Credit Note,M-3,Campo Santo 1kg,,1,24.00,24.00,72.00",
  "Total for Market Stall Co,,,,,,,\"168.00\",",
].join("\n");

before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "lune.buyer", password: "lune-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Lune", contact: "Sam", email: "lune@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  const A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  const order = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 10, price: 1800 }], delivery: "Roastery collection", reference: "", customerVersion: session.customer.version }, A);
  assert.equal(order.status, 201, order.text);
});
after(async () => { await b?.close(); await srv?.stop(); });

test("import QuickBooks history, confirm products, then read the insights and plan the roast", async () => {
  const { ctx, p, errors } = await adminPage({ width: 1280, height: 900 });
  await openSalesReports(p);
  assert.match(await p.locator(".ins-workspace").innerText(), /1 site order since/);
  // The view and dates come straight under the heading, before the report.
  assert.ok(await p.evaluate(() => document.querySelector(".ins-viewbar").getBoundingClientRect().bottom <= document.querySelector(".ins-results").getBoundingClientRect().top));
  // Excel export: preview, import, then the product matches open.
  await p.locator('[data-act="wh-ins-import"]').first().click();
  await p.locator("#insFile").setInputFiles(XLSX);
  await p.locator(".ins-preview").waitFor();
  const preview = await p.locator(".ins-preview").innerText();
  assert.match(preview, /sales lines/); assert.match(preview, /2 Jun 2025 to 26 Oct 2026/); assert.match(preview, /4 products · 2 customers/);
  assert.match(preview, /other rows left out/, "payments are left out");
  await p.locator("#insImportGo").click();
  await p.locator(".ins-products").waitFor({ timeout: 20000 });
  const row = (name) => p.locator("[data-product-row]", { hasText: name });
  assert.equal(await row("Campo Santo 1kg").locator("[data-map-coffee]").inputValue(), "campo");
  assert.equal(await row("Campo Santo 1kg").locator("[data-map-pack]").inputValue(), "kilo");
  assert.equal(await row("Rosalina 250g").locator("[data-map-pack]").inputValue(), "quarter");
  assert.equal(await row("House Blend 1kg").locator("[data-map-coffee]").inputValue(), "house");
  assert.equal(await row("Delivery").locator("[data-map-coffee]").inputValue(), "", "Not coffee");
  assert.equal(await row("Delivery").locator("[data-map-pack]").isDisabled(), true);
  await p.locator('#sheet [data-sheet="save"]').click();
  await p.locator(".ins-products").waitFor({ state: "detached" });

  // The page: tiles, roast plan, charts, forecast with last year's pattern, coffees and customers.
  await p.locator(".ins-note").waitFor({ state: "detached" }); // no products left to check
  await openInsights(p);
  await p.evaluate(() => {
    window.__insightReveals = 0;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      if (this.matches(".ins-results")) window.__insightReveals++;
      return animate.apply(this, args);
    };
  });
  const forecastButton = p.locator('[data-act="wh-ins-view"][data-id="forecast"]');
  await forecastButton.click();
  await p.locator("#insFc").waitFor();
  await p.waitForFunction(() => window.__insightReveals === 1);
  await forecastButton.click();
  assert.equal(await p.evaluate(() => window.__insightReveals), 1, "the selected view stays still when clicked again");
  const text = await p.locator(".ins-workspace").innerText();
  assert.match(text, /QuickBooks history 2 Jun 2025 to/);
  assert.match(text, /Models are compared against earlier completed weeks/, "history is tested before choosing a forecasting method");
  const forecast = (await call("GET", "/api/admin/wholesale/insights")).body.forecast;
  if (forecast.total.basis === "seasonal") assert.match(text, /Last year's pattern also contributes/);
  assert.equal(await p.locator('section[aria-labelledby="insFc"] .ins-col.partial').count(), 1, "the unfinished week has its own labelled bar");
  assert.match(await p.locator('.ins-forecast-validation').innerText(), /historical checks|Limited completed history/);
  assert.match(text, /Likely range/);
  await p.locator('[data-act="wh-ins-view"][data-id="roast"]').click();
  await p.locator("#insRoast").waitFor();
  await p.locator('[data-act="wh-ins-view"][data-id="forecast"]').click();
  await p.locator("#insFc").waitFor();
  await p.locator('#sideNav [data-go="overview"]').click();
  await p.getByRole("button", { name: /Dispatch roast plan/ }).click();
  await p.locator("#insRoast").waitFor();
  await p.getByText("Weekly forecast and batch calculation", { exact: true }).click();
  const campo = p.locator('[data-roast="campo"]');
  assert.match(await campo.innerText(), /10 kg/, "the open site order is in the plan");
  const before = Number(await campo.locator("[data-batches]").innerText());
  assert.ok(before >= 2);
  await campo.locator(".ins-stock").fill("100");
  assert.equal(await campo.locator("[data-batches]").innerText(), "0", "stock in hand takes it off");
  await campo.locator(".ins-stock").fill("");
  await p.locator('[data-act="wh-ins-print-week"]').click(); await p.waitForFunction(() => window.__printed);
  assert.match(await p.evaluate(() => window.__printed), /Roast plan[\s\S]*Colombia Campo Santo Washed[\s\S]*Total/);
  // Coffee colours: the mix chart stacks each coffee in its packaging colour with a named legend, the movers name
  // coffees, and each coffee has a 12-week line in the by-coffee table.
  await openSalesReports(p);
  await p.locator(".ins-tiles").waitFor();
  assert.match(await p.locator(".ins-workspace").innerText(), /Bakehouse Norwich/);
  const legend = await p.locator(".ins-section", { hasText: "by coffee" }).first().locator(".ins-legend").innerText();
  assert.match(legend, /Colombia Campo Santo Washed/);
  const fills = await p.locator(".ins-seg").evaluateAll((els) => [...new Set(els.map((e) => getComputedStyle(e).backgroundImage + getComputedStyle(e).backgroundColor))]);
  assert.ok(fills.length >= 2, "coffees are drawn in different colours");
  assert.ok(await p.locator(".ins-move").count() >= 1);
  await salesView(p, "coffee");
  assert.ok(await p.locator(".ins-trend .ins-spark").count() >= 2);
  await salesView(p, "overview");
  // Period and measure switch without reloading the data; the chart has one bar per week up to 3 months.
  await salesDates(p, "4");
  assert.equal(await p.locator('section[aria-labelledby="insTime"] .ins-col').count(), 4);
  await p.locator('[data-act="wh-ins-measure"][data-id="grams"]').click();
  await p.locator("#insTime", { hasText: "Coffee sold by week" }).waitFor();
  // Month to date and Last month (the owner's request, 17 Dec 2026): a bar per day, compared with the same days before.
  const ukToday = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  const [yy, mm, dd] = ukToday.split("-").map(Number), daysLastMonth = new Date(Date.UTC(yy, mm - 1, 0)).getUTCDate();
  await salesDates(p, "mtd");
  await p.locator("#insTime", { hasText: "by day" }).waitFor();
  assert.equal(await p.locator('section[aria-labelledby="insTime"] .ins-col').count() || dd, dd, "one bar per day so far this month");
  // Compared with the same days last year by default (the owner's request, 23 Dec 2026), or the month before.
  assert.equal(await p.locator("#insCompare").inputValue(), "year");
  assert.match(await p.locator(".ins-tiles").innerText(), /same days last year/);
  await compareWith(p, "previous");
  assert.match(await p.locator(".ins-tiles").innerText(), /same days last month|not enough history/);
  assert.equal(await p.evaluate(() => localStorage.getItem("sc.admin.salesCompare")), "previous", "remembered on the device");
  if (/▲|▼/.test(await p.locator(".ins-tiles").innerText())) assert.ok(await p.locator(".ins-was").count() > 0, "a dashed comparison line on the chart");
  await compareWith(p, "none");
  assert.match(await p.locator(".ins-tiles").innerText(), /no comparison/);
  assert.equal(await p.locator(".ins-was").count(), 0);
  await compareWith(p, "year");
  // Custom dates: any span of the day-by-day history, compared with the same dates a year before.
  await salesDates(p, "custom");
  const customForm = p.locator("[data-ins-custom]");
  await customForm.waitFor();
  const yesterday = new Date(Date.parse(ukToday + "T12:00:00Z") - 864e5).toISOString().slice(0, 10);
  await customForm.locator('input[name="from"]').fill(yesterday);
  await customForm.locator('input[name="to"]').fill(ukToday);
  await p.locator('[data-act="wh-ins-custom"]').click();
  // Wait for the redraw: a bar for each of the two days (or no sales).
  await p.waitForFunction(() => { const n = document.querySelectorAll('section[aria-labelledby="insTime"] .ins-col').length; return n === 2 || (n === 0 && document.querySelector('section[aria-labelledby="insTime"] .hint')); });
  assert.match(await p.locator(".ins-tiles").innerText(), /same dates last year/);
  await salesDates(p, "lastmonth");
  const lastCols = await p.locator('section[aria-labelledby="insTime"] .ins-col').count();
  assert.ok(lastCols === daysLastMonth || lastCols === 0, "one bar per day of last month");
  assert.match(await p.locator(".ins-workspace").innerText(), /\b1 [A-Z][a-z]+ \d{4} – \d{1,2} [A-Z][a-z]+ \d{4}/);
  await salesDates(p, "all");
  await p.locator("#insTime", { hasText: "by month" }).waitFor();
  const [download] = await Promise.all([p.waitForEvent("download"), p.locator('[data-act="wh-ins-csv"]').click()]);
  const csv = await (await download.createReadStream()).toArray().then((c) => Buffer.concat(c).toString());
  const [columns, ...exportRows] = await p.evaluate(text => window.SCSalesImport.csv(text), csv);
  assert.deepEqual(columns, ["Week starting", "Coffee", "Coffee (kg)", "250 g bags", "500 g bags", "1 kg bags", "Sales (£)"]);
  assert.ok(exportRows.some(row => row[1] === "Colombia Campo Santo Washed"));
  assert.ok(exportRows.some(row => row[0] === "Forecast week starting"));

  // A Sales by Customer Detail CSV: customer from the group rows, product from its column; credit notes count against.
  await p.locator('[data-act="wh-ins-import"]').first().click();
  await p.locator("#insFile").setInputFiles({ name: "customers.csv", mimeType: "text/csv", buffer: Buffer.from(CUSTOMER_CSV) });
  await p.locator(".ins-preview").waitFor();
  assert.match(await p.locator(".ins-preview").innerText(), /3 sales lines[\s\S]*1 products · 1 customers · £168\.00/);
  await p.locator("#insImportGo").click();
  await p.locator(".ins-products").waitFor({ timeout: 20000 });
  await p.locator('#sheet [data-sheet="close"]').first().click();
  await salesView(p, "customer");
  await p.locator(".ins-workspace", { hasText: "Market Stall Co" }).waitFor();
  // One customer: search, pick, and see just their sales and forecast; then back to everyone.
  await p.locator('[data-act="wh-ins-pick"]').click();
  await p.locator("#insCustSearch").fill("bakehouse");
  assert.equal(await p.locator(".ins-pick-row").count(), 1);
  await p.locator(".ins-pick-row").click();
  await p.locator("#insCustTitle", { hasText: "Bakehouse Norwich" }).waitFor();
  assert.match(await p.locator(".ins-pick").innerText(), /Bakehouse Norwich/);
  await openInsights(p);
  await p.locator('[data-act="wh-ins-view"][data-id="forecast"]').click();
  await p.locator("#insFc", { hasText: "Bakehouse Norwich's coffee" }).waitFor();
  await openSalesReports(p);
  await p.locator("#insCustTitle").waitFor();
  assert.equal(await p.locator("#insCust").count(), 0, "no customer table for one customer");
  if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/insights-customer-desktop.png`, fullPage: true });
  await p.locator('[aria-label="Show all customers"]').click();
  await p.locator("#insCust").waitFor();
  await p.locator('[data-act="wh-ins-customer"]', { hasText: "Market Stall Co" }).click();
  await p.locator("#insCustTitle", { hasText: "Market Stall Co" }).waitFor();
  await p.locator('[aria-label="Show all customers"]').click(); await p.locator("#insCust").waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("on a phone and an iPad, light and dark", async () => {
  for (const [name, viewport] of [["small-phone", { width: 320, height: 844 }], ["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
    const { ctx, p, errors } = await adminPage(viewport, { isMobile: true, hasTouch: true, colorScheme });
    await p.locator("#insRoast").waitFor();
    assert.equal(await p.locator("#wSection .w-section-value").innerText(), "Insights", "mobile section picker shows the current view");
    if (name === "phone") {
      await p.getByText("Weekly forecast and batch calculation", { exact: true }).click();
      const row = p.locator("[data-roast]").first();
      const calculation = row.getByRole("button", { name: /Calculation/ });
      assert.equal(await row.locator(".ins-stock").isVisible(), false);
      await calculation.click();
      assert.equal(await row.locator(".ins-stock").isVisible(), true);
    }
    await p.locator('[data-act="wh-ins-view"][data-id="forecast"]').click();
    await p.locator("#insFc").waitFor();
    assert.equal(await p.locator('section[aria-labelledby="insFc"] .ins-plot').evaluate(plot => {
      const labels = [...plot.querySelectorAll('.ins-x')].filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect());
      return labels.slice(1).some((label, index) => label.left < labels[index].right);
    }), false, `${name} ${colorScheme}: forecast date labels do not collide`);
    if (name === "small-phone") {
      const forecastTable = p.getByRole("region", { name: "Forecast by coffee", exact: true });
      await forecastTable.focus();
      await p.keyboard.press("ArrowRight");
      await p.waitForFunction(() => document.querySelector('[aria-label="Forecast by coffee"]').scrollLeft > 0);
    }
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/sections-${name}-${colorScheme}.png` });
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${name} ${colorScheme}: the page doesn't scroll sideways (${overflow}px)`);
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/insights-${name}-${colorScheme}.png`, fullPage: true });
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.locator('section[aria-labelledby="insFc"]').screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/forecast-${name}-${colorScheme}.png` });
    await openSalesReports(p);
    // The six period buttons (with Month to date and Last month) fit without the page scrolling sideways.
    await salesDates(p, "mtd");
    const periodOverflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(periodOverflow <= 1, `${name} ${colorScheme}: the period buttons don't make the page scroll sideways (${periodOverflow}px)`);
    await salesDates(p, "custom");
    await p.locator("[data-ins-custom]").waitFor();
    const customOverflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(customOverflow <= 1, `${name} ${colorScheme}: custom dates and Compare with fit (${customOverflow}px)`);
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/custom-${name}-${colorScheme}.png` });
    await salesDates(p, "mtd");
    if (process.env.WHOLESALE_SCREENSHOT_DIR) { await p.waitForTimeout(500); await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/mtd-${name}-${colorScheme}.png` }); }
    await salesView(p, "overview");
    await p.locator(".ins-tiles").waitFor();
    await p.locator("#insTime", { hasText: "by day" }).waitFor();
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/mtd-detail-${name}-${colorScheme}.png`, fullPage: true });
    await p.locator('[data-act="wh-ins-pick"]').click(); await p.locator(".ins-pick-row").first().waitFor();
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/insights-picker-${name}-${colorScheme}.png` });
    await p.locator(".ins-pick-row").first().click(); await settled(p); await salesView(p, "customer"); await p.locator("#insCustTitle").waitFor();
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/insights-one-${name}-${colorScheme}.png`, fullPage: true });
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1, "one customer: no sideways scroll");
    await p.locator('[aria-label="Show all customers"]').click(); await p.locator("#insCust").waitFor();
    await p.locator('[data-act="wh-ins-products"]').first().click(); await p.locator(".ins-products").waitFor();
    if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/insights-products-${name}-${colorScheme}.png` });
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("Sales reports: views near the top, kept in reach, with the dates and view kept", async () => {
  for (const [name, viewport, extra] of [["phone", { width: 390, height: 844 }, { isMobile: true, hasTouch: true }], ["iPad", { width: 820, height: 1180 }, { hasTouch: true }], ["desktop", { width: 1280, height: 900 }, {}]]) {
    const { ctx, p, errors } = await adminPage(viewport, extra);
    await openSalesReports(p);
    await salesDates(p, "52");
    await salesView(p, "coffee");
    assert.match(await p.locator(".ins-scope").innerText(), /Wholesale[\s\S]*Billed customers only/);
    // Every customer's sales add up to every coffee's, for the same dates.
    const coffeeTotal = await p.locator('.ins-cards tfoot td[data-label="Sales"]').innerText();
    await salesView(p, "customer");
    assert.equal(await p.locator('.ins-cards tfoot td[data-label="Sales"]').innerText(), coffeeTotal, `${name}: customers add up to the same sales as coffees`);
    assert.equal(await p.locator("#insPeriod").inputValue(), "52", "the dates stay when the view changes");
    // Sort and search, on the page as it is.
    await p.locator("#insSort").selectOption("name"); await settled(p);
    const names = await p.locator(".ins-cards tbody .ins-cust-link").allInnerTexts();
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
    // Scrolled well down, the bar is still on screen, and changing the dates leaves the page where it is.
    await p.locator(".ins-results").evaluate(e => { e.style.paddingBottom = "1500px"; });
    await p.evaluate(() => scrollTo(0, 700));
    const bar = await p.locator(".ins-viewbar").boundingBox();
    assert.ok(bar.y >= 0 && bar.y < 140, `${name}: the bar stays in reach (${bar.y})`);
    assert.ok(bar.height <= 90, `${name}: and doesn't take over the screen (${bar.height})`);
    const at = await p.evaluate(() => scrollY);
    await p.locator("#insSort").evaluate(e => { e.value = "grams"; e.dispatchEvent(new Event("change", { bubbles: true })); }); await settled(p);
    assert.ok(Math.abs(await p.evaluate(() => scrollY) - at) <= 1, `${name}: the page doesn't jump`); // a pixel either way is rounding
    // The keyboard stays on the control that was used.
    await p.evaluate(() => scrollTo(0, 0));
    await p.locator("#insCompare").focus(); await compareWith(p, "previous");
    assert.equal(await p.evaluate(() => document.activeElement.id), "insCompare");
    await compareWith(p, "year");
    // A refresh, or going away and back, shows the same report.
    await p.reload(); await p.locator("#insCust").waitFor();
    assert.equal(await p.locator("#insPeriod").inputValue(), "52", "the dates are kept after a refresh");
    await p.evaluate(() => { location.hash = "#overview"; }); await p.locator(".ins-viewbar").waitFor({ state: "detached" }); await p.goBack(); await p.locator("#insCust").waitFor();
    assert.equal(await p.locator("#insPeriod").inputValue(), "52", "and after going back");
    // One coffee, and back to them all.
    await salesView(p, "coffee");
    await p.locator('[data-act="wh-ins-sales-coffee"]').first().click(); await p.locator("#insSalesTitle").waitFor();
    await p.getByRole("button", { name: "All coffees" }).click(); await p.locator("#insCoffee").waitFor();
    // Sales drivers says the dates don't apply. The forecast lives in Insights, one tap away, with the same choice of
    // whose sales: everything to start with, and its own saved choice.
    await salesView(p, "drivers");
    assert.equal(await p.locator("#insPeriod").isDisabled(), true);
    assert.equal(await p.locator('[data-act="wh-ins-sales-view"][data-id="forecast"]').count(), 0);
    await p.locator(".ins-data").getByRole("link", { name: "Forecast", exact: true }).click();
    await p.locator("#insFc").waitFor();
    assert.equal(await p.locator('[data-act="wh-ins-view"][data-id="drivers"]').count(), 0);
    assert.equal(await p.locator("#insForecastWhose").inputValue(), "all");
    await p.locator("#insEvidence").waitFor();
    let release; const held = new Promise(r => { release = r; });
    await p.route(/\/insights\?billed=1$/, async route => { await held; await route.continue(); });
    await p.locator("#insForecastWhose").selectOption("billed");
    await p.locator('.ins-results[aria-busy="true"]').waitFor(); // it shows it's working while the figures load
    release();
    await p.getByText(/our own shops are left out here/).waitFor();
    assert.equal(await p.locator("#insEvidence").count(), 0, "planning estimates are only saved from the whole forecast");
    assert.equal(await p.evaluate(() => document.activeElement.id), "insForecastWhose");
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await p.reload(); await p.getByText(/our own shops are left out here/).waitFor();
    const whole = p.waitForRequest(r => r.url().endsWith("/admin/wholesale/insights"));
    await p.locator('[data-act="wh-ins-view"][data-id="roast"]').click(); await whole; // the roast plan is always everything
    await p.locator("#insRoast").waitFor();
    // An old address for Sales drivers in Insights opens Sales reports.
    await p.evaluate(() => { location.hash = "#wholesale/insights/drivers"; }); await p.locator(".ins-viewbar").waitFor();
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("only the current QuickBooks file selection can be previewed and imported", async (t) => {
  for (const [device, viewport, extra] of [
    ["desktop", { width: 1280, height: 900 }],
    ["phone", { width: 390, height: 844 }, { isMobile: true, hasTouch: true }],
  ]) await t.test(device, async () => {
    const { ctx, p, errors } = await adminPage(viewport, extra);
    try {
      await openSalesReports(p);
      await p.locator('[data-act="wh-ins-import"]').first().click();
      await p.evaluate(() => {
        const parser = window.SCSalesImport;
        window.SCSalesImport = {
          ...parser,
          async parseFile(file) {
            const result = parser.parseFile(file);
            if (file.name.endsWith(".xlsx")) {
              await new Promise(resolve => {
                window.finishOlderReport = async () => {
                  await result;
                  resolve();
                  await new Promise(nextTask => setTimeout(nextTask, 0));
                };
              });
            }
            return result;
          },
        };
      });
      const file = p.locator("#insFile"), preview = p.locator("#insImportBody"), go = p.locator("#insImportGo");
      const selectCsv = (name, contents) => file.setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(contents) });
      const finishOlderReport = () => p.evaluate(() => window.finishOlderReport());
      await file.setInputFiles(XLSX);
      await selectCsv("invalid.csv", "No sales in this file");
      await preview.locator(".err").waitFor();
      await finishOlderReport();
      assert.equal(await preview.locator(".err").isVisible(), true, "an older valid file cannot replace a newer error");
      assert.equal(await go.isDisabled(), true);

      const rows = Array.from({ length: 501 }, (_, i) =>
        `05/10/2026,Invoice,${device}-${i},Campo Santo 1kg,,1,24.00,24.00,24.00`);
      const current = [...CUSTOMER_CSV.split("\n").slice(0, 6), ...rows].join("\n");
      await file.setInputFiles(XLSX);
      await selectCsv("current.csv", current);
      await preview.locator(".ins-preview").waitFor();
      await finishOlderReport();
      assert.equal(await preview.locator(".ins-file-name").innerText(), "current.csv");
      assert.match(await preview.innerText(), /501 sales lines[\s\S]*£12,024/, "the preview still belongs to the selected file");

      const importUrl = "**/api/admin/wholesale/insights/history/rows";
      const batches = [];
      const releaseFirstBatch = Promise.withResolvers();
      await p.route(importUrl, async route => {
        const batch = route.request().postDataJSON();
        batches.push(batch);
        if (batch.offset === 0) await releaseFirstBatch.promise;
        await route.continue();
      });
      const nextFile = `next-<report>-${"quickbooks".repeat(15)}.csv`;
      try {
        await Promise.all([p.waitForRequest(importUrl), go.click()]);
        assert.equal(await file.isDisabled(), true, "the file chooser is locked during the upload");
        if (device === "phone") {
          await p.locator(".ins-import").getByRole("button", { name: "Close", exact: true }).click();
          await p.locator('[data-act="wh-ins-import"]').first().click();
          await selectCsv(nextFile, CUSTOMER_CSV);
          await preview.locator(".ins-preview").waitFor();
        }
      } finally {
        releaseFirstBatch.resolve();
      }
      if (device === "phone") {
        await p.locator("#toast", { hasText: /Imported 501 lines from current.csv/ }).waitFor();
        assert.equal(await preview.locator(".ins-file-name").innerText(), nextFile);
        assert.ok(await preview.evaluate(body => body.scrollWidth <= body.clientWidth + 1), "the long filename fits the phone");
        assert.match(await preview.innerText(), /3 sales lines[\s\S]*£168\.00/, "completion leaves the reopened import alone");
        assert.equal(await go.isEnabled(), true);
      } else {
        await p.locator(".ins-products").waitFor();
      }
      assert.deepEqual(batches.map(batch => [batch.fileName, batch.offset, batch.rows.length]), [
        ["current.csv", 0, 500],
        ["current.csv", 500, 1],
      ]);
      assert.equal(batches[0].importId, batches[1].importId);
      assert.equal(batches[1].rows[0].num, `${device}-500`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  });
});

test("a credit-only account shows its net adjustment and zero orders on desktop and phone", async () => {
  const date = addDays(ukDay(Date.now()), -1);
  const seeded = await call("POST", "/api/admin/wholesale/insights/history/rows", {
    importId: crypto.randomUUID(), fileName: "fixture-return.csv",
    rows: [{ date, type: "Refund Receipt", num: "refund-only", customer: "Credit-only Fixture", product: "Campo Santo 1kg", qty: -2, pence: -3800 }],
  });
  assert.equal(seeded.status, 200, seeded.text);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const { ctx, p, errors } = await adminPage(viewport);
    try {
      await openSalesReports(p);
      await salesView(p, "customer");
      await p.locator('[data-act="wh-ins-pick"]').click();
      await p.locator("#insCustSearch").fill("Credit-only Fixture");
      const account = p.locator(".ins-pick-row", { hasText: "Credit-only Fixture" });
      await account.getByText("No orders", { exact: true }).waitFor();
      await account.click();
      const report = p.locator(".ins-customer");
      await report.getByText("No orders", { exact: true }).waitFor();
      const orderCount = report.locator(".kv", { has: p.getByText("Orders", { exact: true }) });
      assert.equal(await orderCount.locator("span").last().innerText(), "0");
      assert.match(await report.locator(".kv", { hasText: "All time" }).textContent(), /-£38[\s\S]*-2 kg/);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  }
});

test("mixed sales and refunds show signed coffee amounts around zero without invalid shares", async () => {
  const date = addDays(ukDay(Date.now()), -1), customer = "Mixed Sales Fixture";
  const seeded = await call("POST", "/api/admin/wholesale/insights/history/rows", {
    importId: crypto.randomUUID(), fileName: "mixed-sales-fixture.csv",
    rows: [
      { date, customer, type: "Invoice", num: "mixed-sale", product: "Campo Santo 1kg", qty: 5, pence: 9500 },
      { date, customer, type: "Refund Receipt", num: "mixed-refund", product: "Rosalina 250g", qty: -40, pence: -47500 },
    ],
  });
  assert.equal(seeded.status, 200, seeded.text);
  const { ctx, p, errors } = await adminPage({ width: 1440, height: 900 });
  try {
    await openSalesReports(p);
    await p.locator('[data-act="wh-ins-pick"]').click();
    await p.locator("#insCustSearch").fill(customer);
    await p.locator(".ins-pick-row", { hasText: customer }).click();
    await settled(p);
    const chart = p.locator('section[aria-labelledby="insTime"]');
    const bar = chart.locator('.ins-col[title*="-£380"]');
    await bar.waitFor({ timeout: 10000 });
    assert.match(await bar.getAttribute("title"), /Campo Santo Washed: £95[\s\S]*Rosalina Ramos Natural: -£475/);
    assert.equal(await bar.locator(".ins-stack.negative .ins-seg").count(), 1);
    assert.ok(await bar.evaluate(column => {
      const zero = column.closest(".ins-plot").querySelector(".ins-grid.base").getBoundingClientRect().top;
      const positive = column.querySelector(".ins-stack:not(.negative)").getBoundingClientRect();
      const negative = column.querySelector(".ins-stack.negative").getBoundingClientRect();
      return positive.top < zero && negative.bottom > zero;
    }));
    assert.doesNotMatch(await p.locator(".ins-moves").innerText(), /% of all coffee/);
    await salesView(p, "coffee");
    const table = p.locator('[aria-label="Sales by coffee"] table');
    await table.waitFor();
    assert.match(await table.getByRole("row", { name: /Rosalina/ }).innerText(), /-£475[\s\S]*-10 kg/);
    assert.equal(await table.getByRole("columnheader", { name: "Share of kg" }).count(), 0);
    const [download] = await Promise.all([p.waitForEvent("download"), p.locator('[data-act="wh-ins-csv"]').click()]);
    const csv = Buffer.concat(await (await download.createReadStream()).toArray()).toString();
    const exportRows = await p.evaluate(text => window.SCSalesImport.csv(text), csv);
    const rosalina = exportRows.find(row => row[1] === "Honduras Rosalina Ramos Natural");
    assert.deepEqual(rosalina?.slice(2), ["-10", "-40", "0", "0", "-475"]);
    const campo = exportRows.find(row => row[1] === "Colombia Campo Santo Washed");
    assert.deepEqual(campo?.slice(2), ["5", "0", "0", "5", "95"]);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});
