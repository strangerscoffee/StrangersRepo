type Range = [start: number, end: number];

export const changedAllocationReview = 'The QuickBooks allocation changed. Recheck the original receipt and invoice.';
export const ambiguousAllocationReview = 'QuickBooks shows a new allocation to an invoice with multiple eligible order holds. Review the allocation before releasing a hold.';

export const heldReservationAmount = (row: string) => `(${row}.amount_pence+CASE
  WHEN ${row}.reason='${changedAllocationReview}' OR (${row}.allocation_baseline IS NULL AND ${row}.allocation_claims='[]')
  THEN ${row}.applied_pence ELSE 0 END)`;

const receiptMatch = (table: string, receipt: string) => `${table}.environment=${receipt}.environment
  AND ${table}.realm_id=${receipt}.realm_id AND ${table}.payment_id=${receipt}.payment_id`;
const activeInvoiceLinks = (receipt: string) => `FROM qb_payment_allocations a
  WHERE ${receiptMatch('a', receipt)} AND a.txn_type='Invoice' AND a.reversed=0`;

export const invoiceBaseline = `(SELECT json_group_array(json_array(txn_id,total)) FROM (
  SELECT txn_id,SUM(a.amount_pence) AS total ${activeInvoiceLinks('p')} GROUP BY txn_id ORDER BY txn_id
))`;
export const invoiceAllocation = (invoice: string) => `COALESCE((SELECT SUM(a.amount_pence)
  ${activeInvoiceLinks('r')} AND a.txn_id=${invoice}),0)`;

const baselineForInvoice = (row: string, invoice: string) => `COALESCE((SELECT json_extract(entry.value,'$[1]')
  FROM json_each(${row}.allocation_baseline) entry WHERE json_extract(entry.value,'$[0]')=${invoice}),0)`;

// Ranges record which part of the cumulative Payment/Invoice total already belongs
// to an order, even after its hold is released. Their order is also the write fence.
export const invoiceClaims = (invoice: string) => `(SELECT json_group_array(json(span)) FROM (
  SELECT claim.value AS span FROM qb_payment_reservations other JOIN json_each(other.allocation_claims) claim
  WHERE ${receiptMatch('other', 'r')} AND other.provider_invoice_id=${invoice}
  ORDER BY json_extract(claim.value,'$[0]'),json_extract(claim.value,'$[1]')
))`;

export const competingInvoiceBaseline = (invoice: string) => `(SELECT MIN(${baselineForInvoice('other', 'other_export.remote_id')})
  FROM qb_payment_reservations other JOIN wholesale_invoice_coverage c ON c.order_id=other.order_id
  JOIN quickbooks_exports other_export ON other_export.invoice_id=c.invoice_id AND other_export.environment=other.environment
    AND other_export.realm_id=other.realm_id AND other_export.state='linked' AND other_export.remote_id=${invoice}
  WHERE ${receiptMatch('other', 'r')} AND other.id<>r.id AND other.status IN ('reserved','review') AND other.amount_pence>0
    AND (other.provider_invoice_id IS NULL OR other.provider_invoice_id=other_export.remote_id))`;

export interface InvoiceAllocation {
  total: number;
  claims: string;
  competing_baseline: number | null;
}

export function unclaimedAllocation(baseline: number, current: number, claims: Range[], ceiling = current): Range[] | null {
  if (current < baseline) return null;
  const available: Range[] = [];
  let start = baseline;
  for (const [from, to] of claims) {
    if (to > current) return null;
    if (from > start && ceiling > start) available.push([start, Math.min(from, ceiling)]);
    start = Math.max(start, to);
  }
  if (ceiling > start) available.push([start, ceiling]);
  return available;
}

export function allocationToClaim(ranges: Range[], limit: number): Range[] {
  const claimed: Range[] = [];
  for (const [start, end] of ranges) {
    if (limit <= 0) break;
    const amount = Math.min(end - start, limit);
    claimed.push([start, start + amount]);
    limit -= amount;
  }
  return claimed;
}

export const claimedAmount = (ranges: Range[]) => ranges.reduce((sum, [start, end]) => sum + end - start, 0);

export function reservationAllocation(
  baseline: string, invoice: string, { total, claims, competing_baseline }: InvoiceAllocation,
) {
  const floor = new Map<string, number>(JSON.parse(baseline)).get(invoice) ?? 0;
  const claimed: Range[] = JSON.parse(claims);
  return {
    unclaimed: unclaimedAllocation(floor, total, claimed),
    exclusive: unclaimedAllocation(floor, total, claimed, Math.min(total, competing_baseline ?? total)),
  };
}
