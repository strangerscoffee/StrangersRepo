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
      export { LiveHub } from "./src/index.ts";
      export default { ...app, async fetch(request, env, ctx) {
        const endpoint = new URL(request.url);
        if (endpoint.hostname === "scans.fixture") return Response.json(await completeScannedRoyalMailOrder(env, endpoint.pathname.slice(1)));
        return app.fetch(request, env, ctx);
      } };
    ` },
    format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], write: false });
  const records = new Map();
  const posted = [];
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
        WHOLESALE_ROYAL_MAIL_TRACKING_CLIENT_ID: binding("fixture-tracking-id"),
        WHOLESALE_ROYAL_MAIL_TRACKING_CLIENT_SECRET: binding("fixture-tracking-secret"),
        WHOLESALE_ROYAL_MAIL_TRACKING_TERMS_ACCEPTED: binding("yes"),
      },
    },
    dev: { outboundService: { type: "fetcher", handler: async request => {
      const url = new URL(request.url);
      if (url.host === "api.resend.com") return RuntimeResponse.json({ id: "email" });
      if (url.host === "api.royalmail.net") return RuntimeResponse.json({ mailPieces: [] });
      assert.equal(url.host, "api.parcel.royalmail.com");
      if (request.method === "POST") {
        const { items: [item] } = await request.json();
        posted.push(item);
        const reference = item.orderReference;
        const boxes = /-C(\d+)$/.exec(reference);
        const id = nextProviderId++;
        // Click & Drop gives a consignment one …_CON number and a number for each package.
        const result = { orderIdentifier: id, orderReference: reference, printedOn: "2026-11-30T09:00:00Z",
          label: Buffer.from(pdf).toString("base64"),
          trackingNumber: boxes ? "PK" + String(id * 10).padStart(9, "0") + "GB_CON" : "AB123456789GB",
          packages: item.packages.map((_, i) => ({ packageNumber: i + 1, trackingNumber: "PK" + String(id * 10 + i + 1).padStart(9, "0") + "GB" })) };
        records.set(reference, result);
        return RuntimeResponse.json({ createdOrders: [result], successCount: 1, errorsCount: 0 });
      }
      if (url.pathname.endsWith("/label")) return new RuntimeResponse(pdf, { headers: { "content-type": "application/pdf" } });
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

  // Box rows copy the booking: their own label, refresh and booking routes are closed.
  const boxLabel = await call(path + "/1/label");
  assert.equal(boxLabel.status, 409);
  assert.equal((await boxLabel.json()).code, "royal_mail_consignment");
  assert.equal((await call(path + "/2/refresh", "POST", {})).status, 409);
  assert.equal((await call(path + "/all/verify", "POST", {})).status, 404);
  assert.equal((await (await call(base)).json()).readyForHandover, false);
  const label = await call(path + "/all/label");
  assert.equal(label.status, 200);
  assert.match(label.headers.get("content-disposition"), new RegExp(id + "-C2"));
  const ready = await (await call(path)).json();
  assert.equal(ready.readyForHandover, true);
  assert.equal(ready.scanDispatch.state, "awaiting");
  assert.ok(ready.boxes.every(box => box.shipment.labelDownloadedAt));

  const dispatch = await call(orderPath(id), "PATCH", { ifVersion: 1, status: "Dispatched", customerId, trackingUrl: "" });
  assert.equal(dispatch.status, 409);
  assert.equal((await dispatch.json()).code, "royal_mail_awaiting_scan");
  const custody = box => db.prepare(`INSERT INTO wholesale_royal_mail_custody
      (shipment_id,booking_operation,number,booking_connection,provider_id,event_at,event_code,observed_at)
      SELECT order_id,operation,tracking_number,booking_connection,provider_id,?,'EVNAC',? FROM wholesale_royal_mail_shipments WHERE order_id=?`)
    .bind(Date.now(), Date.now(), id + "-B" + box).run();
  await custody(1);
  assert.equal((await (await call(path)).json()).scanDispatch.state, "partial");
  assert.equal(await (await worker.dispatchFetch("https://scans.fixture/" + id)).json(), false);
  await custody(2);
  assert.equal(await (await worker.dispatchFetch("https://scans.fixture/" + id)).json(), true);
  const saved2 = await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(id).first();
  assert.equal(JSON.parse(saved2.data).status, "Dispatched");
  assert.equal(posted.length, 1);
});
