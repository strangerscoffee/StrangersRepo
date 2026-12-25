// Shop sales from Zettle (22 Dec 2026): read a day at a time, replaced whole so nothing counts twice; shops count
// as demand, view only or are left out; only checked coffee products count; demand shops join Insights.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { addDays, mondayOf } from "../src/insightsMath.ts";
import { createServer } from "node:http";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, mock, ADMIN, productsRefused = false;
const library = [
  { name: "Bom Jesus", category: { name: "Retail coffee" }, variants: [{ name: "250g" }] },
  { name: "Bom Jesus 500g", category: { name: "Retail coffee" }, variants: [{ name: "" }] },
  { name: "Flat White", category: { name: "Coffee drinks" }, variants: [] },
];
const reads = [];
let financeRefused = false;
const ukDay = ms => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
const today = ukDay(Date.now());
const back = n => ukDay(Date.parse(today + "T12:00:00Z") - n * 86400000);
const dove = { uuid: "site-dove", displayName: "Dove Street" }, pot = { uuid: "site-pot", displayName: "Pottergate" }, ber = { uuid: "site-ber", displayName: "Ber Street" };
const dayOfSales = () => [
  { site: dove, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "2", unitPrice: 900 }, { name: "Flat White", quantity: "1", unitPrice: 350 }],
    payments: [{ uuid: "PAY-CARD-1", type: "IZETTLE_CARD", amount: 2150 }] },
  { site: dove, products: [{ name: "Bom Jesus 500g", quantity: "1", unitPrice: 1600 }], payments: [{ uuid: "pay-cash-1", type: "IZETTLE_CASH", amount: 1600 }] },
  { site: dove, amount: 0, products: [{ name: "Staff coffee", quantity: "1", unitPrice: 300 }] }, // given away: all discount
  { site: pot, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "3", unitPrice: 900 }] },
  { site: ber, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "5", unitPrice: 900 }] },
];
const cookieOf = r => (r.headers.getSetCookie().find(v => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, text, cookie: cookieOf(r) };
}
async function ok(method, path, body) { const r = await call(method, path, body); assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${r.text}`); return r.body; }

before(async () => {
  mock = createServer((rq, rs) => { let b = ""; rq.on("data", d => (b += d)); rq.on("end", () => {
    rs.setHeader("content-type", "application/json");
    if (rq.url === "/token") return rs.end(JSON.stringify({ access_token: "tok" }));
    if (rq.url.startsWith("/purchases/v2")) {
      const q = new URL(rq.url, "http://x").searchParams, start = Date.parse(q.get("startDate") + "Z");
      reads.push(ukDay(start + 2 * 3600000));
      return rs.end(JSON.stringify({ purchases: dayOfSales() }));
    }
    if (rq.url.startsWith("/v2/accounts/")) {
      if (financeRefused) { rs.statusCode = 403; return rs.end("{}"); }
      // The same fee in both accounts (pending, then settled) and one for a payment on another day: counted once, and not at all.
      return rs.end(JSON.stringify([{ originatorTransactionUuid: "pay-card-1", amount: -37, originatorTransactionType: "PAYMENT_FEE" }, { originatorTransactionUuid: "someone-else", amount: -99 }]));
    }
    if (rq.url.startsWith("/organizations/self/products/v2")) { if (productsRefused) { rs.statusCode = 403; return rs.end("{}"); } return rs.end(JSON.stringify(library)); }
    rs.statusCode = 404; rs.end("{}");
  }); });
  await new Promise(r => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ vars: { SLACK_TEST_HOOKS: "1", ZETTLE_TEST_URL: `http://127.0.0.1:${mock.address().port}`, ZETTLE_CLIENT_ID: "c", ZETTLE_API_KEY: "k", ZETTLE_SALES_FROM: back(6) } });
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
});
after(async () => { await srv?.stop(); mock?.close(); });

const shops = async () => ok("GET", "/api/admin/wholesale/insights/shops?weeks=4");
const site = (d, uuid) => d.sites.find(s => s.uuid === uuid);

