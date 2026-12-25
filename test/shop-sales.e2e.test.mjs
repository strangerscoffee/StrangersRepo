// Admin → Wholesale → Insights → Shop sales (22 Dec 2026), on a phone and an iPad in light and dark: shops read from a
// Zettle stand-in, products checked in the sheet, a shop's role changed, nothing wider than the screen.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, mock, ADMIN;
const ukDay = ms => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
const today = ukDay(Date.now()), from = ukDay(Date.parse(today + "T12:00:00Z") - 4 * 86400000);
const cookieOf = r => (r.headers.getSetCookie().find(v => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];

before(async () => {
  mock = createServer((rq, rs) => {
    rs.setHeader("content-type", "application/json");
    if (rq.url === "/token") return rs.end(JSON.stringify({ access_token: "tok" }));
    if (rq.url.startsWith("/purchases/v2")) return rs.end(JSON.stringify({ purchases: [
      { site: { uuid: "dove", displayName: "Dove Street" }, amount: 2070, products: [{ name: "Bom Jesus", variantName: "500g", quantity: "1", unitPrice: 1600 }, { name: "Flat White", quantity: "2", unitPrice: 350 }], payments: [{ uuid: "pay-1", type: "IZETTLE_CARD", amount: 2070 }] },
      { site: { uuid: "pot", displayName: "Pottergate" }, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "2", unitPrice: 900 }] },
      { site: { uuid: "jar", displayName: "Jarrolds" }, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "1", unitPrice: 900 }] },
    ] }));
    if (rq.url.startsWith("/v2/accounts/")) return rs.end(JSON.stringify([{ originatorTransactionUuid: "pay-1", amount: -36 }]));
    if (rq.url.startsWith("/organizations/self/products/v2")) return rs.end(JSON.stringify([
      { name: "Bom Jesus", category: { name: "Retail coffee" }, variants: [{ name: "500g" }, { name: "250g" }] },
      { name: "Flat White", category: { name: "Coffee drinks" }, variants: [] }]));
    rs.statusCode = 404; rs.end("{}");
  });
  await new Promise(r => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ vars: { SLACK_TEST_HOOKS: "1", ZETTLE_TEST_URL: `http://127.0.0.1:${mock.address().port}`, ZETTLE_CLIENT_ID: "c", ZETTLE_API_KEY: "k", ZETTLE_SALES_FROM: from } });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  const sync = await fetch(srv.base + "/api/admin/wholesale/insights/shops/sync", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: "{}" });
  assert.equal(sync.status, 200, await sync.text());
});
after(async () => { await b?.close(); await srv?.stop(); mock?.close(); });

async function openShops(viewport, colorScheme) {
  const ctx = await b.newContext({ viewport, colorScheme });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(String(e)));
  await p.goto(srv.base + "/admin#wholesale/insights");
  await p.locator(".ins-workspace").waitFor();
  await p.locator('[data-act="wh-ins-view"][data-id="shops"]').click();
  await p.getByRole("heading", { name: "Shop sales from Zettle" }).waitFor();
  return { ctx, p, errors };
}
// A shop card opens to its coffees; a redraw (the page refreshing its figures) can close it again, so keep trying.
async function openCard(card, row) {
  await card.locator("summary", { hasText: /[1-9]\d* bags?/ }).waitFor();
  for (let i = 0; i < 10; i++) {
    if (!(await card.evaluate(e => e.open).catch(() => false))) await card.locator("summary").click().catch(() => {});
    if (await row.isVisible().catch(() => false)) return;
    await new Promise(r => setTimeout(r, 300));
  }
  await row.waitFor();
}
const noOverflow = async p => assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing wider than the screen");

