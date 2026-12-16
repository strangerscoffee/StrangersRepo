import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { ROOT, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const bookingKey = "fixture-handover-click-drop";
const collected = { id: "WS-" + "1".repeat(32), name: "Alder Yard Café", tracking: ["PK741526314GB", "PK741526328GB"] };
const remaining = { id: "WS-" + "2".repeat(32), name: "North Quay Kitchen", tracking: ["PK741520915GB"] };
const staffHandover = "/api/staff-orders/handover";
const adminHandover = "/api/admin/wholesale/handover";

async function fixture(t, { publicTracking = true } = {}) {
  const worker = await build({
    stdin: { resolveDir: ROOT, contents: `
      import site from "./src/index.ts";
      export { LiveHub } from "./src/index.ts";
      export default { fetch(request, env, ctx) {
        return site.fetch(request, { ...env, ROYAL_MAIL_BROWSER: {
          quickAction() { throw Error("A saved collection must not query carrier tracking"); }
        } }, ctx);
      } };
    ` },
    bundle: true, write: false, format: "esm", platform: "browser", external: ["cloudflare:*"],
  });
  const name = "collection-handover";
  const variable = value => ({ type: "text", value });
  const outbound = [];
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{
    config: {
      name, compatibilityDate: "2026-10-01",
      manifest: { modulesRoot: ROOT, mainModule: "worker.mjs", modules: { "worker.mjs": { type: "esm", contents: worker.outputFiles[0].text } } },
      assets: { directory: ROOT + "/public", runWorkerFirst: true, hasUserWorker: true },
      exports: { LiveHub: { type: "durable-object", storage: "sqlite" } },
      env: {
        ASSETS: { type: "assets" }, DB: { type: "d1", name }, FILES: { type: "kv", id: name },
        LIVE: { type: "durable-object", worker: name, exportName: "LiveHub" }, SETUP_CODE: variable(SETUP_CODE),
        WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: variable(bookingKey), WHOLESALE_ROYAL_MAIL_SERVICE_CODE: variable("TPS48"),
        WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: variable(publicTracking ? "yes" : "no"),
      },
    },
    dev: { outboundService: { type: "fetcher", handler(request) {
      outbound.push(new URL(request.url).hostname);
      throw Error("Collection handover cannot contact an external service in this fixture");
    } } },
  }] });
  t.after(() => runtime.dispose());
  const { origin } = await runtime.ready;
  const db = await runtime.getD1Database("DB");
  const request = (path, { cookie = "", method = "GET", body } = {}) => fetch(origin + path, {
    method, headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ok = async (path, options) => {
    const response = await request(path, options);
    assert.ok(response.ok, `${path} returned ${response.status} ${await response.clone().text()}`);
    return response;
  };
  const session = response => response.headers.getSetCookie().find(value => /^sfbb_session=[^;]+;/.test(value)).split(";")[0];
  const admin = session(await ok("/api/auth/setup", { method: "POST", body: {
    name: "Dispatch Admin", username: "dispatch.owner", password: "local-admin-password", code: SETUP_CODE,
  } }));
  const { user } = await (await ok("/api/admin/users", { cookie: admin, method: "POST", body: {
    name: "Roastery Packer", username: "dispatch.packer", role: "staff", password: "temporary-fixture-password",
  } })).json();
  await ok(`/api/admin/users/${user.id}/orders-access`, { cookie: admin, method: "PUT", body: { ifVersion: 0, enabled: true } });
  const staff = session(await ok("/api/auth/change", { method: "POST", body: {
    username: "dispatch.packer", password: "temporary-fixture-password", newPassword: "local-packer-password",
  } }));
  const policy = await (await ok("/api/admin/wholesale/royal-mail", { cookie: admin })).json();
  await ok("/api/admin/wholesale/royal-mail", { cookie: admin, method: "PUT", body: { ifVersion: policy.version, enabled: true } });
  const labelDownloadedAt = await seed(db);
  return { origin, db, admin, staff, user, request, ok, outbound, labelDownloadedAt };
}

async function seed(db) {
  const bundle = await build({
    stdin: { resolveDir: ROOT, contents: `
      export { shippingFingerprint } from "./src/wholesaleRoyalMail";
      export { packContents } from "./src/royalMailBoxContents";
    ` },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { shippingFingerprint, packContents } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const connection = createHash("sha256").update(bookingKey).digest("base64");
  const now = Date.now();
  const bookedAt = now - 9 * 60_000;
  const reportedAt = now - 5 * 60_000;
  const insert = db.prepare("INSERT INTO wholesale_preview (kind,id,data,version,updated_at) VALUES (?,?,?,1,?)");
  const statements = [];
  let provider = 8100;
  for (const fixtureOrder of [collected, remaining]) {
    const customerId = crypto.randomUUID();
    const boxes = fixtureOrder.tracking.length;
    const location = { address: "10 Fixture Road, Norwich, Norfolk", postcode: "NR1 1AA", contact: "Café Manager" };
    const customer = { ...location, business: fixtureOrder.name, status: "Active", paymentTerms: "net-30", email: `recipient${boxes}@example.test` };
    const order = {
      business: customer.business, customerId, customerSnapshot: customer, locationSnapshot: location,
      paymentTerms: { id: "net-30" }, status: "Ready", preview: false, delivery: "Delivery", createdAt: bookedAt,
      grams: boxes * 1000, packs: boxes, pence: boxes * 1800, deliveryPence: 0, totalPence: boxes * 1800,
      lines: [{ productId: "brazil", title: "Brazil", pack: "kilo", grind: "beans", quantity: boxes, grams: 1000, price: 1800 }],
    };
    const fingerprint = await shippingFingerprint(order);
    statements.push(insert.bind("customer", customerId, JSON.stringify(customer), bookedAt));
    statements.push(insert.bind("order", fixtureOrder.id, JSON.stringify(order), bookedAt));
    if (boxes > 1) {
      const weights = [1600, 1600];
      statements.push(db.prepare(`INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint,contents)
        VALUES (?,'collection-fixture',?,?,?)`).bind(fixtureOrder.id, JSON.stringify(weights), fingerprint,
        JSON.stringify(packContents(order, weights, [[1], [1]], undefined, false))));
    }
    for (const [index, reference] of fixtureOrder.tracking.entries()) {
      const shipment = boxes === 1 ? fixtureOrder.id : `${fixtureOrder.id}-B${index + 1}`;
      const providerId = ++provider;
      statements.push(db.prepare(`INSERT INTO wholesale_royal_mail_shipments
        (order_id,state,operation,order_version,provider_id,tracking_number,booking_connection,weight_grams,requested_at,
         label_downloaded_at,updated_at,shipping_fingerprint,destination_address,destination_postcode)
        VALUES (?,'labelled',?,1,?,?,?,1600,?,?,?,?,?,?)`).bind(shipment, `handover-${providerId}`, providerId,
        reference, connection, bookedAt, reportedAt, reportedAt, fingerprint, location.address, location.postcode));
    }
  }
  // Exercise the real automatic-invoice path in local D1. No QuickBooks or outbound email is configured.
  statements.push(db.prepare(`INSERT INTO wholesale_auto_invoicing(id,data,version,updated_at) VALUES(1,?,1,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data`).bind(JSON.stringify({ issue: true, quickbooks: false, email: false, since: bookedAt }), now));
  await db.batch(statements);
  return reportedAt;
}

async function openPage(t, browser, origin, cookie, path, options) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  const [name, value] = cookie.split("=");
  await context.addCookies([{ name, value, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(origin + path);
  return page;
}

function progress(db, orderId) {
  return db.prepare(`SELECT json_extract(data,'$.status') status,version FROM wholesale_preview WHERE kind='order' AND id=?`).bind(orderId).first();
}

function expectOrder(rows, fixtureOrder) {
  const entry = rows.find(row => row.id === fixtureOrder.id);
  assert.ok(entry, `Missing eligible order ${fixtureOrder.name}`);
  assert.deepEqual(entry.parcels.map(parcel => parcel.number), fixtureOrder.tracking);
  return entry;
}

function approval({ id, version, token }) {
  return { confirmed: true, orders: [{ id, version, token }] };
}

for (const [device, sample, options] of [
  ["phone", remaining, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
  ["desktop", remaining, { viewport: { width: 1440, height: 900 } }],
  ["desktop", collected, { viewport: { width: 1440, height: 900 } }],
]) {
  test(`Admin ${device} order inspector confirms ${sample.name} beside tracking and retains every parcel number`, async t => {
    const { origin, db, admin, outbound } = await fixture(t, { publicTracking: false });
    const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    t.after(() => browser.close());
    const page = await openPage(t, browser, origin, admin, "/admin#wholesale/orders", options);
    const orderButton = page.locator(`[data-act="wh-order"][data-id="${sample.id}"]`);
    const inspector = page.locator(options.isMobile ? "#sheet .w-order-sheet" : "#wOrderPreview");
    const journey = inspector.locator(options.isMobile ? "#wAdminJourney" : "#wAdminPreviewJourney");
    await orderButton.click();
    const multiBox = sample.tracking.length > 1;
    const tracking = journey.getByRole("button", { name: multiBox ? "View boxes" : "View tracking", exact: true });
    const manual = journey.getByRole("button", { name: "Manual dispatch", exact: true });
    await manual.click({ trial: true });
    if (options.isMobile) await journey.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
    else await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const [first, second] = await Promise.all([tracking.boundingBox(), manual.boundingBox()]);
    const screenshotName = multiBox ? device + "-boxes" : device;
    if (process.env.SHOT_DIR) {
      await page.screenshot({ path: `${process.env.SHOT_DIR}/admin-manual-${screenshotName}.png`, animations: "disabled" });
    }
    const review = page.locator("#wManualHandover");
    const confirm = review.getByRole("button", { name: "Confirm dispatch" });
    const verifyReview = async () => {
      await manual.click();
      for (const number of sample.tracking) {
        const link = review.getByRole("link", { name: number, exact: true });
        assert.equal(await link.getAttribute("href"), "https://www.royalmail.com/track-your-item#/tracking-results/" + number);
      }
      assert.equal(await confirm.isDisabled(), true);
    };

    await verifyReview();
    if (process.env.SHOT_DIR) {
      await page.screenshot({ path: `${process.env.SHOT_DIR}/admin-manual-confirmation-${screenshotName}.png`, animations: "disabled" });
    }
    await review.getByRole("button", { name: "Cancel" }).click();
    await review.waitFor({ state: "hidden" });
    assert.deepEqual(await progress(db, sample.id), { status: "Ready", version: 1 });
    await verifyReview();
    await review.getByRole("checkbox", { name: /handed to the driver/i }).check();
    const endpoint = `/api/admin/wholesale/orders/${sample.id}/handover`;
    const finished = page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === "POST");
    await confirm.click();
    assert.deepEqual((await (await finished).json()).results, [{ id: sample.id, ok: true }]);
    await review.waitFor({ state: "hidden" });
    const saved = JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(sample.id).first("data"));
    assert.equal(saved.status, "Dispatched");
    assert.deepEqual(saved.trackingNumbers, sample.tracking);

    await page.reload();
    await page.getByRole("navigation", {name:"Order views"}).getByRole("link", {name:"History",exact:true}).click();
    await orderButton.click();
    for (const number of sample.tracking) {
      const link = inspector.locator(".w-dispatch-reference").getByRole("link", { name: number, exact: true });
      assert.equal(await link.getAttribute("href"), "https://www.royalmail.com/track-your-item#/tracking-results/" + number);
    }
    await journey.locator("[data-delivery-track]").waitFor();
    assert.equal(await manual.isHidden(), true);
    assert.ok(first && second && Math.abs(first.y - second.y) <= 1 && first.x + first.width <= second.x + 1,
      `Manual dispatch sits beside tracking at ${device} width: ${JSON.stringify({tracking:first, manual:second})}`);
    assert.ok(second.x + second.width <= options.viewport.width + 1);
    assert.deepEqual(outbound, []);
  });
}

test("Admin order inspector rejects a changed booking and hides Manual dispatch for an undownloaded label", async t => {
  const { origin, db, admin, outbound } = await fixture(t, { publicTracking: false });
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const page = await openPage(t, browser, origin, admin, "/admin#wholesale/orders", { viewport: { width: 1440, height: 900 } });
  const select = page.locator(`[data-act="wh-order"][data-id="${remaining.id}"]`);
  const journey = page.locator("#wOrderPreview #wAdminPreviewJourney");
  const manual = journey.getByRole("button", { name: "Manual dispatch" });
  await select.click();
  await manual.click();
  const review = page.locator("#wManualHandover");
  await review.getByRole("link", { name: remaining.tracking[0] }).waitFor();
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET operation=?,label_downloaded_at=NULL WHERE order_id=?")
    .bind("replacement-label", remaining.id).run();
  await review.getByRole("checkbox").check();
  await review.getByRole("button", { name: "Confirm dispatch" }).click();
  await review.getByRole("alert").filter({ hasText: /reload|download|changed|confirm/i }).waitFor();
  assert.deepEqual(await progress(db, remaining.id), { status: "Ready", version: 1 });
  await page.reload();
  await select.click();
  await journey.getByRole("button", { name: "Open label" }).waitFor();
  assert.equal(await manual.isHidden(), true);
  assert.deepEqual(outbound, []);
});

test("per-order manual dispatch stores every booked tracking number for reloaded staff orders and history", async t => {
  const { db, ok, request, staff, admin, outbound } = await fixture(t, { publicTracking: false });
  const orders = "/api/staff-orders/orders";
  const path = id => orders + "/" + id + "/handover";
  const get = async (url, cookie) => (await ok(url, { cookie })).json();
  const confirm = async (entry, cookie) => (await ok(path(entry.id), { cookie, method: "POST", body: approval(entry) })).json();
  const fakeNumber = "PK741500001GB";
  for (const sample of [remaining, collected]) {
    const staffView = await get(path(sample.id), staff);
    assert.equal(staffView.action, "report");
    const review = expectOrder([staffView.order], sample);
    const report = await confirm(review, staff);
    assert.deepEqual(report.results, [{ id: sample.id, ok: true }]);
    assert.deepEqual(await progress(db, sample.id), { status: "Ready", version: 1 });
    const adminView = await get(path(sample.id), admin);
    assert.equal(adminView.action, "dispatch");
    assert.equal(adminView.order.request.by, "Roastery Packer");
    assert.equal((await get(path(sample.id), staff)).order.request.by, "Staff");
    const wrongOrder = sample === remaining ? collected : remaining;
    assert.equal((await request(path(wrongOrder.id), { cookie: admin, method: "POST", body: approval(review) })).status, 400);
    const stale = await confirm({ ...review, token: "0".repeat(64) }, admin);
    assert.equal(stale.results[0].ok, false);
    assert.deepEqual(await progress(db, sample.id), { status: "Ready", version: 1 });
    const injected = { ...approval(review), trackingNumbers: [fakeNumber] };
    const accepted = await (await ok(path(sample.id), { cookie: admin, method: "POST", body: injected })).json();
    assert.deepEqual(accepted.results, [{ id: sample.id, ok: true }]);
    assert.deepEqual((await confirm(review, admin)).results, accepted.results);
    assert.deepEqual(await progress(db, sample.id), { status: "Dispatched", version: 2 });
    const saved = JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(sample.id).first("data"));
    assert.deepEqual(saved.trackingNumbers, sample.tracking);
    if (sample.tracking.length > 1) assert.equal(saved.trackingUrl, "");
    else assert.ok(saved.trackingUrl.endsWith(sample.tracking[0]));
    assert.deepEqual((await get(orders + "/" + sample.id, staff)).order.trackingNumbers, sample.tracking);
    const history = await get(orders + "?status=Dispatched", staff);
    assert.deepEqual(history.orders.find(order => order.id === sample.id).trackingNumbers, sample.tracking);
    const queue = await get(orders + "?status=Dispatched&view=queue&detail=" + sample.id, staff);
    assert.equal(queue.orders.find(order => order.id === sample.id).trackingNumbers, undefined);
    assert.deepEqual(queue.detail.trackingNumbers, sample.tracking);
    assert.equal(await db.prepare("SELECT count(*) AS n FROM wholesale_auto_invoices WHERE source=?").bind("order:" + sample.id).first("n"), 1);
  }
  // Older dispatches stored only the link. A later explicit change of courier must replace the saved reference.
  await db.prepare("UPDATE wholesale_preview SET data=json_remove(data,'$.trackingNumbers') WHERE kind='order' AND id=?").bind(remaining.id).run();
  assert.deepEqual((await get(orders + "/" + remaining.id, staff)).order.trackingNumbers, remaining.tracking);
  const changed = await (await ok(orders + "/" + collected.id, { cookie: admin, method: "PATCH",
    body: { ifVersion: 2, status: "Dispatched", trackingUrl: "https://courier.example.test/parcel/local" } })).json();
  assert.equal(changed.order.trackingNumbers, undefined);
  assert.equal((await get(orders + "/" + collected.id, staff)).order.trackingNumbers, undefined);
  assert.deepEqual(outbound, []);
});

test("re-reporting the same physical handover after a note edit keeps the original witness", async t => {
  const { db, ok, staff, admin, outbound } = await fixture(t, { publicTracking: false });
  const get = async () => expectOrder((await (await ok(adminHandover, { cookie: admin })).json()).orders, remaining);
  const report = async entry => (await (await ok(staffHandover, { cookie: staff, method: "POST", body: approval(entry) })).json()).results[0];
  const row = () => db.prepare("SELECT * FROM wholesale_collection_handovers WHERE order_id=?").bind(remaining.id).first();
  const reports = () => db.prepare("SELECT count(*) AS n FROM audit_log WHERE kind='wholesale_collection_handover_requested'").first("n");
  const initial = await get();
  const recorded = { id: remaining.id, ok: true };
  assert.deepEqual(await Promise.all([report(initial), report(initial)]), [recorded, recorded]);
  assert.equal(await reports(), 1, "concurrent reports for one booking write one audit entry");
  // Use an explicit timestamp so deduplication does not depend on timer granularity.
  await db.prepare("UPDATE wholesale_collection_handovers SET requested_at=12345 WHERE order_id=?").bind(remaining.id).run();
  const witness = await row();
  const customerId = await db.prepare("SELECT json_extract(data,'$.customerId') AS id FROM wholesale_preview WHERE kind='order' AND id=?")
    .bind(remaining.id).first("id");
  await ok("/api/admin/wholesale/orders/" + remaining.id, { cookie: admin, method: "PATCH",
    body: { ifVersion: initial.version, status: "Ready", customerId, note: "Reviewed by admin" } });
  const refreshed = await get();
  assert.deepEqual(refreshed.request, { at: 12345, by: "Roastery Packer" });
  assert.notEqual(refreshed.token, initial.token);
  assert.equal((await report(initial)).ok, false, "stale approval is still rejected");
  assert.deepEqual(await report(refreshed), recorded, "a current repeat is acknowledged like the original");
  assert.deepEqual(await row(), witness, "same booking cannot overwrite the original handover");
  assert.equal(await reports(), 1, "a duplicate creates no second report in Activity");
  assert.deepEqual(await progress(db, remaining.id), { status: "Ready", version: 2 });

  // Emulate a note edit landing after the read/resolve phase, before the idempotent recheck.
  await db.prepare(`CREATE TRIGGER test_edit_during_staff_report BEFORE INSERT ON wholesale_collection_handovers
    WHEN NEW.order_id='${remaining.id}' BEGIN
      UPDATE wholesale_preview SET version=version+1,data=json_set(data,'$.note','Another admin note')
        WHERE kind='order' AND id=NEW.order_id;
      SELECT RAISE(IGNORE);
    END`).run();
  assert.match((await report(refreshed)).message, /order or its labels changed/i);
  await db.prepare("DROP TRIGGER test_edit_during_staff_report").run();
  assert.deepEqual(await row(), witness);
  assert.deepEqual(await progress(db, remaining.id), { status: "Ready", version: 3 });
  const current = await get();
  assert.deepEqual(current.request, refreshed.request);

  // A newly booked label is independent evidence and needs a new staff report.
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET operation=? WHERE order_id=?").bind("replacement-booking", remaining.id).run();
  const replacement = await get();
  assert.equal(replacement.version, current.version);
  assert.equal(replacement.request, undefined);
  assert.equal((await report(current)).ok, false);
  assert.deepEqual(await report(replacement), recorded);
  assert.notEqual((await row()).booking_evidence, witness.booking_evidence);
  assert.notEqual((await row()).requested_at, witness.requested_at);
  assert.equal(await reports(), 2);
  assert.deepEqual(outbound, []);
});

test("staff handover waits for Admin approval and dispatches only the selected order and its exact boxes", async t => {
  const { origin, db, admin, staff, user, request, ok, outbound, labelDownloadedAt } = await fixture(t);
  const initial = await (await ok(staffHandover, { cookie: staff })).json();
  const waitingOrder = expectOrder(initial.orders, remaining);
  const readyOrder = expectOrder(initial.orders, collected);
  assert.equal((await request(adminHandover)).status, 401);
  assert.equal((await request(staffHandover, { cookie: staff, method: "HEAD" })).status, 204);
  assert.equal((await request(adminHandover, { cookie: staff, method: "POST", body: approval(readyOrder) })).status, 403);

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const staffPage = await openPage(t, browser, origin, staff, "/orders#dispatch", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await staffPage.getByRole("button", { name: /Daily handover/ }).click();
  const staffPanel = staffPage.getByRole("region", { name: "Daily collection" });
  await staffPanel.getByRole("checkbox", { name: new RegExp(collected.name) }).check();
  assert.equal(await staffPanel.getByRole("checkbox", { name: new RegExp(remaining.name) }).isChecked(), false);
  await staffPage.getByRole("button", { name: "Review collection", exact: true }).filter({ visible: true }).click();
  const staffReview = staffPage.getByRole("dialog", { name: "Review collection" });
  assert.match(await staffReview.innerText(), /1 order[\s\S]*2 boxes/);
  assert.doesNotMatch(await staffReview.innerText(), /North Quay Kitchen|invoic/i);
  const send = staffReview.getByRole("button", { name: "Send to Admin" });
  assert.equal(await send.isDisabled(), true);
  await staffReview.getByRole("checkbox", { name: /confirm.*driver collected every box/i }).check();
  await send.click();
  await staffPanel.getByText("Handover sent to Admin", { exact: true }).waitFor();
  assert.doesNotMatch(await staffPanel.innerText(), /invoic/i);
  assert.deepEqual(await progress(db, collected.id), { status: "Ready", version: 1 });
  assert.equal(await db.prepare("SELECT count(*) FROM wholesale_auto_invoices").first("count(*)"), 0);

  const pending = await (await ok(adminHandover + "?requested=1", { cookie: admin })).json();
  assert.deepEqual(pending.orders.map(order => order.id), [collected.id]);
  const submittedOrder = expectOrder(pending.orders, collected);
  assert.equal(submittedOrder.request.by, "Roastery Packer");
  await ok(staffHandover, { cookie: staff, method: "POST", body: approval(readyOrder) });
  const requested = async () => (await (await ok(adminHandover + "?requested=1", { cookie: admin })).json()).orders;
  const overviewCount = async () => (await (await ok("/api/admin/overview", { cookie: admin })).json()).daily.orders.staffHandovers;
  assert.deepEqual(await requested(), pending.orders);
  assert.equal(await overviewCount(), 1);

  // An undownloaded replacement label voids the pending confirmation until the exact booking is current again.
  const setDownloaded = db.prepare("UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=? WHERE order_id=?");
  await setDownloaded.bind(null, `${collected.id}-B2`).run();
  assert.deepEqual(await requested(), []);
  assert.equal(await overviewCount(), 0);
  await setDownloaded.bind(labelDownloadedAt, `${collected.id}-B2`).run();
  assert.deepEqual(await requested(), pending.orders);

  // A note save changes the version and token, but not what the staff member physically witnessed.
  await ok("/api/admin/wholesale/orders/" + collected.id, { cookie: admin, method: "PATCH",
    body: { ifVersion: submittedOrder.version, status: "Ready", customerId: await db.prepare("SELECT json_extract(data,'$.customerId') AS customer_id FROM wholesale_preview WHERE kind='order' AND id=?").bind(collected.id).first("customer_id"), note: "Reviewed by admin" } });
  const refreshedOrder = expectOrder(await requested(), collected);
  assert.equal(refreshedOrder.request.by, "Roastery Packer");
  assert.notEqual(refreshedOrder.token, submittedOrder.token);
  assert.equal(await overviewCount(), 1);
  const oldApproval = await (await ok(adminHandover, { cookie: admin, method: "POST", body: approval(submittedOrder) })).json();
  assert.equal(oldApproval.results[0].ok, false, "the old version and token remain unusable");

  const adminPage = await openPage(t, browser, origin, admin, "/admin#overview", { viewport: { width: 1280, height: 800 } });
  await adminPage.getByRole("button", { name: /Review staff handover/ }).click();
  const adminPanel = adminPage.getByRole("region", { name: "Daily collection" });
  assert.equal(await adminPanel.getByRole("checkbox", { name: new RegExp(collected.name) }).isChecked(), true);
  await adminPage.getByRole("button", { name: "Review collection", exact: true }).filter({ visible: true }).click();
  const adminReview = adminPage.getByRole("dialog", { name: "Review collection" });
  for (const number of collected.tracking) await adminReview.getByText(number, { exact: false }).waitFor();
  assert.doesNotMatch(await adminReview.innerText(), /North Quay Kitchen/);
  const approve = adminReview.getByRole("button", { name: "Confirm collection" });
  assert.equal(await approve.isDisabled(), true);
  await adminReview.getByRole("checkbox", { name: /confirm.*driver collected every box/i }).check();
  const approvalResponse = adminPage.waitForResponse(response =>
    new URL(response.url()).pathname === adminHandover && response.request().method() === "POST");
  await approve.click();
  const approvalResult = await (await approvalResponse).json();
  assert.deepEqual(approvalResult.results, [{ id: collected.id, ok: true }], JSON.stringify(approvalResult));
  await adminPanel.getByText("Collection recorded", { exact: true }).waitFor();

  assert.deepEqual(await progress(db, collected.id), { status: "Dispatched", version: 3 });
  assert.deepEqual(await progress(db, remaining.id), { status: "Ready", version: 1 });
  const duplicate = await (await ok(adminHandover, { cookie: admin, method: "POST", body: approval(refreshedOrder) })).json();
  assert.deepEqual(duplicate.results, [{ id: collected.id, ok: true }]);
  assert.deepEqual(await progress(db, collected.id), { status: "Dispatched", version: 3 });
  assert.deepEqual((await db.prepare("SELECT source FROM wholesale_auto_invoices").all()).results.map(row => row.source), ["order:" + collected.id]);
  await adminPage.goto(origin + "/admin#overview");
  await adminPage.getByRole("heading", { name: "Today", exact: true }).waitFor();
  await adminPage.locator("#ov-staff-handovers").waitFor({ state: "hidden" });

  // A label's booking can change without changing the wholesale order version.
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET operation=? WHERE order_id=?").bind("replacement-booking", remaining.id).run();
  assert.deepEqual(await progress(db, remaining.id), { status: "Ready", version: 1 });
  const stale = await (await ok(staffHandover, { cookie: staff, method: "POST", body: approval(waitingOrder) })).json();
  assert.equal(stale.results[0].ok, false);
  assert.deepEqual(await progress(db, remaining.id), { status: "Ready", version: 1 });
  assert.deepEqual(await requested(), []);
  const staffAccess = `/api/admin/users/${user.id}/orders-access`;
  const { version } = await (await ok(staffAccess, { cookie: admin })).json();
  await ok(staffAccess, { cookie: admin, method: "PUT", body: { ifVersion: version, enabled: false } });
  assert.equal((await request(staffHandover, { cookie: staff, method: "HEAD" })).status, 403);
  assert.deepEqual(outbound, []);
});

for (const [device, options] of [
  ["narrow phone", { viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true }],
  ["phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
  ["desktop", { viewport: { width: 1440, height: 900 } }],
]) {
  test("manual handover from the Staff Orders " + device + " journey verifies the parcel and keeps its tracking number", async t => {
    const { origin, db, admin, staff, outbound } = await fixture(t, { publicTracking: false });
    const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    t.after(() => browser.close());
    const pageFor = cookie => openPage(t, browser, origin, cookie, "/orders", { ...options, colorScheme: "dark" });
    async function selectOrder(page) {
      await page.locator(`[data-order-id="${remaining.id}"]`).click();
      return page.locator(options.isMobile ? "#orderDialog[open] .delivery-journey" : "#packingDesk .delivery-journey");
    }
    async function capture(page, journey, state) {
      if (!process.env.STAFF_ORDERS_SCREENSHOT_DIR || device === "narrow phone") return;
      if (options.isMobile) await journey.scrollIntoViewIfNeeded();
      else await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: process.env.STAFF_ORDERS_SCREENSHOT_DIR + "/" + state + "-" + device + ".png", animations: "disabled" });
    }
    const staffPage = await pageFor(staff);
    const staffJourney = await selectOrder(staffPage);
    await staffJourney.getByRole("button", { name: "Report handover" }).click();
    const report = staffPage.getByRole("dialog", { name: "Report handover", exact: true });
    await report.getByText(remaining.tracking[0], { exact: true }).waitFor();
    await report.getByRole("checkbox").check();
    await report.getByRole("button", { name: "Send to Admin" }).click();
    await report.waitFor({ state: "hidden" });
    assert.equal((await progress(db, remaining.id)).status, "Ready");

    const page = await pageFor(admin);
    const journey = await selectOrder(page);
    const manual = journey.getByRole("button", { name: "Manual dispatch" });
    await manual.waitFor();
    await journey.getByText("Tracking needs attention", { exact: true }).waitFor();
    const view = journey.getByRole("button", { name: "View tracking", exact: true });
    await manual.click({ trial: true });
    const [trackingButton, handoverButton] = await Promise.all([view.boundingBox(), manual.boundingBox()]);
    assert.ok(Math.abs(trackingButton.y - handoverButton.y) <= 1);
    assert.ok(trackingButton.x + trackingButton.width <= handoverButton.x);
    assert.ok(handoverButton.x + handoverButton.width <= options.viewport.width);
    assert.ok(Math.round(trackingButton.height) >= 44 && Math.round(handoverButton.height) >= 44,
      "Both tracking and handover buttons must be at least 44 pixels tall");
    await capture(page, journey, "manual-dispatch");
    await manual.press("Enter");
    const review = page.getByRole("dialog", { name: "Manual dispatch", exact: true });
    const confirm = review.getByRole("button", { name: "Confirm dispatch" });
    await review.getByText(remaining.tracking[0], { exact: true }).waitFor();
    assert.equal(await confirm.isDisabled(), true);
    await review.getByRole("button", { name: "Cancel" }).click();
    assert.equal((await progress(db, remaining.id)).status, "Ready");
    await manual.press("Enter");
    await review.getByRole("checkbox").check();
    await confirm.click();
    await review.waitFor({ state: "hidden" });
    assert.equal((await progress(db, remaining.id)).status, "Dispatched");

    await page.reload();
    await page.getByRole("button", { name: "Order tools", exact: true }).click();
    if (options.isMobile) await page.locator("#orderStatus").selectOption("Dispatched");
    else await page.locator('#statusFilters [data-order-filter="Dispatched"]').click();
    await page.getByRole("button", { name: /Order tools/ }).click();
    const installed = await selectOrder(page);
    await installed.getByText(remaining.tracking[0], { exact: true }).waitFor();
    await installed.getByRole("button", { name: "View tracking" }).waitFor();
    assert.ok(await installed.getByRole("button", { name: "Manual dispatch" }).isHidden());
    await capture(page, installed, "dispatched-order");
    assert.deepEqual(outbound, []);
  });
}

test("Staff Orders can review a downloaded label when the parcel was delivered without a first scan", async t => {
  const { origin, db, admin, staff, ok, outbound } = await fixture(t);
  const at = Date.now();
  await db.prepare(`INSERT INTO wholesale_royal_mail_public_tracking
    (shipment_id,booking_operation,provider_id,number,booking_connection,next_at,last_result,status,status_since_at,observed_at,checked_at)
    SELECT order_id,operation,provider_id,tracking_number,booking_connection,0,'observed','delivered',?,?,?
    FROM wholesale_royal_mail_shipments WHERE order_id=?`).bind(at,at,at,remaining.id).run();
  const shipping = await (await ok(`/api/staff-orders/orders/${remaining.id}/shipping`, {cookie: staff})).json();
  assert.equal(shipping.scanDispatch.parcels[0].issue, "delivery_review");

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  for (const [cookie, width, action] of [[staff, 390, "Report handover"], [admin, 1440, "Manual dispatch"]]) {
    const mobile = width < 600;
    const page = await openPage(t,browser,origin,cookie,"/orders", {viewport:{width,height:900},isMobile:mobile,hasTouch:mobile});
    await page.locator(`[data-order-id="${remaining.id}"]`).click();
    const journey = page.locator(mobile ? "#orderDialog[open] .delivery-journey" : "#packingDesk .delivery-journey");
    await journey.getByText("Review dispatch", {exact:true}).waitFor();
    assert.ok(await journey.getByRole("button", {name:"Done",exact:true}).isHidden());
    const trigger = journey.getByRole("button", {name:action,exact:true});
    await trigger.click();
    const review = page.getByRole("dialog", {name:action,exact:true});
    await review.getByText(remaining.tracking[0], {exact:true}).waitFor();
    await review.getByRole("checkbox").check();
    await review.getByRole("button", {name:mobile ? "Send to Admin" : "Confirm dispatch"}).click();
    await review.waitFor({state:"hidden"});
    assert.equal((await progress(db,remaining.id)).status, mobile ? "Ready" : "Dispatched");
  }
  const {order} = await (await ok(`/api/staff-orders/orders/${remaining.id}`, {cookie:staff})).json();
  assert.deepEqual(order.trackingNumbers, remaining.tracking);
  assert.deepEqual(outbound, []);
});
