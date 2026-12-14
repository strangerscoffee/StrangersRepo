import type { Env } from '../http';
import { connection, type Connection } from './connection';
import { machineRequest, processEvents } from './jobs';
import { paymentSyncRow, runPaymentReceiptSync, verifiedSnapshotDeletion } from './paymentReceiptSync';
import type { Environment } from './preview';

const FOLLOW_UP = 1_000;
const RECHECK_PENDING = 60_000;
const RECEIPTS_PER_SLICE = 6;
const URGENT_PER_SLICE = 1;
const EVENT_BUDGET = 8_000;
const URGENT_BUDGET = 3_000;

// D1 on Workers Free allows 50 queries per invocation. Count each statement
// in a batch and leave room for a point read, projection and invoice fan-out.
function receiptQueryBudget(env: Env) {
  let queries = 0;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const track = (statement: D1PreparedStatement): D1PreparedStatement => {
    const tracked = new Proxy(statement, {
      get(target, name) {
        if (name === 'bind') return (...args: unknown[]) => track(target.bind(...args));
        if (name === 'run' || name === 'all' || name === 'first' || name === 'raw') {
          return (...args: unknown[]) => {
            queries++;
            return Reflect.apply(target[name], target, args);
          };
        }
        return Reflect.get(target, name, target);
      },
    });
    originals.set(tracked, statement);
    return tracked;
  };
  const DB = new Proxy(env.DB, {
    get(target, name) {
      if (name === 'prepare') return (sql: string) => track(target.prepare(sql));
      if (name === 'batch') return (statements: D1PreparedStatement[]) => {
        queries += statements.length;
        return target.batch(statements.map(statement => originals.get(statement) || statement));
      };
      return Reflect.get(target, name, target);
    },
  });
  return {
    env: { ...env, DB },
    mayStart: () => queries <= 22,
    simpleOnly: () => queries >= 10,
  };
}

async function pendingBatch(env: Env, company: Connection, prefix: string) {
  return env.DB.prepare(`SELECT COUNT(*) AS pending,SUM(state IN ('paused','review')) AS blocked,
      MIN(CASE WHEN state IN ('queued','processing') THEN MAX(lease_until,retry_at) END) AS ready_at,
      SUM(${verifiedSnapshotDeletion}) AS superseded
    FROM quickbooks_events e WHERE event_key>=? AND event_key<? AND state<>'done'`)
    .bind(company.generation, company.version, prefix, prefix + '\uffff')
    .first<{ pending: number; blocked: number; ready_at: number | null; superseded: number }>();
}

export async function runQuickBooksReceiptSlice(env: Env, mode: Environment, req = machineRequest(env), limit = RECEIPTS_PER_SLICE): Promise<number | null> {
  const budget = receiptQueryBudget(env);
  env = budget.env;
  const company = await connection(env, mode);
  if (company?.status !== 'connected') return null;

  const now = Date.now();
  const stored = await paymentSyncRow(env, company);
  const row = stored?.connection_generation === company.generation &&
    stored.connection_version === company.version ? stored : null;
  const availableAt = Math.max(row?.retry_at || 0, row?.lease_until || 0);
  if (availableAt > now) return availableAt;

  // An import already in progress may predate the recent pass. Seed and start
  // that pass before spending time on a waiting historical batch.
  if (row && !row.recent_from && (row.phase !== 'cdc' || !row.covered_through)) {
    await runPaymentReceiptSync(req, env, company);
    return Date.now() + FOLLOW_UP;
  }

  const prefix = row?.recent_from && !row.recent_complete ? row.recent_batch_prefix : row?.batch_prefix;
  // Give due notices the first chance at each turn. A historical page that
  // has waited for several turns gets a full D1 budget to guarantee progress.
  const urgent = limit > 1 && row && await processEvents(req, env, URGENT_PER_SLICE, undefined, now + URGENT_BUDGET,
    { company, urgent: true, prefix, budget });
  if (urgent) {
    const retryAt = (await paymentSyncRow(env, company))?.retry_at || 0;
    if (retryAt > Date.now()) return retryAt;
  }
  if (!budget.mayStart()) return Date.now() + FOLLOW_UP;
  const until = Date.now() + EVENT_BUDGET;
  if (prefix) {
    if (await processEvents(req, env, limit, undefined, until, { company, prefix, budget })) return Date.now() + FOLLOW_UP;

    let pending = await pendingBatch(env, company, prefix);
    if (pending?.pending) {
      const nextAt = row?.next_at || 0;
      if (pending.superseded || (pending.blocked && !row?.last_error)) {
        if (nextAt > now && pending.superseded) return nextAt;
        if (nextAt <= now) {
          await runPaymentReceiptSync(req, env, company);
          if (pending.superseded) {
            pending = await pendingBatch(env, company, prefix);
            if (!pending?.pending) return Date.now() + FOLLOW_UP;
          }
        }
      }
      if (urgent) return Date.now() + FOLLOW_UP;
      if (pending.ready_at === null) return null;
      // The local event can be due while an earlier notice for the same payment
      // is still leased or backing off in the ordinary finance queue.
      return pending.ready_at > now ? pending.ready_at : now + RECHECK_PENDING;
    }
    // A legacy import may still have a timer from before the batch settled.
    // The scan claim can advance a settled batch without waiting for that timer.
  } else if (row && row.next_at > now) {
    // Retired batches can still be joined to pending payment evidence after a
    // connection version changed. Resolve them using an authoritative read.
    const excludedPrefixes = [row.batch_prefix, row.recent_batch_prefix || ''].filter(Boolean);
    if (await processEvents(req, env, limit, undefined, until, { company, excludedPrefixes, budget }) || urgent) return Date.now() + FOLLOW_UP;
    return row.next_at;
  }

  await runPaymentReceiptSync(req, env, company);
  return Date.now() + FOLLOW_UP;
}

export async function wakeQuickBooksReceipts(env: Env, mode: Environment, manualRequest?: Request) {
  if (env.QUICKBOOKS_RECEIPTS) {
    try {
      const id = env.QUICKBOOKS_RECEIPTS.idFromName(mode);
      const response = await env.QUICKBOOKS_RECEIPTS.get(id).fetch('https://quickbooks-receipts/' + mode + (manualRequest ? '?expedite' : ''), { method: 'POST' });
      if (response.ok) return;
    } catch {
      // D1 remains the source of work when the alarm binding is temporarily unavailable.
    }
  }
  // Keep this fallback small because it shares the caller's D1 allowance.
  // Repeated scheduled invocations recover the rest from the saved cursor.
  const next = await runQuickBooksReceiptSlice(env, mode, manualRequest, 1);
  if (next !== null && next <= Date.now() + FOLLOW_UP) await runQuickBooksReceiptSlice(env, mode, manualRequest, 1);
}

export async function scheduleQuickBooksReceipts(env: Env) {
  const { results } = await env.DB.prepare("SELECT environment FROM quickbooks_connections WHERE status='connected'")
    .all<Pick<Connection, 'environment'>>();
  if (!results.length) return false;
  await Promise.all(results.map(({ environment }) => wakeQuickBooksReceipts(env, environment)));
}
