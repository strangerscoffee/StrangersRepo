import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL("../src/platform/front.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node" });
const { frontFor } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

function collect() {
  const tasks = [];
  const points = [];
  return {
    ctx: { waitUntil(pending) { tasks.push(pending); } },
    dataset: { writeDataPoint(point) { points.push(point); } },
    async results() { await Promise.all(tasks); return points; },
  };
}

test("front metrics record fixed labels and elapsed time across the five hosts", async () => {
  const { ctx, dataset, results } = collect();
  const probes = [
    ["staff", "https://staffstrangerscoffee.com/api/private-fixture-name", "POST", "CORE", 403, "PlatformCoreV1", "api-write", "4xx"],
    ["rota", "https://rota.staffstrangerscoffee.com/api/rota/fixture-employee", "GET", "WORKFORCE", 200, "WorkforceV1", "api-read", "2xx"],
    ["admin", "https://admin.staffstrangerscoffee.com/api/admin/crm/fixture-account", "GET", "CRM", 502, "CrmV1", "api-read", "5xx"],
    ["trade", "https://strangerscoffee.trade/wholesale/images/fixture-product.webp", "GET", "TRADE", 304, "TradeV1", "asset", "3xx"],
    ["consumer", "https://preview.staffstrangerscoffee.com/pages/fixture-slug/", "GET", "CONSUMER", 200, "ConsumerV1", "document", "2xx"],
    ["staff", "http://www.staffstrangerscoffee.com/signin", "GET", "CORE", 301, "front", "document", "3xx"],
    ["trade", "https://strangerscoffee.trade/api/admin/fixture-account", "GET", "TRADE", 404, "front", "api-read", "4xx"],
  ];
  for (const [surface, url, method, binding, status, owner] of probes) {
    let calls = 0;
    const request = new Request(url + "?token=fixture-only", { method, headers: {
      "cf-connecting-ip": "192.0.2.10", cookie: "session=fixture-only", authorization: "Bearer fixture-only",
    }, body: method === "POST" ? "fixture-only" : undefined });
    const response = await frontFor(surface).fetch(request, { FRONT_METRICS: dataset, [binding]: { fetch() {
      calls++;
      return new Response(null, { status });
    } } }, ctx);
    assert.equal(response.status, status);
    assert.equal(calls, owner === "front" ? 0 : 1);
    if (status === 301) assert.equal(response.headers.get("location"), "https://staffstrangerscoffee.com/signin?token=fixture-only");
  }
  const points = await results();
  assert.equal(points.length, probes.length);
  for (const [i, [surface, , , , , owner, route, status]] of probes.entries()) {
    const { doubles, ...labels } = points[i];
    assert.deepEqual(labels, { indexes: [surface], blobs: [owner, route, status] });
    assert.equal(doubles.length, 1);
    assert.ok(Number.isFinite(doubles[0]) && doubles[0] >= 0);
  }
});

test("disabled and failing telemetry preserve streams, redirects and uncertain writes", async () => {
  const { ctx, dataset, results } = collect();
  const request = new Request("https://strangerscoffee.trade/api/wholesale/orders", { method: "POST", body: "fixture checkout" });
  const front = frontFor("trade");
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("fixture response")); controller.close(); } });
  const response = new Response(stream, { status: 201, headers: { "cache-control": "no-store" } });
  assert.equal(await front.fetch(request.clone(), { TRADE: { fetch: () => response } }, ctx), response);
  assert.deepEqual(await results(), []);

  let calls = 0;
  const broken = { writeDataPoint() { throw new Error("fixture sink failure"); } };
  const env = { FRONT_METRICS: broken, TRADE: { async fetch(forwarded) {
    calls++;
    assert.equal(await forwarded.text(), "fixture checkout");
    return response;
  } } };
  assert.equal(await front.fetch(request.clone(), env, ctx), response);
  assert.equal(response.body, stream);
  assert.equal(await response.text(), "fixture response");
  await results();
  assert.equal(calls, 1);

  const redirect = Response.redirect("https://strangerscoffee.trade/signin", 302);
  assert.equal(await front.fetch(request.clone(), { FRONT_METRICS: broken, TRADE: { fetch: () => redirect } }, {
    waitUntil() { throw new Error("fixture scheduler failure"); },
  }), redirect);
  assert.equal(await front.fetch(request.clone(), { get FRONT_METRICS() { throw new Error("fixture binding initialization failure"); },
    TRADE: { fetch: () => redirect } }, ctx), redirect);

  let attempts = 0;
  const unavailable = await front.fetch(request, { FRONT_METRICS: dataset, TRADE: { fetch() {
    attempts++;
    throw new Error("fixture service unavailable");
  } } }, ctx);
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.headers.get("cache-control"), /no-store/);
  assert.equal(attempts, 1);
  assert.deepEqual((await results()).map(point => point.blobs), [["TradeV1", "api-write", "5xx"]]);
});
