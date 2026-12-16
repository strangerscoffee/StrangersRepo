import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { jobs, scheduledJobHealthSchema } from "../src/scheduledJobHealth.ts";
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
      all() { return { results: db.prepare(sql).all(...args).map(row => ({ ...row })) }; },
      run() { return db.prepare(sql).run(...args); },
    };
  }
  const env = { DB: { prepare, async batch(statements) {
    db.exec("BEGIN");
    try {
      const results = statements.map(statement => statement.all());
      db.exec("COMMIT");
      return results;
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

test("each scheduled job has one owner when provider queues are split, including the CRM pair", async t => {
  t.mock.method(console, "error", () => {});
  const split = { STRANGERS_SCHEDULED_PROVIDER_QUEUES: "1" };
  assert.throws(() => configureIntegrationBindings({}, split), /require STRANGERS_SCHEDULED_QUEUES=1/);
  const config = {};
  configureIntegrationBindings(config, { ...split, STRANGERS_SCHEDULED_QUEUES: "1", STRANGERS_ENABLE_QUEUES: "1" });
  const received = [], completed = [];
  const { env, issue, receive } = fixture(t, () => Object.keys(jobs).map(id => [id, async () => completed.push(id)]));
  for (const { binding, queue } of config.queues.producers) {
    const lane = scheduledQueueLane(queue);
    if (!lane) continue;
    const consumers = config.queues.consumers.filter(c => c.queue === queue);
    assert.equal(consumers.length, 1);
    assert.equal(consumers[0].max_batch_size, 1);
    assert.equal(consumers[0].max_concurrency, 1);
    env[binding] = { sendBatch: async batch => received.push(...batch.map(({ body }) => ({ lane, body }))) };
  }
  await issue();
  assert.deepEqual(completed, []);
  const assigned = lane => received.filter(m => m.lane === lane).map(m => m.body.scheduled.id).sort();
  assert.equal(new Set(received.map(m => m.lane)).size, 7);
  assert.deepEqual(assigned("quickbooks"), ["quickbooks-history", "quickbooks-history-wake", "quickbooks-payments", "receipt-wake"]);
  assert.deepEqual(assigned("royal-mail"), ["royal-mail-bookings", "royal-mail-dispatch", "royal-mail-tracking"]);
  assert.deepEqual(assigned("reporting"), ["crm-sync", "insights"]);
  assert.deepEqual(assigned("accounts"), ["automatic-invoices", "invoice-batches"]);
  assert.equal(received.length, Object.keys(jobs).length - 1);
  const payment = received.find(m => m.body.scheduled.id === "quickbooks-payments").body;
  await receive("royal-mail", payment);
  await receive("reporting", payment);
  await receive("quickbooks", { scheduled: { ...payment.scheduled, id: ["quickbooks-payments"] } });
  assert.deepEqual(completed, []);
  // A draining legacy consumer and its replacement share the same claim.
  await Promise.all([receive("accounts", payment), ...received.map(({ lane, body }) => receive(lane, body))]);
  assert.ok(completed.indexOf("crm-sync") < completed.indexOf("crm-triggers"));
  assert.deepEqual(completed.sort(), Object.keys(jobs).sort());
});

test("an accepting but silent queue cannot hide missed scans by overwriting every five-minute slot", async t => {
  t.mock.method(console, "warn", () => {});
  const sent = [], checked = [];
  const { db, env, issue, receive } = fixture(t, (_, when) => [
    ["quickbooks-payments", async () => checked.push(when.scheduledTime)],
  ]);
  env.SCHEDULED_QUICKBOOKS_QUEUE = { sendBatch: async batch => sent.push(...batch) };
  await issue(tick(1));
  db.exec("UPDATE scheduled_work SET issued_at=issued_at-300000");
  await Promise.all([issue(tick(2)), issue(tick(2))]);
  assert.deepEqual(checked, [tick(2).scheduledTime]);
  assert.equal(sent.length, 1);
  await receive("quickbooks", sent[0].body);
  await issue(tick(3));
  assert.equal(sent.length, 2);
  await receive("quickbooks", sent[1].body);
  assert.deepEqual(checked, [tick(2).scheduledTime, tick(3).scheduledTime]);
});

test("a stalled queue acknowledgement falls back after five seconds and late delivery is harmless", async t => {
  t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const published = Promise.withResolvers(), held = Promise.withResolvers();
  let calls = 0;
  const { env, issue, receive } = fixture(t, () => [["royal-mail-dispatch", async () => calls++]]);
  env.SCHEDULED_ROYAL_MAIL_QUEUE = { sendBatch: async ([message]) => {
    published.resolve(message.body);
    await held.promise;
  } };
  const running = issue();
  const signal = await published.promise;
  t.mock.timers.tick(4999);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await running;
  assert.equal(calls, 1);
  held.resolve();
  assert.deepEqual(await receive("royal-mail", signal), ["ack"]);
  assert.equal(calls, 1);
});

test("missed scheduled wakes respect expiry, an active lease and current configuration", async t => {
  t.mock.method(console, "warn", () => {});
  let enabled = true;
  const ran = [];
  const { db, env, issue } = fixture(t, (_, when) => when.cron === tick().cron ? [] : [
    ["backup", async () => ran.push("backup")], ["tracking-retention", async () => ran.push("tracking-retention")],
    ...(enabled ? [["history-retention", async () => ran.push("history-retention")]] : []),
    ["payment-retention", async () => ran.push("payment-retention")],
  ]);
  env.SCHEDULED_MAINTENANCE_QUEUE = { sendBatch: async () => {} };
  await issue(tick(1, "17 3 * * *"));
  db.exec(`UPDATE scheduled_work SET issued_at=issued_at-180000;
           UPDATE scheduled_work SET issued_at=issued_at-1800000 WHERE id='tracking-retention';
           UPDATE scheduled_work SET lease_until=issued_at+900000,owner='older' WHERE id='payment-retention'`);
  enabled = false;
  await issue(tick(2));
  assert.deepEqual(ran, ["backup"]);
  assert.equal(db.prepare("SELECT owner FROM scheduled_work WHERE id='payment-retention'").get().owner, "older");
  assert.equal(db.prepare("SELECT owner FROM scheduled_work WHERE id='history-retention'").get().owner, null);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM scheduled_job_health").get().n, 1);
});

test("a transient D1 outcome failure retries evidence only, even if a later lease is active", async t => {
  for (const committed of [false, true]) {
    const sent = [];
    let calls = 0, writes = 0;
    const { env, db, issue, receive } = fixture(t, () => [["royal-mail-bookings", async () => calls++]]);
    env.SCHEDULED_ROYAL_MAIL_QUEUE = { sendBatch: async ([message]) => sent.push(message.body) };
    await issue();
    const batch = env.DB.batch;
    env.DB.batch = async statements => {
      if (++writes !== 1) return batch(statements);
      if (committed) {
        await batch(statements);
        db.exec("UPDATE scheduled_work SET slot=slot+300000,started_slot=slot+300000,owner='new',lease_until=issued_at+1200000");
      }
      throw Error("D1_ERROR: internal, network connection lost");
    };
    assert.deepEqual(await receive("royal-mail", sent[0]), ["ack"]);
    assert.equal(calls, 1);
    assert.equal(writes, 2);
    assert.equal(db.prepare("SELECT status FROM scheduled_job_health").get().status, "success");
    assert.equal(db.prepare("SELECT owner FROM scheduled_work").get().owner, committed ? "new" : null);
  }
});

test("an overloaded D1 receives no immediate outcome retry and a queue retry never repeats the provider", async t => {
  t.mock.method(console, "error", () => {});
  let sent, calls = 0, writes = 0;
  const { env, issue, receive } = fixture(t, () => [["receipt-wake", async () => calls++]]);
  env.SCHEDULED_QUICKBOOKS_QUEUE = { sendBatch: async ([message]) => { sent = message.body; } };
  await issue();
  env.DB.batch = async () => {
    writes++;
    throw Error("D1_ERROR: internal", { cause: Error("D1 DB is overloaded") });
  };
  assert.deepEqual(await receive("quickbooks", sent), [15]);
  assert.deepEqual(await receive("quickbooks", sent, 2), ["ack"]);
  assert.equal(writes, 1);
  assert.equal(calls, 1);
});
