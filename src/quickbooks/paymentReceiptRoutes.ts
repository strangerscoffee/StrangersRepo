import { ApiError, type Env, invalid, json, readJson } from '../http';
import { csvCell } from '../../public/shared/csv.js';
import { connection, environment, id, type Connection } from './connection';
import { processEvents } from './jobs';
import { applicationEnabled } from './paymentApplications';
import { settings } from './settings';
import { object, version } from '../wholesaleStore';
import { receiptChanged, receiptReservations, revalidatePaymentReservations, savedPaymentReceipt, verifiedOwners } from './paymentReservations';
import { paymentSyncRow, RECEIPT_STALE_AFTER, requestPaymentReceiptSync, runPaymentReceiptSync, type PaymentSync } from './paymentReceiptSync';
import { pendingPaymentEvidence, projectPayment, readPayment, type PaymentReceipt } from './paymentReceipts';

const PAGE = 50;
const filters = ['all','available','applied','reserved','review','void','deleted'];
const missing = () => new ApiError(404, 'payment_not_found', 'This receipt is unavailable for the selected QuickBooks company.');
const changed = () => new ApiError(409, 'quickbooks_changed', 'The QuickBooks company changed. Reopen the receipt register.');
type DisplayReceipt = PaymentReceipt & {
  account_id: string | null; account_name: string | null; review_reason: string; display_status: string; reserved_pence: number;
  available_pence: number; scoped_reserved_pence: number; counted: number;
};
interface ReceiptSummary {
  count: number; receivedPence: number; reservedPence: number; heldPence: number; availablePence: number; reviewCount: number;
}
type ReceiptSummaryRow = ReceiptSummary & {accountVerified: number | null; lastCheckedAt: number | null};

async function scopedCompany(req: Request, env: Env) {
  const params = new URL(req.url).searchParams;
  const requested = params.get('environment') || params.get('env'), realm = params.get('realmId');
  if (params.has('environment') && params.has('env') && params.get('environment') !== params.get('env')) throw invalid('Choose one QuickBooks environment.');
  const mode = requested ? environment(requested) : (await settings(env)).active_environment;
  const company = await connection(env, mode);
  if (realm !== null && id(realm) !== company.realm_id) throw changed();
  return company;
}
async function assertCompany(env: Env, company: Connection) {
  const latest = await connection(env, company.environment);
  if (latest.realm_id !== company.realm_id || latest.version !== company.version || latest.generation !== company.generation ||
      latest.status !== company.status) throw changed();
}
async function syncStatus(env: Env, company: Connection) {
  const [row, pending] = await Promise.all([
    paymentSyncRow(env, company),
    env.DB.prepare(`SELECT 1 FROM quickbooks_events WHERE environment=? AND realm_id=? AND entity='Payment'
      AND state IN ('queued','processing') LIMIT 1`).bind(company.environment, company.realm_id).first(),
  ]);
  const stale = company.status !== 'connected' || Boolean(row?.covered_through && (
    row.covered_through < Date.now() - RECEIPT_STALE_AFTER || row.phase !== 'cdc' ||
    row.connection_generation !== company.generation || row.connection_version !== company.version));
  const view = (sync: PaymentSync | null) => ({
    coveredFrom: sync?.covered_from || null, coveredThrough: sync?.covered_through ? new Date(sync.covered_through).toISOString() : null,
    lastSuccessAt: sync?.last_success_at || null, lastError: sync?.last_error || '', pending: company.status === 'connected' &&
      Boolean(!sync?.covered_through || sync.phase !== 'cdc' || pending), stale,
  });
  return { stale, sync: view(row) };
}
const companyDto = (company: Connection) => ({
  environment: company.environment, realmId: company.realm_id || null, name: company.company_name, status: company.status, currency: company.currency || 'GBP',
});

