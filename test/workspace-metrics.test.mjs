import test from "node:test";
import assert from "node:assert/strict";
import { measureWorkspace } from "../src/platform/workspaceMetrics.ts";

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
