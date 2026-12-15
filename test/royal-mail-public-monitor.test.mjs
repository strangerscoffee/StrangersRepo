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
    export { observeRoyalMailPublicPage } from "./src/royalMailPublicPage";
    export { refreshRoyalMailPublicTracking, requestPublicTrackingCheck } from "./src/wholesale/publicTrackingMonitor";
    export { readRoyalMailDispatchView } from "./src/wholesale/royalMailDispatchView";
    export { shippingFingerprint } from "./src/wholesaleRoyalMail";
    export { packingBasis } from "./src/royalMailBoxContents";
    export { dispatchQueue } from "./src/wholesale/dispatchQueue";
    export { handleWholesaleAdmin } from "./src/wholesale";
    export { customerParcelDeliveries, customerDeliveryFields, wholesaleDeliveryProgress } from "./src/wholesale/customerParcels";
    export { handleStaffOrders } from "./src/staffOrders";
  ` },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { observeRoyalMailPublicPage, refreshRoyalMailPublicTracking, requestPublicTrackingCheck, readRoyalMailDispatchView, shippingFingerprint, packingBasis, dispatchQueue, handleWholesaleAdmin, handleStaffOrders,
  customerParcelDeliveries, customerDeliveryFields, wholesaleDeliveryProgress } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const { applySchema } = await loadSchemaModule();
const bookingKey = "fixture-click-drop-key";
const account = createHash("sha256").update(bookingKey).digest("base64");
const orderId = n => "WS-" + String(n).padStart(32, "0");
const number = n => "AB" + String(n).padStart(9, "0") + "GB";
const now = Date.now();
const hour = 3600_000;

async function setup(t, bookedAt = now - hour) {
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
  const waits = [];
  const check = (observer, at = now, scheduledAt = at) => refreshRoyalMailPublicTracking(env, at, observer, scheduledAt, async ms => { waits.push(ms); });
  const observation = n => sql("SELECT * FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?", orderId(n)).first();
  async function order(n, overrides = {}, shipment = {}) {
    const data = { preview: false, customerId: "fixture", business: "Private Café", delivery: "Delivery",
      status: "Ready", createdAt: bookedAt, ...overrides };
    const {
      reference = orderId(n), tracking = number(n), booking = account, state = "labelled",
      provider = n, review = 0, fingerprint = await shippingFingerprint(data), weight = 1000,
    } = shipment;
    await db.batch([
      sql("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)",
        orderId(n), JSON.stringify(data), bookedAt),
      sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,
          weight_grams,updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection,review_required)
        VALUES(?,?,'fixture-booking',1,?,?,?,?,?,?,?,?,?)`,
        reference, state, provider, tracking, weight, bookedAt, bookedAt, bookedAt, fingerprint, booking, review),
    ]);
  }
  return { db, env, sql, check, observation, order, waits };
}

