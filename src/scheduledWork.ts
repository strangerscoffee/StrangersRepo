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
const directLanes = ["operations", "delivery", "accounts", "maintenance"] as const;
type DirectLane = typeof directLanes[number];
type Lane = keyof typeof bindings;

// Resolve the queue from the trusted binding, never from a message body.
const bindings = {
  operations: "SCHEDULED_OPERATIONS_QUEUE", delivery: "SCHEDULED_DELIVERY_QUEUE",
  accounts: "SCHEDULED_ACCOUNTS_QUEUE", maintenance: "SCHEDULED_MAINTENANCE_QUEUE",
  quickbooks: "SCHEDULED_QUICKBOOKS_QUEUE", "royal-mail": "SCHEDULED_ROYAL_MAIL_QUEUE",
  reporting: "SCHEDULED_REPORTING_QUEUE",
} as const;
const laneByTask = {
  "standing-recovery": "operations", "royal-mail-dispatch": "operations", "royal-mail-bookings": "operations",
  "royal-mail-tracking": "operations", "bike-courier": "operations", "email-orders": "operations",
  "wholesale-slack": "delivery", "dispatch-emails": "delivery", "staff-emails": "delivery",
  "diary-reminders": "delivery", "holiday-reminders": "delivery", "weekly-summaries": "delivery", "crm-delivery": "delivery",
  "receipt-wake": "accounts", "automatic-invoices": "accounts", "invoice-batches": "accounts", "quickbooks-payments": "accounts",
  "quickbooks-history": "maintenance", "shop-sales": "maintenance", "quickbooks-history-wake": "maintenance", "insights": "maintenance",
  "crm-sync": "maintenance", "crm-triggers": "maintenance", "checkout-diagnostics-retention": "maintenance",
  "backup": "maintenance", "tracking-retention": "maintenance", "history-retention": "maintenance", "payment-retention": "maintenance",
} as const satisfies Record<ScheduledJobId, DirectLane>;
// A scan has one destination per tick. Optional provider queues split long
// reads from invoicing, standing orders and backups. Direct fallback still
// runs in the original four groups even during a full queue outage.
const providerLane: Partial<Record<ScheduledJobId, Lane>> = {
  "receipt-wake": "quickbooks", "quickbooks-payments": "quickbooks",
  "quickbooks-history": "quickbooks", "quickbooks-history-wake": "quickbooks",
  "royal-mail-dispatch": "royal-mail", "royal-mail-bookings": "royal-mail", "royal-mail-tracking": "royal-mail",
  "insights": "reporting", "crm-sync": "reporting",
};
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

async function stage(env: Env, tick: Tick, tasks: JobTask[]) {
  const ids = [...new Set(tasks.map(([id]) => group(id)))];
  const now = Date.now();
  // Commit before sending. Only a newer slot can replace a prior intent.
  // Updating the pending slot leaves the current owner's lease untouched.
  const stageSlots = env.DB.prepare(`INSERT INTO scheduled_work (id,cron,slot,issued_at)
    SELECT value,?1,?2,?3 FROM json_each(?4) WHERE value IS NOT NULL
    ON CONFLICT(id) DO UPDATE SET slot=excluded.slot,cron=excluded.cron,issued_at=excluded.issued_at
      WHERE excluded.slot>slot RETURNING id,slot,cron`)
    .bind(tick.cron, tick.scheduledTime, now, JSON.stringify(ids));
  const recover = new Set<ScheduledJobId>();
  if (tick.cron !== "*/5 * * * *") return { wakes: (await stageSlots.all<Wake>()).results, recover };

  // Read missed work BEFORE replacing recurring slots, in the same D1
  // transaction. A queue that accepts messages but stops consuming must
  // not erase its own backlog on every tick. Recover only the latest slot.
  const missedSlots = env.DB.prepare(`SELECT id,slot,cron FROM scheduled_work
    WHERE started_slot<slot AND lease_until<=?1 AND issued_at BETWEEN ?2 AND ?3`)
    .bind(now, now - maxDelay, now - 2 * minute);
  const [missed, pending] = await env.DB.batch<Wake>([missedSlots, stageSlots]);
  const byId = new Map<ScheduledJobId, Wake>();
  for (const wake of missed.results) {
    recover.add(wake.id);
    byId.set(wake.id, wake);
  }
  for (const wake of pending.results) byId.set(wake.id, wake);
  return { wakes: [...byId.values()], recover };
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

async function dispatch(env: Env, lane: DirectLane, wakes: Wake[], recover: Set<ScheduledJobId>, factory: TaskFactory, report: Report) {
  const outgoing = new Map<Lane, Wake[]>();
  const direct: Wake[] = [];
  for (const wake of wakes) {
    const provider = providerLane[wake.id];
    const target = provider && env[bindings[provider]] ? provider : lane;
    if (recover.has(wake.id) || !env[bindings[target]]) {
      if (recover.has(wake.id)) console.warn("Recovering unclaimed scheduled work", target, wake.id);
      direct.push(wake);
      continue;
    }
    const batch = outgoing.get(target) ?? [];
    batch.push(wake);
    outgoing.set(target, batch);
  }
  await Promise.all([...outgoing].map(async ([target, batch]) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      // One consumer invocation per group with its own subrequest budget.
      // Spread maintenance traffic away from the interactive shift boundary.
      const publish = env[bindings[target]]!.sendBatch(batch.map((scheduled, i) => ({
        body: { scheduled }, delaySeconds: lane === "maintenance" ? 10 + i * 5 : i * 2,
      })));
      // A stalled acknowledgement must leave time for the same D1 claim
      // as an explicit rejection. A late delivery cannot replay that claim.
      await Promise.race([publish, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Scheduled publish timeout")), 5000);
      })]);
    } catch {
      console.warn("Scheduled queue wake failed, checking durable work", target);
      direct.push(...batch);
    } finally { clearTimeout(timer); }
  }));
  // Claim immediately before each group. A stopped worker leaves later
  // groups recoverable by the maintenance scan, including a nightly backup.
  let failure: unknown;
  for (const wake of direct) {
    try { await execute(env, wake, factory, report); }
    catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
}

export async function runScheduledWork(env: Env, tick: Tick, factory: TaskFactory, report: Report) {
  const tasks = factory(env, tick);
  if (!tasks.length && tick.cron !== "*/5 * * * *") return;
  const { wakes, recover } = await stage(env, tick, tasks);
  const results = await Promise.allSettled(directLanes.map(lane =>
    dispatch(env, lane, wakes.filter(w => laneByTask[w.id] === lane), recover, factory, report)));
  // Wait for all the independent lanes even when a claim or evidence write fails.
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export async function deliverScheduledWork(batch: MessageBatch<IntegrationSignal>, env: Env, factory: TaskFactory, report: Report) {
  const lane = scheduledQueueLane(batch.queue);
  if (!lane) throw new Error("Unknown scheduler queue");
  for (const message of batch.messages) {
    const wake = message.body?.scheduled;
    // Accept a draining original queue during cutover. Both paths use the
    // same database claim. No message may cross into another job's queue.
    if (!wake || typeof wake.id !== "string" || !Object.hasOwn(laneByTask, wake.id) || group(wake.id) !== wake.id ||
        (laneByTask[wake.id] !== lane && providerLane[wake.id] !== lane) ||
        typeof wake.cron !== "string" || !Number.isSafeInteger(wake.slot) || wake.slot < 0) {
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
