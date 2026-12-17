import type { Env } from "./http";
import { addDays, mondayOf, type Pack } from "./insightsMath";
import type { DispatchOrder } from "./insightsOperations";
import { customerFollowups, type TradeAccount, type TradeLine } from "./insightsTradeMath";
import { historyCoffeeItems } from "./quickbooks/historyInsights";
import { HISTORY_ROUTING_CTE } from "./quickbooks/historyRouting";
import { publishedHistory, publishedHistoryPredicate } from "./quickbooks/historyState";
import { internalShopCustomer } from "./quickbooks/internalShopPayments";

type Source = Awaited<ReturnType<typeof import("./insights").siteOrders>>;

async function reviewedCoffee(env: Env, from: string, until: string, cutover: string, names: Map<string, string>) {
  if (until <= from) return { lines: [] as TradeLine[], unread: 0, coveredFrom: null, coveredTo: null, adjustmentThrough: null };
  const run = await publishedHistory(env, "insights");
  if (!run || run.to_day < from || run.from_day >= until) return { lines: [] as TradeLine[], unread: 0, coveredFrom: null, coveredTo: null, adjustmentThrough: null };
  // Restrict this feed to confirmed account ownership and exact item/pack links.
  // Before the cutover use linked purchases. After it only adjustments can
  // contribute because website order values never record credits or refunds.
  const result = await env.DB.prepare(`${HISTORY_ROUTING_CTE},
    eligible AS (SELECT 1 WHERE ${publishedHistoryPredicate("insights")}),
    ${historyCoffeeItems("?4")}
    SELECT d.day,d.kind,d.remote_id AS id,d.doc_number AS reference,d.local_id AS account,
      ${internalShopCustomer("'production'", "?4", "d.customer_ref")} AS internal,
      i.product_id AS coffee,i.pack,i.grams,json_extract(j.value,'$.qty') AS bags,json_extract(j.value,'$.net') AS pence
    FROM routed d CROSS JOIN eligible
    LEFT JOIN json_each(CASE WHEN d.disposition='matched' AND json_valid(d.lines) THEN d.lines ELSE '[]' END) j
    LEFT JOIN exact_items i ON i.item_id=json_extract(j.value,'$.item') AND json_type(j.value,'$.qty') IN ('integer','real') AND json_type(j.value,'$.net')='integer'
    WHERE d.day>=?2 AND d.day<?3 AND d.day<=?6 AND d.disposition<>'duplicate'
      AND (d.day<?5 OR d.kind IN ('CreditMemo','RefundReceipt'))`)
    .bind(run.id, from, until, run.realm, cutover, run.to_day)
    .all<{ day: string; kind: string; id: string; reference: string; account: string | null; internal: number;
      coffee: string | null; pack: Pack; grams: number | null; bags: number; pence: number }>();
  const unread = new Set<string>();
  const lines = result.results.flatMap((row): TradeLine[] => {
    const id = "qb:" + row.kind + ":" + row.id;
    if (!row.coffee || !row.account || row.grams === null) { unread.add(id); return []; }
    return [{ day: row.day, order: id, reference: row.reference || row.id, account: row.account, branch: null,
      branchName: "QuickBooks location unconfirmed", coffee: row.coffee, title: names.get(row.coffee) || row.coffee,
      grams: Math.round(row.grams * row.bags), bags: row.bags, pack: row.pack, pence: row.pence, source: "quickbooks",
      adjustment: ["CreditMemo", "RefundReceipt"].includes(row.kind), channel: row.internal ? "shops" : "external" }];
  });
  const purchasesFound = run.from_day < cutover && run.to_day >= from;
  return { lines, unread: unread.size, coveredFrom: purchasesFound ? run.from_day : null,
    coveredTo: purchasesFound ? run.to_day : null, adjustmentThrough: run.to_day < until ? run.to_day : addDays(until, -1) };
}

const activeOrders = (order: DispatchOrder) => ["New", "Preparing", "Ready"].includes(order.status);

