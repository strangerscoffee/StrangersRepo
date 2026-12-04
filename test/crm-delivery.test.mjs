import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundled = await build({
  absWorkingDir: root, bundle: true, format: "esm", platform: "neutral", target: "es2022", write: false,
  stdin: { resolveDir: root, contents: `
    export * from "./src/crmDelivery";
    export { CRM_SCHEMA } from "./src/crmSchema";
    export { CRM_FEATURE_SCHEMA } from "./src/crmFeatures";
    export { CRM_FOLLOWUP_SCHEMA } from "./src/crmFollowups";` },
});
const {
  CRM_SCHEMA, CRM_FEATURE_SCHEMA, CRM_FOLLOWUP_SCHEMA, CRM_DELIVERY_SCHEMA,
  handleCrmDelivery, handleCrmUnsubscribe, runCrmDelivery,
} = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"));

const origin = "https://admin.staffstrangerscoffee.com";
const recipient = "contact@crm-fixture.home.arpa";
const contactRoute = "delivery/contacts/consumer%3Afixture-user";
const actor = { id: "test-admin", name: "Test Admin" };
const day = 86_400_000;
const proof = "Confirmed directly with the customer.";
const flags = ["workspace", "messages", "delivery", "sources.consumer", "channel.email", "channel.sms", "channel.push",
  "occasion.general", "occasion.refill", "occasion.care-follow-up", "occasion.dispatch"];
const evidence = { channel: "email", destination: recipient, confirmed: true, evidence: proof };
const consent = { channel: "email", occasion: "general", granted: true, confirmed: true, evidence: proof };
const initial = { channel: "email", occasion: "general", requestKey: "fixture-send-001", reviewed: true };
const service = { ...initial, occasion: "care-follow-up", serviceReason: "Reply to an open customer delivery query." };

async function fixture(t) {
  const workerd = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [
    { config: { name: "crm-delivery-test", compatibilityDate: "2026-10-01",
      manifest: { mainModule: "test.mjs", modules: { "test.mjs": { type: "esm", contents: "export default {fetch(){return new Response();}};" } } },
      env: { DB: { type: "d1", name: "crm-delivery-test" } } } },
  ] });
  t.after(() => workerd.dispose());
  const DB = await workerd.getD1Database("DB");
  const env = { DB, CRM_CONSUMER_LIVE: "1", ADMIN_HOST: "admin.staffstrangerscoffee.com",
    CRM_EMAIL_FROM: "Strangers Coffee <crm@staffstrangerscoffee.com>", RESEND_API_KEY: "synthetic-fixture-key" };
  const statements = [
    ...CRM_SCHEMA, ...CRM_FEATURE_SCHEMA, ...CRM_FOLLOWUP_SCHEMA, ...CRM_DELIVERY_SCHEMA,
    "CREATE TABLE audit_log (at INTEGER,kind TEXT,actor TEXT,text TEXT)",
    "CREATE TABLE email_suppressions (email TEXT PRIMARY KEY,active INTEGER)",
    "CREATE TABLE email_delivery_messages (id TEXT PRIMARY KEY,provider_id TEXT,recipient TEXT,recipient_name TEXT,subject TEXT,stream TEXT,about TEXT,accepted_at INTEGER)",
    "CREATE TABLE secrets (k TEXT PRIMARY KEY,v TEXT NOT NULL)",
  ];
  await DB.batch(statements.map(statement => DB.prepare(statement)));
  await DB.prepare("UPDATE crm_sources SET mode='live',active_generation=1,generation=1,last_sync_at=? WHERE id='consumer'").bind(Date.now()).run();
  await DB.prepare(`INSERT INTO crm_profiles (source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES ('consumer',1,'fixture-user','Fixture Samira','fixture samira',?,'active',1,'[]')`).bind(recipient).run();
  const flag = (id, enabled = true, at = Date.now() - 1000) => DB.prepare(`INSERT INTO crm_features(id,enabled,changed_at,revision)
    VALUES(?,?,?,1) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,changed_at=excluded.changed_at,revision=crm_features.revision+1`)
    .bind(id, Number(enabled), at).run();
  const enable = () => DB.batch(flags.map(id => DB.prepare("INSERT INTO crm_features VALUES(?,1,?,1)").bind(id, Date.now() - 1000)));
  const call = async (action = "", data, requestOrigin = origin) => {
    if (action === "queue" && !Object.hasOwn(data, "reviewToken")) {
      const { channel, occasion, subject, body } = data;
      const prepared = await call("preview", { channel, occasion, subject, body }, requestOrigin);
      data = { ...data, reviewToken: prepared.body.reviewToken };
    }
    const route = action.startsWith("delivery/") ? action : contactRoute + (action ? "/" + action : "");
    const req = new Request(origin + "/api/admin/crm/" + route, data === undefined ? undefined : {
      method: "POST", headers: { origin: requestOrigin, "content-type": "application/json" }, body: JSON.stringify(data),
    });
    const res = await handleCrmDelivery(req, env, route, actor);
    return { status: res.status, body: await res.json() };
  };
  const find = id => DB.prepare("SELECT * FROM crm_delivery_outbox WHERE id=?").bind(id).first();
  const resend = [];
  let provider = () => Response.json({ id: "accepted-" + resend.length });
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (String(input) !== "https://api.resend.com/emails") return original(input, init);
    resend.push({ headers: new Headers(init.headers), body: JSON.parse(init.body), redirect: init.redirect });
    return provider();
  });
  return { env, DB, flag, enable, call, find, resend, provider: callback => { provider = callback; } };
}

