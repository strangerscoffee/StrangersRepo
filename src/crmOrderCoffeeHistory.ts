import type { Env } from "./http";
import { ukDay } from "./insightsMath";
import { midnight } from "./invoicing/billingData";
import { MAX_QUANTITY } from "../public/wholesale/limits.js";

type Totals = {
  documents: number; mappedDocuments: number; unmappedDocuments: number; partialDocuments: number;
  grams: number; bags: number;
};
type Product = { productId: string; name: string; grams: number; bags: number; documents: number; lastAt: number };
type Summary = Totals & {
  firstAt: number | null; lastAt: number | null; undatedDocuments: number; productCount: number;
  products: string; years: string;
};

const totals = `COUNT(*) AS documents,TOTAL(mapped) AS mappedDocuments,TOTAL(incomplete) AS unmappedDocuments,
  TOTAL(mapped AND incomplete) AS partialDocuments,TOTAL(grams) AS grams,TOTAL(bags) AS bags`;

// CRM buying patterns date a completed order by when it was placed, even if it
// shipped in a later year. Count the saved order once, regardless of invoices,
// tabs or imported accounting records. The caller checks CRM permissions.
export async function orderCoffeeHistory(env: Env, account: string | null, now: number, year?: number) {
  const args: (number | string)[] = [now, now];
  const scope = account === null ? "" : "AND json_extract(o.data,'$.customerId')=?";
  if (account !== null) args.push(account);
  let selected = "";
  if (year !== undefined) {
    if (!Number.isInteger(year) || year < 1000 || year > 9999) throw new RangeError("Choose a valid calendar year.");
    selected = `AND json_type(o.data,'$.createdAt')='integer' AND json_extract(o.data,'$.createdAt')>=?
      AND json_extract(o.data,'$.createdAt')<?`;
    args.push(midnight(year + "-01-01"), midnight(year + "-12-31") + 86400000);
  }
  // Keep the expansion and aggregation in D1. A left join retains empty or
  // unreadable orders for coverage. A partial order contributes its valid bags
  // to the mix and appears in both coverage counts, as in the reviewed history.
  const row = await env.DB.prepare(`WITH orders AS MATERIALIZED (
      SELECT o.id,CASE WHEN json_type(o.data,'$.createdAt')='integer' AND json_extract(o.data,'$.createdAt')>0
          THEN json_extract(o.data,'$.createdAt') END AS placed,
        CASE WHEN json_type(o.data,'$.lines')='array' THEN json_extract(o.data,'$.lines') ELSE '[]' END AS lines
      FROM wholesale_preview o
      JOIN wholesale_preview c ON c.kind='customer' AND c.id=json_extract(o.data,'$.customerId')
      WHERE o.kind='order' AND json_extract(o.data,'$.status')='Dispatched'
        AND json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL
        AND COALESCE(json_extract(o.data,'$.skipped'),0)=0
        AND COALESCE(json_extract(c.data,'$.hidePrices'),0)=0 AND json_extract(c.data,'$.deletedAt') IS NULL
        AND (json_type(o.data,'$.createdAt') IS NOT 'integer' OR json_extract(o.data,'$.createdAt')<=?)
        AND COALESCE(json_extract(o.data,'$.dispatchedAt'),0)<=?
        ${scope} ${selected}
    ), raw AS (
      SELECT o.id,o.placed,CASE WHEN j.type='object' THEN j.value ELSE '{}' END AS line
      FROM orders o LEFT JOIN json_each(o.lines) j WHERE o.placed IS NOT NULL
    ), decoded AS (
      SELECT id,placed,
        CASE WHEN json_type(line,'$.productId')='text' THEN NULLIF(trim(line->>'$.productId'),'') END AS product,
        CASE WHEN json_type(line,'$.title')='text' THEN NULLIF(trim(line->>'$.title'),'') END AS title,
        CASE WHEN json_type(line,'$.quantity')='integer' AND line->>'$.quantity' BETWEEN 1 AND ${MAX_QUANTITY}
          THEN line->>'$.quantity' END AS bags,
        CASE WHEN json_type(line,'$.grams')='integer' AND line->>'$.grams' BETWEEN 1 AND 100000 THEN line->>'$.grams'
          WHEN (line->>'$.grams') IS NULL OR (json_type(line,'$.grams')='integer' AND line->>'$.grams'=0)
            THEN CASE line->>'$.pack'
            WHEN 'quarter' THEN 250 WHEN 'half' THEN 500 WHEN 'kilo' THEN 1000 END END AS unit
      FROM raw
    ), items AS MATERIALIZED (
      SELECT id,placed,title,product,bags,bags*unit AS grams,
        product IS NOT NULL AND bags IS NOT NULL AND unit IS NOT NULL AS valid
      FROM decoded
    ), purchases AS MATERIALIZED (
      SELECT id,placed,MAX(valid) AS mapped,MAX(NOT valid) AS incomplete,
        TOTAL(grams) FILTER (WHERE valid) AS grams,TOTAL(bags) FILTER (WHERE valid) AS bags
      FROM items GROUP BY id
    ), annual AS (
      -- London is on GMT at New Year throughout Strangers' trading history.
      SELECT CAST(strftime('%Y',placed/1000,'unixepoch') AS INTEGER) AS year,${totals}
      FROM purchases GROUP BY year ORDER BY year
    ), coffees AS MATERIALIZED (
      SELECT product,COUNT(DISTINCT id) AS documents,TOTAL(grams) AS grams,TOTAL(bags) AS bags,MAX(placed) AS lastAt
      FROM items WHERE valid GROUP BY product
    ), top_coffees AS (
      SELECT * FROM coffees ORDER BY grams DESC,product LIMIT 20
    ), named AS (
      SELECT t.*,COALESCE(MAX(i.title),t.product) AS name FROM top_coffees t
      JOIN items i ON i.valid AND i.product=t.product AND i.placed=t.lastAt
      GROUP BY t.product ORDER BY t.grams DESC,t.product
    )
    SELECT MIN(placed) AS firstAt,MAX(placed) AS lastAt,${totals},
      (SELECT COUNT(*) FROM orders WHERE placed IS NULL) AS undatedDocuments,
      (SELECT COUNT(*) FROM coffees) AS productCount,
      (SELECT json_group_array(json_object('productId',product,'name',name,'grams',grams,'bags',bags,
        'documents',documents,'lastAt',lastAt)) FROM named) AS products,
      (SELECT json_group_array(json_object('year',year,'documents',documents,'mappedDocuments',mappedDocuments,
        'unmappedDocuments',unmappedDocuments,'partialDocuments',partialDocuments,'grams',grams,'bags',bags))
        FROM annual) AS years
    FROM purchases`).bind(...args).first<Summary>();
  if (!row) throw new Error("Could not read dispatched order totals.");
  const { firstAt, lastAt, products, years, ...summary } = row;
  return {
    ...summary, from: firstAt === null ? null : ukDay(firstAt), to: lastAt === null ? null : ukDay(lastAt),
    products: (JSON.parse(products) as Product[]).map(({ lastAt, ...product }) => ({ ...product, lastDay: ukDay(lastAt) })),
    years: JSON.parse(years) as (Totals & { year: number })[],
  };
}