test("check products, see the Roastery shop's 500 g bags and move a shop, on a phone in light", async () => {
  const { ctx, p, errors } = await openShops({ width: 390, height: 844 }, "light");
  await p.getByText("2 coffee products aren't matched.").waitFor();
  await p.locator(".shop-status").getByText("Connected", { exact: true }).waitFor();
  assert.match(await p.locator(".shop-status").innerText(), /Last read[\s\S]*Roastery today · Cafe today/);
  await p.getByText("Left out: Jarrolds. Change this in Settings.").waitFor();
  await p.getByRole("button", { name: "Match products" }).click();
  await p.getByRole("heading", { name: "Zettle products" }).waitFor();
  assert.equal(await p.locator("[data-shop-row]").count(), 2, "what needs matching comes first");
  assert.equal(await p.locator('[data-sheet="save"]').isDisabled(), true, "nothing is saved until a product is ticked");
  await p.locator('#shopTabs [data-id="all"]').click();
  assert.equal(await p.locator("[data-shop-row]").count(), 3);
  await p.locator("#shopFind").fill("flat");
  assert.equal(await p.locator("[data-shop-row]").count(), 1, "search");
  await p.locator("#shopFind").fill("");
  await noOverflow(p);
  await p.locator('#shopTabs [data-id="match"]').click();
  await p.locator('[data-sheet="several"]').click();
  await p.getByRole("button", { name: "Save 2 products" }).click();
  await p.getByText("2 products saved").waitFor();
  const card = p.locator(".shop-card", { has: p.getByRole("heading", { name: "Roastery" }) });
  await openCard(card, card.locator('td[data-label="500 g bags"]').first());
  assert.match(await card.locator('[aria-label="Roastery: coffee sold"] tbody tr').first().innerText(), /Brazil Fazenda Bom Jesus Natural/);
  await card.getByRole("rowheader", { name: "Coffee drinks" }).waitFor();
  assert.match(await p.locator(".shop-all").innerText(), /All shops/);
  await p.locator('[data-act="wh-ins-shop-settings"]').click();
  const dove = p.locator(".shop-site", { has: p.getByRole("heading", { name: /^Roastery/ }) });
  assert.equal(await dove.locator('[aria-pressed="true"]').innerText(), "Counts as demand");
  const cafe = p.locator(".shop-site", { has: p.getByRole("heading", { name: /^Cafe/ }) });
  // Counting a shop that orders on the trade site as demand would count its coffee twice, so it asks first.
  await cafe.getByRole("button", { name: "Counts as demand" }).click();
  await p.getByText(/that coffee is counted twice/).waitFor();
  await p.getByRole("button", { name: "Cancel" }).last().click();
  assert.equal(await cafe.locator('[aria-pressed="true"]').innerText(), "View only");
  await cafe.getByRole("button", { name: "Left out" }).click();
  await cafe.locator('[aria-pressed="true"]', { hasText: "Left out" }).waitFor();
  await noOverflow(p);
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const [name, viewport, scheme] of [["phone, dark", { width: 390, height: 844 }, "dark"], ["iPad, light", { width: 820, height: 1180 }, "light"], ["iPad, dark", { width: 820, height: 1180 }, "dark"]]) {
  test(`the Shop sales view fits on an ${name}`, async () => {
    const { ctx, p, errors } = await openShops(viewport, scheme);
    await p.locator("#shopDates").selectOption("custom");
    await p.locator("#shopFrom").fill(from);
    await p.locator("#shopTo").fill(today);
    await p.getByRole("button", { name: "Show dates", exact: true }).click();
    await p.getByText(/compared with/).waitFor();
    await p.locator(".shop-all").getByRole("heading", { name: "All shops" }).waitFor();
    await p.locator(".shop-all").getByText("Coffee in drinks").waitFor();
    await p.locator(".shop-all").getByText("10% off full price").waitFor();
    await p.locator(".shop-all").locator("div", { hasText: /^Paid into the bank£[\d.,]+card less fees$/ }).waitFor();
    // Hide figures blurs every shop's figures, not only All shops; shop names stay readable.
    await p.evaluate(() => document.documentElement.setAttribute("data-hide-figures", ""));
    const blur = await p.evaluate(() => [...document.querySelectorAll(".shop-card")].map(card => ({
      name: getComputedStyle(card.querySelector("h4")).filter,
      figures: [...card.querySelectorAll(".shop-money, .shop-change, .shop-facts dd")].map(e => getComputedStyle(e).filter) })));
    assert.ok(blur.length >= 2, "shop cards and All shops");
    for (const card of blur) { assert.equal(card.name, "none"); assert.ok(card.figures.length && card.figures.every(f => /blur/.test(f)), JSON.stringify(card)); }
    await p.evaluate(() => document.documentElement.removeAttribute("data-hide-figures"));
    await noOverflow(p);
    // A phone has one Category list beside the dates and All shops first; bigger screens have the buttons.
    const phone = viewport.width < 760, first = async sel => (await p.locator(sel).first().boundingBox()).y;
    assert.equal(await p.locator("#shopCategory").isVisible(), phone);
    assert.equal(await p.locator(".shop-cats").isVisible(), !phone);
    assert.equal(await p.locator("#shopCompare").isVisible(), !phone);
    assert.equal(await first(".shop-all") < await first(".shop-cards"), phone);
    if (phone) await p.locator("#shopCategory").selectOption("Coffee drinks");
    else await p.locator('[data-act="wh-ins-shop-cat"][data-id="Coffee drinks"]').click();
    await p.getByText(/Coffee drinks only/).waitFor();
    assert.equal(await p.locator('[data-act="wh-ins-shop-cats-all"]').getAttribute("aria-pressed"), "false");
    await noOverflow(p);
    if (phone) await p.locator("#shopCategory").selectOption("*");
    else await p.locator('[data-act="wh-ins-shop-cats-all"]').click();
    await p.locator('[data-act="wh-ins-shop-cats-all"][aria-pressed="true"]').waitFor({ state: "attached" });
    if (phone) {
      await p.locator("#shopComparePhone").selectOption("none"); await p.getByText(/compared with/).waitFor({ state: "detached" });
      await p.locator("#shopComparePhone").selectOption("year"); await p.getByText(/compared with/).waitFor();
    }
    await p.getByText("What's included").click(); await p.getByText(/including VAT, after discounts/).waitFor();
    await p.locator("#shopDates").selectOption("today");
    await p.getByText(/Today so far, read every 15 minutes/).waitFor();
    await noOverflow(p);
    await p.locator("#shopDates").selectOption("yesterday");
    await p.waitForFunction(() => !document.querySelector(".ins-results").hasAttribute("aria-busy") && !/Today so far/.test(document.body.innerText));
    await noOverflow(p);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test("Reports → Shop sales opens straight on the Zettle figures, and the link works on its own", async () => {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(String(e)));
  await p.goto(srv.base + "/admin#overview");
  await p.locator('#main[aria-busy="false"]').waitFor();
  await p.locator('[data-act="admin-reports"]:visible').first().click();
  await p.locator(".admin-reports").getByRole("link", { name: "Shop sales" }).click();
  await p.getByRole("heading", { name: "Shop sales from Zettle" }).waitFor();
  assert.equal(await p.locator('[data-act="wh-ins-view"][data-id="shops"]').getAttribute("aria-pressed"), "true");
  // A refresh stays on Shop sales.
  await p.reload(); await p.getByRole("heading", { name: "Shop sales from Zettle" }).waitFor();
  assert.match(p.url(), /#wholesale\/insights\/shops$/);
  await p.goto(srv.base + "/admin#overview");
  await p.locator('#main[aria-busy="false"]').waitFor();
  await p.goto(srv.base + "/admin#wholesale/insights/shops");
  await p.getByRole("heading", { name: "Shop sales from Zettle" }).waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("a past coffee takes its name and bag from the Zettle product, with nothing added to the website", async () => {
  const ctx = await b.newContext({ viewport: { width: 820, height: 1180 } });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(String(e)));
  await p.goto(srv.base + "/admin#wholesale/insights/shops");
  await p.getByRole("heading", { name: "Shop sales from Zettle" }).waitFor();
  await p.locator('[data-act="wh-ins-shop-settings"]').click();
  await p.locator('[data-act="wh-ins-shop-products"]').first().click();
  await p.getByRole("heading", { name: "Zettle products" }).waitFor();
  await p.locator('#shopTabs [data-id="all"]').click();
  const row = p.locator("[data-shop-row]", { hasText: "Bom Jesus – 500g" });
  await row.locator("[data-map-coffee]").selectOption({ label: "Past coffee (not on the website)" });
  assert.equal(await row.locator("[data-map-title]").inputValue(), "Bom Jesus");
  assert.equal(await row.locator("[data-map-pack]").inputValue(), "half");
  await row.locator("[data-map-title]").fill("Old Bom Jesus lot");
  assert.equal(await row.locator("[data-map-pick]").isChecked(), true, "a changed product is ticked by itself");
  await p.getByRole("button", { name: "Save 1 product" }).click();
  await p.getByText("1 product saved").waitFor();
  const dove = p.locator(".shop-card", { has: p.getByRole("heading", { name: "Roastery" }) });
  await openCard(dove, dove.getByRole("rowheader", { name: "Old Bom Jesus lot" }));
  const coffees = await (await fetch(srv.base + "/api/admin/wholesale/catalogue", { headers: { cookie: ADMIN } })).text();
  assert.ok(!coffees.includes("Old Bom Jesus lot"), "nothing is added to the catalogue");
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const [name, viewport, scheme] of [["phone, light", { width: 390, height: 844 }, "light"], ["desktop, dark", { width: 1280, height: 900 }, "dark"]]) {
  test(`Sales reports → Retail shows the shops' till sales apart from wholesale (${name})`, async () => {
    const ctx = await b.newContext({ viewport, colorScheme: scheme });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(String(e)));
    await p.goto(srv.base + "/admin#payment-hub/reconciliation?tool=sales");
    await p.locator(".ins-viewbar").waitFor();
    await p.getByText(/Billed customers only\. Left out:.*the Roastery shop/).waitFor();
    await p.locator("#insWhose").selectOption("all");
    await p.getByText(/sold in our own shops, from the tills/).waitFor();
    // Every shop's bags and drinks are in the total, the drinks on a line of their own that says it's an estimate.
    await p.locator(".ins-drinks").getByText(/including about 0\.2 kg in shop drinks/).waitFor();
    if (await p.locator("#insView").isVisible()) await p.locator("#insView").selectOption("coffee");
    else await p.locator('[data-act="wh-ins-sales-view"][data-id="coffee"]').click();
    const drinks = p.locator('[data-find="roastery drinks (about)"]');
    assert.match(await drinks.innerText(), /Roastery drinks \(about\)[\s\S]*0\.2 kg/);
    if (process.env.SHOP_SHOTS) await p.screenshot({ path: `${process.env.SHOP_SHOTS}/sold-${name.replace(/\W+/g, "-")}.png`, fullPage: true });
    await p.locator("#insWhose").selectOption("billed"); await drinks.waitFor({ state: "detached" });
    await p.locator("#insWhose").selectOption("all"); await drinks.waitFor();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "the switch fits");
    if (await p.locator("#insView").isVisible()) await p.locator("#insView").selectOption("retail");
    else await p.locator('[data-act="wh-ins-sales-view"][data-id="retail"]').click();
    await p.getByText(/at till prices\. Not included in the wholesale figures/).waitFor();
    await p.locator(".ins-results").getByRole("heading", { name: /^Roastery/ }).waitFor();
    await p.locator(".ins-results").getByRole("rowheader", { name: "Roastery", exact: true }).waitFor();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing wider than the screen");
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test("the weekly roast plan has its own line for espresso in the Roastery shop's drinks", async () => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(String(e)));
  await p.goto(srv.base + "/admin#wholesale/insights");
  await p.locator(".ins-workspace").waitFor();
  await p.locator('[data-act="wh-ins-view"][data-id="roast"]').click();
  await p.locator("#insRoast").waitFor();
  await p.getByText(/of espresso for Roastery drinks/).waitFor();
  await p.getByText("Weekly forecast and batch calculation", { exact: true }).click();
  const row = p.locator('[data-roast="shop-espresso"]');
  await row.waitFor();
  assert.match(await row.innerText(), /Espresso for Roastery drinks/);
  assert.ok(Number(await row.locator("[data-batches]").innerText()) >= 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const [name, viewport, scheme] of [["phone, light", { width: 390, height: 844 }, "light"], ["desktop, dark", { width: 1280, height: 900 }, "dark"]]) {
  test(`Ordered or used? shows a shop whose orders weren't all put through (${name})`, async () => {
    const at = Date.now(), monday = Date.parse(today + "T12:00:00Z") - (((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7) * 86400000), week = n => ukDay(monday - n * 7 * 86400000), sql = [];
    const put = (id, kind, data) => sql.push(`INSERT OR REPLACE INTO wholesale_preview(id,kind,data,version,updated_at) VALUES('${id}','${kind}','${JSON.stringify(data)}',1,${at})`);
    put("c-cafe", "customer", { business: "Strangers Cafe", status: "Active", hidePrices: true });
    for (const n of [1, 2, 3]) {
      put("WS-cafe-" + n, "order", { business: "Strangers Cafe", customerId: "c-cafe", preview: false, status: "Dispatched", date: week(n), createdAt: at, lines: [{ productId: "brazil", title: "Brazil", pack: "kilo", quantity: n === 2 ? 5 : 20, grams: 1000, price: 2000 }] });
      sql.push(`INSERT OR REPLACE INTO shop_sales_days(day,site,product,qty,pence) VALUES('${week(n)}','pot','Latte',1100,400000)`);
    }
    sql.push("UPDATE shop_sales_sites SET role='view' WHERE uuid='pot'");
    srv.sql(sql.join(";"));
    const { ctx, p, errors } = await openShops(viewport, scheme), box = p.locator("#shopOrdering");
    await box.getByRole("heading", { name: "Ordered or used?" }).waitFor();
    await box.getByText("Check orders").waitFor();
    assert.match(await box.innerText(), /Cafe[\s\S]*more than it ordered \(\d+%\)/);
    await noOverflow(p);
    if (process.env.SHOP_SHOTS) await box.screenshot({ path: `${process.env.SHOP_SHOTS}/ordering-${name.split(",")[0]}.png` });
    await p.evaluate(() => document.documentElement.setAttribute("data-hide-figures", ""));
    const seen = await box.evaluate(e => [...e.querySelectorAll(".shop-ordering > p, td, tfoot td")].filter(x => { for (let n = x; n && n !== e.parentElement; n = n.parentElement) if (/blur/.test(getComputedStyle(n).filter)) return false; return true; }).map(x => x.textContent));
    assert.deepEqual(seen, [], "Hide figures blurs what each shop used and ordered");
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}
