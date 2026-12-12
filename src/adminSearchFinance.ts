import type { SearchHit, SearchOptions, SearchSource } from "./adminSearch";
import { allSearchWordsSql, searchWords } from "./adminSearchQuery";
import type { Env } from "./http";
import { HISTORY_FROZEN_CUSTOMER_REF } from "./quickbooks/historyRouting";
import { pendingPaymentEvidence } from "./quickbooks/paymentReceipts";
import { RECEIPT_STALE_AFTER } from "./quickbooks/paymentReceiptSync";

const limit = 12;
const liveCompany = `live AS MATERIALIZED (
  SELECT realm_id AS realm,generation,version FROM quickbooks_connections
  WHERE environment='production' AND status='connected' AND country='GB' AND currency='GBP'
    AND realm_id<>'' AND generation<>''
)`;
const identityDirectory = `directory AS MATERIALIZED (
  SELECT r.id,d.captured_at FROM live l JOIN qb_history_runs r ON r.realm=l.realm
    AND r.generation=l.generation AND r.connection_version=l.version
  JOIN qb_history_directory d ON d.run_id=r.id AND d.complete=1
  ORDER BY d.captured_at DESC,r.id DESC LIMIT 1
)`;
const nameScore = (field: string, words = "?5") => `CASE WHEN ${field}=?1 COLLATE NOCASE THEN 90
  WHEN ${field} LIKE ?2 ESCAPE '\\' THEN 70 WHEN instr(lower(${field}),lower(?1))>0 THEN 50
  WHEN json_array_length(${words})>1 AND ${allSearchWordsSql(field, words)} THEN 45 ELSE 0 END`;
const escaped = (q: string) => q.replace(/[\\%_]/g, "\\$&") + "%";
const safeAmount = (value: number | null, hidden: boolean) =>
  !hidden && Number.isSafeInteger(value) ? { amountPence: value! } : {};
const detail = (label: string, value: string | null) => value ? [{ label, value }] : [];
const checked = (at: number | null) => at && Number.isFinite(new Date(at).getTime()) ? new Date(at).toISOString() : null;
const registerLink = (view: string, data: Record<string, string>) =>
  `#payment-hub/${view}?${new URLSearchParams(data)}`;

const verifiedAliases = `verified_aliases AS MATERIALIZED (
  SELECT a.local_id,a.remote_id,a.display_name
  FROM live l JOIN qb_history_aliases a ON a.realm=l.realm AND a.generation=l.generation
  WHERE a.enabled=1 AND NOT EXISTS(
    SELECT 1 FROM wholesale_accounts wa WHERE wa.customer_id=a.local_id AND wa.approval_status<>'approved'
  )
)`;
const matchingBusinesses = `business_matches AS MATERIALIZED (
  SELECT c.id,c.data->>'$.business' AS name,
    MAX(${nameScore("c.data->>'$.business'")},${nameScore("c.data->>'$.quickbooksName'")},COALESCE(a.alias_score,0)) AS score,
    CASE WHEN ${nameScore("c.data->>'$.business'")}>0 THEN 'Business name'
      WHEN ${nameScore("c.data->>'$.quickbooksName'")}>0 THEN 'Saved QuickBooks name'
      ELSE 'Verified QuickBooks alias' END AS match_reason
  FROM wholesale_preview c
  LEFT JOIN (
    SELECT local_id,MAX(${nameScore("display_name")}) AS alias_score
    FROM verified_aliases GROUP BY local_id HAVING alias_score>0
  ) a ON a.local_id=c.id
  WHERE c.kind='customer' AND score>0 ORDER BY score DESC,c.id LIMIT 30
)`;

