// Admin → Wholesale → Insights: sales, volumes, customers, a forecast and next week's roast plan, from the site's own
// customer orders plus sales history imported from a QuickBooks report (migration 21). Admin only. The sums are in
// src/insightsMath.ts; the report file is read in the browser (public/admin/wholesale-insights-import.js) and arrives
// here as plain rows, so nothing from the file is ever run or stored as HTML.
import { audit } from "./audit";
import { ApiError, type Env, invalid, json, readJson } from "./http";
import { forecastReview, insightStock, recordForecast, saveForecastObservation, saveInsightStock } from "./insightsPlanningStore";
import { tradeInsights } from "./insightsTrade";
import { dispatchEvidence, type DispatchOrder, type OrderCoffee } from "./insightsOperations";
import { catalogue } from "./wholesaleCatalogue";
import { reportSnapshot } from "./reporting";
import { isDay } from "./rota/util";
import { DAILY_MONTHS, addDays, addMonths, buildCustomerSummaries, buildInsights, customerKey, type InsightSettings, type Mapping, type OpenLine, type Pack, type SaleLine, suggestMapping, ukDay } from "./insightsMath";

const DEFAULTS: InsightSettings = { batchKg: 10, yieldKg: 8, historyUntil: null };
const MAX_ROWS = 500;
const HISTORY_KINDS = new Map<string, "purchase" | "adjustment">([
  ["invoice", "purchase"], ["sales receipt", "purchase"],
  ["credit note", "adjustment"], ["credit memo", "adjustment"],
  ["refund receipt", "adjustment"], ["refund", "adjustment"],
]);

