import type { Env } from '../http';
import { addDays, ukDay } from '../insightsMath';
import { DISPATCHED, midnight, OUTSIDE_TAB, UNBILLED_ORDERS } from '../invoicing/billingData';
import { isDay } from '../rota/util';
import type { Connection } from './connection';
import { HISTORY_FROZEN_CUSTOMER_REF, historySourceChanged, historyUnverifiedMerge } from './historyRouting';
import { pendingPaymentEvidence, recordedNonCashReceipt, zeroNonCashObligation } from './paymentReceipts';
import { receiptEvidenceHeld, splitInvoiceBusy, splitReceiptBusy } from './paymentSplitSchema';
import { receiptApplicationIssue } from './paymentReceiptMatches';
import { verifiedOwners } from './paymentReservations';

const invoiceLimit = 200;
const rowLimit = 12;
const lookbackDays = 120;
const priorDays = 30;
const dueDays = 14;
const dayMs = 86_400_000;
const earliestHistory = 3;
const latestHistory = 7;
type InvoiceRow = {
  id: number; number: string; orderId: string | null; orderReference: string | null; accountId: string | null;
  business: string | null; location: string | null; due: string | null; issued: string | null; issue: string | null;
  observedAt: number | null; detail: string | null; balance: number | null; confirmedPaidBy: string | null; paymentId: string | null; settling: number;
};
type UnbilledRow = { id: string; reference: string | null; business: string | null; location: string | null; dispatchedAt: number };

const invoiceDay = "json_extract(i.data,'$.invoiceDate')";
const changedInvoice = `EXISTS(SELECT 1 FROM quickbooks_events q WHERE q.environment=?1 AND q.realm_id=?2
    AND q.entity='Invoice' AND q.entity_id=e.remote_id AND q.state<>'done')
  OR EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=?2 AND h.generation=?3
    AND h.entity='Invoice' AND h.remote_id=e.remote_id AND (h.pending=1 OR h.provider_at>o.read_started_at))
  OR ${historySourceChanged("'Invoice'", 'e.remote_id', 'own.remote_id')}
  OR ${historyUnverifiedMerge("'Invoice'", 'e.remote_id', 'own.remote_id', invoiceDay)}`;

const currentReceiptEvidence = `p.connection_generation=?3 AND p.connection_version=?5 AND p.currency='GBP'
  AND p.customer_id=own.remote_id AND NOT ${pendingPaymentEvidence} AND NOT ${receiptEvidenceHeld('p')}
  AND NOT ${splitReceiptBusy('p')} AND NOT ${receiptApplicationIssue}`;
// A recorded zero link is neutral. Only a current cash allocation establishes a payment date.
const currentCashReceipt = `p.effect='cash' AND p.status IN ('available','applied') AND ${currentReceiptEvidence}`;
const currentZeroReceipt = `${recordedNonCashReceipt('p')} AND ${currentReceiptEvidence} AND NOT ${zeroNonCashObligation}`;
const heldInvoice = `EXISTS(SELECT 1 FROM qb_payment_reservations h WHERE h.environment=?1 AND h.realm_id=?2
    AND h.status IN ('reserved','review') AND (h.provider_invoice_id=e.remote_id OR h.invoice_id=i.seq OR EXISTS(
      SELECT 1 FROM wholesale_invoice_coverage c WHERE c.invoice_id=i.seq AND c.order_id=h.order_id)))
  OR EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=?1 AND a.realm_id=?2
    AND a.invoice_id=i.seq AND a.status IN ('sending','uncertain'))
  OR ${splitInvoiceBusy('?1', '?2', 'i.seq')}`;

const dateDistance = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / dayMs;
function expectedReceipt(invoice: InvoiceRow, settled: InvoiceRow[]) {
  if (!isDay(invoice.issued) || !isDay(invoice.due) || invoice.issued > invoice.due) return null;
  const prior = settled.filter(row => row.accountId === invoice.accountId && row.confirmedPaidBy! < invoice.issued!)
    .slice(0, latestHistory);
  if (prior.length < earliestHistory) return null;
  const delays = prior.map(row => dateDistance(row.due!, row.confirmedPaidBy!)).sort((a, b) => a - b);
  const mid = Math.floor(delays.length / 2);
  const median = delays.length % 2 ? delays[mid] : Math.round((delays[mid - 1] + delays[mid]) / 2);
  const expected = addDays(invoice.due, median);
  return { day: expected >= invoice.issued ? expected : invoice.issued, count: prior.length };
}

