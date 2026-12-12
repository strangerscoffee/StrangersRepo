import { reservationIntegrityIssue } from './paymentIntegrity';
import type { User } from '../auth';
import type { StaffWritePermission } from '../access';
import { type Env, json, readJson } from '../http';
import { object, version } from '../wholesaleStore';
import { activeCompany, companyScope, resourceReader, writeWasRefused, type Connection } from './connection';
import {
  allocationToClaim, ambiguousAllocationReview, changedAllocationReview, claimedAmount, competingInvoiceBaseline,
  invoiceAllocation, invoiceClaims, reservationAllocation, unclaimedAllocation, type InvoiceAllocation,
} from './paymentAllocationEvidence';
import { observe } from './observations';
import { invoicePaymentIds } from './paymentLinks';
import { newerPaymentEvidence } from './paymentReceipts';
import type { ExportOperation } from './operationTypes';
import type { Reservation, ReservationReceipt } from './paymentReservations';
import { ownerBindings, paymentBlocked, paymentReceiptNow, receiptChanged, reservationDto, revalidatePaymentReservations, savedReservation, verifiedOwners, verifiedPaymentCustomers } from './paymentReservations';
import { legacyAllocationReview, ORDER_PAYMENT_CEILING, PAYABLE_ORDER } from './paymentReservationSchema';
import { decimalPence } from './preview';
import { readiness } from './settings';
import { paymentCapabilities, realPaymentProvider, sandboxApplicationGate, sandboxApplicationScope } from './paymentCapabilities';
import { splitInvoiceBusy, splitReceiptBusy } from './paymentSplitSchema';

interface Target extends ExportOperation { order_version: number | null; order_ceiling: number; order_eligible: number }
interface Application {
  id: string; status: string; reason: string; reservation_id: string; environment: string; realm_id: string; payment_id: string;
  invoice_id: number; provider_invoice_id: string; amount_pence: number; payment_before_pence: number; invoice_before_pence: number;
  baseline_links: string; actor: string; created_at: number; submitted_at: number; payment_token: string;
  export_id: number;
}
interface Link { TxnType: 'Invoice'; TxnId: string }
export interface Line { Amount: number | string; LinkedTxn: [Link] }
const reviewApplication = 'QuickBooks has not confirmed the application. Check the original receipt and invoice before taking any further action.';
export const admin = `EXISTS(SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1 AND must_change=0)`;
const verifiedApplicationOwner = (recorded = false) => `EXISTS(SELECT 1 FROM ${recorded ? 'accounting_owners' : 'owners'} owner
  WHERE owner.local_id=r.local_customer_id AND owner.remote_id=r.customer_id)`;
const ownerStillVerified = verifiedApplicationOwner();
const outboundOwner = `EXISTS(SELECT 1 FROM quickbooks_environment_mappings m, json_each(m.data,'$.customerLinks') k
  WHERE m.environment=r.environment AND m.realm_id=r.realm_id AND k.key=r.local_customer_id AND k.value=r.customer_id)`;
const sending = "status IN ('sending','uncertain')";
const paymentIds = /^\d{1,32}$/;

const realSandboxProof = `proof.environment='sandbox' AND proof.provider='intuit-sandbox' AND proof.status='confirmed'
  AND proof.submitted_at>0 AND proof.checked_at>=proof.submitted_at`;
const realSandboxSplitProof = `${realSandboxProof} AND json_array_length(proof.targets)>=2 AND proof.before_pence>proof.after_pence`;
const matchingSplitProof = `EXISTS(SELECT 1 FROM qb_payment_splits proof WHERE proof.id=l.split_proof_id AND ${realSandboxSplitProof})`;
const liveApprovalMatch = `FROM qb_payment_live_approval l
  JOIN qb_payment_applications proof ON proof.id=l.sandbox_application_id
  JOIN quickbooks_settings s ON s.id=1 AND s.version=l.settings_version AND s.active_environment='production' AND s.live_approval IS NOT NULL
  JOIN users approver ON approver.id=l.reviewer AND approver.role='admin' AND approver.active=1 AND approver.must_change=0
  WHERE l.realm_id=? AND l.generation=? AND l.connection_version=? AND l.paused_at=0 AND ${realSandboxProof}`;
const approvalScope = (company: Connection) => [company.realm_id, company.generation, company.version] as const;
type LiveReadiness = Awaited<ReturnType<typeof readiness>>;
type ApplicationAuthorization = { gate: string; scope: readonly (string | number)[] };
const financialRevisions = `EXISTS(SELECT 1 FROM quickbooks_environment_mappings WHERE environment='production' AND realm_id=? AND version=?)
  AND EXISTS(SELECT 1 FROM wholesale_invoice_settings WHERE id=1 AND version=?)`;
