import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { capabilities, serve, serveAttempt } from "../src/service.js";
import { deliveryItem, origin } from "../src/protocol.js";
import { prepareTwilio, sendTwilio } from "../src/twilio.js";

const id = (prefix, digit) => prefix + digit.repeat(32);
const sms = id("MG", "3"), rcs = id("MG", "4"), whatsapp = id("MG", "5");
const contentSid = id("HX", "6");
const providerId = id("SM", "7");
const configured = {
  TWILIO_ACCOUNT_SID: id("AC", "1"), TWILIO_API_KEY_SID: id("SK", "2"),
  TWILIO_API_KEY_SECRET: "mock-not-a-real-provider-token",
  TWILIO_SMS_SERVICE_SID: sms, TWILIO_RCS_SERVICE_SID: rcs, TWILIO_WHATSAPP_SERVICE_SID: whatsapp,
  TWILIO_ADVANCED_OPT_OUT_CHANNELS: "sms,rcs,whatsapp",
  TWILIO_RCS_TEMPLATES: JSON.stringify({ "second-order": { sid: contentSid, variables: ["subject", "body", "unsubscribePath"] } }),
  TWILIO_WHATSAPP_TEMPLATES: JSON.stringify({ "brew-guide": { sid: contentSid, variables: ["body"] } }),
};
const unsubscribeUrl = "https://admin.staffstrangerscoffee.com/crm/unsubscribe?t=payload.signature";
const from = (idempotencyKey = "strangers-crm:order-000001") => ({
  channel: "sms", occasion: "second-order", purpose: "marketing", destination: "+441234567890",
  message: { subject: "More coffee?", text: "Strangers Coffee: There's more coffee from the Norwich roastery.\n\nUnsubscribe: " + unsubscribeUrl },
  idempotencyKey, unsubscribeUrl,
});
const request = (payload, header = payload.idempotencyKey) => new Request(origin + "/v1/deliver", {
  method: "POST", headers: { "content-type": "application/json", "idempotency-key": header }, body: JSON.stringify(payload),
});

test("only bound activation and approved channel-specific configuration count as ready", async () => {
  const none = { channels: { sms: false, rcs: false, whatsapp: false, push: false }, occasions: { sms: [], rcs: [], whatsapp: [], push: [] } };
  assert.deepEqual(capabilities({}), none);
  const enabled = capabilities(configured);
  assert.deepEqual(enabled.channels, { sms: true, rcs: true, whatsapp: true, push: false });
  assert.deepEqual(enabled.occasions.rcs, ["second-order"]);
  assert.deepEqual(enabled.occasions.whatsapp, ["brew-guide"]);
  assert.doesNotMatch(JSON.stringify(enabled), /mock-not-a-real-provider-token|MG[0-9]|HX[0-9]/);

  assert.equal(capabilities({ ...configured, TWILIO_ADVANCED_OPT_OUT_CHANNELS: "" }).channels.sms, false);
  assert.equal(capabilities({ ...configured, TWILIO_SMS_SERVICE_SID: rcs }).channels.sms, false);
  assert.equal(capabilities({ ...configured, TWILIO_RCS_TEMPLATES: JSON.stringify({
    "second-order": { sid: contentSid, variables: ["subject", "body"] },
  }) }).channels.rcs, false, "a marketing template needs an opt-out variable");
  assert.equal((await serve(new Request("https://external.example/v1/capabilities"), configured)).status, 404);
  assert.deepEqual(await (await serve(new Request(origin + "/v1/capabilities"), {})).json(), none);
});

test("rejects malformed or inconsistent commands before opening any send reservation", async () => {
  const env = { ...configured, CRM_DELIVERY_ATTEMPTS: { getByName: () => assert.fail("must not send") } };
  for (const bad of [
    { ...from(), purpose: "service" }, { ...from(), occasion: "invoice" },
    { ...from(), destination: "+441234567890\n" }, { ...from(), destination: "https://other.example/destination" },
    { ...from(), unsubscribeUrl: unsubscribeUrl + "#redirect" }, { ...from(), unsubscribeUrl: unsubscribeUrl + "&t=payload.signature" },
    { ...from(), unsubscribeUrl: "https://outside.example/crm/unsubscribe?t=payload.signature" },
    { ...from(), unsubscribeUrl: "https://admin.staffstrangerscoffee.com/crm/unsubscribe?preview=1" },
    { ...from(), message: { subject: "Roastery\nBcc: external@example.com", text: "Message" } },
    { ...from(), message: { subject: "Roastery", text: "Message", contentSid } },
  ]) assert.equal((await serve(request(bad), env)).status, 422, JSON.stringify(bad).slice(0, 40));
  assert.equal((await serve(request(from(), "strangers-crm:another-key"), env)).status, 422);
  assert.equal((await serve(new Request(origin + "/v1/deliver", {
    method: "POST", body: "x".repeat(24577), headers: { "content-type": "application/json" },
  }), env)).status, 413);
});