test("manual CRM mail requires enabled live source, verified address, specific marketing permission and exact review", async t => {
  const f = await fixture(t);
  await assert.rejects(f.call("verify", evidence), /feature is off/i);
  await f.enable();
  await assert.rejects(f.call("verify", evidence, "https://wrong.example"), /Admin site/);
  await assert.rejects(f.call("verify", { ...evidence, destination: "different@crm-fixture.home.arpa" }), /current source email/);
  await assert.rejects(f.call("queue", { ...initial, destination: recipient, reviewToken: "invalid" }), /delivery fields/);
  await assert.rejects(f.call("queue", initial), /verify this contact/i);
  assert.equal((await f.call("verify", evidence)).body.verifiedAt <= Date.now(), true);
  await assert.rejects(f.call("queue", initial), /marketing consent/);
  await f.call("consent", { ...consent, occasion: "refill" });
  await assert.rejects(f.call("queue", initial), /marketing consent/);
  await f.call("consent", consent);
  const { body: preview } = await f.call("preview", { channel: "email", occasion: "general" });
  assert.equal(preview.destination, recipient);
  assert.match(preview.text, /Fixture/);
  assert.match(preview.text, /\/crm\/unsubscribe\?preview=1/);
  await f.call("verify", evidence);
  await assert.rejects(f.call("queue", { ...initial, reviewToken: preview.reviewToken }), /reviewed message or verified destination changed/i);
  await assert.rejects(f.call("queue", { ...initial, reviewToken: "invalid" }), /review expired/i);
  const payload = { ...initial, subject: "Coffee for slow mornings", body: "Thanks for brewing with us. <script>is copy</script>" };
  const [first, second] = await Promise.all([f.call("queue", payload), f.call("queue", payload)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 201]);
  assert.equal(first.body.id, second.body.id);
  await assert.rejects(f.call("queue", { ...payload, subject: "Changed copy" }), /request key/);
  await Promise.all([runCrmDelivery(f.env), runCrmDelivery(f.env)]);
  assert.equal(f.resend.length, 1);
  assert.equal((await f.find(first.body.id)).state, "sent");
  assert.equal(f.resend[0].body.subject, payload.subject);
  assert.match(f.resend[0].body.html, /&lt;script&gt;is copy&lt;\/script&gt;/);
  assert.deepEqual(f.resend[0].body.to, [recipient]);
  assert.equal(f.resend[0].redirect, "manual");
  assert.equal(f.resend[0].headers.get("idempotency-key"), "strangers-crm:" + first.body.id);
  assert.equal(await f.DB.prepare("SELECT stream FROM email_delivery_messages").first("stream"), "crm");
  const url = f.resend[0].body.headers["List-Unsubscribe"].slice(1, -1);
  assert.equal(new URL(url).pathname, "/crm/unsubscribe");
  assert.equal(f.resend[0].body.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  const page = await handleCrmUnsubscribe(new Request(url), f.env);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Unsubscribe from marketing/);
  assert.equal(await f.DB.prepare("SELECT COUNT(*) AS n FROM crm_delivery_optouts").first("n"), 0, "a link scanner cannot opt out");
  const queued = await f.call("queue", { ...initial, requestKey: "fixture-before-optout-002" });
  const unsubscribe = new Request(url, { method: "POST", body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }) });
  assert.equal((await handleCrmUnsubscribe(unsubscribe, f.env)).status, 200);
  await assert.rejects(f.call("queue", { ...initial, requestKey: "fixture-after-optout-003" }), /marketing consent/);
  await runCrmDelivery(f.env);
  assert.equal((await f.find(queued.body.id)).state, "blocked", "queued work rechecks the opt-out");
  assert.equal(f.resend.length, 1);
  const transactional = await f.call("queue", { ...service, requestKey: "fixture-service-004" });
  await runCrmDelivery(f.env);
  assert.equal((await f.find(transactional.body.id)).state, "sent");
  assert.equal(f.resend[1].body.headers, undefined, "service email does not carry staff or marketing opt-out");
  f.env.EMAIL_DAILY_LIMIT = "3";
  await f.DB.prepare("INSERT INTO audit_log(at,kind) VALUES(?,'email_sent')").bind(Date.now()).run();
  const delayed = await f.call("queue", { ...service, requestKey: "fixture-shared-limit-005" });
  await runCrmDelivery(f.env);
  const retry = await f.find(delayed.body.id);
  assert.equal(retry.state, "retry");
  assert.equal(retry.attempts, 0, "a shared email limit does not consume a provider attempt");
  assert.equal(f.resend.length, 2);
});

