import { zeroNonCash, zeroNonCashObligation } from './paymentReceipts';
import { internalShopReceipt } from './internalShopPayments';

// Use the same company and payment keys as the reservation and allocation fences.
const sameReceipt = (row: string) => `${row}.environment=p.environment AND ${row}.realm_id=p.realm_id
  AND ${row}.payment_id=p.payment_id`;
const holds = `FROM qb_payment_reservations guard_hold WHERE ${sameReceipt('guard_hold')}`;
const reserved = "guard_hold.status IN ('reserved','review') AND guard_hold.amount_pence>0";

// Claims are intervals of cumulative receipt allocation per invoice. Two intervals
// may touch, but a penny cannot belong to more than one order, even after release.
const invalidClaims = `EXISTS(
  SELECT 1 FROM (
    SELECT r.provider_invoice_id, json_extract(c.value,'$[0]') AS start_pence,
      json_extract(c.value,'$[1]') AS end_pence,
      json_type(c.value,'$[0]') AS start_type, json_type(c.value,'$[1]') AS end_type,
      MAX(json_extract(c.value,'$[1]')) OVER (PARTITION BY r.provider_invoice_id
        ORDER BY json_extract(c.value,'$[0]'),r.id,c.key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end
    FROM qb_payment_reservations r
    JOIN json_each(CASE WHEN json_valid(r.allocation_claims) THEN r.allocation_claims ELSE '[]' END) c
    WHERE ${sameReceipt('r')} AND c.type='array'
  ) span WHERE start_type IS NOT 'integer' OR end_type IS NOT 'integer' OR provider_invoice_id IS NULL OR provider_invoice_id=''
    OR start_pence<0 OR end_pence<=start_pence OR start_pence<previous_end OR end_pence>COALESCE((
      SELECT SUM(a.amount_pence) FROM qb_payment_allocations a WHERE ${sameReceipt('a')}
        AND a.txn_type='Invoice' AND a.txn_id=span.provider_invoice_id AND a.reversed=0
    ),0)
)`;

// Null and changed provider evidence follow the existing review flow. Keep a
// discrepancy read-only here so a release or a provider recheck can still recover it.
export const reservationIntegrityIssue = `(CASE WHEN ${zeroNonCash('p')} THEN ${zeroNonCashObligation}
  WHEN p.effect='cash' AND p.status IN ('available','applied')
  AND EXISTS(SELECT 1 ${holds}) THEN (
    COALESCE((SELECT SUM(guard_hold.amount_pence) ${holds} AND ${reserved}),0)>p.unapplied_pence
    OR (${internalShopReceipt('p')} AND EXISTS(SELECT 1 ${holds} AND ${reserved}))
    OR EXISTS(SELECT 1 ${holds} AND (
      NOT EXISTS(SELECT 1 FROM qb_payment_reservation_audit audit WHERE audit.reservation_id=guard_hold.id AND audit.version=guard_hold.version
        AND audit.amount_pence=guard_hold.amount_pence AND audit.applied_pence=guard_hold.applied_pence AND audit.status=guard_hold.status)
      OR CASE WHEN json_valid(guard_hold.allocation_claims) THEN json_type(guard_hold.allocation_claims)<>'array'
        OR EXISTS(SELECT 1 FROM json_each(guard_hold.allocation_claims) c WHERE c.type<>'array') ELSE 1 END
    ))
    OR ${invalidClaims}
  ) ELSE 0 END)`;

export const allocationIntegrityReview = 'An allocation check found a difference. Recheck the original QuickBooks receipt and review its order holds.';