export async function paymentDailyReview(env: Env, company: Connection, receiptCoverage: boolean, now = Date.now()) {
  if (company.environment !== 'production' || company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP') return null;
  const today = ukDay(now), since = addDays(today, -priorDays), invoiceSince = addDays(today, -lookbackDays);
  const dueThrough = addDays(today, dueDays);
  const [orders, invoices] = await env.DB.batch<UnbilledRow | InvoiceRow>([
    env.DB.prepare(`SELECT o.id,json_extract(o.data,'$.reference') AS reference,
      json_extract(c.data,'$.business') AS business,json_extract(o.data,'$.locationSnapshot.name') AS location,
      ${DISPATCHED} AS dispatchedAt ${UNBILLED_ORDERS} AND ${OUTSIDE_TAB}
      AND ${DISPATCHED}>=? AND ${DISPATCHED}<=?
      AND (COALESCE(a.cadence,'dispatch')='dispatch' OR ${DISPATCHED}<?)
      ORDER BY dispatchedAt,o.id LIMIT ?`).bind(midnight(since), now, midnight(today.slice(0, 7) + '-01'), rowLimit + 1),
    env.DB.prepare(`WITH ${verifiedOwners}, source AS MATERIALIZED (
      SELECT * FROM wholesale_invoices WHERE issued_at>=?6 AND issued_at<=?7 ORDER BY seq DESC LIMIT ?8
    ), review AS MATERIALIZED (
      SELECT i.seq AS id,i.invoice_number AS number,
        (SELECT c.order_id FROM wholesale_invoice_coverage c WHERE c.invoice_id=i.seq
          AND c.order_id=i.order_id) AS orderId,json_extract(i.data,'$.orderReference') AS orderReference,
        own.local_id AS accountId,COALESCE(own.business,json_extract(i.data,'$.billTo.name')) AS business,
        json_extract(i.data,'$.deliveryLocation.name') AS location,o.due_date AS due,${invoiceDay} AS issued,
        o.observed_at AS observedAt,o.outstanding_pence AS balance,
        COALESCE(NULLIF(o.invoice_issue,''),NULLIF(o.reason,'')) AS detail,
        CASE WHEN e.id IS NULL THEN 'invoice-not-linked'
          WHEN e.connection_generation<>?3 THEN 'invoice-connection'
          WHEN own.local_id IS NULL OR ${HISTORY_FROZEN_CUSTOMER_REF} IS NOT own.remote_id THEN 'invoice-owner'
          WHEN o.status='voided' AND o.reason='' AND o.invoice_issue='' AND o.read_started_at>=?9
            AND NOT (${changedInvoice}) THEN 'voided'
          WHEN o.reason<>'' OR o.invoice_issue<>'' THEN 'invoice-difference'
          WHEN ${heldInvoice} THEN 'invoice-held'
          WHEN o.export_id IS NULL OR o.read_started_at<?9 OR o.status NOT IN ('paid','part-paid','unpaid')
            OR o.outstanding_pence IS NULL OR o.sync_token='' OR (${changedInvoice}) THEN 'invoice-check'
          ELSE NULL END AS issue,
        CASE WHEN o.status IN ('paid','part-paid','unpaid') AND o.outstanding_pence IS NOT NULL AND o.sync_token<>''
          AND o.read_started_at>?9-86400000 AND NOT EXISTS(SELECT 1 FROM quickbooks_events q WHERE q.environment=?1 AND q.realm_id=?2
            AND q.entity='Invoice' AND q.entity_id=e.remote_id AND q.state<>'done') THEN 1 ELSE 0 END AS settling,
        CASE WHEN o.paid_pence>0 AND e.id IS NOT NULL AND own.local_id IS NOT NULL THEN (
          SELECT MIN(l.payment_id) FROM quickbooks_payment_links l
          LEFT JOIN qb_payment_receipts p ON p.environment=?1 AND p.realm_id=?2 AND p.payment_id=l.payment_id
          WHERE l.export_id=e.id AND NOT EXISTS(SELECT 1 FROM quickbooks_payment_voids v
            WHERE v.environment=?1 AND v.realm_id=?2 AND v.payment_id=l.payment_id)
            AND (p.payment_id IS NULL OR NOT ((${currentCashReceipt}) OR (${currentZeroReceipt})))
        ) END AS paymentId,
        CASE WHEN o.status='paid' AND o.outstanding_pence=0 AND o.paid_pence>0 THEN (
          SELECT MAX(p.txn_date) FROM qb_payment_allocations a
          JOIN qb_payment_receipts p USING(environment,realm_id,payment_id)
          WHERE a.environment=?1 AND a.realm_id=?2 AND a.txn_type='Invoice' AND a.txn_id=e.remote_id
            AND a.amount_pence>0 AND a.reversed=0 AND ${currentCashReceipt}
            AND p.txn_date>=${invoiceDay} AND p.txn_date<=?10
          HAVING SUM(a.amount_pence)=o.paid_pence
        ) END AS confirmedPaidBy
      FROM source i CROSS JOIN (SELECT ?2 AS realm,?3 AS generation) r
      LEFT JOIN owners own ON own.local_id=i.customer_id
      LEFT JOIN quickbooks_exports e ON e.invoice_id=i.seq AND e.environment=?1 AND e.realm_id=?2 AND e.state='linked' AND e.remote_id<>''
      LEFT JOIN quickbooks_observations o ON o.export_id=e.id
    ) SELECT * FROM review ORDER BY id DESC`).bind(company.environment, company.realm_id, company.generation, null,
      company.version, midnight(invoiceSince), now, invoiceLimit + 1, Math.max(company.updated_at, now - dayMs), today),
  ]);
  const invoiceRows = (invoices.results as InvoiceRow[]).slice(0, invoiceLimit);
  const unbilled = orders.results.slice(0, rowLimit) as UnbilledRow[];
  // A new invoice waits about a week for the nightly comparison with QuickBooks and clears by itself, so for its first
  // two weeks that isn't listed (the owner's request, 24 Dec 2026), as long as its own balance has been read lately.
  const quietSince = addDays(today, -14);
  const settlingIn = (row: InvoiceRow) => row.issue === 'invoice-check' && !!row.settling && !!row.issued && row.issued >= quietSince;
  const actionable = invoiceRows.filter(row => row.issue ? row.issue !== 'voided' && !settlingIn(row) : row.paymentId);
  const exceptions = actionable.slice(0, rowLimit).map(({ id, number, orderId, orderReference, accountId, business, location, paymentId, issue, detail }) =>
    ({ id, number, orderId, orderReference, accountId: issue === 'invoice-owner' ? null : accountId, business, location,
      paymentId: issue ? null : paymentId, issue: issue || 'receipt-check', detail: issue === 'invoice-difference' ? detail : null }));
  const open = receiptCoverage ? invoiceRows.filter(row => !row.issue && !row.paymentId && row.accountId && isDay(row.due) &&
    Number.isSafeInteger(row.balance) && row.balance! > 0) : [];
  open.sort((a, b) => a.due!.localeCompare(b.due!) || a.id - b.id);
  const settled = invoiceRows.filter(row => !row.issue && !row.paymentId && isDay(row.due) && isDay(row.issued) &&
    row.issued <= row.due && isDay(row.confirmedPaidBy))
    .sort((a, b) => b.confirmedPaidBy!.localeCompare(a.confirmedPaidBy!) || b.id - a.id);
  const due = open.filter(row => row.due! >= today && row.due! <= dueThrough);
  const overdue = open.filter(row => row.due! < today);
  const invoiceLink = ({ id, number, accountId, business, location, due, observedAt }: InvoiceRow) =>
    ({ id, number, accountId, business, location, due, observedAt });
  const withBalance = (row: InvoiceRow) => ({ ...invoiceLink(row), balancePence: row.balance });
  const lateAccounts = new Map<string, { invoice: InvoiceRow; prior: InvoiceRow[] }>();
  const overdueBy = addDays(today, -7);
  for (const row of open) {
    if (row.due! > overdueBy || lateAccounts.has(row.accountId!)) continue;
    const previous = settled.filter(paid => paid.accountId === row.accountId && isDay(row.issued) &&
      paid.confirmedPaidBy! < row.issued).slice(0, 2);
    if (previous.length === 2 && previous.every(paid => paid.confirmedPaidBy! <= paid.due!)) {
      lateAccounts.set(row.accountId!, { invoice: row, prior: previous });
    }
  }
  return {
    today, since, invoiceSince, dueThrough, receiptCoverage, invoiceSample: invoiceRows.length, invoiceLimit,
    invoiceCapped: invoices.results.length > invoiceLimit, unbilled, unbilledCapped: orders.results.length > rowLimit,
    exceptions, exceptionsCapped: actionable.length > rowLimit,
    due: due.slice(0, rowLimit).map(row => ({ ...withBalance(row), estimatedReceipt: expectedReceipt(row, settled) })), dueCapped: due.length > rowLimit,
    overdue: overdue.slice(0, rowLimit).map(withBalance), overdueCapped: overdue.length > rowLimit,
    late: [...lateAccounts.values()].slice(0, rowLimit).map(({ invoice, prior }) => ({
      ...invoiceLink(invoice), previous: prior.map(row => ({ id: row.id, number: row.number, paidDay: row.confirmedPaidBy, due: row.due })),
    })),
  };
}
