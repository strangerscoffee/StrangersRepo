import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)), contents: `
  export * from "./src/crmFollowups"; export { migrateCrmReorderReview, syncCrm } from "./src/crmSync"; export { applySchema } from "./src/schema";` },
  bundle: true, platform: "node", format: "esm", write: false });
const { applySchema, listCrmFollowups, paidCohort, handleCrmFollowups, crmContactHeld, migrateCrmReorderReview, syncCrm } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const DAY = 86_400_000, now = Date.now();
const day = offset => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(now + offset * DAY);
const bag = { name: "Fixture coffee", grams: 250, grind: "Whole bean", availableForReorder: true };
const paid = (reference, ago, extra = {}) => ({ reference, at: now - ago * DAY, status: "delivered", test: false,
  payment: "paid", totalPence: 1800, netPaidPence: 1800, ...extra });
let runtime, db, env;
const actor = { id: "admin-1", name: "Fixture admin" };
const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
const enable = async (...ids) => { for (const id of ids) await run("INSERT OR REPLACE INTO crm_features VALUES(?,1,?,1)", id, now - 90 * DAY); };
const target = (source, externalId) => ({ source, externalId, id: source + ":" + externalId });
const list = (source, id) => listCrmFollowups(env, target(source, id));
async function account(source, id, orders = [], count = orders.length) {
  await run(`INSERT OR REPLACE INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,orders_json)
    VALUES(?,1,?,?,?,?,'active',?,?,?)`, source, id, id, id, id + "@fixture.home.arpa", count,
    orders.length ? Math.max(...orders.map(o => o.at)) : null, JSON.stringify(orders));
}
const update = (source, id, data) => handleCrmFollowups(new Request("https://admin.invalid/", { method: "POST",
  headers: { "content-type": "application/json" }, body: JSON.stringify(data) }), env, "customers/" + source + ":" + id + "/followups", actor);
const saveWholesale = (kind, id, data) => run("INSERT OR REPLACE INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)", kind, id, JSON.stringify(data), now);
const order = (id, business, location, ago, extra = {}) => saveWholesale("order", id, { customerId: business, locationId: location,
  locationSnapshot: { name: location }, status: "Dispatched", createdAt: now - ago * DAY, preview: false, ...extra });
