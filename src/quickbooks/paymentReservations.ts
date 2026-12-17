import { reservationIntegrityIssue } from './paymentIntegrity';
import type { StaffSession, User } from '../auth';
import { staffWritePermission, type StaffWritePermission } from '../access';
import { ApiError, type Env, invalid, json, readJson } from '../http';
import { object, text, version } from '../wholesaleStore';
import {
  ambiguousAllocationReview, changedAllocationReview, competingInvoiceBaseline, heldReservationAmount, invoiceAllocation,
  invoiceBaseline, invoiceClaims, reservationAllocation, type InvoiceAllocation,
} from './paymentAllocationEvidence';
import { activeCompany, companyScope, connection, environment, resourceReader, type Connection } from './connection';
import { internalShopCustomer, internalShopReceipt } from './internalShopPayments';
import { newerPaymentEvidence } from './paymentReceipts';
import { refreshObservation } from './observations';
import type { ExportOperation } from './operationTypes';
import { HISTORY_FROZEN_CUSTOMER_REF } from './historyRouting';
import { legacyAllocationReview, ORDER_PAYMENT_CEILING, PAYABLE_ORDER } from './paymentReservationSchema';
import { settings } from './settings';
import { automaticReservationGate, automaticReservationScope, handlePaymentCapabilities, paymentCapabilities } from './paymentCapabilities';
import { receiptEvidenceHeld, splitInvoiceBusy, splitReceiptBusy } from './paymentSplitSchema';

export interface ReservationReceipt {
  environment: string; realm_id: string; payment_id: string; connection_generation: string; connection_version: number;
  customer_id: string; reference: string; currency: string; status: string; effect: string; version: number;
  unapplied_pence: number | null; observed_at: number; read_started_at: number; internal_shop: number;
}
export interface Reservation {
  id: string; order_id: string; environment: string; realm_id: string; payment_id: string; customer_id: string;
  local_customer_id: string; currency: string; amount_pence: number; applied_pence: number; requested_pence: number;
  status: 'reserved' | 'released' | 'applied' | 'review'; reason: string; invoice_id: number | null;
  provider_invoice_id: string | null; version: number; updated_at: number;
  allocation_baseline: string | null; allocation_claims: string;
}
interface Order { id: string; ceiling: number; version: number; reference: string }
interface ReserveExpectation { expectedPence: number; expectedAvailablePence: number; orderVersion: number }
export const receiptChanged = () => new ApiError(409, 'payment_changed', 'The receipt, order or reservation changed. Open the latest record to review it again.');
export const paymentBlocked = (message: string) => new ApiError(409, 'payment_review_required', message);
const orderIdentifier = /^(?:WS-)[A-F0-9]{32}$/;
const actorScope = `EXISTS(SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1 AND must_change=0)`;
const openApplication = `NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=r.id AND a.status IN ('sending','uncertain'))`;
// A receipt belongs to a reviewed accounting identity. Pairings and frozen exports may contradict
// an identity, while names, email, old aliases and learned history can only suggest an owner.
// A caller with a fenced company CTE can supply that scope instead of binding it a second time.
export const verifiedOwnerQuery = (localFilter = '', scope = 'SELECT ? AS mode,? AS realm,? AS generation') => `scope AS (${scope}),
  mapped AS MATERIALIZED (
    SELECT j.key AS local_id,j.value AS remote_id FROM scope s JOIN quickbooks_environment_mappings m
      ON m.environment=s.mode AND m.realm_id=s.realm JOIN json_each(m.data,'$.customerLinks') j WHERE j.type='text'
  ), confirmed AS MATERIALIZED (
    SELECT h.local_id,h.remote_id FROM scope s JOIN qb_history_links h ON s.mode='production' AND h.realm=s.realm AND h.generation=s.generation
  ), trusted AS MATERIALIZED (SELECT * FROM mapped UNION SELECT * FROM confirmed),
  unique_remote AS (SELECT remote_id FROM trusted GROUP BY remote_id HAVING COUNT(*)=1),
  unique_local AS (SELECT local_id FROM trusted GROUP BY local_id HAVING COUNT(*)=1),
  accounting_owners AS MATERIALIZED (
    SELECT t.local_id,t.remote_id,json_extract(c.data,'$.business') AS business FROM trusted t
    JOIN unique_remote r ON r.remote_id=t.remote_id JOIN unique_local l ON l.local_id=t.local_id CROSS JOIN scope s
    JOIN wholesale_preview c ON c.kind='customer' AND c.id=t.local_id
    WHERE ${localFilter ? `t.local_id=${localFilter} AND ` : ''}(?4 IS NULL OR t.remote_id IN (SELECT value FROM json_each(?4)))
      AND NOT EXISTS(SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=t.local_id AND a.approval_status<>'approved')
      AND NOT EXISTS(SELECT 1 FROM qb_history_aliases a WHERE s.mode='production' AND a.realm=s.realm AND a.generation=s.generation
        AND a.remote_id=t.remote_id AND (a.enabled=0 OR a.local_id<>t.local_id))
      AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere p WHERE p.environment=s.mode AND p.realm_id=s.realm
        AND p.remote_customer_id<>'' AND p.remote_customer_id=t.remote_id AND p.customer_id<>t.local_id)
      AND NOT EXISTS(SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
        WHERE e.environment=s.mode AND e.realm_id=s.realm AND e.state='linked' AND e.remote_id<>''
          AND ${HISTORY_FROZEN_CUSTOMER_REF}=t.remote_id AND i.customer_id<>t.local_id)
  ), owners AS MATERIALIZED (
    SELECT v.* FROM accounting_owners v CROSS JOIN scope s
    WHERE NOT ${internalShopCustomer('s.mode', 's.realm', 'v.remote_id')}
  )`;
