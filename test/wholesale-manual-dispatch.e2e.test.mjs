// "Mark dispatched without a scan" (the owner's request, 30 Nov 2026): a Ready delivery order whose postage was bought
// in Click & Drop (no booking on the website) is marked dispatched by an admin from the Royal Mail shipping sheet with
// its Royal Mail tracking link, which "Use another courier" refuses. Phone, iPad and desktop, light and dark.
// Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { openWholesaleOrders } from "./wholesale-ui-helpers.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, A;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
async function readyOrder() {
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  const placed = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }], delivery: "Delivery", customerVersion: session.customer.version }, A);
  assert.equal(placed.status, 201, placed.text);
  let order = placed.body.order;
  for (const status of ["Preparing", "Ready"]) {
    const r = await call("PATCH", `/api/admin/wholesale/orders/${order.id}`, { ifVersion: order.version, status, customerId: order.customerId, note: "" });
    assert.equal(r.status, 200, r.text); order = r.body.order;
  }
  return order.id;
}
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "manual.buyer", password: "manual-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Manual", contact: "Sam", email: "manual@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  await call("PUT", "/api/wholesale/account", { ifVersion: session.customer.version, address: "1 Market Place, Norwich", postcode: "NR2 1AA" }, A);
});
after(async () => { await b?.close(); await srv?.stop(); });