const invoice = (business, ref, orderId, date, paid = 0) => run(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid)
  VALUES(?,?,?,?,?,?,'test',?)`, ref, orderId, business, ref, JSON.stringify({ dueDate: date, totals: { grossPence: 1200 } }), now - DAY, paid);
before(async () => {
  runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [{ config: { name: "crm-cases", compatibilityDate: "2026-10-01", manifest: { mainModule: "empty.mjs",
      modules: { "empty.mjs": { type: "esm", contents: "export default {fetch(){ return new Response(); }}" } } },
      env: { DB: { type: "d1", name: "crm-cases" } } } }] });
  db = await runtime.getD1Database("DB");
  env = { DB: db, CRM_CONSUMER_LIVE: "1" };
  await applySchema(env);
  await enable("workspace", "followups", "insights", "sources.consumer", "sources.wholesale", "activity");
  await run("UPDATE crm_sources SET mode='live',active_generation=1,generation=1,last_sync_at=?", now);
});
after(async () => runtime?.dispose());

test("reorder migration propagates errors unless another Worker added the expected column", async () => {
  const duplicate = "D1_ERROR: duplicate column name: reorder_review: SQLITE_ERROR";
  const text = [{ name: "reorder_review", type: "TEXT" }];
  for (const [message, columns] of [
    ["D1_ERROR: database is locked", text],
    ["D1_ERROR: duplicate column name: reorder_review_old: SQLITE_ERROR", text],
    [duplicate, []],
    [duplicate, [{ name: "reorder_review", type: "INTEGER" }]],
  ]) {
    const failure = new Error(message);
    let reads = 0;
    const DB = { prepare(sql) {
      if (sql === "PRAGMA table_info(crm_profiles)") return { all: async () => ({ results: reads++ ? columns : [] }) };
      assert.equal(sql, "ALTER TABLE crm_profiles ADD COLUMN reorder_review TEXT");
      return { run: async () => { throw failure; } };
    } };
    await assert.rejects(migrateCrmReorderReview({ DB }), error => error === failure);
  }
});

test("only a mature 60-day cohort with complete verifiable paid history contributes to the return rate", async () => {
  await account("consumer", "returned", [paid("R2", 5), paid("R1", 65)]);
  await account("consumer", "late", [paid("L1", 75), paid("L2", 5)]);
  await account("consumer", "pending", [paid("P1", 15)]);
  await account("consumer", "partial", [paid("K1", 76, { payment: "partially_refunded", netPaidPence: 400 })]);
  await account("consumer", "ambiguous", [paid("X", 80), paid("X", 5)]);
  await account("consumer", "truncated", [paid("T", 80)], 12);
  await account("consumer", "test-buy", [paid("T1", 90, { test: true })]);
  await account("consumer", "cancelled", [paid("C", 90, { status: "Cancelled" })]);
  const cohort = await paidCohort(env);
  assert.deepEqual({ eligible: cohort.eligibleCount, second: cohort.secondOrderCount, pending: cohort.pendingCount, incomplete: cohort.incompleteCount },
    { eligible: 3, second: 1, pending: 1, incomplete: 2 });
  assert.equal(cohort.rate, 1 / 3);
  assert.equal((await paidCohort({ ...env, CRM_CONSUMER_LIVE: "0" })).eligibleCount, 0);
});

test("refill and first-order reviews require delivered bag evidence and keep permissions and contact holds scoped", async () => {
  const id = "customer-a";
  await account("consumer", id, [paid("SC-1", 18, { coffee: bag, deliveredAt: now - 16 * DAY })]);
  let cases = await list("consumer", id);
  assert.deepEqual(cases.map(c => [c.type, c.status]), [["second_order", "held"]]);
  assert.match(cases[0].blockedReason, /permission/);
  await run("INSERT INTO crm_delivery_contacts VALUES('consumer',?,'email',?,'a-hash','rev',?,'admin','fixture')", id, id + "@fixture.home.arpa", now - DAY);
  await run("INSERT INTO crm_delivery_consent VALUES('consumer',?,'email','second-order','a-hash',1,?,'admin','fixture')", id, now - DAY);
  assert.equal((await list("consumer", id))[0].status, "ready");
  await run("INSERT INTO crm_delivery_optouts VALUES('email','a-hash',?)", now);
  assert.equal((await list("consumer", id))[0].status, "held");
  await run("DELETE FROM crm_delivery_optouts WHERE destination_hash='a-hash'");
  await update("consumer", id, { type: "contact", note: "Called about this order." });
  assert.equal((await list("consumer", id))[0].status, "held");
  assert.equal(await crmContactHeld(env, "wholesale", "live", id), false);
  assert.equal(await crmContactHeld(env, "consumer", "preview", id), false);
  await run("UPDATE crm_contacts_log SET at=? WHERE external_id=?", now - 3 * DAY, id);
  await run("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'", now - DAY);
  assert.match((await list("consumer", id))[0].blockedReason, /fresh source/);
  await assert.rejects(update("consumer", id, { type: "contact", note: "Log" }), /Refresh the source/);
  await run("UPDATE crm_sources SET last_sync_at=? WHERE id='consumer'", now);
  const latest = paid("SC-2", 24, { coffee: bag, deliveredAt: now - 20 * DAY });
  await account("consumer", id, [latest, paid("SC-0", 52, { coffee: bag })]);
  const [refill] = await list("consumer", id);
  assert.equal(refill.type, "refill");
  assert.equal(refill.status, "held"); // Consent for the first purchase does not permit repeat reminders.
  await run("INSERT INTO crm_delivery_consent VALUES('consumer',?,'email','refill','a-hash',1,?,'admin','fixture')", id, now - DAY);
  assert.equal((await list("consumer", id))[0].status, "ready");
  await run(`INSERT INTO crm_delivery_outbox(id,source,external_id,channel,occasion,purpose,request_key,intent_hash,event_key,
    destination_hash,contact_revision,subject,text,state,created_at,created_by,next_attempt_at)
    VALUES('old-send','consumer',?,'email','refill','marketing','request','intent','order:SC-2','a-hash','rev','Fixture','Fixture','sent',?,'fixture',?)`, id, now, now);
  assert.match((await list("consumer", id))[0].blockedReason, /already recorded/);
  await account("consumer", id, [{ ...latest, deliveredAt: undefined }, paid("SC-0", 52, { coffee: bag })]);
  assert.deepEqual(await list("consumer", id), []);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first("n"), 1); // Only the manually seeded receipt.
});

test("indexed reorder reviews include newer candidates beyond the first 200 and page every eligible record", async () => {
  const generation = 13;
  const older = Array.from({ length: 205 }, (_, i) => ({
    id: "older-" + String(i).padStart(3, "0"),
    orders: [paid("old-" + i, 53, { coffee: bag, deliveredAt: now - 52 * DAY })],
  }));
  const newest = [
    { id: "ready-after-200", orders: [paid("ready-bag", 21, { coffee: bag, deliveredAt: now - 20 * DAY })] },
    { id: "fresh-future", orders: [paid("fresh-bag", 16, { coffee: bag, deliveredAt: now - 15 * DAY })] },
    { id: "outside-review", orders: [paid("outside-bag", 61, { coffee: bag, deliveredAt: now - 60 * DAY })] },
    { id: "not-reorderable", orders: [paid("unavailable-bag", 22, { coffee: { ...bag, availableForReorder: false }, deliveredAt: now - 21 * DAY })] },
  ];
  for (const batch of [older, newest]) {
    await run(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,orders_json)
      SELECT 'consumer',?,value->>'$.id',value->>'$.id',value->>'$.id',(value->>'$.id')||'@fixture.home.arpa','active',
        json_array_length(value,'$.orders'),value->>'$.orders[0].at',value->'$.orders'
      FROM json_each(?)`, generation, JSON.stringify(batch));
  }
  await run("UPDATE crm_sources SET generation=?,active_generation=? WHERE id='consumer'", generation, generation);
  try {
    await migrateCrmReorderReview(env);
    await run(`INSERT INTO crm_delivery_contacts VALUES('consumer','ready-after-200','email','ready-after-200@fixture.home.arpa','large-hash','rev',?,'admin','fixture'),
      ('consumer','fresh-future','email','fresh-future@fixture.home.arpa','future-hash','rev',?,'admin','fixture')`, now - DAY, now - DAY);
    await run(`INSERT INTO crm_delivery_consent VALUES('consumer','ready-after-200','email','second-order','large-hash',1,?,'admin','fixture'),
      ('consumer','fresh-future','email','second-order','future-hash',1,?,'admin','fixture')`, now - DAY, now - DAY);
    const read = (status, page = 0, bindings = env) => handleCrmFollowups(
      new Request(`https://admin.invalid/?category=orders&status=${status}&page=${page}&casesOnly=1`),
      bindings, "followups", actor).then(response => response.json());
    const ready = await read("ready");
    assert.deepEqual(ready.followUps.map(item => [item.id, item.type]), [["consumer:ready-after-200", "second_order"]]);
    assert.equal(ready.hasMore, false);
    assert.deepEqual((await read("upcoming")).followUps.map(item => item.id), ["consumer:fresh-future"]);
    assert.deepEqual((await list("consumer", "ready-after-200")).map(item => item.dueAt), ready.followUps.map(item => item.dueAt));

    const ids = [];
    for (let page = 0; page < 6; page++) {
      const held = await read("held", page);
      assert.equal(held.hasMore, page < 5);
      ids.push(...held.followUps.map(item => item.id));
    }
    assert.deepEqual(ids, older.map(item => "consumer:" + item.id));
    await run("INSERT INTO crm_delivery_optouts VALUES('email','large-hash',?)", now);
    assert.deepEqual((await read("ready")).followUps, []);
    assert.deepEqual((await read("held", 5)).followUps.map(item => item.id).slice(-1), ["consumer:ready-after-200"]);
    assert.deepEqual((await read("held", 0, { ...env, CRM_CONSUMER_LIVE: "0" })).followUps, []);
  } finally {
    await run("UPDATE crm_sources SET generation=1,active_generation=1 WHERE id='consumer'");
    await run("DELETE FROM crm_profiles WHERE source='consumer' AND generation=?", generation);
    await run("DELETE FROM crm_delivery_contacts WHERE external_id IN ('ready-after-200','fresh-future')");
    await run("DELETE FROM crm_delivery_consent WHERE external_id IN ('ready-after-200','fresh-future')");
    await run("DELETE FROM crm_delivery_optouts WHERE destination_hash='large-hash'");
  }
});

