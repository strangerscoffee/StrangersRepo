import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { recordScheduledRuns, runScheduledTasks, scheduledJobChecks, scheduledJobHealthSchema } from "../src/scheduledJobHealth.ts";

const minute = 60_000;
const now = Date.parse("2026-12-14T10:00:00Z");

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(scheduledJobHealthSchema);
  db.exec(`CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER); INSERT INTO schema_migrations VALUES (111,${now});`);
  let writes = 0;
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      async run() { writes++; db.prepare(sql).run(...args); },
      async all() { return { results: db.prepare(sql).all(...args) }; },
    };
  }
  const env = { DB: { prepare: statement } };
  return {
    env, writes: () => writes,
    async read(at = now) { return Object.fromEntries((await scheduledJobChecks(env, at)).map(job => [job.id, job])); },
  };
}

test("Cron records each settled job with one write and keeps failure details out of health evidence", async t => {
  const { env, writes, read } = fixture(t);
  const failed = new Error("Private provider trace");
  const failures = [];
  await runScheduledTasks(env, now - minute, [
    ["standing-recovery", async () => {}],
    ["dispatch-emails", async () => { throw failed; }],
    ["crm-delivery", async () => false],
  ], (id, error) => failures.push([id, error]), () => now);
  assert.equal(writes(), 1);
  assert.deepEqual(failures, [["dispatch-emails", failed]]);
  const evidence = await read();
  assert.equal(evidence["standing-recovery"].lastSuccess, now);
  assert.equal(evidence["standing-recovery"].state, "current");
  assert.equal(evidence["dispatch-emails"].lastFailure, now);
  assert.equal(evidence["dispatch-emails"].lastSuccess, null);
  assert.equal(evidence["dispatch-emails"].state, "attention");
  assert.equal(evidence["crm-delivery"].state, "skipped");
  assert.equal(evidence["crm-delivery"].lastSuccess, null);
  assert.equal(evidence.backup.state, "missing");
  assert.equal(evidence["royal-mail-tracking"], undefined);
  assert.doesNotMatch(JSON.stringify(evidence), /Private provider trace/);
  const stale = await read(now + 20 * minute);
  assert.equal(stale["standing-recovery"].state, "stale");
  assert.equal(stale["crm-delivery"].state, "stale");
  assert.equal((await read(now + 21 * minute))["invoice-batches"].state, "overdue");
});

test("a delayed older run retains history without overriding the latest scheduled outcome", async t => {
  const { env, read } = fixture(t);
  const id = "invoice-batches";
  await recordScheduledRuns(env, now, [{ id, status: "failure", at: now + 50 }]);
  await recordScheduledRuns(env, now - 5 * minute, [{ id, status: "success", at: now + 60 }]);
  const failed = (await read(now + 65))[id];
  assert.equal(failed.state, "attention");
  assert.equal(failed.lastSuccess, now + 60);
  assert.equal(failed.lastFailure, now + 50);
  assert.equal(failed.scheduledAt, now);
  await recordScheduledRuns(env, now + 5 * minute, [{ id, status: "success", at: now + 5 * minute + 50 }]);
  const recovered = (await read(now + 6 * minute))[id];
  assert.equal(recovered.state, "current");
  assert.equal(recovered.lastFailure, now + 50);
  assert.equal(recovered.lastSuccess, now + 5 * minute + 50);
});

test("tracking job health includes a private reader without a local browser", async t => {
  const { env, read } = fixture(t);
  env.ROYAL_MAIL_TRACKING_READ = {};
  assert.equal((await read())["royal-mail-tracking"], undefined);
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING = "yes";
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE = "busy";
  assert.equal((await read())["royal-mail-tracking"].state, "missing");
  assert.equal((await read(now + 21 * minute))["royal-mail-tracking"].state, "overdue");
});
