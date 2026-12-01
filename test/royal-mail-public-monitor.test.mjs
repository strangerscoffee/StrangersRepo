import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  stdin: { resolveDir: root, contents: `
    export { refreshRoyalMailPublicTracking } from "./src/wholesale/publicTrackingMonitor";
    export { readRoyalMailDispatchView } from "./src/wholesale/royalMailDispatchView";
    export { shippingFingerprint } from "./src/wholesaleRoyalMail";
  ` },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { refreshRoyalMailPublicTracking, readRoyalMailDispatchView, shippingFingerprint } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const { applySchema } = await loadSchemaModule();
const bookingKey = "fixture-click-drop-key";
const account = createHash("sha256").update(bookingKey).digest("base64");
const orderId = n => "WS-" + String(n).padStart(32, "0");
const number = n => "AB" + String(n).padStart(9, "0") + "GB";
const now = Date.now();
const hour = 3600_000;

async function setup(t) {
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: "public-tracking", compatibilityDate: "2026-10-01",
    manifest: { modulesRoot: root, mainModule: "index.js", modules: {
      "index.js": { type: "esm", contents: 'export default {fetch() { return new Response("fixture"); }};' },
    } },
    env: { DB: { type: "d1", name: "public-tracking" } },
  } }] });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await applySchema({ DB: db });
  const env = {
    DB: db, WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: bookingKey, WHOLESALE_ROYAL_MAIL_SERVICE_CODE: "TPS48",
    WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: "yes",
    ROYAL_MAIL_BROWSER: { quickAction() { throw Error("Unexpected browser access from fixture"); } },
  };
  const sql = (query, ...values) => db.prepare(query).bind(...values);
  const check = (observer, at = now) => refreshRoyalMailPublicTracking(env, at, observer);
  const observation = n => sql("SELECT * FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?", orderId(n)).first();
  async function order(n, overrides = {}, shipment = {}) {
    const data = { preview: false, customerId: "fixture", business: "Private Café", delivery: "Delivery",
      status: "Ready", createdAt: now - hour, ...overrides };
    const {
      reference = orderId(n), tracking = number(n), booking = account, state = "labelled",
      provider = n, review = 0, fingerprint = await shippingFingerprint(data), weight = 1000,
    } = shipment;
    await db.batch([
      sql("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)",
        orderId(n), JSON.stringify(data), now - hour),
      sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,
          weight_grams,updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection,review_required)
        VALUES(?,?,'fixture-booking',1,?,?,?,?,?,?,?,?,?)`,
        reference, state, provider, tracking, weight, now - hour, now - hour, now - hour, fingerprint, booking, review),
    ]);
  }
  return { db, env, sql, check, observation, order };
}

test("only a current, unambiguous, real parcel on the active booking account gets a public observation", async t => {
  const { db, env, sql, check, observation, order } = await setup(t);
  await order(1);
  await order(2, { preview: true });
  await order(3, {}, { booking: "retired-connection" });
  await order(4, {}, { tracking: "unsafe/fixture" });
  await order(5, { delivery: "Collection" });
  await order(6, { status: "Cancelled" });
  await order(7, {}, { review: 1 });
  await order(8, { trackingUrl: "https://another-carrier.example/parcel" });
  await order(9, {}, { tracking: number(10) });
  await order(10);
  await order(11, {}, { reference: orderId(11) + "-B1", fingerprint: "superseded-plan" });
  await order(12, {}, { reference: orderId(12) + "-B1" });
  const currentFingerprint = await sql("SELECT shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?", orderId(12)+"-B1")
    .first("shipping_fingerprint");
  await db.batch([11,12].map(n => sql(`INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint)
    VALUES(?,'current','[1000,1000]',?)`, orderId(n), currentFingerprint)));
  const seen = [];
  const read = async (browser, reference) => {
    assert.equal(browser, env.ROYAL_MAIL_BROWSER);
    seen.push(reference);
    return { kind: "observed", status: "delivered" };
  };
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING = "no";
  await check(read);
  assert.deepEqual(seen, []);
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING = "yes";
  await check(read);
  assert.deepEqual(seen.sort(), [number(1), number(12)]);
  const row = await observation(1);
  assert.equal(row.status, "delivered");
  assert.equal(row.last_result, "observed");
  assert.ok(row.checked_at && row.observed_at);
  const shipment = await sql("SELECT * FROM wholesale_royal_mail_shipments WHERE order_id=?", orderId(1)).first();
  const view = (key, include, settings = env) => readRoyalMailDispatchView(settings, { status: "Ready" },
    [{ id: orderId(1), number: 1, changed: false, shipment }], { booking: { key } }, include);
  const admin = await view(bookingKey, true);
  assert.deepEqual(admin.parcels[0].publicTracking,
    { status: "delivered", result: "observed", checkedAt: row.checked_at, observedAt: row.observed_at });
  assert.equal(admin.confirmed, 0, "a public page cannot confirm carrier custody");
  for (const restricted of [await view("different-account", true), await view(bookingKey, false),
    await view(bookingKey, true, { ...env, WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: "no" })]) {
    assert.equal(restricted.parcels[0].publicTracking, undefined);
  }
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_public_tracking").first("count(*)"), 2);
  await check(read, now + 48 * hour);
  assert.equal(seen.length, 2, "delivered parcels finish monitoring");
  assert.equal(await sql("SELECT json_extract(data,'$.status') AS status FROM wholesale_preview WHERE id=?", orderId(1)).first("status"), "Ready");
  for (const table of ["wholesale_royal_mail_custody","wholesale_royal_mail_scan_checks","wholesale_invoices","wholesale_email_outbox"]) {
    assert.equal(await sql("SELECT count(*) AS n FROM " + table).first("n"), 0, table);
  }
});

test("overlapping runs and a rebooked label cannot publish an earlier parcel response", async t => {
  const { sql, check, observation, order } = await setup(t);
  await order(1);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  const slowCheck = check(async (_browser, ref) => {
    calls.push(ref);
    entered.resolve();
    await release.promise;
    return { kind: "observed", status: "delivered" };
  });
  try {
    await Promise.race([entered.promise, slowCheck.then(() => { throw Error("Expected a lookup"); })]);
    await check(async (_browser, ref) => { calls.push(ref); return { kind: "unavailable" }; });
    await sql("UPDATE wholesale_royal_mail_shipments SET operation='replacement',tracking_number=?,provider_id=42 WHERE order_id=?",
      number(42), orderId(1)).run();
  } finally {
    release.resolve();
    await slowCheck;
  }
  assert.equal((await observation(1))?.status ?? null, null);
  await check(async (_browser, ref) => { calls.push(ref); return { kind: "observed", status: "awaiting" }; }, now + 2 * hour);
  assert.deepEqual(calls, [number(1), number(42)]);
  const row = await observation(1);
  assert.equal(row.booking_operation, "replacement");
  assert.equal(row.number, number(42));
  assert.equal(row.status, "awaiting");
});

test("a rate limit pauses other parcels and an unavailable read preserves the last observed status", async t => {
  const { sql, check, observation, order } = await setup(t);
  await order(1);
  const calls = [];
  const read = result => async (_browser, ref) => { calls.push(ref); return result; };
  await check(read({ kind: "observed", status: "in-transit" }));
  const first = await observation(1);
  const next = first.next_at + hour;
  await check(read({ kind: "rate-limited" }), next);
  const paused = await sql("SELECT pause_until FROM wholesale_royal_mail_public_monitor WHERE id=1").first("pause_until");
  assert.ok(paused > next);
  const rateLimited = await observation(1);
  assert.equal(rateLimited.last_result, "rate-limited");
  assert.equal(rateLimited.status, "in-transit");
  assert.equal(rateLimited.observed_at, first.observed_at);
  await order(2);
  await check(read({ kind: "observed", status: "delivered" }), paused - 1);
  assert.deepEqual(calls, [number(1), number(1)], "a different parcel honours the shared pause");
  const resumed = Math.max(paused, rateLimited.next_at) + hour;
  await check(read({ kind: "unavailable" }), resumed);
  assert.ok(calls.includes(number(2)));
  const unavailable = await observation(1);
  assert.equal(unavailable.last_result, "unavailable");
  assert.equal(unavailable.status, "in-transit");
  assert.equal(unavailable.observed_at, first.observed_at);
});

test("a challenged multi-box lookup honours the carrier wait, then checks each current box independently", async t => {
  const { db, sql, order, check } = await setup(t);
  const parent = orderId(1);
  const booking = parent + "-C2";
  await order(1, {}, { reference: booking, weight: 2000 });
  const fingerprint = await sql("SELECT shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?", booking).first("shipping_fingerprint");
  const numbers = [number(1), number(2)];
  await db.batch([
    sql("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,'plan','[1000,1000]',?)", parent, fingerprint),
    sql("UPDATE wholesale_royal_mail_shipments SET package_numbers=?,package_weights='[1000,1000]' WHERE order_id=?", JSON.stringify(numbers), booking),
    ...numbers.map((tracking, i) => sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,
        provider_id,tracking_number,weight_grams,updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection,consignment_of)
      VALUES(?,'labelled','fixture-booking',1,1,?,1000,?,?,?,?,?,?)`,
      parent + "-B" + (i+1), tracking, now-hour, now-hour, now-hour, fingerprint, account, booking)),
  ]);
  const calls = [];
  await check(async (_browser, ref) => { calls.push(ref); return { kind: "blocked", retryAfterMs: 48 * hour }; });
  assert.deepEqual(calls, [number(1)], "a challenge also stops the remainder of this collection");
  const retryAt = await sql("SELECT pause_until FROM wholesale_royal_mail_public_monitor WHERE id=1").first("pause_until");
  assert.ok(retryAt >= now + 48 * hour);
  const observe = async (_browser, ref) => { calls.push(ref); return { kind: "observed", status: "delivered" }; };
  await check(observe, retryAt - 1);
  assert.equal(calls.length, 1);
  await check(observe, retryAt);
  assert.deepEqual(calls.slice(1).sort(), numbers);
  const rows = await sql("SELECT shipment_id,status FROM wholesale_royal_mail_public_tracking ORDER BY shipment_id").all();
  assert.deepEqual(rows.results.map(row => [row.shipment_id, row.status]), [[parent+"-B1","delivered"],[parent+"-B2","delivered"]]);
});

test("three unreadable pages pause checks for six hours and stale fingerprints do not spend a lookup", async t => {
  const { order, sql, check, observation } = await setup(t);
  await order(1, {}, { fingerprint: "older-order" });
  for (const n of [2,3,4,5,6]) await order(n);
  const seen = [];
  const unreadable = async (_browser, ref) => { seen.push(ref); return { kind: "unavailable" }; };
  await check(unreadable);
  assert.deepEqual(seen, [number(2),number(3),number(4)]);
  const paused = await sql("SELECT pause_until FROM wholesale_royal_mail_public_monitor WHERE id=1").first("pause_until");
  assert.equal(paused, now + 6 * hour);
  await check(unreadable, paused-1);
  assert.equal(seen.length, 3);

  await check(async (_browser, ref) => {
    seen.push(ref);
    return ref === number(5) ? { kind: "observed", status: "in-transit" } : { kind: "unavailable" };
  }, paused);
  assert.equal(seen.length, 6);
  assert.equal((await observation(5)).status, "in-transit");
  await order(7);
  await check(unreadable, paused + hour);
  assert.ok(seen.includes(number(7)), "a mixed batch keeps the normal schedule");
});