type InvoiceRow = {
  seq: number; invoice_number: string; business: string | null; issued: string; paid: number;
  live_link: number; amount: number | null; score: number; match_reason: string;
};
const invoiceGross = `CASE WHEN json_valid(data) THEN
  CASE WHEN json_type(data,'$.totals.grossPence')='integer' THEN data->>'$.totals.grossPence' END
END`;
async function searchInvoices(env: Env, q: string, hidden: boolean, _site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  const amount = options?.amountPence;
  const byAmount = options?.intent === "amount" || amount !== undefined;
  if (byAmount && (hidden || !Number.isSafeInteger(amount))) return [];
  const reference = options ? q : q.replace(/^invoice\s+/i, "");
  const byReference = options?.intent === "invoice" || reference !== q;
  const matches = byAmount ? `hits AS MATERIALIZED (
      SELECT seq,100 AS score,'Invoice total' AS reason FROM wholesale_invoices
      WHERE (${invoiceGross})=?1
      ORDER BY seq DESC LIMIT ${limit}
    )` : `${byReference ? "" : `${liveCompany}, ${verifiedAliases}, ${matchingBusinesses},`}
    invoice_matches AS MATERIALIZED (
      SELECT seq,100 AS score,'Invoice number' AS reason FROM wholesale_invoices WHERE invoice_number=?3 COLLATE NOCASE
      UNION ALL SELECT seq,70,'Invoice number starts with search' FROM (
        SELECT seq FROM wholesale_invoices WHERE invoice_number>=?3 COLLATE NOCASE AND invoice_number<?4 COLLATE NOCASE
        ORDER BY invoice_number COLLATE NOCASE LIMIT ${limit}
      )
      ${byReference ? "" : `UNION ALL SELECT i.value,b.score,b.match_reason FROM business_matches b
        JOIN json_each((SELECT json_group_array(seq) FROM (
          SELECT seq FROM wholesale_invoices WHERE customer_id=b.id ORDER BY seq DESC LIMIT ${limit}
        ))) i ON 1`}
    ), hits AS (
      SELECT seq,MAX(score) AS score,reason FROM invoice_matches GROUP BY seq ORDER BY score DESC,seq DESC LIMIT ${limit}
    )`;
  const { results } = await env.DB.prepare(`WITH ${matches}
    SELECT i.seq,i.invoice_number,COALESCE(NULLIF(c.data->>'$.business',''),i.data->>'$.billTo.name') AS business,
      i.data->>'$.invoiceDate' AS issued,i.paid,h.score,h.reason AS match_reason,
      EXISTS(SELECT 1 FROM quickbooks_exports e WHERE e.invoice_id=i.seq AND e.environment='production'
        AND e.state='linked') AS live_link,
      ${hidden ? 'NULL' : "i.data->>'$.totals.grossPence'"} AS amount
    FROM hits h JOIN wholesale_invoices i ON i.seq=h.seq
    LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=i.customer_id ORDER BY h.score DESC,i.seq DESC`)
    .bind(...(byAmount ? [amount!] : [q, escaped(q), reference, reference + "\uffff", ...(byReference ? [] : [searchWords(q)])])).all<InvoiceRow>();
  return results.map(row => ({
    kind: "invoice", id: String(row.seq), title: `Invoice ${row.invoice_number}`,
    subtitle: row.business || "Wholesale invoice", status: row.paid && !row.live_link ? "Paid locally" : "Issued",
    ...safeAmount(row.amount, hidden), route: registerLink("invoices", { invoice: String(row.seq) }),
    details: [...detail("Invoice date", row.issued), ...detail("Matched by", row.match_reason)], score: row.score,
  }));
}

const liveReceipts = `p.environment='production' AND p.realm_id=l.realm
  AND p.connection_generation=l.generation AND p.connection_version=l.version AND p.currency='GBP'`;
const confirmedLinks = `confirmed_links AS MATERIALIZED (
  SELECT a.local_id,a.remote_id FROM verified_aliases a
  UNION SELECT h.local_id,h.remote_id FROM live l JOIN qb_history_links h ON h.realm=l.realm AND h.generation=l.generation
    WHERE NOT EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=l.realm AND a.generation=l.generation AND a.remote_id=h.remote_id)
  UNION SELECT j.key,j.value FROM live l JOIN quickbooks_environment_mappings m ON m.environment='production' AND m.realm_id=l.realm
    JOIN json_each(m.data,'$.customerLinks') j WHERE j.type='text' AND NOT EXISTS(
      SELECT 1 FROM qb_history_aliases a WHERE a.realm=l.realm AND a.generation=l.generation
        AND a.remote_id=j.value AND (a.enabled=0 OR a.local_id<>j.key))
), unambiguous_links AS MATERIALIZED (
  SELECT v.local_id,v.remote_id FROM confirmed_links v CROSS JOIN live l
  JOIN wholesale_preview c ON c.kind='customer' AND c.id=v.local_id
  WHERE NOT EXISTS(SELECT 1 FROM confirmed_links x WHERE x.remote_id=v.remote_id AND x.local_id<>v.local_id)
    AND NOT EXISTS(SELECT 1 FROM wholesale_accounts wa WHERE wa.customer_id=v.local_id AND wa.approval_status<>'approved')
    AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=l.realm
      AND x.remote_customer_id<>'' AND x.remote_customer_id=v.remote_id AND x.customer_id<>v.local_id)
    AND NOT EXISTS(SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
      WHERE e.environment='production' AND e.realm_id=l.realm AND e.state='linked' AND e.remote_id<>''
        AND ${HISTORY_FROZEN_CUSTOMER_REF}=v.remote_id AND i.customer_id<>v.local_id)
)`;
type ReceiptRow = {
  payment_id: string; realm: string; customer_name: string; reference: string; txn_date: string;
  score: number; reason: string; status: string; amount: number | null; refreshed: number | null;
};
const receiptSyncJoin = `qb_payment_sync s ON s.environment='production' AND s.realm_id=l.realm
      AND s.connection_generation=l.generation AND s.connection_version=l.version AND s.phase='cdc'
      AND s.covered_through>=s.scan_started_at AND s.covered_through>0`;
