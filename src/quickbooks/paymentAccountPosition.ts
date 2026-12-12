import { type Env, invalid } from '../http';
import type { Connection } from './connection';
import { HISTORY_FROZEN_CUSTOMER_REF, HISTORY_ROUTING_CTE, historySourceChanged, historyUnverifiedMerge } from './historyRouting';
import { POSTING_REVIEW_SQL } from './observations';
import { RECEIPT_STALE_AFTER } from './paymentReceiptSync';
import { verifiedOwnerQuery } from './paymentReservations';

const PAGE = 30;

type InvoiceTotals = {outstandingPence: number; unconfirmed: number; checkedAt: number | null};
type CreditTotals = {remoteId: string | null; historyRunId: string | null;unappliedPence: number; reservedPence: number; heldPence: number; availablePence: number; reviewCount: number};
type Event = {eventKey: string; kind: string; at: number; reference: string; amountPence: number | null; source: string; paymentId: string | null; invoiceId: number | null};

export async function paymentAccountPosition(env: Env, company: Connection, accountId: string, receiptQuery: string,
  params: readonly (string | number | null)[], cursor: string | null, summaryOnly: boolean) {
  const scope = [company.realm_id, company.generation, company.version, accountId];
  let after: [number | null, string | null] = [null, null];
  if (cursor !== null) {
    try {
      if (cursor.length > 1200 || summaryOnly) throw new Error();
      const parsed = JSON.parse(atob(cursor));
      if (!Array.isArray(parsed) || parsed.length !== 6 ||
        !scope.every((value, index) => value === parsed[index]) || !Number.isSafeInteger(parsed[4]) ||
        typeof parsed[5] !== "string" || parsed[5].length > 160) throw new Error();
      after = [parsed[4], parsed[5]];
    } catch { throw invalid("Reopen the account to load earlier activity."); }
  }
  // The receipt register can include name candidates. Only its verified external owners enter this ledger.
  const receipts = `${receiptQuery}, account_receipts AS MATERIALIZED (
    SELECT * FROM selected WHERE account_id=?13 AND NOT internal_shop
  ), position AS MATERIALIZED (
    SELECT *, (currency='GBP' AND status='available' AND effect='cash' AND unapplied_pence IS NOT NULL AND
      (review_issue IS NULL OR review_issue IN ('held','suggested'))) AS confirmed_unapplied
    FROM account_receipts
  )`;
  const contestedInvoice = (id: string, day: string) => `
    ${id} IN (SELECT entity_id FROM unresolved_invoice_changes) OR
    ${historySourceChanged("'Invoice'", id, 'own.remote_id')} OR
    ${historyUnverifiedMerge("'Invoice'", id, 'own.remote_id', day)}`;
  const invoiceCtes = `company_history AS (SELECT ?2 AS realm,?3 AS generation),
    unresolved_invoice_changes AS MATERIALIZED (
    SELECT DISTINCT entity_id FROM quickbooks_events WHERE environment=?1 AND realm_id=?2 AND entity='Invoice'
      AND state IN ('queued','processing','review','paused')
  ), authored AS MATERIALIZED (
    SELECT i.seq AS invoiceId,e.remote_id AS remoteId, i.invoice_number AS reference,
      json_extract(i.data,'$.invoiceDate') AS day, i.issued_at AS issuedAt, o.observed_at AS checkedAt,
      CASE WHEN e.id IS NULL AND i.paid=1 THEN COALESCE(i.paid_at,unixepoch(i.paid_date)*1000) END AS paidAt,
      CASE WHEN e.id IS NOT NULL THEN 'QuickBooks' ELSE 'Strangers' END AS source,
      CASE WHEN e.id IS NOT NULL AND o.status='voided' THEN NULL
        WHEN e.connection_generation=?3 AND ${HISTORY_FROZEN_CUSTOMER_REF}=own.remote_id AND o.paid_pence IS NOT NULL
          AND o.outstanding_pence IS NOT NULL AND o.status<>'review' THEN o.paid_pence+o.outstanding_pence
        ELSE json_extract(i.data,'$.totals.grossPence') END AS gross,
      CASE WHEN e.id IS NOT NULL THEN CASE
        WHEN e.connection_generation<>?3 OR ${HISTORY_FROZEN_CUSTOMER_REF} IS NOT own.remote_id
          OR o.status IS NULL OR o.status='review' OR o.reason<>'' OR o.invoice_issue<>'' OR o.read_started_at<?17
          OR (${contestedInvoice('e.remote_id', "json_extract(i.data,'$.invoiceDate')")}) THEN NULL
        WHEN o.status='voided' THEN 0 ELSE o.outstanding_pence END
        WHEN ${POSTING_REVIEW_SQL} THEN NULL
        WHEN i.paid=1 THEN 0 ELSE json_extract(i.data,'$.totals.grossPence') END AS outstanding,
      CASE WHEN e.connection_generation=?3 AND ${HISTORY_FROZEN_CUSTOMER_REF}=own.remote_id
        AND o.status='voided' THEN 1 ELSE 0 END AS voided
    FROM wholesale_invoices i JOIN owners own ON own.local_id=i.customer_id CROSS JOIN company_history r
    LEFT JOIN quickbooks_exports e ON e.invoice_id=i.seq AND e.environment=?1 AND e.realm_id=?2 AND e.state='linked'
    LEFT JOIN quickbooks_observations o ON o.export_id=e.id
    WHERE i.customer_id=?13 AND (e.id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM quickbooks_exports other WHERE other.invoice_id=i.seq AND other.environment=?1 AND other.state='linked'
    ))
  ), paired AS MATERIALIZED (
    SELECT x.remote_id AS remoteId, MIN(x.doc_number) AS reference, MIN(x.txn_date) AS day,
      (MIN(x.remote_customer_id)=own.remote_id AND MAX(x.remote_customer_id)=own.remote_id) AS verified,
      CASE WHEN MIN(x.total_pence)=MAX(x.total_pence) THEN MIN(x.total_pence) END AS gross,
      CASE WHEN MIN(x.remote_customer_id)=own.remote_id AND MAX(x.remote_customer_id)=own.remote_id
        AND o.observed_customer_id=own.remote_id AND o.ownership_issue='' AND o.read_started_at>=?17
        AND o.status<>'review' AND NOT (${contestedInvoice('x.remote_id', 'x.txn_date')})
        THEN CASE WHEN o.status='voided' THEN 0 ELSE o.outstanding_pence END END AS outstanding,
      o.observed_at AS checkedAt,
      (o.observed_customer_id=own.remote_id AND o.ownership_issue='' AND o.status='voided') AS voided
    FROM wholesale_invoiced_elsewhere x JOIN owners own ON own.local_id=x.customer_id CROSS JOIN company_history r
    LEFT JOIN quickbooks_matched_observations o ON o.environment=x.environment AND o.realm_id=x.realm_id AND o.remote_id=x.remote_id
    WHERE x.environment=?1 AND x.realm_id=?2 AND x.customer_id=?13 AND x.remote_id NOT GLOB 'none:*'
      AND NOT EXISTS(SELECT 1 FROM authored i WHERE i.remoteId=x.remote_id)
    GROUP BY x.remote_id
  ), history AS MATERIALIZED (
    SELECT d.remote_id AS remoteId,d.gross,d.balance,(${contestedInvoice('d.remote_id', 'd.day')}) AS needsCheck
    FROM qb_history_settings cfg JOIN qb_history_runs r ON r.id=cfg.active_run
    JOIN qb_history_docs d ON d.run_id=r.id
    JOIN owners own ON own.local_id=d.approved_owner AND own.remote_id=d.customer_ref
    WHERE r.realm=?2 AND r.generation=?3 AND r.connection_version=?5 AND r.state='published'
      AND d.approved_owner=?13 AND d.kind='Invoice'
      AND NOT EXISTS(SELECT 1 FROM authored i WHERE i.remoteId=d.remote_id)
      AND NOT EXISTS(SELECT 1 FROM paired x WHERE x.remoteId=d.remote_id)
  )`;
  const atDay = (day: string) => `unixepoch(${day})*1000`;
  function recent(ctes: string, events: string) {
    return `${ctes}, events AS (${events})
      SELECT kind,at,reference,amountPence,source,paymentId,invoiceId,eventKey FROM events WHERE at>0
        AND (?18 IS NULL OR (at,eventKey)<(?18,?19))
      ORDER BY at DESC,eventKey DESC LIMIT ${PAGE + 1}`;
  }
  const invoices = `WITH ${verifiedOwnerQuery('?13')}, ${invoiceCtes}`;
  const invoiceEvents = recent(invoices, `
    SELECT 'invoice' AS kind,COALESCE(${atDay('day')},issuedAt) AS at,reference,gross AS amountPence,
      source,NULL AS paymentId,invoiceId,'i:'||invoiceId AS eventKey FROM authored
    UNION ALL SELECT 'invoice',${atDay('day')},reference,gross,'QuickBooks',NULL,NULL,'x:'||remoteId FROM paired WHERE verified
    UNION ALL SELECT 'invoice-voided',checkedAt,reference,NULL,source,NULL,invoiceId,'iv:'||invoiceId FROM authored WHERE voided
    UNION ALL SELECT 'invoice-voided',checkedAt,reference,NULL,'QuickBooks',NULL,NULL,'xv:'||remoteId FROM paired WHERE verified AND voided
    UNION ALL SELECT 'manual-paid',paidAt,reference,NULL,source,NULL,invoiceId,'ip:'||invoiceId FROM authored WHERE paidAt>0
  `);
  const receiptEvents = recent(receipts, `
    SELECT CASE WHEN effect='cash' THEN 'payment' WHEN effect='credit' THEN 'credit-applied' ELSE 'adjustment' END AS kind,
      ${atDay('txn_date')} AS at,reference,CASE WHEN (review_issue IS NULL OR review_issue IN ('held','suggested')) AND effect='cash' AND currency='GBP' THEN total_pence END AS amountPence,
      'QuickBooks' AS source,payment_id AS paymentId,NULL AS invoiceId,'p:'||payment_id AS eventKey FROM account_receipts
      WHERE connection_generation=?3 AND connection_version=?5 AND status NOT IN ('void','deleted')
        AND effect IN ('cash','credit','noncash')
    UNION ALL SELECT CASE status WHEN 'void' THEN 'payment-voided' ELSE 'payment-deleted' END,
      CASE WHEN provider_updated_at>0 THEN provider_updated_at ELSE observed_at END,reference,NULL,'QuickBooks',payment_id,NULL,'pv:'||payment_id
      FROM account_receipts WHERE connection_generation=?3 AND connection_version=?5 AND status IN ('void','deleted')
    UNION ALL SELECT 'reservation-'||a.status,a.at,COALESCE(json_extract(o.data,'$.reference'),''),
      CASE WHEN a.status='reserved' THEN a.amount_pence END,'Strangers',p.payment_id,NULL,'r:'||r.id||':'||a.version
      FROM account_receipts p JOIN qb_payment_reservations r USING(environment,realm_id,payment_id)
      JOIN qb_payment_reservation_audit a ON a.reservation_id=r.id
      LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=r.order_id AND json_extract(o.data,'$.customerId')=?13
      WHERE p.currency='GBP' AND p.connection_generation=?3 AND p.connection_version=?5 AND r.local_customer_id=?13 AND r.customer_id=p.customer_id AND r.currency=p.currency
  `);
  const allocationEvents = recent(`${receiptQuery}, ${invoiceCtes}`, `
    SELECT CASE WHEN a.reversed THEN 'allocation-reversed' ELSE 'allocation' END AS kind,
      CASE WHEN a.reversed AND p.provider_updated_at>0 THEN p.provider_updated_at
        WHEN a.reversed THEN p.observed_at ELSE ${atDay('p.txn_date')} END AS at,
      COALESCE(i.reference,x.reference,'') AS reference,a.amount_pence AS amountPence,
      'QuickBooks receipt' AS source,p.payment_id AS paymentId,i.invoiceId,
      'a:'||p.payment_id||':'||a.line_number||':'||a.link_number AS eventKey
      FROM selected p JOIN qb_payment_allocations a USING(environment,realm_id,payment_id)
      LEFT JOIN authored i ON i.remoteId=a.txn_id LEFT JOIN paired x ON x.remoteId=a.txn_id AND x.verified
      WHERE p.account_id=?13 AND NOT p.internal_shop AND p.connection_generation=?3 AND p.connection_version=?5 AND p.currency='GBP' AND a.txn_type='Invoice'
        AND (i.remoteId IS NOT NULL OR x.remoteId IS NOT NULL)
        AND (a.reversed OR p.review_issue IS NULL OR p.review_issue IN ('held','suggested'))
  `);
  const cutoff = Math.max(company.updated_at, Date.now() - RECEIPT_STALE_AFTER);
  const [creditRows, invoiceRows, ...eventRows] = await env.DB.batch<CreditTotals | InvoiceTotals | Event>([
    env.DB.prepare(`${receipts} SELECT
      (SELECT remote_id FROM owners WHERE local_id=?13) AS remoteId,
      (SELECT r.id FROM qb_history_settings cfg JOIN qb_history_runs r ON r.id=cfg.active_run
        WHERE r.realm=?2 AND r.generation=?3 AND r.connection_version=?5 AND r.state='published') AS historyRunId,
      COALESCE(SUM(unapplied_pence) FILTER(WHERE confirmed_unapplied),0) AS unappliedPence,
      COALESCE(SUM(reserved_pence) FILTER(WHERE currency='GBP' AND display_status='reserved'),0) AS reservedPence,
      COALESCE(SUM(CASE WHEN currency<>'GBP' THEN 0 WHEN review_kind IS NOT NULL THEN reserved_pence
        WHEN display_status='held' THEN unapplied_pence ELSE 0 END),0) AS heldPence,
      COALESCE(SUM(available_pence),0) AS availablePence,
      COUNT(*) FILTER(WHERE review_kind IS NOT NULL OR currency<>'GBP') AS reviewCount FROM position`).bind(...params),
    env.DB.prepare(`${invoices} SELECT COALESCE(SUM(outstanding),0) AS outstandingPence,
      COUNT(*) FILTER(WHERE outstanding IS NULL) AS unconfirmed,MIN(checkedAt) FILTER(WHERE outstanding IS NOT NULL) AS checkedAt
      FROM (SELECT outstanding,checkedAt FROM authored UNION ALL SELECT outstanding,checkedAt FROM paired
        UNION ALL SELECT NULL,NULL FROM history WHERE needsCheck OR (gross>0 AND (balance IS NULL OR balance>0)))`).bind(...params, cutoff),
    ...(summaryOnly ? [] : [invoiceEvents, receiptEvents, allocationEvents]).map(query => env.DB.prepare(query).bind(...params, cutoff, ...after)),
  ]);
  const credit = creditRows.results[0] as CreditTotals;
  const documents = !summaryOnly && credit.remoteId && credit.historyRunId ? (await env.DB.prepare(`${HISTORY_ROUTING_CTE}, events AS (
    SELECT CASE kind WHEN 'CreditMemo' THEN 'credit' WHEN 'RefundReceipt' THEN 'refund' WHEN 'SalesReceipt' THEN 'sale' ELSE 'invoice' END AS kind,
      ${atDay('day')} AS at, doc_number AS reference,gross AS amountPence,'QuickBooks history' AS source,
      NULL AS paymentId,NULL AS invoiceId,'h:'||kind||':'||remote_id AS eventKey
    FROM routed WHERE local_id=?2 AND approved_owner=?2 AND customer_ref=?3 AND disposition='matched'
      AND run_id=(SELECT active_run FROM qb_history_settings WHERE id=1)
  ) SELECT * FROM events WHERE at>0 AND (?4 IS NULL OR (at,eventKey)<(?4,?5))
    ORDER BY at DESC,eventKey DESC LIMIT ${PAGE + 1}`).bind(credit.historyRunId,accountId,credit.remoteId,...after).all<Event>()).results : [];
  const events = [...eventRows.flatMap(rows => rows.results) as Event[],...documents].sort((a, b) =>
    b.at - a.at || (a.eventKey < b.eventKey ? 1 : a.eventKey > b.eventKey ? -1 : 0));
  return {credit, invoices: invoiceRows.results[0] as InvoiceTotals,
    events: events.slice(0, PAGE), next: events.length > PAGE ? btoa(JSON.stringify([...scope, events[PAGE - 1].at, events[PAGE - 1].eventKey])) : null};
}