export async function migrateInsights(env: Env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sales_history (id TEXT PRIMARY KEY, import_id TEXT NOT NULL, date TEXT NOT NULL, customer TEXT NOT NULL, product TEXT NOT NULL, qty REAL NOT NULL, pence INTEGER NOT NULL, doc TEXT NOT NULL, kind TEXT NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS sales_history_import ON sales_history (import_id)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS sales_history_product ON sales_history (product)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sales_history_imports (id TEXT PRIMARY KEY, file_name TEXT NOT NULL, imported_at INTEGER NOT NULL, imported_by TEXT NOT NULL, rows INTEGER NOT NULL DEFAULT 0, first_date TEXT, last_date TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sales_history_products (product TEXT PRIMARY KEY, data TEXT NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS insights_settings (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
  ]);
}

async function settings(env: Env) {
  const row = await env.DB.prepare("SELECT data, version FROM insights_settings WHERE id = 1").first<{ data: string; version: number }>();
  let saved: Partial<InsightSettings> = {};
  try { saved = row ? JSON.parse(row.data) : {}; } catch {}
  return { ...DEFAULTS, ...saved, version: row?.version || 0 };
}

interface StoredOrder {
  business?: string; customerSnapshot?: { id?: string; name?: string }; customerId?: string; reference?: string;
  status: string; date?: string; dispatchDate?: string; dispatchedAt?: number; previousRunId?: string;
  createdAt: number; packedLines?: number[]; locationId?: string; locationSnapshot?: { name?: string };
  standing?: { seriesId: string }; standingIssue?: object; skipped?: object;
  lines: { productId: string; title: string; pack: Pack; quantity: number; grams: number; price: number }[];
}
export async function siteOrders(env: Env, today: string, mode: "report" | "facts" = "report") {
  // Keep contacts, addresses, free-form notes and tracking history inside D1.
  // These are the only order fields needed by the analytics and roast planners.
  const sales = mode === "report";
  const rows = await env.DB.prepare(`SELECT o.id,json_object(
      'business',json_extract(o.data,'$.business'),'reference',json_extract(o.data,'$.reference'),
      'customerId',json_extract(o.data,'$.customerId'),
      'customerSnapshot',json_object('id',json_extract(o.data,'$.customerSnapshot.id'),'name',json_extract(o.data,'$.customerSnapshot.name')),
      'status',json_extract(o.data,'$.status'),'date',json_extract(o.data,'$.date'),
      'dispatchDate',json_extract(o.data,'$.dispatchDate'),'dispatchedAt',json_extract(o.data,'$.dispatchedAt'),
      'previousRunId',json_extract(o.data,'$.previousRunId'),'createdAt',json_extract(o.data,'$.createdAt'),
      'packedLines',json_extract(o.data,'$.packedLines'),'locationId',json_extract(o.data,'$.locationId'),
      'locationSnapshot',json_object('name',json_extract(o.data,'$.locationSnapshot.name')),
      'standing',json_extract(o.data,'$.standing'),'standingIssue',json_extract(o.data,'$.standingIssue'),
      'skipped',json_extract(o.data,'$.skipped'),'lines',json_extract(o.data,'$.lines')
    ) AS data${sales ? ",json_extract(c.data,'$.business') AS accountName" : ""} FROM wholesale_preview o
    ${sales ? "LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=COALESCE(json_extract(o.data,'$.customerId'),json_extract(o.data,'$.customerSnapshot.id'))" : ""}
    WHERE o.kind='order' AND json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL`)
    .all<{ id: string; data: string; accountName: string | null }>();
  const lines: SaleLine[] = [], open: OpenLine[] = [], facts: DispatchOrder[] = [];
  let first: string | null = null, count = 0;
  for (const row of rows.results) {
    let o: StoredOrder; try { o = JSON.parse(row.data); } catch { continue; }
    const placed = o.date || ukDay(o.createdAt), day = (o.previousRunId && o.dispatchDate) || placed;
    const customer = o.business || o.customerSnapshot?.name || "Unknown";
    const account = o.customerId || o.customerSnapshot?.id || null;
    const futureRun = !!o.previousRunId && day > today;
    const packed = new Set(o.packedLines || []);
    const coffeeLines = (o.lines || []).map((line, index): OrderCoffee => {
      const bags = Number(line.quantity) || 0, grams = (Number(line.grams) || 0) * bags;
      return { coffee: line.productId, title: line.title, pack: ["quarter", "kilo", "half"].includes(line.pack) ? line.pack : "other",
        bags, grams, pence: (Number(line.price) || 0) * bags, packed: o.status === "Ready" || packed.has(index) };
    });
    facts.push({ id: row.id, reference: o.reference || row.id, placed, promised: o.dispatchDate || null,
      dispatched: o.status === "Dispatched" && o.dispatchedAt ? ukDay(o.dispatchedAt) : null, status: o.status,
      account, business: customer, location: o.locationId || "primary", locationName: o.locationSnapshot?.name || "Main location",
      standing: !!o.standing, standingIssue: !!o.standingIssue, skipped: !!o.skipped, lines: coffeeLines });
    if (o.status === "Cancelled") continue;
    count++;
    if (!futureRun && (!first || day < first)) first = day;
    if (!sales) continue;
    const identity = account ? "account:" + account : "site-order:" + row.id;
    for (const { coffee, title, pack, bags, grams, pence, packed } of coffeeLines) {
      if (!futureRun) lines.push({ day, customer: row.accountName || customer, coffee, title, pack, bags, grams, pence, source: "site", order: row.id, identity });
      if (!packed && (o.status === "New" || o.status === "Preparing")) open.push({ coffee, title, grams, bags, customer, identity, ...(o.dispatchDate ? { dispatchDate: o.dispatchDate } : {}) });
    }
  }
  return { lines, open, facts, first, count };
}

const coffeeKey = (m: Mapping) => m.coffee || "other:" + m.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
type ProductRow = { product: string; data: string; reviewed: number };
type HistoryRow = { date: string; customer: string; product: string; doc: string; kind: string; qty: number; pence: number };
const products = (env: Env) => env.DB.prepare("SELECT product, data, reviewed FROM sales_history_products");
const decodeProducts = (rows: ProductRow[]) => new Map(rows.map(r =>
  [r.product, { ...(JSON.parse(r.data) as Mapping), reviewed: !!r.reviewed }]));
async function mappings(env: Env) {
  return decodeProducts((await products(env).all<ProductRow>()).results);
}

async function historyLines(env: Env, until: string | null) {
  // Capture the mappings, order lines and coverage counts together.
  // A simultaneous import must not mix a new mapping with an old set of sales.
  const [saved, rows, coverage] = await env.DB.batch([
    products(env),
    env.DB.prepare(`SELECT date, customer, product, doc, kind, SUM(qty) AS qty, SUM(pence) AS pence
      FROM sales_history${until ? " WHERE date < ?" : ""} GROUP BY date, customer, product, doc, kind`)
      .bind(...(until ? [until] : [])),
    env.DB.prepare("SELECT COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last FROM sales_history"),
  ]);
  const map = decodeProducts(saved.results as ProductRow[]);
  const span = coverage?.results[0] as { n: number; first: string | null; last: string | null } | undefined;
  const unreviewed = (saved.results as ProductRow[]).filter(row => row.reviewed === 0).length;
  const lines: SaleLine[] = [];
  for (const r of rows.results as HistoryRow[]) {
    const m = map.get(r.product);
    if (!m || m.pack === "ignore" || !(m.grams > 0)) continue;
    lines.push({
      day: r.date, customer: r.customer, coffee: coffeeKey(m), title: m.title, pack: m.pack, bags: r.qty,
      grams: Math.round(r.qty * m.grams), pence: r.pence, source: "history", order: `qb:${r.kind}:${r.doc || r.date + r.customer}`,
      adjustment: HISTORY_KINDS.get(r.kind.toLowerCase()) === "adjustment",
    });
  }
  return { lines, span, unreviewed };
}

/** Our own shops that moved to the trade site when it opened: they were never invoiced, so their coffee isn't in the
 *  figures before then and a comparison reaching back further makes growth look bigger than it was. A business that
 *  first ordered more than a week after the site opened isn't one of them. */
function ownShopsFrom(own: Awaited<ReturnType<typeof ownShops>>, lines: SaleLine[], siteFirst: string | null) {
  if (!siteFirst) return null;
  const first = new Map<string, { name: string; day: string }>();
  for (const l of lines) {
    const known = own.ids.has(l.identity || "") || own.names.has(customerKey(l.customer));
    if (!known || l.source === "shop") continue;
    const key = customerKey(l.customer), was = first.get(key);
    if (!was || l.day < was.day) first.set(key, { name: l.customer, day: l.day });
  }
  const opened = [...first.values()].filter(x => x.day >= siteFirst && x.day <= addDays(siteFirst, 7));
  return opened.length ? { names: opened.map(x => x.name).sort(), from: opened.map(x => x.day).sort().at(-1)! } : null;
}

/** Our own shops (the businesses with Hide prices ticked: they order through the trade site but are never billed),
 *  by account id and by name, so QuickBooks history under their names is known too. */
async function ownShops(env: Env) {
  const rows = await env.DB.prepare(`SELECT id, json_extract(data,'$.business') AS business, json_extract(data,'$.quickbooksName') AS qb
    FROM wholesale_preview WHERE kind='customer' AND json_extract(data,'$.hidePrices')=1`).all<{ id: string; business: string | null; qb: string | null }>();
  return { ids: new Set(rows.results.map(r => "account:" + r.id)), names: new Set(rows.results.flatMap(r => [r.business, r.qb]).filter((n): n is string => !!n).map(customerKey)), list: rows.results.map(r => r.business || "Own shop") };
}

async function calculateInsights(env: Env, today: string, only: string | null, billed = false) {
  const [s, site] = await Promise.all([settings(env), siteOrders(env, today)]);
  const until = s.historyUntil && site.first && s.historyUntil > site.first ? site.first : s.historyUntil || site.first;
  const { lines: history, span, unreviewed } = await historyLines(env, until);
  // Shops whose Zettle sales count as demand (the Roastery shop by default), like a customer.
  const shopSales = await import("./shopSales");
  const [shop, espresso] = await Promise.all([shopSales.shopLines(env), only ? Promise.resolve(null) : shopSales.shopEspresso(env, today)]);
  // Billed customers only (the owner's request, 23 Dec 2026): Sales reports can leave out our own shops, whose coffee
  // is otherwise counted at wholesale prices as if billed: their trade orders, their QuickBooks history and the shops' tills.
  const known = await ownShops(env), own = billed ? known : null;
  const whole = !billed && !only;
  const drinks = whole ? await shopSales.shopDrinks(env, addMonths(today.slice(0, 7) + "-01", -DAILY_MONTHS)) : null;
  const ownFrom = whole ? ownShopsFrom(known, [...history, ...site.lines], site.first) : null;
  const all = [...history, ...site.lines, ...shop].filter(l => !own || (l.source !== "shop" && !own.ids.has(l.identity || "") && !own.names.has(customerKey(l.customer))));
  // One customer: their own sales, forecast and share of the roast plan; the customer list stays whole for choosing.
  const customers = only ? buildCustomerSummaries({ today, lines: all, open: site.open }) : undefined;
  const customer = customers?.find((c) => c.key === only) || null;
  if (only && !customer) throw new ApiError(404, "not_found", "That customer has no sales to show.");
  const result = buildInsights({
    today, settings: s, customers,
    lines: only ? all.filter((l) => (l.identity ?? customerKey(l.customer)) === only) : all,
    open: only ? site.open.filter((o) => (o.identity ?? customerKey(o.customer || "")) === only) : site.open,
  });
  // Each coffee's packaging colours as saved in Admin, so the page draws every coffee in its own colour.
  const coffees = await catalogue(env, true);
  const palette = coffees.map((c: any) => ({ id: c.id, title: c.title, name: c.name, ...(Array.isArray(c.colours) && c.colours.length ? { colours: c.colours, colourStyle: c.colourStyle } : {}) }));
  const dispatch = dispatchEvidence(today, only ? site.facts.filter(order => (order.account ? "account:" + order.account : "site-order:" + order.id) === only) : site.facts, coffees);
  const proposal = forecastProposal(dispatch);
  const fingerprint = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(proposal)));
  const dispatchForecastKey = Array.from(new Uint8Array(fingerprint), byte => byte.toString(16).padStart(2, "0")).join("");
  if (result.roast) (result.roast as any).espresso = espresso;
  return { ...result, dispatch, dispatchForecastKey, customer, palette, settings: s, billed, drinks, ownFrom, ...(own ? { ownShops: own.list } : {}), sources: { siteOrders: site.count, firstSiteOrder: site.first, historyRows: span?.n || 0, historyFirst: span?.first || null, historyLast: span?.last || null, historyUntil: until, historyUsed: history.length, shopLines: shop.length, unreviewedProducts: unreviewed } };
}