test("reads every day once, sets each shop's default and asks for coffee products to be checked", async () => {
  const r = await ok("POST", "/api/admin/wholesale/insights/shops/sync", {});
  assert.equal(r.error, null);
  assert.deepEqual([...new Set(reads)].sort(), [6, 5, 4, 3, 2, 1, 0].map(back));
  const d = await shops();
  assert.equal(d.sync.caughtUp, true);
  assert.equal(site(d, "site-dove").role, "demand");
  assert.equal(site(d, "site-pot").role, "view");
  assert.equal(site(d, "site-ber").role, "off");
  assert.equal(d.toCheck, 2, "the two bean products are guessed as coffee and wait to be checked");
  assert.equal(d.toCheckBags, 7 * (2 + 1 + 3 + 5), "and how many bags aren't counted until then");
  assert.deepEqual(d.sites.map(s => [s.name, s.zettleName, s.lastSale]), [["Roastery", "Dove Street", today], ["Cafe", "Pottergate", today], ["Factory", "Ber Street", today]], "the site's own shop names, in its order, with each one's latest sale");
  assert.deepEqual(site(d, "site-dove").coffees, [], "nothing counts until checked");
  assert.equal((await ok("GET", "/api/admin/wholesale/insights")).sources.shopLines, 0);
});

test("checked products count by weight, 500 g bags included; drinks stay out; reading again never doubles", async () => {
  const p = await ok("GET", "/api/admin/wholesale/insights/shops/products");
  const guess = Object.fromEntries(p.products.map(x => [x.product, x.mapping]));
  assert.equal(guess["Bom Jesus – 250g"].coffee, "brazil");
  assert.equal(guess["Bom Jesus 500g"].pack, "half");
  assert.equal(guess["Flat White"].pack, "ignore");
  await ok("PUT", "/api/admin/wholesale/insights/shops/products", { mappings: [
    { product: "Bom Jesus – 250g", coffee: "brazil", pack: "quarter" },
    { product: "Bom Jesus 500g", coffee: "brazil", pack: "half" },
    { product: "Flat White", pack: "ignore" },
  ] });
  const check = async () => {
    const d = await shops(), c = site(d, "site-dove").coffees[0];
    assert.equal(d.toCheck, 0);
    assert.equal(c.title, "Brazil Fazenda Bom Jesus Natural");
    assert.equal(c.grams, 7 * (2 * 250 + 500));
    assert.deepEqual(c.bags, { 250: 14, 500: 7 });
    assert.equal(c.pence, 7 * (1800 + 1600));
    assert.equal(site(d, "site-pot").coffees[0].grams, 7 * 3 * 250, "view-only shops still show");
  };
  await check();
  await ok("POST", "/api/admin/wholesale/insights/shops/sync", {});
  await check();
});

test("only demand shops join Insights, and changing a shop's role follows at once", async () => {
  assert.equal((await ok("GET", "/api/admin/wholesale/insights")).sources.shopLines, 14);
  await ok("PUT", "/api/admin/wholesale/insights/shops/sites/site-dove", { role: "view" });
  assert.equal((await ok("GET", "/api/admin/wholesale/insights")).sources.shopLines, 0);
  await ok("PUT", "/api/admin/wholesale/insights/shops/sites/site-ber", { role: "demand" });
  assert.equal((await ok("GET", "/api/admin/wholesale/insights")).sources.shopLines, 7);
  assert.equal((await call("PUT", "/api/admin/wholesale/insights/shops/sites/site-ber", { role: "everything" })).status, 400);
  assert.equal((await call("PUT", "/api/admin/wholesale/insights/shops/sites/nowhere", { role: "view" })).status, 404);
});

