import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)), contents: `
  export { readRetailCrmPage } from "./src/crmRetail";
  export * from "./src/crmTriggerRules";
  export * from "./src/crmTriggers";
  export { CRM_DELIVERY_SCHEMA } from "./src/crmDeliveryModel";
  export { CRM_FEATURE_SCHEMA } from "./src/crmFeatures";
  export { CRM_FOLLOWUP_SCHEMA } from "./src/crmFollowups";
  export { CRM_SCHEMA } from "./src/crmSchema";` },
  bundle: true, platform: "node", format: "esm", write: false });
const { readRetailCrmPage, crmOrderEvents, runCrmTriggers, verifyCrmCandidate, CRM_TRIGGER_SCHEMA,
  CRM_SCHEMA, CRM_FEATURE_SCHEMA, CRM_FOLLOWUP_SCHEMA, CRM_DELIVERY_SCHEMA } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const DAY = 86_400_000;
const now = Date.now();
const bag = { name: "Example coffee", grams: 250, grind: "Whole bean", availableForReorder: true };
const order = (ref, daysAgo, extra = {}) => ({ reference: ref, at: now - daysAgo * DAY, status: "delivered",
  test: false, payment: "paid", totalPence: 5200, netPaidPence: 5200, ...extra });
const profile = (orders, count = orders.length) => ({ order_count: count, last_order_at: Math.max(...orders.map(o => o.at)),
  orders_json: JSON.stringify(orders) });
const ids = profile => crmOrderEvents(profile, now).map(event => event.occasion);

test("first brew, second-order and refill require dated delivery and exact bag evidence", () => {
  const first = order("SC-1", 18, { coffee: bag, deliveredAt: now - DAY });
  assert.deepEqual(ids(profile([first])), ["brew-guide", "second-order"]);
  for (const override of [{ test: true }, { payment: "unverified" }, { payment: "refunded" },
    { status: "cancelled" }, { deliveredAt: undefined }, { coffee: undefined }]) {
    assert.deepEqual(ids(profile([{ ...first, ...override }])), []);
  }
  assert.deepEqual(ids(profile([first], 11)), []);
  assert.deepEqual(ids(profile([{ ...first, coffee: { ...bag, availableForReorder: false } }])), ["brew-guide"]);
  const repeat = order("SC-2", 24, { coffee: bag, deliveredAt: now - 20 * DAY });
  const older = order("SC-1", 52, { coffee: bag });
  assert.deepEqual(ids(profile([older, repeat])), ["refill"]);
  assert.deepEqual(ids(profile([older, repeat, order("SC-3", 2, { status: "pending" })])), []);
});

test("only a fresh carrier handover, paid inactivity milestone or documented spend crossing qualifies", () => {
  const confirmed = order("SC-1", 3, { status: "dispatched", carrierAcceptedAt: now - 10_000 });
  assert.deepEqual(ids(profile([confirmed])), ["dispatch"]);
  for (const override of [{ carrierAcceptedAt: undefined }, { carrierAcceptedAt: now + 1000 },
    { deliveredAt: now }, { carrierAcceptedAt: now - 2 * DAY }, { status: "ready" }]) {
    assert.deepEqual(ids(profile([{ ...confirmed, ...override }])), []);
  }
  assert.deepEqual(ids(profile([order("SC-A", 46)])), ["winback"]);
  assert.deepEqual(ids(profile([order("SC-A", 47)])), []);
  const monetised = [order("A", 0, { netCoffeePence: 5000 }), order("B", 4, { netCoffeePence: 5000 })];
  assert.deepEqual(ids(profile(monetised)), ["vip"]);
  assert.deepEqual(ids(profile(monetised, 12)), []);
  assert.deepEqual(ids(profile([{ ...monetised[0], netCoffeePence: 4800 }, monetised[1]])), []);
  assert.deepEqual(ids(profile([monetised[0], { ...monetised[1], netCoffeePence: undefined }])), []);
});

async function localDatabase(t) {
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [{ config: { name: "crm-rules", compatibilityDate: "2026-10-01", manifest: {
      mainModule: "empty.mjs", modules: { "empty.mjs": { type: "esm", contents: "export default { fetch() {return new Response();} };" } },
    }, env: { DB: { type: "d1", name: "crm-rules" } } } }] });
  t.after(() => runtime.dispose());
  return runtime.getD1Database("DB");
}