export const verifiedOwners = verifiedOwnerQuery();
export const ownerBindings = (company: Connection, ids: string[]) => [company.environment, company.realm_id, company.generation, JSON.stringify(ids)] as const;

export async function verifiedPaymentCustomers(env: Env, company: Connection, ids: string[], recordedApplication = false) {
  if (!ids.length) return new Map<string, { id: string; business: string }>();
  const result = await env.DB.prepare(`WITH ${verifiedOwners} SELECT * FROM ${recordedApplication ? 'accounting_owners' : 'owners'}`)
    .bind(...ownerBindings(company, ids)).all<{ local_id: string; remote_id: string; business: string }>();
  return new Map(result.results.map(row => [row.remote_id, { id: row.local_id, business: row.business }]));
}
export const reservationDto = (row: Reservation) => ({ id: row.id, orderId: row.order_id, amountPence: row.amount_pence,
  requestedPence: row.requested_pence, appliedPence: row.applied_pence, status: row.status, reason: row.reason,
  invoiceId: row.invoice_id, providerInvoiceId: row.provider_invoice_id, version: row.version, updatedAt: row.updated_at });
const receiptScope = (company: Connection, payment: string) => [company.environment, company.realm_id, payment] as const;
const receiptCurrent = (company: Connection, receipt: ReservationReceipt) => receipt.connection_generation === company.generation &&
  receipt.connection_version === company.version;
export async function savedPaymentReceipt(env: Env, company: Connection, payment: string) {
  return env.DB.prepare(`SELECT p.*,${internalShopReceipt('p')} AS internal_shop FROM qb_payment_receipts p
    WHERE p.environment=? AND p.realm_id=? AND p.payment_id=?`)
    .bind(...receiptScope(company, payment)).first<ReservationReceipt>();
}
export async function savedReservation(env: Env, company: Connection, payment: string, id: string) {
  return env.DB.prepare('SELECT * FROM qb_payment_reservations WHERE environment=? AND realm_id=? AND payment_id=? AND id=?')
    .bind(...receiptScope(company, payment), id).first<Reservation>();
}
const activeReservations = (env: Env, company: Connection, payment: string) => env.DB.prepare(`SELECT * FROM qb_payment_reservations
  WHERE environment=? AND realm_id=? AND payment_id=? AND status IN ('reserved','applied','review') ORDER BY created_at,id`)
  .bind(...receiptScope(company, payment)).all<Reservation>();
export type ReceiptReservationRow = Reservation & { covered_invoice_id: number | null;
  invoice_number: string | null; linked_invoice_id: string | null; order_reference: string | null;
  pending_invoice_id: number | null; pending_provider_invoice_id: string | null; pending_invoice_number: string | null };

