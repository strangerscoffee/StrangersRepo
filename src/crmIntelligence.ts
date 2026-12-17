import { orderCoffeeHistory } from "./crmOrderCoffeeHistory";
import { coffeeHistoryInsights } from "./quickbooks/coffeeHistoryInsights";
import { paymentHistoryInsights } from "./quickbooks/paymentHistoryInsights";
import { crmDisabled, crmFeatureSQL, requireCrmFeatures } from "./crmFeatures";
import { crmView, parseCrmCustomer } from "./crmScope";
import { INVOICE_WORK_REVIEW_SQL, LIVE_ACCOUNTING_JOIN } from "./quickbooks/observations";
import { ApiError, invalid, type Env } from "./http";
import { ukDay } from "./insightsMath";
import { addDays } from "./rota/util";
import { endOfLondonDay } from "./rota/weekReview";

const pageSize = 25;
const directoryFreshFor = 86400000;
const segments = ["all", "risk", "growing", "steady", "baseline", "inactive", "incomplete", "tasks", "reorder"];

// Compare complete trading days. Computing the boundaries here keeps both clock changes
// out of SQLite and gives every account the same twelve buckets, including quiet weeks.
export function intelligenceWindow(now: number) {
  const today = ukDay(now);
  const days = Array.from({ length: 13 }, (_, i) => addDays(today, 7 * (i - 12)));
  return { today, days, bounds: days.map(day => endOfLondonDay(addDays(day, -1))) };
}

// Twelve weeks can contain at most one UK clock change. Shift the day bucket
// at midday on the transition day, where either offset gives the same date.
function londonOffsets(days: string[], bounds: number[]) {
  const first = Date.parse(days[0]) - bounds[0];
  const change = days.findIndex((day, i) => Date.parse(day) - bounds[i] !== first);
  if (change > 0) {
    for (let i = 0; i < 7; i++) {
      const day = addDays(days[change - 1], i);
      const offset = Date.parse(addDays(day, 1)) - endOfLondonDay(day);
      if (offset !== first) return [Date.parse(day) + 43200000, first, offset];
    }
  }
  return [bounds[12], first, first];
}

// Only fetch invoice figures on request. Cost inputs stay in the browser.
// A single invoice may cover multiple orders, so use the invoice as the unit here.
async function contributionBase(env: Env, account: string, { days, bounds }: ReturnType<typeof intelligenceWindow>) {
  const { source, externalId } = parseCrmCustomer(account);
  if (source !== "wholesale") throw invalid("Choose a wholesale account.");
  const row = await env.DB.prepare(`WITH account AS (
    SELECT p.external_id AS customer ${crmView(env)}
    WHERE s.id='wholesale' AND s.mode='live' AND p.external_id=? AND ${crmFeatureSQL("account.buying", "account.ledger")}
  ), invoices AS (
    SELECT CASE WHEN json_type(i.data,'$.totals.netPence')='integer' THEN json_extract(i.data,'$.totals.netPence') END AS net,
      CASE WHEN json_type(i.data,'$.totals.vatPence')='integer' THEN json_extract(i.data,'$.totals.vatPence') END AS vat,
      CASE WHEN json_type(i.data,'$.totals.grossPence')='integer' THEN json_extract(i.data,'$.totals.grossPence') END AS gross,
      ${INVOICE_WORK_REVIEW_SQL} AS review
    FROM account JOIN wholesale_invoices i ON i.customer_id=account.customer ${LIVE_ACCOUNTING_JOIN}
    WHERE i.issued_at>=? AND i.issued_at<? AND o.status IS NOT 'voided'
  )
  SELECT COUNT(*) AS invoices,
    COUNT(*) FILTER(WHERE net>=0 AND vat>=0 AND net+vat=gross AND NOT review) AS complete,
    TOTAL(net) AS netPence,
    EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere m JOIN account ON m.customer_id=account.customer
      WHERE m.environment='production' AND m.txn_date>=? AND m.txn_date<?) AS external
  FROM invoices HAVING EXISTS(SELECT 1 FROM account)`)
    .bind(externalId, bounds[0], bounds[12], days[0], days[12])
    .first<{invoices:number; complete:number; netPence:number; external:number}>();
  if (!row) throw new ApiError(404, "not_found", "Unknown CRM customer.");
  const { invoices, complete, netPence, external } = row;
  return { from: days[0], until: days[12], invoices, external: !!external,
    netPence: invoices && invoices === complete && !external && Number.isSafeInteger(netPence) ? netPence : null };
}

