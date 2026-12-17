import type { Env } from "../http";
import { ukDay } from "../insightsMath";
import { liveCompany } from "../quickbooks/customerSearch";
import { HISTORY_FROZEN_CUSTOMER_REF, historySourceChanged, historyUnverifiedMerge } from "../quickbooks/historyRouting";
import { LIVE_ACCOUNTING_JOIN, POSTING_REVIEW_SQL } from "../quickbooks/observations";
import { invoiceSyncFreshness } from "../quickbooks/paymentHealth";
import { reservationIntegrityIssue } from "../quickbooks/paymentIntegrity";
import { receiptApplicationIssue, receiptReservationIssue } from "../quickbooks/paymentReceiptMatches";
import { RECEIPT_STALE_AFTER } from "../quickbooks/paymentReceiptSync";
import { pendingPaymentEvidence } from "../quickbooks/paymentReceipts";
import { verifiedOwnerQuery } from "../quickbooks/paymentReservations";
import { receiptEvidenceHeld, splitInvoiceBusy, splitReceiptBusy } from "../quickbooks/paymentSplitSchema";
import { isDay } from "../rota/util";

type Allocation = { date: string; amountPence: number };
export interface InvoicePayments {
  id: number; number: string; invoiceDate: string; totalPence: number;
  balancePence: number | null; appliedPence: number | null; checkedAt: number | null;
  status: "paid" | "part-paid" | "unpaid" | "settled" | "review" | "voided";
  source: "QuickBooks" | "Strangers"; payments: Allocation[]; adjustments: Allocation[];
}

type RecordRow = Omit<InvoicePayments, "payments" | "adjustments"> & {
  paidDate: string | null; date: string | null; allocated: number | null;
  invoicePence: number | null; creditPence: number | null; cashPence: number | null;
};

// A point read or a current change checkpoint can establish freshness. A
// checkpoint cannot clear an outstanding check for this specific invoice.
const verifiedInvoice = `own.remote_id IS NOT NULL AND r.realm IS NOT NULL
  AND length(own.remote_id) BETWEEN 1 AND 32 AND own.remote_id NOT GLOB '*[^0-9]*'
  AND length(e.remote_id) BETWEEN 1 AND 32 AND e.remote_id NOT GLOB '*[^0-9]*'
  AND o.reason='' AND o.invoice_issue='' AND o.sync_token<>'' AND o.sync_token NOT GLOB '*[^0-9]*'
  AND o.read_started_at BETWEEN MAX(1,r.connectedAt) AND o.observed_at AND o.observed_at<=?3
  AND (o.read_started_at>=?5 OR r.invoicesFresh)
  AND NOT EXISTS(SELECT 1 FROM quickbooks_events q WHERE q.environment=e.environment AND q.realm_id=r.realm
    AND q.entity='Invoice' AND q.entity_id=e.remote_id AND q.state IN ('queued','processing','review','paused'))
  AND NOT EXISTS(SELECT 1 FROM quickbooks_payment_links l CROSS JOIN quickbooks_payment_voids v
    ON v.environment=e.environment AND v.realm_id=r.realm AND v.payment_id=l.payment_id
    WHERE l.export_id=e.id AND v.confirmed_at>o.read_started_at)
  AND NOT EXISTS(SELECT 1 FROM qb_history_feed_events f INDEXED BY qb_feed_pending_by_entity
    WHERE f.realm=r.realm AND f.generation=r.generation AND f.entity IN ('Invoice','Customer') AND f.state IN ('queued','capture')
    AND ((f.entity='Customer' AND own.remote_id IN (f.entity_id,f.merged_id))
      OR (f.entity='Invoice' AND f.entity_id=e.remote_id AND MAX(f.created_at,f.event_at)>=o.read_started_at)))
  AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=r.realm AND h.generation=r.generation
    AND h.entity='Invoice' AND h.remote_id=e.remote_id AND (h.pending=1 OR h.provider_at>o.read_started_at))
  AND NOT ${historySourceChanged("'Invoice'", "e.remote_id", "own.remote_id")}
  AND NOT (${historyUnverifiedMerge("'Invoice'", "e.remote_id", "own.remote_id", "json_extract(i.data,'$.invoiceDate')")})
  AND NOT ${splitInvoiceBusy("e.environment", "r.realm", "i.seq")}
  AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=e.environment AND a.realm_id=r.realm
    AND a.invoice_id=i.seq AND a.status IN ('sending','uncertain'))`;

