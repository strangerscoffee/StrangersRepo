import { frozenCustomerRef } from "./quickbooks/historyRouting";

export interface CancellationReview { reason: string; orderIds?: string[] }
export const CANCELLATION_REASON = "An order on this invoice was cancelled. Check whether a credit note or refund is due. Payment reminders are on hold.";
const buyerReason = "An order on this invoice was cancelled. We’re reviewing the invoice and have paused payment reminders.";

// Coverage is fixed at issue time, even if the tab closes or an order is later archived.
const cancelledOrders = (invoiceId: string) => `FROM wholesale_invoice_coverage cover
  JOIN wholesale_preview booked ON booked.kind='order' AND booked.id=cover.order_id
  WHERE cover.invoice_id=${invoiceId} AND json_extract(booked.data,'$.status')='Cancelled'`;
export const cancelledOrderExists = (invoiceId: string) => `EXISTS(SELECT 1 ${cancelledOrders(invoiceId)})`;

// A zero balance alone can mean the customer paid and a refund is still due.
// Count only confirmed credits allocated directly to this invoice.
const fullyCredited = `o.status='paid' AND o.outstanding_pence=0 AND o.paid_pence>0
  AND o.paid_pence=json_extract(i.data,'$.totals.grossPence') AND o.paid_pence=(
    SELECT SUM(a.amount_pence) FROM qb_payment_allocations a
    JOIN qb_payment_receipts p USING(environment,realm_id,payment_id)
    JOIN quickbooks_connections company ON company.environment=p.environment AND company.realm_id=p.realm_id
      AND company.generation=p.connection_generation AND company.version=p.connection_version AND company.status='connected'
    WHERE a.environment=e.environment AND a.realm_id=e.realm_id AND a.txn_type='Invoice' AND a.txn_id=e.remote_id
      AND a.reversed=0 AND p.status='applied' AND p.effect='credit' AND p.currency='GBP'
      AND p.customer_id=${frozenCustomerRef("e.payload")}
      AND NOT EXISTS(SELECT 1 FROM quickbooks_events pending WHERE pending.environment=p.environment
        AND pending.realm_id=p.realm_id AND pending.entity='Payment' AND pending.entity_id=p.payment_id AND pending.state<>'done')
  )`;

// i, e, o are the invoice, its linked Live export and the latest observation.
// Check for a cancelled member before looking up any credit evidence.
export const CANCELLATION_REVIEW_SQL = `(CASE
  WHEN o.status IN ('voided','settled') AND o.outstanding_pence=0 THEN 0
  WHEN NOT ${cancelledOrderExists("i.seq")} THEN 0
  WHEN ${fullyCredited} THEN 0 ELSE 1 END)`;

export const CANCELLED_ORDER_IDS_SQL = `CASE WHEN ${CANCELLATION_REVIEW_SQL} THEN (
  SELECT json_group_array(order_id) FROM (SELECT cover.order_id ${cancelledOrders("i.seq")} ORDER BY cover.order_id)
) END`;

export function cancellationDetails(ids: string, admin: boolean): CancellationReview {
  return admin ? { reason: CANCELLATION_REASON, orderIds: JSON.parse(ids) } : { reason: buyerReason };
}
