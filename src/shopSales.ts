// Shop sales from Zettle (the owner's request, 22 Dec 2026; sums in the import-free src/shopSalesMath.ts).
// The Worker reads Zettle receipts with the host's read-only key (ZETTLE_CLIENT_ID / ZETTLE_API_KEY, READ:PURCHASE)
// from 1 January 2025, a day at a time, and keeps one total per day, shop and product name. Each day is replaced
// whole when it's read again, so nothing is counted twice. Admins choose how each shop counts (demand: in Insights'
// sales, forecast and roast plan, like a customer; view only; or left out) and which products are which coffee and
// bag weight. Only checked coffee products count. Nothing is sent to Zettle or QuickBooks.
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { catalogue } from "./wholesaleCatalogue";
import { customerKey, mondayOf, suggestMapping, type Mapping, type SaleLine } from "./insightsMath";
import { zettleBases, zettleConfigured, zettleToken } from "./zettle";
import {
  SHOP_ROLES, SHOP_SALES_FROM, addDays, feesOfDay, paymentsOfDay, drinkGrams, espressoGrams, wholesaleBagPrice, aggregateDay, defaultRole, packOf, productName, shopName, looksLikeCoffee, ukDayOf, ukMidnight,
  type FeeTxn, type ShopRole, type ZettlePurchase,
} from "./shopSalesMath";

const HOUR = 3600000, LEASE = 4 * 60000, TODAY_EVERY = 15 * 60000, REREAD_DAYS = 20;

export async function migrateShopSales(env: Env) {
  const sql = [
    "CREATE TABLE IF NOT EXISTS shop_sales_days (day TEXT NOT NULL, site TEXT NOT NULL, product TEXT NOT NULL, qty REAL NOT NULL, pence INTEGER NOT NULL, PRIMARY KEY(day, site, product))",
    "CREATE INDEX IF NOT EXISTS shop_sales_days_product ON shop_sales_days(product, day)",
    "CREATE TABLE IF NOT EXISTS shop_sales_sites (uuid TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, updated_at INTEGER, updated_by TEXT)",
    "CREATE TABLE IF NOT EXISTS shop_sales_products (product TEXT PRIMARY KEY, data TEXT NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER)",
    "CREATE TABLE IF NOT EXISTS shop_sales_sync (id INTEGER PRIMARY KEY CHECK(id=1), next_day TEXT, refreshed_at INTEGER, last_run INTEGER, last_error TEXT, lease INTEGER NOT NULL DEFAULT 0)",
    "INSERT OR IGNORE INTO shop_sales_sync (id, lease) VALUES (1, 0)",
  ];
  // Insights keeps a snapshot; any change to shop sales, shops or products makes it work the report out again.
  for (const op of ["INSERT", "UPDATE", "DELETE"]) for (const table of ["shop_sales_days", "shop_sales_sites", "shop_sales_products"])
    sql.push(`CREATE TRIGGER IF NOT EXISTS reporting_${table}_${op} AFTER ${op} ON ${table} BEGIN UPDATE reporting_revision SET revision=revision+1 WHERE id=1; END`);
  await env.DB.batch(sql.map(s => env.DB.prepare(s)));
}

/** Each Zettle product's category (the owner's request, 23 Dec 2026), read from the Zettle product library, which
 *  needs the key to also have READ:PRODUCT. Keyed by the same product names the sales use. */
export async function migrateShopCategories(env: Env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS shop_sales_categories (product TEXT PRIMARY KEY, category TEXT NOT NULL)").run();
  const columns = async () => new Set((await env.DB.prepare("PRAGMA table_info(shop_sales_sync)").all<{ name: string }>()).results.map(c => c.name));
  const has = await columns();
  for (const [column, type] of [["categories_at", "INTEGER"], ["categories_error", "TEXT"]]) {
    if (has.has(column)) continue;
    try { await env.DB.prepare(`ALTER TABLE shop_sales_sync ADD COLUMN ${column} ${type}`).run(); }
    catch (error) {
      // Another request may have added it since the first look.
      if (!/duplicate column name/i.test(String(error)) || !(await columns()).has(column)) throw error;
    }
  }
}

/** When today's sales were last read on their own (every 15 minutes between the hourly reads). */
export async function migrateShopToday(env: Env) {
  const has = new Set((await env.DB.prepare("PRAGMA table_info(shop_sales_sync)").all<{ name: string }>()).results.map(c => c.name));
  if (has.has("today_at")) return;
  try { await env.DB.prepare("ALTER TABLE shop_sales_sync ADD COLUMN today_at INTEGER").run(); }
  catch (error) {
    const again = new Set((await env.DB.prepare("PRAGMA table_info(shop_sales_sync)").all<{ name: string }>()).results.map(c => c.name));
    if (!/duplicate column name/i.test(String(error)) || !again.has("today_at")) throw error;
  }
}

/** Discounts (the owner's request, 23 Dec 2026): each row keeps what discounts took off, and every day already read
 *  is read again from the start (`reread_day`, beside the normal reads) so past sales count at what was charged. */
export async function migrateShopDiscounts(env: Env) {
  const cols = async (t: string) => new Set((await env.DB.prepare(`PRAGMA table_info(${t})`).all<{ name: string }>()).results.map(c => c.name));
  for (const [table, column, type] of [["shop_sales_days", "discount", "INTEGER NOT NULL DEFAULT 0"], ["shop_sales_sync", "reread_day", "TEXT"]]) {
    if ((await cols(table)).has(column)) continue;
    try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run(); }
    catch (error) { if (!/duplicate column name/i.test(String(error)) || !(await cols(table)).has(column)) throw error; }
  }
  await env.DB.prepare("UPDATE shop_sales_sync SET reread_day=? WHERE id=1 AND next_day IS NOT NULL").bind(SHOP_SALES_FROM).run();
}