const verifiedReceipt = `p.connection_generation=r.generation AND p.connection_version=r.version AND p.currency='GBP'
  AND length(p.payment_id) BETWEEN 1 AND 32 AND p.payment_id NOT GLOB '*[^0-9]*'
  AND p.reason='' AND p.sync_token>=0 AND p.provider_updated_at BETWEEN 1 AND p.read_started_at+120000
  AND p.read_started_at BETWEEN MAX(1,r.connectedAt) AND p.observed_at AND p.observed_at<=?3
  AND (p.read_started_at>=?6 OR r.receiptsFresh)
  AND typeof(p.total_pence)='integer' AND p.total_pence BETWEEN 0 AND 9007199254740991
  AND typeof(p.unapplied_pence)='integer' AND p.unapplied_pence BETWEEN 0 AND p.total_pence
  AND ((p.effect='cash' AND p.total_pence>0 AND p.status IN ('applied','available')
      AND (p.status='available')=(p.unapplied_pence>0))
    OR (p.effect='credit' AND p.status='applied' AND p.total_pence=0))
  AND NOT EXISTS(SELECT 1 FROM quickbooks_payment_voids v WHERE v.environment=p.environment
    AND v.realm_id=p.realm_id AND v.payment_id=p.payment_id)
  AND NOT ${pendingPaymentEvidence} AND NOT ${receiptEvidenceHeld("p")} AND NOT ${splitReceiptBusy("p")}
  AND NOT ${receiptApplicationIssue} AND NOT ${receiptReservationIssue("0")} AND NOT ${reservationIntegrityIssue}`;

// Keep the owner, invoice, connection, receipt and all its allocations in one
// snapshot. Only the target invoice's amounts and dates leave this module.
const documents = (scoped: boolean) => `WITH ${liveCompany},
  ${verifiedOwnerQuery("?1", "SELECT 'production' AS mode,realm,generation FROM live")},
  company AS MATERIALIZED (
    SELECT l.*,c.updated_at AS connectedAt,
      (q.last_error='' AND unixepoch(q.checkpoint)*1000 BETWEEN MAX(?5,c.updated_at) AND ?3) AS invoicesFresh,
      (s.phase='cdc' AND s.last_error='' AND s.covered_through>=s.scan_started_at
        AND s.covered_through BETWEEN MAX(?6,c.updated_at) AND ?3) AS receiptsFresh
    FROM live l JOIN quickbooks_connections c ON c.environment='production'
    LEFT JOIN quickbooks_reconciliation q ON q.environment=c.environment AND q.realm_id=l.realm
    LEFT JOIN qb_payment_sync s ON s.environment=c.environment AND s.realm_id=l.realm
      AND s.connection_generation=l.generation AND s.connection_version=l.version
  ), invoices AS MATERIALIZED (
    SELECT i.seq AS id,i.invoice_number AS number,json_extract(i.data,'$.invoiceDate') AS invoiceDate,
      json_extract(i.data,'$.totals.grossPence') AS totalPence, e.remote_id AS remoteId,own.remote_id AS payer,
      CASE WHEN e.id IS NULL THEN 'Strangers' ELSE 'QuickBooks' END AS source,
      CASE WHEN e.id IS NULL THEN i.paid_at ELSE o.observed_at END AS checkedAt,
      CASE WHEN e.id IS NULL AND i.paid=1 THEN i.paid_date END AS paidDate,
      CASE WHEN e.id IS NULL THEN
        CASE WHEN ${POSTING_REVIEW_SQL} OR EXISTS(SELECT 1 FROM quickbooks_exports x WHERE x.invoice_id=i.seq
          AND x.environment='production' AND x.write_started_at>0) THEN 'review'
          WHEN i.paid=1 THEN 'paid' ELSE 'unpaid' END
        WHEN ${verifiedInvoice} THEN o.status ELSE 'review' END AS status,
      o.outstanding_pence AS balancePence,o.paid_pence AS appliedPence
    FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
    JOIN wholesale_preview buyer ON buyer.kind='customer' AND buyer.id=i.customer_id
    LEFT JOIN company r ON r.realm=e.realm_id AND r.generation=e.connection_generation
    LEFT JOIN owners own ON own.local_id=i.customer_id AND own.remote_id=${HISTORY_FROZEN_CUSTOMER_REF}
    WHERE i.customer_id=?1 ${scoped ? "AND i.seq IN (SELECT value FROM json_each(?2))" : ""}
      AND COALESCE(json_extract(i.data,'$.customerId'),i.customer_id)=i.customer_id
      AND COALESCE(json_extract(buyer.data,'$.hidePrices'),0)=0 AND json_extract(buyer.data,'$.deletedAt') IS NULL
  ), targets AS MATERIALIZED (
    SELECT i.id,i.payer,a.payment_id,TOTAL(a.amount_pence) AS allocated
    FROM invoices i CROSS JOIN company r CROSS JOIN qb_payment_allocations a INDEXED BY qb_payment_allocations_txn
    WHERE i.source='QuickBooks' AND i.status IN ('paid','part-paid','unpaid') AND a.environment='production'
      AND a.realm_id=r.realm AND a.txn_type='Invoice' AND a.txn_id=i.remoteId AND a.reversed=0
    GROUP BY i.id,a.payment_id
  ), receipts AS (
    SELECT t.id,t.payment_id,p.txn_date AS date,p.total_pence-p.unapplied_pence AS cashPence,
      TOTAL(a.amount_pence) FILTER (WHERE a.txn_type='Invoice') AS invoicePence,
      TOTAL(a.amount_pence) FILTER (WHERE a.txn_type='CreditMemo') AS creditPence
    FROM targets t CROSS JOIN company r CROSS JOIN qb_payment_receipts p CROSS JOIN qb_payment_allocations a
    WHERE p.environment='production' AND p.realm_id=r.realm AND p.payment_id=t.payment_id AND p.customer_id=t.payer
      AND ${verifiedReceipt}
      AND a.environment=p.environment AND a.realm_id=p.realm_id AND a.payment_id=p.payment_id AND a.reversed=0
    GROUP BY t.id,t.payment_id
    HAVING MIN(a.txn_type IN ('Invoice','CreditMemo') AND a.link_number=0 AND typeof(a.amount_pence)='integer'
      AND a.amount_pence BETWEEN 0 AND 9007199254740991 AND length(a.txn_id) BETWEEN 1 AND 32 AND a.txn_id NOT GLOB '*[^0-9]*')=1
  )
  SELECT i.id,i.number,i.invoiceDate,i.totalPence,i.source,i.checkedAt,i.status,i.paidDate,i.balancePence,i.appliedPence,
    p.date,t.allocated,p.cashPence,p.invoicePence,p.creditPence
  FROM invoices i LEFT JOIN targets t ON t.id=i.id
  LEFT JOIN receipts p ON p.id=t.id AND p.payment_id=t.payment_id ORDER BY i.id DESC,p.date,p.payment_id`;