// Imported CSV sales have no verified account. These views only need a distinct document count.
// Keep the same document key and coffee eligibility as historyLines in insights.ts.
async function unassignedDocuments(env: Env, from: string, until: string) {
  if (until <= from) return 0;
  const row = await env.DB.prepare(`SELECT COUNT(DISTINCT h.kind || ':' || COALESCE(NULLIF(h.doc,''),h.date || h.customer)) AS n
    FROM sales_history h JOIN sales_history_products p ON p.product=h.product
    WHERE h.date>=? AND h.date<? AND json_extract(p.data,'$.pack') IS NOT 'ignore'
      AND CAST(json_extract(p.data,'$.grams') AS REAL)>0`).bind(from, until).first<{n:number}>();
  return row?.n ?? 0;
}

export async function tradeInsights(env: Env, today: string, site: Source, view: "sales" | "followups") {
  const [saved, titles] = await Promise.all([
    env.DB.prepare(`SELECT id,json_extract(data,'$.business') AS name,json_extract(data,'$.status')='On hold' AS hold,
      json_extract(data,'$.hidePrices')=1 AS internal FROM wholesale_preview WHERE kind='customer'`)
      .all<{id: string; name: string; hold: number; internal: number}>(),
    env.DB.prepare("SELECT id, json_extract(data,'$.title') AS title FROM wholesale_preview WHERE kind='catalogue'")
      .all<{id: string; title: string}>(),
  ]);
  const accounts: TradeAccount[] = saved.results.map(row => ({ id: row.id, name: row.name || "Wholesale account", hold: !!row.hold, internal: !!row.internal }));
  const accountMap = new Map(accounts.map(row => [row.id, row]));
  const names = new Map(titles.results.map(row => [row.id, row.title]));
  const week = mondayOf(today), recentStart = addDays(week, -28), prior = addDays(week, -56);
  const historyFrom = view === "sales" ? prior : addDays(recentStart, -364);
  const local = site.facts.flatMap((order): TradeLine[] => {
    if (order.status === "Cancelled") return [];
    const day = view === "sales" ? order.dispatched : order.standing ? (order.dispatched && (order.promised || order.dispatched)) : order.placed;
    if (!day || day < historyFrom || day > today || (view === "sales" && day >= week)) return [];
    const account = order.account && accountMap.get(order.account);
    return order.lines.map(line => ({
      day, order: order.id, reference: order.reference, account: account ? account.id : null,
      branch: account ? account.id + ":" + order.location : null, branchName: account ? order.locationName : "Location unconfirmed",
      coffee: line.coffee, title: line.title, grams: line.grams, bags: line.bags, pack: line.pack, pence: line.pence,
      source: "site", adjustment: false, channel: account ? account.internal ? "shops" : "external" : "unassigned",
    }));
  });
  const until = site.first && site.first < week ? site.first : week;
  const [reviewed, csvUnassigned] = await Promise.all([
    reviewedCoffee(env, historyFrom, week, until, names),
    unassignedDocuments(env, historyFrom, until),
  ]);
  for (const row of reviewed.lines) if (row.account && accountMap.get(row.account)?.internal) row.channel = "shops";
  const lines = [...local, ...reviewed.lines];
  const generatedAt = Date.now();
  const coverage = { generatedAt, siteFrom: site.first, historyFrom: reviewed.coveredFrom, historyTo: reviewed.coveredTo && reviewed.coveredTo >= until ? addDays(until, -1) : reviewed.coveredTo,
    csvUnassigned, unresolved: reviewed.unread, adjustmentThrough: reviewed.adjustmentThrough,
    legacyMissingDispatch: site.facts.filter(order => order.status === "Dispatched" && !order.dispatched && order.placed >= prior && order.placed < week).length,
    noDispatchDate: site.facts.filter(order => activeOrders(order) && !order.promised).length };
  if (view === "followups") return { ...customerFollowups(today, lines.filter(row => row.channel !== "shops"), site.facts, accounts), coverage };
  return { from: recentStart, to: addDays(week, -1), priorFrom: prior, priorTo: addDays(recentStart, -1), lines, coverage };
}