export function receiptReservationQuery(env: Env, company: Connection, paymentId: string) {
  return env.DB.prepare(`SELECT r.*,
      i.seq AS covered_invoice_id,i.invoice_number,e.remote_id AS linked_invoice_id,json_extract(o.data,'$.reference') AS order_reference,
      a.invoice_id AS pending_invoice_id,a.provider_invoice_id AS pending_provider_invoice_id,recorded.invoice_number AS pending_invoice_number
    FROM qb_payment_reservations r LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=r.order_id
    LEFT JOIN wholesale_invoice_coverage c ON c.order_id=r.order_id
    LEFT JOIN wholesale_invoices i ON i.seq=c.invoice_id AND i.customer_id=r.local_customer_id
    LEFT JOIN quickbooks_exports e ON e.environment=r.environment AND e.realm_id=r.realm_id AND e.invoice_id=i.seq AND e.state='linked'
    LEFT JOIN qb_payment_applications a ON a.reservation_id=r.id AND a.environment=r.environment AND a.realm_id=r.realm_id
      AND a.payment_id=r.payment_id AND a.status IN ('sending','uncertain')
    LEFT JOIN wholesale_invoices recorded ON recorded.seq=a.invoice_id AND recorded.customer_id=r.local_customer_id
    WHERE r.environment=? AND r.realm_id=? AND r.payment_id=? ORDER BY (r.status='released'),r.updated_at DESC,r.id LIMIT 50`)
    .bind(...receiptScope(company, paymentId));
}

export function receiptReservations(company: Connection, receipt: ReservationReceipt, rows: ReceiptReservationRow[], applyEnabled: boolean) {
  return rows.map(row => {
    const pending = row.pending_invoice_id !== null;
    const canReconcile = pending || (row.status !== 'released' && !!row.linked_invoice_id && !receipt.internal_shop);
    return { ...reservationDto(row), status: pending ? 'uncertain' : row.status,
      invoiceId: row.pending_invoice_id ?? row.invoice_id ?? row.covered_invoice_id,
      providerInvoiceId: row.pending_provider_invoice_id ?? row.provider_invoice_id,
      invoiceNumber: pending ? row.pending_invoice_number : row.invoice_number, orderReference: row.order_reference,
      canReconcile, canApply: canReconcile && row.status === 'reserved' && row.allocation_baseline !== null && !pending &&
        receiptCurrent(company, receipt) && receipt.status === 'available' && applyEnabled };
  });
}
export async function paymentReceiptNow(req: Request, env: Env, company: Connection, paymentId: string) {
  const { recheckPayment } = await import('./paymentReceipts');
  const read = await recheckPayment(req, env, company, paymentId);
  if (!read.payment) throw paymentBlocked('QuickBooks could not confirm the original receipt. Recheck it in QuickBooks.');
  await revalidatePaymentReservations(env, company, paymentId);
  const receipt = await savedPaymentReceipt(env, company, paymentId);
  if (!receipt || !receiptCurrent(company, receipt) || receipt.read_started_at < read.startedAt) throw receiptChanged();
  return { receipt, payment: read.payment, startedAt: read.startedAt };
}
async function findOrder(env: Env, localId: string, reference: string, exactId = false) {
  const match = exactId || orderIdentifier.test(reference) ? 'o.id=?' : "json_extract(o.data,'$.reference')=?";
  const rows = await env.DB.prepare(`SELECT o.id,o.version,${ORDER_PAYMENT_CEILING} AS ceiling,
      json_extract(o.data,'$.reference') AS reference FROM wholesale_preview o
    WHERE o.kind='order' AND json_extract(o.data,'$.customerId')=? AND ${match} AND ${PAYABLE_ORDER} LIMIT 2`)
    .bind(localId, reference).all<Order>();
  return rows.results.length === 1 && Number.isSafeInteger(rows.results[0].ceiling) && rows.results[0].ceiling > 0 ? rows.results[0] : null;
}
// Releasing a remainder does not erase proved pence that still pay this order.
const releasedOrderClaim = `COALESCE((SELECT CASE WHEN MAX(json_extract(span.value,'$[1]'))<=${invoiceAllocation('r.provider_invoice_id')}
    THEN SUM(json_extract(span.value,'$[1]')-json_extract(span.value,'$[0]')) END
  FROM json_each(r.allocation_claims) span WHERE EXISTS(SELECT 1 FROM qb_payment_receipts previous
    WHERE previous.environment=r.environment AND previous.realm_id=r.realm_id AND previous.payment_id=r.payment_id
      AND previous.connection_generation=p.connection_generation AND previous.connection_version=p.connection_version
      AND previous.customer_id=r.customer_id AND previous.currency=r.currency AND previous.effect='cash'
      AND previous.status IN ('available','applied'))),0)`;