test("customer delivery status covers single parcels and every current box across list and detail reads", async t => {
  const { db, env, sql, order, check } = await setup(t);
  const trackingUrl = ref => "https://www.royalmail.com/track-your-item#/tracking-results/" + ref;
  await order(1, { status: "Dispatched", trackingUrl: trackingUrl(number(1)) });
  await order(2, { status: "Dispatched" }, { reference: orderId(2) + "-B1" });
  const multiId = orderId(2);
  const fingerprint = await sql("SELECT shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?", multiId + "-B1").first("shipping_fingerprint");
  await db.batch([
    sql("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,'current','[1000,1000]',?)", multiId, fingerprint),
    sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,
      weight_grams,updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection)
      VALUES(?,'labelled','second-booking',1,3,?,1000,?,?,?,?,?)`,
      multiId + "-B2", number(3), now-hour, now-hour, now-hour, fingerprint, account),
  ]);
  const refs = [1,2].map(n => ({ id: orderId(n), status: "Dispatched", version: 1 }));
  const orders = await Promise.all(refs.map(async ref => ({ ...JSON.parse(await sql("SELECT data FROM wholesale_preview WHERE id=?", ref.id).first("data")), ...ref })));
  const fields = async (settings = env, customer = "fixture", snapshots = orders) => {
    const parcels = await customerParcelDeliveries(settings, customer, snapshots);
    return refs.map(ref => customerDeliveryFields(parcels.get(ref.id)));
  };
  await check(async (_browser, ref) => ({ kind: "observed", status: ref === number(3) ? "in-transit" : "delivered" }));
  const [single, partial] = await fields();
  assert.deepEqual(single, { deliveryProgress: { delivered: 1, total: 1 } }, "single orders keep their original trackingUrl");
  assert.deepEqual(partial.deliveryProgress, { delivered: 1, total: 2 });
  assert.deepEqual(partial.deliveryParcels.map(box => box.status), ["delivered","in_transit"]);
  assert.deepEqual(partial.deliveryParcels.map(box => box.trackingUrl), [trackingUrl(number(2)), trackingUrl(number(3))]);
  assert.deepEqual([...(await wholesaleDeliveryProgress(env, refs)).values()], [single.deliveryProgress, partial.deliveryProgress]);
  assert.deepEqual(await fields(env, "another-customer", orders.map(o => ({ ...o, customerId: "another-customer" }))), [{},{}]);
  assert.deepEqual(await fields(env, "fixture", orders.map(o => ({ ...o, version: 99 }))), [{},{}]);
  for (const settings of [
    { ...env, WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: "retired-booking-key" }, { ...env, WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: "no" },
  ]) assert.deepEqual((await fields(settings)).map(item => item.deliveryProgress), [undefined,undefined]);
  await sql("UPDATE wholesale_royal_mail_public_tracking SET status='delivered' WHERE shipment_id=?", multiId + "-B2").run();
  assert.deepEqual((await fields())[1].deliveryProgress, { delivered: 2, total: 2 });
  await sql("UPDATE wholesale_royal_mail_public_tracking SET status='exception',returned_at=observed_at WHERE shipment_id IN (?,?)",orderId(1),multiId+"-B1").run();
  const [singleReturn, partialReturn] = await fields();
  assert.deepEqual(singleReturn,{deliveryIssue:"returned"});
  assert.deepEqual(partialReturn.deliveryProgress,{delivered:1,total:2});
  assert.deepEqual(partialReturn.deliveryParcels.map(box => box.status),["returned","delivered"]);
  await sql("UPDATE wholesale_royal_mail_public_tracking SET returned_at=NULL,status='delivered' WHERE shipment_id IN (?,?)",orderId(1),multiId+"-B1").run();
  await sql("UPDATE wholesale_royal_mail_shipments SET destination_postcode='DIFFERENT' WHERE order_id=?", multiId + "-B1").run();
  assert.deepEqual((await fields())[1], {}, "conflicting destinations require review");
  await sql("UPDATE wholesale_royal_mail_shipments SET destination_postcode=NULL WHERE order_id=?", multiId + "-B1").run();
  await sql("UPDATE wholesale_royal_mail_box_plans SET contents=? WHERE order_id=?", JSON.stringify({ basis: "superseded contents" }), multiId).run();
  assert.deepEqual((await fields())[1], {}, "an amended plan cannot mark the shipped order delivered");
  await sql("UPDATE wholesale_royal_mail_box_plans SET contents=NULL WHERE order_id=?", multiId).run();
  await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Delivered', carrier_event_at=? WHERE order_id=?",
    new Date(now-hour/2).toISOString(), multiId + "-B1").run();
  await sql("UPDATE wholesale_royal_mail_public_tracking SET status='exception' WHERE shipment_id=?", multiId + "-B1").run();
  const latest = (await fields())[1];
  assert.deepEqual(latest.deliveryProgress, { delivered: 1, total: 2 });
  assert.equal(latest.deliveryParcels[0].status, "exception", "latest carrier exception supersedes the earlier delivery event");
  await sql("UPDATE wholesale_royal_mail_shipments SET review_required=1 WHERE order_id=?", multiId + "-B1").run();
  assert.deepEqual((await fields())[1].deliveryProgress, { delivered: 1, total: 2 }, "a held box still counts towards the order total");
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='rebooked' WHERE order_id=?", multiId + "-B2").run();
  assert.equal((await fields())[1].deliveryProgress, undefined);
  await sql("UPDATE wholesale_preview SET version=2,data=json_set(data,'$.trackingUrl','https://another-courier.example/item') WHERE id=?", orderId(1)).run();
  assert.deepEqual((await fields(env, "fixture", [{ ...orders[0], version: 2 }]))[0], {});
  assert.equal(await sql("SELECT COUNT(*) FROM wholesale_invoices").first("COUNT(*)"), 0);
});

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
  assert.deepEqual(admin.deliveryProgress, { delivered: 1, total: 1 });
  const headline = globalThis.SCWholesalePreparation.royalMailScanStage(admin);
  assert.equal(headline.title, "Review dispatch");
  assert.match(headline.detail, /delivered.*acceptance scan is missing/i);
  assert.equal(admin.confirmed, 0, "a display status alone cannot confirm carrier custody");
  for (const restricted of [await view("different-account", true), await view(bookingKey, false),
    await view(bookingKey, true, { ...env, WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: "no" })]) {
    assert.equal(restricted.parcels[0].publicTracking, undefined);
    assert.equal(restricted.deliveryProgress, undefined);
  }
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_public_tracking").first("count(*)"), 2);
  await check(read, now + 48 * hour);
  assert.equal(seen.length, 2, "delivered parcels finish monitoring");
  assert.equal(await sql("SELECT json_extract(data,'$.status') AS status FROM wholesale_preview WHERE id=?", orderId(1)).first("status"), "Ready");
  for (const table of ["wholesale_royal_mail_custody","wholesale_royal_mail_scan_checks","wholesale_invoices","wholesale_email_outbox"]) {
    assert.equal(await sql("SELECT count(*) AS n FROM " + table).first("n"), 0, table);
  }
});

test("overlapping private reads and a rebooked label cannot publish an earlier parcel response", async t => {
  const { env, sql, check, observation, order } = await setup(t);
  await order(1);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  delete env.ROYAL_MAIL_BROWSER;
  env.ROYAL_MAIL_TRACKING_READ = { async fetch(url, init) {
    assert.equal(url, "https://royal-mail-tracking.internal/v1/observe");
    const { reference } = JSON.parse(init.body);
    calls.push(reference);
    if (reference === number(1)) {
      entered.resolve();
      await release.promise;
      return Response.json({ kind: "observed", status: "in-transit", royalMailHasParcel: true });
    }
    return Response.json({ kind: "observed", status: "awaiting" });
  } };
  const local = () => assert.fail("The private reader owns lookups");
  const slowCheck = check(local);
  try {
    await Promise.race([entered.promise, slowCheck.then(() => { throw Error("Expected a lookup"); })]);
    await check(local);
    await sql("UPDATE wholesale_royal_mail_shipments SET operation='replacement',tracking_number=?,provider_id=42 WHERE order_id=?",
      number(42), orderId(1)).run();
  } finally {
    release.resolve();
    await slowCheck;
  }
  assert.equal((await observation(1))?.status ?? null, null);
  await check(local, now + 2 * hour);
  assert.deepEqual(calls, [number(1), number(42)]);
  const row = await observation(1);
  assert.equal(row.booking_operation, "replacement");
  assert.equal(row.number, number(42));
  assert.equal(row.status, "awaiting");
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody").first("count(*)"), 0);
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
  const {pause_until: paused, pause_reason: pauseReason} = await sql("SELECT pause_until,pause_reason FROM wholesale_royal_mail_public_monitor WHERE id=1").first();
  assert.equal(paused, next + hour);
  assert.equal(pauseReason, "unknown-rate-limited");
  const rateLimited = await observation(1);
  assert.equal(rateLimited.last_result, "rate-limited");
  assert.equal(rateLimited.failure_source, null);
  assert.equal(rateLimited.status, "in-transit");
  assert.equal(rateLimited.observed_at, first.observed_at);
  await order(2);
  await check(read({ kind: "observed", status: "delivered" }), paused - 1);
  assert.deepEqual(calls, [number(1), number(1)], "a different parcel honours the shared pause");
  const resumed = Math.max(paused, rateLimited.next_at) + hour;
  await check(read({ kind: "observed", status: "awaiting" }), resumed);
  assert.deepEqual(calls.slice(2), [number(2)], "only one recovery probe runs");
  await check(read({ kind: "unavailable" }), resumed + 15 * 60_000);
  const unavailable = await observation(1);
  assert.equal(unavailable.last_result, "unavailable");
  assert.equal(unavailable.status, "in-transit");
  assert.equal(unavailable.observed_at, first.observed_at);
});

test("a challenged multi-box lookup honours the carrier wait, then checks each current box independently", async t => {
  const { db, env, sql, order, check } = await setup(t);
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
  for (const ref of [parent, booking, parent+"-B1"]) assert.equal(await requestPublicTrackingCheck(env, ref), "scheduled");
  assert.equal(await requestPublicTrackingCheck(env, parent+"-B3"), "ineligible");
  const calls = [];
  await check(async (_browser, ref) => { calls.push(ref); return { kind: "blocked", retryAfterMs: 48 * hour }; });
  assert.deepEqual(calls, [number(1)], "a challenge also stops the remainder of this collection");
  const retryAt = await sql("SELECT pause_until FROM wholesale_royal_mail_public_monitor WHERE id=1").first("pause_until");
  assert.ok(retryAt >= now + 48 * hour);
  assert.deepEqual(await requestPublicTrackingCheck(env, parent), {
    queued: 0, checking: 0, delay: { count: 2, reason: "tracking-pause", retryAt },
  }, "a shared pause applies even to the box with no first observation");
  assert.deepEqual(await requestPublicTrackingCheck(env, parent+"-B2"), {
    queued: 0, checking: 0, delay: { count: 1, reason: "tracking-pause", retryAt },
  });
  const clock = t.mock.method(Date, "now", () => retryAt);
  const boxDue = at => sql("UPDATE wholesale_royal_mail_public_tracking SET next_at=? WHERE shipment_id=?", at, parent+"-B1").run();
  await boxDue(retryAt + hour);
  assert.deepEqual(await requestPublicTrackingCheck(env, parent), {
    queued: 1, checking: 0, delay: { count: 1, reason: "failed-check", retryAt: retryAt + hour },
  }, "the other box is due once the shared pause ends");
  await boxDue(retryAt);
  clock.mock.restore();
  const observe = async (_browser, ref) => { calls.push(ref); return { kind: "observed", status: "delivered" }; };
  await check(observe, retryAt - 1);
  assert.equal(calls.length, 1);
  await check(observe, retryAt);
  assert.equal(calls.length, 2, "one successful probe precedes normal capacity");
  await check(observe, retryAt + 15 * 60_000);
  assert.deepEqual(calls.slice(1).sort(), numbers);
  const rows = await sql("SELECT shipment_id,status FROM wholesale_royal_mail_public_tracking ORDER BY shipment_id").all();
  assert.deepEqual(rows.results.map(row => [row.shipment_id, row.status]), [[parent+"-B1","delivered"],[parent+"-B2","delivered"]]);
});

test("the same unreadable result on three distinct parcels triggers one recovery probe; stale fingerprints cost no lookup", async t => {
  const { order, sql, check, observation } = await setup(t);
  await order(1, {}, { fingerprint: "older-order" });
  for (const n of [2,3,4,5,6]) await order(n);
  const seen = [];
  const unreadable = async (_browser, ref) => { seen.push(ref); return { kind: "unavailable" }; };
  await check(unreadable);
  assert.deepEqual(seen, [number(2),number(3),number(4)]);
  const paused = await sql("SELECT pause_until FROM wholesale_royal_mail_public_monitor WHERE id=1").first("pause_until");
  assert.equal(paused, now + hour / 2);
  await check(unreadable, paused-1);
  assert.equal(seen.length, 3);

  await check(async (_browser, ref) => {
    seen.push(ref);
    return ref === number(5) ? { kind: "observed", status: "in-transit" } : { kind: "unavailable" };
  }, paused);
  assert.equal(seen.length, 4);
  assert.equal((await observation(5)).status, "in-transit");
  await order(7);
  await check(unreadable, paused + hour);
  assert.ok(seen.includes(number(7)), "a mixed batch keeps the normal schedule");
});


async function dispatchSetup(t) {
  const fixture = await setup(t, now - 12 * hour);
  const { env, sql } = fixture;
  // Exercise the real durable dispatch and invoicing work without sending an external message.
  env.RESEND_API_KEY = "fixture";
  env.DISPATCH_EMAIL_QUEUE = { send: async () => {} };
  env.QUICKBOOKS_QUEUE = { send: async () => {} };
  await sql("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer','fixture',?,1,?)",
    JSON.stringify({ business: "Private Café", email: "orders@example.test" }), now).run();
  await sql("INSERT INTO wholesale_auto_invoicing(id,data,version,updated_at) VALUES(1,?,1,?)",
    JSON.stringify({ issue: true, since: now - 24 * hour }), now).run();
  const contents = { grams: 1000, packs: 1, pence: 1200, lines: [{ productId: "coffee", title: "House coffee",
    pack: "kilo", packLabel: "1 kg", grind: "beans", grindLabel: "Whole beans", quantity: 1, grams: 1000, price: 1200 }] };
  const state = async id => {
    const { data, version } = await sql("SELECT data,version FROM wholesale_preview WHERE kind='order' AND id=?", id).first();
    const emails = await sql("SELECT count(*) AS n FROM wholesale_email_outbox WHERE order_id=?", id).first("n");
    const invoiceJobs = await sql("SELECT count(*) AS n FROM wholesale_auto_invoices WHERE source=?", "order:" + id).first("n");
    return { order: JSON.parse(data), version, emails, invoiceJobs };
  };
  return { ...fixture, contents, state };
}

const gotIt = { kind: "observed", status: "in-transit", royalMailHasParcel: true };

test("a fresh matching We've got it observation dispatches a single order and starts invoicing once", async t => {
  const { sql, check, order, state, contents } = await dispatchSetup(t);
  const id = orderId(1);
  await order(1, contents);
  const response = async () => gotIt;
  const firstCheck = now - 6 * hour;
  await check(response, firstCheck);
  const result = await state(id);
  assert.equal(result.order.status, "Dispatched");
  assert.equal(result.version, 2);
  assert.ok(result.order.trackingUrl.endsWith(number(1)));
  assert.equal(result.emails, 1);
  assert.equal(result.invoiceJobs, 1);
  const receipt = await sql("SELECT * FROM wholesale_royal_mail_custody WHERE shipment_id=?", id).first();
  assert.equal(receipt.booking_operation, "fixture-booking");
  assert.equal(receipt.number, number(1));
  assert.equal(receipt.booking_connection, account);
  assert.equal(receipt.provider_id, 1);
  assert.equal(receipt.event_code, "PUBLIC_GOT_IT");
  assert.equal(receipt.event_kind, "public_tracking_page");
  assert.equal(receipt.observed_at, firstCheck);
  assert.equal(result.order.dispatchedAt, receipt.observed_at);
  await check(response, now - 3 * hour);
  assert.deepEqual(await state(id), result);
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody WHERE shipment_id=?", id).first("count(*)"), 1);
  await sql("UPDATE wholesale_preview SET data=json_set(data,'$.status','Ready'),version=version+1 WHERE id=?", id).run();
  await check(response, now);
  const reopened = await state(id);
  assert.equal(reopened.order.status, "Ready", "the same public confirmation cannot dispatch a deliberately reopened order");
  assert.equal(reopened.emails, 1);
  assert.equal(reopened.invoiceJobs, 1);
});

test("both boxes need custody under their current bookings before dispatch and invoicing", async t => {
  const { db, env, sql, check, order, state, contents } = await dispatchSetup(t);
  const id = orderId(7), first = id + "-B1", last = id + "-B2";
  await order(7, contents, { reference: first });
  const fingerprint = await sql("SELECT shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?", first)
    .first("shipping_fingerprint");
  await db.batch([
    sql(`INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint,contents)
      VALUES(?,'plan','[1000,1000]',?,?)`, id, fingerprint, JSON.stringify({
      basis: packingBasis(contents), quantities: [[1],[0]], goodsPence: [1200,0],
    })),
    sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,
        weight_grams,updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection)
      VALUES(?,'labelled','second-booking',1,8,?,1000,?,?,?,?,?)`,
      last, number(8), now - 12 * hour, now - 12 * hour, now - 12 * hour, fingerprint, account),
  ]);
  await check(async (_browser, ref) => ref === number(7) ? gotIt : { kind: "observed", status: "awaiting" }, now - 3 * hour);
  const partial = await state(id);
  assert.equal(partial.order.status, "Ready");
  assert.equal(partial.emails, 0);
  assert.equal(partial.invoiceJobs, 0);
  assert.deepEqual((await sql("SELECT shipment_id FROM wholesale_royal_mail_custody").all()).results, [{ shipment_id: first }]);
  const pieces = await Promise.all([first,last].map(async (id,i) => ({ id, number:i+1, changed:false,
    shipment:await sql("SELECT * FROM wholesale_royal_mail_shipments WHERE order_id=?",id).first() })));
  const view = await readRoyalMailDispatchView(env,partial.order,pieces,{booking:{key:bookingKey}},true);
  assert.equal(view.state,"partial");
  assert.equal(view.confirmed,1);
  assert.deepEqual(view.parcels.map(piece => piece.state),["received","awaiting"]);
  await check(async () => gotIt, now);
  const completed = await state(id);
  assert.equal(completed.order.status, "Dispatched");
  assert.equal(completed.emails, 1);
  assert.equal(completed.invoiceJobs, 1);
  const custody = (await sql("SELECT shipment_id,number FROM wholesale_royal_mail_custody ORDER BY shipment_id").all()).results;
  assert.deepEqual(custody, [{shipment_id:first,number:number(7)}, {shipment_id:last,number:number(8)}]);
  const message = JSON.parse(await sql("SELECT payload FROM wholesale_email_outbox WHERE order_id=?", id).first("payload"));
  for (const ref of [number(7), number(8)]) assert.ok(message.mail.text.includes(ref));
  const progress = () => readRoyalMailDispatchView(env,completed.order,pieces,{booking:{key:bookingKey}},true);
  await sql("UPDATE wholesale_royal_mail_public_tracking SET status='delivered' WHERE shipment_id=?", first).run();
  const deliveredOne = await progress();
  assert.deepEqual(deliveredOne.deliveryProgress, { delivered: 1, total: 2 });
  assert.equal(globalThis.SCWholesalePreparation.royalMailScanStage(deliveredOne).title, "1 of 2 boxes delivered");
  await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Delivered',carrier_event_at=? WHERE order_id=?",
    new Date(now + 1).toISOString(), last).run();
  const deliveredAll = await progress();
  assert.deepEqual(deliveredAll.deliveryProgress, { delivered: 2, total: 2 });
  assert.equal(globalThis.SCWholesalePreparation.royalMailScanStage(deliveredAll).title, "Delivered");
  assert.equal(deliveredAll.state, "dispatched");
  const rotated = await readRoyalMailDispatchView(env,completed.order,pieces,{booking:{key:"different-account"}},true);
  assert.deepEqual(rotated.deliveryProgress, { delivered: 1, total: 2 }, "only the shipment-bound official event survives key rotation");
  assert.equal(rotated.parcels[0].publicTracking, undefined);
  for (const event of [now - 24 * hour, now + 24 * hour]) {
    await sql("UPDATE wholesale_royal_mail_shipments SET carrier_event_at=? WHERE order_id=?", new Date(event).toISOString(), last).run();
    assert.deepEqual((await progress()).deliveryProgress, { delivered: 1, total: 2 });
  }
  await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Returned to sender', carrier_event_at=? WHERE order_id=?",
    new Date(now + 1).toISOString(), first).run();
  assert.equal((await progress()).deliveryProgress, undefined, "a later carrier return supersedes earlier delivered evidence");
});