test("source freshness, contact holds, suppressions, feature changes and bounded retries are rechecked at send", async t => {
  const f = await fixture(t);
  await f.enable();
  await f.call("verify", evidence);
  await f.DB.prepare("UPDATE crm_sources SET mode='preview' WHERE id='consumer'").run();
  await assert.rejects(f.call("queue", service), /Preview contacts/);
  await f.DB.prepare("UPDATE crm_sources SET mode='live',last_sync_at=? WHERE id='consumer'").bind(Date.now() - day).run();
  await assert.rejects(f.call("queue", service), /Refresh this CRM source/);
  await f.DB.prepare("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'").bind(Date.now()).run();
  const held = await f.call("queue", { ...service, requestKey: "fixture-contact-hold-001" });
  await f.DB.prepare(`INSERT INTO crm_followup_holds VALUES('fixture-hold','consumer','live','fixture-user','','hold_care','Support case',NULL,?)`).bind(Date.now()).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(held.body.id)).state, "blocked");
  await f.DB.prepare("DELETE FROM crm_followup_holds").run();
  const suppressed = await f.call("queue", { ...service, requestKey: "fixture-suppression-002" });
  await f.DB.prepare("INSERT INTO email_suppressions VALUES(?,1)").bind(recipient).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(suppressed.body.id)).state, "blocked");
  await f.DB.prepare("DELETE FROM email_suppressions").run();
  const gated = await f.call("queue", { ...service, requestKey: "fixture-feature-gate-003" });
  const old = (await f.find(gated.body.id)).created_at;
  await f.flag("channel.email", false, old + 1);
  await runCrmDelivery(f.env);
  assert.equal((await f.find(gated.body.id)).state, "paused");
  await f.flag("channel.email", true, old + 2);
  await f.DB.prepare("UPDATE crm_delivery_outbox SET next_attempt_at=0 WHERE id=?").bind(gated.body.id).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(gated.body.id)).state, "blocked");
  assert.equal(f.resend.length, 0);
  await f.flag("channel.email");
  const waiting = await f.call("queue", { ...service, requestKey: "fixture-retry-timeout-004" });
  f.provider(() => new Response("sanitized provider details", { status: 503 }));
  await runCrmDelivery(f.env);
  assert.equal((await f.find(waiting.body.id)).state, "retry");
  const status = await f.call();
  assert.doesNotMatch(JSON.stringify(status.body), /sanitized provider details/);
  await f.DB.prepare("UPDATE crm_delivery_outbox SET next_attempt_at=0 WHERE id=?").bind(waiting.body.id).run();
  await runCrmDelivery(f.env);
  assert.equal(f.resend.length, 2);
  assert.equal(f.resend[0].headers.get("idempotency-key"), f.resend[1].headers.get("idempotency-key"));
  await f.DB.prepare("UPDATE crm_delivery_outbox SET next_attempt_at=0,first_provider_at=? WHERE id=?")
    .bind(Date.now() - day, waiting.body.id).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(waiting.body.id)).state, "unknown");
  assert.equal(f.resend.length, 2, "never replay after the provider idempotency window");
  await assert.rejects(f.call("delivery/outbox/" + waiting.body.id + "/retry", { confirmed: true }), /awaiting delivery reconciliation/);
});

