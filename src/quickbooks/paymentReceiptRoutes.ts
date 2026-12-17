import { ApiError, type Env, invalid, json, readJson } from '../http';
import type { StaffSession, User } from '../auth';
import { staffWritePermission } from '../access';
import { csvCell } from '../../public/shared/csv.js';
import { connection, environment, id, type Connection } from './connection';
import { wakeQuickBooksReceipts } from './paymentReceiptBackground';
import { heldReservationAmount } from './paymentAllocationEvidence';
import { readRemittance, receiptAllocationSuggestion } from './paymentAllocationSuggestions';
import { applicationEnabled } from './paymentApplications';
import { settings } from './settings';
import { object, version } from '../wholesaleStore';
import type { Customer } from '../wholesaleAccounts';
import { customerLocations } from '../wholesaleCustomers';
import { orderLocation } from '../invoicing/branchScope';
import { receiptChanged, receiptReservationQuery, receiptReservations, revalidatePaymentReservations, savedPaymentReceipt, verifiedOwnerQuery, ownerBindings, type ReceiptReservationRow } from './paymentReservations';
import { receiptApplicationIssue, receiptCustomerEvidenceConflict, receiptInvoices, receiptNameCandidate, receiptNameMatches, receiptReservationIssue,
  receiptReviewedAliasCandidate, receiptTradingCandidate } from './paymentReceiptMatches';
import { paymentSyncRow, receiptHistoryComplete, RECEIPT_STALE_AFTER, requestPaymentReceiptSync } from './paymentReceiptSync';
import { blockedPaymentEvidence, legacyZeroReceiptReason, pendingPaymentEvidence, recordedNonCashReceipt, recheckPayment, unconfirmedZeroReceiptLinks, type PaymentReceipt } from './paymentReceipts';
import { allocationDetails, receiptSplitSuggestion, reviewSplit, setEvidenceHold } from './paymentSplit';
import { pendingSplit, receiptEvidenceHeld, splitReceiptBusy } from './paymentSplitSchema';
import { internalShopReceipt } from './internalShopPayments';
import { receiptCustomerSearch } from './customerSearch';
import { paymentHealth } from './paymentHealth';
import { paymentDailyReview } from './paymentDailyReview';
import { allocationIntegrityReview, reservationIntegrityIssue } from './paymentIntegrity';
import { paymentRegisterProjection } from './paymentRegisterProjection';

const PAGE = 50;
const needsReview = 'review_kind IS NOT NULL';
const creditStatusScope = "(NOT internal_shop OR ?15='internal')";
const statusFilters: Record<string, string> = {
  all: '1',
  review: needsReview,
  refresh: 'review_kind=?10',
  decision: 'review_kind=?10',
  ownership: "review_issue='ownership'",
  void: 'display_status=?10',
  deleted: 'display_status=?10',
  reserved: `${creditStatusScope} AND display_status=?10`,
  held: `${creditStatusScope} AND display_status=?10`,
  // A reserved receipt still has credit when verified ownership and a remaining balance are both present.
  available: `${creditStatusScope} AND CASE display_status WHEN ?10 THEN 1
    WHEN 'reserved' THEN status=?10 AND verified_owner AND unapplied_pence>reserved_pence ELSE 0 END`,
  unapplied: `${creditStatusScope} AND display_status=?10`,
  // Keep one reference to the computed display status so SQLite does not expand its classification twice.
  applied: `${creditStatusScope} AND display_status IN ('applied','available','unapplied','reserved') AND (status=?10 OR EXISTS(
    SELECT 1 ${receiptInvoices} AND a.amount_pence>0))`,
};
const missing = () => new ApiError(404, 'payment_not_found', 'This receipt is unavailable for the selected QuickBooks company.');
const changed = () => new ApiError(409, 'quickbooks_changed', 'The QuickBooks company changed. Reopen the receipt register.');
type DisplayReceipt = PaymentReceipt & {
  account_id: string | null; account_name: string | null; review_reason: string; display_status: string; reserved_pence: number;
  matched_account_id: string | null; matched_account_name: string | null;
  review_issue: string | null;
  ownershipReceiptCount?: number; ownershipReceiptPence?: number;
  available_pence: number; scoped_reserved_pence: number; counted: number; recorded_noncash: number; internal_shop: number; review_kind: 'refresh' | 'decision' | null;
};
interface ReceiptSummary {
  count: number; receivedPence: number; reservedPence: number; heldPence: number; availablePence: number; reviewCount: number;
  awaitingRefreshCount: number; needsDecisionCount: number; unverifiedCreditCount: number;
}
type ReceiptTotals = {internalPence: number; externalPence: number; awaitingAllocationPence: number; from: string | null; to: string | null};
type ReceiptSummaryRow = ReceiptSummary & ReceiptTotals & {displayCount: number | null; accountVerified: number | null; lastCheckedAt: number | null};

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
  const now = Date.now();
  const pendingPayments = `FROM quickbooks_events WHERE environment=?2 AND realm_id=?3 AND entity='Payment' AND state IN ('queued','processing')`;
  const [row, events] = await Promise.all([
    paymentSyncRow(env, company),
    env.DB.prepare(`SELECT EXISTS(SELECT 1 ${pendingPayments}) AS pending,
      EXISTS(SELECT 1 ${pendingPayments} AND state='processing' AND lease_until>?1) AS running,
      EXISTS(SELECT 1 ${pendingPayments} AND lease_until<=?1 AND retry_at<=?1) AS queued`)
      .bind(now, company.environment, company.realm_id).first<{ pending: number; running: number; queued: number }>(),
  ]);
  const connected = company.status === 'connected';
  const current = row?.connection_generation === company.generation && row.connection_version === company.version ? row : null;
  const historyComplete = receiptHistoryComplete(current);
  const stale = !connected || !historyComplete || (current?.covered_through ?? 0) < now - RECEIPT_STALE_AFTER;
  const pending = connected && Boolean(!historyComplete || events?.pending);
  const running = (current?.lease_until ?? 0) > now || events?.running;
  const progress = (prefix: string | undefined) => prefix ? env.DB.prepare(
    `SELECT COUNT(*) FILTER (WHERE state<>'done') AS pending,
      COUNT(*) FILTER (WHERE state IN ('review','paused')) AS blocked
      FROM quickbooks_events WHERE event_key>=? AND event_key<?`)
    .bind(prefix, prefix + '\uffff').first<{pending: number; blocked: number}>() : null;
  const [historyBatch, recentBatch] = await Promise.all([progress(current?.batch_prefix), progress(current?.recent_batch_prefix)]);
  const blocked = historyBatch?.blocked || recentBatch?.blocked;
  const recentTotal = current?.recent_count != null && current.recent_count >= 0 ? current.recent_count : null;
  const historyTotal = current && current.snapshot_count >= 0 ? current.snapshot_count : null;
  const recentVerified = Math.max(0, (current?.recent_position || 1) - 1 - (recentBatch?.pending || 0));
  const historyVerified = Math.max(0, (current?.position || 1) - 1 - (current?.phase === 'snapshot' ? historyBatch?.pending || 0 : 0));
  const activity = !connected ? 'offline'
    : running ? 'running'
    : current?.last_error || blocked ? 'attention'
    : (current?.retry_at ?? 0) > now || events?.pending && !events.queued ? 'retry'
    : events?.queued || current && (!historyComplete || current.batch_prefix ||
      current.pending_through || current.next_at === 0) ? 'queued'
    : current ? 'idle' : 'waiting';
  return { stale, sync: {
    coveredFrom: historyComplete ? current?.covered_from || null : null,
    coveredThrough: historyComplete && current ? new Date(current.covered_through).toISOString() : null,
    lastSuccessAt: current?.last_success_at || null, lastError: current?.last_error || '', pending, stale, activity,
    historyComplete, historyVerified, historyTotal, recentFrom: current?.recent_from || null,
    recentComplete: current?.recent_complete === 1, recentVerified, recentTotal,
  } };
}
const companyDto = (company: Connection) => ({
  environment: company.environment, realmId: company.realm_id || null, name: company.company_name, status: company.status, currency: company.currency || 'GBP',
});