const reservedAgainstOrder = `COALESCE((SELECT SUM(CASE WHEN r.status='released' THEN ${releasedOrderClaim} ELSE r.amount_pence+r.applied_pence END)
  FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.order_id=o.id),0)`;
const linkedInvoiceFunds = `COALESCE((SELECT CASE WHEN k.status IN ('unpaid','part-paid') AND k.reason='' AND k.invoice_issue=''
      THEN MAX(0,k.outstanding_pence-COALESCE((SELECT SUM(other.amount_pence) FROM wholesale_invoice_coverage all_orders
        JOIN qb_payment_reservations other ON other.order_id=all_orders.order_id
        WHERE all_orders.invoice_id=c.invoice_id AND other.environment=p.environment AND other.realm_id=p.realm_id
          AND other.status IN ('reserved','review')),0)) ELSE 0 END
    FROM wholesale_invoice_coverage c JOIN quickbooks_exports e ON e.invoice_id=c.invoice_id AND e.environment=p.environment
      AND e.realm_id=p.realm_id AND e.state='linked' LEFT JOIN quickbooks_observations k ON k.export_id=e.id WHERE c.order_id=o.id),p.unapplied_pence)`;
const assignedFromReceipt = `COALESCE((SELECT SUM(${heldReservationAmount('r')}) FROM qb_payment_reservations r
  WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.payment_id=p.payment_id AND r.status IN ('reserved','review')),0)`;

function reservationEligibility(env: Env, company: Connection, receipt: ReservationReceipt, owner: string, order: Order, actor: string, auto: boolean) {
  const sql = `WITH ${verifiedOwners}, eligible AS (
      SELECT p.*,o.id AS order_id,${invoiceBaseline} AS baseline,p.unapplied_pence-${assignedFromReceipt} AS available,
        MIN(p.unapplied_pence-${assignedFromReceipt},${ORDER_PAYMENT_CEILING}-${reservedAgainstOrder},${linkedInvoiceFunds}) AS cap
      FROM qb_payment_receipts p CROSS JOIN wholesale_preview o
      JOIN owners v ON v.remote_id=p.customer_id AND v.local_id=json_extract(o.data,'$.customerId')
      WHERE p.environment=? AND p.realm_id=? AND p.payment_id=? AND p.version=?
        AND p.connection_generation=? AND p.connection_version=? AND p.status='available' AND p.effect='cash' AND p.currency='GBP'
        AND p.customer_id=? AND v.local_id=? AND o.id=? AND o.version=? AND o.kind='order' AND ${PAYABLE_ORDER}
        AND ${activeCompany} AND NOT ${newerPaymentEvidence} AND NOT ${reservationIntegrityIssue}
        AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.order_id=o.id AND x.environment=p.environment AND x.realm_id=p.realm_id)
        AND ${auto ? `p.reference=? AND ${automaticReservationGate} AND NOT EXISTS(SELECT 1 FROM wholesale_invoice_coverage c WHERE c.order_id=o.id)
          AND (p.reference=o.id OR 1=(SELECT COUNT(*) FROM wholesale_preview q WHERE q.kind='order'
            AND json_extract(q.data,'$.customerId')=v.local_id AND json_extract(q.data,'$.reference')=p.reference
            AND json_extract(q.data,'$.preview')=0 AND json_extract(q.data,'$.deletedAt') IS NULL
            AND json_extract(q.data,'$.status') IS NOT 'Cancelled' AND substr(q.id,1,3)='WS-'))` : actorScope}
        AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=p.environment AND a.realm_id=p.realm_id
          AND a.payment_id=p.payment_id AND a.status IN ('sending','uncertain'))
        AND NOT ${receiptEvidenceHeld('p')} AND NOT ${splitReceiptBusy('p')} AND NOT EXISTS(SELECT 1 FROM wholesale_invoice_coverage sc
          WHERE sc.order_id=o.id AND ${splitInvoiceBusy('p.environment', 'p.realm_id', 'sc.invoice_id')})
        AND NOT EXISTS(SELECT 1 FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id
          AND r.payment_id=p.payment_id AND ${auto ? '1=1' : "r.order_id=o.id AND r.status IN ('reserved','review')"})
    )`;
  const args = [...ownerBindings(company, [receipt.customer_id]), ...receiptScope(company, receipt.payment_id), receipt.version,
    company.generation, company.version, receipt.customer_id, owner, order.id, order.version, ...companyScope(company),
    ...(auto ? [receipt.reference, ...automaticReservationScope(env, company)] : [actor])];
  return { sql, args };
}

