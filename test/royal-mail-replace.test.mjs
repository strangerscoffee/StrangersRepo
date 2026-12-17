// Replace label (the owner's request, 2 Dec 2026; src/royalMailReplace.ts): cancelling an order's Royal Mail labels in
// Click & Drop (DELETE /orders/{id}) so new ones can be made. Staff only once the order changed; nothing once scanned;
// the booking is removed only when Click & Drop confirms the cancellation or no longer has the order.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response as RuntimeResponse } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const admin = "https://admin.staffstrangerscoffee.com", diary = "https://staffstrangerscoffee.com";
const pdf = "%PDF-1.7\nFixture label\n%%EOF\n";
const setupCode = "royal-mail-replace-test";
const business = "Example Coffee Bar";
const customerId = "538d867c-7d6e-4813-9e44-eaa2b5d70b3a";
const orderRef = index => "WS-" + index.toString(16).toUpperCase().padStart(32, "0");
const shipPath = id => "/api/admin/wholesale/orders/" + id + "/shipping";
const staffPath = id => "/api/staff-orders/orders/" + id + "/shipping";
const settingsPath = "/api/admin/wholesale/royal-mail";
const binding = value => ({ type: "text", value });
const recipient = { name: "Example Coffee Bar", line1: "18 Example Lane", city: "Norwich", postcode: "NR1 5AB" };

