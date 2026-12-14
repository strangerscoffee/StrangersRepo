import { ApiError, type Env } from '../http';
import { activeCompany, companyScope, id, ProviderError, resourceReader, type Connection } from './connection';
import { digest } from './crypto';
import { bindInternalShopFromReceipt } from './internalShopPayments';
import { decimalPence, isVoided, type Environment, type TransactionStatus } from './preview';
import { receiptEvidenceHeld, splitReceiptBusy } from './paymentSplitSchema';

interface RemotePayment extends TransactionStatus {
  Id?: string;
  SyncToken?: string;
  CurrencyRef?: { value?: unknown };
  CustomerRef?: { value?: unknown; name?: unknown };
  PaymentRefNum?: unknown;
  TxnDate?: unknown;
  UnappliedAmt?: unknown;
  MetaData?: { LastUpdatedTime?: unknown };
  Line?: unknown;
}
export interface PaymentAllocation {
  lineNumber: number;
  linkNumber: number;
  type: string;
  id: string;
  amountPence: number | null;
}
type ReceiptStatus = 'available' | 'applied' | 'recorded' | 'review' | 'void' | 'deleted';
type PaymentEffect = 'cash' | 'credit' | 'noncash' | 'reversal' | 'unknown';
export interface PaymentReceipt {
  environment: Environment; realm_id: string; payment_id: string; connection_generation: string; connection_version: number;
  customer_id: string; customer_name: string; reference: string; txn_date: string; currency: string;
  total_pence: number | null; unapplied_pence: number | null; effect: PaymentEffect;
  status: ReceiptStatus; reason: string; sync_token: number; provider_updated_at: number;
  read_started_at: number; observed_at: number; version: number;
}

const reference = (value: unknown) => typeof value === 'string' && /^\d{1,32}$/.test(value) ? value : '';
const label = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
export const PAYMENT_CUSTOMER_NAME_LIMIT = 180;
const timestamp = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const completePaymentObject = (value: unknown): value is Record<string, unknown> => record(value) &&
  (value.sparse === undefined || value.sparse === false || value.sparse === 'false') && (value.domain === undefined || value.domain === 'QBO');
const canReadRevision = (updatedAt: number, startedAt: number) => Number.isFinite(updatedAt) && updatedAt > 0 && updatedAt <= startedAt + 120_000;
const retry = () => new ProviderError(503);
export const SNAPSHOT_READ_AGE = 5 * 60_000;
// Mutation guards alias the receipt as p. An event that points to a revision the
// fresh read did not cover must finish before the reservation or application.
// Receipt CDC keys already persist the provider revision, including on jobs
// queued by an earlier deployment. Signed webhook keys use a different prefix.
const cdcToken = (event: string) => `substr(${event}.event_key,instr(${event}.event_key,':cdc:Payment:')+
  length(':cdc:Payment:'||${event}.entity_id||':'||${event}.event_at||':'||${event}.operation||':'))`;
const newerRevision = (event: string, evidence: string) => {
  const token = cdcToken(event);
  return `(${event}.event_key GLOB 'receipt-sync:*:cdc:Payment:*' AND ${token}<>'' AND
    (${token} GLOB '*[^0-9]*' OR CAST(${token} AS INTEGER)>${evidence}.sync_token))`;
};
const eventNeedsRead = (event: string, evidence = 'p') => `((${event}.operation IN ('create','update')
    AND (${event}.event_at>${evidence}.provider_updated_at+2000 OR ${newerRevision(event, evidence)}))
  OR (${event}.operation IN ('void','delete') AND p.status NOT IN ('void','deleted')
    AND ${event}.event_at>=${evidence}.provider_updated_at-2000))`;
const pendingPayment = (evidence: string) => `EXISTS(SELECT 1 FROM quickbooks_events e
  WHERE e.environment=p.environment AND e.realm_id=p.realm_id AND e.entity='Payment' AND e.entity_id=p.payment_id
    AND e.state<>'done' AND (${evidence}))`;
export const newerPaymentEvidence = pendingPayment(eventNeedsRead('e'));
const pendingPaymentRead = `(e.created_at>=p.read_started_at OR ${eventNeedsRead('e')})`;
export const pendingPaymentEvidence = pendingPayment(pendingPaymentRead);
export const blockedPaymentEvidence = pendingPayment(`e.state IN ('review','paused') AND ${pendingPaymentRead}`);

