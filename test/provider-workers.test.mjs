import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import ts from "typescript";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";
import { configureIntegrationBindings } from "../scripts/provider-worker-bindings.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  stdin: { resolveDir: root, contents: `
    export { default as tracking } from "./src/workers/royalMailTracking";
    export { default as email } from "./src/workers/dispatchEmail";
    export { default as slack } from "./src/workers/slackOrders";
    export { runOrderNotifications, wakeOrderNotifications } from "./src/workers/notificationClient";
    export { readPrivateTracking } from "./src/workers/royalMailTrackingClient";
    export { providerWorkerReadiness } from "./src/workers/providerReadiness";
    export { checkoutSlackEvent, notifySlackChange, notifySlackCourierReply } from "./src/slackOrders";
    export { handleOrderEmailsAdmin, prepareCheckoutEmails, prepareDispatchEmail, prepareReadyEmail } from "./src/email/orders";
    export { checkoutEmailEvent, dispatchEvent } from "./src/email/outbox";
  ` },
  bundle: true, format: "esm", platform: "node", write: false,
});
const {
  tracking, email, slack, runOrderNotifications, wakeOrderNotifications, readPrivateTracking, providerWorkerReadiness,
  checkoutSlackEvent, notifySlackChange, notifySlackCourierReply, handleOrderEmailsAdmin, prepareCheckoutEmails, prepareDispatchEmail,
  prepareReadyEmail, checkoutEmailEvent, dispatchEvent,
} =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const { applySchema } = await loadSchemaModule();
const version = { id: "57d86790-ae55-46c3-a811-bc5192bbbe12" };
const service = (worker, env) => ({ fetch(url, init) { return worker.fetch(new Request(url, init), env); } });
const send = (binding, path, body) => binding.fetch("https://fixture.test" + path, body === undefined ? undefined : {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

async function dbFixture(t) {
  const runtime = new Miniflare({ port: 0, telemetry: { enabled: false }, workers: [{ config: {
    name: "provider-fixture", compatibilityDate: "2026-10-01",
    manifest: { modulesRoot: root, mainModule: "fixture.mjs", modules: {
      "fixture.mjs": { type: "esm", contents: "export default {fetch() { return new Response(null); }};" },
    } },
    env: { DB: { type: "d1", name: "provider-fixture" } },
  } }] });
  t.after(() => runtime.dispose());
  return runtime.getD1Database("DB");
}

function batch(queue, body) {
  const disposition = [];
  return { disposition, input: { queue, messages: [{
    body, ack() { disposition.push("acknowledged"); }, retry({ delaySeconds }) { disposition.push(delaySeconds); },
  }] } };
}

test("production binding choices preserve the existing defaults and give each queue one configured consumer", async () => {
  const config = async path => {
    const { config, error } = ts.parseConfigFileTextToJson(path, await readFile(new URL("../" + path, import.meta.url), "utf8"));
    assert.equal(error, undefined);
    return config;
  };
  const main = await config("wrangler.jsonc");
  const unchanged = structuredClone(main);
  configureIntegrationBindings(main, {});
  assert.deepEqual(main, unchanged);

  const queueOptions = { STRANGERS_ENABLE_QUEUES: "1" };
  configureIntegrationBindings(main, queueOptions);
  const orderQueues = ["strangers-dispatch-email", "strangers-slack-orders", "strangers-quickbooks"];
  assert.deepEqual(main.queues.consumers.map(c => c.queue), orderQueues);
  configureIntegrationBindings(main, { ...queueOptions, STRANGERS_ROYAL_MAIL_TRACKING_WORKER: "1", STRANGERS_DISPATCH_EMAIL_WORKER: "1" });
  assert.deepEqual(main.services.slice(-2).map(s => s.service), ["strangers-royal-mail-tracking", "strangers-dispatch-email"]);
  assert.deepEqual(main.queues.producers.map(p => p.queue), orderQueues);
  assert.deepEqual(main.queues.consumers.map(c => c.queue), orderQueues.slice(1));

  for (const worker of ["royal-mail-tracking", "dispatch-email", "slack-orders"]) {
    const configFile = await config("wrangler." + worker + ".jsonc");
    assert.equal(configFile.workers_dev, false);
    assert.equal(configFile.preview_urls, false);
    assert.equal(configFile.routes, undefined);
    assert.equal(configFile.triggers, undefined);
    if (worker === "royal-mail-tracking") {
      assert.equal(configFile.d1_databases, undefined);
      assert.equal(configFile.queues, undefined);
    } else {
      assert.deepEqual(configFile.queues.consumers.map(c => c.queue), ["strangers-" + worker]);
    }
  }
});

test("the carrier worker reads only the known tracker and returns a stable observation after a delayed browser response", async () => {
  const reference = "AB000000001GB";
  let browserCalls = 0;
  let release, entered;
  const delay = new Promise(resolve => { release = resolve; });
  const browserStarted = new Promise(resolve => { entered = resolve; });
  const binding = service(tracking, { WORKER_VERSION: version, ROYAL_MAIL_BROWSER: {
    async quickAction(action, options) {
      browserCalls++;
      assert.equal(action, "scrape");
      assert.equal(options.url, "https://www.royalmail.com/track-your-item#/tracking-results/" + reference);
      entered();
      await delay;
      return Response.json({ success: true, meta: { status: 200, finalUrl: options.url },
        result: [
          { selector: options.elements[0].selector, results: [{ width: 10, height: 10, text: reference }] },
          { selector: options.elements[1].selector, results: [{ width: 10, height: 10, attributes: [{ name: "alt", value: "We've got it" }] }] },
        ],
      }, { headers: { "x-browser-ms-used": "1234" } });
    },
  } });
  assert.equal((await send(binding, "/v1/observe", { reference: "https://fixture.test", useFormScript: false })).status, 400);
  assert.equal((await send(binding, "/v1/observe", { reference, useFormScript: false, postcode: "private" })).status, 400);
  assert.equal((await send(binding, "/v1/book", { reference, useFormScript: false })).status, 404);
  assert.equal(browserCalls, 0);

  const reading = readPrivateTracking(binding, reference, false);
  await browserStarted;
  assert.deepEqual(await providerWorkerReadiness({ ROYAL_MAIL_TRACKING_READ: binding }),
    [{ label: "Royal Mail tracking", ready: true, version: version.id }]);
  release();
  assert.deepEqual(await reading, { kind: "observed", status: "in-transit", royalMailHasParcel: true, browserMs: 1234 });
  assert.equal(browserCalls, 1);

  assert.deepEqual(await readPrivateTracking(service(tracking, {}), reference, false),
    { kind: "unavailable", source: "browser", reason: "page-unavailable" });
});

test("dispatch email sweep repairs a lost signal and fences duplicate, ineligible and uncertain work", async t => {
  const DB = await dbFixture(t);
  const env = { DB, RESEND_API_KEY: "fixture", RESEND_API_URL: "https://resend-fixture.test/emails", WORKER_VERSION: version };
  const binding = service(email, env);
  const ready = () => send(binding, "/v1/ready");
  assert.equal((await ready()).status, 503);
  assert.equal((await send(binding, "/v1/deliver", {})).status, 503);
  assert.equal(await DB.prepare("SELECT count(*) FROM sqlite_master WHERE name='schema_migrations'").first("count(*)"), 0);
  await applySchema({ DB });

  assert.deepEqual(await (await ready()).json(), { ready: true, databaseReady: true, providerConfigured: true, version: version.id });
  assert.equal((await send(service(email, { DB }), "/v1/ready")).status, 503);
  assert.equal((await send(binding, "/v1/deliver", { key: "dispatch:fixture", recipient: "untrusted@example.test" })).status, 400);
  const wrongQueue = batch("strangers-slack-orders", { key: "dispatch:fixture" });
  await assert.rejects(email.queue(wrongQueue.input, env), /queue unavailable/);
  assert.deepEqual(wrongQueue.disposition, []);

  const now = Date.now();
  const statements = [DB.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
    VALUES('customer','fixture-customer','{"email":"current@example.test"}',1,?)`).bind(now)];
  const mail = JSON.stringify({
    to: { id: "fixture-customer", email: "old@example.test", active: 1, email_prefs: "{}", name: "Fixture" },
    kind: "order", about: "fixture", mail: { subject: "Dispatched", html: "Fixture", text: "Fixture" },
  });
  for (const [id, status, uncertain] of [["current", "Dispatched", 0], ["cancelled", "Cancelled", 0], ["expired", "Dispatched", 1]]) {
    statements.push(DB.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
      VALUES('order',?,?,1,?)`).bind(id, JSON.stringify({ status, preview: false, customerId: "fixture-customer" }), now));
    statements.push(DB.prepare(`INSERT INTO wholesale_email_outbox(event_key,order_id,payload,state,attempts,created_at,next_attempt_at,
      first_attempt_at,attempted_at,lease_until,uncertain) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .bind("dispatch:" + id, id, mail, uncertain ? "sending" : "queued", uncertain, now - 86_400_000, now - 1000,
        uncertain ? now - 86_400_000 : null, uncertain ? now - 86_400_000 : null, now - 1000, uncertain));
  }
  await DB.batch(statements);
  const outbound = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, env.RESEND_API_URL);
    outbound.push([init.headers["idempotency-key"], JSON.parse(init.body).to]);
    return Response.json({ id: "dispatch-fixture-accepted" });
  });
  const lost = [];
  const combined = { DISPATCH_EMAIL_DELIVERY: binding, DISPATCH_EMAIL_QUEUE: { async send(signal) { lost.push(signal); } } };
  await wakeOrderNotifications(combined, "email", "dispatch:current");
  assert.deepEqual(lost, [{ key: "dispatch:current" }]);
  assert.equal(outbound.length, 0);

  await runOrderNotifications(combined, "email");
  const duplicate = batch("strangers-dispatch-email", lost[0]);
  await email.queue(duplicate.input, env);
  await email.queue(duplicate.input, env);
  assert.deepEqual(duplicate.disposition, ["acknowledged", "acknowledged"]);
  assert.equal(outbound.length, 1);
  assert.match(outbound[0][0], /^dispatch:current:/);
  assert.deepEqual(outbound[0][1], ["current@example.test"]);
  const { results } = await DB.prepare("SELECT order_id,state FROM wholesale_email_outbox ORDER BY order_id").all();
  assert.deepEqual(results, [
    { order_id: "cancelled", state: "skipped" }, { order_id: "current", state: "sent" }, { order_id: "expired", state: "unknown" },
  ]);
});