test("standing and missed runs are per location, overdue invoices respect ownership, payment and UK due dates", async () => {
  const business = "cafe";
  await account("wholesale", business);
  await account("wholesale", "other-cafe");
  await saveWholesale("customer", business, { business: "Fixture Cafe", locations: [{ id: "bar", name: "Bar" }] });
  for (const days of [35, 28, 21]) await order("bar-" + days, business, "bar", days);
  await order("next-open", business, "primary", 1, { status: "New", standing: { every: 1 }, dispatchDate: day(2) });
  await order("late-open", business, "other", 10, { status: "Ready", standing: { every: 1 }, dispatchDate: day(-1) });
  await order("today-open", business, "third", 8, { status: "Ready", standing: { every: 2 }, dispatchDate: day(0) });
  await order("foreign", "other-cafe", "private-place", 20);
  await invoice(business, "INV-OK", "bar-21", day(-1));
  await invoice(business, "INV-FOREIGN", "foreign", day(-4));
  await invoice(business, "INV-DUE-TODAY", "bar-28", day(0));
  await invoice(business, "INV-PAID", "bar-35", day(-4), 1);
  const all = await list("wholesale", business);
  const standings = Object.fromEntries(all.filter(c => c.type === "standing_order").map(c => [c.locationId, c]));
  assert.equal(standings.primary.status, "upcoming");
  assert.equal(standings.other.status, "ready");
  assert.equal(standings.other.reason, "Standing order needs review");
  assert.equal(standings.third.reason, "Standing delivery due today");
  assert.deepEqual(all.filter(c => c.type === "missed_order").map(c => c.locationId), ["bar"]);
  assert.deepEqual(all.filter(c => c.type === "invoice").map(c => [c.locationId, c.detail]), [["bar", "INV-OK · £12.00"]]);
  await update("wholesale", business, { type: "hold_care", locationId: "bar", note: "Wrong bag received" });
  const held = await list("wholesale", business);
  assert.equal(held.find(c => c.locationId === "bar" && c.type === "invoice").status, "held");
  assert.equal(held.find(c => c.locationId === "bar" && c.type === "care_case").status, "ready");
  assert.equal(held.find(c => c.locationId === "primary").status, "upcoming");
  assert.equal(await crmContactHeld(env, "wholesale", "live", business, "primary"), false);
  assert.equal(await crmContactHeld(env, "wholesale", "live", business), true);
  const hold = await db.prepare("SELECT id FROM crm_followup_holds WHERE external_id=?").bind(business).first("id");
  await assert.rejects(update("wholesale", business, { type: "resolve_care", holdId: hold, locationId: "primary" }), /hold changed/i);
  await update("wholesale", business, { type: "resolve_care", holdId: hold, locationId: "bar" });
  await assert.rejects(update("wholesale", business, { type: ["contact"], note: "invalid" }), /Choose a follow-up/);
  assert.equal(await crmContactHeld(env, "wholesale", "live", business), false);
  const live = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,
    fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,created_at,updated_at)
    SELECT 'production','fixture','Fixture','',seq,'fixture','f','{}','p','s','test','{}','[]','g',1,'linked',?,?
    FROM wholesale_invoices WHERE invoice_number='INV-OK' RETURNING id`).bind(now, now).first("id");
  assert.equal((await list("wholesale", business)).some(c => c.type === "invoice"), false); // Live balance not yet confirmed.
  await run(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date)
    VALUES(?,'part-paid',550,650,?,?,?)`, live, now, now, day(-1));
  assert.equal((await list("wholesale", business)).find(c => c.type === "invoice").detail, "INV-OK · £5.50");
  await run("UPDATE quickbooks_observations SET status='paid',outstanding_pence=0,paid_pence=1200 WHERE export_id=?", live);
  assert.equal((await list("wholesale", business)).some(c => c.type === "invoice"), false);
  await run("UPDATE crm_features SET enabled=0 WHERE id='sources.wholesale'");
  assert.deepEqual(await list("wholesale", business), []);
  await enable("sources.wholesale");
});