// Older Workers used this exact reason only after validating a balanced zero transaction.
export const legacyZeroReceiptReason = 'Check how this zero-value payment affects the account.';
export const unconfirmedZeroReceiptLinks = 'QuickBooks returned a zero-value payment without confirming its previously recorded allocations.';
export const zeroNonCash = (receipt: string) =>
  `(${receipt}.effect='noncash' AND ${receipt}.total_pence IS 0 AND ${receipt}.unapplied_pence IS 0)`;
const substantiveZeroLink = (allocation: string) => `(${allocation}.amount_pence IS NOT 0 OR ${allocation}.reversed<>0
  OR ${allocation}.txn_type NOT IN ('Invoice','CreditMemo') OR length(${allocation}.txn_id) NOT BETWEEN 1 AND 32
  OR ${allocation}.txn_id GLOB '*[^0-9]*')`;
export const recordedNonCashReceipt = (receipt: string) => `(${zeroNonCash(receipt)} AND (
    (${receipt}.status='recorded' AND ${receipt}.reason='')
    OR (${receipt}.status='review' AND ${receipt}.reason='${legacyZeroReceiptReason}'
      AND NOT EXISTS(SELECT 1 FROM qb_payment_allocations zero_link
        WHERE zero_link.environment=${receipt}.environment AND zero_link.realm_id=${receipt}.realm_id
          AND zero_link.payment_id=${receipt}.payment_id AND ${substantiveZeroLink('zero_link')}))
  ))`;
export const zeroNonCashObligation = `(${zeroNonCash('p')} AND EXISTS(SELECT 1 FROM qb_payment_reservations zero_hold
  WHERE zero_hold.environment=p.environment AND zero_hold.realm_id=p.realm_id AND zero_hold.payment_id=p.payment_id
    AND zero_hold.status IN ('reserved','review','applied') AND (zero_hold.amount_pence>0 OR zero_hold.applied_pence>0)))`;


// Some QuickBooks Payment lines link multiple transactions but give only one amount
// for the line. Keep those links, and never spend that same amount on each target.
function paymentAllocations(lines: unknown) {
  const allocations: PaymentAllocation[] = [];
  let issue = '', invoicePence = 0, creditPence = 0;
  if (lines === undefined) return { allocations, issue, invoicePence, creditPence };
  if (!Array.isArray(lines) || lines.length > 250) {
    return { allocations, issue: 'QuickBooks returned payment lines that need review.', invoicePence, creditPence };
  }
  for (const [lineNumber, line] of lines.entries()) {
    const amount = decimalPence(line?.Amount), links = line?.LinkedTxn;
    if (!Array.isArray(links) || !links.length || allocations.length + links.length > 250) {
      issue = 'QuickBooks returned a payment line without a confirmed allocation.';
      continue;
    }
    if (links.length !== 1) issue = 'QuickBooks grouped multiple transactions in a payment line.';
    if (amount === null) issue = 'QuickBooks did not confirm the amount on a linked payment line.';
    for (const [linkNumber, link] of links.entries()) {
      const target = reference(link?.TxnId);
      const type = label(link?.TxnType, 45);
      if (!target || !type) {
        issue = 'QuickBooks returned an incomplete payment allocation.';
        continue;
      }
      const amountPence = links.length === 1 ? amount : null;
      allocations.push({ lineNumber, linkNumber, type, id: target, amountPence });
      if (type === 'Invoice' && amountPence !== null) invoicePence += amountPence;
      else if (type === 'CreditMemo' && amountPence !== null) creditPence += amountPence;
      else if (type !== 'Invoice' && type !== 'CreditMemo') issue = 'The linked transaction needs accounting review.';
    }
  }
  return { allocations, issue, invoicePence, creditPence };
}

export function confirmedPaymentVoid(payment: RemotePayment) {
  return isVoided(payment) && decimalPence(payment.TotalAmt) === 0 &&
    (payment.UnappliedAmt === undefined || decimalPence(payment.UnappliedAmt) === 0);
}