test("Slack queue and sweep share the claim when a provider acknowledgement is delayed or absent", async t => {
  const DB = await dbFixture(t);
  await applySchema({ DB });
  const env = { DB, SLACK_TEST_HOOKS: "1", SLACK_ORDERS_WEBHOOK_URL: "http://127.0.0.1:12345/fixture", WORKER_VERSION: version };
  const owner = service(slack, env);
  const now = Date.now();
  for (const id of ["pending", "interrupted", "expired"]) {
    await DB.prepare("INSERT INTO slack_order_posts(order_id,payload,send_after,created_at,attempts) VALUES(?,?,?,?,?)")
      .bind(id, JSON.stringify({ id }), now - 1000, now, id === "expired" ? 1 : 0).run();
  }
  await DB.prepare(`INSERT INTO slack_order_delivery(order_id,state,claim_token,lease_until,attempted_at,updated_at)
    VALUES('expired','sending','old',?,?,?)`).bind(now - 1, now - 121000, now - 121000).run();
  let release, start;
  const delay = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { start = resolve; });
  const outbound = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, env.SLACK_ORDERS_WEBHOOK_URL);
    const { id } = JSON.parse(init.body);
    outbound.push(id);
    if (id === "interrupted") return new Response(null, { status: 504 });
    start();
    await delay;
    return new Response("ok");
  });
  const queued = batch("strangers-slack-orders", { key: "pending" });
  const inProgress = slack.queue(queued.input, env);
  await started;
  try {
    assert.equal((await send(owner, "/v1/deliver", {})).status, 204);
    assert.deepEqual(outbound, ["pending", "interrupted"]);
    assert.deepEqual(queued.disposition, []);
  } finally { release(); }
  await inProgress;
  await slack.queue(queued.input, env);
  await runOrderNotifications({ SLACK_ORDER_DELIVERY: owner }, "slack");
  assert.deepEqual(queued.disposition, ["acknowledged", "acknowledged"]);
  assert.deepEqual(outbound, ["pending", "interrupted"]);
  const { results } = await DB.prepare("SELECT order_id,state FROM slack_order_delivery ORDER BY order_id").all();
  assert.deepEqual(results, [
    { order_id: "expired", state: "unknown" }, { order_id: "interrupted", state: "unknown" }, { order_id: "pending", state: "sent" },
  ]);
});

