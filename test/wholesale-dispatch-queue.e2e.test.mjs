import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, Response as WorkerResponse } from "miniflare";
import { chromium } from "playwright";
import { ROOT, SETUP_CODE } from "./harness.mjs";

const id = "WS-" + "D".repeat(32);
const business = "Dove Street Café";
const tracking = "AB123456789GB";
const pdf = "%PDF-1.7\nLocally generated test label\n%%EOF\n";

// Run the production Worker, D1, assets and scheduled handler. Only the carrier is a stand-in.
async function startFixture(carrier) {
  const bundled = await build({
    absWorkingDir: ROOT, bundle: true, write: false, platform: "browser", format: "esm",
    external: ["cloudflare:*"],
    stdin: { resolveDir: ROOT, contents: `
      import site from "./src/index.ts";
      export { LiveHub } from "./src/index.ts";
      export default { ...site, async fetch(request, env, ctx) {
        env = { ...env, ROYAL_MAIL_BROWSER: {quickAction() { throw new Error("Unexpected public lookup outside the tracking schedule"); }} };
        if (new URL(request.url).pathname !== "/__fixture/scheduled") return site.fetch(request, env, ctx);
        const jobs = [];
        await site.scheduled({cron: "*/5 * * * *", scheduledTime: Date.now()}, env, {waitUntil: job => jobs.push(job)});
        await Promise.all(jobs);
        return new Response(null, { status: 204 });
      }};
    ` },
  });
  const text = value => ({ type: "text", value });
  return new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{
    config: {
      name: "dispatch-test", compatibilityDate: "2026-10-01",
      manifest: { modulesRoot: ROOT, mainModule: "fixture.mjs", modules: { "fixture.mjs": { type: "esm", contents: bundled.outputFiles[0].text } } },
      assets: { directory: ROOT + "/public", runWorkerFirst: true, hasUserWorker: true },
      exports: { LiveHub: { type: "durable-object", storage: "sqlite" } },
      env: {
        ASSETS: { type: "assets" }, DB: { type: "d1", name: "dispatch-test" }, FILES: { type: "kv", id: "dispatch-test" },
        LIVE: { type: "durable-object", worker: "dispatch-test", exportName: "LiveHub" }, SETUP_CODE: text(SETUP_CODE),
        WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: text("fixture-booking-key"), WHOLESALE_ROYAL_MAIL_SERVICE_CODE: text("TPS48"),
        WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: text("yes"),
      },
    },
    dev: { outboundService: { type: "fetcher", handler: carrier } },
  }] });
}