test("Replace label cancels the Click & Drop order and frees the order for a new label", async t => {
  const bundle = await build({ absWorkingDir: root, bundle: true, entryPoints: ["src/index.ts"],
    format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], write: false });
  const records = new Map();
  const deletes = [], emails = [];
  let deleteMode = "ok", lookupFails = false, nextProviderId = 900;
  const worker = new Miniflare({ host: "127.0.0.1", port: 0, telemetry: { enabled: false }, cf: false, workers: [{
    config: {
      name: "royal-mail-replace", compatibilityDate: "2026-10-01",
      manifest: { modulesRoot: root, mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
      assets: { directory: root + "public", runWorkerFirst: true, hasUserWorker: true },
      exports: { LiveHub: { type: "durable-object", storage: "sqlite" } },
      env: {
        ASSETS: { type: "assets" }, DB: { type: "d1", name: "royal-mail-replace-db" },
        FILES: { type: "kv", id: "royal-mail-replace-files" },
        LIVE: { type: "durable-object", worker: "royal-mail-replace", exportName: "LiveHub" },
        SETUP_CODE: binding(setupCode), ADMIN_HOST: binding("admin.staffstrangerscoffee.com"),
        PREVIEW_HOST: binding("strangerscoffee.trade"), LEGACY_PREVIEW_HOST: binding("preview.staffstrangerscoffee.com"),
        COOKIE_DOMAIN: binding("staffstrangerscoffee.com"), RESEND_API_KEY: binding("fixture-email"),
        WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: binding("fixture-click-drop"),
        WHOLESALE_ROYAL_MAIL_SERVICE_CODE: binding("NDA"),
      },
    },
    dev: { outboundService: { type: "fetcher", handler: async request => {
      const url = new URL(request.url);
      if (url.host === "api.resend.com") { emails.push(await request.json()); return RuntimeResponse.json({ id: "email" }); }
      assert.equal(url.host, "api.parcel.royalmail.com");
      if (request.method === "DELETE") {
        const id = Number(url.pathname.split("/").at(-1));
        deletes.push(id);
        const found = [...records.values()].find(row => row.orderIdentifier === id);
        if (deleteMode === "refuse") return RuntimeResponse.json({ deletedOrders: [], errors: [{ orderIdentifier: id, code: "E1", message: "Order has been despatched" }] });
        if (deleteMode === "lost") { if (found) records.delete(found.orderReference); return RuntimeResponse.json({}, { status: 502 }); }
        if (deleteMode === "error") return RuntimeResponse.json({}, { status: 500 });
        if (found) records.delete(found.orderReference);
        return RuntimeResponse.json({ deletedOrders: [{ orderIdentifier: id, orderReference: found?.orderReference }], errors: [] });
      }
      if (request.method === "POST") {
        const { items: [item] } = await request.json();
        const reference = item.orderReference, id = nextProviderId++;
        const packages = item.packages.map((parcel, i) => ({ packageNumber: i + 1, weightInGrams: parcel.weightInGrams,
          trackingNumber: "PK" + String(id * 10 + i + 1).padStart(9, "0") + "GB" }));
        const result = { orderIdentifier: id, orderReference: reference, printedOn: "2026-12-02T09:00:00Z", createdOn: new Date().toISOString(),
          label: Buffer.from(pdf).toString("base64"), recipient: item.recipient, packages,
          trackingNumber: packages.length > 1 ? "PK" + String(id * 10).padStart(9, "0") + "GB_CON" : packages[0].trackingNumber };
        records.set(reference, result);
        return RuntimeResponse.json({ createdOrders: [result], successCount: 1, errorsCount: 0 });
      }
      if (url.pathname.endsWith("/label")) return new RuntimeResponse(pdf, { headers: { "content-type": "application/pdf" } });
      if (lookupFails) return RuntimeResponse.json({}, { status: 500 });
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
  const cookieOf = response => response.headers.getSetCookie().find(value => /^sfbb_session=[^;]/.test(value)).split(";")[0];
  let adminCookie, staffCookie;
  const call = (path, method = "GET", body, origin = admin, cookie = adminCookie) => worker.dispatchFetch(origin + path, {
    method, headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const staff = (id, method = "GET", body, suffix = "") => call(staffPath(id) + suffix, method, body, diary, staffCookie);
  const setup = await call("/api/auth/setup", "POST", { code: setupCode, name: "Test Admin", username: "ship.admin", password: "Local test password 2026!" });
  assert.equal(setup.status, 200);
  adminCookie = cookieOf(setup);
  const db = await worker.getD1Database("DB");
  await db.prepare("UPDATE users SET email='owner@example.test' WHERE username='ship.admin'").run();
  const { version } = await (await call(settingsPath)).json();
  assert.equal((await call(settingsPath, "PUT", { ifVersion: version, enabled: true })).status, 200);
  const created = await (await call("/api/admin/users", "POST", { name: "Packing Staff", username: "packing.staff", role: "staff", password: "Temporary Packing Password!" })).json();
  const signedIn = await call("/api/auth/change", "POST", { username: "packing.staff", password: "Temporary Packing Password!", newPassword: "Staff Packing Password!" }, diary, null);
  assert.equal(signedIn.status, 200);
  staffCookie = cookieOf(signedIn);
  assert.equal((await call("/api/admin/users/" + created.user.id + "/orders-access", "PUT", { enabled: true, ifVersion: 0 })).status, 200);

  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('customer',?,?,1,?)")
    .bind(customerId, JSON.stringify({ business, email: "orders@example.test", status: "Active" }), Date.now()).run();
  const lines = quantity => [{ productId: "brazil", title: "Brazil", pack: "kilo", grind: "beans", quantity, grams: 1000, price: 1001 }];
  const seed = (id, quantity = 6) => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('order',?,?,1,?)")
    .bind(id, JSON.stringify({ preview: false, customerId, status: "Ready", delivery: "Delivery", business, createdAt: Date.now(),
      grams: quantity * 1000, packs: quantity, pence: quantity * 1001, deliveryPence: 0, totalPence: quantity * 1001,
      paymentTerms: { id: "net-30" }, lines: lines(quantity),
      locationSnapshot: { contact: "Shipping contact", address: "18 Example Lane\nNorwich NR1 5AB", postcode: "NR1 5AB" } }), Date.now()).run();
  const editBags = (id, quantity) => db.prepare(`UPDATE wholesale_preview SET version=version+1,
      data=json_set(data,'$.grams',?,'$.packs',?,'$.lines',json(?)) WHERE kind='order' AND id=?`)
    .bind(quantity * 1000, quantity, JSON.stringify(lines(quantity)), id).run();
  const rows = id => db.prepare("SELECT order_id, review_required, problem FROM wholesale_royal_mail_shipments WHERE order_id=? OR order_id GLOB ?")
    .bind(id, id + "-[BC]*").all().then(r => r.results);
  const book = async id => {
    const view = await (await call(shipPath(id))).json();
    const booked = await call(shipPath(id), "POST", { ifVersion: view.orderVersion, recipient, weightGrams: 6600,
      bookingVersion: view.bookingVersion, bookingService: view.bookingService });
    assert.equal(booked.status, 201, await booked.clone().text());
  };

  // A single parcel: admins may replace any unscanned label; staff only once the order has changed.
  const single = orderRef(1);
  await seed(single);
  await book(single);
  const [{ order_id: bookedId }] = await rows(single);
  assert.equal(bookedId, single);
  assert.equal((await (await call(shipPath(single))).json()).canReplaceLabel, true);
  assert.equal((await (await staff(single)).json()).canReplaceLabel, false);
  const body = v => ({ ifVersion: v, confirmRemoved: true, reason: "Customer added two bags" });
  const unchanged = await staff(single, "POST", body(1), "/replace");
  assert.equal(unchanged.status, 409);
  assert.equal((await unchanged.json()).code, "royal_mail_replace_needs_admin");
  assert.equal(deletes.length, 0);

  await editBags(single, 8);
  assert.equal((await (await staff(single)).json()).canReplaceLabel, true);
  assert.equal((await staff(single, "POST", { ...body(2), confirmRemoved: false }, "/replace")).status, 400);
  assert.equal((await staff(single, "POST", { ...body(2), reason: "  " }, "/replace")).status, 400);
  assert.equal((await staff(single, "POST", body(1), "/replace")).status, 409, "an older copy of the order is refused");

  // Click & Drop refuses: nothing changes on the website, and the hold is lifted again.
  deleteMode = "refuse";
  const refused = await staff(single, "POST", body(2), "/replace");
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).problem, /Order has been despatched/);
  assert.deepEqual((await rows(single)).map(r => [r.review_required, r.problem]), [[0, null]]);

  // A lost reply counts only once Click & Drop no longer has the order.
  deleteMode = "lost";
  const lost = await staff(single, "POST", body(2), "/replace");
  assert.equal(lost.status, 200, await lost.clone().text());
  const replaced = await lost.json();
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.cancelled.length, 1);
  assert.deepEqual(await rows(single), []);
  const audit = await db.prepare("SELECT actor, text FROM audit_log WHERE kind='royal_mail_label_replaced'").all();
  assert.equal(audit.results.length, 1);
  assert.match(audit.results[0].text, /Packing Staff \(staff\) replaced .* Reason: Customer added two bags/);
  const notification = emails.find(mail => /Royal Mail label cancelled for Example Coffee Bar by Packing Staff/.test(mail.subject));
  assert.ok(notification, JSON.stringify(emails.map(m => m.subject)));
  for (const content of [notification.html, notification.text]) assert.ok(content.includes(admin + "/#wholesale/orders?order=" + single));
  const fresh = await (await staff(single)).json();
  assert.equal(fresh.canCreate, true, "a new label can be requested");
  assert.equal(fresh.canReplaceLabel, false);

  // Once Royal Mail has scanned a parcel, nobody can replace it.
  const scanned = orderRef(2);
  await seed(scanned);
  await book(scanned);
  await db.prepare(`INSERT INTO wholesale_royal_mail_custody (shipment_id,booking_operation,number,booking_connection,provider_id,event_at,event_code,observed_at)
      SELECT order_id,operation,tracking_number,booking_connection,provider_id,?,'EVNAC',? FROM wholesale_royal_mail_shipments WHERE order_id=?`)
    .bind(Date.now(), Date.now(), scanned).run();
  assert.equal((await (await call(shipPath(scanned))).json()).canReplaceLabel, false);
  const late = await call(shipPath(scanned) + "/replace", "POST", body(1));
  assert.equal(late.status, 409);
  assert.equal((await late.json()).code, "royal_mail_replace_unavailable");

  // No clear answer and no way to check: the label stays held with a warning, never silently freed.
  const unsure = orderRef(3);
  await seed(unsure);
  await book(unsure);
  deleteMode = "error"; lookupFails = true;
  const unclear = await call(shipPath(unsure) + "/replace", "POST", body(1));
  assert.equal(unclear.status, 409);
  const [held] = await rows(unsure);
  assert.equal(held.review_required, 1);
  assert.match(held.problem, /wasn't confirmed by Click & Drop/);
  lookupFails = false;

  // A Parcelforce consignment: one cancellation for the booking, and every box row goes with it; the box plan stays.
  deleteMode = "ok";
  const boxed = orderRef(4);
  await seed(boxed, 36);
  const plan = await (await call(shipPath(boxed) + "/boxes", "PUT", { ifVersion: 1, planVersion: null, weights: [18800, 18800], contents: [[18], [18]] })).json();
  assert.equal(plan.bookAsConsignment, true, JSON.stringify(plan));
  const consign = await call(shipPath(boxed) + "/boxes/all/book", "POST", { ifVersion: 1, recipient, planVersion: plan.planVersion,
    weightGrams: plan.consignment.weightGrams, bookingVersion: plan.bookingVersion, bookingService: plan.bookingService });
  assert.equal(consign.status, 201, await consign.clone().text());
  await call(shipPath(boxed) + "/boxes");
  assert.equal((await rows(boxed)).length, 3);
  const deletesBefore = deletes.length;
  assert.equal((await (await staff(boxed, "GET", undefined, "/boxes")).json()).canReplaceLabel, true, "boxed orders can't change bags until replaced");
  const all = await call(shipPath(boxed) + "/replace", "POST", { ...body(1), reason: "Wrong box weights" });
  assert.equal(all.status, 200, await all.clone().text());
  assert.equal(deletes.length - deletesBefore, 1, "one Click & Drop order for the consignment");
  assert.deepEqual(await rows(boxed), []);
  const after = await (await call(shipPath(boxed) + "/boxes")).json();
  assert.equal(after.consignment.canCreate, true);
  assert.equal(after.canChangePlan, true);
});