/** Card payments, cash and Zettle's fees per day and shop (the owner's request, 23 Dec 2026: what to expect in the
 *  bank). Needs the key to have READ:FINANCE; every day is read again from the start to fill them in. Not in backups:
 *  read again from Zettle. `fees` is null where Zettle's fees couldn't be read. */
export async function migrateShopFees(env: Env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS shop_sales_payments (day TEXT NOT NULL, site TEXT NOT NULL, card INTEGER NOT NULL, cash INTEGER NOT NULL,
    other INTEGER NOT NULL, card_count INTEGER NOT NULL, fees INTEGER, fee_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, site))`).run();
  const cols = async () => new Set((await env.DB.prepare("PRAGMA table_info(shop_sales_sync)").all<{ name: string }>()).results.map(c => c.name));
  if (!(await cols()).has("fees_error")) {
    try { await env.DB.prepare("ALTER TABLE shop_sales_sync ADD COLUMN fees_error TEXT").run(); }
    catch (error) { if (!/duplicate column name/i.test(String(error)) || !(await cols()).has("fees_error")) throw error; }
  }
  await env.DB.prepare("UPDATE shop_sales_sync SET reread_day=? WHERE id=1 AND next_day IS NOT NULL").bind(SHOP_SALES_FROM).run();
}

export const NO_CATEGORY = "No category";
type LibraryProduct = { name?: unknown; category?: { name?: unknown } | null; variants?: { name?: unknown }[] };

/** Reads every product's category from Zettle and replaces the saved list. A refusal is kept as the reason shown
 *  on the page (most often a key made before categories were wanted) and never stops the sales being read. */
export async function syncCategories(env: Env, token: string, now = Date.now()) {
  let error: string | null = null;
  try {
    const res = await fetch(`${zettleBases(env).products}/organizations/self/products/v2`, { headers: { authorization: "Bearer " + token } });
    if (res.status === 401 || res.status === 403) throw new ApiError(502, "zettle_products_refused", "Zettle's API key can't read products yet. Make a new key with Products (read) as well as Purchases (read), then put it in Cloudflare as ZETTLE_API_KEY.");
    if (!res.ok) throw new ApiError(502, "zettle_refused", `Zettle refused to list products (${res.status}).`);
    const data = await res.json<LibraryProduct[] | { products?: LibraryProduct[] }>();
    const list = Array.isArray(data) ? data : Array.isArray(data.products) ? data.products : [];
    const names = new Map<string, string>();
    for (const p of list) {
      const category = typeof p.category?.name === "string" && p.category.name.trim() ? p.category.name.trim().slice(0, 80) : "";
      if (!category) continue;
      names.set(productName({ name: p.name as string }), category);
      for (const v of Array.isArray(p.variants) ? p.variants : []) names.set(productName({ name: p.name as string, variantName: v?.name as string }), category);
    }
    const stmts = [env.DB.prepare("DELETE FROM shop_sales_categories")];
    for (const [product, category] of names) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO shop_sales_categories (product, category) VALUES (?, ?)").bind(product, category));
    stmts.push(env.DB.prepare("UPDATE shop_sales_sync SET categories_at=?, categories_error=NULL WHERE id=1").bind(now));
    for (let i = 0; i < stmts.length; i += 400) await env.DB.batch(stmts.slice(i, i + 400));
  } catch (e) {
    error = e instanceof ApiError ? e.message : "Couldn't read product categories from Zettle. It will try again.";
    if (!(e instanceof ApiError)) console.warn("Zettle categories", e);
    await env.DB.prepare("UPDATE shop_sales_sync SET categories_error=? WHERE id=1").bind(error).run();
  }
  return error;
}

const firstDay = (env: Env) =>
  env.SLACK_TEST_HOOKS === "1" && env.ZETTLE_SALES_FROM && /^\d{4}-\d{2}-\d{2}$/.test(env.ZETTLE_SALES_FROM) ? env.ZETTLE_SALES_FROM : SHOP_SALES_FROM;
const at = (ms: number) => new Date(ms).toISOString().slice(0, 16);

async function readDay(env: Env, token: string, day: string): Promise<ZettlePurchase[]> {
  const base = `${zettleBases(env).purchases}/purchases/v2?startDate=${encodeURIComponent(at(ukMidnight(day)))}&endDate=${encodeURIComponent(at(ukMidnight(addDays(day, 1))))}&limit=1000`;
  const out: ZettlePurchase[] = [];
  let hash = "";
  for (let page = 0; page < 40; page++) {
    const res = await fetch(base + (hash ? "&lastPurchaseHash=" + encodeURIComponent(hash) : ""), { headers: { authorization: "Bearer " + token } });
    if (!res.ok) throw new ApiError(502, "zettle_refused", `Zettle refused to list sales for ${day} (${res.status}).`);
    const data = await res.json<{ purchases?: ZettlePurchase[]; lastPurchaseHash?: string }>();
    const list = Array.isArray(data.purchases) ? data.purchases : [];
    out.push(...list);
    if (list.length < 1000 || !data.lastPurchaseHash || data.lastPurchaseHash === hash) return out;
    hash = data.lastPurchaseHash;
  }
  throw new ApiError(502, "zettle_too_many", `More sales than expected on ${day}; it wasn't saved.`);
}

const finAt = (ms: number) => new Date(ms).toISOString().slice(0, 19);

/** Zettle's fee records from a day's start to four days after its end (settled fees are recorded later). */
async function readFees(env: Env, token: string, day: string, account: "LIQUID" | "PRELIMINARY"): Promise<FeeTxn[]> {
  const url = `${zettleBases(env).finance}/v2/accounts/${account}/transactions?start=${encodeURIComponent(finAt(ukMidnight(day)))}&end=${encodeURIComponent(finAt(ukMidnight(addDays(day, 5))))}&includeTransactionType=PAYMENT_FEE&limit=10000`;
  const res = await fetch(url, { headers: { authorization: "Bearer " + token } });
  if (res.status === 401 || res.status === 403) throw new ApiError(502, "zettle_finance_refused", "Zettle's API key can't read fees. Make a key with Finance (read) as well, then put it in Cloudflare as ZETTLE_API_KEY.");
  if (!res.ok) throw new ApiError(502, "zettle_refused", `Zettle refused to list fees for ${day} (${res.status}).`);
  const data = await res.json<FeeTxn[] | { data?: FeeTxn[] }>();
  return Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
}

