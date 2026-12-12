import { reservationIntegrityIssue } from './paymentIntegrity';
import type { StaffWritePermission } from '../access';
import type { User } from '../auth';
import { type Env, invalid } from '../http';
import { activeCompany, companyScope, resourceReader, writeWasRefused, type Connection } from './connection';
import { digest } from './crypto';
import { HISTORY_FROZEN_CUSTOMER_REF } from './historyRouting';
import { internalShopReceipt } from './internalShopPayments';
import { invoicePaymentIds } from './paymentLinks';
import { admin, applicationAuthorization, invoiceLinks, type Line } from './paymentApplications';
import { realPaymentProvider } from './paymentCapabilities';
import { newerPaymentEvidence } from './paymentReceipts';
import { RECEIPT_STALE_AFTER } from './paymentReceiptSync';
import { ownerBindings, paymentBlocked, paymentReceiptNow, receiptChanged, verifiedOwners, type ReservationReceipt } from './paymentReservations';
import { maxSplitTargets as maxTargets, splitReceiptReferences } from './paymentSplitReferences';
import { pendingSplit, receiptEvidenceHeld, splitInvoiceBusy, splitReceiptBusy } from './paymentSplitSchema';
import { observe } from './observations';
import type { ExportOperation } from './operationTypes';
import { decimalPence } from './preview';


const qboId = /^\d{1,32}$/;
const scope = (company: Connection, id: string) => [company.environment, company.realm_id, id] as const;
const uncertainReason = 'QuickBooks has yet to confirm the complete split. Check the original receipt and all selected invoices before applying more funds.';
const eligibilityMessage = 'The receipt needs verified GBP funds and exact references to linked invoices for its verified customer.';
const attempted = (status: string, reason = '') => ({ status, reason });
const writeWindow = 30_000;

interface VerifiedTarget {
  invoiceId: number; exportId: number; exportVersion: number; providerId: string; observationVersion: number;
  token: string; number: string; outstandingPence: number; dueDate: string | null;
}
interface Target extends ExportOperation {
  number: string; outstanding_pence: number | null; due_date: string | null; free: number;
}
interface SplitRow {
  id: string; environment: string; realm_id: string; payment_id: string; customer_id: string; local_customer_id: string;
  receipt_version: number; total_pence: number; payment_token: string; before_pence: number; after_pence: number;
  baseline: string; targets: string; generation: string; connection_version: number; status: string; reason: string;
  created_at: number; submitted_at: number;
}
interface EvidenceHold { active: number; version: number; changed_at: number; customer_id: string }

const freeReceipt = `NOT EXISTS(SELECT 1 FROM qb_payment_reservations r
  WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.payment_id=p.payment_id AND r.status IN ('reserved','review'))
  AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=p.environment AND a.realm_id=p.realm_id
    AND a.payment_id=p.payment_id AND a.status IN ('sending','uncertain'))`;
const owner = `EXISTS(SELECT 1 FROM owners v WHERE v.remote_id=p.customer_id AND v.local_id=?)`;
const mappedOwner = `EXISTS(SELECT 1 FROM quickbooks_environment_mappings m, json_each(m.data,'$.customerLinks') u
  WHERE m.environment=p.environment AND m.realm_id=p.realm_id AND u.key=? AND u.value=p.customer_id)`;
const freshSync = `EXISTS(SELECT 1 FROM qb_payment_sync s WHERE s.environment=p.environment AND s.realm_id=p.realm_id
  AND s.connection_generation=p.connection_generation AND s.connection_version=p.connection_version AND s.phase='cdc'
  AND s.covered_through>=s.scan_started_at AND s.covered_through>=?)`;
const freeInvoice = (invoice: string, environment: string, realm: string) => `NOT EXISTS(SELECT 1 FROM wholesale_invoice_coverage c
  JOIN qb_payment_reservations r ON r.order_id=c.order_id
  WHERE c.invoice_id=${invoice} AND r.environment=${environment} AND r.realm_id=${realm} AND r.status IN ('reserved','review'))
  AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=${environment} AND a.realm_id=${realm}
    AND a.invoice_id=${invoice} AND a.status IN ('sending','uncertain'))`;