function receiptQueries(company: Connection, stale: boolean, paymentId: string | null, filters: RegisterFilter, forCustomer = false) {
  const params = [company.environment, company.realm_id, company.generation, null, company.version, stale ? 1 : 0,
    Date.now() - RECEIPT_STALE_AFTER, filters.q, paymentId, filters.status, filters.from, filters.to, filters.accountId, filters.orderId,
    filters.scope, filters.amountPence] as const;
  // Find blocked candidates once per company, then check whether their event still applies to the saved receipt.
  const blockedCandidates = `SELECT entity_id FROM quickbooks_events WHERE environment=?1 AND realm_id=?2 AND entity='Payment'
    AND state IN ('review','paused')`;
  const broadTextSearch = Boolean(filters.q && !paymentId && !filters.accountId && !filters.orderId &&
    !filters.from && !filters.to && !forCustomer);
  // Broad searches can read related references once. Selective searches seek by receipt.
  const referenceScope = (alias: string) => broadTextSearch
    ? `${alias}.environment=?1 AND ${alias}.realm_id=?2`
    : `${alias}.environment=p.environment AND ${alias}.realm_id=p.realm_id AND ${alias}.payment_id=p.payment_id`;
  const referenceMatches = (alias: string, source: string) => broadTextSearch
    ? `p.payment_id IN (SELECT ${alias}.payment_id FROM ${source})`
    : `EXISTS(SELECT 1 FROM ${source})`;
  const allocationIndex = broadTextSearch ? '' : 'INDEXED BY sqlite_autoindex_qb_payment_allocations_1';
  const search = `?8='' OR instr(lower(v.business),?8)>0 OR instr(lower(m.business),?8)>0
    ${filters.q && company.environment === 'production' && company.status === 'connected' ? `OR ${receiptCustomerSearch}` : ''}
    OR instr(lower(p.customer_name),?8)>0 OR instr(p.customer_id,?8)>0 OR instr(p.payment_id,?8)>0
    OR instr(lower(p.reference),?8)>0 OR (p.effect='cash' AND p.total_pence=?16)
    OR ${referenceMatches('r', `qb_payment_reservations r
      LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=r.order_id
      LEFT JOIN wholesale_invoices i ON i.seq=r.invoice_id
      WHERE ${referenceScope('r')}
        AND (instr(lower(r.order_id),?8)>0 OR instr(lower(json_extract(o.data,'$.reference')),?8)>0 OR instr(lower(i.invoice_number),?8)>0)`)}
    OR ${referenceMatches('a', `qb_payment_allocations a ${allocationIndex}
      LEFT JOIN quickbooks_exports e ON a.txn_type='Invoice' AND e.environment=a.environment AND e.realm_id=a.realm_id
        AND e.remote_id=a.txn_id AND e.remote_id<>'' AND e.state='linked'
      LEFT JOIN wholesale_invoices i ON i.seq=e.invoice_id
      LEFT JOIN wholesale_invoice_coverage c ON c.invoice_id=i.seq
      LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=c.order_id
      WHERE ${referenceScope('a')}
        AND (instr(a.txn_id,?8)>0 OR instr(lower(i.invoice_number),?8)>0 OR instr(lower(c.order_id),?8)>0
          OR instr(lower(json_extract(o.data,'$.reference')),?8)>0 OR EXISTS(
            SELECT 1 FROM wholesale_invoiced_elsewhere x LEFT JOIN wholesale_preview xo ON xo.kind='order' AND xo.id=x.order_id
            WHERE a.txn_type='Invoice' AND x.environment=a.environment AND x.realm_id=a.realm_id AND x.remote_id=a.txn_id
              AND (instr(lower(x.doc_number),?8)>0 OR instr(lower(x.order_id),?8)>0 OR instr(lower(json_extract(xo.data,'$.reference')),?8)>0)
          ))`)}`;
  const owners = verifiedOwnerQuery(filters.accountId ? '?13' : '');
  const matchFilter = !!filters.accountId && !filters.orderId;
  const matches = company.environment === 'production' && company.status === 'connected' && !filters.orderId && !filters.verifiedOnly;
  const candidates = matches ? receiptNameMatches(matchFilter ? '?13' : '') :
    'receipt_name_matches(remote_id,local_id,business) AS (SELECT NULL,NULL,NULL WHERE 0)';
  const account = filters.accountId ? matchFilter && matches ? '(v.local_id=?13 OR m.local_id=?13)' :
    'p.customer_id IN (SELECT remote_id FROM owners WHERE local_id=?13) AND v.local_id=?13' : '?13 IS NULL';
  const receiptOwners = `LEFT JOIN owners v ON v.remote_id=p.customer_id
    LEFT JOIN qb_internal_shop_customers shop ON shop.environment=p.environment AND shop.realm_id=p.realm_id AND shop.customer_id=p.customer_id
    LEFT JOIN receipt_name_matches m ON ${matches ? receiptNameCandidate : '0'} AND v.local_id IS NULL AND shop.customer_id IS NULL`;
  const query = (aggregate = false, registerPage = '', fullReceipt = !aggregate, textPage = '') => {
    // Collect sparse evidence once for broad totals. Selective reads can seek directly by receipt.
    const rollup = aggregate && !filters.accountId && !filters.orderId && (!filters.q || broadTextSearch);
    const reservations = rollup ? `receipt_reservation_totals AS MATERIALIZED (
      SELECT payment_id,MAX(status='review') AS needs_review,MAX(status='reserved') AS has_reservation,
        MAX(status='reserved' AND allocation_baseline IS NULL) AS missing_baseline,
        SUM(${heldReservationAmount('r')}) FILTER(WHERE status IN ('reserved','review')) AS reserved_pence
      FROM qb_payment_reservations r WHERE environment=?1 AND realm_id=?2 GROUP BY payment_id
    ),` : '';
    const split = rollup ? `p.payment_id IN (SELECT payment_id FROM qb_payment_splits WHERE environment=?1 AND realm_id=?2 AND ${pendingSplit})`
      : splitReceiptBusy('p');
    const application = rollup ? `p.payment_id IN (SELECT payment_id FROM qb_payment_applications WHERE environment=?1 AND realm_id=?2 AND status IN ('sending','uncertain'))`
      : receiptApplicationIssue;
    const reservation = rollup ? `rr.needs_review OR (rr.has_reservation AND
      (p.status IN ('void','deleted') OR v.local_id IS NULL OR rr.missing_baseline))` : receiptReservationIssue('v.local_id IS NULL');
    const integrity = rollup ? `rr.payment_id IS NOT NULL AND ${reservationIntegrityIssue}` : reservationIntegrityIssue;
    const held = rollup ? `(p.payment_id,p.customer_id) IN (SELECT payment_id,customer_id FROM qb_payment_evidence_holds
      WHERE environment=?1 AND realm_id=?2 AND active=1)` : receiptEvidenceHeld('p');
    const pending = rollup ? `(CASE WHEN p.payment_id IN (SELECT entity_id FROM quickbooks_events
      WHERE environment=?1 AND realm_id=?2 AND entity='Payment' AND state<>'done')
      THEN ${pendingPaymentEvidence} ELSE 0 END)` : pendingPaymentEvidence;
    const reservedPence = rollup ? 'COALESCE(rr.reserved_pence,0)'
      : `COALESCE((SELECT SUM(${heldReservationAmount('r')}) FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id
        AND r.payment_id=p.payment_id AND r.status IN ('reserved','review')),0)`;
    const orderReservedPence = filters.orderId
      ? `COALESCE((SELECT SUM(${heldReservationAmount('r')}) FROM qb_payment_reservations r WHERE r.environment=p.environment AND r.realm_id=p.realm_id
        AND r.payment_id=p.payment_id AND r.status IN ('reserved','review') AND r.order_id=?14),0)` : '0';
    const recorded = recordedNonCashReceipt('p');
    // Keep decisions visible when the same receipt also has a background check pending.
    const reviewIssue = `CASE
      WHEN ${split} THEN 'split'
      WHEN ${application} THEN 'application'
      WHEN p.status='review' AND NOT ${recorded} THEN 'receipt'
      WHEN ${reservation} THEN 'reservation'
      WHEN ${integrity} THEN 'integrity'
      WHEN p.status IN ('void','deleted') THEN NULL
      WHEN (shop.customer_id IS NULL AND p.status='available' OR ${recorded}) AND ${held} THEN 'held'
      -- Only money still unapplied in QuickBooks needs an owner (the owner's decision, 14 Dec 2026): a receipt already
      -- fully applied there can't be put against a wholesale order, so it isn't asked about.
      WHEN shop.customer_id IS NULL AND v.local_id IS NULL AND m.local_id IS NULL AND p.status='available' THEN 'ownership'
      WHEN p.payment_id IN (${blockedCandidates}) AND ${blockedPaymentEvidence} THEN 'blocked'
      WHEN p.connection_generation<>?3 OR p.connection_version<>?5 OR (?6=1 AND p.observed_at<?7) THEN 'stale'
      WHEN ${pending} THEN 'pending'
      WHEN ?6=0 AND ${receiptSplitSuggestion} THEN 'suggested'
      ELSE NULL END`;
    // Stream aggregate rows through a co-routine so SQLite reuses the review classification across summary columns.
    return `WITH ${owners}, ${candidates}, ${registerPage} ${reservations} receipts AS ${filters.verifiedOnly ? 'MATERIALIZED ' : ''}(
    SELECT ${!fullReceipt ? 'p.environment,p.realm_id,p.payment_id,p.customer_id,p.connection_generation,p.status,p.reason,p.total_pence,p.unapplied_pence,p.observed_at,p.effect,p.txn_date' :
      `p.*,v.local_id AS account_id,v.business AS account_name,m.local_id AS matched_account_id,m.business AS matched_account_name`},
      (m.local_id IS NOT NULL) AS matched_owner,(v.local_id IS NOT NULL) AS verified_owner,
      (shop.customer_id IS NOT NULL) AS internal_shop,${recorded} AS recorded_noncash,${reviewIssue} AS review_issue,
      ${reservedPence} AS reserved_pence,
      ${orderReservedPence} AS order_reserved_pence,
      (p.effect='cash' AND p.status IN ('available','applied') AND p.connection_generation=?3 AND p.connection_version=?5 AND (?6=0 OR p.observed_at>=?7)
        AND (?13 IS NULL OR v.local_id IS NOT NULL)
        AND NOT ${pending}) AS counted
    FROM ${registerPage ? 'register_page' : 'qb_payment_receipts'} p ${textPage ? 'INDEXED BY qb_payment_receipts_date' : ''} ${receiptOwners}
    ${rollup ? 'LEFT JOIN receipt_reservation_totals rr ON rr.payment_id=p.payment_id' : ''}
    WHERE p.environment=?1 AND p.realm_id=?2 ${paymentId ? 'AND p.payment_id=?9' : ''} ${!registerPage ? `AND (${search})` : ''}
      ${forCustomer ? 'AND p.customer_id=?17 AND p.connection_generation=?3' : ''}
      AND (?15='all' OR (?15='internal')=(shop.customer_id IS NOT NULL))
      ${filters.from ? 'AND p.txn_date>=?11' : ''} ${filters.to ? "AND p.txn_date<>'' AND p.txn_date<=?12" : ''}
      AND ${account}
      AND (?14 IS NULL OR EXISTS(SELECT 1 FROM qb_payment_reservations r
        WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.payment_id=p.payment_id AND r.order_id=?14
          AND r.status IN ('reserved','review','applied')))
    ${textPage ? `AND (${textPage}) ORDER BY p.txn_date DESC,p.payment_id DESC LIMIT ?19` : aggregate ? 'LIMIT -1 OFFSET 0' : ''}
  ), classified AS ${filters.verifiedOnly ? 'MATERIALIZED ' : ''}(
    SELECT receipts.*,
      CASE review_issue WHEN 'application' THEN 'The outcome of the payment application needs confirmation.'
        WHEN 'split' THEN 'The outcome of the payment split needs a QuickBooks check.'
        WHEN 'receipt' THEN CASE WHEN reason='${legacyZeroReceiptReason}' THEN '${unconfirmedZeroReceiptLinks}' ELSE reason END
        WHEN 'integrity' THEN '${allocationIntegrityReview}'
        WHEN 'reservation' THEN 'The order reservation needs a QuickBooks check.'
        WHEN 'ownership' THEN 'Verify which wholesale business owns this QuickBooks customer.'
        WHEN 'blocked' THEN 'The QuickBooks payment change needs another check. Select “Check for receipts” to retry.'
        WHEN 'stale' THEN 'The last QuickBooks evidence needs another check.'
        WHEN 'pending' THEN 'A QuickBooks payment change is still being checked.' ELSE '' END AS review_reason,
      CASE COALESCE(review_issue,'') WHEN 'stale' THEN 'refresh' WHEN 'pending' THEN 'refresh' WHEN 'split' THEN 'refresh'
        WHEN 'held' THEN NULL WHEN '' THEN NULL ELSE 'decision' END AS review_kind
    FROM receipts
  ), reviewed AS ${filters.verifiedOnly ? 'MATERIALIZED ' : ''}(
    SELECT classified.*,CASE WHEN ?14 IS NULL THEN reserved_pence ELSE order_reserved_pence END AS scoped_reserved_pence,
      CASE WHEN status IN ('void','deleted') THEN status WHEN review_issue='held' THEN 'held' WHEN review_reason<>'' THEN 'review'
      WHEN matched_owner AND status='available' THEN 'unapplied' WHEN status='available' AND reserved_pence>0 THEN 'reserved'
      WHEN recorded_noncash THEN 'recorded' ELSE status END AS display_status,
      CASE WHEN verified_owner AND (review_issue IS NULL OR review_issue='suggested') AND status='available'
        THEN MAX(0,unapplied_pence-reserved_pence) ELSE 0 END AS available_pence
    FROM classified
  ), selected AS (
    SELECT * FROM reviewed p WHERE ${statusFilters[filters.status]}
  )`;
  };
  return { params, query };
}