test("private credentials suffice to save and recover Slack and wholesale email intents", async t => {
  const DB = await dbFixture(t);
  await applySchema({ DB });
  const now = Date.parse("2026-12-14T11:00:00Z");
  t.mock.method(Date, "now", () => now);
  const diaryBase = "https://diary.test", ordersUrl = "https://trade.test/#orders";
  const order = { id: "WS-private-checkout", customerId: "fixture-customer", delivery: "Roastery collection", business: "Fixture Café",
    createdAt: now, pence: 1000, grams: 1000, lines: [{ title: "Fixture coffee", pack: "kilo", quantity: 1, grams: 1000 }] };
  const readyOrder = { ...order, id: "WS-private-ready" };
  const record = JSON.stringify({ ...order, preview: false, status: "New" });
  await DB.batch([
    DB.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,'{\"email\":\"buyer@example.test\"}',1,?)")
      .bind(order.customerId, now),
    DB.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
      .bind(order.id, record, now),
    DB.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
      .bind(readyOrder.id, JSON.stringify({ ...readyOrder, preview: false, status: "Ready" }), now),
    DB.prepare("INSERT INTO wholesale_order_emails(id,data,version,updated_at) VALUES(1,'{\"to\":[\"orders@example.test\"]}',1,?)").bind(now),
  ]);

  const mailOwner = { DB, RESEND_API_KEY: "fixture", RESEND_API_URL: "https://resend-fixture.test/emails" };
  const slackOwner = { DB, SLACK_TEST_HOOKS: "1", SLACK_ORDERS_WEBHOOK_URL: "http://127.0.0.1:12345/fixture" };
  let ready = false, internalCalls = 0;
  const staged = (worker, env) => ({ async fetch(url, init) {
    internalCalls++;
    return ready ? service(worker, env).fetch(url, init) : new Response(null, { status: 503 });
  } });
  const producer = { DB, DISPATCH_EMAIL_DELIVERY: staged(email, mailOwner), SLACK_ORDER_DELIVERY: staged(slack, slackOwner) };
  const options = { diaryBase, ordersUrl, emailCustomer: true, showPrices: true };
  assert.equal(checkoutSlackEvent({ DB }, order, diaryBase, record), null);
  assert.deepEqual(await prepareCheckoutEmails({ DB }, order, options), []);
  assert.equal(await prepareReadyEmail({ DB }, readyOrder, ordersUrl), null);
  assert.equal(await prepareDispatchEmail({ DB }, order, ordersUrl), null);

  const checkout = checkoutSlackEvent(producer, order, diaryBase, record);
  assert.ok(checkout);
  const messages = await prepareCheckoutEmails(producer, order, options);
  assert.deepEqual(messages.map(message => message.key), ["created:" + order.id + ":0", "confirmation:" + order.id]);
  const readyMail = await prepareReadyEmail(producer, readyOrder, ordersUrl);
  const dispatchMail = await prepareDispatchEmail(producer, order, ordersUrl);
  assert.ok(readyMail && dispatchMail);
  assert.equal(internalCalls, 0, "Preparing intents has no dependency on provider readiness");
  await DB.batch([checkout, ...messages.map(({ key, outgoing }) => checkoutEmailEvent(producer, order.id, record, key, outgoing, now))]);
  await DB.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.status','Dispatched') WHERE id=?").bind(order.id).run();
  await DB.batch([dispatchEvent(producer, readyOrder.id, 1, readyMail, "ready"), dispatchEvent(producer, order.id, 1, dispatchMail)]);
  await notifySlackChange(producer, undefined, { ...order, version: 2 }, "once", diaryBase);
  await assert.rejects(notifySlackCourierReply(producer, {
    messageId: "reply-fixture", orderId: order.id, business: order.business, matched: "only", text: "Synthetic reply", sentAt: now,
  }, diaryBase), /delivery check/);

  const admin = () => handleOrderEmailsAdmin(new Request("https://admin.test/order-emails"), producer, "order-emails", "Admin", diaryBase);
  const pending = await (await admin()).json();
  assert.deepEqual([pending.sending, pending.slack], [false, false]);
  assert.deepEqual([pending.delivery.email.pending, pending.delivery.slack.pending], [4, 3]);
  ready = true;
  const configured = await (await admin()).json();
  assert.deepEqual([configured.sending, configured.slack, configured.emailTestAvailable, configured.slackTestAvailable],
    [true, true, false, false]);

  const sent = { email: 0, slack: 0 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === slackOwner.SLACK_ORDERS_WEBHOOK_URL) {
      sent.slack++;
      return new Response("ok");
    }
    assert.equal(url, mailOwner.RESEND_API_URL);
    assert.equal(init.headers.authorization, "Bearer fixture");
    sent.email++;
    return Response.json({ id: "accepted-" + sent.email });
  });
  await runOrderNotifications(producer, "email");
  await runOrderNotifications(producer, "slack");
  const delivered = await (await admin()).json();
  assert.deepEqual([delivered.delivery.email.pending, delivered.delivery.slack.pending], [0, 0]);
  assert.deepEqual(sent, { email: 4, slack: 3 });
});
