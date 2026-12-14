import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { test } from "node:test";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";
import { accountA as historicalAccount, seedAccountingInsights } from "./quickbooks-history-insights-fixture.mjs";
import { addDays, mondayOf, ukDay } from "../src/insightsMath.ts";

const path = "/api/admin/wholesale/insights";
const today = ukDay(Date.now()), week = mondayOf(today), target = addDays(week, 7);
const orderId = id => "WS-" + String(id).padStart(32, "0");
const buyerA = "55555555-5555-4555-8555-555555555555";
const buyerB = "77777777-7777-4777-8777-777777777777";
const shop = "99999999-9999-4999-8999-999999999999";
const at = day => Date.parse(day + "T12:00:00Z");
const coffeeLine = (quantity, pack = "kilo", price = 2400) => ({
  productId: "campo", title: "Colombia Campo Santo Washed", pack, quantity, price, grams: pack === "half" ? 500 : 1000, grind: "beans",
});

test("dispatch, saved forecasts, account identity and revenue drivers work from warehouse records", async t => {
  const fixture = await startEditorFixture({ assetsDirectory: process.env.STRANGERS_ASSETS_DIRECTORY });
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const save = (kind, id, data) => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)")
    .bind(kind, id, JSON.stringify(data), Date.now());
  const account = (id, internal = false) => save("customer", id, {
    business: internal ? "Roastery Shop" : "Twin Café", status: "Active", hidePrices: internal, noInvoice: internal,
  });
  const order = (id, account, day, lines, extra = {}) => save("order", orderId(id), {
    business: account === shop ? "Roastery Shop" : "Twin Café", customerId: account, reference: "Fixture " + id, status: "Dispatched",
    preview: false, date: day, createdAt: at(day), dispatchedAt: at(day), dispatchDate: day, lines, ...extra,
  });
  const rows = [account(buyerA), account(buyerB), account(shop, true)];
  for (let i = 9; i > 0; i--) {
    const day = addDays(week, -i * 7 + 1);
    rows.push(order(i, buyerA, day, [coffeeLine(i > 4 ? 12 : 8)], { business: i > 4 ? "Old Trading Name" : "Twin Café",
      locationId: i > 4 ? "primary" : "branch-a", locationSnapshot: { name: i > 4 ? "Town Centre" : "Market Branch" } }));
    rows.push(order(100 + i, buyerB, day, [coffeeLine(3)]));
    rows.push(order(200 + i, shop, day, [coffeeLine(20, "kilo", 500)]));
  }
  rows.push(order(333, buyerA, today, [coffeeLine(14), coffeeLine(4, "half", 1400)], { status: "Preparing", reference: 'Fixture 333, "Lunch"', packedLines: [0], standing: { every: 1, seriesId: "fixture", run: 4 } }));
  rows.push(order(334, buyerA, today, [coffeeLine(6)], { status: "Preparing", dispatchDate: target, standing: { every: 1, seriesId: "future", run: 1 } }));
  rows.push(order(335, buyerB, today, [coffeeLine(1)], { status: "New", dispatchDate: addDays(today, -1) }));
  rows.push(order(336, buyerB, today, [coffeeLine(1)], { status: "New", dispatchDate: undefined }));
  await db.batch(rows);

  const request = async (method, suffix = "", body, cookie = fixture.cookie) => {
    const response = await fixture.request(admin, path + suffix, method, body, cookie);
    return { status: response.status, data: await response.json() };
  };
  const start = (await request("GET")).data;
  assert.equal(start.dispatch.orders.find(row => row.id === orderId(333)).lines[0].packed, true);
  assert.equal(start.customers.filter(row => row.name === "Twin Café").length, 2);
  assert.equal(start.customers.find(row => row.key === "account:" + buyerA).orders, 11, "trading names are grouped by account");
  const follows = (await request("GET", "/followups")).data;
  assert.equal(follows.rows[0].id, buyerA);
  assert.deepEqual([follows.rows[0].previous, follows.rows[0].current, follows.rows[0].score], [48000, 32000, 16000]);
  assert.deepEqual(follows.rows[0].branches.map(branch => branch.name).sort(), ["Market Branch", "Town Centre"]);
  assert.equal(follows.rows[0].reorder, false, "an upcoming standing delivery suppresses an automatic reorder alert");
  const drivers = (await request("GET", "/sales-explained")).data;
  assert.ok(drivers.lines.some(row => row.channel === "shops" && row.account === shop));
  assert.ok(!drivers.lines.some(row => row.order === orderId(333)), "unshipped orders do not become realised revenue");
  const older = await request("PUT", "/stock", { coffee: "campo", grams: 2000, countedDay: addDays(today, -1), ifVersion: 0 });
  assert.equal(older.status, 200);
  assert.equal((await request("PUT", "/stock", { coffee: "campo", grams: 5000, countedDay: today, ifVersion: 0 })).status, 409);
  assert.equal((await request("PUT", "/stock", { coffee: "campo", grams: 1000, countedDay: "2026-02-30", ifVersion: 1 })).status, 400);
  const untouchedCache = await db.prepare("DELETE FROM reporting_insights").run();
  assert.ok(untouchedCache.meta.changes);
  assert.equal((await request("POST", "/forecast-evidence", { week: target, generatedAt: start.generatedAt, key: "stale" })).status, 409);
  const capture = await request("POST", "/forecast-evidence", { week: target, generatedAt: start.generatedAt, key: start.dispatchForecastKey });
  assert.equal(capture.status, 200, JSON.stringify(capture.data));
  assert.equal((await request("POST", "/forecast-evidence", { week: target, generatedAt: start.generatedAt, key: start.dispatchForecastKey })).status, 409);
  const priorCapture = addDays(week, -14);
  await db.prepare("INSERT INTO insights_forecast_decisions(week,captured_at,captured_by,input_generated_at,data) VALUES(?,?,?,?,?)").bind(
    priorCapture, at(addDays(priorCapture, -1)), "fixture", at(addDays(priorCapture, -1)),
    JSON.stringify([{ week: priorCapture, coffee: "campo", title: "Campo", grams: 30000, low: 27000, high: 35000, available: true, baseline: 40000 }])).run();
  const review = (await request("GET", "/forecast-evidence")).data;
  assert.deepEqual([review.stats.n, review.stats.mae, review.stats.bias, review.stats.inside], [1, 1000, -1000, 1]);
  assert.deepEqual(review.stats.comparison, { size: 1, forecast: 1000, baseline: 9000 });
  const note = { week: priorCapture, coffee: "campo", condition: "stockout", topUps: 2, leftoverGrams: 1500, ifVersion: 0 };
  const observed = await request("PUT", "/forecast-evidence/observation", note);
  assert.equal(observed.status, 200);
  assert.equal((await request("GET", "/forecast-evidence")).data.stats.n, 0, "a reported stockout invalidates this accuracy observation");
  assert.equal((await request("PUT", "/forecast-evidence/observation", note)).status, 409);
  const updated = await request("PUT", "/forecast-evidence/observation", { ...note, condition: "observed", ifVersion: 1 });
  assert.equal(updated.status, 200);
  assert.equal((await request("GET", "/stock", undefined, "none")).status, 401);

  const history = await seedAccountingInsights(db);
  const creditDay = addDays(week, -3);
  await db.batch([
    db.prepare("UPDATE qb_history_runs SET to_day=? WHERE id='insights-history-run'").bind(today),
    db.prepare("INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner) VALUES('insights-history-run','CreditMemo','200',?,'51','QB-200',-2400,-2400,NULL,'',?,?)")
      .bind(creditDay, JSON.stringify([{ item: "10", qty: -1, net: -2400 }]), historicalAccount),
  ]);
  await history.enable(true);
  const afterCredit = await request("GET", "/sales-explained");
  assert.equal(afterCredit.status, 200, JSON.stringify(afterCredit.data));
  assert.ok(afterCredit.data.lines.some(line => line.reference === "QB-200" && line.account === historicalAccount && line.adjustment && line.pence === -2400),
    "reviewed credits still contribute after the site cutover without adding purchase weight");
  await history.enable(false);

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const screenshots = process.env.INSIGHTS_PLANNING_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [name, width, height] of [["desktop", 1440, 920], ["phone", 390, 844]]) {
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch: name === "phone" });
    try {
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(() => { window.print = () => { window.__printed = document.getElementById("wPrintArea")?.innerText || ""; }; });
      await page.goto(admin + "/#wholesale/insights");
      await page.getByRole("heading", { name: "Dispatch roast plan" }).waitFor();
      const first = page.locator(".ins-dispatch-row").first();
      await first.getByText("Stale count", { exact: false }).waitFor();
      await first.locator("summary").click();
      await first.getByText("Already packed", { exact: true }).waitFor();
      await first.getByText("Overdue backlog", { exact: true }).waitFor();
      await first.getByText("Dispatch date missing", { exact: true }).first().waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name);
      if (screenshots) await page.screenshot({ path: screenshots + "/dispatch-" + name + ".png", fullPage: true, animations: "disabled" });
      await page.getByLabel("Planning scenario").selectOption("light");
      await page.getByText("The expected batches stay fixed", { exact: false }).waitFor();
      await page.getByRole("button", { name: "Print plan", exact: true }).click();
      await page.waitForFunction(() => window.__printed);
      assert.match(await page.evaluate(() => window.__printed), /Dispatch roast plan[\s\S]*10% lower roast yield[\s\S]*Additional expected[\s\S]*Fixture 333/);
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Plan CSV", exact: true }).click()]);
      const csv = Buffer.concat(await (await download.createReadStream()).toArray()).toString();
      const [columns, ...exports] = await page.evaluate(text => window.SCSalesImport.csv(text), csv);
      assert.deepEqual(columns.slice(0, 8), ["Dispatch day", "Scenario", "Coffee", "Booked (kg)", "Already packed (kg)", "Backlog (kg)", "Undated (kg)", "Additional expected (kg)"]);
      assert.equal(exports.every(row => row.length === columns.length), true, "empty dispatch days retain the CSV columns");
      assert.equal(exports.filter(row => row[0] === today).length, 1);
      const todayRow = exports.find(row => row[0] === today);
      assert.equal(todayRow[columns.indexOf("500 g bags to pack")], "4");
      assert.match(todayRow[columns.indexOf("Orders")], /Fixture 333, "Lunch"/);
      await page.getByRole("button", { name: "Hide figures", exact: true }).click();
      await page.getByRole("button", { name: "Plan CSV", exact: true }).waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Figures hidden", exact: true }).click();
      await page.getByRole("button", { name: "Plan CSV", exact: true }).waitFor();

      await page.getByRole("button", { name: "Customer follow-ups", exact: true }).click();
      await page.getByRole("heading", { name: "Customer follow-ups" }).waitFor();
      await page.locator(".ins-followup-row summary").first().click();
      await page.getByRole("link", { name: "Open customer history" }).waitFor();
      await page.getByText("Market Branch", { exact: true }).waitFor();
      if (screenshots) await page.screenshot({ path: screenshots + "/followups-" + name + ".png", fullPage: true, animations: "disabled" });
      await page.getByRole("button", { name: "Hide figures", exact: true }).click();
      assert.doesNotMatch(await page.locator(".ins-workspace").ariaSnapshot(), /Twin Café|Market Branch|16 kg/);
      await page.getByRole("button", { name: "Figures hidden", exact: true }).click();
      await page.getByRole("button", { name: "Sales drivers", exact: true }).click();
      await page.getByRole("heading", { name: "What changed in coffee sales" }).waitFor();
      await page.getByRole("button", { name: "Download comparison", exact: true }).waitFor();
      await page.getByRole("button", { name: "Hide figures", exact: true }).click();
      await page.getByRole("button", { name: "Download comparison", exact: true }).waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Figures hidden", exact: true }).click();
      await page.getByRole("button", { name: "Download comparison", exact: true }).waitFor();
      await page.getByLabel("Coffee", { exact: true }).selectOption("campo", { timeout: 10000 }).catch(async error => {
        throw new Error(await page.locator(".ins-workspace").innerText(), { cause: error });
      });
      await page.getByText("Estimate contribution with known costs", { exact: true }).click();
      await page.getByLabel("Green coffee (£ per kg)").fill("5");
      await page.getByLabel("Roasted yield (%)").fill("80");
      await page.getByLabel("Packaging (£ per bag)").fill("0.5");
      await page.getByLabel("Total allocated fulfilment (£)").fill("10");
      await page.getByText(/Modelled contribution £/).waitFor();
      if (screenshots) await page.screenshot({ path: screenshots + "/drivers-" + name + ".png", fullPage: true, animations: "disabled" });
      await page.getByRole("button", { name: "Forecast", exact: true }).click();
      await page.getByRole("heading", { name: "Forecast decisions", exact: true }).waitFor();
      await page.getByText("Within estimated range", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});
