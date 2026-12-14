import { ApiError, type Env } from '../http';
import { activeCompany, companyScope, configuration, connection, ProviderError, resourceReader, type Connection } from './connection';
import { readHistoryCdc } from './historyFeedCdc';
import { SNAPSHOT_READ_AGE, snapshotPaymentEvidence } from './paymentReceipts';
import type { Environment } from './preview';

const MINUTE = 60_000;
const MAX_CDC_AGE = 29 * 24 * 60 * MINUTE;
const PERIOD = 4 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const PAGE = 20;
const SWEEP_PAGE = 25;
export const RECEIPT_STALE_AFTER = 30 * MINUTE;
const timeCurrent = `CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)`;
type Scope = Pick<Connection, 'environment' | 'realm_id' | 'generation' | 'version'>;
export interface PaymentSync {
  environment: Environment; realm_id: string; connection_generation: string; connection_version: number;
  phase: 'snapshot' | 'sweep' | 'cdc'; scan_started_at: number; snapshot_count: number; page_size: number; position: number;
  sweep_cursor: string; batch_prefix: string; pending_through: number; covered_from: string; covered_through: number;
  last_success_at: number; last_error: string; next_at: number; retry_at: number; lease_until: number;
  recent_from?: string; recent_count?: number; recent_position?: number; recent_complete?: number; recent_batch_prefix?: string;
}
export function receiptHistoryComplete(row: Pick<PaymentSync, 'phase' | 'covered_through' | 'scan_started_at'> | null) {
  return Boolean(row?.phase === 'cdc' && row.covered_through > 0 && row.covered_through >= row.scan_started_at);
}

type ScanCursor = Pick<PaymentSync, 'scan_started_at' | 'snapshot_count' | 'page_size' | 'position'>;
type RecentScan = ScanCursor & { from_day: string; complete: number; batch_prefix: string };
type Work = { id: string; key: string; at: number; operation: string; staged?: ReturnType<typeof snapshotPaymentEvidence> };
const invalidPage = () => new ApiError(503, 'quickbooks_payment_page_incomplete', 'QuickBooks did not confirm the receipt page. The sync will retry from the saved position.');
const inventoryChanged = () => new ApiError(503, 'quickbooks_payment_inventory_changed', 'The QuickBooks receipt inventory changed during the scan. The scan will restart.');

const prefixRange = (prefix: string) => [prefix, prefix + '\uffff'] as const;

// The caller supplies the snapshot event alias e and binds the active connection revision.
export const verifiedSnapshotDeletion = `e.operation='snapshot' AND e.lease_until<=${timeCurrent}
  AND EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=e.environment AND p.realm_id=e.realm_id
    AND p.payment_id=e.entity_id AND p.connection_generation=? AND p.connection_version=? AND p.status='deleted'
    AND p.provider_updated_at>=e.event_at-2000 AND p.provider_updated_at<=p.read_started_at+2000
    AND p.read_started_at>=e.created_at)`;