export function paymentEvidence(company: Pick<Connection, 'currency'>, payment: RemotePayment, startedAt: number) {
  const totalPence = decimalPence(payment.TotalAmt), unappliedPence = decimalPence(payment.UnappliedAmt);
  const rawCurrency = payment.CurrencyRef === undefined ? company.currency : payment.CurrencyRef?.value;
  const currency = typeof rawCurrency === 'string' && /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : '';
  const customerId = reference(payment.CustomerRef?.value);
  const candidateDay = typeof payment.TxnDate === 'string' ? payment.TxnDate : '';
  const validDay = /^\d{4}-\d{2}-\d{2}$/.test(candidateDay) && Number.isFinite(Date.parse(candidateDay)) &&
    new Date(candidateDay).toISOString().slice(0, 10) === candidateDay;
  const update = timestamp(payment.MetaData?.LastUpdatedTime);
  const providerUpdatedAt = canReadRevision(update, startedAt) ? update : 0;
  const rawToken = reference(payment.SyncToken);
  const syncToken = rawToken && Number.isSafeInteger(Number(rawToken)) ? Number(rawToken) : -1;
  const { allocations, issue, invoicePence, creditPence } = paymentAllocations(payment.Line);
  const paymentReference = payment.PaymentRefNum;
  const exactReference = typeof paymentReference === 'string' && paymentReference.length <= 120 &&
    !/[\u0000-\u001f\u007f]/.test(paymentReference) ? paymentReference : '';
  const base = { customerId, customerName: label(payment.CustomerRef?.name, PAYMENT_CUSTOMER_NAME_LIMIT), reference: exactReference,
    transactionDate: validDay ? candidateDay : '', currency, totalPence, unappliedPence,
    providerUpdatedAt, syncToken, allocations };
  const review = (reason: string, effect: PaymentEffect = 'unknown') => ({ ...base, effect, status: 'review' as ReceiptStatus, reason });
  if (confirmedPaymentVoid(payment)) {
    return { ...base, unappliedPence: 0, effect: 'reversal' as PaymentEffect, status: 'void' as ReceiptStatus, reason: '' };
  }
  if (isVoided(payment)) return review('QuickBooks has yet to confirm that the void cleared the payment.', 'reversal');
  if (!providerUpdatedAt || syncToken < 0) return review('QuickBooks did not confirm the payment revision.');
  if (!customerId || !base.transactionDate || currency !== company.currency || totalPence === null ||
    unappliedPence === null || unappliedPence > totalPence) {
    return review('Check the customer, currency, date and amounts recorded in QuickBooks.');
  }
  if (issue) return review(issue);
  const applied = totalPence - unappliedPence;
  if (!Number.isSafeInteger(invoicePence) || !Number.isSafeInteger(creditPence) || invoicePence - creditPence !== applied) {
    return review('The applied amount does not agree with the linked transactions.');
  }
  if (totalPence === 0) {
    if (invoicePence > 0 && invoicePence === creditPence) {
      return { ...base, effect: 'credit' as PaymentEffect, status: 'applied' as ReceiptStatus, reason: '' };
    }
    return { ...base, effect: 'noncash' as PaymentEffect, status: 'recorded' as ReceiptStatus, reason: '' };
  }
  return { ...base, effect: 'cash' as PaymentEffect, status: (unappliedPence ? 'available' : 'applied') as ReceiptStatus, reason: '' };
}

// Only stage complete, fully allocated records. Unapplied money and exceptional
// records still go through the point read. Store just what the projection uses.
export function snapshotPaymentEvidence(company: Connection, input: unknown, startedAt: number, cutoff: number) {
  if (!completePaymentObject(input) || !reference(input.Id) || !Array.isArray(input.Line) || !input.Line.length ||
      !record(input.MetaData)) return;
  const payment = input as RemotePayment;
  const created = timestamp(input.MetaData.CreateTime);
  if (!canReadRevision(created, startedAt) || created > cutoff) return;
  const evidence = paymentEvidence(company, payment, startedAt);
  if (evidence.status !== 'applied' || evidence.unappliedPence !== 0 || evidence.providerUpdatedAt < created) return;
  const minimal = {
    Id: payment.Id, SyncToken: payment.SyncToken, TxnDate: evidence.transactionDate,
    CustomerRef: { value: evidence.customerId, name: evidence.customerName }, CurrencyRef: { value: evidence.currency },
    PaymentRefNum: evidence.reference, TotalAmt: evidence.totalPence === null ? null : evidence.totalPence / 100,
    UnappliedAmt: 0, MetaData: { LastUpdatedTime: new Date(evidence.providerUpdatedAt).toISOString() },
    Line: evidence.allocations.map(link => ({ Amount: link.amountPence === null ? null : link.amountPence / 100,
      LinkedTxn: [{ TxnType: link.type, TxnId: link.id }] })),
  };
  const json = JSON.stringify(minimal);
  if (json.length <= 8_000) return { payment: json, startedAt, updatedAt: evidence.providerUpdatedAt, syncToken: evidence.syncToken };
}