async function shippingWorkspace(t, carrier) {
  const runtime = await startFixture(carrier);
  t.after(() => runtime.dispose());
  const origin = (await runtime.ready).origin;
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  let adminCookie;
  async function api(path, method = "GET", payload, cookie = adminCookie) {
    const response = await fetch(origin + path, {
      method, headers: {origin, "content-type": "application/json", ...(cookie ? {cookie} : {})},
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    assert.ok(response.ok, method + " " + path + " returned " + response.status + (response.ok ? "" : " " + await response.text()));
    return response;
  }
  function session(response) {
    const candidates = response.headers.getSetCookie();
    const cookie = candidates.find(item => /^sfbb_session=[^;]+;/.test(item));
    assert.ok(cookie, JSON.stringify({ url: response.url, contentType: response.headers.get("content-type"), cookies: candidates.map(value => value.split("=")[0]) }));
    return cookie.split(";")[0];
  }
  adminCookie = session(await api("/api/auth/setup", "POST", { name: "Owner", username: "owner", password: "local-owner-password", code: SETUP_CODE }));
  const { user } = await (await api("/api/admin/users", "POST", {name: "Packing staff", username: "packer", role: "staff", password: "temporary-password"})).json();
  await api("/api/admin/users/" + user.id + "/orders-access", "PUT", {enabled: true, ifVersion: 0});
  const staffCookie = session(await api("/api/auth/change", "POST", {username: "packer", password: "temporary-password", newPassword: "local-packing-password"}, ""));
  const setup = await (await api("/api/admin/wholesale/royal-mail")).json();
  await api("/api/admin/wholesale/royal-mail", "PUT", {ifVersion: setup.version, enabled: true});
  const db = await runtime.getD1Database("DB");
  const customerId = crypto.randomUUID();
  const location = { address: "10 Dove Street, Norwich, Norfolk", postcode: "nr21de", contact: "Cafe Manager" };
  const customer = {business, status: "Active", paymentTerms: "net-30", email: "dove@example.test", ...location};
  const order = {
    business, preview: false, customerId, customerSnapshot: customer, locationSnapshot: location, paymentTerms: {id: "net-30"}, status: "Ready", delivery: "Delivery",
    createdAt: Date.now(), grams: 1000, packs: 1, pence: 1800, totalPence: 1800, deliveryPence: 0,
    lines: [{ productId: "brazil", title: "Brazil", pack: "kilo", grind: "beans", quantity: 1, grams: 1000 }],
  };
  const seed = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  await db.batch([seed.bind("customer", customerId, JSON.stringify(customer), Date.now()), seed.bind("order", id, JSON.stringify(order), Date.now())]);
  async function open(path, cookie, options) {
    const context = await browser.newContext(options);
    const [name, value] = cookie.split("=");
    await context.addCookies([{name, value, url: origin}]);
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(origin + path);
    return page;
  }
  return { origin, api, db, order, seed, open, customerId, adminCookie, staffCookie };
}

test("Staff and Admin share the destination and queue as an uncertain purchase is recovered and its label downloaded", async t => {
  const record = { purchases: [], reads: [], acceptedOrder: null };
  const { origin, api, db, open, customerId, adminCookie, staffCookie } = await shippingWorkspace(t, async req => {
    const url = new URL(req.url);
    assert.equal(url.hostname, "api.parcel.royalmail.com", "only the carrier fixture is reachable");
    if (req.method === "POST") {
      const { items: [item] } = await req.json();
      assert.deepEqual(record.reads, [], "new staff bookings do not depend on a carrier search");
      record.purchases.push(item);
      record.acceptedOrder = {
        orderReference: id, orderIdentifier: 8101, trackingNumber: tracking,
        createdOn: new Date().toISOString(), printedOn: new Date().toISOString(),
        recipient: item.recipient, packages: item.packages,
      };
      // Royal Mail accepted the purchase, but the response never reached Strangers.
      return new WorkerResponse("temporary gateway error", { status: 502 });
    }
    assert.equal(req.method, "GET");
    record.reads.push(url.pathname);
    if (url.pathname === "/api/v1/orders/8101/label") {
      assert.equal(record.purchases.length, 1);
      return new WorkerResponse(pdf, { headers: { "content-type": "application/pdf" } });
    }
    if (url.pathname === "/api/v1/orders/8101") assert.equal(record.purchases.length, 1);
    else assert.equal(decodeURIComponent(url.pathname), '/api/v1/orders/"' + id + '"');
    return WorkerResponse.json(record.acceptedOrder ? [record.acceptedOrder] : []);
  });
  const staff = await open("/orders#dispatch", staffCookie, { viewport: {width: 375, height: 812}, hasTouch: true, isMobile: true });
  const admin = await open("/admin#wholesale/royal-mail", adminCookie, { viewport: {width: 1280, height: 800} });
  const queue = page => page.getByRole("region", {name: "Dispatch queue"});
  async function rowAt(page, stage) {
    const root = queue(page);
    await root.waitFor();
    const stagePicker = root.getByRole("combobox", {name: "Filter parcels by stage"});
    if (await stagePicker.isVisible()) await stagePicker.selectOption(stage);
    else await root.locator('[data-queue-stage="' + stage + '"]').click();
    const row = root.locator('[data-queue-order="' + id + '"]');
    await row.waitFor();
    assert.ok((await row.innerText()).includes(business));
    assert.ok(await root.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "queue fits viewport");
    return row;
  }
  async function assertHandoverActionRow(page) {
    // Closing the dialog can replace the queue. Resolve the visible row and read both controls in one frame.
    const sample = await page.waitForFunction(orderId => {
      const rows = document.querySelectorAll(`[data-queue-order="${CSS.escape(orderId)}"][data-stage="tracking"]`);
      const row = Array.from(rows).find(node => node.getClientRects().length && !node.closest('[aria-busy="true"]'));
      if (!row) return null;
      return Array.from(row.querySelectorAll("button"), button => {
        const {top, left, right, width, height} = button.getBoundingClientRect();
        return {label: button.textContent.trim(), top, left, right, width, height};
      });
    }, id);
    const bounds = await sample.jsonValue();
    await sample.dispose();
    assert.deepEqual(bounds.map(button => button.label), ["View tracking", "Manual dispatch"]);
    const [tracking, handover] = bounds;
    assert.ok(Math.abs(tracking.top - handover.top) < 1 && tracking.right < handover.left,
      "Dispatch actions must share a row with a gap: " + JSON.stringify(bounds));
    assert.ok(bounds.every(button => button.width >= 44 && button.height >= 44), "Both dispatch actions must be usable tap targets");
  }
  const staffRow = await rowAt(staff, "weigh");
  const adminRow = await rowAt(admin, "weigh");
  await adminRow.getByRole("button").click();
  const adminSheet = admin.locator("#sheet");
  await admin.waitForFunction(() => document.querySelector('#sheet [name="city"]')?.value === "Norwich");
  assert.equal(await adminSheet.locator('[name="line1"]').inputValue(), "10 Dove Street");
  assert.equal(await adminSheet.locator('[name="county"]').inputValue(), "Norfolk");
  assert.equal(await adminSheet.locator('[name="postcode"]').inputValue(), "NR2 1DE");
  await adminSheet.getByRole("button", {name: "Back to dispatch queue"}).click();
  const adminShipping = "/api/admin/wholesale/orders/" + id + "/shipping";
  const staffShipping = "/api/staff-orders/orders/" + id + "/shipping";
  const adminView = await (await api(adminShipping)).json();
  const staffView = await (await api(staffShipping, "GET", undefined, staffCookie)).json();
  assert.deepEqual(adminView.recipient, staffView.recipient);
  assert.deepEqual([staffView.recipient.line1, staffView.recipient.city, staffView.recipient.county, staffView.recipient.postcode], ["10 Dove Street", "Norwich", "Norfolk", "NR2 1DE"]);

  await staffRow.getByRole("button").click();
  const shipping = staff.getByRole("dialog", { name: "Royal Mail" });
  await shipping.getByRole("spinbutton", {name: "Packed parcel weight (grams)"}).fill("1600");
  await shipping.getByRole("button", {name: "Review label request"}).click();
  await shipping.getByRole("button", {name: "Request Royal Mail label"}).waitFor();
  assert.match(await shipping.innerText(), /10 Dove Street\s+Norwich\s+Norfolk\s+NR2 1DE/);
  await shipping.getByRole("button", {name: "Request Royal Mail label"}).click();
  await staff.waitForFunction(() => document.querySelector("#shippingBody")?.innerText.includes("Postage request unconfirmed"));
  assert.equal(record.purchases.length, 1);
  assert.equal(record.purchases[0].recipient.address.city, "Norwich");
  assert.equal(record.purchases[0].recipient.address.postcode, "NR2 1DE");
  await admin.reload();
  await rowAt(admin, "checking");
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET updated_at=0,recovery_due_at=1,refresh_after=0 WHERE order_id=?").bind(id).run();
  await api("/__fixture/scheduled");
  const recovered = await (await api(staffShipping, "GET", undefined, staffCookie)).json();
  assert.equal(recovered.canDownloadLabel, true);
  assert.equal(recovered.shipment.trackingNumber, tracking);
  await staff.goto(origin + "/orders#dispatch");
  await staff.reload();
  await rowAt(staff, "print");
  await admin.reload();
  await rowAt(admin, "print");
  const readsBeforeDownload = record.reads.length;
  const download = await api(staffShipping + "/label", "GET", undefined, staffCookie);
  assert.equal(await download.text(), pdf);
  assert.deepEqual(record.reads.slice(readsBeforeDownload), ["/api/v1/orders/8101", "/api/v1/orders/8101/label"],
    "the recovered provider ID is verified before retrieving its label");
  await staff.reload();
  const trackingRow = await rowAt(staff, "tracking");
  await admin.reload();
  await rowAt(admin, "tracking");
  const bookingReads = record.reads.length;
  const queued = await (await api(staffShipping + "/refresh-tracking", "POST", {}, staffCookie)).json();
  assert.equal(queued.scanDispatch.state, "awaiting");
  assert.match(queued.trackingWarning, /scheduled for the next eligible check/);
  assert.equal(record.reads.length, bookingReads, "a public tracking request is independent of the Click & Drop booking");
  assert.equal((await (await api(adminShipping)).json()).orderVersion, 1, "downloading the label keeps the order Ready");
  assert.equal(await trackingRow.getByRole("button").textContent(), "View tracking");
  await trackingRow.getByRole("button").click();
  assert.equal(await staff.getByRole("button", {name:"Mark dispatched", exact:true}).count(),0);
  await db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.status','On hold'),version=version+1 WHERE kind='customer' AND id=?").bind(customerId).run();
  await staff.reload();
  assert.doesNotMatch(await (await rowAt(staff, "attention")).innerText(), /£|API key|invoice ID/);
  await admin.reload();
  const held = await rowAt(admin, "attention");
  assert.match(await held.innerText(), /account|hold/i);
  const dispatchHash = new URL(admin.url()).hash;
  const accountRead = Promise.withResolvers(), releaseAccount = Promise.withResolvers();
  await admin.route("**/api/admin/wholesale/invoicing/accounts/" + customerId, async route => {
    accountRead.resolve();
    await releaseAccount.promise;
    await route.continue();
  }, {times:1});
  try {
    await held.getByRole("button").click();
    await admin.waitForURL(url => url.hash === "#payment-hub/invoices?tool=legacy-account&customer=" + customerId + "&from=dispatch");
    await accountRead.promise;
    await admin.locator("#main").getByRole("heading", {name:"Billing account", exact:true}).waitFor();
    assert.equal(await adminSheet.getByText("Dove Street Café", {exact:true}).count(), 0);
  } finally { releaseAccount.resolve(); }
  await adminSheet.getByRole("heading", {name:"Billing account", exact:true}).waitFor();
  await adminSheet.getByText("Dove Street Café", {exact:true}).waitFor();
  await adminSheet.getByRole("button", {name: "Back", exact: true}).click();
  await admin.waitForURL(url => url.hash === dispatchHash);
  assert.equal(await (await rowAt(admin, "attention")).getByRole("button", {name:"Manual dispatch"}).count(), 0);
  await db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.status','Active'), version=version+1 WHERE kind='customer' AND id=?").bind(customerId).run();
  await admin.reload();
  const ready = await rowAt(admin, "tracking");
  const manual = ready.getByRole("button", {name:"Manual dispatch", exact:true});
  await assertHandoverActionRow(admin);
  await manual.click();
  await adminSheet.getByText(tracking, {exact:true}).waitFor();
  await adminSheet.getByRole("button", {name:"Cancel", exact:true}).click();
  await assertHandoverActionRow(admin);

  const adminPhone = await open("/orders#dispatch", adminCookie, {viewport:{width:390,height:844}, isMobile:true, hasTouch:true});
  const phoneRow = await rowAt(adminPhone, "tracking");
  const handover = phoneRow.getByRole("button", {name:"Manual dispatch",exact:true});
  await assertHandoverActionRow(adminPhone);
  await handover.click();
  const review = adminPhone.getByRole("dialog", {name:"Manual dispatch",exact:true});
  await review.getByText(tracking, {exact:true}).waitFor();
  await review.getByRole("button", {name:"Cancel",exact:true}).click();
  await review.waitFor({state:"hidden"});
  await assertHandoverActionRow(adminPhone);
  await handover.click();
  await review.getByRole("checkbox").check();
  await review.getByRole("button", {name:"Confirm dispatch",exact:true}).click();
  await review.waitFor({state:"hidden"});
  const saved = await (await api("/api/staff-orders/orders/"+id)).json();
  assert.equal(saved.order.status, "Dispatched");
  assert.deepEqual(saved.order.trackingNumbers, [tracking]);
  assert.equal(record.purchases.length, 1, "manual dispatch reuses the downloaded label");
});

test("Admin books a previously blocked pre-postage order directly on a small phone", async t => {
  const carrier = [];
  const { open, db, adminCookie } = await shippingWorkspace(t, async req => {
    carrier.push([req.method, new URL(req.url).pathname]);
    const { items: [item] } = await req.json();
    assert.equal(item.orderReference, id);
    const createdOn = new Date().toISOString();
    return WorkerResponse.json({ successCount: 1, errorsCount: 0, createdOrders: [{
      orderIdentifier: 8102, orderReference: id, trackingNumber: tracking, createdOn, printedOn: createdOn,
    }] });
  });
  await db.prepare(`INSERT INTO wholesale_royal_mail_shipments
    (order_id,state,operation,order_version,weight_grams,updated_at,requested_at,problem)
    VALUES (?,'failed','old-operation',1,1500,1,0,'Royal Mail rejected the order-reference lookup. Check the reference in Click & Drop.')`)
    .bind(id).run();
  const page = await open("/admin#wholesale/royal-mail", adminCookie, {
    viewport: { width: 320, height: 720 }, hasTouch: true, isMobile: true,
  });
  await page.locator('[data-queue-order]').first().waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1),"postal stages fit at 320px");
  await page.locator('[data-queue-order="' + id + '"] button').click();
  const panel = page.locator("#wRoyalMailForm");
  await panel.getByRole("button", { name: "Review label request", exact: true }).click();
  assert.ok(await panel.evaluate(form => form.scrollWidth <= form.clientWidth + 1));
  assert.deepEqual(carrier, []);
  await panel.getByRole("button", { name: "Request Royal Mail label", exact: true }).click();
  await panel.getByText("Label ready", { exact: true }).waitFor();
  assert.deepEqual(carrier, [["POST", "/api/v1/orders"]]);
});

