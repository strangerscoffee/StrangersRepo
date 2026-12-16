import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const drill = fileURLToPath(new URL("../scripts/rehearse-platform-recovery.mjs", import.meta.url));

function run(t, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "synthetic-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // No borrowed provider settings or configuration from a developer's workspace.
  const result = spawnSync(process.execPath, [drill, ...args], {
    cwd: dir, timeout: 120_000, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, WRANGLER_SEND_METRICS: "false" },
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-session|fixture-destination|fixture-without-provider-access|sfbb_session=/);
  assert.deepEqual(readdirSync(dir).filter(file => file.startsWith("strangers-recovery-")), []);
  return result;
}

test("recovery accepts no external restore targets", t => {
  const result = run(t, "--remote", "forbidden-input");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /forbidden-input/);
  assert.match(result.stderr, /"decision":"recovery-blocked","phase":"arguments"/);
});

test("a restored workspace rejects old access, duplicate orders and scheduled replays", t => {
  const result = run(t);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.decision, "local-recovery-verified");
  assert.equal(report.productionReadiness, "requires-separate-evidence");
  assert.ok(report.schemaVersion >= 122);
  assert.ok(report.snapshotFiles >= report.sqliteDatabases && report.sqliteDatabases > 0);
  assert.deepEqual(report.restoredStores, ["main-d1", "files-kv", "publication-r2", "editor-durable-object", "crm-receipt-durable-object"]);
  assert.equal(report.staffAccessInvalidated, true);
  assert.equal(report.orderReplayBlocked, true);
  assert.equal(report.crmFactsReconciled, true);
  assert.equal(report.retailIdentityPreserved, true);
  assert.equal(report.scheduledReplays, 0);
  assert.equal(report.restoredProviderSubmissions, 0);
});