test("later delivery evidence can complete a current parcel after a matching awaiting observation", async t => {
  const { sql, check, order, state, contents } = await dispatchSetup(t);
  const n1 = number(1), n2 = number(2), n3 = number(3);
  for (const n of [1, 2, 3]) await order(n, contents);
  const later = status => ({ kind: "observed", status, laterCustody: true });
  const read = byNumber => async (_browser, ref) => byNumber[ref] || { kind: "unavailable" };
  await check(read({ [n1]: later("delivered"), [n2]: { kind: "observed", status: "awaiting" },
    [n3]: { kind: "observed", status: "awaiting" } }), now - 6 * hour);
  assert.equal((await state(orderId(1))).order.status, "Ready", "an uncorroborated final status can belong to an older journey");
  await check(read({ [n2]: { kind: "observed", status: "in-transit" } }), now - 3 * hour);
  for (const n of [1, 2, 3]) {
    const pending = await state(orderId(n));
    assert.equal(pending.order.status, "Ready");
    assert.equal(pending.invoiceJobs, 0);
    assert.equal(pending.emails, 0);
  }
  await check(read({ [n2]: later("delivered"), [n3]: later("out-for-delivery") }), now);
  for (const n of [2, 3]) {
    const complete = await state(orderId(n));
    assert.equal(complete.order.status, "Dispatched");
    assert.equal(complete.invoiceJobs, 1);
    assert.equal(complete.emails, 1);
    assert.equal(await sql("SELECT event_code FROM wholesale_royal_mail_custody WHERE shipment_id=?", orderId(n)).first("event_code"),
      "PUBLIC_DELIVERY");
  }
});