const visibleReceiptAmount = `s.covered_through>=?4 AND NOT ${pendingPaymentEvidence}
        AND p.status IN ('available','applied') AND p.effect='cash' AND p.sync_token>=0 AND p.provider_updated_at>0`;

async function searchReceipts(env: Env, q: string, hidden: boolean, _site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  const amount = options?.amountPence;
  const byAmount = options?.intent === "amount" || amount !== undefined;
  if (byAmount && (hidden || !Number.isSafeInteger(amount))) return [];
  const reference = options ? q : q.replace(/^(?:payment|receipt)\s+/i, "");
  const byReference = options?.intent === "payment" || reference !== q;
  const matches = byAmount ? `hits AS MATERIALIZED (
      SELECT p.payment_id,100 AS score,'Payment total' AS reason
      FROM live l CROSS JOIN qb_payment_receipts p INDEXED BY qb_payment_receipts_amount
      JOIN ${receiptSyncJoin}
      WHERE ${liveReceipts} AND p.total_pence=?3 AND ${visibleReceiptAmount}
      ORDER BY p.txn_date DESC,p.payment_id DESC LIMIT ${limit}
    )` : `${byReference ? "" : `${verifiedAliases},${confirmedLinks},${matchingBusinesses},`}
    receipt_keys AS MATERIALIZED (
      SELECT p.payment_id,100 AS score,'QuickBooks payment ID' AS reason FROM live l CROSS JOIN qb_payment_receipts p
        WHERE ${liveReceipts} AND p.payment_id=?3
      ${hidden ? "" : `UNION ALL SELECT p.payment_id,100,'Payment reference'
        FROM live l CROSS JOIN qb_payment_receipts p WHERE ${liveReceipts}
          AND p.reference=?3 COLLATE NOCASE AND p.reference<>''
      `}
      ${byReference ? "" : `UNION ALL SELECT p.payment_id,${nameScore("p.customer_name")},'QuickBooks receipt name'
        FROM live l CROSS JOIN qb_payment_receipts p WHERE ${liveReceipts} AND ${nameScore("p.customer_name")}>0
      UNION ALL SELECT p.value,b.score,b.match_reason FROM live l CROSS JOIN business_matches b
        JOIN unambiguous_links v ON v.local_id=b.id
        JOIN json_each((SELECT json_group_array(payment_id) FROM (
          SELECT p.payment_id FROM qb_payment_receipts p WHERE ${liveReceipts} AND p.customer_id=v.remote_id
          ORDER BY p.txn_date DESC LIMIT ${limit}
        ))) p ON 1`}
    ), hits AS MATERIALIZED (
      SELECT payment_id,MAX(score) AS score,reason FROM receipt_keys GROUP BY payment_id ORDER BY score DESC,payment_id DESC LIMIT ${limit}
    )`;
  const { results } = await env.DB.prepare(`WITH ${liveCompany},${matches}
    SELECT p.payment_id,l.realm,p.customer_name,p.reference,p.txn_date,h.score,h.reason,s.covered_through AS refreshed,
      CASE WHEN s.covered_through IS NULL OR s.covered_through<?4 OR ${pendingPaymentEvidence} THEN 'Needs refresh'
        WHEN p.status='applied' THEN 'Recorded as applied'
        WHEN p.status IN ('void','deleted','review') THEN 'Review in QuickBooks'
        ELSE 'Recorded receipt' END AS status,
      ${hidden ? 'NULL' : `CASE WHEN ${visibleReceiptAmount} THEN p.total_pence END`} AS amount
    FROM hits h CROSS JOIN live l JOIN qb_payment_receipts p ON ${liveReceipts} AND p.payment_id=h.payment_id
    LEFT JOIN ${receiptSyncJoin}
    ORDER BY h.score DESC,p.txn_date DESC,p.payment_id DESC`)
    .bind(q, escaped(q), byAmount ? amount! : reference, Date.now() - RECEIPT_STALE_AFTER,
      ...(byAmount || byReference ? [] : [searchWords(q)])).all<ReceiptRow>();
  return results.map(row => ({
    kind: "payment", id: row.payment_id, title: `Payment ${row.payment_id}`,
    subtitle: ["QuickBooks Live", row.customer_name].filter(Boolean).join(" · "), status: row.status,
    ...safeAmount(row.amount, hidden),
    route: registerLink("payments", { payment: row.payment_id, realmId: row.realm, env: "production" }),
    details: [...detail("Payment date", row.txn_date), ...detail("Payment reference", hidden ? null : row.reference),
      ...detail("QuickBooks refreshed", checked(row.refreshed)), ...detail("Matched by", row.reason)], score: row.score,
  }));
}

