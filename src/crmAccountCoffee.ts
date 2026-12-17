import { staffWritePermission, type StaffWritePermission } from "./access";
import { startAutoInvoice } from "./autoInvoice";
import { audit } from "./audit";
import type { AccountScope } from "./crmAccountWorkspace";
import { crmDisabled, crmFeatureSQL, getCrmFeatures, requireCrmFeatures } from "./crmFeatures";
import { crmInsights } from "./crmInsights";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { ukDay } from "./insightsMath";
import { addDays } from "./rota/util";
import { minimumOrderGrams } from "./wholesale";
import type { CustomerRecord } from "./wholesaleAccounts";
import { catalogue, handleCatalogueAdmin } from "./wholesaleCatalogue";
import { customerLocations } from "./wholesaleCustomers";
import { decode, object, version, type Row } from "./wholesaleStore";
import { clearTab, tabItems, TAB_GRAMS } from "./wholesaleTabs";
import { isCustomCoffee } from "./wholesaleWhiteLabel";

const missing = () => new ApiError(404, "not_found", "This wholesale account record is unavailable.");
const stale = () => new ApiError(409, "conflict", "This record changed. Reload it before saving.");
const TAB_LIMIT = 500;
const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const TREND_WEEKS = 8;
const TREND_DAYS = WEEK_DAYS * TREND_WEEKS;
const dateAt = (day: string) => Date.parse(day + "T12:00:00Z");
const PACK_GRAMS: Record<string, number> = { quarter: 250, half: 500, kilo: 1000 };
const orderLocation = "NULLIF(json_extract(data,'$.locationId'),'')";
const bookedLocation = "NULLIF(json_extract(data,'$.locationSnapshot.id'),'')";
// Preserve recorded branch ownership for older orders. Conflicts belong in account-wide review.
const orderBranch = `CASE WHEN ${orderLocation}<>${bookedLocation} THEN NULL ELSE COALESCE(${bookedLocation},${orderLocation},'primary') END`;

function buyingRange(url: URL, customer: CustomerRecord, today: string) {
  const branch = url.searchParams.get("branch") ?? "all";
  if (url.searchParams.getAll("branch").length > 1 ||
      (branch !== "all" && !customerLocations(customer).some(location => location.id === branch))) {
    throw invalid("Select a location belonging to this account.");
  }
  const range = url.searchParams.get("days") ?? String(TREND_DAYS);
  if (!["30", String(TREND_DAYS), "90", "365"].includes(range)) throw invalid("Choose the last 30 days, 8 weeks, 90 days or 365 days.");
  const days = Number(range);
  return { branch, days, from: addDays(today, 1 - days), to: today };
}

type BoughtLine = { productId?: string; title?: string; quantity?: number; grams?: number; pack?: string };

async function buyingPatterns(env: Env, customer: CustomerRecord, url: URL, now = Date.now()) {
  const range = buyingRange(url, customer, ukDay(now));
  const firstDay = dateAt(range.from);
  // The eight rolling weeks use consecutive London dates through today, including quiet weeks.
  const weekly = range.days === TREND_DAYS ? Array.from({length: TREND_WEEKS}, (_, index) => ({
    from: addDays(range.from, index * WEEK_DAYS),
    to: addDays(range.from, (index + 1) * WEEK_DAYS - 1),
    grams: 0,
  })) : null;
  // Use a UTC margin for the indexed customer scan, then enforce the precise London calendar-day boundary.
  const from = Date.parse(addDays(range.from, -1) + "T00:00:00Z");
  const { results } = await env.DB.prepare(`SELECT json_extract(data,'$.createdAt') AS at, json_extract(data,'$.lines') AS lines
    FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.customerId')=?
      AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL AND COALESCE(json_extract(data,'$.skipped'),0)=0
      AND json_extract(data,'$.status')='Dispatched' AND json_extract(data,'$.createdAt') BETWEEN ? AND ?
      AND (?='all' OR ${orderBranch}=?)
    ORDER BY at DESC,id`).bind(customer.id, from, now, range.branch, range.branch).all<{ at: number; lines: string | null }>();
  const dates = new Set<string>();
  const coffees = new Map<string, { title: string; bags: number; grams: number }>();
  let orders = 0, grams = 0, bags = 0;
  for (const { at, lines } of results) {
    const day = ukDay(at);
    if (day < range.from || day > range.to) continue;
    const week = weekly?.[Math.floor((dateAt(day) - firstDay) / (WEEK_DAYS * DAY_MS))];
    const items: BoughtLine[] | null = lines ? JSON.parse(lines) : null;
    if (!Array.isArray(items)) continue;
    let hasCoffee = false;
    for (const line of items) {
      const quantity = line?.quantity ?? 0;
      const unit = line?.grams || PACK_GRAMS[line?.pack ?? ""];
      const weight = quantity * unit;
      if (!Number.isSafeInteger(quantity) || quantity < 1 || !Number.isSafeInteger(weight) || weight < 1) continue;
      const title = line.title || line.productId || "Coffee";
      const key = line.productId || title;
      const product = coffees.get(key) ?? { title, bags: 0, grams: 0 };
      product.bags += quantity;
      product.grams += weight;
      coffees.set(key, product);
      bags += quantity;
      grams += weight;
      if (week) week.grams += weight;
      hasCoffee = true;
    }
    if (hasCoffee) {
      orders++;
      dates.add(day);
    }
  }
  const purchased = [...dates];
  const daysAt = purchased.map(dateAt);
  const gaps = daysAt.slice(1).map((at, index) => (daysAt[index] - at) / DAY_MS).sort((a, b) => a - b);
  const middle = Math.floor(gaps.length / 2);
  const typicalDays = gaps.length ? (gaps[middle] + gaps[Math.floor((gaps.length - 1) / 2)]) / 2 : null;
  const estimate = crmInsights("wholesale", "live", daysAt.map(at => ({ reference: "", status: "Dispatched", at, test: false,
    totalPence: null, payment: "unverified", netPaidPence: null })), dateAt(range.to));
  return {
    ...range, orders, bags, grams, weekly, lastOrder: purchased[0] ?? null,
    lastOrderDaysAgo: daysAt.length ? (dateAt(range.to) - daysAt[0]) / DAY_MS : null, typicalDays, intervals: gaps.length,
    nextOrder: estimate.nextOrderAt === null ? null : ukDay(estimate.nextOrderAt),
    nextWindow: estimate.nextOrderWindow ? { from: ukDay(estimate.nextOrderWindow.start), to: ukDay(estimate.nextOrderWindow.end) } : null,
    mix: [...coffees.values()].sort((a, b) => b.grams - a.grams || a.title.localeCompare(b.title))
      .map(item => ({ ...item, share: Math.round(item.grams * 1000 / grams) / 10 })),
  };
}