test("sends Twilio SMS and pinned rich channels with approved substitutions and no fallback", async () => {
  const body = from();
  const smsRequest = prepareTwilio(configured, deliveryItem(body, body.idempotencyKey));
  assert.equal(smsRequest.form.get("Body"), body.message.text);
  assert.equal(smsRequest.form.get("To"), body.destination);
  assert.equal(smsRequest.form.get("MessagingServiceSid"), sms);
  assert.equal(smsRequest.form.has("ContentSid"), false);
  assert.equal(prepareTwilio(configured, { ...deliveryItem(body, body.idempotencyKey), text: "No opt-out is present." }).status, 422);

  const richItem = deliveryItem({ ...body, channel: "rcs" }, body.idempotencyKey);
  const rich = prepareTwilio(configured, richItem);
  assert.equal(rich.form.get("To"), "rcs:" + body.destination);
  assert.equal(rich.form.get("MessagingServiceSid"), rcs);
  assert.equal(rich.form.get("ContentSid"), contentSid);
  assert.deepEqual(JSON.parse(rich.form.get("ContentVariables")), {
    1: "More coffee?", 2: "Strangers Coffee: There's more coffee from the Norwich roastery.", 3: "crm/unsubscribe?t=payload.signature",
  });
  assert.equal(rich.form.has("FallbackFrom"), false);
  assert.equal(rich.form.has("Body"), false);
  assert.equal(prepareTwilio(configured, { ...richItem, occasion: "general" }).status, 403);

  const waItem = { channel: "whatsapp", occasion: "brew-guide", purpose: "service", destination: body.destination,
    subject: "Try a brew guide", text: "Measure coffee.\n\nPour water.", requestId: body.idempotencyKey };
  const wa = prepareTwilio(configured, waItem);
  assert.equal(wa.form.get("To"), "whatsapp:" + body.destination);
  assert.equal(wa.form.get("MessagingServiceSid"), whatsapp);
  assert.deepEqual(JSON.parse(wa.form.get("ContentVariables")), { 1: "Measure coffee. Pour water." });

  assert.deepEqual(await sendTwilio(rich, async (url, options) => {
    assert.equal(url, "https://api.twilio.com/2010-04-01/Accounts/" + configured.TWILIO_ACCOUNT_SID + "/Messages.json");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.authorization, "Basic " + btoa(configured.TWILIO_API_KEY_SID + ":" + configured.TWILIO_API_KEY_SECRET));
    return Response.json({ sid: providerId, status: "queued" }, { status: 201 });
  }), { state: "accepted", providerId });
});

test("provider refusals and uncertain acknowledgements are classified without logging details", async () => {
  const body = from();
  const transport = prepareTwilio(configured, deliveryItem(body, body.idempotencyKey));
  for (const [response, status, state] of [
    [() => new Response("Blocked recipient", { status: 400 }), 422, "rejected"],
    [() => new Response("Bad credentials", { status: 401 }), 403, "rejected"],
    [() => new Response("Throttle", { status: 429 }), 429, "rejected"],
    [() => new Response(null, { status: 503 }), undefined, "unknown"],
    [() => Response.json({ sid: "unexpected data" }, { status: 200 }), undefined, "unknown"],
    [() => { throw new Error("connection lost"); }, undefined, "unknown"],
  ]) {
    let calls = 0;
    const outcome = await sendTwilio(transport, async () => { calls++; return response(); });
    assert.equal(calls, 1);
    assert.equal(outcome.state, state);
    assert.equal(outcome.status, status);
    if (status === 429) assert.ok(outcome.retryAt > Date.now());
  }
});