test("the local D1 schedule fences feature epochs, scope, consent, concurrency and changed order state", async t => {
  const db = await localDatabase(t);
  const env = { DB: db, CRM_CONSUMER_LIVE: "1", CRM_EMAIL_FROM: "Test <crm@example.invalid>", RESEND_API_KEY: "local-fixture",
    ADMIN_HOST: "admin.example.invalid" };
  const ddl = [...CRM_SCHEMA, ...CRM_FEATURE_SCHEMA, ...CRM_FOLLOWUP_SCHEMA, ...CRM_DELIVERY_SCHEMA, ...CRM_TRIGGER_SCHEMA,
    "CREATE TABLE audit_log(at INTEGER,kind TEXT,actor TEXT,text TEXT)", "CREATE TABLE email_suppressions(email TEXT PRIMARY KEY,active INTEGER)"];
  await db.batch(ddl.map(sql => db.prepare(sql)));
  const at = now - 10 * 60_000, acceptedAt = now - 5 * 60_000, epoch = now - 50 * DAY;
  const parcel = order("SC-example", 1, { status: "dispatched", carrierAcceptedAt: acceptedAt });
  async function save(id, value) {
    await db.prepare(`INSERT OR REPLACE INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,
      last_order_at,orders_json) VALUES('consumer',1,?,'Fixture','fixture',?,'active',1,?,?)`)
      .bind(id, id + "@crm-fixture.home.arpa", value.at, JSON.stringify([value])).run();
  }
  async function verify(id) {
    await db.prepare("INSERT INTO crm_delivery_contacts VALUES('consumer',?,'email',?,?,?,?,'admin','local proof')")
      .bind(id, id + "@crm-fixture.home.arpa", "hash-" + id, "rev-" + id, epoch).run();
  }
  const flag = (id, enabled = 1, since = epoch) => db.prepare("INSERT OR REPLACE INTO crm_features VALUES(?,?,?,1)").bind(id, enabled, since).run();
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first("n");
  await db.prepare("UPDATE crm_sources SET mode='live',active_generation=1,generation=1,last_sync_at=? WHERE id='consumer'").bind(now).run();
  await save("person", parcel);
  await verify("person");
  await save("other", order("old", 46));
  await verify("other");
  await runCrmTriggers(env);
  assert.equal(await count(), 0);
  for (const id of ["workspace", "messages", "delivery", "automations", "sources.consumer", "channel.email", "occasion.dispatch", "occasion.winback"]) await flag(id);
  await flag("channel.email", 1, now); // Re-enabled after the carrier accepted the parcel.
  await runCrmTriggers(env);
  assert.equal(await count(), 0);
  await flag("channel.email");
  await runCrmTriggers({ ...env, CRM_CONSUMER_LIVE: "0" });
  assert.equal(await count(), 0);
  await Promise.all([runCrmTriggers(env), runCrmTriggers(env)]);
  assert.deepEqual((await db.prepare("SELECT external_id,occasion,state FROM crm_delivery_outbox").all()).results,
    [{ external_id: "person", occasion: "dispatch", state: "queued" }]); // Other customer has no winback permission.
  const check = { customerId: "consumer:person", channel: "email", occasion: "dispatch", eventKey: "order:SC-example", occurredAt: acceptedAt };
  assert.equal(await verifyCrmCandidate(env, check), true);
  assert.equal(await verifyCrmCandidate(env, { ...check, customerId: "wholesale:person" }), false);
  assert.equal(await verifyCrmCandidate(env, { ...check, occasion: "care-follow-up" }), false);
  await db.prepare("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'").bind(at - 3600_000).run();
  assert.equal(await verifyCrmCandidate(env, check), false);
  await db.prepare("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'").bind(now).run();
  await save("person", { ...parcel, status: "delivered", deliveredAt: now });
  assert.equal(await verifyCrmCandidate(env, check), false);
  await db.prepare("INSERT INTO crm_delivery_consent VALUES('consumer','other','email','winback','hash-other',1,?,'admin','test proof')").bind(epoch).run();
  const winback = { customerId: "consumer:other", channel: "email", occasion: "winback", eventKey: "order:old", occurredAt: now };
  assert.equal(await verifyCrmCandidate(env, winback), true);
  await flag("occasion.winback", 1, now - DAY);
  assert.equal(await verifyCrmCandidate(env, winback), false); // Due now, but purchased during an off period.
});

