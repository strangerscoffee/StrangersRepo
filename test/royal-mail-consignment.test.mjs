// A multi-box order booked as one Parcelforce consignment (the owner's request, 30 Nov 2026; src/royalMailConsignment.ts):
// one Click & Drop order with a package per box, each box then tracked and dispatched like boxes booked one at a time.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response as RuntimeResponse } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const host = "https://admin.staffstrangerscoffee.com";
const pdf = "%PDF-1.7\nFixture label\n%%EOF\n";
const setupCode = "royal-mail-consignment-test";
const business = "Example Coffee Bar";
const customerId = "538d867c-7d6e-4813-9e44-eaa2b5d70b3a";
const orderRef = index => "WS-" + index.toString(16).toUpperCase().padStart(32, "0");
const orderPath = id => "/api/admin/wholesale/orders/" + id;
const shipPath = id => orderPath(id) + "/shipping";
const settingsPath = "/api/admin/wholesale/royal-mail";
const binding = value => ({ type: "text", value });
const recipient = { name: "Example Coffee Bar", line1: "18 Example Lane", city: "Norwich", postcode: "NR1 5AB" };

test("Parcelforce books a box plan as one consignment and dispatches once every box is scanned", async t => {
  const bundle = await build({ absWorkingDir: root, bundle: true,
    stdin: { resolveDir: root, contents: `
      import app from "./src/index.ts";
      import { completeScannedRoyalMailOrder } from "./src/wholesale/carrierDispatch.ts";
      import { refreshRoyalMailPublicTracking } from "./src/wholesale/publicTrackingMonitor.ts";
      import { recoverRoyalMailBookings } from "./src/royalMailRecovery.ts";
      export { LiveHub } from "./src/index.ts";
      export default { ...app, async fetch(request, env, ctx) {
        const endpoint = new URL(request.url);
        env = { ...env, ROYAL_MAIL_BROWSER: {} };
        if (endpoint.hostname === "scans.fixture") {
          if (endpoint.pathname === "/recover") { await recoverRoyalMailBookings(env); return Response.json(true); }
          if (endpoint.pathname === "/poll") {
            const checked = [];
            const at = Number(endpoint.searchParams.get("at"));
            await refreshRoyalMailPublicTracking(env, at, async (_, number) => {
              checked.push(number);
              return {kind: "observed", status: "awaiting"};
            }, at, async () => {});
            return Response.json(checked);
          }
          return Response.json(await completeScannedRoyalMailOrder(env, endpoint.pathname.slice(1)));
        }
        return app.fetch(request, env, ctx);
      } };
    ` },
    format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], write: false });
  const records = new Map();
  const posted = [];
  const interruptedReceipts = new Set();
  let downloadedLabels = 0;
  let beforePdf;
  let carrierReads = 0;
  let nextProviderId = 700;
  const worker = new Miniflare({ host: "127.0.0.1", port: 0, telemetry: { enabled: false }, cf: false, workers: [{
    config: {
      name: "royal-mail-consignment", compatibilityDate: "2026-10-01",
      manifest: { modulesRoot: root, mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
      assets: { directory: root + "public", runWorkerFirst: true, hasUserWorker: true },
      exports: { LiveHub: { type: "durable-object", storage: "sqlite" } },
      env: {
        ASSETS: { type: "assets" }, DB: { type: "d1", name: "royal-mail-consignment-db" },
        FILES: { type: "kv", id: "royal-mail-consignment-files" },
        LIVE: { type: "durable-object", worker: "royal-mail-consignment", exportName: "LiveHub" },
        SETUP_CODE: binding(setupCode), ADMIN_HOST: binding("admin.staffstrangerscoffee.com"),
        PREVIEW_HOST: binding("strangerscoffee.trade"), LEGACY_PREVIEW_HOST: binding("preview.staffstrangerscoffee.com"),
        COOKIE_DOMAIN: binding("staffstrangerscoffee.com"), RESEND_API_KEY: binding("fixture-email"),
        WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: binding("fixture-click-drop"),
        WHOLESALE_ROYAL_MAIL_SERVICE_CODE: binding("NDA"),
        WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: binding("yes"),
      },
    },
    dev: { outboundService: { type: "fetcher", handler: async request => {
      const url = new URL(request.url);
      if (url.host === "api.resend.com") return RuntimeResponse.json({ id: "email" });
      assert.equal(url.host, "api.parcel.royalmail.com");
      if (request.method === "POST") {
        const { items: [item] } = await request.json();
        posted.push(item);
        const reference = item.orderReference;
        const boxes = /-C(\d+)$/.exec(reference);
        const id = nextProviderId++;
        // Click & Drop gives a consignment one …_CON number and a number for each package.
        const packages = item.packages.map((parcel, i) => ({ packageNumber: i + 1, weightInGrams: parcel.weightInGrams,
          trackingNumber: "PK" + String(id * 10 + i + 1).padStart(9, "0") + "GB" })).reverse();
        const result = { orderIdentifier: id, orderReference: reference, printedOn: "2026-11-30T09:00:00Z",
          createdOn: new Date().toISOString(), label: Buffer.from(pdf).toString("base64"), recipient: item.recipient,
          trackingNumber: boxes ? "PK" + String(id * 10).padStart(9, "0") + "GB_CON" : packages[0].trackingNumber, packages };
        records.set(reference, result);
        if (interruptedReceipts.has(reference)) return RuntimeResponse.json({}, { status: 502 });
        return RuntimeResponse.json({ createdOrders: [result], successCount: 1, errorsCount: 0 });
      }
      if (url.pathname.endsWith("/label")) {
        downloadedLabels++;
        if (beforePdf) await beforePdf();
        return new RuntimeResponse(pdf, { headers: { "content-type": "application/pdf" } });
      }
      carrierReads++;
      const selector = decodeURIComponent(url.pathname.split("/").at(-1));
      if (/^\d+$/.test(selector)) {
        const pinned = [...records.values()].find(row => row.orderIdentifier === Number(selector));
        return RuntimeResponse.json(pinned ? [pinned] : []);
      }
      const reference = selector.replaceAll('"', "");
      return RuntimeResponse.json(records.has(reference) ? [records.get(reference)] : []);
    } } },
  }] });
  t.after(() => worker.dispose());
  let cookie;
  const call = (path, method = "GET", body) => worker.dispatchFetch(host + path, {
    method, headers: { origin: host, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const setup = await call("/api/auth/setup", "POST", { code: setupCode, name: "Test Admin", username: "ship.admin", password: "Local test password 2026!" });
  assert.equal(setup.status, 200);
  cookie = setup.headers.getSetCookie().find(value => /^sfbb_session=[^;]/.test(value)).split(";")[0];
  const db = await worker.getD1Database("DB");
  const { version } = await (await call(settingsPath)).json();
  assert.equal((await call(settingsPath, "PUT", { ifVersion: version, enabled: true })).status, 200);
  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('customer',?,?,1,?)")
    .bind(customerId, JSON.stringify({ business, email: "orders@example.test" }), Date.now()).run();
  const seed = id => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('order',?,?,1,?)")
    .bind(id, JSON.stringify({ preview: false, customerId, status: "Ready", delivery: "Delivery", business, createdAt: Date.now(),
      grams: 36000, packs: 36, pence: 38016, deliveryPence: 745, totalPence: 38784,
      lines: [{ productId: "brazil", title: "Brazil", pack: "kilo", grind: "beans", quantity: 18, grams: 1000, price: 1001 },
        { productId: "ethiopia", title: "Ethiopia", pack: "kilo", grind: "beans", quantity: 18, grams: 1000, price: 1111 }],
      locationSnapshot: { address: "18 Example Lane\nNorwich", postcode: "NR1 5AB" } }), Date.now()).run();

  const id = orderRef(41), base = shipPath(id), path = base + "/boxes";
  await seed(id);
  const saved = await call(path, "PUT", { ifVersion: 1, planVersion: null, weights: [18800, 19800], contents: [[18, 0], [0, 18]] });
  assert.equal(saved.status, 200, await saved.clone().text());
  const plan = await saved.json();
  assert.equal(plan.bookAsConsignment, true);
  assert.equal(plan.consignment.reference, id + "-C2");
  assert.equal(plan.consignment.weightGrams, 38600);
  assert.equal(plan.consignment.canCreate, true);
  assert.deepEqual(plan.boxes.map(box => box.canCreate), [false, false]);
  const body = { ifVersion: 1, recipient, planVersion: plan.planVersion, weightGrams: plan.consignment.weightGrams,
    bookingVersion: plan.bookingVersion, bookingService: plan.bookingService };

  // Parcelforce never books a box on its own, and a consignment is never booked for the wrong total.
  const single = await call(path + "/1/preflight", "POST", { ...body, weightGrams: 18800 });
  assert.equal(single.status, 409);
  assert.equal((await call(path + "/all/book", "POST", { ...body, weightGrams: 38000 })).status, 409);
  const check = await call(path + "/all/preflight", "POST", body);
  assert.equal(check.status, 200, await check.clone().text());
  assert.equal((await check.json()).ready, true);
  assert.equal(posted.length, 0);

  const booked = await Promise.all([call(path + "/all/book", "POST", body), call(path + "/all/book", "POST", body)]);
  assert.ok(booked.some(response => response.status === 201), await Promise.all(booked.map(r => r.clone().text())));
  assert.equal(posted.length, 1, "one Click & Drop order for the whole plan");
  const [item] = posted;
  assert.equal(item.orderReference, id + "-C2");
  assert.deepEqual(item.packages.map(p => [p.weightInGrams, p.packageFormatIdentifier]), [[18800, "parcel"], [19800, "parcel"]]);
  assert.equal(Math.round(item.subtotal * 100), 38016);
  assert.equal(Math.round(item.total * 100), 38784);
  assert.equal(item.postageDetails.serviceCode, "NDA");

  const after = await (await call(path)).json();
  assert.equal(after.consignment.shipment.state, "labelled", JSON.stringify(after.consignment));
  assert.equal(after.consignment.canCreate, false);
  assert.equal(after.consignment.canDownloadLabel, true);
  const provider = after.consignment.shipment.orderId;
  assert.deepEqual(after.boxes.map(box => [box.inConsignment, box.shipment.trackingNumber, box.canDownloadLabel]),
    [1, 2].map(n => [true, "PK" + String(provider * 10 + n).padStart(9, "0") + "GB", false]));
  assert.equal(after.scanDispatch.state, "preparing", "not ambiguous: the boxes share one booking");
  assert.equal(after.canChangePlan, false);
  assert.equal((await call(path, "PUT", { ifVersion: 1, planVersion: plan.planVersion, weights: [19000, 19600], contents: [[18, 0], [0, 18]] })).status, 409);

  await t.test("background tracking reads leave consignment mirrors untouched", async () => {
    const firstBox = id + "-B1", secondBox = id + "-B2";
    await db.prepare("DELETE FROM wholesale_royal_mail_shipments WHERE order_id=?").bind(secondBox).run();
    await db.batch([
      db.prepare("CREATE TABLE mirror_writes (id TEXT NOT NULL)"),
      db.prepare(`CREATE TRIGGER watch_mirror_inserts AFTER INSERT ON wholesale_royal_mail_shipments
        WHEN NEW.consignment_of IS NOT NULL BEGIN INSERT INTO mirror_writes VALUES (NEW.order_id); END`),
      db.prepare(`CREATE TRIGGER watch_mirror_updates AFTER UPDATE ON wholesale_royal_mail_shipments
        WHEN NEW.consignment_of IS NOT NULL BEGIN INSERT INTO mirror_writes VALUES (NEW.order_id); END`),
    ]);
    const writes = async () => (await db.prepare("SELECT id FROM mirror_writes ORDER BY id").all()).results.map(row => row.id);
    const clear = () => db.prepare("DELETE FROM mirror_writes").run();
    const outboundBefore = [carrierReads, downloadedLabels, posted.length];
    const poll = await call(base + "?trackingOnly=1");
    assert.equal(poll.status, 200, await poll.clone().text());
    assert.equal((await poll.json()).scanDispatch.total, 2);
    assert.deepEqual(await writes(), []);
    assert.deepEqual([carrierReads, downloadedLabels, posted.length], outboundBefore);

    assert.equal((await call(base)).status, 200);
    assert.deepEqual(await writes(), [firstBox, secondBox], "opening shipping repairs the missing mirror");
    await clear();
    assert.equal((await call(path + "/1?trackingOnly=1")).status, 200);
    assert.deepEqual(await writes(), [firstBox, secondBox], "piece routes keep their regular behavior");
    await clear();
    assert.equal((await call(base + "/refresh-tracking?trackingOnly=1", "POST", {})).status, 200);
    assert.deepEqual(await writes(), [firstBox, secondBox], "the flag does not affect refresh requests");
    await db.batch([
      db.prepare("DROP TRIGGER watch_mirror_inserts"), db.prepare("DROP TRIGGER watch_mirror_updates"),
      db.prepare("DROP TABLE mirror_writes"),
    ]);
  });

  // Box rows copy the booking: their own label, refresh and booking routes are closed.
  const boxLabel = await call(path + "/1/label");
  assert.equal(boxLabel.status, 409);
  assert.equal((await boxLabel.json()).code, "royal_mail_consignment");
  assert.equal((await call(path + "/2/refresh", "POST", {})).status, 409);
  const numbers = after.boxes.map(box => box.shipment.trackingNumber);
  const verify = trackingNumbers => call(path + "/all/verify", "POST", { ifVersion: 1, planVersion: plan.planVersion,
    bookingVersion: plan.bookingVersion, confirmed: true, trackingNumbers });
  assert.equal((await verify(numbers)).status, 409, "an unheld consignment cannot be changed by verification");
  assert.equal((await (await call(base)).json()).readyForHandover, false);
  const label = await call(path + "/all/label");
  assert.equal(label.status, 200);
  assert.match(label.headers.get("content-disposition"), new RegExp(id + "-C2"));
  const ready = await (await call(path)).json();
  assert.equal(ready.readyForHandover, true);
  assert.equal(ready.scanDispatch.state, "awaiting");
  assert.ok(ready.boxes.every(box => box.shipment.labelDownloadedAt));

  const custody = box => db.prepare(`INSERT INTO wholesale_royal_mail_custody
      (shipment_id,booking_operation,number,booking_connection,provider_id,event_at,event_code,observed_at)
      SELECT order_id,operation,tracking_number,booking_connection,provider_id,?,'EVNAC',? FROM wholesale_royal_mail_shipments WHERE order_id=?`)
    .bind(Date.now(), Date.now(), id + "-B" + box).run();
  await custody(1);
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET carrier_status='Item received', carrier_event_at=? WHERE order_id=?")
    .bind(new Date().toISOString(), id + "-B1").run();
  const priorIdentity = await db.prepare("SELECT operation, label_downloaded_at FROM wholesale_royal_mail_shipments WHERE order_id=?")
    .bind(id + "-C2").first();
  const replacementNumber = "ZZ123456789GB";
  records.get(id + "-C2").packages.find(box => box.packageNumber === 2).trackingNumber = replacementNumber;
  const outdated = await call(path + "/all/label");
  assert.equal(outdated.status, 409);
  assert.equal((await outdated.json()).code, "label_needs_review");
  assert.equal(downloadedLabels, 1, "do not request combined PDF bytes with a changed later box");
  const held = await (await call(path)).json();
  assert.equal(held.consignment.shipment.reviewRequired, true);
  assert.equal(held.boxes[1].shipment.trackingNumber, numbers[1]);
  assert.equal((await verify(numbers)).status, 409, "the previous box numbers cannot clear a hold");
  const corrected = await verify([numbers[0], replacementNumber]);
  assert.equal(corrected.status, 200, await corrected.clone().text());
  const nextIdentity = await db.prepare("SELECT operation, label_downloaded_at FROM wholesale_royal_mail_shipments WHERE order_id=?")
    .bind(id + "-C2").first();
  assert.notEqual(nextIdentity.operation, priorIdentity.operation, "retire the previous custody identity despite the same first box");
  assert.equal(nextIdentity.label_downloaded_at, null, "a changed combined label must be downloaded again");
  const verified = await (await call(path)).json();
  assert.equal(verified.consignment.shipment.reviewRequired, false);
  assert.deepEqual(verified.boxes.map(box => [box.shipment.trackingNumber, box.shipment.labelDownloadedAt]),
    [[numbers[0], null], [replacementNumber, null]]);
  assert.ok(verified.boxes.every(box => !box.shipment.carrierStatus && !box.shipment.carrierEventAt));
  assert.equal((await call(path + "/all/label")).status, 200);
  assert.equal(downloadedLabels, 2);
  assert.equal((await (await call(path)).json()).scanDispatch.state, "awaiting", "old custody cannot complete the replacement");

  const dispatch = await call(orderPath(id), "PATCH", { ifVersion: 1, status: "Dispatched", customerId, trackingUrl: "" });
  assert.equal(dispatch.status, 409);
  assert.equal((await dispatch.json()).code, "royal_mail_awaiting_scan");
  await custody(1);
  assert.equal((await (await call(path)).json()).scanDispatch.state, "partial");
  assert.equal(await (await worker.dispatchFetch("https://scans.fixture/" + id)).json(), false);
  await custody(2);
  assert.equal(await (await worker.dispatchFetch("https://scans.fixture/" + id)).json(), true);
  const saved2 = await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(id).first();
  assert.equal(JSON.parse(saved2.data).status, "Dispatched");
  assert.equal(posted.length, 1);

  const external = orderRef(147), externalPath = shipPath(external) + "/boxes";
  await seed(external);
  const externalPlan = await (await call(externalPath, "PUT", {
    ifVersion: 1, planVersion: null, weights: [18800, 19800], contents: [[18, 0], [0, 18]],
  })).json();
  const externalNumbers = ["AA123456789GB", "BB123456789GB"];
  const externalReference = external + "-C2";
  records.set(externalReference, {
    orderIdentifier: 991, orderReference: externalReference, printedOn: "2026-11-30T09:00:00Z",
    recipient: { address: { addressLine1: "18 Example Lane", city: "Norwich", postcode: "NR1 5AB", countryCode: "GBR" } },
    packages: externalNumbers.map((trackingNumber, i) => ({ packageNumber: i + 1, trackingNumber,
      weightInGrams: [18800, 19800][i] })).reverse(),
  });
  const externalDetails = await (await call(externalPath + "/all")).json();
  assert.equal(externalDetails.canLinkOrder, true);
  const externalBody = { ifVersion: 1, planVersion: externalPlan.planVersion, bookingVersion: externalPlan.bookingVersion };
  records.get(externalReference).recipient.address.postcode = "NR2 1DE";
  assert.equal((await call(externalPath + "/all/link-order", "POST", {
    ...externalBody, operation: externalDetails.linkOperation, orderNumber: 991,
  })).status, 409, "a fresh manual link cannot attach a carrier booking for a different destination");
  records.get(externalReference).recipient.address.postcode = "NR1 5AB";
  const retryLink = await (await call(externalPath + "/all")).json();
  const linked = await call(externalPath + "/all/link-order", "POST", { ...externalBody, operation: retryLink.linkOperation, orderNumber: 991 });
  assert.equal(linked.status, 200, await linked.clone().text());
  assert.equal((await linked.json()).shipment.reviewRequired, true);
  assert.equal((await call(externalPath + "/all/label")).status, 409);
  records.get(externalReference).recipient.address.postcode = "NR2 1DE";
  assert.equal((await call(externalPath + "/all/verify", "POST", {
    ...externalBody, confirmed: true, trackingNumbers: externalNumbers,
  })).status, 409, "an explicit destination mismatch cannot be confirmed by entering the label's numbers");
  records.get(externalReference).recipient.address.postcode = "NR1 5AB";
  assert.equal((await call(externalPath + "/all/verify", "POST", {
    ...externalBody, confirmed: true, trackingNumbers: externalNumbers,
  })).status, 200);
  const beforeRotation = downloadedLabels;
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET booking_connection=? WHERE order_id=?")
    .bind("previous-connection", externalReference).run();
  assert.equal((await call(externalPath + "/all/label")).status, 409);
  assert.equal(downloadedLabels, beforeRotation, "a changed connection cannot release the label before review");
  assert.equal((await call(externalPath + "/all/verify", "POST", {
    ...externalBody, confirmed: true, trackingNumbers: [externalNumbers[0], "ZZ123456789GB"],
  })).status, 409, "a different package mapping cannot be accepted on a changed connection");
  assert.equal((await call(externalPath + "/all/verify", "POST", {
    ...externalBody, confirmed: true, trackingNumbers: externalNumbers,
  })).status, 200);
  const manuallyDispatch = () => call(orderPath(external), "PATCH", {
    ifVersion: 1, status: "Dispatched", manualHandover: true, customerId, trackingUrl: "",
  });
  assert.equal((await manuallyDispatch()).status, 409, "manual handover still requires the downloaded label for every box");
  beforePdf = () => db.prepare("UPDATE wholesale_royal_mail_shipments SET package_numbers=? WHERE order_id=?")
    .bind(JSON.stringify([externalNumbers[0], "ZZ123456789GB"]), externalReference).run();
  const staleDownload = await call(externalPath + "/all/label");
  beforePdf = undefined;
  assert.equal(staleDownload.status, 409, "an identity change during PDF download blocks release");
  const afterRace = await db.prepare("SELECT label_downloaded_at FROM wholesale_royal_mail_shipments WHERE order_id=?")
    .bind(externalReference).first();
  assert.equal(afterRace.label_downloaded_at, null);
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET package_numbers=? WHERE order_id=?")
    .bind(JSON.stringify(externalNumbers), externalReference).run();
  assert.equal((await call(externalPath + "/all/label")).status, 200);
  const manual = await manuallyDispatch();
  assert.equal(manual.status, 200, await manual.clone().text());
  const sentWithoutScans = (await manual.json()).order;
  assert.equal(sentWithoutScans.status, "Dispatched");
  assert.equal(sentWithoutScans.manualDispatch.by, "Test Admin");
  assert.equal(posted.length, 1, "linking and verifying the consignment never buys postage");

  await t.test("an existing independent box keeps its mode and service when the business changes to Parcelforce", async () => {
    const legacy = orderRef(42), boxes = shipPath(legacy) + "/boxes";
    const service = value => db.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.royalMailService',?),version=version+1
      WHERE kind='customer' AND id=?`).bind(value, customerId).run();
    await service("TPS48");
    await seed(legacy);
    const reviewed = await (await call(boxes, "PUT", { ifVersion: 1, planVersion: null, weights: [18800, 19800], contents: [[18, 0], [0, 18]] })).json();
    assert.equal(reviewed.bookAsConsignment, false);
    const payload = { ifVersion: 1, recipient, planVersion: reviewed.planVersion, bookingVersion: reviewed.bookingVersion,
      bookingService: "TPS48", weightGrams: 18800 };
    const firstBox = await call(boxes + "/1/book", "POST", payload);
    assert.equal(firstBox.status, 201, await firstBox.clone().text());
    await service(null);
    const resumed = await (await call(boxes)).json();
    assert.equal(resumed.bookAsConsignment, false);
    assert.equal(resumed.bookingService, "TPS48");
    assert.equal(resumed.boxes[1].canCreate, true);
    const invalidMode = await call(boxes + "/all/book", "POST", { ...payload, bookingService: "NDA", weightGrams: 38600 });
    assert.equal((await invalidMode.json()).code, "royal_mail_booking_policy_changed");
    const second = await call(boxes + "/2/book", "POST", { ...payload, weightGrams: 19800 });
    assert.equal(second.status, 201, await second.clone().text());
    assert.deepEqual(posted.slice(-2).map(item => [item.orderReference, item.postageDetails.serviceCode]),
      [[legacy + "-B1", "TPS48"], [legacy + "-B2", "TPS48"]]);
  });

  await t.test("background recovery repairs box records and protects a consignment from an independent link", async () => {
    const pending = orderRef(43), parent = pending + "-C2", boxes = shipPath(pending) + "/boxes";
    const runJob = async job => {
      const response = await worker.dispatchFetch("https://scans.fixture/" + job);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(await response.json(), true);
    };
    await seed(pending);
    const reviewed = await (await call(boxes, "PUT", { ifVersion: 1, planVersion: null, weights: [18800, 19800], contents: [[18, 0], [0, 18]] })).json();
    await db.prepare(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,weight_grams,updated_at,requested_at)
      VALUES(?,'failed','unsent-box',1,18800,?,0)`).bind(pending + "-B1", Date.now()).run();
    interruptedReceipts.add(parent);
    const result = await call(boxes + "/all/book", "POST", { ifVersion: 1, recipient, planVersion: reviewed.planVersion,
      weightGrams: 38600, bookingVersion: reviewed.bookingVersion, bookingService: reviewed.bookingService });
    assert.equal(result.status, 202, await result.clone().text());
    const firstBox = await (await call(boxes + "/1")).json();
    assert.equal(!!firstBox.canLinkOrder, false);
    const beforeLink = carrierReads;
    const link = await call(boxes + "/1/link-order", "POST", { ifVersion: 1, planVersion: reviewed.planVersion,
      bookingVersion: reviewed.bookingVersion, operation: "unsent-box", orderNumber: 999 });
    assert.equal((await link.json()).code, "royal_mail_consignment");
    assert.equal(carrierReads, beforeLink);

    await db.prepare("UPDATE wholesale_royal_mail_shipments SET recovery_due_at=? WHERE order_id=?")
      .bind(Date.now() - 1000, parent).run();
    await runJob("recover");
    const synced = () => db.prepare(`SELECT order_id,state,operation,consignment_of,review_required
      FROM wholesale_royal_mail_shipments WHERE order_id GLOB ? ORDER BY order_id`).bind(pending + "-B*").all();
    let children = (await synced()).results;
    assert.deepEqual(children.map(box => [box.state, box.consignment_of, box.review_required]),
      [["labelled", parent, 0], ["labelled", parent, 0]]);
    assert.notEqual(children[0].operation, "unsent-box", "replace a definitively unsent reservation with the purchased box");
    const expected = records.get(parent).packages.map(parcel => parcel.trackingNumber);
    const poll = async at => {
      const reply = await worker.dispatchFetch("https://scans.fixture/poll?at=" + at);
      assert.equal(reply.status, 200, await reply.clone().text());
      return reply.json();
    };
    const at = Date.now();
    const initial = await poll(at);
    assert.ok(expected.every(number => !initial.includes(number)), "undownloaded labels do not enter the public tracker");
    assert.equal((await call(boxes + "/all/label")).status, 200);
    const checked = new Set();
    for (let tick = 1; tick <= 4 && expected.some(number => !checked.has(number)); tick++) {
      for (const number of await poll(at + tick * 15 * 60_000)) checked.add(number);
    }
    assert.ok(expected.every(number => checked.has(number)), "the scheduled monitor checks each recovered box by its own label");

    // A parent saved by an older Worker may already have some missing mirrors.
    await db.prepare("DELETE FROM wholesale_royal_mail_shipments WHERE order_id=?").bind(pending + "-B2").run();
    await db.prepare(`UPDATE wholesale_royal_mail_shipments SET consignment_of=NULL,state='review',operation='separate-held-box'
      WHERE order_id=?`).bind(pending + "-B1").run();
    await runJob("recover");
    children = (await synced()).results;
    assert.deepEqual(children.map(box => [box.state, box.consignment_of]), [["review", null], ["labelled", parent]]);
    assert.equal(children[0].operation, "separate-held-box", "never overwrite an independent held booking");
  });
});
