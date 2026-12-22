import type { Env } from "./http";
import { isTransient } from "./d1Errors.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

// Allow missed ticks and normal Worker delays before calling a successful run stale.
export const jobs = {
  "quickbooks-history-wake": ["QuickBooks history scheduler", 45 * minute],
  "royal-mail-tracking": ["Royal Mail public tracking", 45 * minute],
  "crm-sync": ["CRM refresh", 45 * minute],
  "crm-triggers": ["CRM automation", 45 * minute],
  "insights": ["Wholesale Insights refresh", 45 * minute],
  "checkout-diagnostics-retention": ["Checkout diagnostics retention", 45 * minute],
  "receipt-wake": ["QuickBooks receipt scheduler", 20 * minute],
  "crm-delivery": ["CRM message delivery", 20 * minute],
  "quickbooks-history": ["QuickBooks customer history", 20 * minute],
  "standing-recovery": ["Standing-order recovery", 20 * minute],
  "wholesale-slack": ["Wholesale Slack notifications", 20 * minute],
  "royal-mail-dispatch": ["Royal Mail dispatch recovery", 20 * minute],
  "royal-mail-bookings": ["Royal Mail booking checks", 20 * minute],
  "bike-courier": ["Local bike courier notifications", 20 * minute],
  "shop-sales": ["Shop sales from Zettle", 3 * hour],
  "dispatch-emails": ["Dispatch emails", 20 * minute],
  "automatic-invoices": ["Automatic invoicing", 20 * minute],
  "invoice-batches": ["Invoice batches", 20 * minute],
  "staff-emails": ["Staff email delivery", 20 * minute],
  "diary-reminders": ["Diary reminders", 20 * minute],
  "email-orders": ["Email orders", 20 * minute],
  "holiday-reminders": ["Holiday reminders", 20 * minute],
  "quickbooks-payments": ["QuickBooks jobs", 20 * minute],
  "weekly-summaries": ["Weekly manager summaries", 7 * day + 6 * hour],
  "backup": ["Nightly backup", 36 * hour],
  "tracking-retention": ["Parcel tracking retention", 36 * hour],
  "history-retention": ["QuickBooks history retention", 36 * hour],
  "payment-retention": ["QuickBooks payment event retention", 36 * hour],
} as const;

export type ScheduledJobId = keyof typeof jobs;
type Outcome = "success" | "failure" | "skipped";
type JobRun = { id: ScheduledJobId; status: Outcome; at: number };
export type JobTask = readonly [ScheduledJobId, () => Promise<unknown>];

export const scheduledJobHealthSchema = `CREATE TABLE IF NOT EXISTS scheduled_job_health (
  id TEXT PRIMARY KEY, slot INTEGER NOT NULL, status TEXT NOT NULL,
  finished_at INTEGER NOT NULL, last_success_at INTEGER, last_failure_at INTEGER
)`;

export async function recordScheduledRuns(env: Env, slot: number, runs: JobRun[], release?: D1PreparedStatement) {
  if (!runs.length) return;
  // One D1 statement per invocation. Late results still supply historical evidence,
  // but cannot replace the current outcome of a newer scheduled slot.
  const write = env.DB.prepare(`INSERT INTO scheduled_job_health (id,slot,status,finished_at,last_success_at,last_failure_at)
    SELECT id,?1,status,at,CASE WHEN status='success' THEN at END,CASE WHEN status='failure' THEN at END
    FROM (SELECT value->>'$.id' AS id,value->>'$.status' AS status,value->>'$.at' AS at FROM json_each(?2))
    WHERE id IS NOT NULL
    ON CONFLICT(id) DO UPDATE SET
      slot=MAX(slot,excluded.slot),
      status=CASE WHEN excluded.slot>slot OR (excluded.slot=slot AND excluded.finished_at>=finished_at) THEN excluded.status ELSE status END,
      finished_at=CASE WHEN excluded.slot>slot OR (excluded.slot=slot AND excluded.finished_at>=finished_at) THEN excluded.finished_at ELSE finished_at END,
      last_success_at=CASE WHEN excluded.last_success_at>COALESCE(last_success_at,0) THEN excluded.last_success_at ELSE last_success_at END,
      last_failure_at=CASE WHEN excluded.last_failure_at>COALESCE(last_failure_at,0) THEN excluded.last_failure_at ELSE last_failure_at END`)
    .bind(slot, JSON.stringify(runs));
  if (!release) {
    await write.run();
    return;
  }
  // An acknowledgement can be lost after commit. Repeat only the same
  // idempotent evidence and owner-guarded release, never the provider task.
  try { await env.DB.batch([write, release]); }
  catch (error) {
    if (!isTransient(error)) throw error;
    await new Promise(resolve => setTimeout(resolve, 250));
    await env.DB.batch([write, release]);
  }
}