// Suggest review only for an entirely matched reference list and a currently open linked invoice.
export const receiptSplitSuggestion = `p.status='available' AND p.effect='cash' AND p.currency='GBP' AND p.unapplied_pence>0
  AND p.reference GLOB '*[/,;&+]*' AND v.local_id IS NOT NULL AND ${freeReceipt}
  AND EXISTS(SELECT 1 FROM mapped mapping WHERE mapping.local_id=v.local_id AND mapping.remote_id=p.customer_id)
  AND EXISTS(WITH parts AS (
    SELECT trim(value) AS segment FROM json_each('[' ||
      replace(json_quote(replace(replace(replace(replace(p.reference,',','/'),';','/'),'&','/'),'+','/')),'/','","') || ']')
  ), numbers AS (
    SELECT trim(CASE WHEN lower(segment) LIKE 'invoice %' THEN substr(segment,9) ELSE segment END) AS candidate FROM parts
  ), refs AS (
    SELECT trim(CASE WHEN substr(candidate,1,1)='#' THEN substr(candidate,2) ELSE candidate END) AS number FROM numbers
  )
  SELECT COUNT(*) FROM refs
  LEFT JOIN wholesale_invoices i ON upper(i.invoice_number)=upper(refs.number) AND i.customer_id=v.local_id
  LEFT JOIN quickbooks_exports e ON e.invoice_id=i.seq AND e.environment=p.environment AND e.realm_id=p.realm_id
    AND e.state='linked' AND e.remote_id<>'' AND ${HISTORY_FROZEN_CUSTOMER_REF}=p.customer_id
  LEFT JOIN quickbooks_observations k ON k.export_id=e.id AND k.status IN ('unpaid','part-paid')
    AND k.reason='' AND k.invoice_issue='' AND k.outstanding_pence>0
    AND ${freeInvoice('e.invoice_id', 'e.environment', 'e.realm_id')}
    AND NOT ${splitInvoiceBusy('e.environment','e.realm_id','e.invoice_id')}
  HAVING COUNT(*) BETWEEN 2 AND ${maxTargets} AND COUNT(DISTINCT upper(refs.number))=COUNT(*)
    AND COUNT(DISTINCT e.remote_id)=COUNT(*) AND COUNT(k.export_id)>0
    AND MAX(length(refs.number))<=21 AND MIN(length(refs.number))>0
    AND MAX(refs.number GLOB '*[^A-Za-z0-9._-]*' OR refs.number NOT GLOB '[A-Za-z0-9]*')=0)`;

async function targetsForReceipt(env: Env, company: Connection, reference: string, customerId: string, localId: string) {
  const references = splitReceiptReferences(reference);
  if (!references.length) return [];
  const records = (await env.DB.prepare(`SELECT e.*,i.invoice_number AS number,k.outstanding_pence,k.due_date,
    (${freeInvoice('e.invoice_id', 'e.environment', 'e.realm_id')} AND
      NOT ${splitInvoiceBusy('e.environment', 'e.realm_id', 'e.invoice_id')}) AS free
    FROM wholesale_invoices i JOIN quickbooks_exports e ON e.invoice_id=i.seq
    LEFT JOIN quickbooks_observations k ON k.export_id=e.id AND k.status IN ('unpaid','part-paid','paid') AND k.reason='' AND k.invoice_issue=''
    WHERE e.environment=? AND e.realm_id=? AND e.state='linked' AND e.remote_id<>''
      AND i.customer_id=? AND ${HISTORY_FROZEN_CUSTOMER_REF}=?
      AND upper(i.invoice_number) IN (SELECT value FROM json_each(?))
    ORDER BY i.seq LIMIT ?`).bind(company.environment, company.realm_id, localId, customerId, JSON.stringify(references), maxTargets + 1).all<Target>()).results;
  if (records.length !== references.length || new Set(records.map(row => row.number.toUpperCase())).size !== references.length ||
      new Set(records.map(row => row.remote_id)).size !== references.length || records.some(row => !qboId.test(row.remote_id))) return [];
  return references.map(ref => records.find(row => row.number.toUpperCase() === ref)!);
}

function readHold(env: Env, company: Connection, paymentId: string) {
  return env.DB.prepare(`SELECT active,version,changed_at,customer_id FROM qb_payment_evidence_holds
    WHERE environment=? AND realm_id=? AND payment_id=?`).bind(...scope(company, paymentId)).first<EvidenceHold>();
}
const availableReceipt = `p.status='available' AND p.effect='cash' AND p.currency='GBP' AND p.unapplied_pence>0 AND NOT ${internalShopReceipt('p')}`;