interface TrendRow {
  id: string; name: string; status: string; segment: string; latest: number | null;
  previous: number | null; recent: number | null; orders: number; missing: number;
  recentOrders: number; intervalDays: number | null; lateDays: number | null; reviewReorder: number;
  tasks: number | null; nextDue: string | null; weeks: string | null;
}

// Keep historical reads independent of the 12-week order series. The order and
// accounting sources overlap, and a payment can cover more than one invoice.
async function historyInsights(env: Env, params: URLSearchParams, now: number) {
  const source = params.get("history");
  if (!["payments", "coffee", "orders"].includes(source ?? "") ||
      [...params.keys()].some(k => !["history", "account", "year"].includes(k) || params.getAll(k).length !== 1)) {
    throw invalid("Choose one history source and an optional wholesale account.");
  }
  const year = params.get("year");
  if (year !== null && (source === "payments" || !/^[1-9]\d{3}$/.test(year) || +year > Number(ukDay(now).slice(0, 4)))) {
    throw invalid("Choose a valid coffee history year.");
  }
  const selected = params.has("account") ? parseCrmCustomer(params.get("account")!) : null;
  if (selected && selected.source !== "wholesale") throw invalid("Choose a wholesale account.");
  const account = selected?.externalId ?? null;

  // Recheck access before returning slow historical reads, including a switch
  // of active CRM generation while the register was being summarised.
  async function scope() {
    const row = await env.DB.prepare(`SELECT s.active_generation AS generation,
        ${crmFeatureSQL("account.buying", "account.ledger")} AS enabled,
        (?1 IS NULL OR EXISTS(SELECT 1 FROM crm_profiles p
          JOIN wholesale_preview c ON c.kind='customer' AND c.id=p.external_id
          WHERE p.source=s.id AND p.generation=s.active_generation AND p.external_id=?1)) AS present
      FROM crm_sources s WHERE s.id='wholesale' AND s.mode='live'`)
      .bind(account).first<{generation:number; enabled:number; present:number}>();
    if (!row?.enabled) throw crmDisabled();
    if (!row.present) throw new ApiError(404, "not_found", "Unknown CRM customer.");
    return row.generation;
  }

  const generation = await scope();
  const period = year === null ? undefined : Number(year);
  const history = source === "payments"
    ? await paymentHistoryInsights(env, account)
    : source === "coffee"
      ? await coffeeHistoryInsights(env, account, period)
      : await orderCoffeeHistory(env, account, now, period);
  if (await scope() !== generation) throw new ApiError(409, "changed", "The customer directory changed. Refresh and try again.");
  return { history };
}