export async function readSnapshotPayment(env: Env, company: Connection, event: {
  event_key: string; entity_id: string; operation: string;
}) {
  if (event.operation !== 'snapshot' || !event.event_key.startsWith('receipt-sync:')) return null;
  const staged = await env.DB.prepare(`SELECT s.payment,s.read_started_at,
    CASE WHEN p.provider_updated_at=s.provider_updated_at AND p.sync_token=s.sync_token THEN p.evidence_key END AS same_revision_key
    FROM qb_payment_snapshot_reads s
    LEFT JOIN qb_payment_receipts p ON p.environment=?1 AND p.realm_id=?2 AND p.payment_id=?3
    WHERE s.event_key=?4 AND s.connection_generation=?5 AND s.connection_version=?6 AND s.read_started_at>=?7
      AND (p.payment_id IS NULL OR (p.read_started_at<s.read_started_at AND p.provider_updated_at<=s.provider_updated_at
        AND p.sync_token<=s.sync_token AND (p.status NOT IN ('void','deleted') OR p.provider_updated_at<s.provider_updated_at)))
      AND NOT EXISTS(SELECT 1 FROM quickbooks_events e WHERE e.environment=?1 AND e.realm_id=?2 AND e.entity='Payment'
        AND e.entity_id=?3 AND e.event_key<>?4 AND e.state<>'done' AND (e.created_at>=s.read_started_at
          OR (e.operation IN ('create','update') AND (e.event_at>s.provider_updated_at+2000 OR ${newerRevision('e', 's')}))
          OR (e.operation IN ('void','delete') AND e.event_at>=s.provider_updated_at-2000)))
      AND NOT EXISTS(SELECT 1 FROM qb_payment_reservations r WHERE r.environment=?1 AND r.realm_id=?2 AND r.payment_id=?3
        AND r.status IN ('reserved','review','applied'))
      AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=?1 AND a.realm_id=?2 AND a.payment_id=?3
        AND a.status IN ('sending','uncertain'))
      AND NOT ${splitReceiptBusy('p', '?1', '?2', '?3')}`)
    .bind(company.environment, company.realm_id, event.entity_id, event.event_key, company.generation, company.version, Date.now() - SNAPSHOT_READ_AGE)
    .first<{ payment: string; read_started_at: number; same_revision_key: string | null }>();
  if (!staged) return null;
  const payment = JSON.parse(staged.payment) as RemotePayment;
  if (payment.Id !== event.entity_id) return null;
  if (staged.same_revision_key !== null) {
    const evidence = paymentEvidence(company, payment, staged.read_started_at);
    if (staged.same_revision_key !== await digest(JSON.stringify(evidence))) return null;
  }
  return { payment, startedAt: staged.read_started_at };
}

export async function readPayment(req: Request, env: Env, company: Connection, paymentId: string, startedAt = Date.now()) {
  const resources = await resourceReader(req, env, company);
  let payment: RemotePayment | null = null;
  try {
    const result = await resources.read('/payment/' + id(paymentId) + '?minorversion=75');
    if (!completePaymentObject(result?.Payment) || result.Payment.Id !== paymentId || Object.hasOwn(result, 'Fault')) throw retry();
    payment = result.Payment;
  } catch (error) {
    if (!(error instanceof ProviderError && (error.providerStatus === 404 ||
      error.providerStatus === 400 && error.faultCode === '610'))) throw error;
  }
  await resources.check();
  return { payment, startedAt };
}

// Retain the last verified amounts and links while a receipt check is unresolved.
function markPaymentCheckFailed(env: Env, company: Connection, paymentId: string, startedAt: number, reason: string) {
  return env.DB.prepare(`UPDATE qb_payment_receipts SET
    version=version+(status<>'review' OR reason<>?),status='review',reason=?,evidence_key='',read_started_at=?
    WHERE environment=? AND realm_id=? AND payment_id=? AND status NOT IN ('void','deleted')
      AND read_started_at<=? AND ${activeCompany}`)
    .bind(reason, reason, startedAt, company.environment, company.realm_id, paymentId, startedAt, ...companyScope(company)).run();
}