const pence = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;

function document(rows: RecordRow[], today: string): InvoicePayments {
  const { id, number, invoiceDate, totalPence, source, checkedAt, paidDate, status, balancePence, appliedPence } = rows[0];
  const base: InvoicePayments = { id, number, invoiceDate, totalPence, source, checkedAt, status: "review",
    balancePence: null, appliedPence: null, payments: [], adjustments: [] };
  if (status === "review" || !pence(totalPence)) return base;
  if (source === "Strangers") {
    const paid = status === "paid" && totalPence > 0;
    if (paid && isDay(paidDate) && paidDate <= today) base.payments.push({ date: paidDate, amountPence: totalPence });
    return { ...base, status: base.payments.length ? "paid" : paid || !totalPence ? "settled" : "unpaid",
      balancePence: paid ? 0 : totalPence, appliedPence: paid ? totalPence : 0 };
  }
  if (!pence(balancePence) || !pence(appliedPence)) return base;
  if (status === "voided" && !balancePence && !appliedPence) return { ...base, status, balancePence, appliedPence };
  const expected = !totalPence ? "settled" : !balancePence ? "paid" : !appliedPence ? "unpaid" : "part-paid";
  if (status !== expected || balancePence + appliedPence !== totalPence) return base;

  const payments: Allocation[] = [], adjustments: Allocation[] = [];
  let cash = 0, applied = 0;
  for (const { date, allocated, invoicePence, creditPence, cashPence } of rows) {
    if (allocated === null || allocated === 0) continue;
    // Even an unverified allocation can contradict the last invoice read.
    if (!pence(allocated) || applied + allocated > appliedPence) return base;
    applied += allocated;
    if (!isDay(date) || date > today || !pence(invoicePence) || !pence(creditPence) ||
        !pence(cashPence) || invoicePence - creditPence !== cashPence) continue;
    // QuickBooks gives one amount per invoice. With both cash and credit
    // across multiple invoices there is no evidence for how to divide them.
    if (cashPence && creditPence && invoicePence !== allocated) continue;
    const appliedCredit = !cashPence ? allocated : creditPence;
    if (appliedCredit) adjustments.push({ date, amountPence: appliedCredit });
    if (allocated > appliedCredit) payments.push({ date, amountPence: allocated - appliedCredit });
    cash += allocated - appliedCredit;
  }
  return { ...base, balancePence, appliedPence, payments, adjustments,
    status: status === "paid" && cash !== totalPence ? "settled" : status };
}

export async function paymentDocuments(env: Env, customerId: string, invoiceIds?: number[]): Promise<InvoicePayments[]> {
  if (!customerId || invoiceIds?.length === 0) return [];
  const now = Date.now(), today = ukDay(now);
  const { results } = await env.DB.prepare(documents(!!invoiceIds)).bind(customerId, invoiceIds ? JSON.stringify(invoiceIds) : null,
    now, null, now - invoiceSyncFreshness, now - RECEIPT_STALE_AFTER).all<RecordRow>();
  const groups = new Map<number, RecordRow[]>();
  for (const row of results) {
    const group = groups.get(row.id);
    if (group) group.push(row);
    else groups.set(row.id, [row]);
  }
  return Array.from(groups.values(), rows => document(rows, today));
}
