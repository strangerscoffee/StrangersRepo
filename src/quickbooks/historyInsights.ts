import { ApiError, type Env, invalid, json } from "../http";
import { addDays } from "../insightsMath";
import { catalogue } from "../wholesaleCatalogue";
import { HISTORY_ROUTING_CTE } from "./historyRouting";
import { publishedHistory, publishedHistoryPredicate } from "./historyState";

type Published = NonNullable<Awaited<ReturnType<typeof publishedHistory>>>;
type Totals = { documents: number; netPence: number; grossPence: number };
type MonthRow = Totals & { month: string };
type DocumentRow = Totals & { month: string; kind: string };
type ProductRow = { productId: string; pack: string; bags: number; grams: number; netPence: number };
type Account = { id: string; name: string };
type Coverage = "full" | "partial" | "missing";

const zero = { documents: 0, netPence: 0, grossPence: 0 };
const accountId = /^[A-Za-z0-9:._-]{1,120}$/;
const pageSize = 45;
const unavailable = () => json({ accounting: null });
const missing = () => new ApiError(404, "not_found", "This account has no matched QuickBooks history.");
const yearOf = (date: string) => Number(date.slice(0, 4));
const yearStart = (year: number) => String(year).padStart(4, "0") + "-01-01";
const yearEnd = (year: number) => String(year).padStart(4, "0") + "-12-31";
const monthStart = (year: number, month: number) => String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-01";

function yearFor(params: URLSearchParams, run: Published) {
  const first = yearOf(run.from_day), last = yearOf(run.to_day);
  const selected = params.get("year");
  if (selected !== null) {
    if (!/^\d{4}$/.test(selected) || Number(selected) < first || Number(selected) > last) throw invalid("Choose a year in the reviewed QuickBooks period.");
    return Number(selected);
  }
  const latestComplete = run.to_day === yearEnd(last) ? last : last - 1;
  return run.from_day <= yearStart(latestComplete) ? latestComplete : last;
}

function reportingPeriod(run: Published, from: string, to: string, totals: Totals) {
  const coveredFrom = from < run.from_day ? run.from_day : from;
  const coveredTo = to > run.to_day ? run.to_day : to;
  const coverage: Coverage = coveredFrom > coveredTo ? "missing" :
    coveredFrom === from && coveredTo === to ? "full" : "partial";
  return {
    from, to, coverage,
    coveredFrom: coverage === "missing" ? null : coveredFrom,
    coveredTo: coverage === "missing" ? null : coveredTo,
    documents: coverage === "missing" ? null : totals.documents,
    netPence: coverage === "missing" ? null : totals.netPence,
    grossPence: coverage === "missing" ? null : totals.grossPence,
  };
}

function calendar(run: Published, year: number, grouped: Map<string, Totals>) {
  const totals = { ...zero };
  const months = Array.from({ length: 12 }, (_, index) => {
    const month = index + 1, from = monthStart(year, month);
    const to = addDays(month === 12 ? yearStart(year + 1) : monthStart(year, month + 1), -1);
    const amounts = grouped.get(from.slice(0, 7)) ?? zero;
    totals.documents += amounts.documents;
    totals.netPence += amounts.netPence;
    totals.grossPence += amounts.grossPence;
    return reportingPeriod(run, from, to, amounts);
  });
  return { year, ...reportingPeriod(run, yearStart(year), yearEnd(year), totals), months };
}

// Keep the publication check inside the statement that reads transactions. A
// closed review or changed connection cannot contribute an empty-looking series.
const reviewed = `${HISTORY_ROUTING_CTE},
  eligible AS (SELECT 1 WHERE ${publishedHistoryPredicate("insights")}),
  matched AS MATERIALIZED (
    SELECT local_id,day,kind,remote_id,net,gross FROM routed CROSS JOIN eligible
    WHERE disposition='matched' AND day BETWEEN ?2 AND ?3
  )`;
const businessName = "COALESCE(NULLIF(trim(json_extract(c.data,'$.business')),''),'Wholesale account')";

async function accountingAccounts(env: Env, run: Published, params: URLSearchParams) {
  const query = (params.get("q") ?? "").trim().toLowerCase();
  if (query.length > 120 || /[\u0000-\u001f\u007f]/.test(query)) throw invalid("Check the account search.");
  const result = await env.DB.prepare(`${reviewed},
    accounts AS (SELECT DISTINCT local_id FROM matched),
    page AS (SELECT c.id,${businessName} AS name FROM accounts a JOIN wholesale_preview c ON c.kind='customer' AND c.id=a.local_id
      WHERE length(c.id) BETWEEN 1 AND 120 AND c.id NOT GLOB '*[^A-Za-z0-9:._-]*'
        AND (?4='' OR instr(lower(${businessName}),?4)>0 OR instr(lower(c.id),?4)>0)
      ORDER BY lower(name),c.id LIMIT ?5)
    SELECT (SELECT json_group_array(json_object('id',id,'name',name)) FROM page) AS accounts FROM eligible`)
    .bind(run.id, run.from_day, run.to_day, query, pageSize + 1).first<{ accounts: string }>();
  if (!result) return unavailable();
  const accounts = JSON.parse(result.accounts) as Account[];
  return json({ accounts: accounts.slice(0, pageSize), more: accounts.length > pageSize });
}