async function insertReservation(env: Env, company: Connection, receipt: ReservationReceipt, owner: string, order: Order, actor: string, permission?: StaffWritePermission, expected?: ReserveExpectation) {
  const { sql, args } = reservationEligibility(env, company, receipt, owner, order, actor, !permission);
  const now = Date.now();
  // Recheck eligibility and the confirmed amounts inside the insert in case another hold arrives.
  return env.DB.prepare(`${sql} INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
      amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    SELECT ?,environment,realm_id,payment_id,order_id,?,customer_id,currency,cap,cap,'reserved',?,?,?,baseline FROM eligible WHERE cap>0
      ${expected ? 'AND cap=? AND available=?' : ''}${permission?.sql ?? ''}
    ON CONFLICT DO NOTHING RETURNING *`)
    .bind(...args, crypto.randomUUID(), owner, now, now, actor, ...(expected ? [expected.expectedPence, expected.expectedAvailablePence] : []),
      ...(permission?.args ?? [])).first<Reservation>();
}

export async function maybeAutoReservePayment(env: Env, company: Connection, receipt: ReservationReceipt) {
  if (receipt.internal_shop || !receipt.reference || receipt.status !== 'available' || receipt.currency !== 'GBP' || !receipt.unapplied_pence ||
      !receiptCurrent(company, receipt) || !(await paymentCapabilities(env, company)).autoReserve) return;
  const owner = (await verifiedPaymentCustomers(env, company, [receipt.customer_id])).get(receipt.customer_id);
  const order = owner && await findOrder(env, owner.id, receipt.reference);
  if (!owner || !order) return;
  const exists = await env.DB.prepare(`SELECT 1 FROM qb_payment_reservations WHERE environment=? AND realm_id=? AND payment_id=? LIMIT 1`)
    .bind(...receiptScope(company, receipt.payment_id)).first();
  if (exists) return;
  const { machineRequest } = await import('./jobs');
  await verifyRemoteCustomer(machineRequest(env), env, company, receipt.customer_id);
  await insertReservation(env, company, receipt, owner.id, order, 'Exact QuickBooks order reference');
}

async function verifyRemoteCustomer(req: Request, env: Env, company: Connection, customerId: string) {
  if (!/^\d{1,32}$/.test(customerId)) throw paymentBlocked('Review the QuickBooks accounting customer before reserving this receipt.');
  const resources = await resourceReader(req, env, company);
  const customer = (await resources.read(`/customer/${customerId}?minorversion=75`)).Customer;
  await resources.check();
  if (String(customer?.Id ?? '') !== customerId || customer?.Active !== true || (customer.CurrencyRef?.value ?? company.currency) !== 'GBP') {
    throw paymentBlocked('QuickBooks did not confirm this as an active GBP accounting customer.');
  }
}

