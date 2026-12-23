// Shop sales from Zettle (the owner's request, 22 Dec 2026; sums in the import-free src/shopSalesMath.ts).
// The Worker reads Zettle receipts with the host's read-only key (ZETTLE_CLIENT_ID / ZETTLE_API_KEY, READ:PURCHASE)
// from 1 January 2025, a day at a time, and keeps one total per day, shop and product name. Each day is replaced
// whole when it's read again, so nothing is counted twice. Admins choose how each shop counts (demand: in Insights'
// sales, forecast and roast plan, like a customer; view only; or left out) and which products are which coffee and
// bag weight. Only checked coffee products count. Nothing is sent to Zettle or QuickBooks.
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { catalogue } from "./wholesaleCatalogue";
import { suggestMapping, type Mapping, type SaleLine } from "./insightsMath";
import { zettleBases, zettleConfigured, zettleToken } from "./zettle";
import {
  SHOP_ROLES, SHOP_SALES_FROM, addDays, wholesaleBagPrice, aggregateDay, defaultRole, packOf, ukDayOf, ukMidnight,
  type ShopRole, type ZettlePurchase,
} from "./shopSalesMath";

const HOUR = 3600000, LEASE = 4 * 60000;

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

async function saveDay(env: Env, day: string, purchases: ZettlePurchase[], coffees: { id: string; name: string; title: string }[]) {
  const { rows, sites } = aggregateDay(purchases), now = Date.now();
  const stmts = [env.DB.prepare("DELETE FROM shop_sales_days WHERE day=?").bind(day)];
  for (const r of rows) stmts.push(env.DB.prepare("INSERT INTO shop_sales_days (day, site, product, qty, pence) VALUES (?, ?, ?, ?, ?)").bind(day, r.site, r.product, r.qty, r.pence));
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
    const state = await env.DB.prepare("SELECT next_day, refreshed_at FROM shop_sales_sync WHERE id=1").first<{ next_day: string | null; refreshed_at: number | null }>();
    const today = ukDayOf(now), recent = addDays(today, -3);
    let next = state?.next_day && state.next_day > firstDay(env) ? state.next_day : firstDay(env);
    const token = await zettleToken(env), coffees = await catalogue(env, true);
    while (next < recent && days < maxDays) {
      await saveDay(env, next, await readDay(env, token, next), coffees);
      next = addDays(next, 1); days++;
      await env.DB.prepare("UPDATE shop_sales_sync SET next_day=? WHERE id=1").bind(next).run();
    }
    if (next >= recent && (force || !state?.refreshed_at || now - state.refreshed_at > HOUR - 5 * 60000)) {
      for (let day = recent; day <= today; day = addDays(day, 1)) { await saveDay(env, day, await readDay(env, token, day), coffees); days++; }
      await env.DB.prepare("UPDATE shop_sales_sync SET next_day=?, refreshed_at=? WHERE id=1").bind(recent, now).run();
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

/** Sales lines for Insights from the shops that count as demand: checked coffee products only, valued at wholesale. */
export async function shopLines(env: Env): Promise<SaleLine[]> {
  const rows = await env.DB.prepare(`SELECT d.day, d.site, s.name, d.product, d.qty, d.pence, p.data
    FROM shop_sales_days d JOIN shop_sales_sites s ON s.uuid=d.site AND s.role='demand'
    JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0`)
    .all<{ day: string; site: string; name: string; product: string; qty: number; pence: number; data: string }>()
    .catch(() => ({ results: [] as never[] })); // before the migration has run
  const lines: SaleLine[] = [];
  if (!rows.results.length) return lines;
  const price = wholesaleBagPrice(await catalogue(env, true) as any);
  for (const r of rows.results) {
    let m: Mapping; try { m = JSON.parse(r.data); } catch { continue; }
    lines.push({ day: r.day, customer: `${r.name} shop`, coffee: coffeeKey(m), title: m.title, pack: packOf(m.grams) as SaleLine["pack"],
      bags: r.qty, grams: Math.round(r.qty * m.grams), pence: Math.round(r.qty * price(m.coffee, m.grams)), source: "shop", order: `shop:${r.site}:${r.day}`, identity: `shop:${r.site}` });
  }
  return lines;
}

type Totals = { grams: number; pence: number; bags: number };
/** Bagged coffee per shop and per day for a period (`retail` rows by shop and coffee). */
async function period(env: Env, from: string, to: string) {
  const rows = await env.DB.prepare(`SELECT d.day, d.site, p.data, SUM(d.qty) AS qty, SUM(d.pence) AS pence FROM shop_sales_days d
      JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0
      WHERE d.day>=? AND d.day<=? GROUP BY d.day, d.site, d.product`).bind(from, to).all<{ day: string; site: string; data: string; qty: number; pence: number }>();
  return rows.results.flatMap(r => { try { const m: Mapping = JSON.parse(r.data); return [{ ...r, m, grams: Math.round(r.qty * m.grams) }]; } catch { return []; } });
}
const zero = (): Totals => ({ grams: 0, pence: 0, bags: 0 });
const add = (t: Totals, r: { grams: number; pence: number; qty: number }) => { t.grams += r.grams; t.pence += r.pence; t.bags += r.qty; };

/** The Shop sales page (the owner's requests, 22–23 Dec 2026): bagged coffee per shop for any period (`from`–`to`),
 *  optionally beside a comparison period (`cfrom`–`cto`, worked out by the page: previous period or a year before),
 *  each shop's coffees and totals, all shown shops together, and day-by-day totals for the chart. */
async function overview(env: Env, from: string, to: string, cfrom: string | null, cto: string | null) {
  const today = ukDayOf(Date.now()), monthsFrom = addDays(today, -365).slice(0, 7) + "-01";
  const [sync, sites, check, monthly] = await env.DB.batch([
    env.DB.prepare("SELECT next_day, refreshed_at, last_run, last_error FROM shop_sales_sync WHERE id=1"),
    env.DB.prepare("SELECT uuid, name, role FROM shop_sales_sites ORDER BY role='off', name"),
    env.DB.prepare("SELECT COUNT(*) AS n FROM shop_sales_products WHERE reviewed=0 AND json_extract(data,'$.coffee') IS NOT NULL"),
    env.DB.prepare(`SELECT d.site, substr(d.day,1,7) AS month, SUM(d.qty*json_extract(p.data,'$.grams')) AS grams FROM shop_sales_days d
      JOIN shop_sales_products p ON p.product=d.product AND p.reviewed=1 AND json_extract(p.data,'$.grams')>0
      WHERE d.day>=? GROUP BY d.site, month ORDER BY month`).bind(monthsFrom),
  ]);
  const [now, before] = await Promise.all([period(env, from, to), cfrom && cto ? period(env, cfrom, cto) : Promise.resolve(null)]);
  const siteRows = sites.results as { uuid: string; name: string; role: ShopRole }[];
  const shown = new Set(siteRows.filter(s => s.role !== "off").map(s => s.uuid));
  const state = sync.results[0] as { next_day: string | null; refreshed_at: number | null; last_run: number | null; last_error: string | null } | undefined;
  type Coffee = { key: string; title: string; grams: number; pence: number; bags: Record<string, number> };
  const bySite = new Map<string, Map<string, Coffee>>(), siteTotal = new Map<string, Totals>(), siteCompare = new Map<string, Totals>();
  const total = zero(), compareTotal = zero(), days = new Map<string, Totals>(), compareDays = new Map<string, Totals>();
  for (const r of now) {
    const coffees = bySite.get(r.site) || new Map<string, Coffee>(), key = coffeeKey(r.m);
    const c = coffees.get(key) || { key, title: r.m.title, grams: 0, pence: 0, bags: {} };
    c.grams += r.grams; c.pence += r.pence; c.bags[String(r.m.grams)] = (c.bags[String(r.m.grams)] || 0) + r.qty;
    coffees.set(key, c); bySite.set(r.site, coffees);
    const t = siteTotal.get(r.site) || zero(); add(t, r); siteTotal.set(r.site, t);
    if (shown.has(r.site)) { add(total, r); const d = days.get(r.day) || zero(); add(d, r); days.set(r.day, d); }
  }
  for (const r of before || []) {
    const t = siteCompare.get(r.site) || zero(); add(t, r); siteCompare.set(r.site, t);
    if (shown.has(r.site)) { add(compareTotal, r); const d = compareDays.get(r.day) || zero(); add(d, r); compareDays.set(r.day, d); }
  }
  const series = (a: string, b: string, m: Map<string, Totals>) => { const out = []; for (let d = a; d <= b; d = addDays(d, 1)) out.push({ day: d, ...(m.get(d) || zero()) }); return out; };
  const months = new Map<string, { month: string; grams: number }[]>();
  for (const r of monthly.results as { site: string; month: string; grams: number }[])
    months.set(r.site, [...(months.get(r.site) || []), { month: r.month, grams: Math.round(r.grams) }]);
  const recent = addDays(today, -3), first = firstDay(env);
  return {
    configured: zettleConfigured(env), from: first, periodFrom: from, periodTo: to, today,
    compare: before ? { from: cfrom, to: cto } : null,
    sync: { through: state?.next_day && state.next_day > first ? addDays(state.next_day, -1) : null, caughtUp: !!state?.next_day && state.next_day >= recent && !!state.refreshed_at,
      refreshedAt: state?.refreshed_at || null, lastRun: state?.last_run || null, error: state?.last_error || null },
    toCheck: (check.results[0] as { n: number } | undefined)?.n || 0,
    sites: siteRows.map(s => ({
      ...s, total: siteTotal.get(s.uuid) || zero(), compare: before ? siteCompare.get(s.uuid) || zero() : null,
      coffees: [...(bySite.get(s.uuid)?.values() || [])].sort((a, b) => b.grams - a.grams), months: months.get(s.uuid) || [] })),
    total, compareTotal: before ? compareTotal : null,
    days: series(from, to, days), compareDays: before ? series(cfrom!, cto!, compareDays) : null,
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
  const shops = (sites.results as { uuid: string; name: string; role: ShopRole }[]).map(s => ({ ...s, grams: 0, pence: 0, bags: 0, coffees: new Map<string, Coffee>() }));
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
    return json(await overview(env, from, to, cfrom, cto));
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
      env.DB.prepare(`SELECT p.product, p.data, p.reviewed, COALESCE(SUM(d.qty),0) AS qty, MIN(d.day) AS first, MAX(d.day) AS last
        FROM shop_sales_products p LEFT JOIN shop_sales_days d ON d.product=p.product GROUP BY p.product ORDER BY p.product`)
        .all<ProductRow & { qty: number; first: string | null; last: string | null }>(),
      catalogue(env, true),
    ]);
    return json({
      coffees: coffees.map((c: any) => ({ id: c.id, title: c.title })),
      products: products.results.map(p => ({ product: p.product, qty: p.qty, first: p.first, last: p.last, reviewed: !!p.reviewed, mapping: JSON.parse(p.data) })),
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
