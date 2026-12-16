import test from "node:test";
import assert from "node:assert/strict";
import { measureWorkspace, workspaceMeasurement } from "../src/platform/workspaceMetrics.ts";

test("workspace metrics cannot export private request fields or interrupt an order", () => {
  const points = [];
  const dataset = { writeDataPoint: point => points.push(point) };
  const req = new Request("https://unit.test/api/staff-orders/orders?q=secret&customer=123", {
    headers: { cookie: "secret", "x-sc-order-revision": "secret" },
  });
  const path = new URL(req.url).pathname;
  const res = new Response("secret", { headers: { "x-sc-order-revision": "secret" } });
  measureWorkspace(dataset, req, path)(res, true);
  assert.equal(res.bodyUsed, false);
  assert.deepEqual(points[0].indexes, ["packing-queue"]);
  assert.deepEqual(points[0].blobs, ["read", "unchanged"]);
  assert.deepEqual(points[0].doubles.slice(1), [200, 1]);
  assert.doesNotMatch(JSON.stringify(points), /secret|customer/);
  assert.equal(measureWorkspace(dataset, req, "/api/auth/transfer/issue"), undefined);
  assert.equal(measureWorkspace(undefined, req, path), undefined);
  assert.equal(workspaceMeasurement({ get WORKSPACE_METRICS() { throw Error("offline"); } }, req, path), undefined);
  assert.equal(workspaceMeasurement({ WORKSPACE_METRICS: dataset }, req, path).staffProof, undefined);
  const down = { writeDataPoint: () => { throw new Error("offline"); } };
  assert.doesNotThrow(() => measureWorkspace(down, req, path)(res, false));
});

test("authority rollout controls are opt-in and never change unrelated bindings", async () => {
  const { configureWorkspaceBindings } = await import("../scripts/workspace-bindings.mjs");
  const config = { vars: { ADMIN_HOST: "example.test" } };
  const untouched = structuredClone(config);
  configureWorkspaceBindings(config, {});
  assert.deepEqual(config, untouched);
  for (const env of [{ STRANGERS_STAFF_HOST_SESSIONS: "on" }, { STRANGERS_WORKSPACE_METRICS: "wrong-name" },
    { STRANGERS_WORKSPACE_READ_MODE: "off" }]) assert.throws(() => configureWorkspaceBindings(config, env));
  const env = { STRANGERS_WORKSPACE_READ_MODE: "direct", STRANGERS_WORKSPACE_METRICS: "shift_lab" };
  configureWorkspaceBindings(config, env);
  configureWorkspaceBindings(config, env);
  assert.deepEqual(config.vars, { ADMIN_HOST: "example.test", WORKSPACE_READ_MODE: "direct" });
  assert.deepEqual(config.analytics_engine_datasets, [{ binding: "WORKSPACE_METRICS", dataset: "shift_lab" }]);
});

test("only successful same-site staff proofs enable a bounded browser sample, independent of user data", async () => {
  const { workspaceBrowser } = await import("../src/platform/workspaceBrowser.ts");
  const points = [];
  const accepted = "1.250.63.5.8.2.1.0";
  function send({ sample = accepted, headers, method = "GET", surface = "admin", status = 200 } = {}, dataset = { writeDataPoint: point => points.push(point) }) {
    const req = new Request("https://fixture.test/api/auth/me?email=secret", {
      method, headers: { "x-sc-workspace-sample": sample, "x-sc-session-check": "1", cookie: "secret", ...headers },
    });
    const response = new Response("secret", { status });
    workspaceBrowser(dataset, req, surface, response);
    assert.equal(response.bodyUsed, false);
    return response.headers.get("x-sc-workspace-metrics");
  }
  for (const options of [
    { method: "POST" }, { surface: "preview" }, { surface: "retail" }, { status: 401 },
    ...[{ "sec-gpc": "1" }, { dnt: "1" }, { dnt: "yes" }, { "x-sc-session-check": "0" },
      { "sec-fetch-site": "cross-site" }, { origin: "https://elsewhere.test" }].map(headers => ({ headers })),
  ]) assert.equal(send(options), null);
  for (const sample of ["secret", "1.2.3", "1.2.3.4.5.6.7.8", "1.7501.4.3.2.1.0.1", "1.1.2.3.4.5.2.256", accepted + ".secret",
    accepted + ".0", "1.1e3.2.3.4.5.1.0", "2.1.2.3.4.5.1.0", "1".repeat(200)]) {
    assert.equal(send({ sample }), "1");
  }
  assert.equal(points.length, 0);
  assert.equal(send({ surface: "diary", headers: { "x-sc-order-access": "1" } }), "1");
  assert.deepEqual(points, [{ indexes: ["browser"], blobs: ["orders", "v1"], doubles: [2000, 504, 40, 64, 2, 1, 0] }]);
  assert.equal(send({}, { writeDataPoint() { throw Error("offline"); } }), "1");
});

test("sampled D1 preserves bindings, batch atomicity, values and failure identity without reading business rows", async t => {
  const points = [];
  const dataset = { writeDataPoint: point => points.push(point) };
  const request = new Request("https://unit.test/api/db/query", { method: "POST" });
  const run = () => measureWorkspace(dataset, request, "/api/db/query");
  t.mock.method(Math, "random", () => 0.5);
  assert.equal(run().database, undefined);
  Math.random.mock.mockImplementation(() => 0.01);
  const measure = run();
  const row = { id: "secret", meta: { timings: { sql_duration_ms: 9999 } } };
  const result = { results: [row], meta: { timings: { sql_duration_ms: 3 } } };
  const failure = new Error("secret");
  const statements = new Set();
  function statement(value = null) {
    const obj = {
      bind: arg => statement(arg),
      first: async () => row,
      all: async () => result,
      raw: async () => [[value]],
      run: async () => { throw failure; },
    };
    statements.add(obj);
    return obj;
  }
  let batches = 0;
  const env = { TOKEN: "secret", DB: {
    prepare: () => statement(),
    async batch(items) {
      assert.equal(this, env.DB);
      assert.equal(items.length, 2);
      assert.ok(items.every(stmt => statements.has(stmt)));
      batches++;
      return [result, result];
    },
    withSession() { return this; },
  } };
  const wrapped = measure.database(env);
  assert.notEqual(wrapped.DB, env.DB);
  assert.equal(wrapped.DB.withSession(), env.DB);
  assert.equal(wrapped.TOKEN, env.TOKEN);
  const stmt = wrapped.DB.prepare("secret").bind("secret");
  assert.equal(await stmt.first(), row);
  assert.deepEqual(await stmt.raw(), [["secret"]]);
  const [batch, all] = await Promise.all([wrapped.DB.batch([stmt, env.DB.prepare("secret")]), stmt.all()]);
  assert.equal(batch[0], result);
  assert.equal(all, result);
  await assert.rejects(stmt.run(), e => e === failure);
  assert.equal(batches, 1);
  measure(new Response("secret"), true);
  assert.deepEqual(points[0].blobs, ["read", "ordinary"]);
  const [, status, retry, calls, statementsRun, elapsed, metadataCount, sqlMs, failures] = points[0].doubles;
  assert.deepEqual([status, retry, calls, statementsRun, metadataCount, sqlMs, failures], [200, 1, 5, 6, 3, 9, 1]);
  assert.ok(elapsed >= 0);
  assert.doesNotMatch(JSON.stringify(points), /secret/);
  const independent = run();
  independent(new Response(), false);
  assert.equal(points[1].doubles.length, 3);
});