async function reserve(req: Request, env: Env, company: Connection, receipt: ReservationReceipt, actor: User, orderReference: string,
  permission: StaffWritePermission, preview: boolean, expected?: ReserveExpectation) {
  const fresh = await paymentReceiptNow(req, env, company, receipt.payment_id);
  if (fresh.receipt.internal_shop) throw paymentBlocked('Internal shop receipts cannot be used as wholesale credit.');
  if (!fresh.payment || fresh.receipt.status !== 'available' || fresh.receipt.currency !== 'GBP' ||
      !fresh.receipt.unapplied_pence || fresh.receipt.customer_id !== receipt.customer_id) {
    throw paymentBlocked('QuickBooks could not confirm unapplied GBP funds for this accounting customer.');
  }
  if (fresh.receipt.version !== receipt.version) throw receiptChanged();
  const owner = (await verifiedPaymentCustomers(env, company, [fresh.receipt.customer_id])).get(fresh.receipt.customer_id);
  const order = owner && await findOrder(env, owner.id, orderReference, Boolean(expected));
  if (!owner || !order) throw paymentBlocked('Choose one saved order belonging to the confirmed accounting customer.');
  if (expected && expected.orderVersion !== order.version) throw receiptChanged();
  const matched = await env.DB.prepare(`SELECT doc_number,remote_id FROM wholesale_invoiced_elsewhere
    WHERE order_id=? AND environment=? AND realm_id=?`)
    .bind(order.id, company.environment, company.realm_id).first<{ doc_number: string; remote_id: string }>();
  if (matched) throw paymentBlocked(`Review or allocate this receipt in QuickBooks against historical invoice ${matched.doc_number || matched.remote_id}.`);
  const linked = await env.DB.prepare(`SELECT e.* FROM wholesale_invoice_coverage c JOIN quickbooks_exports e ON e.invoice_id=c.invoice_id
    WHERE c.order_id=? AND e.environment=? AND e.realm_id=? AND e.state='linked'`)
    .bind(order.id, company.environment, company.realm_id).first<ExportOperation>();
  await Promise.all([verifyRemoteCustomer(req, env, company, receipt.customer_id), linked ? refreshObservation(req, env, linked, company) : null]);
  if (preview) {
    const { sql, args } = reservationEligibility(env, company, fresh.receipt, owner.id, order, actor.id, false);
    const quote = await env.DB.prepare(`${sql} SELECT cap,available FROM eligible WHERE cap>0`).bind(...args).first<{cap: number; available: number}>();
    await permission.check(env);
    if (!quote) throw paymentBlocked('No funds remain available for this order, or the receipt or order changed.');
    return { orderId: order.id, orderReference: order.reference || order.id, orderVersion: order.version,
      orderTotalPence: order.ceiling, amountPence: quote.cap, availablePence: quote.available, remainingPence: quote.available - quote.cap };
  }
  const saved = await insertReservation(env, company, fresh.receipt, owner.id, order, actor.id, permission, expected);
  if (!saved) await permission.check(env);
  if (!saved && expected) throw receiptChanged();
  if (!saved) throw paymentBlocked('No funds remain available for this order, or the receipt or order changed.');
  return { reservation: reservationDto(saved), status: saved.status };
}

async function release(env: Env, company: Connection, receipt: ReservationReceipt, row: Reservation, actor: User, permission: StaffWritePermission) {
  const saved = await env.DB.prepare(`UPDATE qb_payment_reservations AS r SET status=CASE WHEN applied_pence>0 AND status='reserved' THEN 'applied' ELSE 'released' END,
      amount_pence=0,reason='Released after Admin review.',version=version+1,updated_at=?,updated_by=?
    WHERE r.id=? AND r.version=? AND r.status IN ('reserved','review') AND ${openApplication}
      AND EXISTS(SELECT 1 FROM qb_payment_receipts WHERE environment=r.environment AND realm_id=r.realm_id AND payment_id=r.payment_id AND version=?)
      AND ${activeCompany} AND ${actorScope}${permission.sql} RETURNING *`)
    .bind(Date.now(), actor.id, row.id, row.version, receipt.version, ...companyScope(company), actor.id, ...permission.args).first<Reservation>();
  if (!saved) await permission.check(env);
  if (!saved) throw receiptChanged();
  return { reservation: reservationDto(saved), status: saved.status };
}