export async function recheckPayment(req: Request, env: Env, company: Connection, paymentId: string) {
  const startedAt = Date.now();
  try {
    const { payment } = await readPayment(req, env, company, paymentId, startedAt);
    if (payment) {
      const result = await projectPayment(env, company, paymentId, payment, startedAt);
      return { payment, startedAt, saved: result.saved };
    }
  } catch (error) {
    if (error instanceof ProviderError || error instanceof ApiError && error.code === 'quickbooks_read_too_large') {
      await markPaymentCheckFailed(env, company, paymentId, startedAt, 'The QuickBooks receipt check could not be completed. Recheck the receipt for current amounts.');
    }
    throw error;
  }
  await markPaymentCheckFailed(env, company, paymentId, startedAt, 'QuickBooks could not find the original receipt. Check its status in QuickBooks.');
  return { payment: null, startedAt, saved: false };
}

type ReadNotice = { operation: string; at: number; cdcToken?: string; lease?: { key: string; owner: string } };

export async function projectPayment(env: Env, company: Connection, paymentId: string, payment: RemotePayment | null, startedAt: number, notice?: ReadNotice) {
  const key = [company.environment, company.realm_id, paymentId] as const;
  const [savedReceipt, oldLinks] = await env.DB.batch<PaymentReceipt | {id: string; type: string; substantive: number}>([
    env.DB.prepare('SELECT * FROM qb_payment_receipts WHERE environment=? AND realm_id=? AND payment_id=?').bind(...key),
    env.DB.prepare(`SELECT DISTINCT old.txn_id AS id,old.txn_type AS type,${substantiveZeroLink('old')} AS substantive
      FROM qb_payment_allocations old WHERE old.environment=? AND old.realm_id=? AND old.payment_id=?`).bind(...key),
  ]);
  const existing = savedReceipt.results[0] as PaymentReceipt | undefined;
  const savedLinks = oldLinks.results as {id: string; type: string; substantive: number}[];
  const previousInvoiceIds = [...new Set(savedLinks.filter(link => link.type === 'Invoice').map(link => link.id))];
  const operation = notice?.operation;
  if (payment === null && operation !== 'delete' && operation !== 'sweep') {
    // A create or update can arrive before the resource server can serve it.
    if (operation && operation !== 'check') throw retry();
    return { saved: false, previousInvoiceIds };
  }
  const observed = payment ? paymentEvidence(company, payment, startedAt) : {
    customerId: existing?.customer_id || '', customerName: existing?.customer_name || '', reference: existing?.reference || '',
    transactionDate: existing?.txn_date || '', currency: existing?.currency || company.currency, totalPence: 0, unappliedPence: 0,
    effect: 'reversal' as PaymentEffect, status: 'deleted' as ReceiptStatus, reason: '',
    providerUpdatedAt: operation === 'delete' ? notice!.at : startedAt, syncToken: -1, allocations: [] as PaymentAllocation[],
  };
  const evidence = observed.status === 'recorded' && savedLinks.some(link => link.substantive)
    ? { ...observed, status: 'review' as ReceiptStatus, reason: unconfirmedZeroReceiptLinks, allocations: [] } : observed;
  if (payment && operation === 'delete' && evidence.providerUpdatedAt <= notice!.at + 2_000) throw retry();
  if (payment && operation === 'void' && evidence.status !== 'void' && evidence.providerUpdatedAt <= notice!.at + 2_000) throw retry();
  if (payment && (operation === 'create' || operation === 'update')) {
    // CDC advances a coverage watermark and needs a verified timestamp. A
    // signed notice can still trigger its linked invoice reads when the
    // payment lacks metadata. That payment has no confirmed spendable credit.
    if ((notice?.cdcToken !== undefined || evidence.providerUpdatedAt) &&
        evidence.providerUpdatedAt < notice!.at - 2_000) throw retry();
    if (notice?.cdcToken && (!/^\d{1,32}$/.test(notice.cdcToken) || evidence.syncToken < 0 ||
        BigInt(evidence.syncToken) < BigInt(notice.cdcToken))) throw retry();
  }
  if (existing && (existing.provider_updated_at > evidence.providerUpdatedAt ||
      (existing.sync_token > evidence.syncToken && evidence.syncToken >= 0 && existing.status !== 'deleted'))) {
    if (evidence.providerUpdatedAt || existing.status !== 'review') throw retry();
  }
  const terminal = evidence.status === 'void' || evidence.status === 'deleted';
  const fence = notice?.lease;
  const scope = `${activeCompany}${fence ? ` AND EXISTS(SELECT 1 FROM quickbooks_events WHERE event_key=? AND lease_owner=?
    AND lease_until>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))` : ''}`;
  const writeKey = crypto.randomUUID();
  // Keep previously recorded links when a zero read omits them or contradicts a substantive link.
  const retainLinks = (evidence.status === 'review' || evidence.status === 'recorded') && !evidence.allocations.length;
  const evidenceKey = await digest(JSON.stringify(evidence));
  const { allocations } = evidence;
  const changed = `environment=? AND realm_id=? AND payment_id=? AND EXISTS(SELECT 1 FROM qb_payment_receipts
    WHERE environment=? AND realm_id=? AND payment_id=? AND write_key=?)`;
  const statements = [
    env.DB.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${scope}
      ON CONFLICT(environment,realm_id,payment_id) DO UPDATE SET
        connection_generation=excluded.connection_generation,connection_version=excluded.connection_version,
        customer_id=CASE WHEN excluded.status IN ('void','deleted','review') AND excluded.customer_id='' THEN qb_payment_receipts.customer_id ELSE excluded.customer_id END,
        customer_name=CASE WHEN excluded.status IN ('void','deleted','review') AND excluded.customer_name='' THEN qb_payment_receipts.customer_name ELSE excluded.customer_name END,
        reference=CASE WHEN excluded.status IN ('void','deleted') AND excluded.reference='' THEN qb_payment_receipts.reference ELSE excluded.reference END,
        txn_date=COALESCE(NULLIF(excluded.txn_date,''),qb_payment_receipts.txn_date),currency=excluded.currency,
        total_pence=excluded.total_pence,unapplied_pence=excluded.unapplied_pence,effect=excluded.effect,status=excluded.status,reason=excluded.reason,
        sync_token=excluded.sync_token,provider_updated_at=excluded.provider_updated_at,read_started_at=excluded.read_started_at,
        observed_at=excluded.observed_at,evidence_key=excluded.evidence_key,write_key=excluded.write_key,
        version=qb_payment_receipts.version+(qb_payment_receipts.evidence_key<>excluded.evidence_key OR
          qb_payment_receipts.connection_generation<>excluded.connection_generation OR qb_payment_receipts.connection_version<>excluded.connection_version)
      WHERE excluded.read_started_at>=qb_payment_receipts.read_started_at AND excluded.provider_updated_at>=qb_payment_receipts.provider_updated_at
        AND (excluded.sync_token<0 OR qb_payment_receipts.sync_token<=excluded.sync_token OR qb_payment_receipts.status='deleted')
        AND (qb_payment_receipts.status NOT IN ('void','deleted') OR excluded.status IN ('void','deleted') OR
          excluded.provider_updated_at>qb_payment_receipts.provider_updated_at)`)
      .bind(...key, company.generation, company.version, evidence.customerId, evidence.customerName, evidence.reference,
        evidence.transactionDate, evidence.currency, evidence.totalPence, evidence.unappliedPence, evidence.effect, evidence.status,
        evidence.reason, evidence.syncToken, evidence.providerUpdatedAt, startedAt, Date.now(), evidenceKey, writeKey,
        ...companyScope(company), ...(fence ? [fence.key, fence.owner] : [])),
  ];
  if (terminal) {
    statements.push(env.DB.prepare(`UPDATE qb_payment_allocations SET reversed=1 WHERE ${changed} AND reversed<>1`)
      .bind(...key, ...key, writeKey));
  } else if (!retainLinks) {
    // Rechecks often return the same links. Reconcile their positions and values within the fenced receipt batch.
    const removed = allocations.length === 1 ? 'AND (line_number,link_number)<>(?,?)' : allocations.length
      ? `AND (line_number||':'||link_number) NOT IN (SELECT value FROM json_each(?))` : '';
    const positions = allocations.length === 1 ? [allocations[0].lineNumber, allocations[0].linkNumber] : allocations.length
      ? [JSON.stringify(allocations.map(({lineNumber, linkNumber}) => `${lineNumber}:${linkNumber}`))] : [];
    statements.push(env.DB.prepare(`DELETE FROM qb_payment_allocations WHERE ${changed} ${removed}`)
      .bind(...key, ...key, writeKey, ...positions));
  }
  if (allocations.length) {
    // A void can return only some of the earlier links. Preserve older associations
    // and append any newly visible reversal links under positions beyond active lines.
    const addLinks = terminal ? `AND NOT EXISTS(SELECT 1 FROM qb_payment_allocations old WHERE old.environment=? AND old.realm_id=?
      AND old.payment_id=? AND old.txn_type=json_extract(j.value,'$.type') AND old.txn_id=json_extract(j.value,'$.id'))` : '';
    const reconcile = terminal ? 'DO NOTHING' : `DO UPDATE SET txn_type=excluded.txn_type,txn_id=excluded.txn_id,
      amount_pence=excluded.amount_pence,reversed=excluded.reversed
      WHERE txn_type IS NOT excluded.txn_type OR txn_id IS NOT excluded.txn_id
        OR amount_pence IS NOT excluded.amount_pence OR reversed IS NOT excluded.reversed`;
    statements.push(env.DB.prepare(`INSERT INTO qb_payment_allocations
      SELECT ?,?,?,json_extract(j.value,'$.lineNumber')+?,json_extract(j.value,'$.linkNumber'),json_extract(j.value,'$.type'),
        json_extract(j.value,'$.id'),json_extract(j.value,'$.amountPence'),?
      FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM qb_payment_receipts
        WHERE environment=? AND realm_id=? AND payment_id=? AND write_key=?) ${addLinks}
      ON CONFLICT(environment,realm_id,payment_id,line_number,link_number) ${reconcile}`)
      .bind(...key, terminal ? 1000 : 0, terminal ? 1 : 0, JSON.stringify(allocations), ...key, writeKey, ...(terminal ? key : [])));
  }
  const binding = bindInternalShopFromReceipt(env, company, paymentId, writeKey);
  if (binding) statements.push(binding);
  const [written] = await env.DB.batch(statements);
  return { saved: Boolean(written.meta.changes), previousInvoiceIds };
}

// The caller supplies the linked invoice export alias from its scoped lookup.
export function paymentEvidenceHold(exported: string) {
  return `EXISTS(
    SELECT 1 FROM quickbooks_events q LEFT JOIN qb_payment_receipts p ON p.environment=q.environment
      AND p.realm_id=q.realm_id AND p.payment_id=q.entity_id AND p.status NOT IN ('void','deleted')
    WHERE q.environment=${exported}.environment AND q.realm_id=${exported}.realm_id AND q.entity='Payment'
      AND q.state<>'done' AND (q.created_at>=COALESCE(p.read_started_at,0) OR ${eventNeedsRead('q')})
      AND (EXISTS(SELECT 1 FROM quickbooks_payment_links l WHERE l.export_id=${exported}.id AND l.payment_id=q.entity_id)
        OR EXISTS(SELECT 1 FROM qb_payment_allocations a WHERE a.environment=q.environment AND a.realm_id=q.realm_id
          AND a.payment_id=q.entity_id AND a.txn_type='Invoice' AND a.txn_id=${exported}.remote_id AND a.reversed=0))
  ) OR EXISTS(
    SELECT 1 FROM qb_payment_allocations a JOIN qb_payment_receipts p ON p.environment=a.environment
      AND p.realm_id=a.realm_id AND p.payment_id=a.payment_id
    WHERE a.environment=${exported}.environment AND a.realm_id=${exported}.realm_id AND a.txn_type='Invoice'
      AND a.txn_id=${exported}.remote_id AND a.reversed=0
      AND ((p.status='review' AND NOT ${recordedNonCashReceipt('p')})
        OR (${zeroNonCash('p')} AND (
          NOT ${recordedNonCashReceipt('p')} OR ${zeroNonCashObligation} OR ${receiptEvidenceHeld('p')} OR ${splitReceiptBusy('p')}
          OR EXISTS(SELECT 1 FROM qb_payment_applications zero_application WHERE zero_application.environment=p.environment
            AND zero_application.realm_id=p.realm_id AND zero_application.payment_id=p.payment_id
            AND zero_application.status IN ('sending','uncertain'))
          OR NOT EXISTS(SELECT 1 FROM quickbooks_connections current_company
            WHERE current_company.environment=p.environment AND current_company.realm_id=p.realm_id AND current_company.status='connected'
              AND current_company.generation=p.connection_generation AND current_company.version=p.connection_version
              AND current_company.currency=p.currency)
        )))
  )`;
}