export async function allocationDetails(env: Env, company: Connection, receipt: ReservationReceipt, accountId: string | null, canSuggest: boolean) {
  const [hold, split, targets] = await Promise.all([
    readHold(env, company, receipt.payment_id),
    env.DB.prepare(`SELECT reason FROM qb_payment_splits WHERE environment=? AND realm_id=? AND payment_id=? AND ${pendingSplit}`)
      .bind(...scope(company, receipt.payment_id)).first<{ reason: string }>(),
    canSuggest && accountId
      ? targetsForReceipt(env, company, receipt.reference, receipt.customer_id, accountId) : [],
  ]);
  const evidenceHold = hold?.active && hold.customer_id === receipt.customer_id && receipt.status === 'available' && !receipt.internal_shop
    ? { changedAt: hold.changed_at } : null;
  return {
    evidenceHold, evidenceHoldVersion: hold?.version ?? 0,
    canHoldEvidence: !accountId && !evidenceHold && !split && !receipt.internal_shop && receipt.status === 'available' &&
      receipt.effect === 'cash' && (receipt.unapplied_pence ?? 0) > 0 && receipt.connection_generation === company.generation &&
      receipt.connection_version === company.version && company.status === 'connected',
    splitStatus: split ? 'uncertain' : null,
    splitReason: split ? split.reason || uncertainReason : '',
    splitCandidates: evidenceHold ? [] : targets.filter(target => target.free === 1 && (target.outstanding_pence ?? 0) > 0).map(target => ({
      invoiceId: target.invoice_id, number: target.number, outstandingPence: target.outstanding_pence, dueDate: target.due_date,
    })),
  };
}

export async function setEvidenceHold(env: Env, company: Connection, receipt: ReservationReceipt, expected: number, actor: User,
  permission: StaffWritePermission, active: boolean) {
  const eligibility = active ? `${availableReceipt} AND NOT ${newerPaymentEvidence} AND NOT EXISTS(SELECT 1 FROM owners v WHERE v.remote_id=p.customer_id)
    AND ${freeReceipt} AND NOT ${splitReceiptBusy('p')} AND NOT ${receiptEvidenceHeld('p')}` : receiptEvidenceHeld('p');
  const saved = await env.DB.prepare(`WITH ${verifiedOwners} INSERT INTO qb_payment_evidence_holds(environment,realm_id,payment_id,customer_id,active,version,changed_at,changed_by)
    SELECT p.environment,p.realm_id,p.payment_id,p.customer_id,?,?+1,?,? FROM qb_payment_receipts p
    WHERE p.environment=? AND p.realm_id=? AND p.payment_id=? AND p.version=? AND p.connection_generation=? AND p.connection_version=?
      AND COALESCE((SELECT h.version FROM qb_payment_evidence_holds h
        WHERE h.environment=p.environment AND h.realm_id=p.realm_id AND h.payment_id=p.payment_id),0)=?
      AND ${eligibility} AND ${activeCompany} AND ${admin}${permission.sql}
    ON CONFLICT(environment,realm_id,payment_id) DO UPDATE SET customer_id=excluded.customer_id,
      active=excluded.active,version=excluded.version,changed_at=excluded.changed_at,changed_by=excluded.changed_by RETURNING version`)
    .bind(...ownerBindings(company, [receipt.customer_id]), active ? 1 : 0, expected, Date.now(), actor.id,
      ...scope(company, receipt.payment_id), receipt.version, company.generation, company.version, expected,
      ...companyScope(company), actor.id, ...permission.args).first();
  if (!saved) await permission.check(env);
  if (!saved) throw receiptChanged();
  return attempted(active ? 'held' : 'restored');
}