export async function handlePaymentReservation(req: Request, env: Env, action: string, user: User, session?: StaffSession) {
  const operation = /^\/receipts\/(\d{1,32})\/(reserve-preview|reserve|release|reconcile|apply)$/.exec(action);
  const ready = action === '/receipts/application-readiness' && req.method === 'GET';
  const approve = action === '/receipts/application-approve' && req.method === 'POST';
  const pause = action === '/receipts/application-pause' && req.method === 'POST';
  const capabilities = action === '/receipts/capabilities' && ['GET','POST'].includes(req.method);
  if (!ready && !approve && !pause && !capabilities && (!operation || req.method !== 'POST')) return null;
  if (user.role !== 'admin') throw new ApiError(403, 'permission_denied', 'Only Admins can review payment reservations.');
  const params = new URL(req.url).searchParams;
  const mode = environment(params.get('env') || params.get('environment') || (await settings(env)).active_environment);
  const company = await connection(env, mode);
  if (!company?.realm_id || company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP') {
    throw paymentBlocked('Connect and confirm the UK QuickBooks company before reviewing this payment.');
  }
  if (params.get('realmId') !== company.realm_id) throw paymentBlocked('Open this receipt in the currently connected QuickBooks company.');
  const permission = await staffWritePermission(req, env, user, 'admin', session);
  if (capabilities) return handlePaymentCapabilities(req, env, company, user, permission);
  if (ready || approve || pause) return (await import('./paymentApplications')).handleApplicationReadiness(req, env, company, user, ready ? 'read' : approve ? 'approve' : 'pause', permission);
  const [ , paymentId, verb ] = operation!;
  const body = object(await readJson(req, 4096));
  const receipt = await savedPaymentReceipt(env, company, paymentId);
  if (!receipt) throw new ApiError(404, 'not_found', 'This receipt was not found in the connected QuickBooks company.');
  if (receipt.version !== version(body.version)) throw receiptChanged();
  if (verb === 'reserve' || verb === 'reserve-preview') {
    if (receipt.internal_shop) throw paymentBlocked('Internal shop receipts cannot be used as wholesale credit.');
    const expected = verb === 'reserve' && body.expectedPence !== undefined ? {
      expectedPence: version(body.expectedPence), expectedAvailablePence: version(body.expectedAvailablePence), orderVersion: version(body.orderVersion),
    } : undefined;
    return json(await reserve(req, env, company, receipt, user, text(body.orderId, 'the exact order reference', 80, true), permission, verb === 'reserve-preview', expected));
  }
  const row = await savedReservation(env, company, paymentId, text(body.reservationId, 'the reservation', 36, true));
  if (!row && receipt.internal_shop && verb === 'apply') throw paymentBlocked('Internal shop receipts cannot be used as wholesale credit.');
  if (!row) throw new ApiError(404, 'not_found', 'This receipt has no such reservation.');
  if (row.version !== version(body.reservationVersion)) throw receiptChanged();
  if (verb === 'release') return json(await release(env, company, receipt, row, user, permission));
  const { reviewPaymentApplication } = await import('./paymentApplications');
  await permission.check(env);
  const result = await reviewPaymentApplication(req, env, company, receipt, row, user, verb === 'apply', permission);
  await permission.check(env);
  return json(result, result.status === 'uncertain' ? 202 : 200);
}