test("a past custody receipt for a reused tracking number cannot dispatch a new booking", async t => {
  const { sql, check, order, state, contents } = await dispatchSetup(t);
  const id = orderId(4);
  await order(4, contents);
  await sql(`INSERT INTO wholesale_royal_mail_custody
    (shipment_id,booking_operation,provider_id,number,booking_connection,event_at,event_code,observed_at)
    VALUES(?,'previous-operation',70,?,?,?,'ACCEPTED',?)`, id, number(4), account, now-30*hour, now-30*hour).run();
  await check(async () => ({ kind: "observed", status: "awaiting" }), now - 6 * hour);
  await check(async () => ({ kind: "observed", status: "out-for-delivery", laterCustody: true }), now - 3 * hour);
  await check(async () => gotIt, now);
  const current = await state(id);
  assert.equal(current.order.status, "Ready");
  assert.equal(current.emails, 0);
  assert.equal(current.invoiceJobs, 0);
  assert.equal(await sql("SELECT count(*) AS n FROM wholesale_royal_mail_custody WHERE booking_operation='fixture-booking'").first("n"), 0);
});

test("a reassigned barcode cannot dispatch or invoice a replacement parcel, even before the first lookup", async t => {
  const { env, sql, check, order, state, contents } = await dispatchSetup(t);
  await order(1,contents);
  await check(async () => ({kind:"observed",status:"delivered",laterCustody:true}), now-6*hour);
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody").first("count(*)"),0);

  await order(2,contents,{booking:"former-connection"});
  await order(3,contents);
  await order(4,contents);
  // Replace the provider ID for the seen label. An unseen label is reassigned
  // to this booking account with the same carrier order ID and barcode.
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='replacement',provider_id=51 WHERE order_id=?",orderId(1)).run();
  const oldWriter = await sql(`INSERT OR IGNORE INTO wholesale_royal_mail_custody
    (shipment_id,booking_operation,provider_id,number,booking_connection,event_at,event_code,event_kind,observed_at)
    VALUES(?,'replacement',51,?,?,?,'PUBLIC_GOT_IT','public_tracking_page',?)`,orderId(1),number(1),account,now,now).run();
  assert.equal(oldWriter.meta.changes,0,"a Worker still using the old release cannot insert ambiguous public custody after migration");
  await sql("UPDATE wholesale_royal_mail_shipments SET booking_connection=?,operation='linked' WHERE order_id=?",account,orderId(2)).run();
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='new-booking',provider_id=53,tracking_number=? WHERE order_id=?",number(30),orderId(3)).run();
  // Reverifying a physically identical booking, followed by a reprint, is safe.
  await sql(`INSERT INTO wholesale_royal_mail_custody
    (shipment_id,booking_operation,provider_id,number,booking_connection,event_at,event_code,observed_at)
    VALUES(?,'fixture-booking',4,?,?,?,'PUBLIC_GOT_IT',?)`,orderId(4),number(4),account,now-3*hour,now-3*hour).run();
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='verified',label_downloaded_at=?,tracking_number=tracking_number WHERE order_id=?",now-2*hour,orderId(4)).run();
  const seen = [];
  await check(async (_browser,ref) => { seen.push(ref); return gotIt; }, now);
  assert.deepEqual(seen.sort(),[number(30),number(4)].sort());
  for (const n of [1,2]) {
    const id = orderId(n), held = await state(id);
    assert.equal(held.order.status,"Ready");
    assert.equal(held.emails,0);
    assert.equal(held.invoiceJobs,0);
    assert.equal(await requestPublicTrackingCheck(env,id),"ineligible");
    const shipment = await sql("SELECT * FROM wholesale_royal_mail_shipments WHERE order_id=?",id).first();
    const view = await readRoyalMailDispatchView(env,held.order,[{id,number:1,shipment,changed:false}],{booking:{key:bookingKey}},true);
    assert.equal(view.state,"review");
    assert.equal(view.parcels[0].publicTracking,undefined);
    assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody WHERE shipment_id=?",id).first("count(*)"),0);
  }
  for (const n of [3,4]) {
    const dispatched = await state(orderId(n));
    assert.equal(dispatched.order.status,"Dispatched");
    assert.equal(dispatched.emails,1);
    assert.equal(dispatched.invoiceJobs,1);
  }
});