async function openTab(env: Env, customer: CustomerRecord) {
  // Read exactly the same open-tab membership that clearTab will version-check atomically.
  type ClearSummary = { at: number; by: string | null; orders: number; grams: number };
  const [open, cleared] = await env.DB.batch([
    env.DB.prepare(`SELECT id,data,version,updated_at,${orderBranch} AS branch FROM wholesale_preview WHERE kind='order'
      AND json_extract(data,'$.customerId')=? AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
      AND json_extract(data,'$.tab') IS NOT NULL AND json_extract(data,'$.tabClearedId') IS NULL
      ORDER BY json_extract(data,'$.createdAt'),id LIMIT ?`).bind(customer.id, TAB_LIMIT + 1),
    env.DB.prepare(`SELECT cleared_at AS at,json_extract(data,'$.clearedBy') AS "by",
      json_array_length(data,'$.orderIds') AS orders,json_extract(data,'$.grams') AS grams
      FROM wholesale_tabs WHERE customer_id=? ORDER BY cleared_at DESC,id DESC LIMIT 1`).bind(customer.id),
  ]) as [D1Result<Row & {branch: string | null}>, D1Result<ClearSummary>];
  const config = { automatic: !!customer.autoTab, revision: customer.version, threshold: TAB_GRAMS, lastClear: cleared.results[0] ?? null };
  if (open.results.length > TAB_LIMIT) return { ...config, oversize: true, orders: [], items: [], grams: 0, bags: 0, pence: 0 };
  const records = open.results.map(row => decode<Record<string, any>>(row));
  const orders = records.map((o, index) => {
    return { id: o.id, version: o.version, reference: o.reference || o.id, at: o.createdAt, status: o.status,
      branch: open.results[index].branch, grams: o.grams || 0, bags: o.packs || 0, pence: o.pence || 0, counts: o.status !== "Cancelled" };
  });
  const totals = orders.filter(order => order.counts).reduce((total, order) => ({ grams: total.grams + order.grams,
    bags: total.bags + order.bags, pence: total.pence + order.pence }), { grams: 0, bags: 0, pence: 0 });
  return { ...config, oversize: false, orders, items: tabItems(records), ...totals };
}

type Actor = { id: string; name: string };

// A settings change or tab settlement must still be enabled when its write runs,
// even if the admin's session survives a change to the CRM feature switches.
async function commercePermission(req: Request, env: Env, actor: Actor, feature: "account.tab" | "account.rules"): Promise<StaffWritePermission> {
  const admin = await staffWritePermission(req, env, { ...actor, role: "admin" }, "admin");
  return {
    sql: admin.sql + " AND " + crmFeatureSQL(feature),
    args: admin.args,
    async check(db) {
      await admin.check(db);
      await requireCrmFeatures(db, feature);
    },
  };
}