function receiptQueries(company: Connection, stale: boolean, paymentId: string | null, filters: RegisterFilter) {
  const params = [company.environment, company.realm_id, company.generation, null, company.version, stale ? 1 : 0,
    Date.now() - RECEIPT_STALE_AFTER, filters.q, paymentId, filters.status, filters.from, filters.to, filters.accountId, filters.orderId] as const;
  const status = `CASE
    WHEN p.status IN ('void','deleted') THEN ''
    WHEN p.connection_generation<>?3 OR p.connection_version<>?5 OR (?6=1 AND p.observed_at<?7)
      THEN 'The last QuickBooks evidence needs another check.'
    WHEN p.status='review' THEN p.reason
    WHEN ${pendingPaymentEvidence} THEN 'A QuickBooks payment change is still being checked.'
    WHEN v.local_id IS NULL THEN 'Verify which wholesale business owns this QuickBooks customer.'
    WHEN EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=p.environment AND a.realm_id=p.realm_id
      AND a.payment_id=p.payment_id AND a.status IN ('sending','uncertain')) THEN 'The outcome of the payment application needs confirmation.'
    WHEN EXISTS(SELECT 1 FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id
      AND r.payment_id=p.payment_id AND r.status='review') THEN 'The order reservation needs a QuickBooks check.'
    ELSE '' END`;
  const search = `?8='' OR instr(lower(v.business),?8)>0 OR instr(lower(p.customer_name),?8)>0 OR instr(p.customer_id,?8)>0
    OR instr(p.payment_id,?8)>0 OR instr(lower(p.reference),?8)>0 OR EXISTS(
      SELECT 1 FROM qb_payment_reservations r LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=r.order_id
      LEFT JOIN wholesale_invoices i ON i.seq=r.invoice_id
      WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.payment_id=p.payment_id
        AND (instr(lower(r.order_id),?8)>0 OR instr(lower(json_extract(o.data,'$.reference')),?8)>0 OR instr(lower(i.invoice_number),?8)>0)
    ) OR EXISTS(
      SELECT 1 FROM qb_payment_allocations a
      LEFT JOIN quickbooks_exports e ON a.txn_type='Invoice' AND e.environment=a.environment AND e.realm_id=a.realm_id
        AND e.remote_id=a.txn_id AND e.state='linked'
      LEFT JOIN wholesale_invoices i ON i.seq=e.invoice_id
      LEFT JOIN wholesale_invoice_coverage c ON c.invoice_id=i.seq
      LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=c.order_id
      WHERE a.environment=p.environment AND a.realm_id=p.realm_id AND a.payment_id=p.payment_id
        AND (instr(a.txn_id,?8)>0 OR instr(lower(i.invoice_number),?8)>0 OR instr(lower(c.order_id),?8)>0
          OR instr(lower(json_extract(o.data,'$.reference')),?8)>0 OR EXISTS(
            SELECT 1 FROM wholesale_invoiced_elsewhere x LEFT JOIN wholesale_preview xo ON xo.kind='order' AND xo.id=x.order_id
            WHERE a.txn_type='Invoice' AND x.environment=a.environment AND x.realm_id=a.realm_id AND x.remote_id=a.txn_id
              AND (instr(lower(x.doc_number),?8)>0 OR instr(lower(x.order_id),?8)>0 OR instr(lower(json_extract(xo.data,'$.reference')),?8)>0)
          ))
    )`;
  const query = `WITH ${verifiedOwners}, receipts AS (
    SELECT p.*,v.local_id AS account_id,v.business AS account_name,${status} AS review_reason,
      COALESCE((SELECT SUM(r.amount_pence) FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id
        AND r.payment_id=p.payment_id AND r.status IN ('reserved','review')),0) AS reserved_pence,
      COALESCE((SELECT SUM(r.amount_pence) FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id
        AND r.payment_id=p.payment_id AND r.status IN ('reserved','review') AND r.order_id=?14),0) AS order_reserved_pence,
      (p.effect='cash' AND p.connection_generation=?3 AND p.connection_version=?5 AND (?6=0 OR p.observed_at>=?7)
        AND NOT ${pendingPaymentEvidence}) AS counted
    FROM qb_payment_receipts p LEFT JOIN owners v ON v.remote_id=p.customer_id
    WHERE p.environment=?1 AND p.realm_id=?2 AND (?9 IS NULL OR p.payment_id=?9) AND (${search})
      AND (?11 IS NULL OR p.txn_date>=?11) AND (?12 IS NULL OR (p.txn_date<>'' AND p.txn_date<=?12))
      AND (?13 IS NULL OR v.local_id=?13)
      AND (?14 IS NULL OR EXISTS(SELECT 1 FROM qb_payment_reservations r
        WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.payment_id=p.payment_id AND r.order_id=?14
          AND r.status IN ('reserved','review','applied')))
  ), reviewed AS (
    SELECT receipts.*,CASE WHEN ?14 IS NULL THEN reserved_pence ELSE order_reserved_pence END AS scoped_reserved_pence,
      CASE WHEN review_reason<>'' THEN 'review' WHEN status='available' AND reserved_pence>0 THEN 'reserved'
      ELSE status END AS display_status,
      CASE WHEN review_reason='' AND status='available' THEN MAX(0,unapplied_pence-reserved_pence) ELSE 0 END AS available_pence
    FROM receipts
  ), selected AS (
    SELECT * FROM reviewed p WHERE ?10='all' OR display_status=?10
      OR (?10='available' AND available_pence>0)
      OR (?10='applied' AND display_status IN ('available','reserved') AND EXISTS(
        SELECT 1 FROM qb_payment_allocations a WHERE a.environment=p.environment AND a.realm_id=p.realm_id
          AND a.payment_id=p.payment_id AND a.txn_type='Invoice' AND a.amount_pence>0 AND a.reversed=0))
  )`;
  return { params, query };
}

