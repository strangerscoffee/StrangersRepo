import type { Env } from "../http";
import { products as originals } from "../wholesale/catalogue.js";
import { HISTORY_MAX_PENCE } from "./historyProvider";
import { historyCoffeeItems } from "./historyInsights";
import { HISTORY_ROUTING_CTE } from "./historyRouting";
import { publishedHistory, publishedHistoryPredicate } from "./historyState";
import { internalShopCustomer } from "./internalShopPayments";

type Amounts = { documents: number; bags: number; grams: number; netPence: number };
type Product = Amounts & { productId: string; name: string | null; lastDay: string };
type Year = Amounts & { year: number; mappedDocuments: number; unmappedDocuments: number; partialDocuments: number };
type Summary = Omit<Year, "year"> & { productCount: number; adjustments: number; products: string; years: string };

const limit = 20;
const originalNames = new Map(originals.map(coffee => [coffee.id, coffee.title || coffee.name]));

// Line values are before invoice-level discounts. No payment amount, website
// order or name-based CSV mapping enters the product mix. The caller checks
// CRM permissions. The publication and ownership checks here also apply to
// direct calls and must hold at the point we read the lines.
export async function coffeeHistoryInsights(env: Env, account: string | null, year?: number) {
  if (account !== null && !/^[A-Za-z0-9:._-]{1,120}$/.test(account)) return null;
  const run = await publishedHistory(env, "insights");
  if (!run) return null;
  if (year !== undefined && (!Number.isInteger(year) || year < 1000 || year > 9999)) return null;
  const from = year !== undefined && year + "-01-01" > run.from_day ? year + "-01-01" : run.from_day;
  const to = year !== undefined && year + "-12-31" < run.to_day ? year + "-12-31" : run.to_day;
  if (from > to) return null;

  // A published match requires approved_owner = local_id. Narrow by the indexed
  // approved owner when scoped, then require the current routing decision too.
  const scope = account === null ? "CROSS JOIN routed d ON d.run_id=?1 AND ?2 IS NULL" : `
    CROSS JOIN qb_history_docs assigned INDEXED BY qb_history_reviewed_owner
      ON assigned.run_id=?1 AND assigned.approved_owner=?2 AND assigned.day BETWEEN ?3 AND ?5
    CROSS JOIN routed d ON d.run_id=assigned.run_id AND d.kind=assigned.kind AND d.remote_id=assigned.remote_id`;
  const totals = `COUNT(*) AS documents,TOTAL(mapped) AS mappedDocuments,TOTAL(incomplete) AS unmappedDocuments,
    TOTAL(mapped AND incomplete) AS partialDocuments,
    ROUND(TOTAL(bags),6) AS bags,ROUND(TOTAL(grams),6) AS grams,TOTAL(netPence) AS netPence`;
  const row = await env.DB.prepare(`${HISTORY_ROUTING_CTE},
    eligible AS MATERIALIZED (
      SELECT 1 WHERE ${publishedHistoryPredicate("insights")}
    ), ${historyCoffeeItems("?4")},
    scoped AS MATERIALIZED (
      SELECT d.kind,d.remote_id,d.day
      FROM eligible ${scope}
      JOIN wholesale_preview c ON c.kind='customer' AND c.id=d.approved_owner
      WHERE d.disposition='matched'
        AND d.day BETWEEN ?3 AND ?5 AND COALESCE(c.data->>'$.hidePrices',0)=0 AND c.data->>'$.deletedAt' IS NULL
        AND NOT ${internalShopCustomer("'production'", "?4", "d.customer_ref")}
        AND (d.kind IN ('CreditMemo','RefundReceipt') OR d.net>0)
    ), sales_lines AS (
      SELECT s.kind||':'||s.remote_id AS doc,s.day,CASE WHEN j.type='object' THEN j.value ELSE '{}' END AS line
      FROM scoped s CROSS JOIN qb_history_docs d ON d.run_id=?1 AND d.kind=s.kind AND d.remote_id=s.remote_id
      LEFT JOIN json_each(d.lines) j
      WHERE s.kind IN ('Invoice','SalesReceipt')
    ), items AS MATERIALIZED (
      SELECT doc,day,i.product_id,
        CASE WHEN i.product_id IS NOT NULL THEN line->>'$.qty' END AS bags,
        (line->>'$.qty')*i.grams AS grams,
        CASE WHEN i.product_id IS NOT NULL THEN line->>'$.net' END AS netPence,
        CASE WHEN i.product_id IS NOT NULL OR (json_type(line,'$.net')='integer' AND (line->>'$.net') BETWEEN -${HISTORY_MAX_PENCE} AND 0) THEN 0
          WHEN line->>'$.item'=(SELECT data->>'$.deliveryItemId' FROM quickbooks_environment_mappings
            WHERE environment='production' AND realm_id=?4) THEN 0 ELSE 1 END AS incomplete
      FROM sales_lines
      LEFT JOIN exact_items i ON i.item_id=line->>'$.item' AND json_type(line,'$.item')='text'
        AND json_type(line,'$.qty') IN ('integer','real')
        AND line->>'$.qty' BETWEEN 0.000001 AND 999999999.999999 AND ROUND(line->>'$.qty',6)=line->>'$.qty'
        AND json_type(line,'$.net')='integer' AND line->>'$.net' BETWEEN 1 AND ${HISTORY_MAX_PENCE}
    ), purchases AS MATERIALIZED (
      SELECT doc,day,MAX(product_id IS NOT NULL) AS mapped,MAX(incomplete) OR COUNT(product_id)=0 AS incomplete,
        TOTAL(bags) AS bags,TOTAL(grams) AS grams,TOTAL(netPence) AS netPence
      FROM items GROUP BY doc
    ), annual AS (
      SELECT CAST(substr(day,1,4) AS INTEGER) AS year,${totals} FROM purchases GROUP BY year ORDER BY year
    ), coffees AS MATERIALIZED (
      SELECT product_id,COUNT(DISTINCT doc) AS documents,ROUND(TOTAL(bags),6) AS bags,
        ROUND(TOTAL(grams),6) AS grams,TOTAL(netPence) AS netPence,MAX(day) AS lastDay
      FROM items WHERE product_id IS NOT NULL GROUP BY product_id
    ), top_coffees AS (
      SELECT f.*,COALESCE(NULLIF(c.data->>'$.product.title',''),c.data->>'$.product.name') AS name
      FROM coffees f LEFT JOIN wholesale_preview c ON c.kind='catalogue' AND c.id=f.product_id
      ORDER BY f.grams DESC,f.netPence DESC,f.product_id LIMIT ${limit}
    )
    SELECT summary.*,
      (SELECT COUNT(*) FROM scoped WHERE kind IN ('CreditMemo','RefundReceipt')) AS adjustments,
      (SELECT COUNT(*) FROM coffees) AS productCount,
      (SELECT json_group_array(json_object('productId',product_id,'name',name,'grams',grams,'bags',bags,
        'netPence',netPence,'documents',documents,'lastDay',lastDay)) FROM top_coffees) AS products,
      (SELECT json_group_array(json_object('year',year,'documents',documents,'mappedDocuments',mappedDocuments,
        'unmappedDocuments',unmappedDocuments,'partialDocuments',partialDocuments,'grams',grams,'bags',bags,
        'netPence',netPence)) FROM annual) AS years
    FROM eligible CROSS JOIN (SELECT ${totals} FROM purchases) summary`)
    .bind(run.id, account, from, run.realm, to).first<Summary>();
  if (!row || !Number.isSafeInteger(row.netPence) || !Number.isFinite(row.grams) || row.grams > Number.MAX_SAFE_INTEGER) return null;
  const { products, years, ...summary } = row;
  return {
    from, to, reviewedFrom: run.from_day, reviewedTo: run.to_day, publishedAt: run.published_at, ...summary,
    products: (JSON.parse(products) as Product[]).map(product => ({
      ...product, name: product.name || originalNames.get(product.productId) || product.productId,
    })),
    years: JSON.parse(years) as Year[],
  };
}
