import type { Env } from "./http";
import type { IntegrationSignal } from "./integrationSignals";
import { runScheduledTasks, type JobTask, type ScheduledJobId } from "./scheduledJobHealth.ts";

// These are wake-ups for bounded scans of existing durable outboxes. Never put a
// recipient, invoice or provider command in this table or on the queue.
export const scheduledWorkSchema = `CREATE TABLE IF NOT EXISTS scheduled_work (
  id TEXT PRIMARY KEY, cron TEXT NOT NULL, slot INTEGER NOT NULL, issued_at INTEGER NOT NULL,
  started_slot INTEGER NOT NULL DEFAULT -1, owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0
)`;

export type Tick = Pick<ScheduledController, "cron" | "scheduledTime">;
type TaskFactory = (env: Env, tick: Tick) => JobTask[];
type Report = (env: Env, id: ScheduledJobId, error: unknown, fiveMinutes: boolean) => Promise<void>;
type Wake = { id: ScheduledJobId; slot: number; cron: string };
type Lane = "operations" | "delivery" | "accounts" | "maintenance";

// Resolve the queue from the trusted binding, never from a message body.
const bindings = {
  operations: "SCHEDULED_OPERATIONS_QUEUE", delivery: "SCHEDULED_DELIVERY_QUEUE",
  accounts: "SCHEDULED_ACCOUNTS_QUEUE", maintenance: "SCHEDULED_MAINTENANCE_QUEUE",
} as const;
const laneByTask = {
  "standing-recovery": "operations", "royal-mail-dispatch": "operations", "royal-mail-bookings": "operations",
  "royal-mail-tracking": "operations", "bike-courier": "operations",
  "wholesale-slack": "delivery", "dispatch-emails": "delivery", "staff-emails": "delivery",
  "diary-reminders": "delivery", "holiday-reminders": "delivery", "weekly-summaries": "delivery", "crm-delivery": "delivery",
  "receipt-wake": "accounts", "automatic-invoices": "accounts", "invoice-batches": "accounts", "quickbooks-payments": "accounts",
  "quickbooks-history": "maintenance", "quickbooks-history-wake": "maintenance", "insights": "maintenance",
  "crm-sync": "maintenance", "crm-triggers": "maintenance", "checkout-diagnostics-retention": "maintenance",
  "backup": "maintenance", "tracking-retention": "maintenance", "history-retention": "maintenance", "payment-retention": "maintenance",
} as const satisfies Record<ScheduledJobId, Lane>;
const lanes = Object.keys(bindings) as Lane[];
const minute = 60_000;
// Higher than the scheduled and queue handler wall-clock limit. A crashed scan
// cannot run concurrently with a recovery attempt in a new isolate.
const leaseMs = 16 * minute;
const maxDelay = 30 * minute;

// CRM refresh and automation must share the same invocation and refresh result.
const group = (id: ScheduledJobId) => id === "crm-triggers" ? "crm-sync" : id;

export function scheduledQueueLane(name: string): Lane | undefined {
  return lanes.find(lane => name === "strangers-scheduled-" + lane);
}

async function stage(env: Env, tick: Tick, tasks: JobTask[]): Promise<Wake[]> {
  const ids = [...new Set(tasks.map(([id]) => group(id)))];
  const now = Date.now();
  // Commit before sending. Only a newer slot can replace a prior intent.
  // Updating the pending slot leaves the current owner's lease untouched.
  const pending = await env.DB.prepare(`INSERT INTO scheduled_work (id,cron,slot,issued_at)
    SELECT value,?1,?2,?3 FROM json_each(?4) WHERE value IS NOT NULL
    ON CONFLICT(id) DO UPDATE SET slot=excluded.slot,cron=excluded.cron,issued_at=excluded.issued_at
      WHERE excluded.slot>slot RETURNING id,slot,cron`)
    .bind(tick.cron, tick.scheduledTime, now, JSON.stringify(ids)).all<Wake>();
  if (tick.cron !== "*/5 * * * *") return pending.results;

  // Recover an interrupted publish, including less frequent nightly/weekly
  // wakes. The table has a fixed upper bound of one row per job group.
  const missed = await env.DB.prepare(`SELECT id,slot,cron FROM scheduled_work
    WHERE started_slot<slot AND lease_until<=?1 AND issued_at BETWEEN ?2 AND ?3`)
    .bind(now, now - maxDelay, now - 2 * minute).all<Wake>();
  return [...pending.results, ...missed.results];
}