function listDto(row: DisplayReceipt) {
  return {
    paymentId: row.payment_id, customerId: row.customer_id, customerName: row.customer_name, accountId: row.account_id,
    accountName: row.account_name, reference: row.reference, transactionDate: row.txn_date, currency: row.currency,
    totalPence: row.total_pence, unappliedPence: row.unapplied_pence, reservedPence: row.reserved_pence, availablePence: row.available_pence,
    status: row.display_status, effect: row.effect, reason: row.review_reason || row.reason, providerUpdatedAt: row.provider_updated_at || null,
    observedAt: row.observed_at, version: row.version,
  };
}

function readCursor(raw: string | null, company: Connection): [string, string] | null {
  if (!raw) return null;
  try {
    if (raw.length > 280) throw new Error();
    const value = JSON.parse(atob(raw));
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== company.environment || value[1] !== company.realm_id ||
      typeof value[2] !== 'string' || !/^(?:\d{4}-\d{2}-\d{2})?$/.test(value[2])) throw new Error();
    return [value[2], id(value[3])];
  } catch {
    throw invalid('Reopen the receipt register before loading more results.');
  }
}

interface RegisterFilter { q: string; status: string; from: string | null; to: string | null; accountId: string | null; orderId: string | null }
const allReceipts: RegisterFilter = { q: '', status: 'all', from: null, to: null, accountId: null, orderId: null };
function receiptFilter(params: URLSearchParams): RegisterFilter {
  const status = params.get('status') || 'all', q = (params.get('q') || '').trim().slice(0, 120).toLowerCase();
  const from = params.get('from'), to = params.get('to');
  if (!filters.includes(status)) throw invalid('Choose a receipt status.');
  const validDay = (day: string | null) => day === null || /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
  if (!validDay(from) || !validDay(to) || from && to && from > to) throw invalid('Choose a valid receipt period.');
  const accountId = params.get('accountId'), orderId = params.get('orderId');
  if (accountId !== null && !/^[A-Za-z0-9._:-]{1,120}$/.test(accountId) || orderId !== null && !/^[A-Za-z0-9._:-]{1,140}$/.test(orderId)) {
    throw invalid('Choose a valid business or order for these receipts.');
  }
  return { q, status, from, to, accountId, orderId };
}