test("a competing barcode assignment during a lookup fences the returned result after that other label changes", async t => {
  const { sql, check, order, state, contents, observation } = await dispatchSetup(t);
  await order(1,contents);
  await check(async () => {
    await order(2,contents,{tracking:number(1)});
    await sql("UPDATE wholesale_royal_mail_shipments SET tracking_number=? WHERE order_id=?",number(2),orderId(2)).run();
    return gotIt;
  });
  assert.equal((await observation(1))?.status,null);
  const held = await state(orderId(1));
  assert.equal(held.order.status,"Ready");
  assert.equal(held.emails,0);
  assert.equal(held.invoiceJobs,0);
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody").first("count(*)"),0);
});

test("busy tracking checks six sequential parcels per five-minute slot and revisits pending handovers earlier", async t => {
  const { env, sql, check, order, observation, waits } = await setup(t);
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE = "busy";
  const minute = 60_000;
  for (let n = 1; n <= 8; n++) {
    await order(n, n === 6 ? { status: "Dispatched", trackingUrl: "https://www.royalmail.com/track-your-item#/tracking-results/" + number(n) } : {});
  }
  const seen = [];
  let inFlight = 0;
  const read = async (_browser, ref) => {
    assert.equal(++inFlight, 1);
    seen.push(ref);
    await Promise.resolve();
    inFlight--;
    return { kind: "observed", status: "awaiting" };
  };
  // An early-arriving second invocation must not be skipped because the prior slot ran a second late.
  await check(read, now + 1000, now);
  assert.deepEqual(seen, [1,2,3,4,5,6].map(number));
  assert.deepEqual(waits, Array(5).fill(10_000), "rapid browser responses still respect the quick-action burst limit");
  assert.equal((await observation(1)).next_at, now + 1000 + 30 * minute);
  assert.equal((await observation(6)).next_at, now + 1000 + 2 * hour);
  await check(read, now + 5 * minute - 1);
  assert.equal(seen.length, 6);
  await check(read, now + 5 * minute);
  assert.deepEqual(seen.slice(6), [number(7),number(8)]);

  // A steady stream of newly printed labels cannot displace an older due retry.
  for (let n = 9; n <= 15; n++) {
    await order(n);
    await sql("UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=? WHERE order_id=?",
      now + 31 * minute, orderId(n)).run();
  }
  await check(read, now + 35 * minute);
  assert.deepEqual(seen.slice(8), [1,2,3,4,5,9].map(number));
});

test("the opt-in form lookup uses the existing queue and spaces new browser sessions", async t => {
  const { env, check, order, waits } = await setup(t);
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_FORM_LOOKUP = "yes";
  env.ROYAL_MAIL_BROWSER.script = () => { throw Error("This fixture supplies an observer"); };
  env.ROYAL_MAIL_BROWSER.closeSession = () => { throw Error("This fixture supplies an observer"); };
  await order(1);
  await order(2);
  const reads = [];
  await check(async (_browser, reference, options) => {
    assert.equal(options.useFormScript, true);
    reads.push(reference);
    return { kind: "observed", status: "awaiting" };
  });
  assert.deepEqual(reads, [number(1), number(2)]);
  assert.deepEqual(waits, [21_000]);
});

test("a successful check resets the unreadable streak and three consecutive failures across runs pause the busy schedule", async t => {
  const { env, order, check, sql } = await setup(t);
  const minute = 60_000;
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE = "busy";
  const seen = [];
  const read = async (_browser, ref) => {
    seen.push(ref);
    return ref === number(2) ? { kind: "observed", status: "awaiting" } : { kind: "unavailable" };
  };
  const control = () => sql("SELECT unreadable_count,pause_until FROM wholesale_royal_mail_public_monitor WHERE id=1").first();
  await order(1);
  await check(read);
  assert.equal((await control()).unreadable_count, 1);
  await order(2);
  await order(3);
  await check(read, now + 5 * minute);
  assert.equal((await control()).unreadable_count, 1);
  for (const n of [4,5,6]) await order(n);
  await check(read, now + 10 * minute);
  assert.deepEqual(seen, [1,2,3,4,5].map(number));
  assert.deepEqual(await control(), { unreadable_count: 3, pause_until: now + 40 * minute });
  await check(read, now + 40 * minute - 1);
  assert.equal(seen.length, 5);
});

