import type { SearchHit, SearchOptions, SearchSource } from "./adminSearch";
import { allSearchWordsSql, searchWords, validSearchTotals } from "./adminSearchQuery";
import type { Env } from "./http";
import { ukDay } from "./insightsMath";
import { confirmedLinks, currentIdentity, identityDirectory, liveCompany, liveReceipts, verifiedAliases } from "./quickbooks/customerSearch";
import { INVOICE_WORK_REVIEW_SQL, LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, PAYMENT_DUE_SQL, UNCONFIRMED_BALANCE_SQL } from "./quickbooks/observations";
import { pendingPaymentEvidence, recordedNonCashReceipt } from "./quickbooks/paymentReceipts";
import { RECEIPT_STALE_AFTER } from "./quickbooks/paymentReceiptSync";

// Only the server's expanded result window may raise these SQL limits.
const searchLimit = (options?: SearchOptions) => options?.resultLimit === 31 ? 31 : options?.resultLimit === 9 ? 9 : 12;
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

const matchingBusinesses = (filtered = false) => `business_matches AS MATERIALIZED (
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
  WHERE c.kind='customer' AND score>0 ${filtered ? "" : "ORDER BY score DESC,c.id LIMIT 31"}
)`;

const hasAmount = (options?: SearchOptions) => options?.amountPence !== undefined ||
  options?.minPence !== undefined || options?.maxPence !== undefined;