export async function customerIntelligence(env: Env, params: URLSearchParams, now = Date.now()) {
  if (params.has("history")) return historyInsights(env, params, now);
  if (params.has("contribution")) {
    await requireCrmFeatures(env, "account.buying", "account.ledger");
    return contributionBase(env, params.get("contribution")!, intelligenceWindow(now));
  }
  await requireCrmFeatures(env, "account.buying");
  const q = (params.get("q") || "").trim();
  const segment = params.get("segment") || "all";
  const page = params.get("page") || "1";
  if (q.length > 100 || !segments.includes(segment) || !/^[1-9]\d{0,5}$/.test(page)) {
    throw invalid("Check the customer search, trend and page number.");
  }
  if (segment === "tasks") await requireCrmFeatures(env, "account.tasks");
  const { days, bounds, today } = intelligenceWindow(now);
  const taskAccess = crmFeatureSQL("account.tasks");
  const filter = segment === "all" ? "1" : segment === "tasks" ? "tasks>0" : segment === "reorder" ? "reviewReorder=1" : "segment=?";
  const week = bounds.slice(1, -1).map((_, i) => `WHEN o.created_at<? THEN ${i}`).join(" ");
  // Group order records once, independent of the ten-row CRM history preview. Never
  // join tasks to individual orders: multiple open tasks must not multiply turnover.
  const rank = `${segment === "reorder" ? "lateDays DESC," : ""} CASE segment WHEN 'risk' THEN 0 WHEN 'growing' THEN 1 WHEN 'steady' THEN 2
    WHEN 'baseline' THEN 3 WHEN 'incomplete' THEN 4 ELSE 5 END, ABS(previous-recent) DESC, sort_name, id`;
  // Reuse the date-bounded facts for both the account rows and the sales
  // curve. Aggregate across matching accounts before paginating the table.
  const sql = `WITH weekly AS MATERIALIZED (
    SELECT o.customer,
      CASE ${week} ELSE 11 END AS bucket, o.created_at, o.total_pence,
      CAST((o.created_at + CASE WHEN o.created_at<? THEN ? ELSE ? END)/86400000 AS INTEGER) AS placedDay
    FROM crm_order_facts o WHERE o.status='Dispatched' AND o.skipped=0
      AND o.created_at>=? AND o.created_at<? AND o.due<=?
  ), byWeek AS MATERIALIZED (
    SELECT customer,bucket,MAX(created_at) AS latest,COUNT(*) AS n,
      COUNT(*)-COUNT(total_pence) AS missing,TOTAL(total_pence) AS amount
    FROM weekly GROUP BY customer,bucket
  ), orderDays AS (
    SELECT customer,placedDay,ROW_NUMBER() OVER byDate AS rn,
      LAG(placedDay) OVER byDate - placedDay AS gap
    FROM weekly GROUP BY customer,placedDay
    WINDOW byDate AS (PARTITION BY customer ORDER BY placedDay DESC)
  ), patterns AS (
    SELECT customer,MAX(placedDay) AS lastDay,ROUND(AVG(gap)) AS intervalDays
    FROM orderDays WHERE rn<=4 GROUP BY customer
    HAVING COUNT(gap)=3 AND MIN(gap)>=3 AND MAX(gap)-MIN(gap)<=MAX(2,AVG(gap)*0.4)
  ), timing AS (
    SELECT t.customer,t.intervalDays,? - t.lastDay - t.intervalDays AS lateDays
    FROM patterns t
    WHERE NOT EXISTS(SELECT 1 FROM crm_order_facts f WHERE f.customer=t.customer AND f.skipped=0
      AND (f.status IN ('New','Preparing','Ready') OR
        (f.status='Dispatched' AND (f.created_at>=? OR (f.created_at>=? AND f.due<>'')))))
  ), volumes AS (
    SELECT customer, SUM(n) AS orders, SUM(n) FILTER(WHERE bucket>=6) AS recentOrders, MAX(latest) AS latest, SUM(missing) AS missing,
      CASE WHEN TOTAL(missing) FILTER(WHERE bucket<6)=0 AND TOTAL(amount) FILTER(WHERE bucket<6)<=${Number.MAX_SAFE_INTEGER}
        THEN TOTAL(amount) FILTER(WHERE bucket<6) END AS previous,
      CASE WHEN TOTAL(missing) FILTER(WHERE bucket>=6)=0 AND TOTAL(amount) FILTER(WHERE bucket>=6)<=${Number.MAX_SAFE_INTEGER}
        THEN TOTAL(amount) FILTER(WHERE bucket>=6) END AS recent,
      json_group_object(bucket, CASE WHEN missing=0 AND amount<=${Number.MAX_SAFE_INTEGER} THEN amount END) AS weeks
    FROM byWeek GROUP BY customer
  ), actions AS (
    SELECT customer,COUNT(*) AS tasks,MIN(NULLIF(due,'')) AS nextDue FROM crm_account_records
    WHERE ${taskAccess} AND source='wholesale' AND mode='live' AND kind='task' AND complete=0 GROUP BY customer
  ), accounts AS MATERIALIZED (
    SELECT 'wholesale:'||p.external_id AS id,p.external_id,p.name,p.status,p.sort_name,v.latest,v.weeks,
      t.intervalDays,t.lateDays,COALESCE(t.lateDays>=MAX(2,CAST((t.intervalDays+3)/4 AS INTEGER)),0) AS reviewReorder,
      COALESCE(v.orders,0) AS orders, COALESCE(v.recentOrders,0) AS recentOrders, COALESCE(v.missing,0) AS missing,
      CASE WHEN v.customer IS NULL THEN 0 ELSE v.previous END AS previous,
      CASE WHEN v.customer IS NULL THEN 0 ELSE v.recent END AS recent,
      CASE WHEN ${taskAccess} THEN COALESCE(a.tasks,0) END AS tasks,a.nextDue,
      CASE WHEN v.customer IS NULL THEN 'inactive'
        WHEN v.previous IS NULL OR v.recent IS NULL THEN 'incomplete'
        WHEN v.previous=0 THEN 'baseline'
        WHEN v.recent*100<=v.previous*80 THEN 'risk'
        WHEN v.recent*100>=v.previous*115 THEN 'growing'
        ELSE 'steady' END AS segment
    ${crmView(env)}
    LEFT JOIN volumes v ON v.customer=p.external_id LEFT JOIN actions a ON a.customer=p.external_id
    LEFT JOIN timing t ON t.customer=p.external_id AND lower(p.status)='active' AND COALESCE(s.error,'')=''
      AND s.last_sync_at BETWEEN ? AND ?
    WHERE s.id='wholesale' AND s.mode='live' AND ${crmFeatureSQL("account.buying")}
      AND instr(p.sort_name,?)>0
  ), matches AS (
    SELECT * FROM accounts WHERE ${filter}
  ), sales AS (
    SELECT w.bucket, SUM(w.n) AS orders, SUM(w.missing) AS missing,
      CASE WHEN TOTAL(w.amount)<=${Number.MAX_SAFE_INTEGER} THEN CAST(TOTAL(w.amount) AS INTEGER) END AS priced
    FROM byWeek w WHERE w.customer IN (SELECT external_id FROM matches)
    GROUP BY w.bucket
  ), totals AS (
    SELECT COUNT(*) AS total, COUNT(*) FILTER(WHERE segment='risk') AS risk,
      COUNT(*) FILTER(WHERE segment='growing') AS growing,COUNT(*) FILTER(WHERE reviewReorder=1) AS reorder,
      COUNT(*) FILTER(WHERE segment='steady') AS steady,
      COUNT(*) FILTER(WHERE segment='incomplete') AS incomplete,
      COUNT(*) FILTER(WHERE segment='inactive') AS inactive,
      COUNT(*) FILTER(WHERE segment='baseline') AS baseline,
      CASE WHEN ${taskAccess} THEN COUNT(*) FILTER(WHERE tasks>0) END AS withTasks,
      (SELECT COUNT(*) FROM matches) AS filtered,
      (SELECT json_group_object(bucket,json_array(orders,missing,priced)) FROM sales) AS salesWeeks
    FROM accounts
  ), portion AS (
    SELECT * FROM matches ORDER BY ${rank} LIMIT ? OFFSET ?
  )
  SELECT totals.*, portion.*, s.last_sync_at AS syncedAt, s.error IS NOT NULL AND s.error<>'' AS syncError,
    s.active_generation AS generation
  FROM totals LEFT JOIN portion ON 1=1
    LEFT JOIN crm_sources s ON s.id='wholesale' AND s.mode='live' AND ${crmFeatureSQL("account.buying")}
  ORDER BY ${rank}`;
  const { results } = await env.DB.prepare(sql).bind(...bounds.slice(1, -1), ...londonOffsets(days, bounds),
    bounds[0], bounds[12], today, Date.parse(today)/86400000, bounds[12], bounds[0],
    now - directoryFreshFor, now, q.toLowerCase(),
    ...(filter === "segment=?" ? [segment] : []), pageSize, (Number(page) - 1) * pageSize)
    .all<TrendRow & { total: number; reorder: number; risk: number; growing: number; steady: number; incomplete: number; inactive: number;
      baseline: number; withTasks: number | null; filtered: number; salesWeeks: string; syncedAt: number | null; syncError: number; generation: number }>();
  const { total, risk, growing, steady, incomplete, inactive, baseline, withTasks, filtered, syncedAt, syncError, generation } = results[0];
  const timingReady = !syncError && syncedAt !== null && syncedAt <= now && syncedAt >= now - directoryFreshFor;
  const sales = JSON.parse(results[0].salesWeeks) as Record<string, [number,number,number|null]>;
  return {
    days, asOf: now, syncedAt, syncError: !!syncError, ready: !!generation, page: Number(page), pageSize, filtered, q, segment,
    sales: generation ? days.slice(0,-1).map((day, i) => {
      const [orders,missing,pricedPence] = sales[i] ?? [0,0,0];
      return { day, orders, missing, pricedPence };
    }) : [],
    counts: { all: total, risk, growing, steady, incomplete, inactive, baseline, tasks: withTasks, reorder: timingReady ? results[0].reorder : null },
    accounts: results.filter(row => row.id).map(({ id, name, status, segment, latest, previous, recent, orders, missing, tasks, nextDue, weeks,
      recentOrders, intervalDays, lateDays, reviewReorder }) => {
      const amounts = JSON.parse(weeks || "{}") as Record<string, number | null>;
      const timing = lateDays !== null && intervalDays !== null
        ? { intervalDays, expected: addDays(today, -lateDays), lateDays, review: !!reviewReorder } : null;
      return { id, name, status, segment, latest, previous, recent, orders, recentOrders, missing, tasks, nextDue, timing,
        weeks: Array.from({ length: 12 }, (_, i) => i in amounts ? amounts[i] : 0) };
    }),
  };
}