async function seed(env: Env, company: Connection, now: number) {
  const scope = companyScope(company);
  const target = [company.environment, company.realm_id] as const;
  await env.DB.batch([env.DB.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,scan_started_at)
    SELECT ?,?,?,?,? WHERE ${activeCompany}
    ON CONFLICT(environment,realm_id) DO UPDATE SET
      connection_generation=excluded.connection_generation,connection_version=excluded.connection_version,
      phase='snapshot',scan_started_at=excluded.scan_started_at,snapshot_count=-1,page_size=${PAGE},position=1,sweep_cursor='',
      batch_prefix='',pending_through=0,covered_from='',covered_through=0,last_success_at=0,
      next_at=0,retry_at=0,lease_owner=NULL,lease_until=0,last_error=''
    WHERE qb_payment_sync.connection_generation<>excluded.connection_generation OR qb_payment_sync.connection_version<>excluded.connection_version`)
    .bind(...target, company.generation, company.version, now, ...scope),
  env.DB.prepare(`INSERT INTO qb_payment_sync_recent(environment,realm_id,connection_generation,connection_version,from_day,scan_started_at)
    SELECT ?,?,?,?,?,? WHERE ${activeCompany} AND EXISTS(SELECT 1 FROM qb_payment_sync WHERE environment=? AND realm_id=?
      AND (phase<>'cdc' OR covered_through=0))
    ON CONFLICT(environment,realm_id) DO UPDATE SET connection_generation=excluded.connection_generation,
      connection_version=excluded.connection_version,from_day=excluded.from_day,scan_started_at=excluded.scan_started_at,
      snapshot_count=-1,page_size=${PAGE},position=1,complete=0,batch_prefix=''
    WHERE qb_payment_sync_recent.connection_generation<>excluded.connection_generation
      OR qb_payment_sync_recent.connection_version<>excluded.connection_version`)
    .bind(...target, company.generation, company.version, new Date(now - 89 * DAY).toISOString().slice(0, 10), now, ...scope, ...target)]);
}

function workState(env: Env, prefix: string) {
  return env.DB.prepare(`SELECT COUNT(*) AS pending,SUM(state IN ('review','paused')) AS blocked FROM quickbooks_events
    WHERE event_key>=? AND event_key<? AND state<>'done'`).bind(...prefixRange(prefix)).first<{pending: number; blocked: number}>();
}

export function paymentSyncRow(env: Env, company: Scope) {
  return env.DB.prepare(`SELECT s.*,r.from_day AS recent_from,r.snapshot_count AS recent_count,r.position AS recent_position,
    r.complete AS recent_complete,r.batch_prefix AS recent_batch_prefix FROM qb_payment_sync s LEFT JOIN qb_payment_sync_recent r
    ON r.environment=s.environment AND r.realm_id=s.realm_id AND r.connection_generation=s.connection_generation
      AND r.connection_version=s.connection_version WHERE s.environment=? AND s.realm_id=?`)
    .bind(company.environment, company.realm_id).first<PaymentSync>();
}

export async function requestPaymentReceiptSync(env: Env, company: Connection) {
  if (company.status !== 'connected') throw new ApiError(409, 'quickbooks_reconnect', 'Connect this company before checking its receipts.');
  await seed(env, company, Date.now());
  await env.DB.batch([
    env.DB.prepare(`UPDATE qb_payment_sync SET next_at=0 WHERE environment=? AND realm_id=? AND ${activeCompany}`)
      .bind(company.environment, company.realm_id, ...companyScope(company)),
    env.DB.prepare(`UPDATE quickbooks_events SET state='queued',attempts=0,retry_at=0,last_error=''
      WHERE event_key IN (SELECT e.event_key FROM quickbooks_events e WHERE e.environment=? AND e.realm_id=? AND e.entity='Payment'
        AND e.state IN ('review','paused')
        ORDER BY CASE
          WHEN e.operation IN ('check','void','delete','create','update') THEN 0
          WHEN EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=e.environment AND p.realm_id=e.realm_id
            AND p.payment_id=e.entity_id AND p.status='available') THEN 1
          ELSE 2 END, e.created_at,e.event_key LIMIT 1000) AND ${activeCompany}`)
      .bind(company.environment, company.realm_id, ...companyScope(company)),
  ]);
}

type Reader = Awaited<ReturnType<typeof resourceReader>>;
async function query(resources: Reader, sql: string) {
  const response = await resources.read('/query?query=' + encodeURIComponent(sql) + '&minorversion=75');
  const page = response?.QueryResponse;
  if (!page || Object.hasOwn(response, 'Fault') || typeof page !== 'object' || Array.isArray(page) || Object.hasOwn(page, 'Fault')) throw invalidPage();
  return page;
}

async function countPayments(resources: Reader, filter: string) {
  const page = await query(resources, 'SELECT COUNT(*) ' + filter);
  if (!Number.isSafeInteger(page.totalCount) || page.totalCount < 0) throw invalidPage();
  return page.totalCount as number;
}

async function scanPayments(resources: Reader, company: Connection, row: ScanCursor, recentFrom?: string): Promise<Work[] | null> {
  const recentTo = new Date(row.scan_started_at).toISOString().slice(0, 10);
  const date = recentFrom ? `TxnDate >= '${recentFrom}' AND TxnDate <= '${recentTo}' AND ` : '';
  const filter = `FROM Payment WHERE ${date}MetaData.CreateTime <= '${new Date(row.scan_started_at).toISOString()}'`;
  if (row.snapshot_count < 0) {
    row.snapshot_count = await countPayments(resources, filter);
    return [];
  }
  const remaining = row.snapshot_count - (row.position - 1);
  if (!remaining) {
    if (await countPayments(resources, filter) !== row.snapshot_count) throw inventoryChanged();
    return null;
  }
  // The immutable cutoff fixes membership against newly created and backdated
  // receipts. Count again at the end to detect deletes shifting page offsets.
  const size = Math.min(row.page_size, remaining);
  const startedAt = Date.now();
  const page = await query(resources, 'SELECT * ' + filter + ' ORDERBY MetaData.CreateTime ASC, Id ASC STARTPOSITION ' +
    row.position + ' MAXRESULTS ' + size);
  if (!Array.isArray(page.Payment) || !page.Payment.every((payment: any) => typeof payment?.Id === 'string' && /^\d{1,32}$/.test(payment.Id)) ||
    page.Payment.length > size || (page.startPosition !== undefined && page.startPosition !== row.position) ||
    (page.maxResults !== undefined && page.maxResults !== page.Payment.length)) throw invalidPage();
  if (page.Payment.length !== size || new Set(page.Payment.map((p: {Id: string}) => p.Id)).size !== size) throw inventoryChanged();
  if (recentFrom && page.Payment.some((p: {TxnDate?: unknown}) => typeof p.TxnDate === 'string' &&
      (p.TxnDate < recentFrom || p.TxnDate > recentTo))) throw invalidPage();
  row.position += size;
  const fullPage = (page.sparse === undefined || page.sparse === false || page.sparse === 'false') &&
    (page.domain === undefined || page.domain === 'QBO');
  return page.Payment.map((p: {Id: string}) => ({ id: p.Id, key: p.Id, operation: 'snapshot', at: row.scan_started_at,
    staged: fullPage ? snapshotPaymentEvidence(company, p, startedAt, row.scan_started_at) : undefined }));
}

function resetScan(row: PaymentSync, now: number, reason: string) {
  row.phase = 'snapshot';
  row.scan_started_at = now;
  row.snapshot_count = -1;
  row.position = 1;
  row.sweep_cursor = '';
  row.covered_from = '';
  row.covered_through = 0;
  row.last_success_at = 0;
  row.last_error = reason;
}

async function sweepPayments(env: Env, company: Connection, row: PaymentSync) {
  const ids = (await env.DB.prepare(`SELECT payment_id FROM qb_payment_receipts WHERE environment=? AND realm_id=?
    AND payment_id>? AND (read_started_at<? OR connection_generation<>? OR connection_version<>?)
    ORDER BY payment_id LIMIT ?`).bind(company.environment, company.realm_id, row.sweep_cursor, row.scan_started_at,
    company.generation, company.version, SWEEP_PAGE).all<{payment_id: string}>()).results.map(r => r.payment_id);
  if (!ids.length) {
    row.phase = 'cdc';
    return [];
  }
  row.sweep_cursor = ids[ids.length - 1];
  return ids.map(id => ({ id, key: id, operation: 'sweep', at: row.scan_started_at }));
}

async function changedPayments(resources: Reader, row: PaymentSync, now: number) {
  const checkpoint = Math.max(row.scan_started_at, row.covered_through);
  if (checkpoint < now - MAX_CDC_AGE) {
    resetScan(row, now, 'QuickBooks change history no longer covers the last check. Receipt checks are restarting.');
    return [];
  }
  const since = Math.max(now - MAX_CDC_AGE, checkpoint - 2 * MINUTE);
  let data: unknown;
  const restart = 'QuickBooks returned more payment changes than can be checked at once. The register is being checked again.';
  try {
    data = await resources.read('/cdc?entities=Payment&changedSince=' + encodeURIComponent(new Date(since).toISOString()) + '&minorversion=75');
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'quickbooks_read_too_large') throw error;
    resetScan(row, now, restart);
    return [];
  }
  const page = readHistoryCdc(data, 'Payment', since, now);
  if (page.through < checkpoint) throw invalidPage();
  if (!page.complete) {
    resetScan(row, now, restart);
    return [];
  }
  const notices = page.notices.filter(n => n.at <= page.through + 2_000);
  row.pending_through = page.through;
  return notices.map(n => ({ id: n.entityId, key: n.key, at: n.at, operation: n.operation }));
}

async function confirmThrough(env: Env, row: PaymentSync, now: number) {
  if (!row.pending_through) return;
  // All discovered changes were read back before the checkpoint can advance.
  row.covered_through = row.pending_through;
  row.pending_through = 0;
  row.last_success_at = now;
  row.last_error = '';
  const first = await env.DB.prepare(`SELECT txn_date FROM qb_payment_receipts WHERE environment=? AND realm_id=? AND txn_date<>''
    ORDER BY txn_date ASC LIMIT 1`).bind(row.environment, row.realm_id).first<{txn_date: string}>();
  row.covered_from = first?.txn_date || '';
}

export async function runPaymentReceiptSync(req: Request, env: Env, preferred?: Connection) {
  const now = Date.now();
  const chosen = preferred || await env.DB.prepare(`SELECT c.environment FROM quickbooks_connections c
    LEFT JOIN qb_payment_sync s ON c.environment=s.environment AND c.realm_id=s.realm_id AND c.generation=s.connection_generation AND c.version=s.connection_version
    WHERE c.status='connected' AND COALESCE(s.next_at,0)<=?1 AND COALESCE(s.retry_at,0)<=?1 AND COALESCE(s.lease_until,0)<=?1
    ORDER BY COALESCE(s.next_at,0),c.environment LIMIT 1`).bind(now).first<{environment: Environment}>();
  if (!chosen) return [] as string[];
  const company = preferred || await connection(env, chosen.environment);
  if (company.status !== 'connected') return [];
  await seed(env, company, now);
  const owner = crypto.randomUUID();
  const target = [company.environment, company.realm_id] as const;
  const job = await env.DB.prepare(`UPDATE qb_payment_sync SET lease_owner=?,lease_until=?
    WHERE environment=? AND realm_id=? AND lease_until<=? AND retry_at<=? AND (next_at<=?
      OR EXISTS(SELECT 1 FROM qb_payment_sync_recent r WHERE r.environment=qb_payment_sync.environment AND r.realm_id=qb_payment_sync.realm_id
        AND r.connection_generation=qb_payment_sync.connection_generation AND r.connection_version=qb_payment_sync.connection_version
        AND r.complete=0 AND (r.batch_prefix='' OR NOT EXISTS(SELECT 1 FROM quickbooks_events
          WHERE event_key>=r.batch_prefix AND event_key<r.batch_prefix||char(65535) AND state<>'done')))
      OR (batch_prefix<>'' AND NOT EXISTS(SELECT 1 FROM quickbooks_events WHERE event_key>=batch_prefix
        AND event_key<batch_prefix||char(65535) AND state<>'done'))) AND ${activeCompany} RETURNING *`)
    .bind(owner, now + 60_000, ...target, now, now, now, ...companyScope(company)).first<PaymentSync>();
  if (!job) return [];
  const finishFence = `environment=? AND realm_id=? AND lease_owner=? AND lease_until>${timeCurrent} AND ${activeCompany}`;
  const finishArgs = [...target, owner, ...companyScope(company)] as const;
  const originalCursor = { phase:job.phase, scan_started_at:job.scan_started_at, snapshot_count:job.snapshot_count,
    position:job.position, sweep_cursor:job.sweep_cursor, covered_from:job.covered_from, covered_through:job.covered_through,
    last_success_at:job.last_success_at };
  let recent: RecentScan | null = null;
  try {
    recent = await env.DB.prepare(`SELECT * FROM qb_payment_sync_recent WHERE environment=? AND realm_id=?
      AND connection_generation=? AND connection_version=? AND complete=0`)
      .bind(...target, company.generation, company.version).first<RecentScan>();
    if (!(await configuration(req, env, company.environment)).config) {
      throw new ApiError(409, 'quickbooks_payment_not_configured', 'QuickBooks app settings need attention before receipts can be checked.');
    }
    let work: Work[] = [];
    const verified = recent || job;
    const previousPrefix = verified.batch_prefix;
    if (previousPrefix && (recent || job.phase === 'snapshot')) {
      // A later, verified deletion can finish an older inventory item. Its page
      // still has to pass the normal inventory count check before scan coverage.
      await env.DB.prepare(`UPDATE quickbooks_events AS e SET state='done',retry_at=0,last_error='',lease_owner=NULL,lease_until=0
        WHERE e.event_key>=? AND e.event_key<? AND e.state<>'done' AND ${verifiedSnapshotDeletion}
        AND EXISTS(SELECT 1 FROM qb_payment_sync WHERE ${finishFence})`)
        .bind(...prefixRange(previousPrefix), company.generation, company.version, ...finishArgs).run();
    }
    const pending = previousPrefix ? await workState(env, previousPrefix) : null;
    if (pending?.pending) {
      const error = pending.blocked ? 'Some QuickBooks receipts need another check. Use Sync receipts to retry.' : job.last_error;
      await env.DB.prepare(`UPDATE qb_payment_sync SET next_at=?,last_error=?,lease_owner=NULL,lease_until=0 WHERE ${finishFence}`)
        .bind(now + MINUTE, error, ...finishArgs).run();
      return [];
    }
    job.last_error = '';
    let finished = false;
    verified.batch_prefix = '';
    if (recent) {
      const resources = await resourceReader(req, env, company);
      const page = await scanPayments(resources, company, recent, recent.from_day);
      await resources.check();
      if (page) work = page;
      else recent.complete = 1;
    } else {
      finished = job.pending_through > 0;
      await confirmThrough(env, job, now);
    }
    if (!recent && !finished) {
      if (job.phase === 'sweep') work = await sweepPayments(env, company, job);
      else {
        const resources = await resourceReader(req, env, company);
        if (job.phase === 'snapshot') {
          const page = await scanPayments(resources, company, job);
          if (page) work = page;
          else job.phase = 'sweep';
        } else work = await changedPayments(resources, job, now);
        await resources.check();
      }
      if (job.pending_through && !work.length) {
        await confirmThrough(env, job, now);
        finished = true;
      }
    }

    const statements: D1PreparedStatement[] = [];
    const fence = `EXISTS(SELECT 1 FROM qb_payment_sync WHERE ${finishFence})`;
    if (previousPrefix) statements.push(env.DB.prepare(`DELETE FROM qb_payment_snapshot_reads WHERE event_key>=? AND event_key<? AND ${fence}`)
      .bind(...prefixRange(previousPrefix), ...finishArgs));
    statements.push(env.DB.prepare(`DELETE FROM qb_payment_snapshot_reads WHERE event_key IN
      (SELECT event_key FROM qb_payment_snapshot_reads WHERE read_started_at<? LIMIT 100) AND ${fence}`)
      .bind(now - SNAPSHOT_READ_AGE, ...finishArgs));
    if (work.length) {
      verified.batch_prefix = 'receipt-sync:' + owner + ':';
      for (let offset = 0; offset < work.length; offset += 100) {
        const page = work.slice(offset, offset + 100);
        statements.push(env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
          SELECT ?||json_extract(j.value,'$.key'),?,?,'Payment',json_extract(j.value,'$.id'),
            json_extract(j.value,'$.operation'),json_extract(j.value,'$.at'),? FROM json_each(?) j
          WHERE ${fence} ON CONFLICT(event_key) DO NOTHING`)
          .bind(verified.batch_prefix, ...target, now, JSON.stringify(page.map(({id, key, operation, at}) => ({id, key, operation, at}))), ...finishArgs));
        const staged = page.flatMap(item => item.staged ? [{ key: item.key, ...item.staged }] : []);
        if (staged.length) statements.push(env.DB.prepare(`INSERT INTO qb_payment_snapshot_reads
          SELECT ?||json_extract(j.value,'$.key'),?,?,json_extract(j.value,'$.startedAt'),json_extract(j.value,'$.updatedAt'),
            json_extract(j.value,'$.syncToken'),json_extract(j.value,'$.payment') FROM json_each(?) j WHERE ${fence}`)
          .bind(verified.batch_prefix, company.generation, company.version, JSON.stringify(staged), ...finishArgs));
      }
    }
    if (recent) statements.push(env.DB.prepare(`UPDATE qb_payment_sync_recent SET snapshot_count=?,position=?,complete=?,batch_prefix=?
      WHERE environment=? AND realm_id=? AND connection_generation=? AND connection_version=? AND ${fence}`)
      .bind(recent.snapshot_count, recent.position, recent.complete, recent.batch_prefix, ...target, company.generation, company.version, ...finishArgs));
    statements.push(env.DB.prepare(`UPDATE qb_payment_sync SET phase=?,scan_started_at=?,snapshot_count=?,position=?,sweep_cursor=?,batch_prefix=?,
      pending_through=?,covered_from=?,covered_through=?,last_success_at=?,last_error=?,next_at=?,
      retry_at=CASE WHEN retry_at>${timeCurrent} THEN retry_at ELSE 0 END,lease_owner=NULL,lease_until=0
      WHERE ${finishFence}`)
      .bind(job.phase, job.scan_started_at, job.snapshot_count, job.position, job.sweep_cursor, job.batch_prefix, job.pending_through,
        job.covered_from, job.covered_through, job.last_success_at, job.last_error,
        finished ? now + PERIOD : now, ...finishArgs));
    const saved = await env.DB.batch(statements);
    return saved[saved.length - 1].meta.changes ? work.map(item => verified.batch_prefix + item.key) : [];
  } catch (error) {
    const details = error instanceof ApiError && (error.code.startsWith('quickbooks_payment_') || error instanceof ProviderError) ?
      error.message : 'QuickBooks receipt coverage could not be confirmed. The sync will retry.';
    Object.assign(job, originalCursor);
    const retryScan = error instanceof ApiError && error.code === 'quickbooks_payment_inventory_changed';
    if (retryScan && !recent) resetScan(job, now, details);
    const pageSize = error instanceof ApiError && error.code === 'quickbooks_read_too_large' && job.phase === 'snapshot' ?
      Math.max(1, Math.floor(job.page_size / 2)) : job.page_size;
    const changes = [];
    if (recent) changes.push(env.DB.prepare(`UPDATE qb_payment_sync_recent SET scan_started_at=CASE WHEN ? THEN ? ELSE scan_started_at END,
      from_day=CASE WHEN ? THEN ? ELSE from_day END,
      snapshot_count=CASE WHEN ? THEN -1 ELSE snapshot_count END,position=CASE WHEN ? THEN 1 ELSE position END,
      page_size=CASE WHEN ? THEN MAX(1,page_size/2) ELSE page_size END,batch_prefix=CASE WHEN ? THEN '' ELSE batch_prefix END
      WHERE environment=? AND realm_id=? AND EXISTS(SELECT 1 FROM qb_payment_sync WHERE ${finishFence})`)
      .bind(Number(retryScan), now, Number(retryScan), new Date(now - 89 * DAY).toISOString().slice(0, 10), Number(retryScan), Number(retryScan),
        Number(error instanceof ApiError && error.code === 'quickbooks_read_too_large'), Number(retryScan), ...target, ...finishArgs));
    changes.push(env.DB.prepare(`UPDATE qb_payment_sync SET phase=?,scan_started_at=?,snapshot_count=?,position=?,sweep_cursor=?,page_size=?,
      covered_from=?,covered_through=?,last_success_at=?,last_error=?,next_at=?,retry_at=MAX(retry_at,?),lease_owner=NULL,lease_until=0 WHERE ${finishFence}`)
      .bind(job.phase, job.scan_started_at, job.snapshot_count, job.position, job.sweep_cursor, recent ? job.page_size : pageSize,
        job.covered_from, job.covered_through, job.last_success_at, details, now + PERIOD,
        Math.max(now + PERIOD, error instanceof ProviderError ? error.retryAt : 0), ...finishArgs));
    await env.DB.batch(changes);
    return [];
  }
}