const financialScope = (live: LiveReadiness) => [live.connection.realm_id, live.mappingVersion, live.invoiceSettingsVersion] as const;
const reviewedSettings = `AND s.version=? AND EXISTS(SELECT 1 FROM users reviewer
  WHERE reviewer.id=json_extract(CASE WHEN json_valid(s.live_approval) THEN s.live_approval END,'$.by')
    AND reviewer.role='admin' AND reviewer.active=1) AND ${financialRevisions}`;
const liveApproval = (split = false) => `EXISTS(SELECT 1 ${liveApprovalMatch} ${reviewedSettings} AND l.version=?
  ${split ? `AND ${matchingSplitProof}` : ''})`;

const matchingReadiness = (company: Connection, live: LiveReadiness) => live.ready && live.settings.active_environment === 'production' &&
  live.connection.realm_id === company.realm_id && live.connection.version === company.version && live.connection.generation === company.generation;

const liveDecisionScope = (company: Connection, live: LiveReadiness) => [...approvalScope(company), live.settings.version, ...financialScope(live)] as const;
const liveApprovalVersion = (env: Env, company: Connection, live: LiveReadiness, split = false) => env.DB.prepare(`SELECT l.version
  ${liveApprovalMatch} ${reviewedSettings} ${split ? `AND ${matchingSplitProof}` : ''}`)
  .bind(...liveDecisionScope(company, live)).first<number>('version');