type Setting = "noMinimumOrder" | "hidePrices" | "autoTab";
async function changeSettings(req: Request, env: Env, customer: CustomerRecord, fields: Setting[], actor: Actor) {
  const tab = fields.includes("autoTab");
  const feature = tab ? "account.tab" : "account.rules";
  await requireCrmFeatures(env, feature);
  const body = object(await readJson(req, 2048));
  const expected = version(body.revision);
  if (expected !== customer.version) throw stale();
  const patch: Partial<Record<Setting, true | null>> = {};
  for (const field of fields) {
    if (typeof body[field] !== "boolean") throw invalid("Choose a setting for every option.");
    patch[field] = body[field] ? true : null;
  }
  const permission = await commercePermission(req, env, actor, feature);
  const result = await env.DB.prepare(`UPDATE wholesale_preview SET data=json_patch(data,?),version=version+1,updated_at=?
    WHERE kind='customer' AND id=? AND version=?${permission.sql}`)
    .bind(JSON.stringify(patch), Date.now(), customer.id, expected, ...permission.args).run();
  if (!result.meta.changes) {
    await permission.check(env);
    throw stale();
  }
  await audit(env, "crm_account_commerce", actor.name, `Updated ${tab ? "automatic tabs" : "ordering rules"} for wholesale account ${customer.id}.`);
  return json({ saved: true });
}

async function assignPrivateLabel(req: Request, env: Env, customer: CustomerRecord, actor: Actor) {
  const body = object(await readJson(req, 2048));
  const expected = version(body.revision);
  if (typeof body.productId !== "string" || typeof body.assigned !== "boolean") throw invalid("Choose a private-label coffee and assignment.");
  const coffee = (await catalogue(env, true)).find(product => product.id === body.productId && isCustomCoffee(product));
  if (!coffee) throw missing();
  if (coffee.version !== expected) throw stale();
  const selected = new Set(coffee.whiteLabel ?? []);
  if (body.assigned) selected.add(customer.id);
  else selected.delete(customer.id);
  // Reuse the standard catalogue validation and compare-and-swap. Never change global visibility, prices or recipes.
  const request = new Request(req.url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
    ifVersion: expected, active: coffee.active, prices: coffee.prices, customerOnly: true, whiteLabel: [...selected],
  }) });
  const result = await handleCatalogueAdmin(request, env, "catalogue/" + coffee.id, actor.name);
  if (!result) throw missing();
  if (!result.ok) return result;
  await result.body?.cancel();
  return json({ saved: true });
}

export async function handleAccountCoffee(req: Request, env: Env, scope: AccountScope, path: string, actor: Actor, ctx?: ExecutionContext): Promise<Response> {
  const customer = scope.business;
  if (scope.source !== "wholesale" || scope.mode !== "live" || !customer || customer.id !== scope.externalId) throw missing();
  if (!path && req.method === "GET") {
    const { features } = await getCrmFeatures(env);
    const enabled = (feature: string) => features.some(f => f.id === "account." + feature && f.effective);
    const rulesEnabled = enabled("rules"), tabEnabled = enabled("tab"), buyingEnabled = enabled("buying");
    if (!rulesEnabled && !tabEnabled && !buyingEnabled) throw crmDisabled();
    const [tab, buying, labels] = await Promise.all([
      tabEnabled ? openTab(env, customer) : null,
      buyingEnabled ? buyingPatterns(env, customer, new URL(req.url)) : null,
      rulesEnabled ? catalogue(env, true) : [],
    ]);
    return json({ tab, buying, rules: rulesEnabled ? { revision: customer.version, noMinimumOrder: !!customer.noMinimumOrder,
      minimumGrams: minimumOrderGrams(env, null), hidePrices: !!customer.hidePrices,
      privateLabels: labels.filter(isCustomCoffee).map(coffee => ({ id: coffee.id, title: coffee.title || coffee.name,
        revision: coffee.version, active: coffee.active, assigned: !!coffee.whiteLabel?.includes(customer.id) })),
    } : null });
  }
  if (path === "buying" && req.method === "GET") {
    await requireCrmFeatures(env, "account.buying");
    return json({ buying: await buyingPatterns(env, customer, new URL(req.url)) });
  }
  if (path === "rules" && req.method === "PUT") {
    return changeSettings(req, env, customer, ["noMinimumOrder", "hidePrices"], actor);
  }
  if (path === "private-label" && req.method === "PUT") {
    await requireCrmFeatures(env, "account.rules");
    return assignPrivateLabel(req, env, customer, actor);
  }
  if (path === "tab" && req.method === "PUT") {
    return changeSettings(req, env, customer, ["autoTab"], actor);
  }
  if (path === "tab-clear" && req.method === "POST") {
    await requireCrmFeatures(env, "account.tab");
    const body = object(await readJson(req, 64 * 1024));
    const revisions = object(body.seenVersions);
    if (!Array.isArray(body.seen) || !body.seen.length || body.seen.length !== Object.keys(revisions).length ||
        body.seen.some((id: unknown) => typeof id !== "string" || !Number.isSafeInteger(revisions[id]) || revisions[id] < 1)) {
      throw invalid("Review the whole current tab before clearing selected orders.");
    }
    const permission = await commercePermission(req, env, actor, "account.tab");
    const cleared = await clearTab(env, customer.id, { orderIds: body.orderIds, seen: body.seen, seenVersions: revisions }, actor.name, permission, { admin: true });
    await startAutoInvoice(env, "tab:" + cleared.id, ctx);
    return json({ saved: true });
  }
  throw missing();
}