test("the Roastery shop counts at wholesale prices; till sales stay apart in the retail figures", async () => {
  await ok("PUT", "/api/admin/wholesale/insights/shops/sites/site-dove", { role: "demand" });
  await ok("PUT", "/api/admin/wholesale/insights/shops/sites/site-ber", { role: "off" });
  const brazil = (await ok("GET", "/api/wholesale/catalogue")).products.find(p => p.id === "brazil");
  const insights = await ok("GET", "/api/admin/wholesale/insights");
  const dove = insights.customers.find(c => c.name === "Roastery shop");
  assert.equal(dove.pence, 7 * (2 * brazil.prices.quarter + Math.round(brazil.prices.kilo / 2)), "250 g at the 250 g price, 500 g at half the 1 kg price");
  assert.ok(!insights.customers.some(c => /Pottergate|Cafe shop/.test(c.name)), "view-only shops stay out of wholesale");
  const r = await ok("GET", `/api/admin/wholesale/insights/shops/retail?from=${back(6)}&to=${today}`);
  assert.deepEqual(r.shops.map(s => s.name), ["Roastery", "Cafe"], "every shop that isn't left out");
  assert.equal(r.shops[0].pence, 7 * (1800 + 1600), "till prices");
  assert.equal(r.shops[1].grams, 7 * 3 * 250);
  assert.equal(r.total.pence, 7 * (1800 + 1600) + 7 * 3 * 900);
  assert.equal((await call("GET", "/api/admin/wholesale/insights/shops/retail?from=x&to=y")).status, 400);
});


test("any period with a comparison: each shop's totals, all shops together and day by day", async () => {
  const d = await ok("GET", `/api/admin/wholesale/insights/shops?from=${back(2)}&to=${back(1)}&cfrom=${back(5)}&cto=${back(3)}`);
  const perDay = { grams: 2 * 250 + 500 + 3 * 250, pence: 1800 + 350 + 1600 + 3 * 900, bags: 2 + 1 + 3 };
  assert.deepEqual(site(d, "site-dove").total, { grams: 2 * 1000, pence: 2 * 3750, bags: 6, discount: 2 * 300 }, "every product's takings after discounts (the free staff coffee is all discount); bags and kg from coffee");
  assert.deepEqual(site(d, "site-dove").compare, { grams: 3 * 1000, pence: 3 * 3750, bags: 9, discount: 3 * 300 });
  assert.deepEqual(d.total, { grams: 2 * perDay.grams, pence: 2 * perDay.pence, bags: 2 * perDay.bags, discount: 2 * 300 }, "left-out shops aren't in All shops");
  assert.deepEqual(d.compareTotal, { grams: 3 * perDay.grams, pence: 3 * perDay.pence, bags: 3 * perDay.bags, discount: 3 * 300 });
  assert.deepEqual(d.days.map(x => x.day), [back(2), back(1)]);
  assert.equal(d.compareDays.length, 3);
  assert.equal(d.days[0].pence, perDay.pence);
  const none = await ok("GET", `/api/admin/wholesale/insights/shops?from=${back(1)}&to=${back(1)}`);
  assert.equal(none.compare, null); assert.equal(none.compareTotal, null); assert.equal(site(none, "site-dove").compare, null);
  for (const q of [`from=${back(1)}&to=${back(2)}`, "from=2020-01-01&to=2026-12-01", `from=${back(1)}&to=${back(1)}&cfrom=x&cto=y`])
    assert.equal((await call("GET", `/api/admin/wholesale/insights/shops?${q}`)).status, 400, q);
});