const screens = [
  ["phone", { width: 390, height: 844 }, { isMobile: true, hasTouch: true }, "light"],
  ["iPad", { width: 820, height: 1180 }, { isMobile: true, hasTouch: true }, "dark"],
  ["desktop", { width: 1280, height: 900 }, {}, "dark"],
  ["desktop", { width: 1280, height: 900 }, {}, "light"],
];
for (const [name, viewport, extra, colorScheme] of screens) {
  test(`Admin marks a Click & Drop parcel dispatched without a scan (${name}, ${colorScheme})`, async () => {
    const id = await readyOrder();
    const ctx = await b.newContext({ viewport, colorScheme, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale");
    await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
    const details = p.locator("#sheet .w-order-sheet");
    await details.waitFor();
    await details.locator('#wAdminJourney [data-sheet="royal-mail"]').click();
    const shipping = p.locator("#wRoyalMailForm");
    await shipping.getByText("Other delivery options", { exact: true }).click();
    await shipping.getByRole("button", { name: "Mark dispatched without a scan" }).click();
    const dispatch = p.locator("#wDispatchOrderForm");
    await dispatch.waitFor();
    assert.match(await p.locator("#sheetTitle").innerText(), /Dispatched without a scan/);
    const link = "https://www.royalmail.com/track-your-item#/tracking-results/PK006165419GB";
    await dispatch.getByLabel("Royal Mail tracking number or link").fill(name === "phone" ? "PK006165419GB" : link);
    await dispatch.getByRole("button", { name: "Mark dispatched" }).click();
    assert.match(await dispatch.locator("#wErr").innerText(), /Tick to confirm/);
    await dispatch.locator("#wManualConfirm").check();
    // The confirmation and button stay inside the screen.
    const box = await dispatch.getByRole("button", { name: "Mark dispatched" }).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width);
    await dispatch.getByRole("button", { name: "Mark dispatched" }).click();
    await dispatch.waitFor({ state: "detached" });
    const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Dispatched");
    assert.equal(saved.trackingUrl, link);
    assert.deepEqual(saved.trackingNumbers, ["PK006165419GB"]);
    if (name === "phone") {
      await p.reload();
      await p.getByRole("navigation",{name:"Order views"}).getByRole("link",{name:"History",exact:true}).click();
      await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
      const reference = p.locator("#sheet .w-dispatch-reference").getByRole("link", {name:"PK006165419GB"});
      assert.equal(await reference.getAttribute("href"), link);
      const buyer = await b.newContext({viewport, ...extra});
      try {
        const [name, value] = A.split("=");
        await buyer.addCookies([{name, value, url:srv.base}]);
        const history = await buyer.newPage();
        await history.goto(srv.base + "/wholesale/");
        await openWholesaleOrders(history);
        const card = history.locator(`[data-history-order="${id}"]`);
        assert.equal(await card.locator(".history-reference strong").innerText(), "PK006165419GB");
        assert.equal(await card.getByRole("link", {name:/Track delivery/}).getAttribute("href"), link);
      } finally { await buyer.close(); }
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test("Admin can finish preparation and confirm dispatch for downloaded boxes when scans are unavailable", async () => {
  const id = await readyOrder();
  const orderPath = "/api/admin/wholesale/orders/" + id;
  const { body } = await call("GET", "/api/admin/wholesale/orders?q=" + id);
  const order = body.orders.find(row => row.id === id);
  const context = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const [name, value] = ADMIN.split("=");
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let downloaded = false;
    let confirmation;
    await page.route("**" + orderPath + "/shipping", route => route.fulfill({
      json: {
        enabled: true, bookingEnabled: true, bookingConfigured: true, multiBox: true,
        boxCount: 2, boxesReadyForHandover: downloaded ? 2 : 1, readyForHandover: downloaded,
        shipment: null, trackingEnabled: false, orderVersion: order.version,
        scanDispatch: { state: downloaded ? "unavailable" : "preparing", total: 2, confirmed: 0, parcels: [] },
      },
    }));
    await page.route("**" + orderPath, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      confirmation = route.request().postDataJSON();
      await route.fulfill({ json: { order: { ...order, status: "Dispatched", version: order.version + 1 } } });
    });

    await page.goto(srv.base + "/admin#wholesale");
    await page.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
    const journey = page.locator("#sheet .w-order-sheet #wAdminJourney");
    await journey.getByRole("button", { name: "Manage boxes", exact: true }).click();
    const shipping = page.locator("#wRoyalMailForm");
    const manual = shipping.getByRole("button", { name: "Mark dispatched without a scan" });
    await shipping.getByRole("heading", { name: "1 of 2 labels downloaded" }).waitFor();
    assert.equal(await shipping.getByRole("button", { name: "Done", exact: true }).count(), 0);
    assert.equal(await manual.count(), 0);
    // The carrier now reports both labels downloaded. Reopening the order offers Done as well as View boxes.
    downloaded = true;
    await shipping.getByRole("button", { name: "Back to order" }).click();
    await journey.getByRole("heading", { name: "Tracking needs attention" }).waitFor();
    await journey.getByRole("button", { name: "Done", exact: true }).waitFor();
    await journey.getByRole("button", { name: "View boxes", exact: true }).click();
    await shipping.getByRole("heading", { name: "Tracking needs attention" }).waitFor();
    await shipping.getByRole("button", { name: "Done", exact: true }).waitFor();
    await shipping.getByText("All boxes gone but scans are incomplete?", { exact: true }).click();
    await manual.click();
    const dispatch = page.locator("#wDispatchOrderForm");
    const submit = dispatch.getByRole("button", { name: "Mark dispatched" });
    await submit.waitFor();
    assert.equal(await dispatch.locator("#wDispatchTracking").count(), 0);
    await submit.click();
    assert.match(await dispatch.locator("#wErr").innerText(), /confirm every box/);
    assert.equal(confirmation, undefined);
    await dispatch.getByRole("checkbox", { name: /every box has left/ }).check();
    await submit.click();
    await dispatch.waitFor({ state: "detached" });
    assert.equal(confirmation.manualHandover, true);
    assert.equal(confirmation.trackingUrl, "", "the server uses each box’s recorded tracking");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("Admin can correct a consignment address, relink it, and verify all its tracking numbers", async () => {
  const id = await readyOrder();
  const shippingPath = "/api/admin/wholesale/orders/" + id + "/shipping";
  const { body } = await call("GET", "/api/admin/wholesale/orders?q=" + id);
  const order = body.orders.find(row => row.id === id);
  const context = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const [name, value] = ADMIN.split("=");
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const reference = id + "-C2";
    const configured = {
      enabled: true, bookingEnabled: true, bookingConfigured: true, multiBox: true, boxCount: 2,
      orderVersion: order.version, bookingVersion: 4, planVersion: "reviewed-plan", bookingService: "NDA",
      recipient: { name: "Test Cafe", line1: "1 Market Place", city: "Norwich", postcode: "NR2 1AA" },
    };
    const saved = { state: "labelled", orderId: 990, reviewRequired: true };
    const pending = { state: "review", replacementConnectionRequired: true };
    let phase = "review";
    let postcodeForBooking;
    let submittedLink;
    let submittedVerification;
    await page.route("**" + shippingPath, route => route.fulfill({ json: { ...configured, shipment: null } }));
    await page.route("**" + shippingPath + "/boxes", route => route.fulfill({ json: {
      ...configured,
      boxes: [1, 2].map(number => ({ number, weightGrams: 3500, canCreate: false })),
      consignment: { reference, boxCount: 2, weightGrams: 7000, canCreate: phase === "review",
        canLinkOrder: phase === "relink", shipment: phase === "review" ? null : phase === "relink" ? pending : saved },
    } }));
    await page.route("**" + shippingPath + "/boxes/all/preflight", async route => {
      postcodeForBooking = route.request().postDataJSON().recipient.postcode;
      await route.fulfill({ json: { ready: true, issues: [], billingRevision: 0, billingSource: "delivery" } });
    });
    await page.route("**" + shippingPath + "/boxes/all", route => route.fulfill({ json: {
      ...configured, canLinkOrder: phase === "relink", linkOperation: "saved-attempt", shipment: phase === "relink" ? pending : saved,
    } }));
    await page.route("**" + shippingPath + "/boxes/all/link-order", async route => {
      submittedLink = route.request().postDataJSON();
      phase = "verify";
      await route.fulfill({ json: { ...configured, shipment: saved } });
    });
    await page.route("**" + shippingPath + "/boxes/all/verify", async route => {
      submittedVerification = route.request().postDataJSON();
      saved.reviewRequired = false;
      await route.fulfill({ json: { ...configured, shipment: saved } });
    });

    await page.goto(srv.base + "/admin#wholesale");
    await page.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
    await page.locator('#sheet .w-order-sheet #wAdminJourney [data-sheet="royal-mail"]').click();
    const openBoxes = () => page.locator("#wRoyalMailForm").getByRole("button", { name: "Manage boxes" }).click();
    await openBoxes();
    const desk = page.locator("#wRoyalMailBoxes");
    await desk.getByRole("button", { name: "Edit delivery address for postage" }).click();
    await desk.getByLabel("UK postcode").fill("NR1 5AB");
    await desk.getByRole("button", { name: "Done editing address" }).click();
    await desk.locator("[data-box-check-end]").click();
    await desk.getByRole("heading", { name: "Review all 2 boxes" }).waitFor();
    assert.equal(postcodeForBooking, "NR1 5AB");

    phase = "relink";
    await desk.getByRole("button", { name: "Back to shipping" }).click();
    await openBoxes();
    await desk.getByRole("button", { name: "Link an existing consignment" }).click();
    await desk.getByLabel("Royal Mail order number").fill("990");
    await desk.getByRole("checkbox", { name: /booking belongs to this consignment/ }).check();
    const link = desk.getByRole("button", { name: "Check and link booking" });
    await link.click();
    assert.match(await desk.locator("[data-box-recovery-error]").innerText(), /replacement connection/);
    assert.equal(submittedLink, undefined);
    await desk.getByRole("checkbox", { name: /replacement key/ }).check();
    await link.click();
    await desk.getByRole("button", { name: "Verify the consignment labels" }).click();
    assert.deepEqual(submittedLink, { operation: "saved-attempt", orderNumber: "990", bookingVersion: 4,
      confirmReplacementConnection: true, ifVersion: order.version, planVersion: "reviewed-plan" });
    await desk.getByLabel("Tracking number on box 1").fill("PK006165419GB");
    await desk.getByLabel("Tracking number on box 2").fill("PK006165419GB");
    const submit = desk.getByRole("button", { name: "Verify labels", exact: true });
    await desk.getByRole("checkbox", { name: /booking belongs to this consignment/ }).check();
    await submit.click();
    assert.match(await desk.locator("[data-box-recovery-error]").innerText(), /different valid tracking number/);
    assert.equal(submittedVerification, undefined);
    await desk.getByLabel("Tracking number on box 2").fill("PK006165420GB");
    await submit.click();
    await desk.getByRole("button", { name: "Check the consignment" }).waitFor();
    assert.deepEqual(submittedVerification, { trackingNumbers: ["PK006165419GB", "PK006165420GB"],
      confirmed: true, bookingVersion: 4, ifVersion: order.version, planVersion: "reviewed-plan" });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

// "Local delivery (no tracking)" (the owner's request, 30 Nov 2026): delivered by us or a local courier, nothing to
// enter; the order is dispatched with no tracking link and invoicing follows as usual. Admin and the staff orders page.
for (const [name, viewport, extra, colorScheme] of [screens[0], screens[1], screens[2]]) {
  test(`Admin records a local delivery with no tracking (${name}, ${colorScheme})`, async () => {
    const id = await readyOrder();
    const ctx = await b.newContext({ viewport, colorScheme, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale");
    await p.locator(`[data-act="wh-order"][data-id="${id}"]`).click();
    await p.locator('#sheet .w-order-sheet #wAdminJourney [data-sheet="royal-mail"]').click();
    const shipping = p.locator("#wRoyalMailForm");
    await shipping.getByText("Other delivery options", { exact: true }).click();
    await shipping.getByRole("button", { name: "Local delivery (no tracking)" }).click();
    const dispatch = p.locator("#wDispatchOrderForm");
    await dispatch.waitFor();
    assert.match(await p.locator("#sheetTitle").innerText(), /Local delivery/);
    assert.equal(await dispatch.locator("#wDispatchTracking").count(), 0, "nothing to enter");
    await dispatch.getByRole("button", { name: "Confirm dispatch" }).click();
    await dispatch.waitFor({ state: "detached" });
    const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Dispatched");
    assert.ok(!saved.trackingUrl);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
  test(`Staff orders page records a local delivery with no tracking (${name}, ${colorScheme})`, async () => {
    const id = await readyOrder();
    const ctx = await b.newContext({ viewport, colorScheme, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/orders");
    await p.locator(`[data-order-id="${id}"]`).click();
    await p.locator(extra.isMobile ? "#orderDialog" : "#packingDesk").locator("[data-royal-mail]").click();
    await p.getByRole("dialog", { name: "Royal Mail" }).getByRole("button", { name: "Local delivery (no tracking)" }).click();
    const dispatch = p.getByRole("dialog", { name: "Local delivery" });
    assert.equal(await dispatch.locator("#deskTracking").count(), 0, "nothing to enter");
    const confirm = dispatch.getByRole("button", { name: "Mark dispatched" });
    assert.equal(await confirm.isEnabled(), true);
    const box = await confirm.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width);
    await confirm.click();
    await dispatch.waitFor({ state: "hidden" });
    const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Dispatched");
    assert.ok(!saved.trackingUrl);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}