async function execute(env: Env, wake: Wake, factory: TaskFactory, report: Report) {
  const owner = crypto.randomUUID();
  const now = Date.now();
  // A delayed message may collect a newer pending slot after two minutes.
  // Always run the current trusted database slot. Never replay a started job.
  const claim = await env.DB.prepare(`UPDATE scheduled_work SET started_slot=slot,owner=?1,lease_until=?2
    WHERE id=?3 AND cron=?4 AND (slot=?5 OR (slot>?5 AND issued_at<=?8))
      AND started_slot<slot AND lease_until<=?6 AND issued_at>=?7 RETURNING id,cron,slot`)
    .bind(owner, now + leaseMs, wake.id, wake.cron, wake.slot, now, now - maxDelay, now - 2 * minute)
    .all<Wake>();
  const latest = claim.results[0];
  if (!latest) return;
  const { cron, slot } = latest;
  const work = factory(env, { cron, scheduledTime: slot }).filter(([id]) => latest.id === group(id));
  const release = env.DB.prepare("UPDATE scheduled_work SET owner=NULL,lease_until=0 WHERE owner=?").bind(owner);
  // Recompute enabled jobs with current settings even after a delayed wake-up.
  if (!work.length) {
    await release.run();
    return;
  }
  const failures: Promise<void>[] = [];
  try {
    await runScheduledTasks(env, slot, work, (id, error) => {
      failures.push(report(env, id, error, cron === "*/5 * * * *"));
    }, Date.now, { sequential: true, release });
  } finally {
    await Promise.all(failures);
  }
}

async function dispatch(env: Env, lane: Lane, wakes: Wake[], factory: TaskFactory, report: Report) {
  if (!wakes.length) return;
  const queue = env[bindings[lane]];
  if (queue) {
    try {
      // One consumer invocation per group with its own subrequest budget.
      // Spread maintenance traffic away from the interactive shift boundary.
      await queue.sendBatch(wakes.map((scheduled, i) => ({
        body: { scheduled }, delaySeconds: lane === "maintenance" ? 10 + i * 5 : i * 2,
      })));
      return;
    } catch {
      console.warn("Scheduled queue wake failed, checking durable work", lane);
    }
  }
  // Claim immediately before each group. A stopped worker leaves later
  // groups recoverable by the maintenance scan, including a nightly backup.
  let failure: unknown;
  for (const wake of wakes) {
    try { await execute(env, wake, factory, report); }
    catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
}

export async function runScheduledWork(env: Env, tick: Tick, factory: TaskFactory, report: Report) {
  const tasks = factory(env, tick);
  if (!tasks.length) return;
  const wakes = await stage(env, tick, tasks);
  const results = await Promise.allSettled(lanes.map(lane =>
    dispatch(env, lane, wakes.filter(w => laneByTask[w.id] === lane), factory, report)));
  // Wait for all the independent lanes even when a claim or evidence write fails.
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export async function deliverScheduledWork(batch: MessageBatch<IntegrationSignal>, env: Env, factory: TaskFactory, report: Report) {
  const lane = scheduledQueueLane(batch.queue);
  if (!lane) throw new Error("Unknown scheduler queue");
  for (const message of batch.messages) {
    const wake = message.body?.scheduled;
    if (!wake || !Object.hasOwn(laneByTask, wake.id) || laneByTask[wake.id] !== lane ||
        typeof wake.cron !== "string" || !Number.isSafeInteger(wake.slot)) {
      console.error("Invalid scheduled wake", lane);
      message.ack();
      continue;
    }
    try {
      await execute(env, wake, factory, report);
      message.ack();
    } catch {
      console.error("Scheduled claim or outcome unavailable", lane);
      message.retry({ delaySeconds: 15 * 2 ** Math.min(3, Math.max(0, (message.attempts || 1) - 1)) });
    }
  }
}