async function invoiceSnapshot(env: Env, company: Connection, resources: Awaited<ReturnType<typeof resourceReader>>, target: ExportOperation, customerId: string) {
  const startedAt = Date.now();
  const remote = (await resources.read(`/invoice/${target.remote_id}?minorversion=75`)).Invoice;
  await resources.check();
  const snapshot = await observe(env, target, remote, startedAt, company);
  if (!snapshot || snapshot.read_started_at < startedAt || !['unpaid', 'part-paid', 'paid'].includes(snapshot.status) ||
    snapshot.reason || snapshot.invoice_issue || snapshot.outstanding_pence === null || snapshot.sync_token !== remote?.SyncToken ||
    remote?.CustomerRef?.value !== customerId || remote?.CurrencyRef?.value !== 'GBP') {
    throw paymentBlocked('QuickBooks could not verify a selected invoice, its balance and its original customer.');
  }
  return { snapshot, remote };
}

function splitSelection(body: Record<string, unknown>) {
  const selected = body.invoiceIds;
  if (!Array.isArray(selected) || !selected.length || selected.length > maxTargets ||
    selected.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(selected).size !== selected.length) {
    throw invalid('Choose at least one of the suggested invoices.');
  }
  return new Set<number>(selected);
}

async function splitPlan(req: Request, env: Env, company: Connection, reviewed: ReservationReceipt, chosen: Set<number>) {
  const resources = await resourceReader(req, env, company);
  const { receipt, payment } = await paymentReceiptNow(req, env, company, reviewed.payment_id);
  if (receipt.version !== reviewed.version || !payment) throw receiptChanged();
  const eligible = await env.DB.prepare(`WITH ${verifiedOwners} SELECT v.local_id,p.total_pence FROM qb_payment_receipts p
    JOIN owners v ON v.remote_id=p.customer_id
    JOIN quickbooks_environment_mappings m ON m.environment=p.environment AND m.realm_id=p.realm_id
    WHERE p.environment=? AND p.realm_id=? AND p.payment_id=? AND p.version=?
      AND p.connection_generation=? AND p.connection_version=? AND ${availableReceipt}
      AND EXISTS(SELECT 1 FROM json_each(m.data,'$.customerLinks') u WHERE u.key=v.local_id AND u.value=p.customer_id)
      AND ${freshSync} AND ${freeReceipt} AND NOT ${receiptEvidenceHeld('p')} AND NOT ${splitReceiptBusy('p')} AND NOT ${newerPaymentEvidence}
      AND NOT ${reservationIntegrityIssue}`)
    .bind(...ownerBindings(company, [receipt.customer_id]), ...scope(company, receipt.payment_id), receipt.version, company.generation,
      company.version, Date.now() - RECEIPT_STALE_AFTER).first<{ local_id: string; total_pence: number }>();
  if (!eligible || !qboId.test(receipt.customer_id) || !qboId.test(payment.SyncToken ?? '') || !Number.isSafeInteger(eligible.total_pence) ||
    decimalPence(payment.TotalAmt) !== eligible.total_pence) throw paymentBlocked(eligibilityMessage);
  const links = invoiceLinks(payment.Line);
  if (!links || links.size > 200 || ((payment.Line as Line[] | undefined)?.length ?? 0) + chosen.size > 250) {
    throw paymentBlocked('QuickBooks returned payment links that need accounting review.');
  }
  const available = receipt.unapplied_pence!;
  const existingAllocation = [...links.values()].reduce((total, pence) => total + pence, 0);
  if (existingAllocation !== eligible.total_pence - available) throw paymentBlocked('QuickBooks could not verify the original payment and unapplied funds.');
  const selected = (await targetsForReceipt(env, company, receipt.reference, receipt.customer_id, eligible.local_id))
    .filter(target => chosen.has(target.invoice_id) && target.free === 1);
  if (selected.length !== chosen.size) throw paymentBlocked(eligibilityMessage);
  const [customer, invoices] = await Promise.all([
    resources.read(`/customer/${receipt.customer_id}?minorversion=75`).then(response => response.Customer),
    Promise.all(selected.map(async target => {
      const { snapshot } = await invoiceSnapshot(env, company, resources, target, receipt.customer_id);
      return { invoiceId: target.invoice_id, number: target.number, exportId: target.id, exportVersion: target.version,
        providerId: target.remote_id, observationVersion: snapshot.version, token: snapshot.sync_token,
        outstandingPence: snapshot.outstanding_pence!, dueDate: snapshot.due_date };
    })),
  ]);
  await resources.check();
  if (customer?.Id !== receipt.customer_id || customer?.Active !== true || (customer.CurrencyRef?.value ?? company.currency) !== 'GBP') {
    throw paymentBlocked('QuickBooks did not confirm the active GBP accounting customer.');
  }
  const selectedPence = invoices.reduce((total, invoice) => total + invoice.outstandingPence, 0);
  if (!Number.isSafeInteger(selectedPence) || invoices.some(invoice => !invoice.outstandingPence) || selectedPence > available) {
    throw paymentBlocked('Choose open invoices whose balances fit the unapplied receipt funds.');
  }
  const baseline = JSON.stringify([...links].sort(([a], [b]) => a.localeCompare(b)));
  const unappliedPence = available - selectedPence;
  // Observation versions track every read. Remote revisions and balances define the reviewed plan.
  const fingerprint = await digest(JSON.stringify([companyScope(company), receipt.payment_id, receipt.version,
    eligible.local_id, receipt.customer_id, payment.SyncToken, baseline, available, unappliedPence,
    invoices.map(({ observationVersion: _, ...invoice }) => invoice)]));
  return { receipt, payment, eligible, invoices, baseline, fingerprint, available, selectedPence, unappliedPence, resources };
}

