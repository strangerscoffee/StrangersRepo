import { crmFeatureSQL, requireCrmFeatures } from "./crmFeatures";
import { crmView } from "./crmScope";
import { invalid, type Env } from "./http";
import { ukDay } from "./insightsMath";
import { addDays } from "./rota/util";
import { endOfLondonDay } from "./rota/weekReview";

const pageSize = 25;
const segments = ["all", "risk", "growing", "steady", "baseline", "inactive", "incomplete", "tasks"];

// Compare complete trading days. Computing the boundaries here keeps both clock changes
// out of SQLite and gives every account the same twelve buckets, including quiet weeks.
export function intelligenceWindow(now: number) {
  const today = ukDay(now);
  const days = Array.from({ length: 13 }, (_, i) => addDays(today, 7 * (i - 12)));
  return { today, days, bounds: days.map(day => endOfLondonDay(addDays(day, -1))) };
}

interface TrendRow {
  id: string; name: string; status: string; segment: string; latest: number | null;
  previous: number | null; recent: number | null; orders: number; missing: number;
  tasks: number | null; nextDue: string | null; weeks: string | null;
}

export async function customerIntelligence(env: Env, params: URLSearchParams, now = Date.now()) {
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
  const filter = segment === "all" ? "1" : segment === "tasks" ? "tasks>0" : "segment=?";
  const week = bounds.slice(1, -1).map((_, i) => `WHEN o.created_at<? THEN ${i}`).join(" ");
  // Group order records once, independent of the ten-row CRM history preview. Never
  // join tasks to individual orders: multiple open tasks must not multiply turnover.
  const rank = `CASE segment WHEN 'risk' THEN 0 WHEN 'growing' THEN 1 WHEN 'steady' THEN 2
    WHEN 'baseline' THEN 3 WHEN 'incomplete' THEN 4 ELSE 5 END, ABS(previous-recent) DESC, sort_name, id`;
  // Reuse the date-bounded facts for both the account rows and the sales
  // curve. Aggregate across matching accounts before paginating the table.
  const sql = `WITH weekly AS MATERIALIZED (
    SELECT o.customer,
      CASE ${week} ELSE 11 END AS bucket, MAX(o.created_at) AS latest,
      COUNT(*) AS n, COUNT(*)-COUNT(o.total_pence) AS missing, TOTAL(o.total_pence) AS amount
    FROM crm_order_facts o WHERE o.status='Dispatched' AND o.skipped=0
      AND o.created_at>=? AND o.created_at<? AND o.due<=?
    GROUP BY 1,2
  ), volumes AS (
    SELECT customer, SUM(n) AS orders, MAX(latest) AS latest, SUM(missing) AS missing,
      CASE WHEN TOTAL(missing) FILTER(WHERE bucket<6)=0 AND TOTAL(amount) FILTER(WHERE bucket<6)<=${Number.MAX_SAFE_INTEGER}
        THEN TOTAL(amount) FILTER(WHERE bucket<6) END AS previous,
      CASE WHEN TOTAL(missing) FILTER(WHERE bucket>=6)=0 AND TOTAL(amount) FILTER(WHERE bucket>=6)<=${Number.MAX_SAFE_INTEGER}
        THEN TOTAL(amount) FILTER(WHERE bucket>=6) END AS recent,
      json_group_object(bucket, CASE WHEN missing=0 AND amount<=${Number.MAX_SAFE_INTEGER} THEN amount END) AS weeks
    FROM weekly GROUP BY customer
  ), actions AS (
    SELECT customer,COUNT(*) AS tasks,MIN(NULLIF(due,'')) AS nextDue FROM crm_account_records
    WHERE ${taskAccess} AND source='wholesale' AND mode='live' AND kind='task' AND complete=0 GROUP BY customer
  ), accounts AS MATERIALIZED (
    SELECT 'wholesale:'||p.external_id AS id,p.external_id,p.name,p.status,p.sort_name,v.latest,v.weeks,
      COALESCE(v.orders,0) AS orders, COALESCE(v.missing,0) AS missing,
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
    WHERE s.id='wholesale' AND s.mode='live' AND ${crmFeatureSQL("account.buying")}
      AND instr(p.sort_name,?)>0
  ), matches AS (
    SELECT * FROM accounts WHERE ${filter}
  ), sales AS (
    SELECT w.bucket, SUM(w.n) AS orders, SUM(w.missing) AS missing,
      CASE WHEN TOTAL(w.amount)<=${Number.MAX_SAFE_INTEGER} THEN CAST(TOTAL(w.amount) AS INTEGER) END AS priced
    FROM weekly w WHERE w.customer IN (SELECT external_id FROM matches)
    GROUP BY w.bucket
  ), totals AS (
    SELECT COUNT(*) AS total, COUNT(*) FILTER(WHERE segment='risk') AS risk,
      COUNT(*) FILTER(WHERE segment='growing') AS growing,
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
  const { results } = await env.DB.prepare(sql).bind(...bounds.slice(1, -1), bounds[0], bounds[12], today, q.toLowerCase(),
    ...(filter === "segment=?" ? [segment] : []), pageSize, (Number(page) - 1) * pageSize)
    .all<TrendRow & { total: number; risk: number; growing: number; steady: number; incomplete: number; inactive: number;
      baseline: number; withTasks: number | null; filtered: number; salesWeeks: string; syncedAt: number | null; syncError: number; generation: number }>();
  const { total, risk, growing, steady, incomplete, inactive, baseline, withTasks, filtered, syncedAt, syncError, generation } = results[0];
  const sales = JSON.parse(results[0].salesWeeks) as Record<string, [number,number,number|null]>;
  return {
    days, asOf: now, syncedAt, syncError: !!syncError, ready: !!generation, page: Number(page), pageSize, filtered, q, segment,
    sales: generation ? days.slice(0,-1).map((day, i) => {
      const [orders,missing,pricedPence] = sales[i] ?? [0,0,0];
      return { day, orders, missing, pricedPence };
    }) : [],
    counts: { all: total, risk, growing, steady, incomplete, inactive, baseline, tasks: withTasks },
    accounts: results.filter(row => row.id).map(({ id, name, status, segment, latest, previous, recent, orders, missing, tasks, nextDue, weeks }) => {
      const amounts = JSON.parse(weeks || "{}") as Record<string, number | null>;
      return { id, name, status, segment, latest, previous, recent, orders, missing, tasks, nextDue,
        weeks: Array.from({ length: 12 }, (_, i) => i in amounts ? amounts[i] : 0) };
    }),
  };
}