// Tasks which explicitly report a feature being disabled return false. A completed
// scheduler wake or queue scan attests only to the invocation, with provider
// delivery, sync coverage and row-level exceptions checked by their own sources.
export async function runScheduledTasks(env: Env, slot: number, tasks: JobTask[], onFailure: (id: ScheduledJobId, error: unknown) => void, now = Date.now, options?: { sequential: boolean; release: D1PreparedStatement }) {
  const run = async ([id, task]: JobTask): Promise<JobRun> => {
    try {
      const result = await task();
      return { id, status: result === false ? "skipped" : "success", at: now() };
    } catch (error) {
      onFailure(id, error);
      return { id, status: "failure", at: now() };
    }
  };
  const runs: JobRun[] = [];
  if (options?.sequential) {
    for (const task of tasks) runs.push(await run(task));
  } else runs.push(...await Promise.all(tasks.map(run)));
  await recordScheduledRuns(env, slot, runs, options?.release);
}

export type ScheduledJobRow = { id: string; slot: number; status: Outcome; finished_at: number; last_success_at: number | null; last_failure_at: number | null };
export const scheduledJobsSql = `SELECT id,slot,status,finished_at,last_success_at,last_failure_at FROM scheduled_job_health
    UNION ALL SELECT '',applied_at,'skipped',applied_at,NULL,NULL FROM schema_migrations WHERE id=111`;

export async function scheduledJobChecks(env: Env, now: number) {
  const { results } = await env.DB.prepare(scheduledJobsSql).all<ScheduledJobRow>();
  return scheduledChecksFor(env, now, results);
}

export function scheduledChecksFor(env: Env, now: number, results: ScheduledJobRow[]) {
  const rows = new Map(results.map(row => [row.id, row]));
  const installedAt = rows.get("")?.slot;
  const trackingEnabled = env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING === "yes" && (env.ROYAL_MAIL_TRACKING_READ || env.ROYAL_MAIL_BROWSER);
  const checks = Object.entries(jobs).flatMap(([key, [label, defaultStaleAfter]]) => {
    if (key === "royal-mail-tracking" && !trackingEnabled) return [];
    const staleAfter = key === "royal-mail-tracking" && env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE === "busy" ? 20 * minute : defaultStaleAfter;
    const row = rows.get(key);
    const expected = installedAt !== undefined && now - installedAt > staleAfter;
    const state = !row ? expected ? "overdue" : "missing" : row.status === "failure" ? "attention" :
      now - row.slot > staleAfter ? "stale" : row.status === "skipped" ? "skipped" : "current";
    return [{ id: key, label, state, scheduledAt: row?.slot ?? null, lastSuccess: row?.last_success_at ?? null, lastFailure: row?.last_failure_at ?? null }] as const;
  });
  const order = { attention: 0, overdue: 1, stale: 1, missing: 2, current: 3, skipped: 4 };
  return checks.sort((a, b) => order[a.state] - order[b.state] || (a.scheduledAt ?? 0) - (b.scheduledAt ?? 0) || a.label.localeCompare(b.label));
}