test("holds at a removed location can be resolved by ID within their original scope", async () => {
  const id = "former-branch-cafe";
  await account("wholesale", id);
  await saveWholesale("customer", id, { business: "Fixture Cafe", locations: [{ id: "bar", name: "Bar" }] });
  await update("wholesale", id, { type: "hold_care", locationId: "bar", note: "Check the delivery before calling." });
  const holdId = await db.prepare("SELECT id FROM crm_followup_holds WHERE external_id=?").bind(id).first("id");
  await saveWholesale("customer", id, { business: "Fixture Cafe", locations: [] });
  await assert.rejects(update("wholesale", id, { type: "contact", locationId: "bar", note: "Called." }), /Choose a location/);
  await assert.rejects(update("wholesale", id, { type: "resolve_care", holdId }), /hold changed/i);
  await update("wholesale", id, { type: "resolve_care", locationId: "bar", holdId });
  await assert.rejects(update("wholesale", id, { type: "resolve_care", locationId: "bar", holdId }), /hold changed/i);
  assert.equal(await db.prepare("SELECT COUNT(*) AS total FROM crm_contacts_log WHERE external_id=? AND type='resolve_care' AND location_id='bar'")
    .bind(id).first("total"), 1);
});

test("a completed consumer source refresh replaces the indexed review when the latest purchase changes", async t => {
  const id = "projection-refresh";
  const orders = [paid("first-bag", 21, { coffee: bag, deliveredAt: now - 20 * DAY })];
  const nativeFetch = globalThis.fetch;
  const feed = t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return nativeFetch(input, options);
    assert.equal(url.hostname, "strangers-coffee-retail-demo.magicloom512.chatgpt.site");
    assert.equal(url.pathname, "/api/control/consumer/crm");
    assert.equal(options.method, "GET");
    return Response.json({ schemaVersion: 1, mode: "live", nextCursor: null, profiles: [{
      externalId: id, name: id, email: null, status: "active", orderCount: orders.length,
      lastOrderAt: orders[0].at, netPaidPence: 1800, outstandingPence: 0, orders,
    }] });
  });
  await syncCrm(env, { force: true });
  assert.ok((await listCrmFollowups(env)).some(item => item.id === "consumer:" + id && item.type === "second_order"));
  const firstGeneration = await db.prepare("SELECT active_generation FROM crm_sources WHERE id='consumer'").first("active_generation");
  orders.unshift(paid("latest-bag", 1, { status: "Preparing" }));
  await syncCrm(env, { force: true });
  assert.equal(await db.prepare("SELECT active_generation FROM crm_sources WHERE id='consumer'").first("active_generation"), firstGeneration + 1);
  assert.ok(!(await listCrmFollowups(env)).some(item => item.id === "consumer:" + id));
  assert.deepEqual(await list("consumer", id), []);
  assert.equal(feed.mock.calls.filter(call => String(call.arguments[0]).includes("/api/control/consumer/crm")).length, 2);
});
