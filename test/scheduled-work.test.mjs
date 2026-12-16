import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { scheduledJobHealthSchema } from "../src/scheduledJobHealth.ts";
import { deliverScheduledWork, runScheduledWork, scheduledQueueLane, scheduledWorkSchema } from "../src/scheduledWork.ts";
import { configureIntegrationBindings } from "../scripts/provider-worker-bindings.mjs";

const minute = 60_000;
const tick = (at = 1, cron = "*/5 * * * *") => ({ cron, scheduledTime: at * 5 * minute });
const unexpected = async () => assert.fail("Unexpected task failure");

function fixture(t, tasks) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(scheduledJobHealthSchema);
  db.exec(scheduledWorkSchema);
  function prepare(sql, args = []) {
    return {
      bind: (...values) => prepare(sql, values),
      async all() { return { results: db.prepare(sql).all(...args).map(row => ({ ...row })) }; },
      run() { return db.prepare(sql).run(...args); },
    };
  }
  const env = { DB: { prepare, async batch(statements) {
    db.exec("BEGIN");
    try {
      for (const statement of statements) statement.run();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } } };
  const issue = (when = tick(), report = unexpected) => runScheduledWork(env, when, tasks, report);
  async function receive(queue, body, attempts = 1) {
    const result = [];
    await deliverScheduledWork({ queue: "strangers-scheduled-" + queue,
      messages: [{ attempts, body, ack: () => result.push("ack"), retry: opts => result.push(opts.delaySeconds) }],
    }, env, tasks, unexpected);
    return result;
  }
  return { db, env, issue, receive };
}

test("scheduled queues activate separately and keep delivery, operations, accounting and maintenance independent", () => {
  for (const integration of ["0", "1"]) {
    const config = {};
    configureIntegrationBindings(config, { STRANGERS_ENABLE_QUEUES: integration, STRANGERS_SCHEDULED_QUEUES: "1" });
    const { producers, consumers } = config.queues;
    assert.equal(consumers.length, integration === "1" ? 7 : 4);
    for (const lane of ["operations", "accounts", "delivery", "maintenance"]) {
      const name = "strangers-scheduled-" + lane;
      assert.equal(scheduledQueueLane(name), lane);
      assert.equal(producers.find(p => p.queue === name).binding, "SCHEDULED_" + lane.toUpperCase() + "_QUEUE");
      const consumer = consumers.find(c => c.queue === name);
      assert.equal(consumer.max_retries, 3);
      assert.equal(consumer.max_concurrency, 1);
      assert.equal(consumer.max_batch_size, 1);
      assert.equal(consumer.dead_letter_queue, "strangers-integration-recovery");
    }
    assert.equal(scheduledQueueLane("strangers-quickbooks"), undefined);
  }
});

test("a stalled lane cannot block other providers, overlapping ticks or CRM sequencing", async t => {
  const blocked = Promise.withResolvers();
  const started = Promise.withResolvers();
  const completed = [];
  const reports = [];
  const work = id => [id, async () => completed.push(id)];
  const { issue, db } = fixture(t, () => [
    ["dispatch-emails", async () => { started.resolve(); await blocked.promise; throw Error("private mail trace"); }],
    work("staff-emails"), work("quickbooks-payments"), work("royal-mail-bookings"), work("crm-sync"), work("crm-triggers"),
  ]);
  const first = issue(tick(2), async (env, id) => reports.push(id));
  await started.promise;
  try {
    await issue(tick(2));
    await issue(tick(1));
    assert.deepEqual(completed.slice().sort(), ["crm-sync", "crm-triggers", "quickbooks-payments", "royal-mail-bookings"]);
    assert.ok(completed.indexOf("crm-sync") < completed.indexOf("crm-triggers"));
    assert.equal(db.prepare("SELECT count(*) n FROM scheduled_job_health").get().n, 4);
  } finally {
    blocked.resolve();
    await first;
  }
  assert.deepEqual(reports, ["dispatch-emails"]);
  assert.equal(completed.at(-1), "staff-emails");
  assert.equal(db.prepare("SELECT status FROM scheduled_job_health WHERE id='dispatch-emails'").get().status, "failure");
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM scheduled_work").all()), /private mail trace/);
});