const displayedReason = (row: DisplayReceipt) => row.review_reason || (row.recorded_noncash ? '' : row.reason);

function listDto(row: DisplayReceipt) {
  return {
    paymentId: row.payment_id, customerId: row.customer_id, customerName: row.customer_name, accountId: row.account_id,
    accountName: row.account_name, matchedAccountId: row.matched_account_id, matchedAccountName: row.matched_account_name,
    reference: row.reference, transactionDate: row.txn_date, currency: row.currency,
    totalPence: row.total_pence, unappliedPence: row.unapplied_pence, reservedPence: row.reserved_pence, availablePence: row.available_pence,
    status: row.display_status, needsReview: row.review_kind !== null, reviewKind: row.review_kind,
    suggestedSplit: row.review_issue === 'suggested',
    ...(row.ownershipReceiptCount ? { ownershipReceiptCount: row.ownershipReceiptCount, ownershipReceiptPence: row.ownershipReceiptPence } : {}),
    internalShop: !!row.internal_shop, effect: row.effect, reason: displayedReason(row),
    providerUpdatedAt: row.provider_updated_at || null,
    observedAt: row.observed_at, version: row.version,
  };
}

type ReceiptSort = 'newest' | 'largest' | 'business';
const businessSortKey = "lower(COALESCE(NULLIF(account_name,''),NULLIF(matched_account_name,''),customer_name,''))";
function receiptOrder(sort: ReceiptSort) {
  return `${sort === 'largest' ? 'total_pence DESC,' : sort === 'business' ? `${businessSortKey} ASC,` : ''}txn_date DESC,payment_id DESC`;
}
function cursorKey(sort: ReceiptSort, row: DisplayReceipt & {sortBusiness: string}) {
  return sort === 'largest' ? row.total_pence : sort === 'business' ? row.sortBusiness : null;
}
function readCursor(raw: string | null, company: Connection, sort: ReceiptSort): [string, string, number | string | null] | null {
  if (!raw) return null;
  try {
    if (raw.length > 4096) throw new Error();
    const value = JSON.parse(atob(raw));
    if (!Array.isArray(value) || value[0] !== company.environment || value[1] !== company.realm_id ||
      typeof value[2] !== 'string' || !/^(?:\d{4}-\d{2}-\d{2})?$/.test(value[2])) throw new Error();
    const paymentId = id(value[3]);
    if (sort === 'newest' && value.length === 4) return [value[2], paymentId, null];
    if (value.length !== 6 || value[4] !== sort) throw new Error();
    if (sort === 'largest' && (value[5] === null || Number.isSafeInteger(value[5]))) return [value[2], paymentId, value[5]];
    if (sort === 'business' && typeof value[5] === 'string') return [value[2], paymentId, decodeURIComponent(value[5])];
    throw new Error();
  } catch {
    throw invalid('Reopen the receipt register before loading more results.');
  }
}