test("staff and admin can follow a public-only parcel and review an unreadable page", async t => {
  const { env, check, order, sql, contents } = await dispatchSetup(t);
  const id = orderId(30);
  await sql("UPDATE wholesale_preview SET data=json_set(data,'$.status','Active') WHERE kind='customer' AND id='fixture'").run();
  await order(30, { ...contents, paymentTerms: { id: "net-30" } });
  const shipment = await sql("SELECT * FROM wholesale_royal_mail_shipments WHERE order_id=?", id).first();
  const pieces = [{ id, number: 1, changed: false, shipment }];
  const desk = () => readRoyalMailDispatchView(env, { status: "Ready" }, pieces, { booking: { key: bookingKey } }, true);
  const queue = async role => (await (await dispatchQueue(new Request("https://fixture.test/dispatch-queue"),env,role)).json()).orders[0];
  assert.equal((await desk()).state, "awaiting");
  for (const role of ["staff","admin"]) { const row = await queue(role); assert.equal(row.stage, "tracking", row.reason); }
  await check(async () => ({kind:"unavailable",reason:"status-unreadable"}));
  assert.equal((await desk()).state, "unavailable");
  assert.equal((await desk()).parcels[0].publicTracking.reason, "status-unreadable");
  for (const role of ["staff","admin"]) assert.equal((await queue(role)).stage, "attention");
  delete env.ROYAL_MAIL_BROWSER;
  assert.equal((await desk()).parcels[0].publicTracking, undefined);
  assert.equal((await desk()).state, "unavailable");
});