export const historyCoffeeItems = (realm: "?4" | "?7") => `packs(pack,grams,suffix) AS (VALUES ('quarter',250,'250G'),('half',500,'500G'),('kilo',1000,'1KG')),
    unique_items AS (
      SELECT item_id,MIN(product_key) AS product_key,MIN(sku) AS sku FROM quickbooks_product_items
      WHERE environment='production' AND realm_id=${realm} GROUP BY item_id HAVING COUNT(*)=1
    ),
    exact_items AS (
      SELECT i.item_id,p.product_id,b.pack,b.grams FROM unique_items i
      JOIN wholesale_product_numbers p ON p.product_id=substr(i.product_key,1,instr(i.product_key,':')-1)
      JOIN packs b ON i.product_key=p.product_id||':'||b.pack AND i.sku='SC'||p.number||'-'||b.suffix
      WHERE NOT EXISTS (SELECT 1 FROM quickbooks_environment_mappings q WHERE q.environment='production' AND q.realm_id=${realm}
        AND (i.item_id=json_extract(q.data,'$.coffeeItemId') OR i.item_id=json_extract(q.data,'$.deliveryItemId')))
    )`;

async function accountingReport(env: Env, run: Published, params: URLSearchParams) {
  const year = yearFor(params, run), account = params.get("account");
  if (account !== null && !accountId.test(account)) throw invalid("Choose a wholesale account.");
  const result = await env.DB.prepare(`${reviewed},
    scoped AS MATERIALIZED (
      SELECT day,kind,remote_id,net,gross FROM matched WHERE day BETWEEN ?5 AND ?6 AND (?4 IS NULL OR local_id=?4)
    ),
    months AS (
      SELECT substr(day,1,7) AS month,COUNT(*) AS documents,SUM(net) AS netPence,SUM(gross) AS grossPence
      FROM scoped GROUP BY month
    ),
    document_totals AS (
      SELECT substr(day,1,7) AS month,kind,COUNT(*) AS documents,SUM(net) AS netPence,SUM(gross) AS grossPence
      FROM scoped WHERE day>=?8 GROUP BY month,kind
    ),
    accounts AS (
      SELECT c.id,${businessName} AS name FROM wholesale_preview c WHERE c.kind='customer' AND c.id=?4
        AND EXISTS (SELECT 1 FROM matched WHERE local_id=c.id)
    ),
    ${historyCoffeeItems("?7")},
    products AS (
      SELECT i.product_id AS productId,i.pack,SUM(json_extract(j.value,'$.qty')) AS bags,
        SUM(json_extract(j.value,'$.qty') * i.grams) AS grams,SUM(json_extract(j.value,'$.net')) AS netPence
      FROM scoped s JOIN qb_history_docs d ON d.run_id=?1 AND d.kind=s.kind AND d.remote_id=s.remote_id
      JOIN json_each(d.lines) j JOIN exact_items i ON i.item_id=json_extract(j.value,'$.item')
      WHERE s.day>=?8 AND json_type(j.value,'$.qty') IN ('integer','real')
      GROUP BY i.product_id,i.pack
    )
    SELECT
      (SELECT json_object('id',id,'name',name) FROM accounts) AS account,
      (SELECT json_group_array(json_object('month',month,'documents',documents,'netPence',netPence,'grossPence',grossPence)) FROM months) AS months,
      (SELECT json_group_array(json_object('month',month,'kind',kind,'documents',documents,'netPence',netPence,'grossPence',grossPence)) FROM document_totals) AS documentTotals,
      (SELECT json_group_array(json_object('productId',productId,'pack',pack,'bags',bags,'grams',grams,'netPence',netPence)) FROM products) AS products
    FROM eligible`).bind(run.id, run.from_day, run.to_day, account, yearStart(year - 1), yearEnd(year), run.realm, yearStart(year))
    .first<{ account: string | null; months: string; products: string; documentTotals: string }>();
  if (!result) return unavailable();
  if (account !== null && !result.account) throw missing();
  const grouped = new Map((JSON.parse(result.months) as MonthRow[]).map(row => [row.month, row]));
  const period = calendar(run, year, grouped), prior = calendar(run, year - 1, grouped);
  const mapped = JSON.parse(result.products) as ProductRow[];
  const names = mapped.length ? new Map((await catalogue(env, true)).map(p => [p.id, p.title || p.name])) : new Map<string, string>();
  const products = mapped.flatMap(row => {
    const name = names.get(row.productId);
    return name ? [{ ...row, name }] : [];
  }).sort((a, b) => b.netPence - a.netPence || a.name.localeCompare(b.name) || a.pack.localeCompare(b.pack));
  const changePence = period.coverage === "full" && prior.coverage === "full" ? period.netPence! - prior.netPence! : null;
  return json({ accounting: {
    reviewedFrom: run.from_day, reviewedTo: run.to_day, capturedAt: run.created_at, publishedAt: run.published_at,
    firstYear: yearOf(run.from_day), lastYear: yearOf(run.to_day),
    account: result.account ? JSON.parse(result.account) as Account : null,
    period, prior, changePence, products, documentTotals: JSON.parse(result.documentTotals) as DocumentRow[],
  } });
}

export async function handleHistoryInsights(req: Request, env: Env, view: "report" | "accounts") {
  const run = await publishedHistory(env, "insights");
  if (!run) return unavailable();
  const params = new URL(req.url).searchParams;
  return view === "accounts" ? accountingAccounts(env, run, params) : accountingReport(env, run, params);
}