test("categories come from the Zettle product library and can be switched off", async () => {
  const q = `from=${back(2)}&to=${back(1)}&cfrom=${back(5)}&cto=${back(3)}`;
  const all = await ok("GET", `/api/admin/wholesale/insights/shops?${q}`);
  assert.ok(all.categoryStatus.readAt); assert.equal(all.categoryStatus.error, null);
  assert.deepEqual(all.categories.map(c => [c.name, c.pence, c.hidden]), [["Retail coffee", 2 * (1800 + 1600 + 2700), false], ["Coffee drinks", 2 * 350, false], ["No category", 0, false]]);
  assert.deepEqual(site(all, "site-dove").categories.map(c => c.name), ["Retail coffee", "Coffee drinks", "No category"]);
  const drinks = await ok("GET", `/api/admin/wholesale/insights/shops?${q}&hide=${encodeURIComponent(JSON.stringify(["Retail coffee"]))}`);
  assert.deepEqual(site(drinks, "site-dove").total, { grams: 0, pence: 2 * 350, bags: 0, discount: 2 * 300 }, "hiding the coffee category hides its bags too");
  assert.equal(drinks.compareTotal.pence, 3 * 350);
  assert.equal(drinks.categories.find(c => c.name === "Retail coffee").hidden, true, "a hidden category is still listed to switch back on");
  assert.equal((await call("GET", `/api/admin/wholesale/insights/shops?${q}&hide=nope`)).status, 400);
  const only = await ok("GET", `/api/admin/wholesale/insights/shops?${q}&only=${encodeURIComponent("Coffee drinks")}`);
  assert.deepEqual(site(only, "site-dove").total, { grams: 0, pence: 2 * 350, bags: 0, discount: 0 }, "one category on its own");
  assert.equal(only.only, "Coffee drinks"); assert.deepEqual([...only.hidden].sort(), ["No category", "Retail coffee"]);
  productsRefused = true;
  await ok("POST", "/api/admin/wholesale/insights/shops/sync", {});
  const refused = await ok("GET", `/api/admin/wholesale/insights/shops?${q}`);
  assert.match(refused.categoryStatus.error, /can't read products/);
  assert.equal(refused.categories.length, 3, "the last categories read are kept");
  assert.equal(refused.sync.error, null, "sales still read");
  productsRefused = false;
});

test("about how much espresso went into drinks: on each shop and in the roast plan", async () => {
  await ok("PUT", "/api/admin/wholesale/insights/shops/sites/site-dove", { role: "demand" });
  const d = await ok("GET", `/api/admin/wholesale/insights/shops?from=${back(2)}&to=${back(1)}&cfrom=${back(5)}&cto=${back(3)}&only=${encodeURIComponent("Retail coffee")}`);
  assert.equal(site(d, "site-dove").espressoGrams, 2 * 19, "one flat white a day, whatever category is shown");
  assert.deepEqual(d.espresso, { grams: 2 * 19, compare: 3 * 19, gramsPerDrink: 19 });
  const insights = await ok("GET", "/api/admin/wholesale/insights");
  assert.deepEqual(insights.roast.espresso, { gramsPerWeek: Math.round(6 * 19 / 4), shops: ["Roastery"], gramsPerDrink: 19 }, "the last 28 full days, over 4");
});


test("card payments, cash and Zettle's fees per shop: what's paid into the bank", async () => {
  await ok("POST", "/api/admin/wholesale/insights/shops/sync", {});
  const d = await ok("GET", `/api/admin/wholesale/insights/shops?from=${today}&to=${today}`);
  const m = site(d, "site-dove").money;
  assert.deepEqual({ card: m.card, cash: m.cash, fees: m.fees, bank: m.bank, feesRead: m.feesRead }, { card: 2150, cash: 1600, fees: 37, bank: 2113, feesRead: true }, "one fee, counted once, against its own payment");
  assert.equal(d.money.card, 2150, "All shops: shops left out aren't counted");
  assert.equal(d.feeStatus.error, null);
  financeRefused = true;
  await ok("POST", "/api/admin/wholesale/insights/shops/sync", {});
  const refused = await ok("GET", `/api/admin/wholesale/insights/shops?from=${today}&to=${today}`);
  assert.equal(site(refused, "site-dove").money.feesRead, false, "fees not read: no bank figure");
  assert.match(refused.feeStatus.error, /Finance \(read\)/);
  assert.equal(site(refused, "site-dove").total.pence > 0, true, "sales are still read");
  financeRefused = false;
});

test("everything sold: our shops from their tills, not their trade orders, and orders that were never put through", async () => {
  const at = Date.now(), week = addDays(mondayOf(today), -21);
  const sql = [], put = (kind, id, data) => sql.push(`INSERT INTO wholesale_preview(id,kind,data,version,updated_at) VALUES('${id}','${kind}','${JSON.stringify(data).replaceAll("'", "''")}',1,${at})`);
  const line = (quantity) => [{ productId: "brazil", title: "Brazil", pack: "kilo", quantity, grams: 1000, price: 2000 }];
  const order = (id, customer, business, day, kg, more = {}) => put("order", id, { business, customerId: customer, customerSnapshot: { id: customer, name: business }, preview: false, status: "Dispatched", date: day, createdAt: at, lines: line(kg), ...more });
  put("customer", "c-cafe", { business: "Strangers Cafe", status: "Active", hidePrices: true });
  put("customer", "c-swap", { business: "Norfolk Spirit Company", status: "Active", hidePrices: true });
  put("customer", "c-trade", { business: "The Bean Room", status: "Active" });
  order("WS-cafe-old", "c-cafe", "Strangers Cafe", addDays(week, -3), 1);
  order("WS-cafe", "c-cafe", "Strangers Cafe", addDays(week, 1), 20);
  order("WS-cafe-off", "c-cafe", "Strangers Cafe", addDays(week, 1), 50, { status: "Cancelled" });
  order("WS-swap", "c-swap", "Norfolk Spirit Company", addDays(week, 1), 5);
  order("WS-trade", "c-trade", "The Bean Room", addDays(week, 1), 10);
  sql.push(`UPDATE shop_sales_sites SET role=CASE uuid WHEN 'site-dove' THEN 'demand' WHEN 'site-pot' THEN 'view' ELSE 'off' END`);
  // That week the Cafe's till sold 100 bags of 250 g, 1,000 espresso drinks and 100 small filters: 45.2 kg.
  const till = (product, qty) => sql.push(`INSERT INTO shop_sales_days(day,site,product,qty,pence) VALUES('${addDays(week, 1)}','site-pot','${product}',${qty},${qty * 100})`);
  till("Bom Jesus – 250g", 100); till("Flat White", 1000); till("Filter – Small", 100);
  sql.push(`UPDATE shop_sales_products SET reviewed=1, data='{"coffee":"brazil","title":"Brazil","pack":"quarter","grams":250}' WHERE product='Bom Jesus – 250g'`);
  srv.sql(sql.join(";"));
  const get = q => ok("GET", "/api/admin/wholesale/insights" + q);
  const [sold, all, billed] = [await get("?sold=1"), await get(""), await get("?billed=1")];
  const on = (r, day) => r.daily.find(d => d.week === day), day = addDays(week, 1);
  // Everyone else's orders plus the till: 10 + 5 + 25 + 19 + 1.2 kg. The Cafe's own 20 kg order isn't added on top.
  assert.equal(on(sold, day).grams, 15000 + 25000 + 1000 * 19 + 100 * 12);
  assert.equal(on(sold, day).byCoffee["drinks:cafe"][0], 20200);
  assert.ok(on(sold, day).byCoffee["drinks:cafe"][1] > 0, "valued at the average wholesale price");
  assert.equal(on(sold, day).orders, 2, "a day at the till isn't an order");
  const names = r => r.customers.map(c => c.name);
  assert.ok(names(sold).includes("Cafe shop") && names(sold).includes("Norfolk Spirit Company") && !names(sold).includes("Strangers Cafe"), names(sold).join());
  assert.equal(sold.customers.some(c => c.name === "Factory shop"), false, "a shop left out isn't counted");
  assert.equal(on(all, day).grams, 35000, "the plan's own report is still what was ordered");
  assert.equal(on(billed, day).grams, 10000);
  assert.deepEqual(sold.forecast, all.forecast); assert.deepEqual(sold.roast.rows, all.roast.rows);
  assert.equal(sold.wholesaleFrom, day, "wholesale customers' first sale, not the shops'");
  const { ordering } = await shops();
  assert.deepEqual(ordering.map(o => o.name), ["Cafe"]);
  assert.deepEqual(ordering[0].weeks[0], { week, used: 45200, ordered: 20000 });
});
