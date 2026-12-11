import type { Env } from '../http';
import { connection, type Connection } from './connection';
import { HISTORY_FROZEN_CUSTOMER_REF } from './historyRouting';
import { internalShopReceipt } from './internalShopPayments';
import { verifiedOwnerQuery } from './paymentReservations';
import { splitReceiptReferences } from './paymentSplitReferences';

interface Candidate {
  paymentId: string;
  realmId: string;
  reference: string;
  invoiceNumber: string;
}

export function incomingInvoiceReceipt(env: Env, invoice: { id: number; number: string; customerId: string }, knownCompany?: Connection) {
  return incomingAccountReceipt(env, invoice.customerId, [invoice], knownCompany);
}

export async function incomingAccountReceipt(env: Env, customerId: string, invoices: { id: number; number: string }[], knownCompany?: Connection) {
  if (!invoices.length) return null;
  const company = knownCompany ?? await connection(env, 'production');
  if (company?.environment !== 'production' || company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP') return null;
  const matches = invoices.map(invoice => ({ id: invoice.id, number: invoice.number.trim().toUpperCase() }));
  const { results } = await env.DB.prepare(`WITH ${verifiedOwnerQuery('?5')}
    SELECT p.payment_id AS paymentId,p.realm_id AS realmId,p.reference,sc.value->>'$.number' AS invoiceNumber
    FROM quickbooks_exports e
    JOIN json_each(?6) sc ON sc.value->>'$.id'=e.invoice_id
    JOIN quickbooks_connections c ON c.environment=e.environment AND c.realm_id=e.realm_id
    JOIN quickbooks_observations o ON o.export_id=e.id AND o.status IN ('unpaid','part-paid')
      AND o.outstanding_pence>0 AND o.reason='' AND o.invoice_issue=''
    JOIN owners v ON v.local_id=?5 AND v.remote_id=${HISTORY_FROZEN_CUSTOMER_REF}
    JOIN qb_payment_receipts p ON p.environment=e.environment AND p.realm_id=e.realm_id AND p.customer_id=v.remote_id
      AND p.connection_generation=c.generation AND p.connection_version=c.version
    WHERE e.environment=?1 AND e.realm_id=?2 AND e.state='linked' AND e.remote_id<>''
      AND c.status='connected' AND c.generation=?3 AND c.version=?7
      AND p.status='available' AND p.effect='cash' AND p.currency='GBP' AND p.unapplied_pence>0 AND NOT ${internalShopReceipt('p')}
      AND NOT EXISTS(SELECT 1 FROM qb_payment_allocations a WHERE a.environment=p.environment AND a.realm_id=p.realm_id
        AND a.payment_id=p.payment_id AND a.txn_type='Invoice' AND a.txn_id=e.remote_id AND a.reversed=0 AND a.amount_pence>0)
      AND instr(upper(p.reference),sc.value->>'$.number')>0
    ORDER BY p.txn_date DESC,p.payment_id DESC`)
    .bind(company.environment, company.realm_id, company.generation, null, customerId, JSON.stringify(matches), company.version).all<Candidate>();
  const receipt = results.find(candidate => splitReceiptReferences(candidate.reference).includes(candidate.invoiceNumber));
  return receipt ? { paymentId: receipt.paymentId, realmId: receipt.realmId } : null;
}