test("SQLite Durable Object holds one provider send through concurrency and restarts", { timeout: 30_000 }, async t => {
  const require = createRequire(import.meta.url);
  const { build } = require("esbuild");
  const { Miniflare, Response: RuntimeResponse } = require("miniflare");
  const persistence = await mkdtemp(join(tmpdir(), "strangers-crm-bridge-"));
  t.after(() => rm(persistence, { recursive: true, force: true }));
  const providerUrl = "https://api.twilio.com/2010-04-01/Accounts/" + configured.TWILIO_ACCOUNT_SID + "/Messages.json";
  let providerCalls = 0;
  const observedRequests = [];

  const output = await build({
    entryPoints: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
    bundle: true, write: false, platform: "neutral", format: "esm", external: ["cloudflare:workers"], logLevel: "silent",
  });
  const name = "crm-bridge-local-test";
  const node = () => new Miniflare({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, resourcePersistencePath: persistence,
    workers: [{ config: {
      name, compatibilityDate: "2026-10-01",
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: output.outputFiles[0].text } } },
      exports: { CrmProviderAttempt: { type: "durable-object", storage: "sqlite" } },
      env: { ...Object.fromEntries(Object.entries(configured).map(([key, value]) => [key, { type: "text", value }])),
        CRM_DELIVERY_ATTEMPTS: { type: "durable-object", worker: name, exportName: "CrmProviderAttempt" } },
    }, dev: { outboundService: { type: "fetcher", async handler(req) {
      observedRequests.push([req.method, req.url]);
      assert.equal(req.url, providerUrl);
      assert.equal(req.method, "POST");
      providerCalls++;
      const params = new URLSearchParams(await req.text());
      assert.equal(params.get("To"), from().destination);
      if (providerCalls === 1) {
        await new Promise(resolve => setTimeout(resolve, 120));
        return RuntimeResponse.json({ sid: providerId, status: "queued" }, { status: 201 });
      }
      if (providerCalls === 2) return new RuntimeResponse(null, { status: 503 });
      throw new Error("Unplanned duplicate provider call");
    } } } }],
  });
  const send = (runtime, item) => runtime.dispatchFetch(origin + "/v1/deliver", {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": item.idempotencyKey }, body: JSON.stringify(item),
  });
  const uncertain = from("strangers-crm:order-000002");
  let runtime = node();
  try {
    const results = await Promise.all([send(runtime, from()), send(runtime, from())]);
    const accepted = results.find(result => result.ok);
    assert.ok(accepted, "expected acceptance with one provider call, got " + results.map(result => result.status).join(", ") + " and " + JSON.stringify(observedRequests));
    assert.deepEqual(await accepted.json(), { accepted: true, providerId });
    assert.ok(results.every(result => [200, 409].includes(result.status)));
    assert.equal(providerCalls, 1, "there is one provider call despite a concurrent retry");
    assert.equal((await send(runtime, uncertain)).status, 409);
    assert.equal(providerCalls, 2);
    assert.equal((await send(runtime, { ...from(), destination: "+441234567891" })).status, 409);
    assert.equal(providerCalls, 2);
  } finally { await runtime.dispose(); }

  runtime = node();
  try {
    const replay = await send(runtime, from());
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { accepted: true, providerId });
    assert.equal((await send(runtime, uncertain)).status, 409);
    assert.equal(providerCalls, 2, "an ambiguous result stays held after restart");
  } finally { await runtime.dispose(); }
});

test("auth and quota refusals resume only the same reviewed command after the provider permits it", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const entries = new Map();
  const storage = {
    get: async key => entries.get(key),
    put: async (key, value) => entries.set(key, value),
    delete: async key => entries.delete(key),
    async transaction(callback) { return callback(this); },
  };
  const refusal = await serveAttempt(request(from()), configured, storage, async () => new Response(null, { status: 403 }));
  assert.equal(refusal.status, 403);
  const changed = request({ ...from(), destination: "+441234567891" });
  const unplanned = () => assert.fail("should not submit this request");
  assert.equal((await serveAttempt(changed, configured, storage, unplanned)).status, 409);
  const limited = await serveAttempt(request(from()), configured, storage, async () =>
    new Response(null, { status: 429, headers: { "retry-after": "900" } }));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "900");
  t.mock.timers.tick(899_000);
  const waiting = await serveAttempt(request(from()), configured, storage, unplanned);
  assert.equal(waiting.status, 429);
  assert.equal(waiting.headers.get("retry-after"), "1");
  t.mock.timers.tick(1000);
  const retry = await serveAttempt(request(from()), configured, storage, async () => Response.json({ sid: providerId }));
  assert.deepEqual(await retry.json(), { accepted: true, providerId });
  assert.equal((await serveAttempt(request(from()), configured, storage, unplanned)).status, 200);
  const persisted = JSON.stringify([...entries]);
  assert.doesNotMatch(persisted, /Strangers Coffee|recipient-token|payload\.signature|\+441234567890/);
});