type Plan = Awaited<ReturnType<typeof splitPlan>>;
const previewDto = (plan: Plan) => ({
  fingerprint: plan.fingerprint, selectedPence: plan.selectedPence, unappliedPence: plan.unappliedPence,
  invoices: plan.invoices.map(({ invoiceId, number, outstandingPence, dueDate }) => ({ invoiceId, number, outstandingPence, dueDate })),
});

const pendingAttempt = (env: Env, company: Connection, paymentId: string) => env.DB.prepare(`SELECT * FROM qb_payment_splits
  WHERE environment=? AND realm_id=? AND payment_id=? AND ${pendingSplit}`).bind(...scope(company, paymentId)).first<SplitRow>();

async function mark(env: Env, row: SplitRow, status: 'uncertain' | 'refused', reason: string) {
  await env.DB.prepare(`UPDATE qb_payment_splits SET status=?,reason=?,checked_at=? WHERE id=? AND ${pendingSplit}`)
    .bind(status, reason, Date.now(), row.id).run();
}

const targetFence = (jsonTargets: string, environment: string, realm: string) => `NOT EXISTS(
  SELECT 1 FROM json_each(${jsonTargets}) t
  WHERE NOT (${freeInvoice("t.value->>'$.invoiceId'", environment, realm)}) OR NOT EXISTS(
    SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
    JOIN quickbooks_observations k ON k.export_id=e.id
    WHERE e.id=t.value->>'$.exportId' AND e.invoice_id=t.value->>'$.invoiceId' AND e.version=t.value->>'$.exportVersion'
      AND e.remote_id=t.value->>'$.providerId' AND e.environment=${environment} AND e.realm_id=${realm}
      AND e.state='linked' AND i.customer_id=? AND k.version=t.value->>'$.observationVersion'))`;