interface RegisterFilter { q: string; amountPence: number | null; status: string; scope: string; from: string | null; to: string | null; accountId: string | null; orderId: string | null; sort: ReceiptSort; verifiedOnly?: boolean }
const allReceipts: RegisterFilter = { q: '', amountPence: null, status: 'all', scope: 'all', from: null, to: null, accountId: null, orderId: null, sort: 'newest' };
function searchAmount(q: string) {
  const match = /^(?:£\s*)?(-?(?:\d+|\d{1,3}(?:,\d{3})+))(?:\.(\d{1,2}))?$/.exec(q);
  if (!match) return null;
  const pounds = Number(match[1].replaceAll(',', ''));
  const pence = pounds * 100 + (match[1].startsWith('-') ? -1 : 1) * Number((match[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(pence) ? pence : null;
}
function receiptFilter(params: URLSearchParams): RegisterFilter {
  const status = params.get('status') || 'all', q = (params.get('q') || '').trim().slice(0, 120).toLowerCase();
  const scope = params.get('scope') || 'all';
  const sort = params.get('sort') || 'newest';
  const from = params.get('from'), to = params.get('to');
  if (!Object.hasOwn(statusFilters, status)) throw invalid('Choose a receipt status.');
  if (!['all','external','internal'].includes(scope)) throw invalid('Choose a receipt scope.');
  if (sort !== 'newest' && sort !== 'largest' && sort !== 'business') throw invalid('Choose a receipt sort order.');
  const validDay = (day: string | null) => day === null || /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
  if (!validDay(from) || !validDay(to) || from && to && from > to) throw invalid('Choose a valid receipt period.');
  const accountId = params.get('accountId'), orderId = params.get('orderId');
  if (accountId !== null && !/^[A-Za-z0-9._:-]{1,120}$/.test(accountId) || orderId !== null && !/^[A-Za-z0-9._:-]{1,140}$/.test(orderId)) {
    throw invalid('Choose a valid business or order for these receipts.');
  }
  return { q, amountPence: searchAmount(q), status, scope, from, to, accountId, orderId, sort };
}

async function exportReceipts(req: Request, env: Env, company: Connection) {
  const { stale } = await syncStatus(env, company), filter = receiptFilter(new URL(req.url).searchParams);
  const { query, params } = receiptQueries(company, stale, null, filter);
  const { results } = await env.DB.prepare(`${query()} SELECT * FROM selected ORDER BY ${receiptOrder(filter.sort)} LIMIT 5001`)
    .bind(...params).all<DisplayReceipt>();
  if (results.length > 5000) throw invalid('Narrow the dates or search to export up to 5,000 receipts.');
  await assertCompany(env, company);
  const iso = (ms: number) => ms ? new Date(ms).toISOString() : null;
  const headings = ['Company', 'Environment', 'Realm', 'Payment ID', 'Business', 'QuickBooks customer', 'QuickBooks customer ID',
    'Payment reference', 'Received', 'Currency', 'Accounting effect', 'Status', 'QuickBooks total pence', 'QuickBooks unapplied pence',
    'Reserved pence', 'Held for review pence', 'Available pence', 'Provider updated', 'Last checked', 'Review reason', 'Receipt ownership', 'Review category'];
  const rows = results.map(row => [
    company.company_name, company.environment, company.realm_id, row.payment_id, row.account_name ?? row.matched_account_name, row.customer_name, row.customer_id,
    row.reference, row.txn_date, row.currency, row.effect, row.display_status, row.total_pence, row.unapplied_pence,
    row.review_reason ? 0 : row.scoped_reserved_pence, row.review_reason ? row.scoped_reserved_pence : 0, row.available_pence,
    iso(row.provider_updated_at), iso(row.observed_at), displayedReason(row),
    row.internal_shop ? 'Internal shop' : row.matched_account_id ? 'Matched by name' : '',
    row.review_kind === 'refresh' ? 'Awaiting QuickBooks refresh' : row.review_kind === 'decision' ? 'Needs your decision' : '',
  ]);
  return new Response([headings, ...rows].map(row => row.map(value => csvCell(value, true)).join(',')).join('\r\n'), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="payment-receipts.csv"', 'cache-control': 'private, no-store' },
  });
}

async function listReceipts(req: Request, env: Env, company: Connection) {
  const paramsIn = new URL(req.url).searchParams, filter = receiptFilter(paramsIn);
  const cursor = readCursor(paramsIn.get('cursor'), company, filter.sort), { stale, sync } = await syncStatus(env, company);
  const { query, params } = receiptQueries(company, stale, null, filter);
  const reviewCategory = filter.status === 'refresh' || filter.status === 'decision';
  // Keep both queue counts available when the register is filtered to one queue.
  const matchesStatus = reviewCategory ? 'review_kind=?10 AND ' : '';
  const summaryRows = reviewCategory ? 'reviewed WHERE review_kind IS NOT NULL' : 'selected';
  const dateAndId = '(txn_date,payment_id)<(?17,?18)';
  const largestAfterKnown = '(total_pence,txn_date,payment_id)<(?20,?17,?18)';
  const afterCursor = filter.sort === 'largest' ? cursor?.[2] === null ? `(total_pence IS ?20 AND ${dateAndId})`
    : `(${largestAfterKnown} OR total_pence IS NULL)`
    : filter.sort === 'business' ? `(${businessSortKey}>?20 OR (${businessSortKey}=?20 AND ${dateAndId}))` : dateAndId;
  const ownershipGroups = filter.status === 'decision' || filter.status === 'review' || filter.status === 'ownership';
  const groupedOwnership = `review_issue='ownership' AND connection_generation=?3 AND NOT internal_shop
    AND length(customer_id) BETWEEN 1 AND 32 AND customer_id NOT GLOB '*[^0-9]*'`;
  const groupCustomer = `CASE WHEN ${groupedOwnership} THEN customer_id END`;
  const summaryGroupCount = ownershipGroups
    ? `COUNT(*) FILTER(WHERE ${matchesStatus}(${groupedOwnership}) IS NOT TRUE) + COUNT(DISTINCT ${groupCustomer})` : 'NULL';
  // Older amount-sorted pages could omit the unknown-amount tail. Their summaries remain valid.
  const pageKey = filter.sort === 'largest' ? [filter.sort, cursor, 2] : [filter.sort, cursor];
  let projection = !stale && !filter.q && !filter.accountId && !filter.orderId && company.realm_id
    ? paymentRegisterProjection(env, company, [filter.status, filter.scope, filter.from, filter.to], pageKey) : null;
  const pageArgs = [...params, cursor?.[0] ?? null, cursor?.[1] ?? null, PAGE + 1, ...(filter.sort === 'newest' ? [] : [cursor?.[2] ?? null])];
  const receiptOrderBy = receiptOrder(filter.sort);
  const indexedReceipts = (predicate: string) => `(
      SELECT p.* FROM qb_payment_receipts p INDEXED BY ${filter.sort === 'largest' ? 'qb_payment_receipts_amount' : 'qb_payment_receipts_date'}
      WHERE environment=?1 AND realm_id=?2 AND (?15='all' OR (?15='internal')=EXISTS(
        SELECT 1 FROM qb_internal_shop_customers shop
        WHERE shop.environment=p.environment AND shop.realm_id=p.realm_id AND shop.customer_id=p.customer_id))
        ${filter.from ? 'AND txn_date>=?11' : ''} ${filter.to ? "AND txn_date<>'' AND txn_date<=?12" : ''}
        ${predicate ? `AND ${predicate}` : ''}
      ORDER BY ${receiptOrderBy} LIMIT ?19
    )`;
  let registerPage = '';
  if (filter.status === 'all' && !filter.q && !filter.accountId && !filter.orderId && filter.sort !== 'business') {
    // Seek the numeric suffix and the unknown-amount tail separately in the amount index.
    registerPage = filter.sort === 'largest' && cursor && cursor[2] !== null
      ? `register_known AS MATERIALIZED ${indexedReceipts(largestAfterKnown)},
        register_unknown AS MATERIALIZED ${indexedReceipts('total_pence IS NULL')},
        register_page AS MATERIALIZED (
          SELECT * FROM register_known UNION ALL SELECT * FROM register_unknown ORDER BY ${receiptOrderBy} LIMIT ?19
        ),`
      : `register_page AS MATERIALIZED ${indexedReceipts(cursor ? afterCursor : '')},`;
  }
  // Stream a broad text page in receipt index order before calculating classifications for any later rows.
  const filteredPage = filter.q && filter.status === 'all' && filter.sort === 'newest' &&
    !filter.accountId && !filter.orderId && !filter.from && !filter.to ? (cursor ? afterCursor : '1') : '';
  const pageColumns = `payment_id, customer_id, customer_name, account_id, account_name, matched_account_id, matched_account_name,
      reference, txn_date, currency, total_pence, unapplied_pence, reserved_pence, available_pence, display_status, review_kind,
      review_issue, internal_shop, effect, recorded_noncash, review_reason, reason, provider_updated_at, observed_at, version`;
  // Use one ordered window over the filtered queue so the representative and totals agree before applying a cursor.
  const grouped = ownershipGroups ? `, queue_rows AS MATERIALIZED (
    SELECT ${pageColumns},${groupCustomer} AS group_customer FROM selected
  ), ownership_rows AS (
    SELECT queue_rows.*,FIRST_VALUE(payment_id) OVER ownership AS representative,
      CASE WHEN group_customer IS NOT NULL THEN COUNT(*) OVER ownership END AS ownershipReceiptCount,
      CASE WHEN group_customer IS NOT NULL THEN COALESCE(SUM(total_pence) FILTER (WHERE effect='cash') OVER ownership,0) END AS ownershipReceiptPence
    FROM queue_rows
    WINDOW ownership AS (PARTITION BY group_customer, CASE WHEN group_customer IS NULL THEN payment_id END ORDER BY ${receiptOrderBy}
      ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
  )` : '';
  const page = env.DB.prepare(`${query(ownershipGroups, registerPage, true, filteredPage)}${grouped}
    SELECT ${pageColumns}${ownershipGroups ? ',ownershipReceiptCount,ownershipReceiptPence' : ''}
      ${filter.sort === 'business' ? `,${businessSortKey} AS sortBusiness` : ''}
    FROM ${ownershipGroups ? 'ownership_rows' : 'selected'}
    WHERE ${ownershipGroups ? 'payment_id=representative AND ' : ''}
      (?17 IS NULL OR ${afterCursor})
    ORDER BY ${receiptOrderBy} LIMIT ?19`).bind(...pageArgs);
  const summaryQuery = env.DB.prepare(`${query(true)} SELECT COUNT(*) ${reviewCategory ? 'FILTER(WHERE review_kind=?10)' : ''} AS count,
      ${summaryGroupCount} AS displayCount,
      COALESCE(SUM(total_pence) FILTER(WHERE ${matchesStatus}counted AND (NOT internal_shop OR ?15='internal')),0) AS receivedPence,
      COALESCE(SUM(scoped_reserved_pence) FILTER(WHERE ${matchesStatus}NOT internal_shop AND display_status='reserved'),0) AS reservedPence,
      COALESCE(SUM(scoped_reserved_pence) FILTER(WHERE ${matchesStatus}NOT internal_shop AND ${needsReview}),0) AS heldPence,
      COALESCE(SUM(available_pence) ${reviewCategory ? 'FILTER(WHERE review_kind=?10)' : ''},0) AS availablePence,
      COUNT(*) FILTER(WHERE ${matchesStatus}${needsReview}) AS reviewCount,
      COUNT(*) FILTER(WHERE review_kind='refresh') AS awaitingRefreshCount,
      COUNT(*) FILTER(WHERE review_kind='decision') AS needsDecisionCount,
      COUNT(*) FILTER(WHERE ${matchesStatus}matched_owner AND effect='cash' AND unapplied_pence>0) AS unverifiedCreditCount,
      COALESCE(SUM(total_pence) FILTER(WHERE ${matchesStatus}counted AND internal_shop),0) AS internalPence,
      COALESCE(SUM(total_pence) FILTER(WHERE ${matchesStatus}counted AND NOT internal_shop),0) AS externalPence,
      COALESCE(SUM(total_pence) FILTER(WHERE ${matchesStatus}review_kind='refresh' AND NOT internal_shop AND effect='cash'),0) AS awaitingAllocationPence,
      MIN(NULLIF(txn_date,'')) FILTER(WHERE ${reviewCategory ? 'review_kind=?10' : '1'}) AS "from",
      MAX(NULLIF(txn_date,'')) FILTER(WHERE ${reviewCategory ? 'review_kind=?10' : '1'}) AS "to",
      CASE WHEN ?13 IS NOT NULL THEN EXISTS(SELECT 1 FROM owners WHERE local_id=?13) END AS accountVerified,
      MAX(observed_at) FILTER(WHERE ${matchesStatus}counted AND display_status<>'review') AS lastCheckedAt FROM ${summaryRows}`)
      .bind(...params);
  type PageRow = DisplayReceipt & {sortBusiness: string};
  type Revision = {revision: string | null};
  let rows: PageRow[] | undefined, totals: ReceiptSummaryRow | undefined;
  let revision: string | undefined, persistSummary = false;
  if (projection) {
    try {
      const cached = await projection.load();
      if (cached?.activation === 1) await projection.activate();
      if (cached?.activation === 0) projection = null;
      if (projection && cached?.revision && cached.summary) {
        const summary = JSON.parse(cached.summary) as ReceiptSummaryRow;
        const savedPage = cached.page ? JSON.parse(cached.page) as PageRow[] : undefined;
        const validSummary = summary && [summary.count, summary.receivedPence, summary.availablePence, summary.reviewCount,
          summary.reservedPence, summary.heldPence, summary.awaitingRefreshCount, summary.needsDecisionCount, summary.unverifiedCreditCount,
          summary.internalPence, summary.externalPence, summary.awaitingAllocationPence].every(Number.isSafeInteger);
        const validPage = savedPage === undefined || Array.isArray(savedPage) && savedPage.length <= PAGE + 1 &&
          savedPage.every(row => row && typeof row.payment_id === 'string' && typeof row.txn_date === 'string' &&
            typeof row.display_status === 'string' && Number.isSafeInteger(row.version));
        if (validSummary && validPage) {
          if (savedPage) {
            rows = savedPage;
            totals = summary;
          } else {
            const [result, observed] = await env.DB.batch<PageRow | Revision>([page, projection.readRevision()]);
            if ((observed.results[0] as Revision).revision === cached.revision) {
              rows = result.results as PageRow[];
              totals = summary;
              revision = cached.revision;
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        console.warn('Unable to parse QuickBooks register projection');
      } else {
        console.warn('Unable to read QuickBooks register projection');
        projection = null;
      }
    }
  }
  if (!rows || !totals) {
    const [result, summaryResult, observed] = await env.DB.batch<PageRow | ReceiptSummaryRow | Revision>(
      [page, summaryQuery, ...(projection ? [projection.readRevision()] : [])]);
    rows = result.results as PageRow[];
    totals = summaryResult.results[0] as ReceiptSummaryRow;
    revision = (observed?.results[0] as Revision | undefined)?.revision ?? undefined;
    persistSummary = true;
  }
  if (projection && revision !== undefined) {
    try {
      await projection.save(revision, rows, persistSummary ? totals : undefined);
    } catch {
      console.warn('Unable to save QuickBooks register projection');
    }
  }
  const {displayCount, accountVerified, lastCheckedAt, internalPence, externalPence, awaitingAllocationPence, from, to, ...summary} = totals;
  const last = rows[PAGE - 1];
  let nextCursor = null;
  if (rows.length > PAGE) {
    const key = cursorKey(filter.sort, last);
    const parts = [company.environment, company.realm_id, last.txn_date, last.payment_id];
    nextCursor = btoa(JSON.stringify(filter.sort === 'newest' ? parts : [...parts, filter.sort, typeof key === 'string' ? encodeURIComponent(key) : key]));
  }
  await assertCompany(env, company);
  const accountEvidence = filter.accountId ? {verified:!!accountVerified, lastCheckedAt} : undefined;
  return json({ company: companyDto(company), sync, count: summary.count, ...(displayCount === null ? {} : {displayCount}), summary, totals: {internalPence, externalPence, awaitingAllocationPence, from, to},
    accountEvidence, receipts: rows.slice(0, PAGE).map(listDto), nextCursor });
}

type ReceiptAllocationRow = { type: string; id: string; amountPence: number | null; reversed: number; lineNumber: number;
  invoiceId: number | null; exportId: number | null; invoiceNumber: string | null; orderIds: string };

async function receiptOwnershipGroup(req: Request, env: Env, company: Connection, paymentId: string) {
  const rawOffset = new URL(req.url).searchParams.get('offset') ?? '0';
  if (!/^\d{1,8}$/.test(rawOffset)) throw invalid('Choose a valid receipt page.');
  const offset = Number(rawOffset), pageSize = 30;
  const receipt = await savedPaymentReceipt(env, company, paymentId);
  if (!receipt || receipt.connection_generation !== company.generation || !/^\d{1,32}$/.test(receipt.customer_id)) throw missing();
  const { stale } = await syncStatus(env, company);
  const group = receiptQueries(company, stale, null, allReceipts, true);
  const { results } = await env.DB.prepare(`${group.query()}
    SELECT *,COUNT(*) OVER () AS group_count,
      MAX(payment_id) FILTER(WHERE connection_version=?5 AND status IN ('available','applied')
        AND NOT ${pendingPaymentEvidence}) OVER () AS confirmation_id
    FROM selected p WHERE review_issue='ownership' AND NOT internal_shop
    ORDER BY txn_date DESC,payment_id DESC LIMIT ?18 OFFSET ?19`)
    .bind(...group.params, receipt.customer_id, pageSize, offset)
    .all<DisplayReceipt & { group_count: number; confirmation_id: string | null }>();
  await assertCompany(env, company);
  const count = results[0]?.group_count ?? 0;
  return json({ customerId: receipt.customer_id, count, confirmationId: results[0]?.confirmation_id ?? null,
    receipts: results.map(listDto), nextOffset: offset + results.length < count ? offset + results.length : null });
}

async function receiptOwnerCandidates(env: Env, company: Connection, receipt: DisplayReceipt) {
  if (company.environment !== 'production' || receipt.account_id || receipt.internal_shop ||
    !['ownership','held'].includes(receipt.review_issue ?? '')) return [];
  type Candidate = { id: string; business: string; postcode: string | null; evidence: 'name' | 'trading' | 'alias' | 'email' };
  const bindings = [company.environment, company.realm_id, company.generation, JSON.stringify([receipt.customer_id]),
    company.version, receipt.payment_id, receipt.version, receipt.customer_id] as const;
  const paymentScope = `p.environment=?1 AND p.realm_id=?2 AND p.payment_id=?6 AND p.version=?7 AND p.customer_id=?8
    AND NOT ${internalShopReceipt('p')} AND NOT ${pendingPaymentEvidence}`;
  const readMatches = (trading: boolean) => env.DB.prepare(`WITH ${verifiedOwnerQuery()}, ${receiptNameMatches('', '?8', trading)}
    SELECT DISTINCT m.local_id AS id,m.business,c.data->>'$.postcode' AS postcode,'${trading ? 'trading' : 'name'}' AS evidence
    FROM qb_payment_receipts p JOIN receipt_name_matches m ON ${trading ? receiptTradingCandidate : receiptNameCandidate}
    JOIN wholesale_preview c ON c.kind='customer' AND c.id=m.local_id
    WHERE ${paymentScope} ${trading ? `AND NOT (${receiptNameCandidate})` : ''}
    ORDER BY m.business,m.local_id LIMIT 9`).bind(...bindings);
  const email = env.DB.prepare(`WITH ${verifiedOwnerQuery()}, ${receiptNameMatches('', '?8', true, true)}
    SELECT DISTINCT m.local_id AS id,m.business,c.data->>'$.postcode' AS postcode,'email' AS evidence
    FROM qb_payment_receipts p JOIN receipt_email_matches m ON ${receiptTradingCandidate}
    JOIN wholesale_preview c ON c.kind='customer' AND c.id=m.local_id
    WHERE ${paymentScope} AND NOT ${receiptCustomerEvidenceConflict('?1', '?2', '?3', '?8', true)}`).bind(...bindings);
  const alias = env.DB.prepare(`WITH ${verifiedOwnerQuery()}, ${receiptNameMatches('', '?8')}
    SELECT m.local_id AS id,c.data->>'$.business' AS business,c.data->>'$.postcode' AS postcode,'alias' AS evidence
    FROM receipt_directory d JOIN qb_history_aliases m
      ON m.realm=d.realm AND m.generation=d.generation AND m.remote_id=?8 AND m.enabled=1 AND m.source='reviewed'
    JOIN qb_payment_receipts p ON ${paymentScope} AND ${receiptReviewedAliasCandidate}
    JOIN wholesale_preview c ON c.kind='customer' AND c.id=m.local_id`).bind(...bindings);
  const [nameMatches, tradingMatches, aliases, emails] = await env.DB.batch<Candidate>([readMatches(false), readMatches(true), alias, email]);
  const names = nameMatches.results.length > 1 ? nameMatches.results : [];
  const results = [...new Map([...emails.results, ...tradingMatches.results, ...names, ...aliases.results]
    .map(candidate => [candidate.id, candidate])).values()];
  if (results.length > 8) return [];
  return results.map(({ evidence, ...candidate }) => {
    const postcode = String(candidate.postcode ?? '').replace(/\s+/g, '').toUpperCase();
    return { ...candidate, ...(evidence === 'name' ? {} : { evidence }), postcode: /^[A-Z][A-Z0-9]{1,3}[0-9][A-Z]{2}$/.test(postcode)
      ? postcode.slice(0,-3) + ' ' + postcode.slice(-3) : null };
  });
}

async function sandboxReceiptEvidence(env: Env, company: Connection, receipt: DisplayReceipt, allocations: Pick<ReceiptAllocationRow, 'type' | 'id' | 'reversed' | 'exportId'>[]) {
  if (company.environment !== 'sandbox' || company.status !== 'connected' || receipt.internal_shop || receipt.review_issue) return [];
  const exports = [...new Set(allocations.filter(row => row.type === 'Invoice' && !row.reversed && row.exportId).map(row => row.exportId))];
  if (!exports.length) return [];
  const {results} = await env.DB.prepare(`SELECT e.id AS exportId,e.remote_id AS invoiceReference,i.invoice_number AS invoiceNumber,
    CASE WHEN o.status IN ('unpaid','part-paid','paid') AND o.reason='' AND o.invoice_issue='' THEN o.outstanding_pence END AS outstandingPence,
    o.observed_at AS checkedAt,p.payment_id AS paymentId,SUM(a.amount_pence) AS amountPence
    FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
    JOIN qb_payment_allocations a ON a.environment=e.environment AND a.realm_id=e.realm_id AND a.txn_id=e.remote_id
      AND a.txn_type='Invoice' AND a.reversed=0 AND a.amount_pence>0
    JOIN qb_payment_receipts p ON p.environment=a.environment AND p.realm_id=a.realm_id AND p.payment_id=a.payment_id
    LEFT JOIN quickbooks_observations o ON o.export_id=e.id
    WHERE e.environment='sandbox' AND e.realm_id=? AND e.state='linked' AND e.id IN (SELECT value FROM json_each(?))
      AND e.connection_generation=p.connection_generation
      AND p.connection_generation=? AND p.connection_version=? AND p.customer_id=? AND p.currency=?
      AND p.effect='cash' AND p.status IN ('available','applied')
      AND NOT ${pendingPaymentEvidence} AND NOT ${blockedPaymentEvidence}
    GROUP BY e.id,p.payment_id ORDER BY e.id,p.txn_date DESC,p.payment_id DESC LIMIT 251`)
    .bind(company.realm_id, JSON.stringify(exports), company.generation, company.version, receipt.customer_id, receipt.currency)
    .all<{exportId: number; invoiceReference: string; invoiceNumber: string; outstandingPence: number | null; checkedAt: number | null; paymentId: string; amountPence: number}>();
  if (results.length > 250) return [];
  const entries = new Map<number, {invoiceNumber: string; invoiceReference: string; outstandingPence: number | null; checkedAt: number | null;
    receipts: {paymentId: string; amountPence: number}[]}>();
  for (const {exportId, invoiceNumber, invoiceReference, outstandingPence, checkedAt, paymentId, amountPence} of results) {
    if (!entries.has(exportId)) entries.set(exportId, {invoiceNumber, invoiceReference, outstandingPence, checkedAt, receipts:[]});
    entries.get(exportId)!.receipts.push({paymentId, amountPence});
  }
  return [...entries.values()].filter(entry => entry.receipts.some(row => row.paymentId === receipt.payment_id));
}

async function verifiedReceiptAccount(env: Env, company: Connection, receipt: DisplayReceipt, orderIds: string[]) {
  if (company.environment !== 'production' || company.status !== 'connected' || !receipt.account_id ||
    company.generation !== receipt.connection_generation || company.version !== receipt.connection_version) return null;
  const account = await env.DB.prepare(`WITH ${verifiedOwnerQuery('?5')}
    SELECT c.data,(
      SELECT json_group_array(DISTINCT ${orderLocation('o')})
      FROM json_each(?8) refs JOIN wholesale_preview o ON o.kind='order' AND o.id=refs.value
      WHERE json_extract(o.data,'$.customerId')=v.local_id AND json_extract(o.data,'$.preview')=0
        AND json_extract(o.data,'$.deletedAt') IS NULL
    ) AS locations
    FROM owners v JOIN wholesale_preview c ON c.kind='customer' AND c.id=v.local_id
    JOIN qb_payment_receipts p ON p.environment=?1 AND p.realm_id=?2 AND p.customer_id=v.remote_id
      AND p.connection_generation=?3 AND p.connection_version=?6 AND p.payment_id=?7 AND p.version=?9`)
    .bind(...ownerBindings(company, [receipt.customer_id]), receipt.account_id, company.version, receipt.payment_id,
      JSON.stringify(orderIds), receipt.version).first<{ data: string; locations: string }>();
  if (!account) return null;
  const customer = JSON.parse(account.data) as Customer;
  const ids = new Set<string>(JSON.parse(account.locations));
  return {
    tradingName: customer.quickbooksName || null,
    locations: customerLocations(customer).filter(({ id }) => ids.has(id)).map(({ id, name }) => ({ id, name })),
  };
}

async function receiptDetail(req: Request, env: Env, company: Connection, paymentId: string) {
  const { stale, sync } = await syncStatus(env, company);
  const { query, params } = receiptQueries(company, stale, paymentId, allReceipts);
  // The header includes a total of the same holds shown underneath it.
  const [receipts, allocations, holds] = await env.DB.batch<DisplayReceipt | ReceiptAllocationRow | ReceiptReservationRow>([
    env.DB.prepare(`${query()} SELECT * FROM selected`).bind(...params),
    env.DB.prepare(`SELECT a.txn_type AS type,a.txn_id AS id,a.amount_pence AS amountPence,a.reversed,a.line_number AS lineNumber,
      i.seq AS invoiceId,CASE WHEN i.seq IS NOT NULL THEN e.id END AS exportId,COALESCE(i.invoice_number,(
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
        AND e.realm_id=a.realm_id AND e.remote_id=a.txn_id AND e.remote_id<>'' AND e.state='linked'
      LEFT JOIN wholesale_invoices i ON i.seq=e.invoice_id
      WHERE a.environment=? AND a.realm_id=? AND a.payment_id=? ORDER BY a.line_number,a.link_number`)
      .bind(company.environment, company.realm_id, paymentId),
    receiptReservationQuery(env, company, paymentId),
  ]);
  const receipt = receipts.results[0] as DisplayReceipt | undefined;
  if (!receipt) throw missing();
  const allocationRows = (allocations.results as ReceiptAllocationRow[]).map(row => ({
    ...row, orderIds: JSON.parse(row.orderIds) as string[],
    status: row.reversed ? 'Reversed' : receipt.effect === 'noncash' && receipt.review_kind
      ? 'Last recorded in QuickBooks' : 'Recorded in QuickBooks',
  }));
  const reservationRows = holds.results as ReceiptReservationRow[];
  const relatedOrders = [...new Set([
    ...allocationRows.flatMap(row => row.type === 'Invoice' && !row.reversed ? row.orderIds : []),
    ...reservationRows.filter(row => row.local_customer_id === receipt.account_id && row.customer_id === receipt.customer_id &&
      row.status !== 'released').map(row => row.order_id),
  ])];
  const [applyEnabled, splitEnabled, splitDetail, sandboxEvidence, ownerCandidates, allocationSuggestion, verifiedAccount] = await Promise.all([
    !!receipt.account_id && applicationEnabled(req, env, company),
    !!receipt.account_id && !stale && applicationEnabled(req, env, company, true),
    allocationDetails(env, company, receipt, receipt.account_id, receipt.review_issue === 'suggested'),
    sandboxReceiptEvidence(env, company, receipt, allocationRows),
    receiptOwnerCandidates(env, company, receipt),
    receiptAllocationSuggestion(env, company, receipt, stale || Boolean(sync.lastError)),
    verifiedReceiptAccount(env, company, receipt, relatedOrders),
  ]);
  await assertCompany(env, company);
  const effectiveReceipt = receipt.review_reason ? { ...receipt, status: 'review' as const } : receipt;
  const reservations = receiptReservations(company, effectiveReceipt, reservationRows, applyEnabled);
  return json({ company: companyDto(company), sync, applyEnabled, splitEnabled, ...(sandboxEvidence.length ? { sandboxEvidence } : {}), receipt: {
    ...listDto(receipt), ...splitDetail, ownerCandidates, ...(allocationSuggestion ? { allocationSuggestion } : {}),
    ...(verifiedAccount ? { verifiedAccount } : {}), allocations: allocationRows, reservations,
  } });
}

export async function handlePaymentReceiptRoutes(req: Request, env: Env, action: string, ctx?: ExecutionContext, actor?: User, session?: StaffSession) {
  const accountPosition = /^\/receipts\/account-position\/([A-Za-z0-9_-]{1,100})$/.exec(action);
  if (req.method === 'GET' && accountPosition) {
    const accountId = accountPosition[1], company = await connection(env, 'production');
    const positionParams = new URL(req.url).searchParams, realm = positionParams.get('realmId');
    if (realm !== null && id(realm) !== company.realm_id) throw changed();
    if ([positionParams.get('env'), positionParams.get('environment')].some(mode => mode !== null && mode !== 'production'))
      throw invalid('The billing account position uses QuickBooks Live.');
    const companySummary = companyDto(company);
    if (company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP' || !company.realm_id) {
      return json({accountId, company: companySummary, status:'unavailable'});
    }
    const { stale, sync } = await syncStatus(env, company);
    const { query, params } = receiptQueries(company, stale, null, { ...allReceipts, accountId, scope:'external', verifiedOnly:true });
    const { paymentAccountPosition } = await import('./paymentAccountPosition');
    const { credit, invoices, events, next } = await paymentAccountPosition(env, company, accountId, query(), params,
      positionParams.get('before'), positionParams.get('summary') === '1');
    await assertCompany(env, company);
    if (!credit.remoteId) return json({accountId, company: companySummary, status:'ownership-unconfirmed'});
    const creditComplete = Boolean(sync.coveredThrough && !stale && !sync.pending && !sync.lastError && !credit.reviewCount);
    const { remoteId, historyRunId, ...figures } = credit;
    const illustrativeNetPence = creditComplete && !invoices.unconfirmed
      ? Math.max(0, invoices.outstandingPence - credit.availablePence) : null;
    return json({accountId, company: companySummary, status:'verified', credit:figures, invoices,
      creditComplete, coverageThrough:sync.coveredThrough, illustrativeNetPence, events, next});
  }
  const detail = /^\/receipts\/(\d{1,32})$/.exec(action);
  const ownership = /^\/receipts\/(\d{1,32})\/ownership$/.exec(action);
  if (req.method === 'GET' && (action === '/receipts' || detail || ownership || action === '/receipts/export.csv')) {
    const company = await scopedCompany(req, env);
    if (action === '/receipts/export.csv') return exportReceipts(req, env, company);
    if (ownership) return receiptOwnershipGroup(req, env, company, ownership[1]);
    return detail ? receiptDetail(req, env, company, detail[1]) : listReceipts(req, env, company);
  }
  const review = /^\/receipts\/(\d{1,32})\/(hold-evidence|restore-review|remittance-preview|split-preview|split-confirm|split-recheck)$/.exec(action);
  if (req.method === 'POST' && review && actor) {
    const company = await scopedCompany(req, env);
    if (company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP' ||
      new URL(req.url).searchParams.get('realmId') !== company.realm_id) throw changed();
    const [, paymentId, operation] = review;
    const permission = await staffWritePermission(req, env, actor, 'admin', session);
    const body = object(await readJson(req, 4096));
    if (operation === 'remittance-preview') {
      const lines = readRemittance(body.lines);
      const { stale, sync } = await syncStatus(env, company);
      if (stale || sync.pending || sync.lastError || sync.activity === 'attention') throw receiptChanged();
      const { query, params } = receiptQueries(company, stale, paymentId, allReceipts);
      const receipt = await env.DB.prepare(`${query()} SELECT * FROM selected`).bind(...params).first<DisplayReceipt>();
      if (!receipt) throw missing();
      if (receipt.version !== version(body.version) || receipt.account_id !== body.accountId ||
        receipt.available_pence !== body.availablePence) throw receiptChanged();
      const draft = await receiptAllocationSuggestion(env, company, receipt, stale, lines);
      if (!draft) throw receiptChanged();
      await permission.check(env);
      await assertCompany(env, company);
      return json(draft);
    }
    const receipt = await savedPaymentReceipt(env, company, paymentId);
    if (!receipt) throw missing();
    if (receipt.version !== version(body.version)) throw receiptChanged();
    if (operation === 'hold-evidence' || operation === 'restore-review') {
      return json(await setEvidenceHold(env, company, receipt, version(body.evidenceHoldVersion), actor, permission, operation === 'hold-evidence'));
    }
    const result = await reviewSplit(req, env, company, receipt, actor, permission, operation, body);
    return json(result, 'status' in result && result.status === 'uncertain' ? 202 : 200);
  }
  if (req.method === 'GET' && action === '/receipts/health') {
    const company = await scopedCompany(req, env);
    const [{ sync }, health] = await Promise.all([syncStatus(env, company), paymentHealth(env, company)]);
    const daily = await paymentDailyReview(env, company, !sync.stale && !sync.pending && !sync.lastError).catch(error => {
      console.warn('Unable to read the daily payment review', error instanceof Error ? error.name : 'Unknown error');
      return null;
    });
    await assertCompany(env, company);
    return json({ company: companyDto(company), sync, health, daily });
  }
  if (req.method === 'GET' && action === '/receipts/sync') {
    const company = await scopedCompany(req, env);
    const { sync } = await syncStatus(env, company);
    await assertCompany(env, company);
    return json({ company: companyDto(company), sync });
  }
  const refresh = /^\/receipts\/(\d{1,32})\/refresh$/.exec(action);
  if (req.method === 'POST' && refresh) {
    const body = object(await readJson(req, 4096));
    const company = await scopedCompany(req, env);
    if (company.status !== 'connected' || new URL(req.url).searchParams.get('realmId') !== company.realm_id) throw changed();
    const paymentId = refresh[1], existing = await savedPaymentReceipt(env, company, paymentId);
    if (!existing) throw missing();
    if (existing.version !== version(body.version)) throw receiptChanged();
    const { payment, saved } = await recheckPayment(req, env, company, paymentId);
    if (!payment) throw new ApiError(409, 'payment_review_required', 'QuickBooks could not confirm the original receipt. Check its status in QuickBooks.');
    if (saved) await revalidatePaymentReservations(env, company, paymentId);
    return receiptDetail(req, env, company, paymentId);
  }
  if (req.method === 'POST' && action === '/receipts/sync') {
    await readJson(req, 4096);
    const company = await scopedCompany(req, env);
    await requestPaymentReceiptSync(env, company);
    const sync = wakeQuickBooksReceipts(env, company.environment, req);
    if (ctx) ctx.waitUntil(sync);
    else await sync;
    return json({ queued: true }, 202);
  }
  return null;
}
