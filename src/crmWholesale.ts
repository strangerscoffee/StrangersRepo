import type { CrmOrder, CrmSourcePage } from "./crmTypes";
import { cleanEmail } from "./email/address";
import type { Env } from "./http";
import { ukDay } from "./insightsMath";
import { LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, UNCONFIRMED_BALANCE_SQL } from "./quickbooks/observations";

interface CustomerRow {
  id: string;
  name: string | null;
  email: string | null;
  status: string | null;
  approval: string | null;
  active: number | null;
}

interface OrderRow {
  customerId: string;
  reference: string;
  at: number;
  status: string;
  totalPence: number | null;
  orderCount: number;
  lastOrderAt: number | null;
}

interface InvoiceAmounts {
  customerId: string;
  paidPence: number | null;
  outstandingPence: number | null;
}

const RECENT_ORDERS = 10;
const MAX_PAGE = 100;

const orderPageSql = `WITH history AS (
  SELECT ids.value AS customerId,o.id AS reference,
    json_extract(o.data,'$.createdAt') AS at,
    json_extract(o.data,'$.status') AS status,
    CASE WHEN json_type(o.data,'$.totalPence')='integer' THEN json_extract(o.data,'$.totalPence')
      WHEN json_extract(o.data,'$.totalPence') IS NULL AND json_type(o.data,'$.pence')='integer'
        AND (json_extract(o.data,'$.deliveryPence') IS NULL OR json_type(o.data,'$.deliveryPence')='integer')
      THEN json_extract(o.data,'$.pence')+COALESCE(json_extract(o.data,'$.deliveryPence'),0) END AS totalPence,
    (json_extract(o.data,'$.status')<>'Cancelled' AND COALESCE(json_extract(o.data,'$.skipped'),0)=0
      AND (json_extract(o.data,'$.previousRunId') IS NULL OR COALESCE(json_extract(o.data,'$.dispatchDate'),'')<=?2)) AS counts
  FROM json_each(?1) ids CROSS JOIN wholesale_preview o
  WHERE o.kind='order' AND json_extract(o.data,'$.customerId')=ids.value
    AND json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL
    AND json_type(o.data,'$.createdAt')='integer' AND json_extract(o.data,'$.createdAt') BETWEEN 1 AND ?3
    AND json_extract(o.data,'$.status') IN ('New','Preparing','Ready','Dispatched','Cancelled')
), ranked AS (
  SELECT customerId,reference,at,status,totalPence,
    COUNT(*) FILTER (WHERE counts) OVER (PARTITION BY customerId) AS orderCount,
    MAX(at) FILTER (WHERE counts) OVER (PARTITION BY customerId) AS lastOrderAt,
    ROW_NUMBER() OVER (PARTITION BY customerId ORDER BY at DESC,reference) AS position
  FROM history
)
SELECT customerId,reference,at,status,totalPence,orderCount,lastOrderAt FROM ranked
WHERE position<=?4 ORDER BY customerId,position`;

// Invoices can cover several orders, including monthly and tab batches. Count each invoice once.
// An unresolved Live observation, or an externally issued invoice without balances, makes totals incomplete.
const invoiceAmountsSql = `WITH invoices AS (
  SELECT i.customer_id AS customerId,
    CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN NULL WHEN o.status='voided' THEN 0
      WHEN e.id IS NOT NULL THEN o.paid_pence WHEN i.paid=1 THEN json_extract(i.data,'$.totals.grossPence')
      ELSE 0 END AS paidPence,
    CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN NULL ELSE ${OUTSTANDING_BALANCE_SQL} END AS outstandingPence
  FROM json_each(?1) ids CROSS JOIN wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
  WHERE i.customer_id=ids.value
), externallyInvoiced AS (
  SELECT DISTINCT m.customer_id AS customerId FROM wholesale_invoiced_elsewhere m
  WHERE m.environment='production' AND m.customer_id IN (SELECT value FROM json_each(?1))
)
SELECT i.customerId,
  CASE WHEN m.customerId IS NULL AND COUNT(i.paidPence)=COUNT(*) THEN SUM(i.paidPence) END AS paidPence,
  CASE WHEN m.customerId IS NULL AND COUNT(i.outstandingPence)=COUNT(*) THEN SUM(i.outstandingPence) END AS outstandingPence
FROM invoices i LEFT JOIN externallyInvoiced m ON m.customerId=i.customerId
GROUP BY i.customerId,m.customerId`;

function customerStatus(row: CustomerRow) {
  if (row.approval === "pending") return "Pending approval";
  if (row.approval === "rejected") return "Rejected";
  if (row.status === "On hold") return row.status;
  if (row.approval === "approved" && row.active === 0) return "Portal disabled";
  return row.status === "Active" ? row.status : "Unknown";
}

const money = (value: number | null | undefined) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

export async function readWholesaleCrmPage(env: Env, after: string | null, limit: number): Promise<CrmSourcePage> {
  const pageSize = Math.min(MAX_PAGE, Math.max(1, Math.trunc(limit) || 1));
  const { results } = await env.DB.prepare(`SELECT c.id,
    CASE WHEN json_type(c.data,'$.business')='text' THEN json_extract(c.data,'$.business') END AS name,
    json_extract(c.data,'$.email') AS email,json_extract(c.data,'$.status') AS status,
    a.approval_status AS approval,a.active
    FROM wholesale_preview c LEFT JOIN wholesale_accounts a ON a.customer_id=c.id
    WHERE c.kind='customer' AND c.id>? ORDER BY c.id LIMIT ?`).bind(after ?? "", pageSize + 1).all<CustomerRow>();
  const rows = results.slice(0, pageSize);
  if (!rows.length) return { profiles: [], nextCursor: null };

  const customerIds = JSON.stringify(rows.map(({ id }) => id));
  const now = Date.now();
  const [orderPage, accounting] = await Promise.all([
    env.DB.prepare(orderPageSql).bind(customerIds, ukDay(now), now, RECENT_ORDERS).all<OrderRow>(),
    env.DB.prepare(invoiceAmountsSql).bind(customerIds).all<InvoiceAmounts>(),
  ]);
  const orderStats = new Map<string, { orderCount: number; lastOrderAt: number | null; orders: CrmOrder[] }>();
  for (const row of orderPage.results) {
    const account = orderStats.get(row.customerId) ?? { orderCount: row.orderCount, lastOrderAt: row.lastOrderAt, orders: [] };
    account.orders.push({ reference: row.reference, at: row.at, status: row.status, totalPence: money(row.totalPence),
      test: false, payment: "unverified", netPaidPence: null });
    orderStats.set(row.customerId, account);
  }
  const invoiceStats = new Map(accounting.results.map((row) => [row.customerId, row]));
  return {
    profiles: rows.map((row) => {
      const orders = orderStats.get(row.id);
      const invoice = invoiceStats.get(row.id);
      return { externalId: row.id, name: row.name?.trim() || "Wholesale account", email: cleanEmail(row.email) || null,
        status: customerStatus(row), orderCount: orders?.orderCount ?? 0, lastOrderAt: orders?.lastOrderAt ?? null,
        netPaidPence: money(invoice?.paidPence), outstandingPence: money(invoice?.outstandingPence), orders: orders?.orders ?? [] };
    }),
    nextCursor: results.length > pageSize ? rows[rows.length - 1].id : null,
  };
}