async function confirmReadback(req: Request, env: Env, company: Connection, row: SplitRow, permission: StaffWritePermission) {
  if (!row.submitted_at || row.environment !== company.environment || row.realm_id !== company.realm_id) {
    return attempted('uncertain', uncertainReason);
  }
  try {
    const resources = await resourceReader(req, env, company);
    const targets = JSON.parse(row.targets) as VerifiedTarget[];
    const checks = await Promise.allSettled([
      paymentReceiptNow(req, env, company, row.payment_id),
      ...targets.map(async target => {
        const operation = await env.DB.prepare(`SELECT e.* FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
          WHERE e.id=? AND e.invoice_id=? AND e.remote_id=? AND e.environment=? AND e.realm_id=? AND e.state='linked' AND i.customer_id=?`)
          .bind(target.exportId, target.invoiceId, target.providerId, company.environment, company.realm_id, row.local_customer_id)
          .first<ExportOperation>();
        if (!operation) throw receiptChanged();
        const { snapshot, remote } = await invoiceSnapshot(env, company, resources, operation, row.customer_id);
        if (snapshot.outstanding_pence !== 0 || !invoicePaymentIds(remote).includes(row.payment_id)) throw receiptChanged();
        return { ...target, observationVersion: snapshot.version, exportVersion: operation.version };
      }),
    ]);
    const [fresh, ...invoices] = checks;
    if (fresh.status !== 'fulfilled') throw fresh.reason;
    const checked = invoices.map(result => {
      if (result.status !== 'fulfilled') throw result.reason;
      return result.value as VerifiedTarget;
    });
    const { receipt, payment } = fresh.value as Awaited<ReturnType<typeof paymentReceiptNow>>;
    const expected = new Map<string, number>(JSON.parse(row.baseline));
    targets.forEach(target => expected.set(target.providerId, (expected.get(target.providerId) || 0) + target.outstandingPence));
    const actual = invoiceLinks(payment?.Line);
    const token = payment?.SyncToken || '';
    if (!actual || !qboId.test(token) || BigInt(token) <= BigInt(row.payment_token) || receipt.customer_id !== row.customer_id ||
        receipt.effect !== 'cash' || receipt.currency !== 'GBP' || !['available','applied'].includes(receipt.status) ||
        decimalPence(payment?.TotalAmt) !== row.total_pence || receipt.unapplied_pence !== row.after_pence ||
        actual.size !== expected.size || [...expected].some(([id, pence]) => actual.get(id) !== pence)) throw receiptChanged();
    const confirmed = await env.DB.prepare(`WITH ${verifiedOwners} UPDATE qb_payment_splits AS s SET status='confirmed',reason='',checked_at=?
      WHERE s.id=? AND s.${pendingSplit} AND ${activeCompany}
        AND EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=s.environment AND p.realm_id=s.realm_id AND p.payment_id=s.payment_id
          AND p.version=? AND NOT ${newerPaymentEvidence} AND EXISTS(SELECT 1 FROM accounting_owners v
            WHERE v.remote_id=p.customer_id AND v.local_id=?))
        AND ${targetFence('?', 's.environment', 's.realm_id')}${permission.sql} RETURNING id`)
      .bind(...ownerBindings(company, [row.customer_id]), Date.now(), row.id, ...companyScope(company), receipt.version, row.local_customer_id,
        JSON.stringify(checked), row.local_customer_id, ...permission.args).first();
    if (confirmed || (await env.DB.prepare('SELECT status FROM qb_payment_splits WHERE id=?').bind(row.id).first<string>('status')) === 'confirmed') {
      return attempted('confirmed');
    }
  } catch (error) {
    if (error instanceof Error) console.warn('QuickBooks receipt split read-back', row.id, error.name);
  }
  await mark(env, row, 'uncertain', uncertainReason);
  await permission.check(env);
  return attempted('uncertain', uncertainReason);
}

