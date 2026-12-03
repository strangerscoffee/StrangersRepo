import { crmFeatureSQL } from "../crmFeatures";
import { invalid, type Env } from "../http";
import { isDay } from "../rota/util";
import { HISTORY_TYPES, type HistoryKind } from "./historyProvider";
import { HISTORY_ROUTING_CTE } from "./historyRouting";
import { publishedHistory, publishedHistoryPredicate } from "./historyState";

const limit = 25;
type Document = { ref: string; kind: HistoryKind; day: string; number: string; net: number | null; gross: number | null; balance: number | null };
type Item = { name: string; documents: number };
type Cursor = { run: string; day: string; kind: HistoryKind; ref: string };
type Summary = {
  documents: string; items: string;
  salesCount: number; creditCount: number; invoiceCount: number; knownBalanceCount: number;
  salesNet: number | null; salesGross: number | null; creditsNet: number | null; creditsGross: number | null;
  recordedBalance: number | null;
};

function cursorFrom(params: URLSearchParams): Cursor | null {
  const raw = params.get("before");
  if (params.getAll("before").length <= 1 && [...params.keys()].every(key => key === "before" || key === "branch")) {
    if (raw === null) return null;
    if (/^[A-Za-z0-9_-]{1,500}$/.test(raw)) {
      try {
        const value = JSON.parse(atob(raw.replaceAll("-", "+").replaceAll("_", "/")));
        if (typeof value?.run === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value.run) && isDay(value.day) &&
          HISTORY_TYPES.includes(value.kind) && typeof value.ref === "string" && /^\d{1,32}$/.test(value.ref)) return value;
      } catch { /* A malformed cursor is a bad request. */ }
    }
  }
  throw invalid("Choose a valid QuickBooks history page.");
}

export async function readCustomerQuickBooksHistory(env: Env, customer: string, params: URLSearchParams) {
  const cursor = cursorFrom(params);
  const run = await publishedHistory(env, "customers");
  if (!run || (cursor && cursor.run !== run.id)) return { history: null };
  const sales = "kind IN ('Invoice','SalesReceipt')";
  const credits = "kind IN ('CreditMemo','RefundReceipt')";
  const available = `${publishedHistoryPredicate("customers")} AND ${crmFeatureSQL("account.ledger")}
    AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='customer' AND id=?2)`;
  const row = await env.DB.prepare(`${HISTORY_ROUTING_CTE},
    customer_history AS MATERIALIZED (
      SELECT r.remote_id AS ref,r.kind,r.day,COALESCE(r.doc_number,'') AS number,r.net,r.gross,r.balance,r.lines
      FROM routed r
      WHERE r.local_id=?2 AND r.approved_owner=?2 AND r.disposition='matched' AND ${available}
        AND r.day BETWEEN ?6 AND ?7 AND r.kind IN ('Invoice','SalesReceipt','CreditMemo','RefundReceipt')
    ), history_page AS (
      SELECT ref,kind,day,number,net,gross,balance FROM customer_history
      WHERE ?3 IS NULL OR (day,kind,ref)<(?3,?4,?5) ORDER BY day DESC,kind DESC,ref DESC LIMIT ?8
    ), item_documents AS (
      SELECT DISTINCT h.kind,h.ref,CAST(json_extract(item.value,'$.item') AS TEXT) AS item_id
      FROM customer_history h JOIN json_each(h.lines) item
      WHERE h.kind IN ('Invoice','SalesReceipt') AND json_extract(item.value,'$.qty')>0 AND json_extract(item.value,'$.net')>=0
    ), mapped_items AS (
      SELECT item_id,MIN(name) AS name FROM quickbooks_product_items
      WHERE environment='production' AND realm_id=?9 GROUP BY item_id HAVING COUNT(*)=1
    ), item_page AS (
      SELECT m.name,COUNT(*) AS documents FROM item_documents d JOIN mapped_items m USING(item_id)
      WHERE trim(m.name)<>'' GROUP BY m.item_id ORDER BY documents DESC,m.name,m.item_id LIMIT 5
    )
    SELECT COUNT(*) FILTER (WHERE ${sales}) AS salesCount,COUNT(*) FILTER (WHERE ${credits}) AS creditCount,
      COUNT(*) FILTER (WHERE kind='Invoice') AS invoiceCount,COUNT(balance) FILTER (WHERE kind='Invoice') AS knownBalanceCount,
      CASE WHEN COUNT(net) FILTER (WHERE ${sales})=COUNT(*) FILTER (WHERE ${sales}) THEN COALESCE(SUM(net) FILTER (WHERE ${sales}),0) END AS salesNet,
      CASE WHEN COUNT(gross) FILTER (WHERE ${sales})=COUNT(*) FILTER (WHERE ${sales}) THEN COALESCE(SUM(gross) FILTER (WHERE ${sales}),0) END AS salesGross,
      CASE WHEN COUNT(net) FILTER (WHERE ${credits})=COUNT(*) FILTER (WHERE ${credits}) THEN COALESCE(SUM(net) FILTER (WHERE ${credits}),0) END AS creditsNet,
      CASE WHEN COUNT(gross) FILTER (WHERE ${credits})=COUNT(*) FILTER (WHERE ${credits}) THEN COALESCE(SUM(gross) FILTER (WHERE ${credits}),0) END AS creditsGross,
      CASE WHEN COUNT(balance) FILTER (WHERE kind='Invoice')>0 THEN COALESCE(SUM(balance) FILTER (WHERE kind='Invoice' AND balance>0),0) END AS recordedBalance,
      (SELECT json_group_array(json_object('ref',ref,'kind',kind,'day',day,'number',number,'net',net,'gross',gross,'balance',balance)) FROM history_page) AS documents,
      (SELECT json_group_array(json_object('name',name,'documents',documents)) FROM item_page) AS items
    FROM customer_history HAVING ${available}`)
    .bind(run.id, customer, cursor?.day ?? null, cursor?.kind ?? null, cursor?.ref ?? null, run.from_day, run.to_day, limit + 1, run.realm)
    .first<Summary>();
  if (!row) return { history: null };
  const { documents, items, ...summary } = row;
  const page: Document[] = JSON.parse(documents);
  const visible = page.slice(0, limit);
  const last = visible.at(-1);
  const next = page.length > limit && last
    ? btoa(JSON.stringify({ run: run.id, day: last.day, kind: last.kind, ref: last.ref })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") : null;
  return { history: { from: run.from_day, to: run.to_day, capturedAt: run.created_at, reviewedAt: run.published_at, summary, next,
    documents: visible.map(({ ref: _ref, ...document }) => document), items: JSON.parse(items) as Item[] } };
}