test("optional non-email providers use the fixed internal binding and expose only verified readiness", async t => {
  const f = await fixture(t);
  await f.enable();
  for (const id of ["channel.rcs", "channel.whatsapp", "occasion.brew-guide"]) await f.flag(id);
  await f.call("verify", { ...evidence, channel: "sms", destination: "+441632960092" });
  await f.call("verify", { ...evidence, channel: "rcs", destination: "+441632960092" });
  await f.call("verify", { ...evidence, channel: "whatsapp", destination: "+441632960092" });
  const queue = { channel: "sms", occasion: "dispatch", requestKey: "fixture-sms-dispatch", reviewed: true,
    serviceReason: "The customer requested an update about collection." };
  await assert.rejects(f.call("queue", queue), /provider before queueing/);
  const sent = [];
  let smsOccasions = ["dispatch", "unknown-occasion", "dispatch"];
  f.env.CRM_MESSAGING = { async fetch(input, init) {
    const url = new URL(input);
    assert.equal(url.origin, "https://crm-messaging.internal");
    assert.equal(init.redirect, "manual");
    if (url.pathname === "/v1/capabilities") return Response.json({
      channels: { sms: true, rcs: true, whatsapp: true, push: false },
      occasions: { sms: smsOccasions, rcs: ["dispatch"], whatsapp: ["brew-guide"], push: ["dispatch"] },
    });
    assert.equal(url.pathname, "/v1/deliver");
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    assert.equal(body.destination, "+441632960092");
    assert.equal(body.occasion, "dispatch");
    assert.equal(body.purpose, "service");
    assert.equal(body.idempotencyKey, new Headers(init.headers).get("idempotency-key"));
    assert.equal(body.customerId, undefined);
    assert.equal(body.unsubscribeUrl, undefined);
    sent.push(body);
    if (sent.length === 1) return new Response(null, { status: 429, headers: { "retry-after": "900" } });
    return Response.json({ accepted: true, providerId: "sms:fixture01" });
  } };
  const channels = (await f.call("delivery/capabilities")).body.channels;
  assert.deepEqual(channels.find(c => c.id === "sms").occasions, ["dispatch"]);
  assert.deepEqual(channels.find(c => c.id === "rcs").occasions, ["dispatch"]);
  assert.deepEqual(channels.find(c => c.id === "whatsapp").occasions, ["brew-guide"]);
  assert.equal(channels.find(c => c.id === "push").configured, false);
  await f.call("preview", { channel: "rcs", occasion: "dispatch" });
  await f.call("preview", { channel: "whatsapp", occasion: "brew-guide" });
  for (const channel of ["rcs", "whatsapp"]) {
    await assert.rejects(f.call("preview", { channel, occasion: "general" }), /provider .*this occasion/);
  }
  const reviewed = await f.call("preview", { channel: "sms", occasion: "dispatch" });
  smsOccasions = undefined; // The channel boolean by itself is insufficient.
  await assert.rejects(f.call("queue", { ...queue, reviewToken: reviewed.body.reviewToken }), /provider .*this occasion/);
  smsOccasions = ["dispatch"];
  const { body: queued } = await f.call("queue", queue);
  smsOccasions = ["general"];
  await runCrmDelivery(f.env);
  assert.equal((await f.find(queued.id)).state, "paused");
  assert.equal((await f.find(queued.id)).attempts, 0);
  assert.equal(sent.length, 0);
  smsOccasions = ["dispatch"];
  await f.DB.prepare("UPDATE crm_delivery_outbox SET next_attempt_at=0 WHERE id=?").bind(queued.id).run();
  const before = Date.now();
  await runCrmDelivery(f.env);
  const deferred = await f.find(queued.id);
  assert.equal(deferred.state, "retry");
  assert.equal(deferred.uncertain, 0);
  assert.ok(deferred.next_attempt_at >= before + 900_000);
  await runCrmDelivery(f.env);
  assert.equal(sent.length, 1);
  await f.DB.prepare("UPDATE crm_delivery_outbox SET next_attempt_at=0 WHERE id=?").bind(queued.id).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(queued.id)).state, "sent");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].idempotencyKey, sent[1].idempotencyKey);
  assert.equal(f.resend.length, 0);
});

test("delivery waits for the first completed snapshot after the workspace or source is enabled again", async t => {
  const f = await fixture(t);
  await f.enable();
  await f.call("verify", evidence);
  const prepared = await f.call("preview", { channel: "email", occasion: service.occasion });
  let reenabledAt;
  for (const key of ["workspace", "sources.consumer"]) {
    reenabledAt = Date.now() - 5;
    await f.flag(key, false, reenabledAt - 1);
    await f.flag(key, true, reenabledAt);
    await f.DB.prepare("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'").bind(reenabledAt - 1).run();
    assert.equal((await f.call()).body.contact.current, false);
    await assert.rejects(f.call("preview", { channel: "email", occasion: service.occasion }), /Refresh this CRM source/);
    await assert.rejects(f.call("queue", { ...service, reviewToken: prepared.body.reviewToken }), /Refresh this CRM source/);
  }
  const refresh = () => f.DB.prepare("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'").bind(Date.now()).run();
  await refresh();
  assert.equal((await f.call()).body.contact.current, true);
  const queued = await f.call("queue", service);
  await f.DB.prepare("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'").bind(reenabledAt).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(queued.body.id)).state, "paused");
  assert.equal(f.resend.length, 0);
  await refresh();
  await f.DB.prepare("UPDATE crm_delivery_outbox SET next_attempt_at=0 WHERE id=?").bind(queued.body.id).run();
  await runCrmDelivery(f.env);
  assert.equal((await f.find(queued.body.id)).state, "sent");
  assert.equal(f.resend.length, 1);
});