test("a wholesale order passes local review and books with a carrier that requires billing details", async t => {
  const carrierCalls = [];
  let nativeOrderId;
  const { api, open, adminCookie, customerId } = await shippingWorkspace(t, async req => {
    const url = new URL(req.url);
    assert.equal(url.hostname, "api.parcel.royalmail.com");
    const path = decodeURIComponent(url.pathname);
    carrierCalls.push([req.method, path]);
    assert.equal(path, "/api/v1/orders");
    assert.equal(req.method, "POST");
    const { items } = await req.json();
    assert.equal(items[0].orderReference, nativeOrderId);
    const address = items[0].billing?.address;
    const errors = [["fullName", 95], ["addressLine1", 71], ["city", 15]]
      .filter(([field]) => !address?.[field])
      .map(([field, errorCode]) => ({ errorCode, errorMessage: "Field is required", fields: [{ fieldName: "Billing.Address." + field }] }));
    if (errors.length) return WorkerResponse.json({
      successCount: 0, errorsCount: 1, createdOrders: [], failedOrders: [{ order: items[0], errors }],
    });
    assert.deepEqual(address, items[0].recipient.address);
    const createdOn = new Date().toISOString();
    return WorkerResponse.json({ successCount: 1, errorsCount: 0, createdOrders: [{
      orderIdentifier: 8103, orderReference: nativeOrderId, trackingNumber: tracking, createdOn, printedOn: createdOn,
    }] });
  });
  const { temporaryPassword } = await (await api("/api/admin/wholesale/customers/" + customerId + "/account", "POST", {
    username: "native-coffee",
  })).json();
  const buyer = await api("/api/wholesale/auth/change-password", "POST", {
    username: "native-coffee", password: temporaryPassword, newPassword: "local-cafe-password",
  }, "");
  const buyerCookie = buyer.headers.getSetCookie().find(cookie => cookie.startsWith("sf_wholesale_session=")).split(";")[0];
  const { order: placed } = await (await api("/api/wholesale/orders", "POST", {
    delivery: "Delivery", requestId: crypto.randomUUID(), customerVersion: 1,
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }],
  }, buyerCookie)).json();
  nativeOrderId = placed.id;
  await api("/api/admin/wholesale/orders/" + placed.id, "PATCH", { ifVersion: placed.version, customerId, status: "Ready" });
  const page = await open("/admin#wholesale/royal-mail", adminCookie, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await page.locator('[data-queue-order="' + placed.id + '"] button').click();
  const panel = page.locator("#wRoyalMailForm");
  const reviewButton = panel.locator('button[type="submit"]');
  await page.route("**/shipping/preflight", route => route.fulfill({
    status: 503, json: { message: "The booking check is temporarily unavailable." },
  }), { times: 1 });
  await reviewButton.click();
  await panel.getByRole("alert").filter({ hasText: "The booking check is temporarily unavailable." }).waitFor();
  assert.equal(await reviewButton.innerText(), "Review label request");
  assert.ok(await reviewButton.isEnabled());
  await page.waitForFunction(() => document.activeElement?.matches('#wRoyalMailForm button[type="submit"]'));
  const reviewed = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/shipping/preflight"));
  await panel.getByRole("button", { name: "Review label request", exact: true }).click();
  const preflight = await (await reviewed).json();
  assert.equal(preflight.ready, true);
  assert.equal(preflight.billingSource, "delivery");
  if (process.env.SHOT_DIR) await page.screenshot({ path: process.env.SHOT_DIR + "/booking-review.png" });
  assert.equal(carrierCalls.length, 0, "reviewing the parcel does not request postage");
  const purchase = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/shipping"));
  await panel.getByRole("button", { name: "Request Royal Mail label", exact: true }).click();
  const response = await purchase;
  const payload = response.request().postDataJSON();
  assert.equal(Object.hasOwn(payload, "confirmFirstBooking"), false);
  assert.equal(Object.hasOwn(payload, "firstBookingProof"), false);
  assert.equal(response.status(), 201);
  await panel.getByText("Label ready", { exact: true }).waitFor();
  assert.deepEqual(carrierCalls, [
    ["POST", "/api/v1/orders"],
  ]);
});