async function exportReceipts(req: Request, env: Env, company: Connection) {
  const { stale } = await syncStatus(env, company), filter = receiptFilter(new URL(req.url).searchParams);
  const { query, params } = receiptQueries(company, stale, null, filter);
  const { results } = await env.DB.prepare(`${query} SELECT * FROM selected ORDER BY txn_date DESC,payment_id DESC LIMIT 5001`)
    .bind(...params).all<DisplayReceipt>();
  if (results.length > 5000) throw invalid('Narrow the dates or search to export up to 5,000 receipts.');
  await assertCompany(env, company);
  const iso = (ms: number) => ms ? new Date(ms).toISOString() : null;
  const headings = ['Company', 'Environment', 'Realm', 'Payment ID', 'Business', 'QuickBooks customer', 'QuickBooks customer ID',
    'Payment reference', 'Received', 'Currency', 'Accounting effect', 'Status', 'QuickBooks total pence', 'QuickBooks unapplied pence',
    'Reserved pence', 'Held for review pence', 'Available pence', 'Provider updated', 'Last checked', 'Review reason'];
  const rows = results.map(row => [
    company.company_name, company.environment, company.realm_id, row.payment_id, row.account_name, row.customer_name, row.customer_id,
    row.reference, row.txn_date, row.currency, row.effect, row.display_status, row.total_pence, row.unapplied_pence,
    row.display_status === 'review' ? 0 : row.scoped_reserved_pence, row.display_status === 'review' ? row.scoped_reserved_pence : 0, row.available_pence,
    iso(row.provider_updated_at), iso(row.observed_at), row.review_reason || row.reason,
  ]);
  return new Response([headings, ...rows].map(row => row.map(value => csvCell(value, true)).join(',')).join('\r\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="payment-receipts.csv"', 'cache-control': 'private, no-store' },
  });
}

async function listReceipts(req: Request, env: Env, company: Connection) {
  const paramsIn = new URL(req.url).searchParams, filter = receiptFilter(paramsIn);
  const cursor = readCursor(paramsIn.get('cursor'), company), { stale, sync } = await syncStatus(env, company);
  const { query, params } = receiptQueries(company, stale, null, filter);
  const [result, totals] = await env.DB.batch<DisplayReceipt | ReceiptSummaryRow>([
    env.DB.prepare(`${query} SELECT * FROM selected
      WHERE (?15 IS NULL OR (txn_date,payment_id)<(?15,?16)) ORDER BY txn_date DESC,payment_id DESC LIMIT ?17`)
      .bind(...params, cursor?.[0] ?? null, cursor?.[1] ?? null, PAGE + 1),
    env.DB.prepare(`${query} SELECT COUNT(*) AS count,COALESCE(SUM(total_pence) FILTER(WHERE counted),0) AS receivedPence,
      COALESCE(SUM(scoped_reserved_pence) FILTER(WHERE display_status='reserved'),0) AS reservedPence,
      COALESCE(SUM(scoped_reserved_pence) FILTER(WHERE display_status='review'),0) AS heldPence,
      COALESCE(SUM(available_pence),0) AS availablePence,COUNT(*) FILTER(WHERE display_status='review') AS reviewCount,
      CASE WHEN ?13 IS NOT NULL THEN EXISTS(SELECT 1 FROM owners WHERE local_id=?13) END AS accountVerified,
      MAX(observed_at) FILTER(WHERE counted AND display_status<>'review') AS lastCheckedAt FROM selected`)
      .bind(...params),
  ]);
  const rows = result.results as DisplayReceipt[];
  const {accountVerified, lastCheckedAt, ...summary} = totals.results[0] as ReceiptSummaryRow;
  const last = rows[PAGE - 1], nextCursor = rows.length > PAGE ? btoa(JSON.stringify([company.environment, company.realm_id, last.txn_date, last.payment_id])) : null;
  await assertCompany(env, company);
  const accountEvidence = filter.accountId ? {verified:!!accountVerified, lastCheckedAt} : undefined;
  return json({ company: companyDto(company), sync, count: summary.count, summary, accountEvidence, receipts: rows.slice(0, PAGE).map(listDto), nextCursor });
}