export async function applicationAuthorization(req: Request, env: Env, company: Connection, split = false): Promise<ApplicationAuthorization | null> {
  if (company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP' || !company.realm_id) return null;
  try {
    if (company.environment === 'sandbox') {
      const { sandboxApply, version } = await paymentCapabilities(env, company);
      return sandboxApply ? { gate: sandboxApplicationGate, scope: sandboxApplicationScope(env, company, version) } : null;
    }
    const live = await readiness(req, env);
    if (!matchingReadiness(company, live) || await realPaymentProvider(req, env, company) !== 'intuit-live') return null;
    const approvalVersion = await liveApprovalVersion(env, company, live, split);
    if (!approvalVersion) return null;
    return { gate: liveApproval(split), scope: [...liveDecisionScope(company, live), approvalVersion] };
  } catch (error) {
    console.warn('QuickBooks payment application readiness unavailable', company.environment, error instanceof Error ? error.name : 'Unknown error');
    return null;
  }
}

export async function applicationEnabled(req: Request, env: Env, company: Connection, split = false) {
  return !!await applicationAuthorization(req, env, company, split);
}

export async function handleApplicationReadiness(req: Request, env: Env, company: Connection, actor: User,
  action: 'read' | 'approve' | 'pause', permission: StaffWritePermission) {
  if (company.environment !== 'production') throw paymentBlocked('Select the Live QuickBooks company to review payment application readiness.');
  const approval = () => env.DB.prepare(`SELECT version,paused_at FROM qb_payment_live_approval WHERE realm_id=? AND generation=? AND connection_version=?`)
    .bind(...approvalScope(company)).first<{ version: number; paused_at: number }>();
  const [proof, splitProof, live, savedApproval] = await Promise.all([
    env.DB.prepare(`SELECT id FROM qb_payment_applications proof WHERE ${realSandboxProof} ORDER BY checked_at DESC LIMIT 1`).first<{ id: string }>(),
    env.DB.prepare(`SELECT id FROM qb_payment_splits proof WHERE ${realSandboxSplitProof} ORDER BY checked_at DESC LIMIT 1`).first<{ id: string }>(),
    readiness(req, env), approval(),
  ]);
  const liveReady = matchingReadiness(company, live) && await realPaymentProvider(req, env, company) === 'intuit-live';
  const canApprove = Boolean(proof) && liveReady;
  const previousVersion = savedApproval?.version ?? 0;
  if (action !== 'read') {
    const body = object(await readJson(req, 4096));
    if (body.confirmed !== true || version(body.connectionVersion) !== company.version || version(body.approvalVersion) !== previousVersion) throw receiptChanged();
    let saved;
    if (action === 'pause') {
      saved = await env.DB.prepare(`UPDATE qb_payment_live_approval SET paused_at=?,paused_by=?,version=version+1
        WHERE realm_id=? AND generation=? AND connection_version=? AND version=? AND paused_at=0
          AND ${activeCompany} AND ${admin}${permission.sql} RETURNING version`)
        .bind(Date.now(), actor.id, ...approvalScope(company), previousVersion, ...companyScope(company), actor.id, ...permission.args).first();
    } else {
      if (!canApprove || !proof) throw paymentBlocked('Complete a confirmed payment application against the real UK Sandbox and the existing QuickBooks Live readiness review first.');
      if (body.proofId !== proof.id || body.readinessFingerprint !== live.fingerprint || version(body.settingsVersion) !== live.settings.version ||
        body.allowSplit === true && (!splitProof || body.splitProofId !== splitProof.id)) throw receiptChanged();
      const splitProofId = body.allowSplit === true ? splitProof!.id : null;
      saved = await env.DB.prepare(`INSERT INTO qb_payment_live_approval(realm_id,generation,connection_version,settings_version,sandbox_application_id,reviewer,approved_at,split_proof_id)
        SELECT ?,?,?,?,?,?,?,? WHERE ${activeCompany} AND ${admin}
          AND COALESCE((SELECT version FROM qb_payment_live_approval WHERE realm_id=? AND generation=? AND connection_version=?),0)=?
          AND EXISTS(SELECT 1 FROM quickbooks_settings s WHERE s.id=1 AND s.active_environment='production' ${reviewedSettings})
          AND (? IS NULL OR EXISTS(SELECT 1 FROM qb_payment_splits proof WHERE proof.id=? AND ${realSandboxSplitProof}))
          AND EXISTS(SELECT 1 FROM qb_payment_applications proof WHERE proof.id=? AND ${realSandboxProof})${permission.sql}
        ON CONFLICT(realm_id,generation,connection_version) DO UPDATE SET settings_version=excluded.settings_version,
          sandbox_application_id=excluded.sandbox_application_id,reviewer=excluded.reviewer,approved_at=excluded.approved_at,
          split_proof_id=excluded.split_proof_id,
          paused_at=0,paused_by='',version=qb_payment_live_approval.version+1 RETURNING version`)
        .bind(...approvalScope(company), live.settings.version, proof.id, actor.id, Date.now(), splitProofId, ...companyScope(company), actor.id,
          ...approvalScope(company), previousVersion, live.settings.version, ...financialScope(live), splitProofId, splitProofId, proof.id, ...permission.args).first();
    }
    if (!saved) await permission.check(env);
    if (!saved) throw receiptChanged();
  }
  const [enabled, current] = await Promise.all([liveReady && liveApprovalVersion(env, company, live).then(Boolean), action === 'read' ? savedApproval : approval()]);
  const splitEnabled = enabled && !!await liveApprovalVersion(env, company, live, true);
  return json({ enabled, canApprove, canPause: current?.paused_at === 0, connectionVersion: company.version, approvalVersion: current?.version ?? 0,
    settingsVersion: live.settings.version, readinessFingerprint: live.fingerprint,
    splitEnabled, canApproveSplit: canApprove && !!splitProof, splitProofId: splitProof?.id ?? null,
    proofId: proof?.id ?? null, reason: enabled ? '' : !proof ? 'Confirm a payment application in the real UK QuickBooks Sandbox first.'
      : !liveReady ? 'Complete the QuickBooks Live readiness review and select Live.' : current?.paused_at ? 'Live payment application is paused.'
      : 'Review and approve payment application for this Live company.' });
}

export const paymentApplicationHold = (invoice: string, realm: string) => `(
  EXISTS(SELECT 1 FROM wholesale_invoice_coverage c JOIN qb_payment_reservations r ON r.order_id=c.order_id
    WHERE c.invoice_id=${invoice} AND r.environment='production' AND r.realm_id=${realm} AND r.status IN ('reserved','review'))
  OR EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.invoice_id=${invoice} AND a.environment='production'
    AND a.realm_id=${realm} AND a.${sending})
  OR ${splitInvoiceBusy("'production'", realm, invoice)})`;

export function invoiceLinks(lines: unknown) {
  const totals = new Map<string, number>();
  if (lines === undefined) return totals;
  if (!Array.isArray(lines) || lines.length > 250) return null;
  for (const value of lines as Line[]) {
    const amount = decimalPence(value?.Amount), link = value?.LinkedTxn?.[0];
    if (amount === null || !Array.isArray(value.LinkedTxn) || value.LinkedTxn.length !== 1 || link?.TxnType !== 'Invoice' || !paymentIds.test(link?.TxnId)) return null;
    totals.set(link.TxnId, (totals.get(link.TxnId) || 0) + amount);
  }
  return totals;
}

const targetFence = `EXISTS(SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoice_coverage c ON c.invoice_id=e.invoice_id
  JOIN wholesale_preview o ON o.kind='order' AND o.id=c.order_id
  JOIN quickbooks_observations k ON k.export_id=e.id
  WHERE e.id=? AND e.version=? AND e.state='linked' AND e.remote_id=? AND o.id=? AND o.version=? AND ${PAYABLE_ORDER} AND k.version=?)`;
const recordedTargetFence = `EXISTS(SELECT 1 FROM quickbooks_exports e
  JOIN wholesale_invoices i ON i.seq=e.invoice_id AND i.customer_id=r.local_customer_id
  JOIN quickbooks_observations k ON k.export_id=e.id
  LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=?
  WHERE e.id=? AND e.version=? AND e.state='linked' AND e.remote_id=? AND o.version IS ? AND k.version=?
    AND (?=0 OR EXISTS(SELECT 1 FROM wholesale_invoice_coverage c WHERE c.order_id=o.id AND c.invoice_id=e.invoice_id)))`;

async function targetInvoice(req: Request, env: Env, company: Connection, row: Reservation, app?: Application) {
  // A submitted payment must be checked against the original invoice even after the order is cancelled.
  const target = app ? await env.DB.prepare(`SELECT e.*,o.version AS order_version,${ORDER_PAYMENT_CEILING} AS order_ceiling,
      COALESCE((${PAYABLE_ORDER}) AND json_extract(o.data,'$.customerId')=i.customer_id
        AND EXISTS(SELECT 1 FROM wholesale_invoice_coverage c WHERE c.order_id=o.id AND c.invoice_id=i.seq),0) AS order_eligible
    FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
    LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=?
    WHERE e.id=? AND e.invoice_id=? AND e.remote_id=? AND e.environment=? AND e.realm_id=? AND e.state='linked' AND i.customer_id=?`)
    .bind(row.order_id, app.export_id, app.invoice_id, app.provider_invoice_id, company.environment, company.realm_id, row.local_customer_id).first<Target>()
    : await env.DB.prepare(`SELECT e.*,o.version AS order_version,${ORDER_PAYMENT_CEILING} AS order_ceiling,1 AS order_eligible
    FROM wholesale_invoice_coverage c JOIN wholesale_invoices i ON i.seq=c.invoice_id
    JOIN wholesale_preview o ON o.kind='order' AND o.id=c.order_id
    JOIN quickbooks_exports e ON e.invoice_id=i.seq AND e.environment=? AND e.realm_id=? AND e.state='linked'
    WHERE c.order_id=? AND i.customer_id=? AND json_extract(o.data,'$.customerId')=i.customer_id AND ${PAYABLE_ORDER}
      AND (i.order_id=c.order_id OR EXISTS(SELECT 1 FROM json_each(i.data,'$.orderIds') member WHERE member.value=c.order_id))`)
    .bind(company.environment, company.realm_id, row.order_id, row.local_customer_id).first<Target>();
  if (!target || !paymentIds.test(target.remote_id) || (row.provider_invoice_id && row.provider_invoice_id !== target.remote_id)) {
    throw paymentBlocked('Link the invoice that covers this exact order before reviewing the receipt application.');
  }
  const resources = await resourceReader(req, env, company);
  const startedAt = Date.now();
  const [remote, customer] = await Promise.all([
    resources.read('/invoice/' + target.remote_id + '?minorversion=75').then(value => value.Invoice),
    resources.read('/customer/' + row.customer_id + '?minorversion=75').then(value => value.Customer),
  ]);
  await resources.check();
  const observation = await observe(env, target, remote, startedAt, company);
  if (!observation || observation.read_started_at < startedAt || observation.status === 'review' || observation.status === 'voided' ||
      observation.outstanding_pence === null || observation.invoice_issue || observation.reason ||
      remote?.CustomerRef?.value !== row.customer_id || remote?.CurrencyRef?.value !== row.currency ||
      customer?.Id !== row.customer_id || customer?.Active !== true || (customer.CurrencyRef?.value ?? company.currency) !== row.currency) {
    throw paymentBlocked('QuickBooks could not verify the linked invoice, its balance and the original accounting customer.');
  }
  return { target, remote, observation, resources, checkedAt: startedAt };
}

type CheckedTarget = Awaited<ReturnType<typeof targetInvoice>>;
const targetScope = (check: CheckedTarget, row: Reservation) => [check.target.id, check.target.version, check.target.remote_id, row.order_id,
  check.target.order_version, check.observation.version] as const;
const recordedTargetScope = (check: CheckedTarget, row: Reservation) => [row.order_id, check.target.id, check.target.version, check.target.remote_id,
  check.target.order_version, check.observation.version, check.target.order_eligible] as const;
const validReceipt = (receipt: ReservationReceipt, row: Reservation) => ['available','applied'].includes(receipt.status) && receipt.effect === 'cash' &&
  receipt.currency === 'GBP' && receipt.currency === row.currency && receipt.customer_id === row.customer_id;
const result = (row: Reservation, outstanding: number | null, status: string = row.status, reason: string = row.reason) => ({
  reservation: reservationDto(row), status, reason, invoiceOutstandingPence: outstanding,
});
const reviewEarlierHold = 'Check the earlier payment reservation on this invoice before changing this hold.';
const priorInvoiceHolds = `(SELECT CASE WHEN MAX(other.status='review'
    OR (other.payment_id<>r.payment_id AND other.payment_id IN (SELECT value FROM json_each(target.payments)))
    OR EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=other.id AND a.${sending}))=1
  THEN NULL ELSE COALESCE(SUM(other.amount_pence),0) END
  FROM qb_payment_reservations other JOIN wholesale_invoice_coverage c ON c.order_id=other.order_id
  JOIN quickbooks_exports e ON e.invoice_id=c.invoice_id AND e.environment=other.environment AND e.realm_id=other.realm_id
    AND e.state='linked' AND e.remote_id=target.id
  WHERE other.environment=r.environment AND other.realm_id=r.realm_id AND other.status IN ('reserved','review') AND other.amount_pence>0
    AND (other.created_at<r.created_at OR (other.created_at=r.created_at AND other.id<r.id)))`;
type CheckedAllocation = InvoiceAllocation & { prior_holds: number | null };

const allocationState = (env: Env, row: Reservation, check: CheckedTarget) => env.DB.prepare(`SELECT
  ${invoiceAllocation('target.id')} AS total,${invoiceClaims('target.id')} AS claims,${competingInvoiceBaseline('target.id')} AS competing_baseline,
  ${priorInvoiceHolds} AS prior_holds
  FROM qb_payment_reservations r CROSS JOIN (SELECT ? AS id,? AS payments) target WHERE r.id=?`)
  .bind(check.target.remote_id, JSON.stringify(invoicePaymentIds(check.remote)), row.id).first<CheckedAllocation>();

const noPendingPayment = `NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=r.environment
  AND a.realm_id=r.realm_id AND a.payment_id=r.payment_id AND a.${sending})`;

async function confirm(env: Env, company: Connection, receipt: ReservationReceipt, row: Reservation, check: CheckedTarget, actor: User,
  state: CheckedAllocation, ranges: NonNullable<ReturnType<typeof unclaimedAllocation>>, permission: StaffWritePermission, application?: Application) {
  const remoteId = check.target.remote_id;
  const amount = claimedAmount(ranges);
  if ((amount && (!invoicePaymentIds(check.remote).includes(row.payment_id) || (check.observation.paid_pence ?? 0) < state.total)) ||
      (application && amount !== application.amount_pence)) {
    return result(row, check.observation.outstanding_pence, application ? 'uncertain' : 'review',
      application ? reviewApplication : 'QuickBooks has not confirmed this receipt’s allocation to this order invoice.');
  }
  const uncertainHistorical = row.allocation_baseline === null && row.allocation_claims === '[]' ? row.applied_pence : 0;
  const baseline = row.allocation_baseline ?? (uncertainHistorical ? null : application?.baseline_links ?? null);
  const claims = JSON.stringify([...JSON.parse(row.allocation_claims), ...ranges]);
  const confirmed = row.applied_pence + amount - uncertainHistorical;
  const remaining = !check.target.order_eligible ? 0 : baseline && state.prior_holds !== null ? Math.min(row.amount_pence - amount, receipt.unapplied_pence ?? 0,
    Math.max(0, check.observation.outstanding_pence! - state.prior_holds), Math.max(0, check.target.order_ceiling - confirmed))
    : row.amount_pence - amount + uncertainHistorical;
  const at = Date.now();
  const status = !baseline || !check.target.order_eligible ? 'review' : remaining ? 'reserved' : confirmed ? 'applied' : 'released';
  const reason = !check.target.order_eligible ? 'The reserved order is no longer eligible.'
    : !baseline ? legacyAllocationReview : amount ? '' : 'The confirmed balance on the linked QuickBooks invoice fell.';
  const statements = [env.DB.prepare(`WITH ${verifiedOwners} UPDATE qb_payment_reservations AS r SET status=?,reason=?,amount_pence=?,applied_pence=?,
      invoice_id=?,provider_invoice_id=?,allocation_baseline=?,allocation_claims=?,version=version+1,updated_at=?,updated_by=?
    WHERE r.id=? AND r.version=? AND r.status IN ('reserved','review','applied') AND ${activeCompany}
      ${application ? '' : `AND ${admin}${permission.sql}`}
      AND ${application ? recordedTargetFence : targetFence}
      AND ${verifiedApplicationOwner(!!application)}
      AND EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=r.environment AND p.realm_id=r.realm_id AND p.payment_id=r.payment_id
        AND p.version=? AND p.observed_at>=? AND p.customer_id=r.customer_id AND p.currency=r.currency AND NOT ${newerPaymentEvidence})
      AND EXISTS(SELECT 1 FROM (SELECT ? AS id,? AS payments) AS target WHERE ${invoiceAllocation('target.id')}=? AND ${invoiceClaims('target.id')}=?
        ${application ? '' : `AND ${competingInvoiceBaseline('target.id')} IS ? AND ${priorInvoiceHolds} IS ?`})
      AND ${application ? `EXISTS(SELECT 1 FROM qb_payment_applications a
        WHERE a.id=? AND a.reservation_id=r.id AND a.reservation_version=r.version
          AND a.submitted_at>0 AND a.${sending})` : noPendingPayment}
    RETURNING *`)
      .bind(...ownerBindings(company, [row.customer_id]), status, reason, remaining, confirmed,
        amount ? check.target.invoice_id : row.invoice_id, amount ? remoteId : row.provider_invoice_id,
        baseline, claims, at, application?.actor ?? actor.id, row.id, row.version,
        ...companyScope(company), ...(application ? [] : [actor.id, ...permission.args]),
        ...(application ? recordedTargetScope(check, row) : targetScope(check, row)), receipt.version, receipt.observed_at,
        remoteId, JSON.stringify(invoicePaymentIds(check.remote)), state.total, state.claims,
        ...(application ? [application.id] : [state.competing_baseline, state.prior_holds]))];
  if (application) statements.push(env.DB.prepare(`UPDATE qb_payment_applications SET status='confirmed',reason='',checked_at=?
    WHERE id=? AND ${sending} AND EXISTS(SELECT 1 FROM qb_payment_reservations WHERE id=? AND version=? AND updated_at=?)`)
    .bind(at, application.id, row.id, row.version + 1, at));
  const [saved] = await env.DB.batch<Reservation>(statements);
  if (!saved.results[0]) throw receiptChanged();
  await revalidatePaymentReservations(env, company, row.payment_id).catch(() => console.warn('QuickBooks reservation follow-up needs rechecking', row.id));
  return result(saved.results[0], check.observation.outstanding_pence);
}

async function markOutcome(env: Env, app: Application, status: 'refused' | 'uncertain', reason: string) {
  await env.DB.prepare(`UPDATE qb_payment_applications SET status=?,reason=?,checked_at=? WHERE id=? AND ${sending}`)
    .bind(status, reason, Date.now(), app.id).run();
}

async function readApplication(req: Request, env: Env, company: Connection, row: Reservation, actor: User, app: Application, permission: StaffWritePermission) {
  if (app.environment !== company.environment || app.realm_id !== company.realm_id || app.payment_id !== row.payment_id) {
    return result(row, null, 'uncertain', reviewApplication);
  }
  try {
    const [checked, current] = await Promise.all([targetInvoice(req, env, company, row, app), paymentReceiptNow(req, env, company, row.payment_id)]);
    const { receipt, payment } = current;
    // A recorded application can be checked against QuickBooks after the receipt is reclassified.
    const owners = await verifiedPaymentCustomers(env, company, [row.customer_id], true);
    const actual = invoiceLinks(payment?.Line);
    const expected = new Map<string, number>(JSON.parse(app.baseline_links));
    const before = expected.get(app.provider_invoice_id) ?? 0;
    const expectedTotal = before + app.amount_pence;
    expected.set(app.provider_invoice_id, expectedTotal);
    const preserved = !!actual && actual.size === expected.size && [...expected].every(([id, amount]) => actual.get(id) === amount);
    const token = payment?.SyncToken ?? '';
    if (checked.target.invoice_id === app.invoice_id && checked.target.remote_id === app.provider_invoice_id && validReceipt(receipt, row) &&
        owners.get(row.customer_id)?.id === row.local_customer_id && preserved && /^\d+$/.test(token) && BigInt(token) > BigInt(app.payment_token) &&
        receipt.unapplied_pence === app.payment_before_pence - app.amount_pence &&
        checked.observation.outstanding_pence === app.invoice_before_pence - app.amount_pence) {
      const state = await allocationState(env, row, checked);
      const delta = state && unclaimedAllocation(before, state.total, JSON.parse(state.claims));
      if (state?.total === expectedTotal && delta && claimedAmount(delta) === app.amount_pence) {
        const outcome = await confirm(env, company, receipt, row, checked, actor, state, delta, permission, app);
        if (outcome.status !== 'uncertain') return outcome;
      }
    }
  } catch (error) {
    if (error instanceof Error) console.warn('QuickBooks payment application read-back', app.id, error.name);
  }
  await markOutcome(env, app, 'uncertain', reviewApplication);
  return result(row, null, 'uncertain', reviewApplication);
}

async function submit(req: Request, env: Env, company: Connection, receipt: ReservationReceipt, row: Reservation, actor: User,
  check: CheckedTarget, payment: NonNullable<Awaited<ReturnType<typeof paymentReceiptNow>>['payment']>, links: Map<string, number>, permission: StaffWritePermission,
  { gate, scope: gateScope }: ApplicationAuthorization) {
  const provider = await realPaymentProvider(req, env, company);
  if (company.environment === 'production' && provider !== 'intuit-live') {
    throw paymentBlocked('Live payment application needs the current verified company and its reviewed approval.');
  }
  const id = crypto.randomUUID();
  const outstanding = check.observation.outstanding_pence!;
  const before = receipt.unapplied_pence ?? 0;
  const amount = Math.min(row.amount_pence, before, outstanding, Math.max(0, check.target.order_ceiling - row.applied_pence));
  if (!amount || amount !== row.amount_pence || !/^\d{1,32}$/.test(payment.SyncToken ?? '') || links.size > 200) {
    throw paymentBlocked('The reserved amount no longer fits the confirmed receipt and invoice balances. Review the remaining funds.');
  }
  const baseline = JSON.stringify([...links]);
  const payload = { Id: payment.Id, SyncToken: payment.SyncToken, sparse: true,
    CustomerRef: { value: row.customer_id }, TotalAmt: payment.TotalAmt,
    Line: [...(payment.Line as Line[] | undefined ?? []), { Amount: amount / 100, LinkedTxn: [{ TxnId: check.target.remote_id, TxnType: 'Invoice' }] }] };
  const at = Date.now();
  const app = await env.DB.prepare(`WITH ${verifiedOwners} INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,
      provider_invoice_id,connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,
      order_version,payment_token,amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,actor,created_at)
    SELECT ?,r.id,r.environment,r.realm_id,r.payment_id,?,?,?,?,p.version,r.version,?,?,?,?,?,?,?,?,?,?,'sending',?,?
    FROM qb_payment_reservations r JOIN qb_payment_receipts p ON p.environment=r.environment AND p.realm_id=r.realm_id AND p.payment_id=r.payment_id
    WHERE r.id=? AND r.version=? AND r.status='reserved' AND p.version=? AND p.status='available' AND p.unapplied_pence>=?
      AND p.connection_generation=? AND p.connection_version=? AND NOT ${newerPaymentEvidence} AND NOT ${reservationIntegrityIssue}
      AND NOT ${splitReceiptBusy('p')} AND NOT ${splitInvoiceBusy('p.environment','p.realm_id','?')}
      AND ${outboundOwner} AND ${ownerStillVerified} AND ${activeCompany} AND ${admin} AND ${targetFence} AND ${gate}${permission.sql}
    ON CONFLICT DO NOTHING RETURNING *`)
    .bind(...ownerBindings(company, [row.customer_id]), id, check.target.invoice_id, check.target.remote_id, company.generation, company.version, check.target.id, check.target.version,
      check.target.order_version, payment.SyncToken, amount, before, outstanding, baseline, JSON.stringify(payload), provider, actor.id, at,
      row.id, row.version, receipt.version, amount, company.generation, company.version, check.target.invoice_id,
      ...companyScope(company), actor.id, ...targetScope(check, row), ...gateScope, ...permission.args)
    .first<Application>();
  if (!app) await permission.check(env);
  if (!app) throw receiptChanged();
  let authorizedToSend = false;
  const beforeSend = async () => {
    const saved = await env.DB.prepare(`WITH ${verifiedOwners} UPDATE qb_payment_applications AS a SET submitted_at=? WHERE a.id=? AND a.status='sending' AND a.submitted_at=0
      AND ${activeCompany} AND ${admin} AND ${targetFence} AND ${gate}
      AND EXISTS(SELECT 1 FROM qb_payment_reservations r JOIN qb_payment_receipts p
        ON p.environment=r.environment AND p.realm_id=r.realm_id AND p.payment_id=r.payment_id
        WHERE r.id=a.reservation_id AND r.version=a.reservation_version AND p.version=a.receipt_version AND ${outboundOwner} AND ${ownerStillVerified} AND NOT ${newerPaymentEvidence} AND NOT ${reservationIntegrityIssue})${permission.sql}
      RETURNING id`).bind(...ownerBindings(company, [row.customer_id]), Date.now(), id, ...companyScope(company), actor.id, ...targetScope(check, row), ...gateScope, ...permission.args).first();
    if (!saved) await permission.check(env);
    if (!saved) throw receiptChanged();
    authorizedToSend = true;
  };
  try {
    await check.resources.write('/payment?minorversion=75&requestid=' + id, payload, 'application/json', beforeSend);
  } catch (error) {
    if (!authorizedToSend || writeWasRefused(error)) {
      await markOutcome(env, app, 'refused', 'QuickBooks did not accept this application. Reopen the receipt to review it.');
      throw error;
    }
  }
  return readApplication(req, env, company, row, actor, app, permission);
}

export async function reviewPaymentApplication(req: Request, env: Env, company: Connection, reviewedReceipt: ReservationReceipt,
  reviewedRow: Reservation, actor: User, apply: boolean, permission: StaffWritePermission) {
  const existing = await env.DB.prepare(`SELECT * FROM qb_payment_applications WHERE reservation_id=? AND ${sending}
    ORDER BY created_at DESC LIMIT 1`).bind(reviewedRow.id).first<Application>();
  if (existing) {
    if (existing.status === 'sending' && existing.created_at + 30_000 > Date.now()) return result(reviewedRow, null, 'uncertain', reviewApplication);
    if (existing.status === 'sending' && existing.submitted_at === 0) {
      const refused = await env.DB.prepare(`UPDATE qb_payment_applications SET status='refused',checked_at=?,reason=?
        WHERE id=? AND status='sending' AND submitted_at=0 RETURNING id`)
        .bind(Date.now(), 'The application expired before submission.', existing.id).first();
      if (!refused) return result(reviewedRow, null, 'uncertain', reviewApplication);
      return result(reviewedRow, null, reviewedRow.status, 'The earlier request ended before submission. Review the receipt again.');
    }
    return readApplication(req, env, company, reviewedRow, actor, existing, permission);
  }
  if (reviewedReceipt.internal_shop) throw paymentBlocked('Internal shop receipts cannot be used as wholesale credit.');
  const authorization = apply ? await applicationAuthorization(req, env, company) : null;
  if (apply && !authorization) throw paymentBlocked('Apply the original receipt in QuickBooks, then recheck the allocation here.');
  if (reviewedRow.status === 'released' || !paymentIds.test(reviewedRow.customer_id)) throw paymentBlocked('Reserve verified funds for this order before reviewing the application.');
  const [check, fresh] = await Promise.all([
    targetInvoice(req, env, company, reviewedRow), paymentReceiptNow(req, env, company, reviewedRow.payment_id),
  ]);
  const { receipt, payment } = fresh;
  const owners = await verifiedPaymentCustomers(env, company, [reviewedRow.customer_id]);
  const row = await savedReservation(env, company, reviewedRow.payment_id, reviewedRow.id);
  if (!row || row.status === 'released' || !payment || !validReceipt(receipt, row) || owners.get(row.customer_id)?.id !== row.local_customer_id) {
    throw paymentBlocked('QuickBooks could not verify the original cash receipt and its accounting customer.');
  }
  const links = invoiceLinks(payment.Line);
  if (!links) throw paymentBlocked('QuickBooks returned linked transactions that need accounting review.');
  const remoteId = check.target.remote_id;
  const state = await allocationState(env, row, check);
  if (!state || state.total !== (links.get(remoteId) ?? 0)) throw receiptChanged();
  if (row.allocation_baseline === null) {
    if (apply) throw paymentBlocked(legacyAllocationReview);
    return result(row, check.observation.outstanding_pence, 'review', legacyAllocationReview);
  }
  const delta = reservationAllocation(row.allocation_baseline, remoteId, state);
  if (!delta.unclaimed || (row.provider_invoice_id && row.provider_invoice_id !== remoteId)) {
    if (apply) throw paymentBlocked(changedAllocationReview);
    return result(row, check.observation.outstanding_pence, 'review', changedAllocationReview);
  }
  if (row.amount_pence > 0 && delta.unclaimed.length) {
    const claim = allocationToClaim(delta.exclusive ?? [], Math.min(row.amount_pence, check.target.order_ceiling - row.applied_pence));
    if (claim.length) return confirm(env, company, receipt, row, check, actor, state, claim, permission);
    if (apply) throw paymentBlocked(ambiguousAllocationReview);
    return result(row, check.observation.outstanding_pence, 'review', ambiguousAllocationReview);
  }
  if (row.amount_pence > 0 && state.prior_holds === null) {
    if (apply) throw paymentBlocked(reviewEarlierHold);
    return result(row, check.observation.outstanding_pence, 'review', reviewEarlierHold);
  }
  if (row.amount_pence > Math.max(0, check.observation.outstanding_pence! - (state.prior_holds ?? 0))) {
    return confirm(env, company, receipt, row, check, actor, state, [], permission);
  }
  if (!authorization) return result(row, check.observation.outstanding_pence, row.status,
    row.status === 'applied' ? row.reason : 'QuickBooks has yet to confirm a new allocation to this order invoice.');
  if (row.version !== reviewedRow.version || receipt.version !== reviewedReceipt.version || row.status !== 'reserved') throw receiptChanged();
  return submit(req, env, company, receipt, row, actor, check, payment, links, permission, authorization);
}