function forecastProposal(dispatch: ReturnType<typeof dispatchEvidence>) {
  return dispatch.coffees.flatMap(coffee => coffee.forecast ?
    [{ ...coffee.forecast, coffee: coffee.id, title: coffee.title }] : []
  ).sort((a, b) => a.coffee.localeCompare(b.coffee));
}

export function refreshInsights(env: Env, only: string | null = null, billed = false) {
  const today = ukDay(Date.now());
  if (billed) return reportSnapshot(env, "insights-v8:billed:" + (only === null ? "all" : "customer:" + only), today, () => calculateInsights(env, today, only, true));
  // Advance the cache namespace when changing the forecast model or response shape (v8: the shop's drinks coffee, and since when our own shops are counted).
  return reportSnapshot(env, "insights-v8:" + (only === null ? "all" : "customer:" + only), today, () => calculateInsights(env, today, only));
}

function cleanRow(value: any) {
  const str = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
  if (!value || typeof value !== "object") throw invalid("Each history row must be an object.");
  const date = str(value.date, 10), product = str(value.product, 200), kind = str(value.type, 40) || "Invoice";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date + "T12:00:00Z").toISOString().slice(0, 10) !== date) throw invalid("Each history row needs a real date (YYYY-MM-DD).");
  if (!product) throw invalid("Each history row needs a product or service.");
  if (!HISTORY_KINDS.has(kind.toLowerCase())) throw invalid(`History rows must be sales, not "${kind}".`);
  const qty = Number(value.qty), pence = Number(value.pence);
  if (!Number.isFinite(qty) || Math.abs(qty) > 1e6 || !Number.isSafeInteger(pence) || Math.abs(pence) > 1e10) throw invalid("Check the quantities and amounts in the file.");
  // n: which copy of an identical line this is, counted across the whole file by the page, so a report imported
  // twice adds nothing while two genuinely identical lines both count.
  const n = Number.isSafeInteger(value.n) && value.n >= 1 && value.n <= 1e6 ? value.n : 1;
  return { date, customer: str(value.customer, 200) || "Unknown", product, qty, pence, doc: str(value.num, 40), kind, n };
}
async function rowId(r: ReturnType<typeof cleanRow>) {
  const bytes = new TextEncoder().encode(JSON.stringify([r.kind, r.doc, r.date, r.customer, r.product, r.qty, r.pence, r.n]));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleInsights(req: Request, env: Env, route: string, actor: string): Promise<Response | null> {
  if (!route.startsWith("insights")) return null;
  if (route.startsWith("insights/shops")) {
    const { handleShopSales } = await import("./shopSales");
    const response = await handleShopSales(req, env, route, actor);
    if (response) return response;
  }
  if (route.startsWith("insights/zettle")) {
    const { handleZettle } = await import("./zettle");
    return handleZettle(req, env, route);
  }
  if (req.method === "GET" && route === "insights/accounting/status") {
    const { publishedHistory } = await import("./quickbooks/historyState");
    return json({ available: !!await publishedHistory(env, "insights") });
  }
  if (req.method === "GET" && (route === "insights/accounting" || route === "insights/accounting/accounts")) {
    const { handleHistoryInsights } = await import("./quickbooks/historyInsights");
    return handleHistoryInsights(req, env, route.endsWith("/accounts") ? "accounts" : "report");
  }
  if (route === "insights/stock" && req.method === "GET") return json(await insightStock(env));
  if (route === "insights/stock" && req.method === "PUT") {
    const known = new Set((await catalogue(env, true)).map(coffee => coffee.id));
    return saveInsightStock(req, env, actor, ukDay(Date.now()), coffee => known.has(coffee));
  }
  if (route === "insights/forecast-evidence" && req.method === "GET") {
    const today = ukDay(Date.now());
    return json(await forecastReview(env, today, async () => (await siteOrders(env, today, "facts")).facts));
  }
  if (route === "insights/forecast-evidence/observation" && req.method === "PUT") return saveForecastObservation(req, env, actor, ukDay(Date.now()));
  if (route === "insights/forecast-evidence" && req.method === "POST") {
    const report = await refreshInsights(env);
    const input = await readJson<{ generatedAt?: number; week?: string; key?: string }>(req, 4096);
    if (input.key !== report.dispatchForecastKey) throw new ApiError(409, "conflict", "The dispatch forecast changed. Reload and review the updated estimate before saving.");
    return recordForecast(env, actor, report.today, forecastProposal(report.dispatch), input);
  }
  if (req.method === "GET" && (route === "insights/sales-explained" || route === "insights/followups")) {
    const today = ukDay(Date.now());
    const site = await siteOrders(env, today, "facts");
    return json(await tradeInsights(env, today, site, route.endsWith("followups") ? "followups" : "sales"));
  }
  if (route === "insights" && req.method === "GET") {
    const only = new URL(req.url).searchParams.get("customer");
    if (only !== null && (only.length > 200 || !only.trim())) throw invalid("Choose a customer.");
    return json(await refreshInsights(env, only, new URL(req.url).searchParams.get("billed") === "1"));
  }
  if (route === "insights/settings" && req.method === "GET") return json(await settings(env));
  if (route === "insights/settings" && req.method === "PUT") {
    const body = await readJson<Record<string, any>>(req, 4096), current = await settings(env);
    if (body.ifVersion !== current.version) throw new ApiError(409, "conflict", "These settings were changed on another device. Reload and try again.");
    const { batchKg, yieldKg } = body, until = body.historyUntil ?? null;
    // Roastery and Insights share these weights. Silently rounding a small yield to zero corrupts the plan.
    if (![batchKg, yieldKg].every(value => typeof value === "number" && Math.round(value * 100) / 100 === value))
      throw invalid("Enter batch weights in 10 g increments.");
    if (!(batchKg > 0 && batchKg <= 500) || !(yieldKg > 0 && yieldKg <= batchKg)) throw invalid("The roasted weight must be more than 0 and no more than the batch size.");
    if (until !== null && !isDay(until)) throw invalid("Choose a date for the end of QuickBooks history, or leave it automatic.");
    const data = JSON.stringify({ batchKg, yieldKg, historyUntil: until }), at = Date.now();
    const result = current.version === 0
      ? await env.DB.prepare("INSERT INTO insights_settings (id, data, version, updated_at) SELECT 1, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM insights_settings WHERE id = 1)").bind(data, at).run()
      : await env.DB.prepare("UPDATE insights_settings SET data = ?, version = version + 1, updated_at = ? WHERE id = 1 AND version = ?").bind(data, at, current.version).run();
    if (!result.meta.changes) throw new ApiError(409, "conflict", "These settings were changed on another device. Reload and try again.");
    return json(await settings(env));
  }
  if (route === "insights/history" && req.method === "GET") {
    const [imports, products, coffees, map] = await Promise.all([
      env.DB.prepare("SELECT id, file_name AS fileName, imported_at AS importedAt, imported_by AS importedBy, rows, first_date AS firstDate, last_date AS lastDate FROM sales_history_imports ORDER BY imported_at DESC").all(),
      env.DB.prepare("SELECT product, COUNT(*) AS lines, SUM(qty) AS qty, SUM(pence) AS pence, MIN(date) AS first, MAX(date) AS last FROM sales_history GROUP BY product ORDER BY SUM(pence) DESC").all<{ product: string }>(),
      catalogue(env, true), mappings(env),
    ]);
    return json({ imports: imports.results, products: products.results.map((p) => ({ ...p, mapping: map.get(p.product) || null })), coffees: coffees.map((c) => ({ id: c.id, title: c.title })) });
  }
  if (route === "insights/history/rows" && req.method === "POST") {
    const body = await readJson<Record<string, any>>(req, 600_000);
    const id = typeof body.importId === "string" && /^[a-f0-9-]{36}$/.test(body.importId) ? body.importId : null;
    const fileName = typeof body.fileName === "string" ? body.fileName.trim().slice(0, 120) : "";
    if (!id || !fileName) throw invalid("Send the import's id and file name.");
    if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > MAX_ROWS) throw invalid(`Send between 1 and ${MAX_ROWS} rows at a time.`);
    const offset = Number.isSafeInteger(body.offset) && body.offset >= 0 ? body.offset : 0;
    const rows = body.rows.map(cleanRow), stmts = [];
    const coffees = (await catalogue(env, true)).map((c) => ({ id: c.id, name: c.name, title: c.title }));
    for (const r of rows) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO sales_history (id, import_id, date, customer, product, qty, pence, doc, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id").bind(await rowId(r), id, r.date, r.customer, r.product, r.qty, r.pence, r.doc, r.kind));
    for (const product of new Set(rows.map((r) => r.product))) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO sales_history_products (product, data, reviewed, updated_at) VALUES (?, ?, 0, ?)").bind(product, JSON.stringify(suggestMapping(product, coffees)), Date.now()));
    const results = await env.DB.batch(stmts);
    const added = results.slice(0, rows.length).reduce((t, r) => t + r.results.length, 0);
    const dates = rows.map((r) => r.date).sort();
    // A file is listed once it adds something: importing the same report again leaves no empty entry behind.
    if (added) await env.DB.prepare(`INSERT INTO sales_history_imports (id, file_name, imported_at, imported_by, rows, first_date, last_date) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET rows = rows + excluded.rows, first_date = MIN(first_date, excluded.first_date), last_date = MAX(last_date, excluded.last_date)`)
      .bind(id, fileName, Date.now(), actor, added, dates[0], dates[dates.length - 1]).run();
    if (offset === 0 && added) await audit(env, "sales_history_import", actor, `${actor} imported QuickBooks sales history from ${fileName}.`);
    return json({ added, skipped: rows.length - added });
  }
  if (route === "insights/history/products" && req.method === "PUT") {
    const body = await readJson<Record<string, any>>(req, 500_000);
    if (!Array.isArray(body.mappings) || body.mappings.length > 2000) throw invalid("Send the product mappings as a list.");
    const ids = new Set((await catalogue(env, true)).map((c) => c.id)), stmts = [];
    for (const m of body.mappings) {
      if (!m || typeof m.product !== "string" || !m.product || m.product.length > 200) throw invalid("Each mapping needs its product.");
      const pack = m.pack;
      if (!["quarter", "kilo", "half", "other", "ignore"].includes(pack)) throw invalid("Choose a bag size, or Not coffee.");
      const coffee = pack === "ignore" ? null : typeof m.coffee === "string" && ids.has(m.coffee) ? m.coffee : null;
      const title = pack === "ignore" ? m.product : coffee ? String(m.title || "").slice(0, 120) : String(m.title || m.product).trim().slice(0, 120);
      const grams = pack === "ignore" ? 0 : pack === "other" ? Number(m.grams) : { quarter: 250, kilo: 1000, half: 500 }[pack as "quarter"];
      if (pack !== "ignore" && (!Number.isSafeInteger(grams) || grams <= 0 || grams > 100000)) throw invalid(`Give the weight in grams for ${m.product}.`);
      if (pack !== "ignore" && !title) throw invalid(`Name the coffee for ${m.product}.`);
      stmts.push(env.DB.prepare("UPDATE sales_history_products SET data = ?, reviewed = 1, updated_at = ? WHERE product = ?").bind(JSON.stringify({ coffee, title, pack, grams }), Date.now(), m.product));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ saved: stmts.length });
  }
  const del = route.match(/^insights\/history\/imports\/([a-f0-9-]{36})$/);
  if (del && req.method === "DELETE") {
    const row = await env.DB.prepare("SELECT file_name FROM sales_history_imports WHERE id = ?").bind(del[1]).first<{ file_name: string }>();
    if (!row) throw new ApiError(404, "not_found", "That import has already been removed.");
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sales_history WHERE import_id = ?").bind(del[1]),
      env.DB.prepare("DELETE FROM sales_history_imports WHERE id = ?").bind(del[1]),
      env.DB.prepare("DELETE FROM sales_history_products WHERE product NOT IN (SELECT DISTINCT product FROM sales_history)"),
    ]);
    await audit(env, "sales_history_import", actor, `${actor} removed the QuickBooks history imported from ${row.file_name}.`);
    return json({ removed: true });
  }
  return null;
}