async function sendSplit(req: Request, env: Env, company: Connection, plan: Plan, actor: User, permission: StaffWritePermission,
  approval: NonNullable<Awaited<ReturnType<typeof applicationAuthorization>>>) {
  const provider = await realPaymentProvider(req, env, company);
  if (company.environment === 'production' && provider !== 'intuit-live') throw paymentBlocked(eligibilityMessage);
  const { receipt, payment, eligible, invoices } = plan;
  const id = crypto.randomUUID(), at = Date.now(), targets = JSON.stringify(invoices);
  const fence = `p.environment=? AND p.realm_id=? AND p.payment_id=? AND p.version=?
    AND p.connection_generation=? AND p.connection_version=? AND ${availableReceipt} AND ${owner} AND ${mappedOwner}
    AND p.unapplied_pence=? AND p.read_started_at>=? AND ${freshSync} AND NOT ${newerPaymentEvidence} AND NOT ${reservationIntegrityIssue}
    AND ${freeReceipt} AND NOT ${receiptEvidenceHeld('p')}
    AND ${targetFence('?', 'p.environment', 'p.realm_id')}`;
  const fenceArgs = [...scope(company, receipt.payment_id), receipt.version, company.generation, company.version,
    eligible.local_id, eligible.local_id, plan.available, at - writeWindow, at - RECEIPT_STALE_AFTER, targets, eligible.local_id] as const;
  const permissionFence = `${activeCompany} AND ${admin} AND ${approval.gate}${permission.sql}`;
  const permissionArgs = [...companyScope(company), actor.id, ...approval.scope, ...permission.args];
  const row = await env.DB.prepare(`WITH ${verifiedOwners} INSERT INTO qb_payment_splits(id,environment,realm_id,payment_id,
      customer_id,local_customer_id,total_pence,receipt_version,payment_token,before_pence,after_pence,baseline,targets,provider,
      generation,connection_version,actor,created_at,status)
    SELECT ?,p.environment,p.realm_id,p.payment_id,p.customer_id,?,p.total_pence,p.version,?,p.unapplied_pence,?,?,?,?,
      p.connection_generation,p.connection_version,?,?,'sending'
    FROM qb_payment_receipts p WHERE ${fence} AND NOT ${splitReceiptBusy('p')}
      AND NOT EXISTS(SELECT 1 FROM json_each(?) t WHERE ${splitInvoiceBusy('p.environment', 'p.realm_id', "t.value->>'$.invoiceId'")})
      AND ${permissionFence}
    ON CONFLICT DO NOTHING RETURNING *`)
    .bind(...ownerBindings(company, [receipt.customer_id]), id, eligible.local_id, payment.SyncToken!, plan.unappliedPence,
      plan.baseline, targets, provider, actor.id, at, ...fenceArgs, targets, ...permissionArgs).first<SplitRow>();
  if (!row) await permission.check(env);
  if (!row) throw receiptChanged();
  const payload = { Id: payment.Id, SyncToken: payment.SyncToken, sparse: true, CustomerRef: { value: row.customer_id }, TotalAmt: payment.TotalAmt,
    Line: [...(payment.Line as Line[] | undefined ?? []), ...invoices.map(invoice => ({
      Amount: invoice.outstandingPence / 100, LinkedTxn: [{ TxnId: invoice.providerId, TxnType: 'Invoice' }],
    }))] };
  const beforeSend = async () => {
    const began = Date.now();
    const saved = await env.DB.prepare(`WITH ${verifiedOwners} UPDATE qb_payment_splits AS s SET submitted_at=?
      WHERE id=? AND status='sending' AND submitted_at=0 AND created_at>=?
        AND EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE ${fence}) AND ${permissionFence} RETURNING id`)
      .bind(...ownerBindings(company, [receipt.customer_id]), began, row.id, began - writeWindow, ...fenceArgs, ...permissionArgs).first();
    if (!saved) await permission.check(env);
    if (!saved) throw receiptChanged();
    row.submitted_at = began;
  };
  try {
    await plan.resources.write('/payment?minorversion=75&requestid=' + row.id, payload, 'application/json', beforeSend);
  } catch (error) {
    if (!row.submitted_at || writeWasRefused(error)) {
      await mark(env, row, 'refused', 'QuickBooks did not accept this split. Reopen the receipt before trying again.');
      throw error;
    }
  }
  return confirmReadback(req, env, company, row, permission);
}

export async function reviewSplit(req: Request, env: Env, company: Connection, receipt: ReservationReceipt, actor: User,
  permission: StaffWritePermission, action: string, body: Record<string, unknown>) {
  await permission.check(env);
  const existing = await pendingAttempt(env, company, receipt.payment_id);
  if (existing) {
    if (action !== 'split-recheck' || (!existing.submitted_at || existing.status === 'sending') && existing.created_at + writeWindow >= Date.now()) {
      return attempted('uncertain', uncertainReason);
    }
    if (!existing.submitted_at) {
      const refused = await env.DB.prepare(`UPDATE qb_payment_splits SET status='refused',checked_at=?,reason=?
        WHERE id=? AND ${pendingSplit} AND submitted_at=0 RETURNING id`)
        .bind(Date.now(), 'The split expired before submission.', existing.id).first();
      return refused ? attempted('refused', 'The previous split expired before submission. Review the receipt again.') : attempted('uncertain', uncertainReason);
    }
    return confirmReadback(req, env, company, existing, permission);
  }
  if (action === 'split-recheck') throw receiptChanged();
  const preview = action === 'split-preview';
  const approval = preview ? null : await applicationAuthorization(req, env, company, true);
  if (!preview && !approval) throw paymentBlocked('Review approval for direct splits in this QuickBooks company.');
  if (receipt.internal_shop || receipt.status !== 'available' || !receipt.unapplied_pence) throw paymentBlocked(eligibilityMessage);
  const plan = await splitPlan(req, env, company, receipt, splitSelection(body));
  await permission.check(env);
  if (!approval) return previewDto(plan);
  if (body.confirmed !== true || body.fingerprint !== plan.fingerprint) throw receiptChanged();
  return sendSplit(req, env, company, plan, actor, permission, approval);
}