/** Rebase local holds only after the company-scoped projection accepts a provider observation. */
export async function revalidatePaymentReservations(env: Env, company: Connection, paymentId: string) {
  const receipt = await savedPaymentReceipt(env, company, paymentId);
  if (!receipt || !receiptCurrent(company, receipt)) return;
  const [active, application] = await Promise.all([activeReservations(env, company, paymentId),
    env.DB.prepare(`SELECT 1 FROM qb_payment_applications WHERE environment=? AND realm_id=? AND payment_id=? AND status IN ('sending','uncertain') LIMIT 1`)
      .bind(...receiptScope(company, paymentId)).first()]);
  if (!active.results.length || application) return;
  const owner = (await verifiedPaymentCustomers(env, company, [receipt.customer_id])).get(receipt.customer_id);
  const evidence = await Promise.all(active.results.map(async row => {
    const [order, possible] = await Promise.all([
      findOrder(env, row.local_customer_id, row.order_id),
      env.DB.prepare(`SELECT e.remote_id AS invoice_id,${invoiceAllocation('e.remote_id')} AS total,
          ${invoiceClaims('e.remote_id')} AS claims,${competingInvoiceBaseline('e.remote_id')} AS competing_baseline
        FROM qb_payment_reservations r JOIN wholesale_invoice_coverage c ON c.order_id=r.order_id
        JOIN quickbooks_exports e ON e.invoice_id=c.invoice_id AND e.environment=r.environment AND e.realm_id=r.realm_id AND e.state='linked'
        WHERE r.id=? AND e.remote_id<>''`).bind(row.id).first<InvoiceAllocation & { invoice_id: string }>(),
    ]);
    const delta = row.allocation_baseline && possible ? reservationAllocation(row.allocation_baseline, possible.invoice_id, possible) : null;
    return { row, order, possible, delta };
  }));
  // Keep every hold while a new invoice allocation still needs attribution. The
  // reduced provider unapplied balance may already reflect those same holds.
  const awaitingInvoice = evidence.some(({ row, delta }) => row.amount_pence > 0 && !!delta?.unclaimed?.length);
  let remaining = receipt.unapplied_pence ?? 0;
  for (const { row, order, possible, delta } of evidence) {
    let { status, reason, amount_pence: amount, applied_pence: applied } = row;
    if (receipt.status === 'void' || receipt.status === 'deleted' || receipt.customer_id !== row.customer_id || receipt.currency !== row.currency || !order) {
      status = row.applied_pence ? 'review' : 'released';
      amount = 0;
      reason = !order ? 'The reserved order is no longer eligible.' : 'QuickBooks changed or removed this receipt. Review any previous application.';
    } else if (receipt.internal_shop && status === 'reserved') {
      status = 'review';
      reason = 'This order has a reservation against an internal shop receipt.';
    } else if ((!receipt.internal_shop && (!owner || owner.id !== row.local_customer_id)) || receipt.status === 'review' || receipt.effect !== 'cash') {
      status = 'review';
      reason = 'QuickBooks has not confirmed the funds and accounting customer.';
    } else if (row.allocation_baseline === null) {
      status = 'review';
      if (row.allocation_claims === '[]') {
        amount += applied;
        applied = 0;
      }
      reason = legacyAllocationReview;
    } else if ((row.applied_pence > 0 && possible?.invoice_id !== row.provider_invoice_id) || (delta && delta.unclaimed === null)) {
      status = 'review';
      reason = changedAllocationReview;
    } else if (!receipt.internal_shop && row.amount_pence > 0 && delta?.unclaimed?.length) {
      status = 'review';
      reason = delta.exclusive?.length ? 'QuickBooks shows an allocation to this order’s invoice. Recheck the invoice balance to confirm it.'
        : ambiguousAllocationReview;
    } else if (!receipt.internal_shop && !awaitingInvoice) {
      amount = Math.min(row.amount_pence, remaining, Math.max(0, order.ceiling - row.applied_pence));
      status = amount ? 'reserved' : row.applied_pence ? 'applied' : 'released';
      if (amount < row.amount_pence) reason = 'The confirmed unapplied funds or saved order amount fell.';
      else if (row.status === 'review') reason = '';
    }
    const retained = reason === changedAllocationReview ? amount + applied : amount;
    remaining = Math.max(0, remaining - retained);
    if (status === row.status && reason === row.reason && amount === row.amount_pence && applied === row.applied_pence) continue;
    await env.DB.prepare(`UPDATE qb_payment_reservations AS r SET status=?,reason=?,amount_pence=?,applied_pence=?,version=version+1,updated_at=?,updated_by='QuickBooks receipt check'
      WHERE r.id=? AND r.version=? AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=r.environment
        AND a.realm_id=r.realm_id AND a.payment_id=r.payment_id AND a.status IN ('sending','uncertain'))
        AND EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=r.environment AND p.realm_id=r.realm_id AND p.payment_id=r.payment_id AND p.version=? AND NOT ${newerPaymentEvidence})
        AND ${activeCompany}`)
      .bind(status, reason, amount, applied, Date.now(), row.id, row.version, receipt.version, ...companyScope(company)).run();
  }
}