/** Fees for a day's card payments, or null (with the reason saved for the page) when Zettle won't give them. */
async function dayFees(env: Env, token: string, day: string, payments: Map<string, string>) {
  if (!payments.size) return new Map<string, { fees: number; count: number }>();
  try {
    const [liquid, preliminary] = await Promise.all([readFees(env, token, day, "LIQUID"), readFees(env, token, day, "PRELIMINARY")]);
    await env.DB.prepare("UPDATE shop_sales_sync SET fees_error=NULL WHERE id=1 AND fees_error IS NOT NULL").run();
    return feesOfDay(payments, liquid, preliminary);
  } catch (e) {
    const error = e instanceof ApiError ? e.message : "Couldn't read Zettle's fees. It will try again.";
    if (!(e instanceof ApiError)) console.warn("Zettle fees", e);
    await env.DB.prepare("UPDATE shop_sales_sync SET fees_error=? WHERE id=1").bind(error).run();
    return null;
  }
}

async function saveDay(env: Env, token: string, day: string, purchases: ZettlePurchase[], coffees: { id: string; name: string; title: string }[]) {
  const { rows, sites } = aggregateDay(purchases), now = Date.now();
  const paid = paymentsOfDay(purchases), fees = await dayFees(env, token, day, paid.payments);
  const stmts = [env.DB.prepare("DELETE FROM shop_sales_days WHERE day=?").bind(day), env.DB.prepare("DELETE FROM shop_sales_payments WHERE day=?").bind(day)];
  for (const r of paid.rows) {
    const f = fees ? fees.get(r.site) || { fees: 0, count: 0 } : null;
    stmts.push(env.DB.prepare("INSERT INTO shop_sales_payments (day, site, card, cash, other, card_count, fees, fee_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(day, r.site, r.card, r.cash, r.other, r.cardCount, f ? f.fees : null, f ? f.count : 0));
  }
  for (const r of rows) stmts.push(env.DB.prepare("INSERT INTO shop_sales_days (day, site, product, qty, pence, discount) VALUES (?, ?, ?, ?, ?, ?)").bind(day, r.site, r.product, r.qty, r.pence, r.discount));
  for (const s of sites) stmts.push(env.DB.prepare(`INSERT INTO shop_sales_sites (uuid, name, role) VALUES (?, ?, ?)
    ON CONFLICT(uuid) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`).bind(s.uuid, s.name, defaultRole(s.name)));
  for (const product of new Set(rows.map(r => r.product))) {
    const guess = suggestMapping(product, coffees);
    const mapping: Mapping = guess.coffee ? { ...guess, pack: packOf(guess.grams) as Mapping["pack"] } : guess;
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO shop_sales_products (product, data, reviewed, updated_at) VALUES (?, ?, 0, ?)").bind(product, JSON.stringify(mapping), now));
  }
  await env.DB.batch(stmts);
}

/** One step of reading Zettle: older days first (up to `maxDays`), then, once caught up, the last four days again
 *  each hour (late and offline sales, refunds). Claimed first, so two runs never read at once. */
export async function syncShopSales(env: Env, now = Date.now(), { maxDays = 12, force = false } = {}) {
  if (!zettleConfigured(env)) return { configured: false };
  const claim = await env.DB.prepare("UPDATE shop_sales_sync SET lease=? WHERE id=1 AND lease<?").bind(now + LEASE, now).run();
  if (!claim.meta.changes) return { configured: true, busy: true };
  let error: string | null = null, days = 0;
  try {
    const state = await env.DB.prepare("SELECT next_day, refreshed_at, today_at FROM shop_sales_sync WHERE id=1").first<{ next_day: string | null; refreshed_at: number | null; today_at: number | null }>();
    const today = ukDayOf(now), recent = addDays(today, -3);
    let next = state?.next_day && state.next_day > firstDay(env) ? state.next_day : firstDay(env);
    const token = await zettleToken(env), coffees = await catalogue(env, true);
    while (next < recent && days < maxDays) {
      await saveDay(env, token, next, await readDay(env, token, next), coffees);
      next = addDays(next, 1); days++;
      await env.DB.prepare("UPDATE shop_sales_sync SET next_day=? WHERE id=1").bind(next).run();
    }
    if (next >= recent && (force || !state?.refreshed_at || now - state.refreshed_at > HOUR - 5 * 60000)) {
      for (let day = recent; day <= today; day = addDays(day, 1)) { await saveDay(env, token, day, await readDay(env, token, day), coffees); days++; }
      await env.DB.prepare("UPDATE shop_sales_sync SET next_day=?, refreshed_at=?, today_at=? WHERE id=1").bind(recent, now, now).run();
      await syncCategories(env, token, now);
    } else if (next >= recent && state?.refreshed_at && now - Math.max(state.refreshed_at, state.today_at || 0) > TODAY_EVERY - 2 * 60000) {
      // Today's sales every 15 minutes (the owner's request, 23 Dec 2026), between the hourly reads of the last four days.
      await saveDay(env, token, today, await readDay(env, token, today), coffees); days++;
      await env.DB.prepare("UPDATE shop_sales_sync SET today_at=? WHERE id=1").bind(now).run();
    }
    // Reading every earlier day again (after discounts were added), alongside the usual reads.
    const reread = await env.DB.prepare("SELECT reread_day FROM shop_sales_sync WHERE id=1").first<{ reread_day: string | null }>();
    let again = reread?.reread_day && reread.reread_day < firstDay(env) ? firstDay(env) : reread?.reread_day || null;
    for (let n = 0; again && again < recent && n < REREAD_DAYS; n++) {
      await saveDay(env, token, again, await readDay(env, token, again), coffees); days++;
      again = addDays(again, 1);
      await env.DB.prepare("UPDATE shop_sales_sync SET reread_day=? WHERE id=1").bind(again < recent ? again : null).run();
    }
  } catch (e) {
    error = e instanceof ApiError ? e.message : "Couldn't read sales from Zettle. It will try again.";
    if (!(e instanceof ApiError)) console.warn("Zettle shop sales", e);
  } finally {
    await env.DB.prepare("UPDATE shop_sales_sync SET lease=0, last_run=?, last_error=? WHERE id=1").bind(now, error).run();
  }
  return { configured: true, days, error };
}

type ProductRow = { product: string; data: string; reviewed: number };
const coffeeKey = (m: Mapping) => m.coffee || "other:" + m.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** About how much espresso the shops that count as demand use in drinks a week: the last 28 full days, over 4. */
export async function shopEspresso(env: Env, today: string) {
  const rows = await env.DB.prepare(`SELECT s.name, d.product, SUM(d.qty) AS qty FROM shop_sales_days d
    JOIN shop_sales_sites s ON s.uuid=d.site AND s.role='demand' WHERE d.day>=? AND d.day<? GROUP BY s.name, d.product`)
    .bind(addDays(today, -28), today).all<{ name: string; product: string; qty: number }>().catch(() => ({ results: [] as never[] }));
  const shops = new Map<string, number>();
  for (const r of rows.results) { const g = espressoGrams(r.product) * r.qty; if (g) shops.set(r.name, (shops.get(r.name) || 0) + g); }
  const grams = [...shops.values()].reduce((t, g) => t + g, 0);
  return grams > 0 ? { gramsPerWeek: Math.round(grams / 4), shops: [...shops.keys()].map(shopName), gramsPerDrink: 19 } : null;
}

/** Sales lines for Insights from the shops that count as demand: checked coffee products only, valued at wholesale. */
export async function shopLines(env: Env, roles: ShopRole[] = ["demand"]): Promise<SaleLine[]> {
  const rows = await env.DB.prepare(`SELECT d.day, d.site, s.name, d.product, d.qty, d.pence, p.data
    FROM shop_sales_days d JOIN shop_sales_sites s ON s.uuid=d.site AND s.role IN (${roles.map(() => "?").join(",")})
    JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0`)
    .bind(...roles).all<{ day: string; site: string; name: string; product: string; qty: number; pence: number; data: string }>()
    .catch(() => ({ results: [] as never[] })); // before the migration has run
  const lines: SaleLine[] = [];
  if (!rows.results.length) return lines;
  const price = wholesaleBagPrice(await catalogue(env, true) as any);
  for (const r of rows.results) {
    let m: Mapping; try { m = JSON.parse(r.data); } catch { continue; }
    lines.push({ day: r.day, customer: `${shopName(r.name)} shop`, coffee: coffeeKey(m), title: m.title, pack: packOf(m.grams) as SaleLine["pack"],
      bags: r.qty, grams: Math.round(r.qty * m.grams), pence: Math.round(r.qty * price(m.coffee, m.grams)), source: "shop", order: `shop:${r.site}:${r.day}`, identity: `shop:${r.site}` });
  }
  return lines;
}

/** Everything our own shops sold, for Sales reports' "With our shops" (the owner's decision, 25 Dec 2026): the bags in
 *  every shop that isn't left out, plus about how much coffee went into its drinks, a line a shop a day, valued at the
 *  general range's average wholesale price per kg. `replaces` is a trade order or QuickBooks line these take the place
 *  of, so a shop's coffee is never counted both when it was ordered and when it was sold. */
export async function soldLines(env: Env) {
  const [bags, rows, coffees] = await Promise.all([shopLines(env, ["demand", "view"]),
    env.DB.prepare(`SELECT d.day, d.site, s.name, d.product, d.qty FROM shop_sales_days d
      JOIN shop_sales_sites s ON s.uuid=d.site AND s.role<>'off'`).all<{ day: string; site: string; name: string; product: string; qty: number }>().catch(() => ({ results: [] as never[] })),
    catalogue(env, true)]);
  const perKg = wholesaleBagPrice(coffees as any)(null, 1000), drinks = new Map<string, { day: string; site: string; shop: string; grams: number }>(), shops = new Set<string>();
  for (const r of rows.results) {
    const shop = shopName(r.name), grams = drinkGrams(r.product) * r.qty; shops.add(shop);
    if (!grams) continue;
    const key = `${r.site}|${r.day}`, d = drinks.get(key) || { day: r.day, site: r.site, shop, grams: 0 };
    d.grams += grams; drinks.set(key, d);
  }
  const lines = [...bags, ...[...drinks.values()].map((d): SaleLine => ({ day: d.day, customer: `${d.shop} shop`, coffee: `drinks:${d.shop.toLowerCase()}`, title: `${d.shop} drinks (about)`,
    pack: "other", bags: 0, grams: d.grams, pence: Math.round(d.grams * perKg / 1000), source: "shop", order: `shop:${d.site}:${d.day}`, identity: `shop:${d.site}` }))];
  return { lines, shops: [...shops], replaces: (customer: string, own: boolean) => [...shops].some(shop => isShopAccount(customer, shop, own)) };
}
/** Whether a trade customer is one of our shops: "Strangers Cafe", or a Hide prices account with the shop's name in it. */
function isShopAccount(customer: string, shop: string, own: boolean) {
  const key = customerKey(customer), name = customerKey(shop);
  return key === customerKey("Strangers " + shop) || (own && key.split(" ").includes(name));
}

/** What the shops that order through the trade site used (bags sold and drinks, from the till) beside what they
 *  ordered there, for the last six full weeks: a shop using much more than it orders has missed putting orders through. */
async function orderedOrUsed(env: Env, today: string, sites: { uuid: string; name: string; role: ShopRole }[]) {
  const to = mondayOf(today), from = addDays(to, -42), view = sites.filter(s => s.role === "view");
  if (!view.length) return [];
  const [sold, orders] = await env.DB.batch([
    env.DB.prepare(`SELECT d.day, d.site, d.product, d.qty, CASE WHEN p.reviewed=1 THEN json_extract(p.data,'$.grams') ELSE 0 END AS grams
      FROM shop_sales_days d LEFT JOIN shop_sales_products p ON p.product=d.product WHERE d.day>=? AND d.day<?`).bind(from, to),
    env.DB.prepare(`SELECT json_extract(c.data,'$.business') AS business, COALESCE(json_extract(c.data,'$.hidePrices'),0) AS own,
        CASE WHEN json_extract(o.data,'$.previousRunId') IS NOT NULL THEN COALESCE(json_extract(o.data,'$.dispatchDate'),json_extract(o.data,'$.date')) ELSE json_extract(o.data,'$.date') END AS day,
        json_extract(o.data,'$.lines') AS lines
      FROM wholesale_preview o JOIN wholesale_preview c ON c.kind='customer' AND c.id=json_extract(o.data,'$.customerId') AND json_extract(c.data,'$.hidePrices')=1
      WHERE o.kind='order' AND json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL AND json_extract(o.data,'$.status')<>'Cancelled'`),
  ]);
  return view.flatMap(site => {
    const mine = (orders.results as { business: string; own: number; day: string | null; lines: string }[]).filter(o => o.day && isShopAccount(o.business || "", site.name, !!o.own));
    const first = mine.map(o => o.day!).sort()[0];
    if (!first) return [];
    const weeks = [];
    // From its first full week on the trade site: before then there was nothing to order through.
    for (let week = from; week < to; week = addDays(week, 7)) {
      if (week < first) continue;
      const end = addDays(week, 7), within = (day: string) => day >= week && day < end;
      const used = (sold.results as { day: string; site: string; product: string; qty: number; grams: number }[]).reduce((t, r) => r.site === site.uuid && within(r.day) ? t + r.qty * (r.grams || drinkGrams(r.product)) : t, 0);
      const ordered = mine.filter(o => within(o.day!)).reduce((t, o) => t + (JSON.parse(o.lines || "[]") as { quantity: number; grams: number }[]).reduce((a, l) => a + (Number(l.quantity) || 0) * (Number(l.grams) || 0), 0), 0);
      weeks.push({ week, used: Math.round(used), ordered: Math.round(ordered) });
    }
    return weeks.length ? [{ name: site.name, weeks, used: weeks.reduce((t, w) => t + w.used, 0), ordered: weeks.reduce((t, w) => t + w.ordered, 0) }] : [];
  });
}

type Totals = { grams: number; pence: number; bags: number; discount: number };
/** How the takings were paid (all categories) and Zettle's fees; `bank` is card payments less fees, what Zettle pays in. */
type Money = { card: number; cash: number; other: number; cardCount: number; fees: number; feeCount: number; unread: number };
const noMoney = (): Money => ({ card: 0, cash: 0, other: 0, cardCount: 0, fees: 0, feeCount: 0, unread: 0 });
const addMoney = (a: Money, b: Money) => { for (const k of Object.keys(a) as (keyof Money)[]) a[k] += Number(b[k]) || 0; return a; };
const moneyOut = (m: Money) => ({ ...m, bank: m.card - m.fees, feesRead: m.unread === 0 && (m.feeCount > 0 || m.card === 0) });
const zero = (): Totals => ({ grams: 0, pence: 0, bags: 0, discount: 0 });

/** Takings for a period by day, shop and category (every product, drinks and food too), and the checked coffee
 *  products by shop for bags, kg and the coffee tables. `hidden` categories are left out of everything. */
type Hidden = { has(category: string): boolean };
async function period(env: Env, from: string, to: string, hidden: Hidden) {
  const [takings, coffee, drinks, paid] = await env.DB.batch([
    env.DB.prepare(`SELECT d.day, d.site, COALESCE(c.category, '') AS category, SUM(d.pence) AS pence, SUM(d.qty) AS qty, SUM(d.discount) AS discount FROM shop_sales_days d
      LEFT JOIN shop_sales_categories c ON c.product=d.product WHERE d.day>=? AND d.day<=? GROUP BY d.day, d.site, category`).bind(from, to),
    env.DB.prepare(`SELECT d.site, COALESCE(c.category, '') AS category, p.data, SUM(d.qty) AS qty, SUM(d.pence) AS pence FROM shop_sales_days d
      JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0
      LEFT JOIN shop_sales_categories c ON c.product=d.product
      WHERE d.day>=? AND d.day<=? GROUP BY d.site, d.product`).bind(from, to),
    env.DB.prepare("SELECT site, product, SUM(qty) AS qty FROM shop_sales_days WHERE day>=? AND day<=? GROUP BY site, product").bind(from, to),
    env.DB.prepare(`SELECT site, SUM(card) AS card, SUM(cash) AS cash, SUM(other) AS other, SUM(card_count) AS cardCount, SUM(COALESCE(fees,0)) AS fees,
      SUM(fee_count) AS feeCount, SUM(CASE WHEN fees IS NULL AND card<>0 THEN 1 ELSE 0 END) AS unread FROM shop_sales_payments WHERE day>=? AND day<=? GROUP BY site`).bind(from, to),
  ]);
  const name = (c: string) => c || NO_CATEGORY;
  const espresso = new Map<string, number>();
  for (const r of drinks.results as { site: string; product: string; qty: number }[]) {
    const g = drinkGrams(r.product) * r.qty;
    if (g) espresso.set(r.site, (espresso.get(r.site) || 0) + g);
  }
  return {
    espresso, paid: paid.results as (Money & { site: string })[],
    takings: (takings.results as { day: string; site: string; category: string; pence: number; qty: number; discount: number }[]).map(r => ({ ...r, category: name(r.category) })),
    coffee: (coffee.results as { site: string; category: string; data: string; qty: number; pence: number }[]).flatMap(r => {
      if (hidden.has(name(r.category))) return [];
      try { const m: Mapping = JSON.parse(r.data); return [{ ...r, m, grams: Math.round(r.qty * m.grams) }]; } catch { return []; }
    }),
  };
}

// Shops in the order the rest of the site lists them.
const SHOP_ORDER = ["Roastery", "Cafe", "ASG", "Factory"];
const byShop = (a: { name: string; role: ShopRole }, b: { name: string; role: ShopRole }) => {
  const at = (n: string) => { const i = SHOP_ORDER.indexOf(n); return i < 0 ? SHOP_ORDER.length : i; };
  return Number(a.role === "off") - Number(b.role === "off") || at(a.name) - at(b.name) || a.name.localeCompare(b.name);
};

/** The Shop sales page (the owner's requests, 22–23 Dec 2026): takings per shop for any period (`from`–`to`),
 *  optionally beside a comparison period (`cfrom`–`cto`, worked out by the page: previous period or a year before),
 *  by Zettle category with any switched off (`hidden`), each shop's coffees, bags and kg, all shown shops together,
 *  and day-by-day takings for the chart. */
async function overview(env: Env, from: string, to: string, cfrom: string | null, cto: string | null, hidden: Hidden, only: string | null = null) {
  const today = ukDayOf(Date.now()), monthsFrom = addDays(today, -365).slice(0, 7) + "-01";
  const [sync, sites, check, monthly] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM shop_sales_sync WHERE id=1"),
    env.DB.prepare(`SELECT uuid, name, role, (SELECT d.day FROM shop_sales_days d WHERE d.site=uuid AND d.day>=? ORDER BY d.day DESC LIMIT 1) AS lastSale
      FROM shop_sales_sites ORDER BY role='off', name`).bind(addDays(today, -60)),
    env.DB.prepare(`SELECT p.product, p.data, c.category, (SELECT SUM(d.qty) FROM shop_sales_days d WHERE d.product=p.product) AS qty FROM shop_sales_products p
      LEFT JOIN shop_sales_categories c ON c.product=p.product WHERE p.reviewed=0`),
    env.DB.prepare(`SELECT d.site, substr(d.day,1,7) AS month, SUM(d.qty*json_extract(p.data,'$.grams')) AS grams FROM shop_sales_days d
      JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0
      WHERE d.day>=? GROUP BY d.site, month ORDER BY month`).bind(monthsFrom),
  ]);
  const [now, before] = await Promise.all([period(env, from, to, hidden), cfrom && cto ? period(env, cfrom, cto, hidden) : Promise.resolve(null)]);
  const siteRows = (sites.results as { uuid: string; name: string; role: ShopRole; lastSale: string | null }[]).map(s => ({ ...s, name: shopName(s.name), zettleName: s.name })).sort(byShop);
  const unmatched = (check.results as { product: string; data: string; category: string | null; qty: number | null }[]).filter(p => looksLikeCoffee(p.product, p.category, JSON.parse(p.data)));
  const shown = new Set(siteRows.filter(s => s.role !== "off").map(s => s.uuid));
  const ordering = await orderedOrUsed(env, today, siteRows);
  const state = sync.results[0] as { reread_day: string | null; next_day: string | null; refreshed_at: number | null; today_at: number | null; last_run: number | null; last_error: string | null; categories_at: number | null; categories_error: string | null; fees_error?: string | null } | undefined;
  type Coffee = { key: string; title: string; grams: number; pence: number; bags: Record<string, number> };
  type Cat = { name: string; pence: number; qty: number };
  const bySite = new Map<string, Map<string, Coffee>>(), siteTotal = new Map<string, Totals>(), siteCompare = new Map<string, Totals>(), siteCats = new Map<string, Map<string, Cat>>();
  const total = zero(), compareTotal = zero(), days = new Map<string, number>(), compareDays = new Map<string, number>(), categories = new Map<string, Cat>();
  const get = <K, V>(m: Map<K, V>, k: K, make: () => V) => { let v = m.get(k); if (!v) m.set(k, v = make()); return v; };
  for (const r of now.takings) {
    if (shown.has(r.site)) { const c = get(categories, r.category, () => ({ name: r.category, pence: 0, qty: 0 })); c.pence += r.pence; c.qty += r.qty; }
    if (hidden.has(r.category)) continue;
    const sc = get(get(siteCats, r.site, () => new Map<string, Cat>()), r.category, () => ({ name: r.category, pence: 0, qty: 0 })); sc.pence += r.pence; sc.qty += r.qty;
    const st = get(siteTotal, r.site, zero); st.pence += r.pence; st.discount += r.discount || 0;
    if (shown.has(r.site)) { total.pence += r.pence; total.discount += r.discount || 0; days.set(r.day, (days.get(r.day) || 0) + r.pence); }
  }
  for (const r of now.coffee) {
    const coffees = get(bySite, r.site, () => new Map<string, Coffee>()), key = coffeeKey(r.m);
    const c = get(coffees, key, () => ({ key, title: r.m.title, grams: 0, pence: 0, bags: {} as Record<string, number> }));
    c.grams += r.grams; c.pence += r.pence; c.bags[String(r.m.grams)] = (c.bags[String(r.m.grams)] || 0) + r.qty;
    const t = get(siteTotal, r.site, zero); t.grams += r.grams; t.bags += r.qty;
    if (shown.has(r.site)) { total.grams += r.grams; total.bags += r.qty; }
  }
  for (const r of before?.takings || []) {
    if (hidden.has(r.category)) continue;
    const sc = get(siteCompare, r.site, zero); sc.pence += r.pence; sc.discount += r.discount || 0;
    if (shown.has(r.site)) { compareTotal.pence += r.pence; compareTotal.discount += r.discount || 0; compareDays.set(r.day, (compareDays.get(r.day) || 0) + r.pence); }
  }
  for (const r of before?.coffee || []) {
    const t = get(siteCompare, r.site, zero); t.grams += r.grams; t.bags += r.qty;
    if (shown.has(r.site)) { compareTotal.grams += r.grams; compareTotal.bags += r.qty; }
  }
  const siteMoney = new Map<string, Money>(), moneyTotal = noMoney();
  for (const r of now.paid) { addMoney(get(siteMoney, r.site, noMoney), r); if (shown.has(r.site)) addMoney(moneyTotal, r); }
  const espressoTotal = (m: Map<string, number> | undefined) => Math.round([...(m || new Map()).entries()].filter(([site]) => shown.has(site)).reduce((t, [, g]) => t + g, 0));
  const series = (a: string, b: string, m: Map<string, number>) => { const out = []; for (let d = a; d <= b; d = addDays(d, 1)) out.push({ day: d, pence: m.get(d) || 0 }); return out; };
  const months = new Map<string, { month: string; grams: number }[]>();
  for (const r of monthly.results as { site: string; month: string; grams: number }[])
    months.set(r.site, [...(months.get(r.site) || []), { month: r.month, grams: Math.round(r.grams) }]);
  const recent = addDays(today, -3), first = firstDay(env);
  const byPence = (a: Cat, b: Cat) => (a.name === NO_CATEGORY ? 1 : 0) - (b.name === NO_CATEGORY ? 1 : 0) || b.pence - a.pence || a.name.localeCompare(b.name);
  return {
    configured: zettleConfigured(env), from: first, periodFrom: from, periodTo: to, today,
    compare: before ? { from: cfrom, to: cto } : null,
    sync: { through: state?.next_day && state.next_day > first ? addDays(state.next_day, -1) : null, caughtUp: !!state?.next_day && state.next_day >= recent && !!state.refreshed_at,
      rereadingFrom: state?.reread_day || null,
      refreshedAt: Math.max(state?.refreshed_at || 0, state?.today_at || 0) || null, lastRun: state?.last_run || null, error: state?.last_error || null },
    categoryStatus: { readAt: state?.categories_at || null, error: state?.categories_error || null },
    feeStatus: { error: state?.fees_error || null },
    categories: [...categories.values()].sort(byPence).map(c => ({ ...c, hidden: hidden.has(c.name) })),
    hidden: [...categories.keys()].filter(c => hidden.has(c)), only,
    toCheck: unmatched.length, toCheckBags: Math.round(unmatched.reduce((t, p) => t + (p.qty || 0), 0)),
    sites: siteRows.map(s => ({
      ...s, total: siteTotal.get(s.uuid) || zero(), compare: before ? siteCompare.get(s.uuid) || zero() : null,
      espressoGrams: Math.round(now.espresso.get(s.uuid) || 0), money: moneyOut(siteMoney.get(s.uuid) || noMoney()),
      categories: [...(siteCats.get(s.uuid)?.values() || [])].sort(byPence),
      coffees: [...(bySite.get(s.uuid)?.values() || [])].sort((a, b) => b.grams - a.grams), months: months.get(s.uuid) || [] })),
    total, compareTotal: before ? compareTotal : null, money: moneyOut(moneyTotal),
    espresso: { grams: espressoTotal(now.espresso), compare: before ? espressoTotal(before.espresso) : null, gramsPerDrink: 19 },
    ordering, days: series(from, to, days), compareDays: before ? series(cfrom!, cto!, compareDays) : null,
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const spanDays = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000) + 1;

/** Retail figures for a period (the owner's request, 22 Dec 2026): bagged coffee sold over the till in every shop
 *  that isn't left out, at till prices, by shop and coffee. Kept apart from the wholesale figures, never added in. */
async function retail(env: Env, from: string, to: string) {
  const [sites, sold] = await env.DB.batch([
    env.DB.prepare("SELECT uuid, name, role FROM shop_sales_sites WHERE role<>'off' ORDER BY name"),
    env.DB.prepare(`SELECT d.site, p.data, SUM(d.qty) AS qty, SUM(d.pence) AS pence FROM shop_sales_days d
      JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0
      WHERE d.day>=? AND d.day<=? GROUP BY d.site, d.product`).bind(from, to),
  ]);
  type Coffee = { key: string; title: string; grams: number; pence: number; bags: number };
  const shops = (sites.results as { uuid: string; name: string; role: ShopRole }[]).map(s => ({ ...s, name: shopName(s.name) })).sort(byShop).map(s => ({ ...s, grams: 0, pence: 0, bags: 0, coffees: new Map<string, Coffee>() }));
  const byUuid = new Map(shops.map(s => [s.uuid, s]));
  for (const r of sold.results as { site: string; data: string; qty: number; pence: number }[]) {
    const shop = byUuid.get(r.site); if (!shop) continue;
    let m: Mapping; try { m = JSON.parse(r.data); } catch { continue; }
    const key = coffeeKey(m), grams = Math.round(r.qty * m.grams), c = shop.coffees.get(key) || { key, title: m.title, grams: 0, pence: 0, bags: 0 };
    c.grams += grams; c.pence += r.pence; c.bags += r.qty; shop.coffees.set(key, c);
    shop.grams += grams; shop.pence += r.pence; shop.bags += r.qty;
  }
  const out = shops.map(s => ({ uuid: s.uuid, name: s.name, role: s.role, grams: s.grams, pence: s.pence, bags: s.bags, coffees: [...s.coffees.values()].sort((a, b) => b.pence - a.pence) }));
  return { from, to, shops: out, total: { grams: out.reduce((t, s) => t + s.grams, 0), pence: out.reduce((t, s) => t + s.pence, 0), bags: out.reduce((t, s) => t + s.bags, 0) } };
}

export async function handleShopSales(req: Request, env: Env, route: string, actor: string): Promise<Response | null> {
  if (route === "insights/shops" && req.method === "GET") {
    const q = new URL(req.url).searchParams, today = ukDayOf(Date.now());
    const weeks = Number(q.get("weeks")) || 13;
    if (!q.get("from") && ![4, 13, 52].includes(weeks)) throw invalid("Choose 4, 13 or 52 weeks.");
    const from = q.get("from") || addDays(today, -7 * weeks + 1), to = q.get("to") || today;
    const cfrom = q.get("cfrom"), cto = q.get("cto");
    if (!DAY.test(from) || !DAY.test(to) || from > to || spanDays(from, to) > 800) throw invalid("Choose a period of up to two years, with the start before the end.");
    if ((cfrom || cto) && (!DAY.test(cfrom || "") || !DAY.test(cto || "") || cfrom! > cto! || spanDays(cfrom!, cto!) > 800)) throw invalid("Choose a comparison period of up to two years.");
    let hidden: string[] = [];
    try { const h = JSON.parse(q.get("hide") || "[]"); hidden = Array.isArray(h) ? h.filter((x): x is string => typeof x === "string").slice(0, 100) : []; } catch { throw invalid("Choose which categories to show."); }
    // `only`: one category on its own (the owner's choice, 23 Dec 2026: tap a category to see just it).
    const only = (q.get("only") || "").slice(0, 80) || null;
    return json(await overview(env, from, to, cfrom, cto, only ? { has: c => c !== only } : new Set(hidden), only));
  }
  if (route === "insights/shops/retail" && req.method === "GET") {
    const q = new URL(req.url).searchParams, from = q.get("from") || "", to = q.get("to") || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw invalid("Give the period as from and to dates.");
    return json(await retail(env, from, to));
  }
  if (route === "insights/shops/sync" && req.method === "POST") {
    if (!zettleConfigured(env)) throw new ApiError(409, "zettle_not_configured", "Add the ZETTLE_CLIENT_ID and ZETTLE_API_KEY secrets in Cloudflare first.");
    const result = await syncShopSales(env, Date.now(), { maxDays: 12, force: true });
    if ("busy" in result && result.busy) throw new ApiError(409, "busy", "Sales are being read from Zettle right now. Try again in a few minutes.");
    return json(result);
  }
  const site = route.match(/^insights\/shops\/sites\/([\w-]{1,64})$/);
  if (site && req.method === "PUT") {
    const body = await readJson<{ role?: unknown }>(req, 1000);
    if (!SHOP_ROLES.includes(body.role as ShopRole)) throw invalid("Choose how this shop counts.");
    const r = await env.DB.prepare("UPDATE shop_sales_sites SET role=?, updated_at=?, updated_by=? WHERE uuid=?").bind(body.role, Date.now(), actor, site[1]).run();
    if (!r.meta.changes) throw new ApiError(404, "not_found", "That shop isn't in the Zettle sales yet.");
    return json({ saved: true });
  }
  if (route === "insights/shops/products" && req.method === "GET") {
    const [products, coffees] = await Promise.all([
      env.DB.prepare(`SELECT p.product, p.data, p.reviewed, c.category, COALESCE(SUM(d.qty),0) AS qty, MIN(d.day) AS first, MAX(d.day) AS last
        FROM shop_sales_products p LEFT JOIN shop_sales_days d ON d.product=p.product LEFT JOIN shop_sales_categories c ON c.product=p.product GROUP BY p.product ORDER BY p.product`)
        .all<ProductRow & { category: string | null; qty: number; first: string | null; last: string | null }>(),
      catalogue(env, true),
    ]);
    return json({
      coffees: coffees.map((c: any) => ({ id: c.id, title: c.title })),
      products: products.results.map(p => { const mapping: Mapping = JSON.parse(p.data);
        return { product: p.product, category: p.category, qty: p.qty, first: p.first, last: p.last, reviewed: !!p.reviewed, toMatch: !p.reviewed && looksLikeCoffee(p.product, p.category, mapping), mapping }; }),
    });
  }
  if (route === "insights/shops/products" && req.method === "PUT") {
    const body = await readJson<Record<string, any>>(req, 500_000);
    if (!Array.isArray(body.mappings) || body.mappings.length > 2000) throw invalid("Send the product mappings as a list.");
    const ids = new Map((await catalogue(env, true)).map((c: any) => [c.id, c.title as string])), stmts = [];
    for (const m of body.mappings) {
      if (!m || typeof m.product !== "string" || !m.product || m.product.length > 200) throw invalid("Each mapping needs its product.");
      const pack = m.pack;
      if (!["quarter", "kilo", "half", "other", "ignore"].includes(pack)) throw invalid("Choose a bag size, or Not coffee.");
      const coffee = pack === "ignore" ? null : typeof m.coffee === "string" && ids.has(m.coffee) ? m.coffee : null;
      const title = pack === "ignore" ? m.product : coffee ? ids.get(coffee)! : String(m.title || "").trim().slice(0, 120);
      const grams = pack === "ignore" ? 0 : pack === "other" ? Number(m.grams) : { quarter: 250, kilo: 1000, half: 500 }[pack as "quarter"];
      if (pack !== "ignore" && (!Number.isSafeInteger(grams) || grams <= 0 || grams > 100000)) throw invalid(`Give the weight in grams for ${m.product}.`);
      if (pack !== "ignore" && !title) throw invalid(`Name the coffee for ${m.product}.`);
      stmts.push(env.DB.prepare("UPDATE shop_sales_products SET data=?, reviewed=1, updated_at=? WHERE product=?")
        .bind(JSON.stringify({ coffee, title, pack: pack === "ignore" ? "ignore" : packOf(grams), grams }), Date.now(), m.product));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ saved: stmts.length });
  }
  return null;
}