test("a two-box order can be weighed in Admin and booked from the staff packing desk", async t => {
  const purchased = new Map();
  const createdOn = new Date().toISOString();
  const { api, db, open, adminCookie, staffCookie } = await shippingWorkspace(t, async request => {
    const url = new URL(request.url);
    assert.equal(url.hostname, "api.parcel.royalmail.com");
    if (request.method === "POST") {
      const { items: [item] } = await request.json();
      assert.match(item.orderReference, /-B[12]$/);
      assert.ok(!purchased.has(item.orderReference), "a box can only buy postage once");
      assert.equal(item.billing.address.city, "Norwich");
      const number = Number(item.orderReference.slice(-1));
      const receipt = { orderIdentifier: 9300 + number, orderReference: item.orderReference, createdOn, printedOn: createdOn,
        trackingNumber: number === 1 ? "AB123456789GB" : "CD123456789GB" };
      purchased.set(item.orderReference, { item, receipt });
      return WorkerResponse.json({ successCount: 1, errorsCount: 0, createdOrders: [receipt] });
    }
    assert.equal(request.method, "GET");
    if (/\/label$/.test(url.pathname)) return new WorkerResponse(pdf, { headers: { "content-type": "application/pdf" } });
    const selector = decodeURIComponent(url.pathname.split("/").at(-1)).replaceAll('"', "");
    const match = [...purchased.values()].find(({ receipt }) => String(receipt.orderIdentifier) === selector || receipt.orderReference === selector);
    return WorkerResponse.json(match ? [match.receipt] : []);
  });

  await db.prepare(`UPDATE wholesale_preview SET data=json_set(data,
    '$.grams',36000,'$.packs',36,'$.lines[0].quantity',36,'$.lines[0].grams',1000,'$.lines[0].price',1800,
    '$.pence',64800,'$.totalPence',64800) WHERE kind='order' AND id=?`).bind(id).run();
  const admin = await open("/admin#wholesale/royal-mail", adminCookie, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const row = page => page.locator('[data-queue-order="' + id + '"] button');
  await row(admin).click();
  await admin.getByRole("button", { name: "Pack in multiple boxes" }).click();
  await admin.getByLabel("Box 1 packed weight (g)", { exact: true }).fill("18500");
  await admin.getByLabel("Box 2 packed weight (g)", { exact: true }).fill("18100");
  await admin.locator('[data-box-allocation="1:0"]').fill("18");
  await admin.locator('[data-box-allocation="2:0"]').fill("18");
  await admin.getByRole("button", { name: "Save box plan" }).click();
  await admin.locator('[data-box-number="1"]').waitFor();
  assert.equal(purchased.size, 0, "weighing and saving boxes is local");
  if (process.env.SHOT_DIR) await admin.screenshot({ path: process.env.SHOT_DIR + "/packed-boxes.png" });

  const staff = await open("/orders#dispatch", staffCookie, { viewport: { width: 1280, height: 800 } });
  await row(staff).click();
  const firstBox = staff.locator('[data-box-number="1"]');
  const manage = staff.getByRole("button", { name: "Manage boxes" });
  await firstBox.or(manage).first().waitFor();
  if (!(await firstBox.isVisible())) await manage.click();
  for (const number of [1, 2]) {
    await staff.getByRole("button", { name: "Confirm box " + number, exact: true }).click();
    const buy = staff.getByRole("button", { name: "Buy label for box " + number, exact: true });
    await buy.waitFor();
    assert.equal(purchased.size, number - 1, "reviewing a box does not buy postage");
    await buy.click();
    await staff.getByRole("button", { name: "Download label for box " + number, exact: true }).waitFor();
  }
  const plan = await (await api("/api/admin/wholesale/orders/" + id + "/shipping/boxes")).json();
  assert.equal(plan.boxes.length, 2);
  assert.deepEqual(plan.boxes.map(box => box.shipment.trackingNumber), ["AB123456789GB", "CD123456789GB"]);
  assert.deepEqual([...purchased.values()].map(({ item }) => item.packages[0].weightInGrams), [18500, 18100]);
  assert.equal([...purchased.values()].reduce((sum, { item }) => sum + Math.round(item.total * 100), 0), 64800);
});

test("a parcel lookup cannot reopen a discarded queue row or replace a newer Admin menu", async t => {
  const { open, adminCookie, staffCookie } = await shippingWorkspace(t, () => {
    assert.fail("Looking up a parcel must not contact the carrier");
  });
  for (const [url, cookie, endpoint] of [
    ["/admin#wholesale/orders/postal",adminCookie,"/api/admin/wholesale/orders?q="+id],
    ["/orders#dispatch",staffCookie,"/api/staff-orders/orders/"+id],
  ]) {
    const page = await open(url,cookie,{viewport:{width:1440,height:900}});
    const queue = page.getByRole("region",{name:"Dispatch queue"});
    const parcel = queue.locator('[data-queue-order="' + id + '"] button').first();
    const shipping = [];
    page.on("request",req => {
      if (new URL(req.url()).pathname.endsWith("/"+id+"/shipping")) shipping.push(req.method());
    });
    for (const menu of cookie === adminCookie ? [true, false] : [false]) {
      const release = Promise.withResolvers();
      const match = request => request.url().endsWith(endpoint);
      await page.route(url => url.href.endsWith(endpoint), async route => {
        await release.promise;
        await route.continue();
      },{times:1});
      try {
        const started = page.waitForRequest(match);
        await parcel.click();
        await started;
        const original = await parcel.elementHandle();
        const close = page.getByRole("button",{name:"Close account menu"});
        if (menu) {
          await page.locator("#whoBtn").click();
          await close.waitFor();
        } else {
          await queue.locator('[data-queue-stage="checking"]').click();
          await parcel.waitFor({state:"detached"});
        }
        const finished = page.waitForEvent("requestfinished",match);
        release.resolve();
        await finished;
        await page.waitForFunction(button => !button.hasAttribute("aria-busy"), original);
        assert.equal(await page.locator("#wRoyalMailForm,#shippingDialog[open]").count(), 0);
        if (menu) await close.click();
      } finally { release.resolve(); }
    }
    assert.deepEqual(shipping,[]);
    await page.context().close();
  }
});

test("a pending shipping sheet leaves a newer account menu alone and can be reopened from the queue", async t => {
  const { open, adminCookie } = await shippingWorkspace(t, () => {
    assert.fail("Looking at a parcel must not contact the carrier");
  });
  const page = await open("/admin#wholesale/royal-mail", adminCookie, { viewport: { width: 1440, height: 900 } });
  const release = Promise.withResolvers();
  const shippingReads = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.endsWith("/" + id + "/shipping")) shippingReads.push(request.method());
  });
  await page.route("**/admin/wholesale-shipping.js*", async route => {
    await release.promise;
    await route.continue();
  });
  try {
    const parcel = page.locator('[data-queue-order="' + id + '"] button');
    const pending = page.waitForRequest(request => new URL(request.url()).pathname.endsWith("/admin/wholesale-shipping.js"));
    await parcel.click();
    await pending;
    await page.locator("#whoBtn").click();
    const closeAccount = page.getByRole("button", { name: "Close account menu" });
    await closeAccount.waitFor();
    release.resolve();
    await page.evaluate(() => SCAdminAssets.load("wh-shipping"));
    assert.equal(await page.locator("#wRoyalMailForm").count(), 0);
    assert.ok(await closeAccount.isVisible());
    assert.deepEqual(shippingReads, []);
    await closeAccount.click();
    await parcel.click();
    await page.locator("#wRoyalMailForm").waitFor();
    await page.locator('#wRoyalMailForm [data-sheet="shipping-back"]').waitFor();
    assert.ok(shippingReads.includes("GET"));
  } finally { release.resolve(); }
});

