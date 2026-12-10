/** The location attached to the historical order controls branch attribution. */
export const orderLocation = (alias: string) =>
  `COALESCE(NULLIF(json_extract(${alias}.data,'$.locationSnapshot.id'),''),NULLIF(json_extract(${alias}.data,'$.locationId'),''),'primary')`;

export function branchCoverage(onlyInvoice = false) {
  return `SELECT c.invoice_id,COUNT(*) AS covered,COUNT(booked.id) AS known,
    COUNT(*) FILTER (WHERE booked.id IS NOT NULL AND ${orderLocation("booked")} = ?) AS matched
    FROM wholesale_invoices owned JOIN wholesale_invoice_coverage c ON c.invoice_id=owned.seq
    LEFT JOIN wholesale_preview booked ON booked.kind='order' AND booked.id=c.order_id
      AND json_extract(booked.data,'$.customerId')=owned.customer_id AND json_extract(booked.data,'$.preview')=0
    WHERE owned.customer_id=?${onlyInvoice ? " AND owned.seq=?" : ""} GROUP BY c.invoice_id`;
}

export const branchVisibility = `CASE WHEN c.matched>0 AND c.matched=c.covered THEN 'branch'
  WHEN c.matched>0 THEN 'shared'
  WHEN COALESCE(c.known,0)=0 AND COALESCE(c.covered,0)<=1 AND substr(i.order_id,1,3)='WS-'
    AND COALESCE(json_array_length(i.data,'$.orderIds'),0)<=1
    AND json_extract(i.data,'$.deliveryLocation.id')=? THEN 'branch' END`;

export function scopedBranchInvoices(customer: string, branch: string) {
  return {
    sql: `SELECT i.seq,${branchVisibility} AS visibility FROM wholesale_invoices i
      LEFT JOIN (${branchCoverage()}) c ON c.invoice_id=i.seq WHERE i.customer_id=?`,
    args: [branch, branch, customer, customer],
  };
}