test("the schedule caps a crowded profile and resumes past suppressed dispatch candidates", async t => {
  const db = await localDatabase(t);
  const env = { DB: db, CRM_CONSUMER_LIVE: "1", CRM_EMAIL_FROM: "Test <crm@example.invalid>", RESEND_API_KEY: "local-fixture",
    ADMIN_HOST: "admin.example.invalid" };
  const ddl = [...CRM_SCHEMA, ...CRM_FEATURE_SCHEMA, ...CRM_FOLLOWUP_SCHEMA, ...CRM_DELIVERY_SCHEMA, ...CRM_TRIGGER_SCHEMA,
    "CREATE TABLE audit_log(at INTEGER,kind TEXT,actor TEXT,text TEXT)", "CREATE TABLE email_suppressions(email TEXT PRIMARY KEY,active INTEGER)"];
  await db.batch(ddl.map(sql => db.prepare(sql)));
  const epoch = now - DAY;
  await db.prepare("UPDATE crm_sources SET mode='live',active_generation=1,generation=1,last_sync_at=? WHERE id='consumer'").bind(now).run();
  for (const flag of ["workspace", "messages", "delivery", "automations", "sources.consumer", "channel.email", "occasion.dispatch"])
    await db.prepare("INSERT OR REPLACE INTO crm_features VALUES(?,1,?,1)").bind(flag, epoch).run();
  for (const [id, length] of [["first", 10], ["middle", 10], ["tail", 1]]) {
    const orders = Array.from({ length }, (_, i) => order("SC-" + id + "-" + i, 1,
      { status: "dispatched", carrierAcceptedAt: now - 300_000 - i * 1000 }));
    const email = id + "@crm-fixture.home.arpa";
    await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,
      last_order_at,orders_json) VALUES('consumer',1,?,'Fixture','fixture',?,'active',?,?,?)`)
      .bind(id, email, length, orders[0].at, JSON.stringify(orders)).run();
    await db.prepare("INSERT INTO crm_delivery_contacts VALUES('consumer',?,'email',?,?,?,?,'admin','local proof')")
      .bind(id, email, "hash-" + id, "rev-" + id, epoch).run();
  }
  await db.prepare("INSERT INTO email_suppressions VALUES('middle@crm-fixture.home.arpa',1)").run();
  const outbox = async () => (await db.prepare("SELECT external_id, event_key FROM crm_delivery_outbox ORDER BY external_id,event_key").all()).results;
  for (const expected of [6, 10, 10, 11, 11]) {
    await runCrmTriggers(env);
    assert.equal((await outbox()).length, expected);
  }
  assert.deepEqual(await outbox(), [
    ...Array.from({ length: 10 }, (_, i) => ({ external_id: "first", event_key: "order:SC-first-" + i })),
    { external_id: "tail", event_key: "order:SC-tail-0" },
  ]);
});

test("the signed shop feed preserves verified live facts, rejects contradictory evidence and strips preview facts", async t => {
  const db = await localDatabase(t);
  const env = { DB: db, CRM_CONSUMER_LIVE: "1" };
  const input = order("SC-live", 5, { netCoffeePence: 5000, carrierAcceptedAt: now - 3 * DAY,
    deliveredAt: now - 2 * DAY, coffee: { ...bag, unrelated: "untrusted annotation" } });
  const source = { schemaVersion: 1, mode: "live", nextCursor: null, profiles: [{
    externalId: "buyer", name: "Fixture Buyer", email: null, status: "active", orderCount: 1,
    lastOrderAt: input.at, netPaidPence: 5200, outstandingPence: null, orders: [input],
  }] };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/api/control/consumer/crm");
    assert.ok(init.headers.get("x-strangers-service-signature"));
    return Response.json(source);
  });
  const page = await readRetailCrmPage(env, null, 20);
  assert.deepEqual(page.profiles[0].orders[0], { ...input, coffee: bag });
  input.deliveredAt = input.carrierAcceptedAt - 1;
  await assert.rejects(readRetailCrmPage(env, null, 20), /Inconsistent CRM fulfilment events/);
  input.deliveredAt = now - DAY;
  input.netCoffeePence = 30000;
  await assert.rejects(readRetailCrmPage(env, null, 20), /Invalid CRM coffee payment/);
  source.mode = "preview";
  const preview = await readRetailCrmPage({ ...env, CRM_CONSUMER_LIVE: "0" }, null, 20);
  const receipt = preview.profiles[0].orders[0];
  assert.equal(receipt.test, true);
  for (const key of ["netCoffeePence", "coffee", "deliveredAt", "carrierAcceptedAt"]) assert.equal(Object.hasOwn(receipt, key), false);
});