async function receiptDetail(env: Env, company: Connection, paymentId: string) {
  const { stale, sync } = await syncStatus(env, company);
  const { query, params } = receiptQueries(company, stale, paymentId, allReceipts);
  const receipt = await env.DB.prepare(`${query} SELECT * FROM selected`).bind(...params).first<DisplayReceipt>();
  if (!receipt) throw missing();
  const [allocations, reservations] = await Promise.all([
    env.DB.prepare(`SELECT a.txn_type AS type,a.txn_id AS id,a.amount_pence AS amountPence,a.reversed,a.line_number AS lineNumber,
      i.seq AS invoiceId,COALESCE(i.invoice_number,(
        SELECT MIN(x.doc_number) FROM wholesale_invoiced_elsewhere x WHERE a.txn_type='Invoice'
          AND x.environment=a.environment AND x.realm_id=a.realm_id AND x.remote_id=a.txn_id
      )) AS invoiceNumber,(
        SELECT json_group_array(order_id) FROM (
          SELECT order_id FROM wholesale_invoice_coverage WHERE invoice_id=i.seq
          UNION SELECT order_id FROM wholesale_invoiced_elsewhere x WHERE a.txn_type='Invoice'
            AND x.environment=a.environment AND x.realm_id=a.realm_id AND x.remote_id=a.txn_id
        )
      ) AS orderIds
      FROM qb_payment_allocations a LEFT JOIN quickbooks_exports e ON a.txn_type='Invoice' AND e.environment=a.environment
        AND e.realm_id=a.realm_id AND e.remote_id=a.txn_id AND e.state='linked'
      LEFT JOIN wholesale_invoices i ON i.seq=e.invoice_id
      WHERE a.environment=? AND a.realm_id=? AND a.payment_id=? ORDER BY a.line_number,a.link_number`)
      .bind(company.environment, company.realm_id, paymentId)
      .all<{type: string; id: string; amountPence: number | null; reversed: number; lineNumber: number; invoiceId: number | null;
        invoiceNumber: string | null; orderIds: string}>(),
    receiptReservations(env, company, receipt),
  ]);
  await assertCompany(env, company);
  return json({ company: companyDto(company), sync, applyEnabled: await applicationEnabled(env, company), receipt: {
    ...listDto(receipt), allocations: allocations.results.map(row => ({ ...row, orderIds: JSON.parse(row.orderIds),
      status: row.reversed ? 'Reversed' : 'Recorded in QuickBooks' })), reservations,
  } });
}

export async function handlePaymentReceiptRoutes(req: Request, env: Env, action: string, ctx?: ExecutionContext) {
  const detail = /^\/receipts\/(\d{1,32})$/.exec(action);
  if (req.method === 'GET' && (action === '/receipts' || detail || action === '/receipts/export.csv')) {
    const company = await scopedCompany(req, env);
    if (action === '/receipts/export.csv') return exportReceipts(req, env, company);
    return detail ? receiptDetail(env, company, detail[1]) : listReceipts(req, env, company);
  }
  const refresh = /^\/receipts\/(\d{1,32})\/refresh$/.exec(action);
  if (req.method === 'POST' && refresh) {
    const body = object(await readJson(req, 4096));
    const company = await scopedCompany(req, env);
    if (company.status !== 'connected' || new URL(req.url).searchParams.get('realmId') !== company.realm_id) throw changed();
    const paymentId = refresh[1], existing = await savedPaymentReceipt(env, company, paymentId);
    if (!existing) throw missing();
    if (existing.version !== version(body.version)) throw receiptChanged();
    const { payment, startedAt } = await readPayment(req, env, company, paymentId);
    if (!payment) throw new ApiError(409, 'payment_review_required', 'QuickBooks could not confirm the original receipt. Check its status in QuickBooks.');
    const { saved } = await projectPayment(env, company, paymentId, payment, startedAt);
    if (saved) await revalidatePaymentReservations(env, company, paymentId);
    return receiptDetail(env, company, paymentId);
  }
  if (req.method === 'POST' && action === '/receipts/sync') {
    await readJson(req, 4096);
    const company = await scopedCompany(req, env);
    await requestPaymentReceiptSync(env, company);
    const sync = async () => {
      const keys = await runPaymentReceiptSync(req, env, company);
      if (keys.length) await processEvents(req, env, 5, keys, Date.now() + 30_000);
    };
    if (ctx) ctx.waitUntil(sync());
    else await sync();
    return json({ queued: true }, 202);
  }
  return null;
}