const hasFilters = (options?: SearchOptions) => hasAmount(options) || !!(options?.dateFrom || options?.dateTo || options?.status);
function blockAmount(options: SearchOptions | undefined, hidden: boolean) {
  if (!options || !hasAmount(options)) return options?.intent === "amount";
  return hidden || !validSearchTotals(options);
}
const numericReference = /^(?:inv[- ]?)?\d+$/i;
// A clear identifier plus a name must match the same register row. Bare
// numbers in ordinary name searches (e.g. "Studio 54") remain part of the name.
function financeLookup(q: string, kind: "invoice" | "payment", options?: SearchOptions) {
  const prefix = kind === "invoice" ? /^invoice\s+/i : /^(?:payment|receipt)\s+/i;
  const text = options ? q : q.replace(prefix, "");
  const labelled = options?.intent === kind && !options.named || text !== q;
  const parts = text.split(/\s+/);
  const references = parts.filter(part => /^#[a-z0-9][a-z0-9./_-]*$/i.test(part) ||
    kind === "invoice" && /^inv-\d+$/i.test(part) ||
    labelled && /^(?=[^ ]*\d)[a-z0-9][a-z0-9./_-]{2,}$/i.test(part));
  if (references.length === 1 && parts.length === 1 && text.startsWith("#")) {
    return { name: text, reference: text.slice(1), both: false, byReference: true };
  }
  if (references.length === 1 && parts.length > 1) {
    const name = parts.filter(part => part !== references[0]).join(" ");
    if (/\p{L}/u.test(name)) return { name, reference: references[0].replace(/^#/, ""), both: true, byReference: false };
  }
  const byReference = labelled && (!hasFilters(options) || numericReference.test(text));
  return { name: text, reference: text, both: false, byReference };
}
type FinanceLookup = ReturnType<typeof financeLookup>;
type Parameter = number | string;
function amountTerms(field: string, options: SearchOptions, params: Parameter[]) {
  if (!hasAmount(options)) return [];
  if (options.amountPence !== undefined) return [`${field}=?${params.push(options.amountPence)}`];
  // Keep malformed or unsafe legacy totals out of one-sided ranges as well.
  const lower = params.push(options.minPence ?? 0);
  const upper = params.push(options.maxPence ?? Number.MAX_SAFE_INTEGER);
  return [`${field} BETWEEN ?${lower} AND ?${upper}`, `typeof(${field})='integer'`];
}
function dateTerms(field: string, options: SearchOptions, params: Parameter[]) {
  const terms = [];
  if (options.dateFrom) terms.push(`${field}>=?${params.push(options.dateFrom)}`);
  if (options.dateTo) terms.push(`${field}<>'' AND ${field}<=?${params.push(options.dateTo)}`);
  return terms;
}
function matchEvidence(reason: string, options: SearchOptions | undefined, kind: string) {
  return [reason, hasAmount(options) && kind + (options?.amountPence !== undefined ? " total" : " total range"),
    (options?.dateFrom || options?.dateTo) && kind + " date", options?.status && kind + " status"].filter(Boolean).join(" · ");
}

type InvoiceRow = {
  seq: number; invoice_number: string; business: string | null; issued: string; paid: number;
  live_link: number; amount: number | null; score: number; match_reason: string;
};
const invoiceGross = `CASE WHEN json_valid(i.data) THEN
  CASE WHEN json_type(i.data,'$.totals.grossPence')='integer' THEN i.data->>'$.totals.grossPence' END
END`;
// Constrain the register before taking any top matches. The right invoice might
// be months older than the first page of records for the same customer or total.
function filteredInvoices({ name, byReference, both }: FinanceLookup, options: SearchOptions, params: Parameter[]) {
  const terms = ["json_valid(i.data)", ...dateTerms("i.data->>'$.invoiceDate'", options, params),
    ...amountTerms(`(${invoiceGross})`, options, params)];
  // Use the invoice register's Live accounting evidence, including its review
  // and missing-observation rules. A local paid flag cannot settle a Live link.
  switch (options.status) {
    case "overdue":
      terms.push(`${PAYMENT_DUE_SQL}<?${params.push(ukDay(Date.now()))}`, OUTSTANDING_BALANCE_SQL + ">0");
      break;
    case "open": terms.push(OUTSTANDING_BALANCE_SQL + ">0"); break;
    case "settled": terms.push(OUTSTANDING_BALANCE_SQL + "=0", `NOT ${UNCONFIRMED_BALANCE_SQL}`, `NOT ${INVOICE_WORK_REVIEW_SQL}`); break;
    case "review": terms.push(INVOICE_WORK_REVIEW_SQL); break;
    case undefined: break;
    default: return null;
  }
  const prefix = "i.invoice_number>=?3 COLLATE NOCASE AND i.invoice_number<?4 COLLATE NOCASE";
  const names = !!name && !byReference;
  if (both) terms.push("i.invoice_number=?3 COLLATE NOCASE AND b.id IS NOT NULL");
  else if (name) terms.push(names ? `((${prefix}) OR b.id IS NOT NULL)` : prefix);
  return `${names ? `${liveCompany},${confirmedLinks},${verifiedAliases},${matchingBusinesses(true)},` : ""}
    hits AS MATERIALIZED (
      SELECT i.seq,${both ? "100 AS score,'Invoice number · '||b.match_reason AS reason"
        : names ? `CASE WHEN i.invoice_number=?3 COLLATE NOCASE THEN 100 WHEN ${prefix} THEN 70 ELSE b.score END AS score,
        CASE WHEN ${prefix} THEN 'Invoice number' ELSE b.match_reason END AS reason`
        : byReference ? "CASE WHEN i.invoice_number=?3 COLLATE NOCASE THEN 100 ELSE 70 END AS score,'Invoice number' AS reason"
        : `${options.amountPence !== undefined ? 100 : 70} AS score,'' AS reason`}
      FROM wholesale_invoices i ${options.status ? LIVE_ACCOUNTING_JOIN : ""}
      ${names ? "LEFT JOIN business_matches b ON b.id=i.customer_id" : ""}
      WHERE ${terms.join(" AND ")}
      ORDER BY ${name ? "score DESC," : ""}i.seq DESC LIMIT ${searchLimit(options)}
    )`;
}
async function searchInvoices(env: Env, q: string, hidden: boolean, _site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (blockAmount(options,hidden)) return [];
  if (options?.amountPence !== undefined && /^£\s*[\d,.]+$/.test(q)) q = "";
  const filters = hasFilters(options);
  if (!q && !filters) return [];
  const limit = searchLimit(options);
  const lookup = financeLookup(q, "invoice", options);
  const { name, reference, byReference, both } = lookup;
  const params: Parameter[] = name ? [name, escaped(name), reference, reference + "\uffff", ...(byReference ? [] : [searchWords(name)])] : [];
  const matches = filters || both ? filteredInvoices(lookup, options ?? { intent:null }, params)
    : `${byReference ? "" : `${liveCompany}, ${confirmedLinks}, ${verifiedAliases}, ${matchingBusinesses()},`}
    invoice_matches AS MATERIALIZED (
      SELECT seq,100 AS score,'Invoice number' AS reason FROM wholesale_invoices WHERE invoice_number=?3 COLLATE NOCASE
      UNION ALL SELECT seq,70,'Invoice number starts with search' FROM (
        SELECT seq FROM wholesale_invoices WHERE invoice_number>=?3 COLLATE NOCASE AND invoice_number<?4 COLLATE NOCASE
        ORDER BY seq DESC LIMIT ${limit}
      )
      ${byReference ? "" : `UNION ALL SELECT i.value,b.score,b.match_reason FROM business_matches b
        JOIN json_each((SELECT json_group_array(seq) FROM (
          SELECT seq FROM wholesale_invoices WHERE customer_id=b.id ORDER BY seq DESC LIMIT ${limit}
        ))) i ON 1`}
    ), hits AS (
      SELECT seq,MAX(score) AS score,reason FROM invoice_matches GROUP BY seq ORDER BY score DESC,seq DESC LIMIT ${limit}
    )`;
  if (!matches) return [];
  const { results } = await env.DB.prepare(`WITH ${matches}
    SELECT i.seq,i.invoice_number,COALESCE(NULLIF(c.data->>'$.business',''),i.data->>'$.billTo.name') AS business,
      i.data->>'$.invoiceDate' AS issued,i.paid,h.score,h.reason AS match_reason,
      EXISTS(SELECT 1 FROM quickbooks_exports e WHERE e.invoice_id=i.seq AND e.environment='production'
        AND e.state='linked') AS live_link,
      ${hidden ? 'NULL' : "i.data->>'$.totals.grossPence'"} AS amount
    FROM hits h JOIN wholesale_invoices i ON i.seq=h.seq
    LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=i.customer_id ORDER BY h.score DESC,i.seq DESC`)
    .bind(...params).all<InvoiceRow>();
  return results.map(row => ({
    kind: "invoice", id: String(row.seq), title: `Invoice ${row.invoice_number}`,
    subtitle: row.business || "Wholesale invoice", status: options?.status ? options.status[0].toUpperCase() + options.status.slice(1)
      : row.paid && !row.live_link ? "Paid locally" : "Issued",
    ...safeAmount(row.amount, hidden), route: registerLink("invoices", { invoice: String(row.seq) }),
    details: [...detail("Invoice date", row.issued), ...detail("Matched by", matchEvidence(row.match_reason, options, "Invoice"))], score: row.score,
  }));
}

type ReceiptRow = {
  payment_id: string; realm: string; customer_name: string; reference: string; txn_date: string;
  score: number; reason: string; status: string; amount: number | null; refreshed: number | null;
};
const receiptSyncJoin = `qb_payment_sync s ON s.environment='production' AND s.realm_id=l.realm
      AND s.connection_generation=l.generation AND s.connection_version=l.version AND s.phase='cdc'
      AND s.covered_through>=s.scan_started_at AND s.covered_through>0`;
const visibleReceiptAmount = `s.covered_through>=?4 AND NOT ${pendingPaymentEvidence}
        AND p.status IN ('available','applied') AND p.effect='cash' AND p.sync_token>=0 AND p.provider_updated_at>0`;
const needsRefresh = `(s.covered_through IS NULL OR s.covered_through<?4 OR ${pendingPaymentEvidence})`;

function filteredReceipts({ name, byReference, both }: FinanceLookup, options: SearchOptions, params: Parameter[], hidden: boolean) {
  const byAmount = hasAmount(options);
  const terms = [liveReceipts, ...dateTerms("p.txn_date", options, params), ...amountTerms("p.total_pence", options, params)];
  if (byAmount || options.status === "applied" || options.status === "unapplied") terms.push(visibleReceiptAmount);
  // These describe the recorded transaction in QuickBooks. An unapplied
  // amount does not imply that any credit is available to the wholesale site.
  switch (options.status) {
    case "applied": terms.push("p.status='applied' AND p.unapplied_pence=0"); break;
    case "unapplied": terms.push("p.status='available' AND p.unapplied_pence>0"); break;
    case "review": terms.push(`NOT ${needsRefresh} AND p.status='review' AND NOT ${recordedNonCashReceipt("p")}`); break;
    case "refresh": terms.push(needsRefresh); break;
    case undefined: break;
    default: return null;
  }
  if (byAmount && (options.status === "refresh" || options.status === "review")) return null;
  const refMatch = hidden ? "0" : "p.reference<>'' AND p.reference=?3 COLLATE NOCASE";
  const names = !!name && !byReference;
  if (byReference || both) terms.push(`(p.payment_id=?3 OR ${refMatch})`);
  const nameMatch = nameScore("p.customer_name");
  if (both) terms.push(`(${nameMatch}>0 OR b.alias_score>0)`);
  const index = byAmount ? "INDEXED BY qb_payment_receipts_amount" : byReference || both ? "" : "INDEXED BY qb_payment_receipts_date";
  return `${names ? `${confirmedLinks},${verifiedAliases},${matchingBusinesses(true)},
    linked_matches AS MATERIALIZED (
      SELECT u.remote_id,b.score AS alias_score,b.match_reason FROM unambiguous_links u JOIN business_matches b ON b.id=u.local_id
    ),` : ""}
    hits AS MATERIALIZED (
      SELECT p.payment_id,${both ? `100 AS score,
        CASE WHEN p.payment_id=?3 THEN 'QuickBooks payment ID' ELSE 'Payment reference' END||' · '||
        CASE WHEN ${nameMatch}>0 THEN 'QuickBooks receipt name' ELSE b.match_reason END AS reason`
        : names ? `CASE WHEN p.payment_id=?3 OR ${refMatch} THEN 100
          ELSE MAX(${nameMatch},COALESCE(b.alias_score,0)) END AS score,
        CASE WHEN p.payment_id=?3 THEN 'QuickBooks payment ID' WHEN ${refMatch} THEN 'Payment reference'
          WHEN b.alias_score>${nameMatch} THEN b.match_reason ELSE 'QuickBooks receipt name' END AS reason`
        : byReference ? "100 AS score,CASE WHEN p.payment_id=?3 THEN 'QuickBooks payment ID' ELSE 'Payment reference' END AS reason"
        : `${options.amountPence !== undefined ? 100 : 70} AS score,'' AS reason`}
      FROM live l CROSS JOIN qb_payment_receipts p ${index}
      ${byAmount || options.status ? `LEFT JOIN ${receiptSyncJoin}` : ""}
      ${names ? "LEFT JOIN linked_matches b ON b.remote_id=p.customer_id" : ""}
      WHERE ${terms.join(" AND ")} ${names ? "AND score>0" : ""}
      ORDER BY ${names ? "score DESC," : ""}p.txn_date DESC,p.payment_id DESC LIMIT ${searchLimit(options)}
    )`;
}

async function searchReceipts(env: Env, q: string, hidden: boolean, _site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (blockAmount(options,hidden)) return [];
  if (options?.amountPence !== undefined && /^£\s*[\d,.]+$/.test(q)) q = "";
  const filters = hasFilters(options);
  if (!q && !filters) return [];
  const limit = searchLimit(options);
  const lookup = financeLookup(q, "payment", options);
  const { name, reference, byReference, both } = lookup;
  const params: Parameter[] = [name, escaped(name), reference, Date.now() - RECEIPT_STALE_AFTER, ...(!name || byReference ? [] : [searchWords(name)])];
  const matches = filters || both ? filteredReceipts(lookup, options ?? { intent:null }, params, hidden)
    : `${byReference ? "" : `${confirmedLinks},${verifiedAliases},${matchingBusinesses()},
    receipt_names AS MATERIALIZED (
      SELECT DISTINCT p.customer_name FROM live l CROSS JOIN qb_payment_receipts p WHERE ${liveReceipts}
    ), scored_names AS MATERIALIZED (
      SELECT customer_name,${nameScore("customer_name")} AS score FROM receipt_names
    ),`}
    receipt_keys AS MATERIALIZED (
      SELECT p.payment_id,p.txn_date,100 AS score,'QuickBooks payment ID' AS reason FROM live l CROSS JOIN qb_payment_receipts p
        WHERE ${liveReceipts} AND p.payment_id=?3
      ${hidden ? "" : `UNION ALL SELECT p.payment_id,p.txn_date,100,'Payment reference'
        FROM live l CROSS JOIN qb_payment_receipts p WHERE ${liveReceipts}
          AND p.reference=?3 COLLATE NOCASE AND p.reference<>''
      `}
      ${byReference ? "" : `UNION ALL SELECT p.payment_id,p.txn_date,n.score,'QuickBooks receipt name'
        FROM live l CROSS JOIN scored_names n CROSS JOIN qb_payment_receipts p
        WHERE n.score>0 AND ${liveReceipts} AND p.customer_name=n.customer_name
      UNION ALL SELECT p.value->>0,p.value->>1,b.score,b.match_reason FROM live l CROSS JOIN business_matches b
        JOIN unambiguous_links v ON v.local_id=b.id
        JOIN json_each((SELECT json_group_array(json_array(payment_id,txn_date)) FROM (
          SELECT p.payment_id,p.txn_date FROM qb_payment_receipts p WHERE ${liveReceipts} AND p.customer_id=v.remote_id
          ORDER BY p.txn_date DESC,p.payment_id DESC LIMIT ${limit}
        ))) p ON 1`}
    ), hits AS MATERIALIZED (
      SELECT payment_id,MAX(score) AS score,reason FROM receipt_keys GROUP BY payment_id
      ORDER BY score DESC,txn_date DESC,payment_id DESC LIMIT ${limit}
    )`;
  if (!matches) return [];
  const { results } = await env.DB.prepare(`WITH ${liveCompany},${matches}
    SELECT p.payment_id,l.realm,p.customer_name,p.reference,p.txn_date,h.score,h.reason,s.covered_through AS refreshed,
      CASE WHEN ${needsRefresh} THEN 'Needs refresh'
        WHEN p.status='applied' THEN 'Recorded as applied'
        WHEN p.status='available' THEN 'Unapplied in QuickBooks'
        WHEN ${recordedNonCashReceipt("p")} THEN 'Non-cash allocation'
        WHEN p.status IN ('void','deleted','review') THEN 'Review in QuickBooks'
        ELSE 'Recorded receipt' END AS status,
      ${hidden ? 'NULL' : `CASE WHEN ${visibleReceiptAmount} THEN p.total_pence END`} AS amount
    FROM hits h CROSS JOIN live l JOIN qb_payment_receipts p ON ${liveReceipts} AND p.payment_id=h.payment_id
    LEFT JOIN ${receiptSyncJoin}
    ORDER BY h.score DESC,p.txn_date DESC,p.payment_id DESC`)
    .bind(...params).all<ReceiptRow>();
  return results.map(row => ({
    kind: "payment", id: row.payment_id, title: `Payment ${row.payment_id}`,
    subtitle: ["QuickBooks Live", row.customer_name].filter(Boolean).join(" · "), status: row.status,
    ...safeAmount(row.amount, hidden),
    route: registerLink("payments", { payment: row.payment_id, realmId: row.realm, env: "production" }),
    details: [...detail("Payment date", row.txn_date), ...detail("Payment reference", hidden ? null : row.reference),
      ...detail("QuickBooks refreshed", checked(row.refreshed)), ...detail("Matched by", matchEvidence(row.reason, options, "Payment"))], score: row.score,
  }));
}

type CustomerRow = { remote_id: string; display_name: string; qualified_name: string; company_name: string;
  realm: string; captured_at: number; local_id: string | null; score: number; alias: string | null };
async function searchQuickBooks(env: Env, q: string, hidden: boolean, _site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (hidden || options?.intent === "amount" || hasFilters(options) || !q) return [];
  const limit = searchLimit(options);
  const reference = options ? q : q.replace(/^quickbooks(?: customer)?\s+/i, "");
  const words = searchWords(reference);
  const { results } = await env.DB.prepare(`WITH ${liveCompany},${identityDirectory},${confirmedLinks},${verifiedAliases},
    candidates AS MATERIALIZED (
      SELECT i.remote_id,i.display_name,i.qualified_name,i.company_name,l.realm,d.captured_at,u.local_id,a.display_name AS alias,
        CASE WHEN i.remote_id=?3 THEN 100 ELSE MAX(${nameScore("i.display_name", "?4")},${nameScore("i.qualified_name", "?4")},
          ${nameScore("i.company_name", "?4")},${nameScore("a.display_name", "?4")}) END AS score
      FROM qb_directory d CROSS JOIN qb_history_identities i ON i.run_id=d.id CROSS JOIN live l
      LEFT JOIN unambiguous_links u ON u.remote_id=i.remote_id
      LEFT JOIN verified_aliases a ON a.remote_id=i.remote_id AND a.local_id=u.local_id
      WHERE ${currentIdentity} AND score>0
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