test("Orders & dispatch keeps all methods, history and handover in one role-aware workspace", async t => {
  const { open, staffCookie, adminCookie, db, seed, order } = await shippingWorkspace(t, () => {
    assert.fail("Browsing work must not contact the carrier");
  });
  const samples = [
    ["1","Market Lane Café","Local bike delivery","Ready"],
    ["2","Warehouse Café","Roastery collection","Preparing"],
    ["3","Terrace Café","Delivery","Dispatched"],
  ];
  const sampleId = digit => "WS-" + digit.repeat(32);
  await db.batch(samples.map(([digit,business,delivery,status]) => seed.bind("order",sampleId(digit),
    JSON.stringify({...order,business,delivery,status,locationSnapshot:{...order.locationSnapshot,name:"City branch"}}),Date.now())));
  for (const [role,width,cookie,path] of [
    ["staff",390,staffCookie,"/orders#orders/all"],
    ["admin",320,adminCookie,"/admin#wholesale/orders/all"],
    ["admin",393,adminCookie,"/admin#wholesale/orders/all"],
    ["admin",1440,adminCookie,"/admin#wholesale/orders/all"],
  ]) {
    const page = await open(path,cookie,{viewport:{width,height:860},isMobile:width<600,hasTouch:width<600});
    const stages = page.getByRole("group",{name:"Work stage"});
    const row = key => page.locator(role==="staff" ? `[data-order-id="${key}"]` : `[data-act="wh-order"][data-id="${key}"]`);
    await row(sampleId("2")).waitFor();
    assert.equal(await stages.getByRole("button",{name:"All work",exact:true}).getAttribute("aria-pressed"),"true");
    const stageLayout = await stages.evaluate(async group => {
      await Promise.allSettled(
        group.getAnimations({ subtree: true }).filter(animation => animation.id === "sc-reveal").map(animation => animation.finished),
      );
      const bounds = group.getBoundingClientRect();
      return [...group.querySelectorAll("button")].map(button => {
        const rect = button.getBoundingClientRect();
        return { label: button.textContent, width: button.offsetWidth, height: button.offsetHeight,
          inside: rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 };
      });
    });
    assert.equal(stageLayout.length, role === "admin" ? 4 : 5);
    assert.ok(stageLayout.every(({width,height,inside}) => width >= 44 && height >= 44 && inside),
      `${role} ${width}px: every work stage fits without scrolling: ${JSON.stringify(stageLayout)}`);
    await row(id).waitFor();
    assert.equal(await row(sampleId("3")).count(),0);
    const change = async (name,suffix) => {
      await stages.getByRole("button",{name,exact:true}).click();
      await page.waitForURL(url=>url.hash.endsWith("/"+suffix));
      assert.equal(await stages.getByRole("button",{name,exact:true}).getAttribute("aria-pressed"),"true");
    };
    await change("Packing","packing");
    await row(sampleId("2")).waitFor();
    await row(id).waitFor({state:"detached"});
    await change("Dispatch","dispatch");
    await row(sampleId("1")).waitFor();
    await row(id).waitFor();
    const method = page.getByRole("combobox",{name:"Delivery method",exact:true});
    if (role==="staff" && !(await method.isVisible())) await page.getByRole("button",{name:/Order tools/}).click();
    if (role==="admin" && width<=600) {
      const date = page.getByRole("combobox",{name:"Dispatch date",exact:true});
      const status = page.getByRole("combobox",{name:"Order status",exact:true});
      for (const filter of [date,method]) {
        assert.equal(await filter.locator("..").locator("span").isVisible(),true);
      }
      const search = page.locator(".w-order-toolbar .search");
      await Promise.all([date,method,status,search].map(control=>control.waitFor({state:"visible"})));
      // The shared sc-reveal moves the whole toolbar. Compare all controls in one browser
      // snapshot, after its ancestor reveal settles, not with independent boundingBox calls.
      const {viewport, rects:[d,m,s,q], layoutHeights} = await page.evaluate(async () => {
        const selectors = ['select[aria-label="Dispatch date"]', 'select[aria-label="Delivery method"]',
          'select[aria-label="Order status"]', '.w-order-toolbar .search'];
        const ancestors = [];
        for (let node = document.querySelector(selectors[0]); node; node = node.parentElement) ancestors.push(node);
        await Promise.allSettled(ancestors.flatMap(node=>node.getAnimations().filter(a=>a.id==="sc-reveal")).map(a=>a.finished));
        const fields = selectors.map(selector=>document.querySelector(selector));
        return {viewport:innerWidth,
          rects:fields.map(field=>field?.getBoundingClientRect().toJSON()??null),
          layoutHeights:fields.map(field=>field?.offsetHeight??null)};
      });
      const detail = JSON.stringify({width,viewport,rects:[d,m,s,q],layoutHeights});
      assert.ok([d,m,s,q].every(Boolean), `all mobile filters and search are mounted: ${detail}`);
      assert.ok(Math.abs(d.y-m.y)<=1 && Math.abs(d.width-m.width)<=1 && d.x+d.width<m.x,`date and method are balanced side by side: ${detail}`);
      assert.ok([d,m,s].every(rect=>rect.height>=44),`filters have at least 44px targets: ${detail}`);
      assert.ok(Math.abs(s.width-q.width)<=1 && Math.abs(s.x-q.x)<=1,`status spans the full search width: ${detail}`);
      const placeholderFits = await page.getByRole("searchbox", {name:"Search wholesale orders"}).evaluate(input => {
        const text = document.createElement("canvas").getContext("2d");
        const style = getComputedStyle(input);
        text.font = style.font;
        const space = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return text.measureText(input.placeholder).width <= space;
      });
      assert.ok(placeholderFits, `${width}px: search hint fits without clipping`);
    } else if (role==="admin") {
      assert.equal(await page.getByRole("combobox",{name:"Order status",exact:true}).isVisible(),true);
    }
    await method.selectOption("bike");
    await row(id).waitFor({state:"detached"});
    assert.match(await row(sampleId("1")).innerText(),/Market Lane/);
    if (role==="admin" && process.env.SHOT_DIR) {
      await mkdir(process.env.SHOT_DIR,{recursive:true});
      await page.evaluate(()=>window.scrollTo(0,0));
      await page.screenshot({path:`${process.env.SHOT_DIR}/admin-dispatch-filters-${width}.png`,animations:"disabled"});
    }
    await method.selectOption("all");
    await row(id).waitFor();
    if (role === "admin") {
      const history = page.getByRole("navigation", { name:"Order views" }).getByRole("link", {name:"History"});
      await history.click();
      await page.waitForURL(url => url.hash.endsWith("/history"));
      await page.locator('.w-hub-tabs [aria-current=page]', {hasText:"History"}).waitFor();
    } else await change("History","history");
    await row(sampleId("3")).waitFor();
    await row(sampleId("1")).waitFor({state:"detached"});
    await page.reload();
    await row(sampleId("3")).waitFor();
    await page.getByRole("button",{name:/Daily handover/}).click();
    await page.waitForURL(url=>url.hash.endsWith("/handover"));
    await page.getByRole("region",{name:"Daily collection"}).waitFor();
    await page.goBack();
    await row(sampleId("3")).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1),true,role+" viewport fits");
    await page.context().close();
  }
});