test("superseded, duplicate, forged and misrouted wakes cannot launch stale scans", async t => {
  t.mock.method(console, "error", () => {});
  const messages = [], seen = [];
  const { issue, receive, env, db } = fixture(t, (_, slot) => [
    ["receipt-wake", async () => seen.push(slot.scheduledTime)],
  ]);
  env.SCHEDULED_ACCOUNTS_QUEUE = { async sendBatch(batch) { messages.push(...batch); } };
  await issue(tick(1));
  await issue(tick(2));
  await issue(tick(2));
  assert.equal(messages.length, 2);
  assert.equal(seen.length, 0);
  const [old, current] = messages.map(m => m.body);
  assert.deepEqual(current, { scheduled: { id: "receipt-wake", slot: tick(2).scheduledTime, cron: tick().cron } });
  await receive("accounts", old);
  await receive("accounts", { scheduled: { ...current.scheduled, cron: "17 3 * * *" } });
  await receive("accounts", { scheduled: { ...current.scheduled, slot: 99999 } });
  await receive("operations", current);
  await receive("accounts", { key: "auto:source" });
  assert.equal(seen.length, 0);
  await Promise.all(Array.from({ length: 10 }, () => receive("accounts", current)));
  assert.deepEqual(seen, [tick(2).scheduledTime]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scheduled_work").get().n, 1);
});

test("an ambiguous publish falls back safely and a delayed duplicate cannot retry the provider", async t => {
  t.mock.method(console, "warn", () => {});
  let incoming, runs = 0;
  const { issue, receive, env } = fixture(t, () => [["dispatch-emails", async () => runs++]]);
  env.SCHEDULED_DELIVERY_QUEUE = { async sendBatch([message]) { incoming = message.body; throw Error("lost publish receipt"); } };
  await issue();
  assert.equal(runs, 1);
  assert.deepEqual(await receive("delivery", incoming), ["ack"]);
  assert.equal(runs, 1);
});

test("expired leases unblock only a newer scan after health storage fails", async t => {
  t.mock.method(console, "error", () => {});
  const messages = [];
  let runs = 0;
  const { issue, receive, env, db } = fixture(t, () => [["automatic-invoices", async () => runs++]]);
  env.SCHEDULED_ACCOUNTS_QUEUE = { async sendBatch([message]) { messages.push(message.body); } };
  await issue(tick(1));
  const batch = env.DB.batch;
  env.DB.batch = async () => { throw Error("lost health write"); };
  assert.deepEqual(await receive("accounts", messages[0]), [15]);
  env.DB.batch = batch;
  await issue(tick(2));
  await receive("accounts", messages[1]);
  assert.equal(runs, 1);
  db.exec("UPDATE scheduled_work SET lease_until=0");
  await receive("accounts", messages[0]);
  assert.equal(runs, 1);
  await receive("accounts", messages[1]);
  assert.equal(runs, 2);
  assert.equal(db.prepare("SELECT slot FROM scheduled_job_health").get().slot, tick(2).scheduledTime);
});

test("the five-minute tick recovers a lost nightly publish under its original slot", async t => {
  let backups = 0;
  const { issue, env, db } = fixture(t, (_, when) => when.cron === tick().cron
    ? [["receipt-wake", async () => false]]
    : [["backup", async () => backups++]]);
  env.SCHEDULED_MAINTENANCE_QUEUE = { async sendBatch() {} };
  await issue(tick(1, "17 3 * * *"));
  db.exec("UPDATE scheduled_work SET issued_at=issued_at-180000");
  delete env.SCHEDULED_MAINTENANCE_QUEUE;
  await issue(tick(2));
  await issue(tick(3));
  assert.equal(backups, 1);
  assert.equal(db.prepare("SELECT slot FROM scheduled_job_health WHERE id='backup'").get().slot, tick(1).scheduledTime);
});

test("an earlier stall leaves later scans unclaimed and recoverable", async t => {
  const block = Promise.withResolvers(), entered = Promise.withResolvers();
  const { issue, db } = fixture(t, () => [
    ["tracking-retention", async () => { entered.resolve(); await block.promise; }],
    ["backup", async () => true],
  ]);
  const first = issue(tick(1, "17 3 * * *"));
  await entered.promise;
  try {
    const pending = db.prepare("SELECT started_slot,owner FROM scheduled_work WHERE id='backup'").get();
    assert.equal(pending.started_slot, -1);
    assert.equal(pending.owner, null);
  } finally { block.resolve(); await first; }
  assert.equal(db.prepare("SELECT status FROM scheduled_job_health WHERE id='backup'").get().status, "success");
});

test("a queue delayed beyond a cron period runs the latest durable slot once", async t => {
  const messages = [], scanned = [];
  const { issue, receive, env, db } = fixture(t, (_, tick) => [
    ["receipt-wake", async () => scanned.push(tick.scheduledTime)],
  ]);
  env.SCHEDULED_ACCOUNTS_QUEUE = { async sendBatch(batch) { messages.push(...batch); } };
  await issue(tick(1));
  await issue(tick(2));
  db.exec("UPDATE scheduled_work SET issued_at=issued_at-121000");
  await receive("accounts", messages[0].body);
  assert.deepEqual(scanned, [tick(2).scheduledTime]);
  await receive("accounts", messages[1].body);
  assert.deepEqual(scanned, [tick(2).scheduledTime]);
});