type CustomerRow = { remote_id: string; display_name: string; qualified_name: string; company_name: string;
  realm: string; captured_at: number; local_id: string | null; score: number; alias: string | null };
async function searchQuickBooks(env: Env, q: string, _hidden: boolean, _site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (options?.intent === "amount" || options?.amountPence !== undefined) return [];
  const reference = options ? q : q.replace(/^quickbooks(?: customer)?\s+/i, "");
  const words = searchWords(reference);
  const { results } = await env.DB.prepare(`WITH ${liveCompany},${identityDirectory},${verifiedAliases},${confirmedLinks},
    candidates AS MATERIALIZED (
      SELECT i.remote_id,i.display_name,i.qualified_name,i.company_name,l.realm,d.captured_at,u.local_id,a.display_name AS alias,
        CASE WHEN i.remote_id=?3 THEN 100 ELSE MAX(${nameScore("i.display_name", "?4")},${nameScore("i.qualified_name", "?4")},
          ${nameScore("i.company_name", "?4")},${nameScore("a.display_name", "?4")}) END AS score
      FROM directory d CROSS JOIN qb_history_identities i ON i.run_id=d.id CROSS JOIN live l
      LEFT JOIN unambiguous_links u ON u.remote_id=i.remote_id
      LEFT JOIN verified_aliases a ON a.remote_id=i.remote_id
      WHERE i.eligible=1 AND score>0
        AND NOT EXISTS(SELECT 1 FROM qb_history_feed_events f WHERE f.realm=l.realm AND f.generation=l.generation
          AND f.entity='Customer' AND (f.entity_id=i.remote_id OR f.merged_id=i.remote_id)
          AND (f.state IN ('queued','capture') OR MAX(f.event_at,f.created_at)>d.captured_at))
        AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror m WHERE m.realm=l.realm AND m.generation=l.generation
          AND m.entity='Customer' AND m.remote_id=i.remote_id AND (m.pending=1 OR m.provider_at>d.captured_at))
        AND NOT EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=l.realm AND h.generation=l.generation
          AND h.entity='Customer' AND h.remote_id=i.remote_id)
      ORDER BY score DESC,i.remote_id LIMIT ${limit}
    )
    SELECT * FROM candidates ORDER BY score DESC,remote_id`)
    .bind(reference, escaped(reference), reference, words).all<CustomerRow>();
  return results.map(row => ({
    kind: "quickbooks", id: row.remote_id, title: row.qualified_name || row.display_name,
    subtitle: `QuickBooks Live · Customer ${row.remote_id}`, status: row.local_id ? "Linked customer" : "QuickBooks-only customer",
    route: row.local_id ? registerLink("invoices", { tool: "account", customer: row.local_id, branch: "all" })
      : registerLink("invoices", { tool: "settings", section: "mapping" }),
    details: [...detail("Company", row.company_name), ...detail("Directory refreshed", checked(row.captured_at)),
      ...detail("Matched by", row.score===100 ? "QuickBooks customer ID"
        : row.alias?.toLowerCase().includes(reference.toLowerCase()) ? "Verified QuickBooks alias" : "QuickBooks directory name")],
    score: row.score,
  }));
}

export const financeSearchSources: SearchSource[] = [
  { name: "Invoices", scopes: ["all", "money"], search: searchInvoices },
  { name: "Payments", scopes: ["all", "money"], search: searchReceipts },
  { name: "QuickBooks customers", scopes: ["all", "customers", "money"], search: searchQuickBooks },
];