test("staff and admin order badges receive confirmed box counts while the workflow stays Dispatched", async t => {
  const { env, sql, check, order } = await setup(t);
  const single = orderId(1), multiple = orderId(2);
  await order(1, { status: "Dispatched", lines: [], trackingUrl: "https://www.royalmail.com/track-your-item#/tracking-results/" + number(1) });
  await order(2, { status: "Dispatched", lines: [] }, { reference: multiple + "-B1" });
  await sql(`INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint)
    SELECT ?, 'two', '[1000,1000]', shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?`,
    multiple, multiple + "-B1").run();
  await check(async () => ({ kind: "observed", status: "delivered" }));

  const staff = { id: "staff-test", role: "staff", name: "Fixture staff" };
  await sql(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,?,'fixture staff','staff','','',?,?)`, staff.id, staff.name, now, now).run();
  await sql("INSERT INTO staff_order_access(user_id,enabled,updated_at,updated_by) VALUES(?,1,?,'owner')", staff.id, now).run();
  const request = new Request("https://example.test/orders?status=Dispatched&view=queue&detail=" + multiple);
  const queue = await (await handleStaffOrders(request, env, "orders", staff)).json();
  const detail = await (await handleStaffOrders(request, env, "orders/" + single, staff)).json();
  const admin = await (await handleWholesaleAdmin(request, env, "orders", { role: "admin" }, {})).json();
  for (const list of [queue.orders, admin.orders]) {
    assert.equal(list.length, 2);
    assert.deepEqual(list.find(row => row.id === single).deliveryProgress, { delivered: 1, total: 1 });
    assert.deepEqual(list.find(row => row.id === multiple).deliveryProgress, { delivered: 1, total: 2 });
    assert.ok(list.every(row => row.status === "Dispatched"));
  }
  assert.deepEqual(detail.order.deliveryProgress, { delivered: 1, total: 1 });
  assert.deepEqual(queue.detail.deliveryProgress, { delivered: 1, total: 2 });
  assert.equal(JSON.stringify(queue.orders).includes(number(1)), false);
});


test("an interrupted parcel claim expires at the next slot while a stale worker cannot publish its result", async t => {
  const { env, order, check, sql, observation } = await setup(t);
  await order(1);
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE = "busy";
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const slow = check(async () => { entered.resolve(); await release.promise; return { ...gotIt, browserMs: 6000 }; });
  try {
    await Promise.race([entered.promise, slow.then(() => { throw Error("Expected a claim"); })]);
    const claimed = await observation(1);
    assert.ok(claimed.lease_until > now && claimed.lease_until < now + 5 * 60_000);
    assert.ok(claimed.next_at <= now, "a claim alone does not charge the parcel a completed poll");
    let recovered = 0;
    const read = async () => { recovered++; return { kind: "observed", status: "awaiting" }; };
    await check(read, now + 5 * 60_000 - 1);
    assert.equal(recovered, 0);
    await check(read, now + 5 * 60_000);
    assert.equal(recovered, 1);
  } finally {
    release.resolve();
    await slow;
  }
  assert.equal((await observation(1)).status, "awaiting");
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody").first("count(*)"), 0);
  assert.deepEqual(await sql("SELECT lookup_count,matched_count,browser_ms_total,metered_count FROM wholesale_royal_mail_public_daily_usage").first(),
    {lookup_count:1,matched_count:1,browser_ms_total:0,metered_count:0}, "only the monitor lease owner records a completed lookup");
});

test("one unreadable parcel backs off independently and mismatches cannot open a shared outage", async t => {
  const { order, observation, check, sql } = await setup(t);
  const control = () => sql("SELECT pause_reason,unreadable_count FROM wholesale_royal_mail_public_monitor WHERE id=1").first();
  await order(1);
  const failure = async () => ({kind: "unavailable", reason: "status-unreadable"});
  await check(failure);
  let previous = await observation(1);
  for (let n = 2; n <= 4; n++) {
    await check(failure, previous.next_at);
    const updated = await observation(1);
    assert.equal(updated.consecutive_failures, n);
    assert.ok(updated.next_at - updated.checked_at > previous.next_at - previous.checked_at);
    assert.deepEqual(await control(), {pause_reason: null, unreadable_count: 1});
    previous = updated;
  }
  for (const n of [2,3,4]) await order(n);
  await check(async () => ({kind: "unavailable", reason: "reference-mismatch"}), previous.checked_at + 15 * 60_000);
  assert.deepEqual(await control(), {pause_reason: null, unreadable_count: 1});
  assert.equal((await observation(2)).failure_source, "parcel");
});

test("browser restrictions get a distinct retry window, honour long waits, and recover with one metered probe", async t => {
  const { env, order, observation, check, sql } = await setup(t);
  for (const n of [1,2,3,4]) await order(n);
  const control = () => sql("SELECT pause_reason,pause_until,lookup_count,matched_count,browser_ms_total,metered_count FROM wholesale_royal_mail_public_monitor WHERE id=1").first();
  let calls = 0;
  const read = result => async () => { calls++; return result; };
  await check(read({kind:"rate-limited", source:"browser", retryAfterMs:60_000, browserMs:1500}));
  assert.equal(calls, 1);
  const first = await control();
  assert.equal(first.pause_until, now + 15 * 60_000, "short Cloudflare countdown waits for the next scheduled slot");
  assert.equal(first.pause_reason, "browser-rate-limited");
  const longWait = 80 * hour;
  await check(read({kind:"rate-limited", source:"browser", retryAfterMs:longWait}), first.pause_until);
  assert.equal(calls, 2);
  const next = first.pause_until + longWait;
  assert.equal((await control()).pause_until, next);
  assert.deepEqual(await requestPublicTrackingCheck(env, orderId(4)), {
    queued: 0, checking: 0, delay: { count: 1, reason: "browser-pause", retryAt: next },
  });
  await check(read({kind:"observed", status:"awaiting"}), next-1);
  assert.equal(calls, 2);
  await check(read({kind:"observed", status:"awaiting", browserMs:900}), next);
  assert.equal(calls, 3);
  assert.deepEqual(await control(), {pause_reason:null,pause_until:next+15*60_000,lookup_count:3,matched_count:1,browser_ms_total:2400,metered_count:2});
  assert.equal((await observation(1)).failure_source, "browser");
});

test("daily browser usage preserves metered and unmetered attempts across UTC midnight", async t => {
  const midnight = Date.UTC(2026, 10, 24);
  const { order, check, sql } = await setup(t, midnight - hour);
  await order(1);
  await order(2);
  const usage = "wholesale_royal_mail_public_daily_usage";
  // Retain two weeks of rollups without letting earlier tracking totals pollute the trial.
  await sql(`INSERT INTO ${usage} VALUES ('2026-11-09',1,1,4000,1),('2026-11-11',1,1,3500,1)`).run();
  await check(async (_browser, ref) => ref === number(1)
    ? { kind: "observed", status: "awaiting", browserMs: 1800 }
    : { kind: "unavailable", source: "parcel", reason: "status-unreadable" }, midnight - 15 * 60_000);
  await check(async () => ({ kind: "observed", status: "awaiting", browserMs: 900 }), midnight + 15 * 60_000);
  assert.deepEqual((await sql(`SELECT * FROM ${usage} ORDER BY day`).all()).results, [
    { day: "2026-11-11", lookup_count: 1, matched_count: 1, browser_ms_total: 3500, metered_count: 1 },
    { day: "2026-11-23", lookup_count: 2, matched_count: 1, browser_ms_total: 1800, metered_count: 1 },
    { day: "2026-11-24", lookup_count: 1, matched_count: 1, browser_ms_total: 900, metered_count: 1 },
  ]);
});

test("status first-seen time moves only when a matched stage changes", async t => {
  const { check, order, observation, sql } = await setup(t);
  await order(1);
  const read = status => async () => ({kind:"observed", status});
  await check(read("awaiting"));
  let row = await observation(1);
  assert.equal(row.status_since_at, now);
  await check(read("awaiting"), row.next_at);
  row = await observation(1);
  assert.equal(row.status_since_at, now);
  assert.ok(row.observed_at > row.status_since_at);
  const lastSuccess = row.observed_at;
  await check(async () => ({kind:"unavailable", reason:"reference-mismatch"}), row.next_at);
  row = await observation(1);
  assert.equal(row.status_since_at, now);
  assert.equal(row.observed_at, lastSuccess);
  const changed = row.next_at;
  await check(read("out-for-delivery"), changed);
  row = await observation(1);
  assert.equal(row.status_since_at, changed);
  assert.equal(row.consecutive_failures, 0);
  await check(read("awaiting"), row.next_at);
  row = await observation(1);
  assert.equal(row.status, "out-for-delivery", "a stale pre-advice cannot reverse a later stage");
  assert.equal(row.observed_at, changed);
  assert.equal(row.status_since_at, changed);
  assert.equal(row.expecting_at, now);
  await order(2);
  let at = row.next_at;
  await check(read("in-transit"), at);
  at = (await observation(2)).next_at;
  await check(read("awaiting"), at);
  assert.equal((await observation(2)).expecting_at, null);
  at = (await observation(2)).next_at;
  await check(async () => ({ kind:"observed", status:"delivered", laterCustody:true }), at);
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody WHERE shipment_id=?", orderId(2)).first("count(*)"), 0);
});

test("a late callback leaves due work unclaimed for the next full slot", async t => {
  const { check, order, observation } = await setup(t);
  await order(1);
  const read = async () => { throw Error("Late callback started a lookup"); };
  await check(read, now + 15 * 60_000 - 10_000, now);
  assert.equal(await observation(1), null);
});


test("a manual request queues an eligible booking within the normal budget and respects individual backoff", async t => {
  const { check, env, order, observation, sql } = await setup(t);
  let clickAt = now + 1000;
  t.mock.method(Date, "now", () => clickAt);
  await order(1);
  await order(2, {}, { fingerprint: "stale-order" });
  await order(3, {}, { booking: "unrelated-connection" });
  assert.equal(await requestPublicTrackingCheck(env, orderId(2)), "ineligible");
  assert.equal(await requestPublicTrackingCheck(env, orderId(3)), "ineligible");
  assert.equal(await requestPublicTrackingCheck(env, orderId(1)), "scheduled");
  assert.equal(await observation(1), null, "a request never reads the carrier directly");
  await check(async () => ({kind:"observed",status:"awaiting"}));
  assert.equal((await observation(1)).next_at, now + 2 * hour);
  for (let click = 0; click < 2; click++) {
    assert.deepEqual(await requestPublicTrackingCheck(env, orderId(1)), {
      queued: 0, checking: 0, delay: { count: 1, reason: "recent-check", retryAt: now + hour / 2 },
    });
  }
  assert.equal((await observation(1)).next_at, now + hour / 2, "repeat clicks preserve a minimum interval");
  clickAt = now + hour;
  await sql("UPDATE wholesale_royal_mail_public_tracking SET next_at=?,lease=?,lease_until=? WHERE shipment_id=?",
    now + 2 * hour, "interrupted-check", clickAt + 1000, orderId(1)).run();
  assert.deepEqual(await requestPublicTrackingCheck(env, orderId(1)), { queued: 0, checking: 1 });
  assert.equal((await observation(1)).next_at, now + 2 * hour, "a live claim is left intact");
  clickAt += 1000;
  assert.equal(await requestPublicTrackingCheck(env, orderId(1)), "scheduled");
  assert.equal((await observation(1)).next_at, clickAt, "an expired claim does not prevent making a stale successful check due");
  await check(async () => ({kind:"unavailable",reason:"reference-mismatch"}), clickAt);
  const failed = await observation(1);
  assert.deepEqual(await requestPublicTrackingCheck(env, orderId(1)), {
    queued: 0, checking: 0, delay: { count: 1, reason: "failed-check", retryAt: failed.next_at },
  });
  assert.equal((await observation(1)).next_at, failed.next_at);
  clickAt = failed.next_at;
  assert.equal(await requestPublicTrackingCheck(env, orderId(1)), "scheduled", "a failed check is due only once its backoff expires");
  await check(async () => ({kind:"observed",status:"delivered"}), failed.next_at);
  assert.equal(await requestPublicTrackingCheck(env, orderId(1)), "ineligible");
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING = "no";
  assert.equal(await requestPublicTrackingCheck(env, orderId(1)), "unavailable");
  assert.equal(await sql("SELECT count(*) FROM wholesale_royal_mail_custody").first("count(*)"),0);
});

test("a manual request reports the saved retry time after a failed first observation", async t => {
  const { check, env, order, observation } = await setup(t);
  t.mock.method(Date, "now", () => now + 1000);
  await order(1);
  await check(async () => ({kind:"unavailable",reason:"reference-mismatch"}));
  const failed = await observation(1);
  assert.deepEqual(await requestPublicTrackingCheck(env, orderId(1)), {
    queued: 0, checking: 0, delay: { count: 1, reason: "failed-check", retryAt: failed.next_at },
  });
  assert.equal((await observation(1)).next_at, failed.next_at);
});

test("three unrecognised matched labels stay local while the next parcel can dispatch", async t => {
  const { env, sql, check, order, state, contents } = await dispatchSetup(t);
  for (const n of [1,2,3,4]) await order(n, contents);
  const numbers = [1,2,3].map(number);
  env.ROYAL_MAIL_BROWSER = { async quickAction(_, opts) {
    const ref = opts.url.split("/").at(-1);
    const alt = numbers.includes(ref) ? "Unknown "+ref.slice(-3) : "We've got it";
    const node = {text:"", width:40, height:20, top:0, left:0, attributes:[]};
    return Response.json({success:true, meta:{status:200,title:"Track",finalUrl:opts.url},result:opts.elements.map(({selector},i) =>
      ({selector,results:i===0?[{...node,text:ref}]:i===1?[{...node,attributes:[{name:"alt",value:alt}]}]:[]}))});
  }};
  await check(observeRoyalMailPublicPage);
  assert.deepEqual(await sql("SELECT unreadable_count,pause_reason FROM wholesale_royal_mail_public_monitor").first(), {unreadable_count:0,pause_reason:null});
  assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_public_tracking WHERE failure_source='parcel' AND consecutive_failures=1").first("n"),3);
  await check(observeRoyalMailPublicPage, now + hour/4);
  assert.equal((await state(orderId(4))).order.status,"Dispatched");
  for (const n of [1,2,3]) assert.equal((await state(orderId(n))).invoiceJobs,0);
});

test("a returned parcel stays an exception through generic delivery; a failed attempt can still redeliver", async t => {
  const { env, sql, check, order, state, contents } = await dispatchSetup(t);
  for (const n of [1,2,3]) await order(n, contents);
  const observed = status => ({kind:"observed",status});
  const start = now - 10 * hour;
  await check(async () => observed("awaiting"), start);
  const returned = {...observed("exception"),returnedToSender:true};
  const returnAt = start + 2 * hour;
  await check(async (_,ref) => ref === number(1) ? returned : observed("exception"), returnAt);
  await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Returned to sender',carrier_event_at=? WHERE order_id=?",
    new Date(returnAt).toISOString(),orderId(3)).run();
  const completedAt = returnAt + 2 * hour;
  await check(async () => ({...observed("delivered"),laterCustody:true}), completedAt);
  for (const n of [1,3]) {
    const id=orderId(n);
    assert.deepEqual(await sql("SELECT status,returned_at,return_delivered_at FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?",id).first(),
      {status:"exception",returned_at:returnAt,return_delivered_at:completedAt});
    const result=await state(id);
    assert.equal(result.order.status,"Ready");
    assert.equal(result.invoiceJobs,0);
    assert.equal(result.emails,0);
    assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_custody WHERE shipment_id=?",id).first("n"),0);
    assert.equal(await requestPublicTrackingCheck(env,id),"ineligible");
  }
  let reads=0;
  await check(async () => { reads++; return observed("delivered"); }, completedAt + 3 * hour);
  assert.equal(reads,0,"a generic completed return stops polling on the normal delivered cadence");
  assert.equal((await state(orderId(2))).order.status,"Dispatched");
  assert.equal((await state(orderId(2))).invoiceJobs,1);
});


test("tracking history records completed checks on their customer and exact booking, including unsuccessful attempts", async t => {
  const {env,order,check,sql} = await setup(t);
  await order(72, {business:"Merchants Yard Café"});
  const attempts = () => sql(`SELECT shipment_id,number,customer_id,customer_name,last_result,status,
    checked_at,failure_reason FROM wholesale_royal_mail_tracking_checks_history ORDER BY checked_at`).all().then(q => q.results);
  const parcel = orderId(72);
  await requestPublicTrackingCheck(env, parcel);
  assert.deepEqual(await attempts(), [], "a button click does not claim that a check has happened");
  await check(async () => ({kind:"observed",status:"awaiting"}));
  await check(async () => ({kind:"unavailable",reason:"reference-mismatch",source:"parcel"}), now+2*hour);
  const expected = {shipment_id:parcel,number:number(72),customer_id:"fixture",customer_name:"Merchants Yard Café"};
  assert.deepEqual(await attempts(), [
    {...expected,checked_at:now,last_result:"observed",status:"awaiting",failure_reason:null},
    {...expected,checked_at:now+2*hour,last_result:"unavailable",status:null,failure_reason:"reference-mismatch"},
  ]);
  await check(async () => {
    await sql("UPDATE wholesale_royal_mail_shipments SET operation='replacement' WHERE order_id=?",parcel).run();
    return {kind:"observed",status:"delivered",laterCustody:true};
  }, now+4*hour);
  assert.equal((await attempts()).length, 2, "a result received after its booking changed never appears in the log");
});

test("a dated return arriving during the browser lookup fences custody and a fresh label clears the return", async t => {
  const { check, order, state, contents, sql } = await dispatchSetup(t);
  const id = orderId(1);
  await order(1,contents);
  const at = now - 10*hour;
  await check(async () => ({kind:"observed",status:"awaiting"}),at);
  const delivered = {kind:"observed",status:"delivered",laterCustody:true};
  await check(async () => {
    await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Returned to sender',carrier_event_at=? WHERE order_id=?",new Date(at+hour).toISOString(),id).run();
    return delivered;
  },at+2*hour);
  assert.equal((await state(id)).invoiceJobs,0);
  assert.equal((await sql("SELECT status FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?",id).first()).status,"awaiting");
  await check(async () => delivered,at+3*hour);
  assert.equal((await state(id)).order.status,"Ready");
  assert.equal(await sql("SELECT return_delivered_at FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?",id).first("return_delivered_at"),at+3*hour);
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='new-booking',provider_id=6,tracking_number=?,carrier_status=NULL,carrier_event_at=NULL WHERE order_id=?",number(6),id).run();
  await check(async () => gotIt,at+4*hour);
  assert.equal((await state(id)).invoiceJobs,1);
  assert.deepEqual(await sql("SELECT returned_at,return_delivered_at FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?",id).first(),{returned_at:null,return_delivered_at:null});
});
