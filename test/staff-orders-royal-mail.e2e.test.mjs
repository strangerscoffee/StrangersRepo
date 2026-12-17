import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let server, browser, adminCookie, staffCookie, order, heavy;
async function call(method, path, body, cookie = adminCookie) {
  const response = await fetch(server.base + path, {
    method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(response.ok, method + " " + path + " " + JSON.stringify(data));
  return { ...data, cookie: (response.headers.getSetCookie().find(value => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value)) || "").split(";")[0] };
}

before(async () => {
  server = await startServer({ writeLimit: 4000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  adminCookie = (await call("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const { user } = await call("POST", "/api/admin/users", { name: "Packer", username: "packer", role: "staff", password: "temporary-password" });
  await call("PUT", "/api/admin/users/" + user.id + "/orders-access", { ifVersion: 0, enabled: true });
  staffCookie = (await call("POST", "/api/auth/change", { username: "packer", password: "temporary-password", newPassword: "packer-own-password" }, null)).cookie;
  const { customer } = await call("POST", "/api/admin/wholesale/customers", {
    business: "Example Café", contact: "Example Packer", email: "packer@example.test", address: "10 Example Road\nNorwich", postcode: "NR1 1AA", status: "Active",
  });
  const account = await call("POST", "/api/admin/wholesale/customers/" + customer.id + "/account", { username: "label-cafe" });
  const { cookie: buyerCookie } = await call("POST", "/api/wholesale/auth/change-password", {
    username: "label-cafe", password: account.temporaryPassword, newPassword: "label-cafe-password",
  }, null);
  const placed = await call("POST", "/api/wholesale/orders", {
    requestId: crypto.randomUUID(), delivery: "Delivery", customerVersion: customer.version,
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 1, price: 1800 }],
  }, buyerCookie);
  ({ order } = await call("PATCH", "/api/admin/wholesale/orders/" + placed.order.id, {
    ifVersion: placed.order.version, customerId: customer.id, status: "Ready",
  }));
  // 29 kg of coffee: about 31.2 kg packed, so over Royal Mail's 30 kg limit for one parcel.
  const big = await call("POST", "/api/wholesale/orders", {
    requestId: crypto.randomUUID(), delivery: "Delivery", customerVersion: customer.version,
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 29, price: 1800 }],
  }, buyerCookie);
  ({ order: heavy } = await call("PATCH", "/api/admin/wholesale/orders/" + big.order.id, {
    ifVersion: big.order.version, customerId: customer.id, status: "Ready",
  }));
});
after(async () => { await browser?.close(); await server?.stop(); });

const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const desktop = { viewport: { width: 1440, height: 900 } };
const eligible = () => ({
  enabled: true, bookingEnabled: true, bookingConfigured: true, canCreate: true, orderVersion: order.version,
  shipment: null, trackingEnabled: false, eligibility: { eligible: true }, bookingService: "TPS48", bookingVersion: 2,
  recipient: { name: "Example Packer", line1: "10 Example Road", city: "Norwich", county: "Norfolk", postcode: "NR1 1AA" }, canDownloadLabel: false,
});
const financeBlock = (state) => ({
  ...state, canCreate: false, eligibility: { eligible: false, code: "royal_mail_account_overdue", message: "The account has an overdue balance. Ask an admin to check it." },
});
const labelled = (state) => ({
  ...state, canCreate: false, canDownloadLabel: true,
  shipment: { state: "labelled", orderId: "10001", weightGrams: 1200, trackingNumber: "AB123456789GB" },
});

// These cases simulate a booking/recovery stage. Preflight is a separate local request.
async function mockReadyPreflight(page) {
  await page.route("**/shipping/preflight", route => {
    assert.equal(route.request().method(), "POST");
    return route.fulfill({ json: { ready: true, issues: [], billingSource: "delivery", billingRevision: 0 } });
  });
}
async function staffPage(t, options, shipping) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  const [name, value] = staffCookie.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage();
  await page.route("**/api/staff-orders/orders/" + order.id + "/shipping**", shipping);
  await mockReadyPreflight(page);
  await page.goto(server.base + "/orders");
  await page.locator('[data-order-id="' + order.id + '"]').click();
  const host = options.isMobile ? "#orderDialog" : "#packingDesk";
  await page.locator(host).locator("[data-royal-mail]").click();
  return { page, dialog: page.getByRole("dialog", { name: "Royal Mail" }) };
}

for (const [device, options] of [["desktop packing desk", desktop], ["phone order details", phone]]) {
  test("staff can review, request once and reprint from the " + device, async (t) => {
    let state = eligible(), posts = 0, downloads = 0;
    const { page, dialog } = await staffPage(t, options, async (route) => {
      if (route.request().url().endsWith("/label")) {
        downloads++;
        state.shipment.labelDownloadedAt=Date.now();
        state.scanDispatch={state:"awaiting",confirmed:0,total:1,parcels:[{number:1,state:"awaiting",receivedAt:null}]};
        return route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4\n%%EOF\n" });
      }
      if (route.request().method() === "POST") {
        posts++;
        assert.deepEqual(route.request().postDataJSON(), { ifVersion: order.version, bookingVersion: 2, bookingService: "TPS48", weightGrams: 1200, billingRevision: 0 });
        state = labelled(state);
      }
      return route.fulfill({ json: state });
    });
    const grams = dialog.getByRole("spinbutton", { name: "Packed parcel weight (grams)" });
    // Pre-filled estimate: 1 kg of coffee, 15 g overfill, a 40 g bag and about 500 g of box and packing (the owner's figures).
    assert.equal(await grams.inputValue(), "1555");
    assert.match(await dialog.innerText(), /Filled in with an estimate/);
    await grams.fill("950");
    await dialog.getByRole("button", { name: "Review label request" }).click();
    assert.equal(await dialog.getByRole("button", { name: "Request Royal Mail label" }).count(), 0);
    assert.equal(posts, 0);
    await grams.fill("1200");
    await dialog.getByRole("button", { name: "Review label request" }).click();
    await dialog.getByRole("button", { name: "Request Royal Mail label" }).waitFor();
    assert.equal(await page.locator(":focus").innerText(), "Confirm label request");
    assert.match(await dialog.innerText(), /10 Example Road\s+Norwich\s+Norfolk\s+NR1 1AA/);
    assert.match(await dialog.innerText(), /TPS48/);
    assert.match(await dialog.innerText(), /1,200 g/);
    assert.doesNotMatch(await dialog.innerText(), /£|API key|invoice ID/);
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.equal(posts, 0, "review leaves the carrier untouched");
    await dialog.getByRole("button", { name: "Edit weight" }).click();
    assert.equal(await grams.inputValue(), "1200");
    await dialog.getByRole("button", { name: "Review label request" }).click();
    await dialog.getByRole("button", { name: "Request Royal Mail label" }).click();
    const label = dialog.getByRole("button", { name: "Download label PDF" });
    await label.waitFor();
    assert.equal(posts, 1);
    assert.equal(await dialog.getByRole("button", { name: "Request Royal Mail label" }).count(), 0);
    for (let attempt = 0; attempt < 2; attempt++) {
      const download = page.waitForEvent("download");
      await dialog.getByRole("button",{name:attempt?"Reprint label PDF":"Download label PDF"}).click();
      assert.equal((await download).suggestedFilename(), "Royal-Mail-" + order.id + ".pdf");
      await dialog.getByRole("status").filter({ hasText: "Label downloaded" }).waitFor();
    }
    const done=dialog.getByRole("button",{name:"Done",exact:true});
    assert.equal(await done.evaluate(button=>button.classList.contains("soft")),false);
    await done.click();
    await page.locator('#dispatchView [data-queue-stage="work"][aria-pressed="true"]').waitFor({state:"attached"});
    assert.equal(await page.locator("dialog[open]").count(),0);
    assert.equal(await page.locator(":focus").innerText(),"Dispatch queue");
    assert.equal(downloads, 2);
    assert.equal(posts, 1, "reprinting uses the existing shipment");
    const current = (await call("GET", "/api/staff-orders/orders?status=all&q=" + order.id, undefined, staffCookie)).orders[0];
    assert.equal(current.status, "Ready", "the order stays Ready for the carrier scan");
  });
}

test("staff see the archived test as order history without a postage action", async t => {
  const state = { ...eligible(), canCreate: false, shipment: { state: "review", retiredTest: true, recovery: null } };
  const { page, dialog } = await staffPage(t, phone, route => {
    assert.equal(route.request().method(), "GET");
    return route.fulfill({ json: state });
  });
  await dialog.getByText("Test postage request archived", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: /Check request|Check label request|Review label request/ }).count(), 0);
  await page.locator("#orderDialog [data-shipping-summary-copy]").getByText("Test postage request archived", { exact: true }).waitFor({ state: "attached" });
});

test("an overdue account explains the hold on both booking and reprinting before handover", async (t) => {
  let state = financeBlock(eligible()), posts = 0, downloads = 0;
  const { page, dialog } = await staffPage(t, phone, async (route) => {
    if (route.request().method() === "POST") posts++;
    if (route.request().url().endsWith("/label")) {
      downloads++;
      state = { ...financeBlock(state), canDownloadLabel: false };
      return route.fulfill({ status: 409, json: state.eligibility });
    }
    return route.fulfill({ json: state });
  });
  await dialog.getByText(/account has an overdue balance/).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Review label request" }).count(), 0);
  await dialog.getByRole("button", { name: "Done" }).click();
  state = labelled(eligible());
  await page.locator("#orderDialog").locator("[data-royal-mail]").click();
  await dialog.getByRole("button", { name: "Download label PDF" }).click();
  await dialog.getByText("Label on hold", { exact: true }).waitFor();
  await dialog.getByText(/account has an overdue balance/).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Download label PDF" }).count(), 0);
  await dialog.getByRole("button", { name: "Check shipment" }).waitFor();
  assert.equal(downloads, 1);
  assert.equal(posts, 0);
});

test("staff check an uncertain request and recover an existing label", async (t) => {
  let state = eligible(), posts = 0;
  const { dialog } = await staffPage(t, desktop, async (route) => {
    if (route.request().method() === "POST") {
      posts++;
      state = labelled(state);
      return route.abort();
    }
    return route.fulfill({ json: state });
  });
  await dialog.getByRole("spinbutton", { name: "Packed parcel weight (grams)" }).fill("1200");
  await dialog.getByRole("button", { name: "Review label request" }).click();
  await dialog.getByRole("button", { name: "Request Royal Mail label" }).click();
  const check = dialog.getByRole("button", { name: "Check label request" });
  await check.waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Request Royal Mail label" }).count(), 0);
  await check.click();
  await dialog.getByRole("button", { name: "Download label PDF" }).waitFor();
  assert.equal(posts, 1);
});

test("staff can recheck an account hold that arrived during review", async (t) => {
  let state = eligible(), posts = 0;
  const { dialog } = await staffPage(t, phone, async (route) => {
    if (route.request().method() === "POST") {
      posts++;
      state = financeBlock(state);
      return route.fulfill({ status: 409, json: state.eligibility });
    }
    return route.fulfill({ json: state });
  });
  await dialog.getByRole("spinbutton", { name: "Packed parcel weight (grams)" }).fill("1200");
  await dialog.getByRole("button", { name: "Review label request" }).click();
  await dialog.getByRole("button", { name: "Request Royal Mail label" }).click();
  await dialog.getByRole("status").filter({ hasText: /account has an overdue balance/ }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Request Royal Mail label" }).count(), 0);
  state = eligible();
  await dialog.getByRole("button", { name: "Recheck eligibility" }).click();
  await dialog.getByRole("button", { name: "Review label request" }).waitFor();
  assert.equal(posts, 1);
});

test("dispatch review warns on a held Royal Mail label and accepts another courier link", async (t) => {
  const state = { ...labelled(financeBlock(eligible())), canDownloadLabel: false };
  const { page, dialog } = await staffPage(t, desktop, async route => route.fulfill({ json: state }));
  await dialog.getByText(/account has an overdue balance/).first().waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Mark dispatched" }).count(), 0);
  await dialog.getByRole("button",{name:"Use another courier"}).click();
  const dispatch=page.getByRole("dialog",{name:"Delivery by another courier"});
  const confirm=dispatch.getByRole("button",{name:"Mark dispatched"});
  assert.equal(await confirm.isDisabled(),true);
  const tracking=dispatch.getByLabel("Other courier’s tracking link");
  await tracking.fill("https://tracking.royalmail.net/example");
  assert.equal(await confirm.isDisabled(), true);
  await tracking.fill("https://parcel.example.test/tracking/sample");
  assert.equal(await confirm.isEnabled(), true);
});

async function openAdminLabelPreparation(page, orderId) {
  await page.goto(server.base + "/admin#wholesale/orders");
  await page.locator(`[data-act="wh-order"][data-id="${orderId}"]`).click();
  const journey = page.getByRole("region", { name: "Delivery journey", exact: true });
  await journey.getByRole("button", { name: "Prepare Royal Mail label", exact: true }).click();
}

// The owner's request, 27 Nov 2026: Admin's Royal Mail shipping also starts on the estimate, which can be changed.
for (const [name, options] of [["phone", phone], ["ipad", { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true }]]) for (const colorScheme of ["light", "dark"]) {
  test(`Admin Royal Mail shipping starts on an estimated parcel weight (${name}, ${colorScheme})`, async (t) => {
    const context = await browser.newContext({ ...options, colorScheme });
    t.after(() => context.close());
    const [cookieName, value] = adminCookie.split("=");
    await context.addCookies([{ name: cookieName, value, url: server.base }]);
    const page = await context.newPage();
    const errors = []; page.on("pageerror", (e) => errors.push(e.message));
    let addressSaves = 0, postageRequests = 0;
    await page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping**", (route) => {
      if (new URL(route.request().url()).pathname.endsWith("/location")) {
        if (route.request().method() === "PUT") {
          addressSaves++;
          assert.equal(route.request().postDataJSON().recipient.line1, "12 Example Road");
        }
        return route.fulfill({ json: { customerId: order.customerId, locationId: "primary", version: 1,
          name: "Example Café", address: "10 Example Road", postcode: "NR1 1AA" } });
      }
      if (route.request().method() === "POST") postageRequests++;
      return route.fulfill({ json: eligible() });
    });
    await mockReadyPreflight(page);
    await openAdminLabelPreparation(page, order.id);
    const weightBox = page.locator('input[name="weightGrams"]');
    await weightBox.waitFor();
    assert.equal(await weightBox.inputValue(), "1555");
    assert.match(await page.locator("#sheet").innerText(), /Filled in with an estimate/);
    assert.equal(await page.getByLabel("Town or city").inputValue(), "Norwich");
    assert.equal(await page.getByLabel("County (optional)").inputValue(), "Norfolk");
    await weightBox.fill("1620");
    assert.equal(await weightBox.inputValue(), "1620");
    assert.deepEqual(errors, []);
    await page.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/royal-mail-weight-${name}-${colorScheme}.png` });
    if (name === "phone" && colorScheme === "light") {
      await page.getByLabel("Address line 1").fill("12 Example Road");
      await page.getByRole("button", { name: "Review label request" }).click();
      assert.match(await page.getByRole("region", { name: "Parcel review" }).innerText(), /12 Example Road\nNorwich\nNorfolk\nNR1 1AA/);
      const future = page.getByRole("button", { name: "Update saved location for future orders" });
      await future.click();
      await page.getByRole("button", { name: "Keep current address" }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Request Royal Mail label" }).count(), 0);
      await page.getByRole("button", { name: "Keep current address" }).click();
      assert.equal(addressSaves, 0);
      await future.click();
      await page.getByRole("button", { name: "Save delivery address" }).click();
      await page.getByText("Delivery address saved for future orders.").waitFor();
      await page.getByRole("button", { name: "Request Royal Mail label" }).waitFor();
      assert.equal(addressSaves, 1);
      assert.equal(postageRequests, 0);
    }
  });
}

test("an order over 30 kg offers a box plan in admin and on the staff packing desk", async (t) => {
  const context = await browser.newContext(desktop);
  t.after(() => context.close());
  const [name, value] = staffCookie.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage();
  const emptyPlan = { ...eligible(), orderVersion: heavy.version, planVersion: null, boxes: [], canChangePlan: true };
  const shipping = route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/boxes")
    ? emptyPlan : { ...eligible(), orderVersion: heavy.version } });
  await page.route("**/api/staff-orders/orders/" + heavy.id + "/shipping**", shipping);
  await page.goto(server.base + "/orders");
  await page.locator('[data-order-id="' + heavy.id + '"]').click();
  await page.locator("#packingDesk").locator("[data-royal-mail]").click();
  const dialog = page.getByRole("dialog", { name: "Royal Mail" });
  await dialog.getByRole("button", { name: "Pack in multiple boxes" }).click();
  await dialog.getByLabel("Box 1 packed weight (g)", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Review label request" }).count(), 0);
  // "Put the remaining bags in this box" fills a box with every bag not yet in another box, then switches off.
  const first = dialog.locator('[data-box-allocation="1:0"]');
  const total = Number(await first.getAttribute("max"));
  await first.fill(String(total - 1));
  await dialog.getByRole("button", { name: "Put the remaining bags in box 2" }).click();
  assert.equal(await dialog.locator('[data-box-allocation="2:0"]').inputValue(), "1");
  assert.equal(await dialog.locator('[data-box-allocation="1:0"]').inputValue(), String(total - 1));
  assert.equal(await dialog.getByRole("button", { name: "Put the remaining bags in box 1" }).isDisabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.boxWeight), "2");
  // Each box's weight fills in from its bags (coffee, 15 g overfill, 40 g per empty 1 kg bag, 500 g box) until typed over.
  const weight = n => dialog.locator('[data-box-weight="' + n + '"]');
  assert.equal(await weight(2).inputValue(), "1555");
  assert.equal(await weight(1).inputValue(), String((total - 1) * 1055 + 500));
  assert.match(await dialog.locator('[data-box-weight-note="1"]').innerText(), /Over 30 kg/);
  await first.fill(String(total - 3));
  assert.equal(await weight(1).inputValue(), String((total - 3) * 1055 + 500));
  await dialog.locator('[data-box-allocation="2:0"]').fill("3");
  assert.equal(await weight(2).inputValue(), String(3 * 1055 + 500));
  await weight(2).fill("3700");
  await dialog.locator('[data-box-allocation="2:0"]').fill("3");
  assert.equal(await weight(2).inputValue(), "3700");
  assert.match(await dialog.locator('[data-box-weight-note="2"]').innerText(), /Estimate 3,665 g/);
  await weight(2).fill("");
  await weight(2).blur();
  assert.equal(await weight(2).inputValue(), "3665");
  await dialog.locator('[data-box-weight="1"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/royal-mail-box-estimates-desktop.png` });

  const admin = await browser.newContext({ viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
  t.after(() => admin.close());
  const [an, av] = adminCookie.split("=");
  await admin.addCookies([{ name: an, value: av, url: server.base }]);
  const ap = await admin.newPage();
  await ap.route("**/api/admin/wholesale/orders/" + heavy.id + "/shipping**", shipping);
  await openAdminLabelPreparation(ap, heavy.id);
  await ap.getByRole("button", { name: "Pack in multiple boxes" }).click();
  await ap.getByLabel("Box 1 packed weight (g)", { exact: true }).waitFor();
  assert.equal(await ap.getByRole("button", { name: "Request Royal Mail label", exact: true }).count(), 0);
  await ap.locator('[data-box-allocation="1:0"]').fill("20");
  await ap.getByRole("button", { name: "Put the remaining bags in box 2" }).click();
  assert.equal(await ap.locator('[data-box-weight="1"]').inputValue(), String(20 * 1055 + 500));
  await ap.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/royal-mail-over-30kg-ipad-dark.png` });
});

for (const [device, options] of [["desktop", desktop], ["phone", phone]]) {
  test("the staff dispatch queue opens a parcel, returns to the queue and waits for the carrier scan on " + device, async (t) => {
    const context = await browser.newContext(options);
    t.after(() => context.close());
    const [name, value] = staffCookie.split("=");
    await context.addCookies([{ name, value, url: server.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let stage = "weigh", state = eligible(), attemptedDispatch = 0;
    await page.route("**/api/staff-orders/dispatch-queue?**", route => {
      const filter=new URL(route.request().url()).searchParams.get("stage");
      const next={id:heavy.id,version:heavy.version,business:"Next delivery",stage:"weigh",action:"shipping",stageLabel:"Weigh",actionLabel:"Review next parcel"};
      const row = {id:order.id,version:order.version,business:order.business,stage,action:"shipping",
        stageLabel:stage==="weigh"?"Weigh":"Awaiting Royal Mail scan",actionLabel:stage==="weigh"?"Weigh parcel":"View tracking"};
      return route.fulfill({json:{orders:filter==="work"?[next]:[row,next],nextCursor:null,
        counts:{pack:0,weigh:1+Number(stage==="weigh"),tracking:Number(stage==="tracking"),print:0,checking:0,attention:0}}});
    });
    await page.route("**/api/staff-orders/orders/" + order.id + "/shipping", route => route.fulfill({json:state}));
    await page.route("**/api/staff-orders/orders/" + order.id, route => { if(route.request().method() !== 'PATCH')return route.continue();attemptedDispatch++;return route.abort(); });
    await page.goto(server.base + "/orders");
    await page.getByRole("button", { name: "Postal stages", exact: true }).click();
    const queue = page.getByRole("region", { name: "Dispatch queue" });
    const action = queue.locator('[data-queue-order="' + order.id + '"] button');
    await action.click();
    const shipping = page.getByRole("dialog", { name: "Royal Mail" });
    await shipping.getByRole("spinbutton", { name: "Packed parcel weight (grams)" }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    stage = "tracking";
    state = labelled(state);
    state.scanDispatch = {state:"awaiting",confirmed:0,total:1};
    state.shipment.destination = { address:"22 Verified Street, Norwich", postcode:"NR2 2AA" };
    state.shipment.labelDownloadedAt = Date.now();
    await shipping.getByRole("button",{name:"Done"}).click();
    await queue.getByRole("button",{name:"View tracking"}).click();
    await shipping.getByText("Awaiting Royal Mail scan",{exact:true}).waitFor();
    await shipping.getByText(/22 Verified Street/).waitFor();
    assert.equal(await shipping.getByRole("button",{name:"Mark dispatched"}).count(),0);
    await shipping.getByRole("button",{name:"Done"}).click();
    await queue.getByRole("button",{name:"Review next parcel"}).waitFor();
    assert.equal(await queue.locator('[data-queue-stage="work"]').getAttribute("aria-pressed"),"true");
    assert.equal(await queue.getByRole("button",{name:"View tracking"}).count(),0);
    assert.equal(attemptedDispatch,0);
    // Return independently from the Staff order detail, including the desktop packing desk.
    await page.getByRole("button",{name:"Orders & dispatch",exact:true}).click();
    await page.locator('[data-order-id="'+order.id+'"]').click();
    const detail=page.locator(device==="phone"?"#orderDetail":"#packingDesk");
    await detail.getByRole("button",{name:"View tracking"}).waitFor();
    const finish=detail.getByRole("button",{name:"Done",exact:true});
    const discard=page.getByRole("dialog",{name:"Discard unsaved order changes?"});
    if(device==="phone"){
      await page.locator("#editNote").fill("Unsaved packing note");
      await finish.click();
      await discard.getByRole("button",{name:"Cancel",exact:true}).click();
      assert.equal(await page.locator("#editNote").inputValue(),"Unsaved packing note");
      assert.ok(await page.locator("#orderDialog").evaluate(dialog=>dialog.open));
    }
    await finish.focus();await page.keyboard.press("Enter");
    if(device==="phone")await discard.getByRole("button",{name:"Discard changes",exact:true}).click();
    await queue.getByRole("button",{name:"Review next parcel"}).waitFor();
    assert.equal(await page.locator("dialog[open]").count(),0);
    assert.equal(await page.locator(":focus").innerText(),"Dispatch queue");
    assert.equal(attemptedDispatch,0);
    assert.deepEqual(errors, []);
  });
}

test("staff can finish a split order from the box panel once every parcel is labelled or scanned",async t=>{
  const pending={...eligible(),multiBox:true,canCreate:false,boxCount:2,boxesReadyForHandover:1,
    scanDispatch:{state:"preparing",confirmed:1,total:2}};
  const plan={...pending,planVersion:"split",scanDispatch:{state:"partial",confirmed:1,total:2,
    parcels:[{number:1,state:"received"},{number:2,state:"awaiting"}]},
    boxes:[1,2].map(number=>({number,weightGrams:800,canDownloadLabel:true,shipment:{state:"labelled",labelDownloadedAt:100}}))};
  const {page,dialog}=await staffPage(t,phone,route=>{
    assert.equal(route.request().method(),"GET");
    return route.fulfill({json:route.request().url().endsWith("/boxes")?plan:pending});
  });
  const done=dialog.getByRole("button",{name:"Done",exact:true});
  await dialog.getByRole("button",{name:"Manage boxes"}).waitFor();
  assert.ok(await done.evaluate(button=>button.classList.contains("soft")));
  await dialog.getByRole("button",{name:"Manage boxes"}).click();
  await dialog.getByText("1 of 2 boxes scanned",{exact:true}).waitFor();
  assert.equal(await done.count(),1);
  assert.equal(await done.evaluate(button=>button.classList.contains("soft")),false);
  await done.click();
  await page.locator('#dispatchView [data-queue-stage="work"][aria-pressed="true"]').waitFor({state:"attached"});
  assert.equal(await page.locator("dialog[open]").count(),0);
});

async function adminDispatchPage(t, options, task, details) {
  const context = await browser.newContext(options);
  t.after(() => context.close());
  const [name, value] = adminCookie.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route("**/api/admin/wholesale/dispatch-queue?**", route => {
    const stage = new URL(route.request().url()).searchParams.get("stage");
    const row = { id: order.id, version: order.version, business: order.business, customerId: order.customerId,
      dispatchDate: null, reference: "Test parcel", reason: null, ...task };
    return route.fulfill({ json: { orders: stage === "all" || stage === row.stage ? [row] : [], nextCursor: null,
      counts: { pack: 0, weigh: 0, print: 0, tracking: 0, checking: 0, attention: 0, [row.stage]: 1 } } });
  });
  await page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping", details);
  await mockReadyPreflight(page);
  await page.goto(server.base + "/admin#wholesale/royal-mail");
  return { page, action: page.locator(`[data-queue-order="${order.id}"] button`) };
}

test("staff and Admin refresh the printed Parcelforce label through the public monitor", async t => {
  const parcel = "PF123456789";
  const url = "https://www.royalmail.com/track-your-item#/tracking-results/" + parcel;
  const state = labelled({ ...eligible(), trackingEnabled: true });
  Object.assign(state.shipment, { trackingNumber: parcel, trackingUrl: url, labelDownloadedAt: Date.now() });
  state.scanDispatch = { state: "awaiting", confirmed: 0, total: 1, parcels: [{ number: 1, state: "awaiting" }] };
  const paths = [];
  const details = route => {
    if (route.request().method() === "POST") {
      paths.push(new URL(route.request().url()).pathname);
      assert.deepEqual(route.request().postDataJSON(), {});
    }
    return route.fulfill({ json: state });
  };
  const staff = await staffPage(t, phone, details);
  const admin = await adminDispatchPage(t, desktop,
    { stage: "tracking", stageLabel: "Awaiting Royal Mail scan", action: "shipping", actionLabel: "View tracking" }, details);
  await admin.page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping/refresh-tracking", details);
  await admin.action.click();
  for (const [page, panel, link] of [
    [staff.page, staff.dialog, "Track with Royal Mail"], [admin.page, admin.page.locator("#wRoyalMailForm"), "Track on Royal Mail"],
  ]) {
    assert.equal(await panel.getByRole("link", { name: link }).getAttribute("href"), url);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/shipping/refresh-tracking") && response.ok()),
      panel.getByRole("button", { name: "Refresh tracking" }).click(),
    ]);
  }
  assert.deepEqual(paths, ["/api/staff-orders/orders/", "/api/admin/wholesale/orders/"]
    .map(prefix => prefix + order.id + "/shipping/refresh-tracking"));
});

for (const role of ["staff", "Admin"]) {
  test(role + " sees fresh saved scans after a failed tracking check without refreshing again", async t => {
    const checkedAt = Date.now() - 60_000;
    const shipment = { ...labelled(eligible()).shipment, labelDownloadedAt: checkedAt - 60_000 };
    shipment.trackingUrl = "https://www.royalmail.com/track-your-item#/tracking-results/" + shipment.trackingNumber;
    const base = { ...eligible(), trackingEnabled: true, canCreate: false, canDownloadLabel: true, shipment };
    const dispatched = { ...order, status: "Dispatched", version: order.version + 1, trackingUrl: shipment.trackingUrl };
    const scan = (progress, page) => ({
      state: progress ? "dispatched" : "unavailable", confirmed: progress ? 1 : 0, total: 1,
      ...(progress === "delivered" ? { deliveryProgress: { delivered: 1, total: 1 } } : {}),
      ...(progress ? { source: "royal_mail_scan", dispatchedAt: checkedAt + 30_000 } : {}),
      parcels: [{ number: 1, state: progress ? "received" : "unavailable", publicTracking: page }],
    });
    let state = { ...base, scanDispatch: scan(null, { checkedAt, result: "blocked", source: "carrier" }) };
    const warning = "Parcel tracking is scheduled for the next eligible check.";
    const requests = [];
    let failed = false;
    const details = route => {
      requests.push(route.request().method());
      if (route.request().method() === "POST") {
        assert.ok(route.request().url().endsWith("/shipping/refresh-tracking"));
        return route.fulfill({ json: { ...state, trackingWarning: warning } });
      }
      if (failed) return route.fulfill({ status: 503, json: { message: "Could not read saved tracking." } });
      return route.fulfill({ json: state });
    };
    const staff = role === "staff";
    const { page, dialog, action } = staff ? await staffPage(t, phone, details) : await adminDispatchPage(t, desktop,
      { stage: "tracking", stageLabel: "Tracking needs attention", action: "shipping", actionLabel: "View tracking" }, details);
    await page.clock.install();
    const path = (staff ? "/api/staff-orders/orders/" : "/api/admin/wholesale/orders/") + order.id + "/shipping";
    if (staff) {
      await page.route("**/api/staff-orders/orders/" + order.id, route => route.fulfill({ json: { order: dispatched } }));
      await page.route("**/api/staff-orders/orders?**", async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.orders = json.orders.map(row => row.id === order.id ? { ...row, ...dispatched } : row);
        if (json.detail?.id === order.id) json.detail = { ...json.detail, ...dispatched };
        await route.fulfill({ response, json });
      });
    } else {
      await page.route("**" + path + "/refresh-tracking", details);
      await page.route(url => url.pathname === path && url.searchParams.get("trackingOnly") === "1", details);
      await action.click();
    }
    const panel = dialog || page.locator("#wRoyalMailForm");
    const refresh = panel.getByRole("button", { name: "Refresh tracking" });
    await panel.getByText(/Royal Mail paused automated access/).waitFor();
    await refresh.click();
    await panel.getByText(warning, { exact: true }).waitFor();
    const link = panel.getByRole("link", { name: /^Track (with|on) Royal Mail$/ });
    if (!staff) await panel.getByText("Order details", { exact: true }).click();
    await link.focus();
    const scrollHost = panel.locator(staff ? ".dialog-body" : ".w-editor-body");
    const scrollTop = await scrollHost.evaluate(node => {
      node.scrollTop = 40;
      return node.scrollTop;
    });
    const read = async status => {
      const response = page.waitForResponse(res => res.url().endsWith(path + "?trackingOnly=1") && res.request().method() === "GET" &&
        res.status() === status, { timeout: 4000 });
      await page.clock.fastForward(60_000);
      await (await response).finished();
      await page.clock.runFor(32);
    };
    failed = true;
    await read(503);
    assert.equal(await panel.getByText(warning, { exact: true }).count(), 1);
    assert.equal(await link.evaluate(node => node === document.activeElement), true);
    assert.equal(await scrollHost.evaluate(node => node.scrollTop), scrollTop);
    failed = false;
    state = { ...base, shipment: { ...shipment, orderId: "99999" },
      scanDispatch: scan("delivered", { checkedAt: checkedAt + 30_000, observedAt: checkedAt + 30_000, status: "delivered", result: "observed" }) };
    await read(200);
    assert.equal(await panel.getByRole("heading", { name: "Delivered", exact: true }).count(), 0, "another booking cannot update an open parcel");
    state = { ...base, orderVersion: dispatched.version,
      scanDispatch: scan("in-transit", { checkedAt: checkedAt + 30_000, observedAt: checkedAt + 30_000, status: "in-transit", result: "observed" }) };
    await read(200);
    await panel.getByText(/^In transit · Seen/).waitFor();
    assert.equal(await panel.getByText(/Royal Mail paused automated access|scheduled for the next eligible check/).count(), 0);
    assert.equal(await link.evaluate(node => node === document.activeElement), true);
    assert.equal(await scrollHost.evaluate((node, earlier) => node.scrollTop === Math.min(earlier, node.scrollHeight - node.clientHeight), scrollTop), true);
    if (!staff) assert.equal(await panel.locator(".w-shipping-order-ref").evaluate(node => node.open), true);
    await page.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/tracking-live-${role}.png` });
    state = { ...base, orderVersion: dispatched.version,
      scanDispatch: scan("in-transit", { checkedAt, result: "blocked", source: "carrier" }) };
    await read(200);
    await panel.getByText(/^In transit · Seen/).waitFor();
    assert.equal(await panel.getByText(/Royal Mail paused automated access/).count(), 0);
    state = { ...base, orderVersion: dispatched.version,
      scanDispatch: scan("delivered", { checkedAt: checkedAt + 60_000, observedAt: checkedAt + 60_000, status: "delivered", result: "observed" }) };
    await read(200);
    await panel.getByRole("heading", { name: "Delivered", exact: true }).waitFor();
    const done = requests.length;
    await page.clock.fastForward(120_000);
    assert.equal(requests.length, done, "completed delivery stops background checks");
    await panel.getByRole("button", { name: staff ? "Close Royal Mail" : "Back to dispatch queue" }).click();
    await panel.waitFor({ state: "hidden" });
    await page.clock.fastForward(120_000);
    assert.deepEqual(requests.filter(method => method !== "GET"), ["POST"], "only the user queued a check");
  });
}

test("Admin tracking pauses while hidden and drops a read after the user switches orders", async t => {
  const first = Date.now() - 60_000;
  const state = labelled({ ...eligible(), trackingEnabled: true });
  state.shipment.labelDownloadedAt = first;
  state.shipment.trackingUrl = "https://www.royalmail.com/track-your-item#/tracking-results/" + state.shipment.trackingNumber;
  state.scanDispatch = { state: "unavailable", confirmed: 0, total: 1, parcels: [{ number: 1, state: "unavailable",
    publicTracking: { checkedAt: first, result: "blocked" } }] };
  const finish = Promise.withResolvers();
  let reads = 0;
  const { page, action } = await adminDispatchPage(t, phone,
    { stage: "tracking", stageLabel: "Tracking needs attention", action: "shipping", actionLabel: "View tracking" },
    route => route.fulfill({ json: state }));
  const path = "/api/admin/wholesale/orders/" + order.id + "/shipping?trackingOnly=1";
  await page.route(url => url.pathname + url.search === path, async route => {
    assert.equal(route.request().method(), "GET");
    reads++;
    await finish.promise;
    const update = { ...state, scanDispatch: { ...state.scanDispatch, state: "confirming", confirmed: 1,
      parcels: [{ number: 1, state: "received",
        publicTracking: { checkedAt: first + 30_000, observedAt: first + 30_000, status: "in-transit", result: "observed" } }] } };
    await route.fulfill({ json: update }).catch(() => {});
  });
  await page.clock.install();
  await action.click();
  const sheet = page.locator("#wRoyalMailForm");
  await sheet.getByText("Tracking needs attention", { exact: true }).waitFor();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(120_000);
  assert.equal(reads, 0);
  try {
    const reading = page.waitForRequest(req => req.url().endsWith(path), { timeout: 4000 });
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.runFor(1);
    await reading;
    await sheet.getByRole("button", { name: "Back to dispatch queue" }).click();
    await action.waitFor();
    await page.evaluate(() => { location.hash = "#wholesale/orders"; });
    await page.route("**/api/admin/wholesale/orders/" + heavy.id + "/shipping", route =>
      route.fulfill({ json: { ...eligible(), orderVersion: heavy.version } }));
    await page.locator(`[data-act="wh-order"][data-id="${heavy.id}"]`).click();
    await page.locator("#wAdminJourney[data-loaded]").waitFor();
  } finally {
    finish.resolve();
  }
  await page.clock.fastForward(120_000);
  assert.equal(await sheet.count(), 0);
  assert.equal(await page.getByText(/^In transit · Seen/).count(), 0);
  assert.equal(reads, 1, "the old shipment timer cannot run on another order");
});

test("Admin and staff can resolve a label generation problem on the existing booking", async t => {
  const problem = "Royal Mail accepted this order but could not generate its label. Check the recipient postcode.";
  const state = { ...eligible(), canCreate: false, trackingEnabled: true, shipment: {
    state: "created", orderId: 10001, trackingNumber: "AB123456789GB", weightGrams: 1200, problem,
  } };
  let bookings = 0, checks = 0;
  const details = route => {
    if (route.request().url().endsWith("/refresh")) {
      assert.equal(route.request().method(), "POST");
      checks++;
      return route.fulfill({ json: labelled(state) });
    }
    if (route.request().method() === "POST") bookings++;
    return route.fulfill({ json: state });
  };
  const staff = await staffPage(t, phone, details);
  const admin = await adminDispatchPage(t, desktop,
    { stage: "attention", stageLabel: "Needs attention", action: "shipping", actionLabel: "Review label" }, details);
  await admin.page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping/refresh", details);
  await admin.action.click();
  for (const panel of [staff.dialog, admin.page.locator("#wRoyalMailForm")]) {
    await panel.getByText("Label needs attention", { exact: true }).waitFor();
    await panel.getByText(problem, { exact: true }).waitFor();
    const recovery = panel.getByRole("region", { name: "Find the order in Click & Drop" });
    await recovery.getByText(order.id, { exact: true }).waitFor();
    await recovery.getByRole("button", { name: "Copy order reference" }).waitFor();
    assert.equal(await panel.getByRole("button", { name: /Review label request|Request Royal Mail label|Download label PDF|Refresh tracking/ }).count(), 0);
    await panel.getByRole("button", { name: "Check shipment" }).click();
    await panel.getByRole("button", { name: "Download label PDF" }).waitFor();
    assert.equal(await panel.getByText(problem, { exact: true }).count(), 0);
  }
  assert.equal(checks, 2);
  assert.equal(bookings, 0);
});

for (const [failure, viewport] of [["before_postage", phone], ["unconfirmed", desktop]]) {
  test(`Admin and staff handle the saved ${failure} attempt from its local status`, async t => {
    const beforePostage = failure === "before_postage";
    const oldProblem = "Royal Mail rejected the order-reference lookup. Check the reference in Click & Drop.";
    const state = { ...eligible(), canCreate: beforePostage, shipment: { state: "failed", requestedAt: null, orderChanged: beforePostage, referenceLookupFailure: failure, problem: oldProblem } };
    let bookings = 0, refreshes = 0, referenceChecks = 0;
    const details = route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/reference-check")) { referenceChecks++; return route.fulfill({ status: 500 }); }
      if (path.endsWith("/refresh")) {
        refreshes++;
        assert.equal(route.request().method(), "POST");
        return route.fulfill({ json: { ...state, canCreate: false, shipment: { state: "created", orderId: 1234, reviewRequired: true } } });
      }
      if (route.request().method() === "POST") {
        bookings++;
        const body = route.request().postDataJSON();
        assert.equal(body.ifVersion, state.orderVersion);
        assert.ok(body.weightGrams > 0);
        assert.equal("firstBookingProof" in body || "confirmFirstBooking" in body, false);
        return route.fulfill({ json: labelled(state) });
      }
      return route.fulfill({ json: state });
    };
    const staff = await staffPage(t, viewport, details);
    const admin = await adminDispatchPage(t, viewport, { stage: beforePostage ? "weigh" : "attention",
      stageLabel: beforePostage ? "Weigh parcel" : "Needs attention", action: "shipping", actionLabel: "Review parcel" }, details);
    await admin.page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping/**", details);
    await mockReadyPreflight(admin.page);
    await admin.action.click();
    for (const panel of [staff.dialog, admin.page.locator("#wRoyalMailForm")]) {
      const review = panel.getByRole("button", { name: "Review label request", exact: true });
      if (beforePostage) {
        await review.waitFor();
        assert.equal(await panel.getByText(oldProblem, { exact: true }).count(), 0);
        assert.equal(await panel.getByText("Label needs review", { exact: true }).count(), 0);
        assert.equal(await panel.getByText(/order changed after this label request/i).count(), 0);
        assert.equal(await panel.getByRole("region", { name: "Find the order in Click & Drop" }).count(), 0);
        const before = bookings;
        await review.click();
        const request = panel.getByRole("button", { name: "Request Royal Mail label", exact: true });
        await request.waitFor();
        assert.equal(bookings, before);
        await request.click();
        await panel.getByRole("button", { name: "Download label PDF" }).waitFor();
      } else {
        await panel.getByText("Check the earlier postage request", { exact: true }).waitFor();
        assert.equal(await review.count(), 0);
        await panel.getByRole("button", { name: "Check label request", exact: true }).click();
        await panel.getByText("Label needs review", { exact: true }).waitFor();
      }
      assert.equal(await panel.getByRole("button", { name: "Check order reference", exact: true }).count(), 0);
    }
    assert.equal(referenceChecks, 0);
    assert.equal(bookings, beforePostage ? 2 : 0);
    assert.equal(refreshes, beforePostage ? 0 : 2);
  });
}

test("Admin can correct the number of an external booking after the first link reserves an order", async t => {
  const initial = { ...eligible(), canLinkOrder: true, linkOperation: "new" };
  const held = { ...initial, canCreate: false, linkOperation: "saved-operation", shipment: {
    state: "review", reviewRequired: true, orderId: null, weightGrams: 0 } };
  let state = initial, purchases = 0;
  const links = [];
  const { page, action } = await adminDispatchPage(t, phone, { stage: "weigh", stageLabel: "Weigh parcel", action: "shipping", actionLabel: "Review parcel" },
    route => {
      if (route.request().method() === "POST") purchases++;
      return route.fulfill({ json: state });
    });
  await page.route("**/shipping/link-order", route => {
    const { operation, orderNumber } = route.request().postDataJSON();
    links.push([operation, orderNumber]);
    if (orderNumber === "1235") {
      state = held;
      return route.fulfill({ status: 409, json: { message: "Check the order number in Click & Drop." } });
    }
    state = { ...held, canLinkOrder: false, shipment: { state: "created", orderId: 1234, reviewRequired: true, weightGrams: 0 } };
    return route.fulfill({ json: state });
  });
  await action.click();
  const panel = page.locator("#wRoyalMailForm");
  await panel.getByRole("button", { name: "Link existing booking" }).click();
  await panel.getByText(/Submitting it reserves this wholesale order for linking/).waitFor();
  const number = panel.getByLabel("Royal Mail order number");
  const submit = panel.getByRole("button", { name: "Check and link booking" });
  await number.fill("1235"); await submit.click();
  await panel.locator("#wLinkError").getByText("Check the order number in Click & Drop.", { exact: true }).waitFor();
  assert.equal(await number.inputValue(), "1235");
  assert.equal(await panel.getByRole("button", { name: "Review label request" }).count(), 0);
  await number.fill("1234"); await submit.click();
  await panel.getByText("Label needs review", { exact: true }).waitFor();
  assert.equal(await panel.getByText(/packed weight 0 g/i).count(), 0);
  assert.equal(purchases, 0);
  assert.deepEqual(links, [["new", "1235"], ["saved-operation", "1234"]]);
});

for (const [name, options] of [["desktop", desktop], ["phone", phone]]) {
  test(`Admin dispatch queue opens settings and returns to a rejected booking on ${name}`, async t => {
    let attempts = 0;
    const { page, action } = await adminDispatchPage(t, options,
      { stage: "weigh", stageLabel: "Weigh", action: "shipping", actionLabel: "Weigh parcel" },
      route => {
        const result = eligible();
        if (route.request().method() === "POST") {
          attempts++;
          result.shipment = { state: "failed", requestedAt: Date.now(), problem: "Check the service code configured for this account." };
        }
        return route.fulfill({ json: result });
      });
    let serviceChecks = 0;
    await page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping/service-check", route => {
      const body = route.request().postDataJSON();
      assert.deepEqual(body, { ifVersion: order.version, bookingVersion: 2, postcode: "NR1 1AA", weightGrams: 1650 });
      serviceChecks++;
      return route.fulfill({ json: { bookingService: "TPS48", available: false, message: "This service is unavailable for this parcel." } });
    });
    await page.getByRole("button", { name: "Shipping settings", exact: true }).click();
    await page.getByRole("switch", { name: "New Royal Mail bookings" }).waitFor();
    await page.getByRole("button", { name: "Dispatch queue", exact: true }).click();
    await action.click();
    await page.getByRole("button", { name: "Review label request" }).click();
    await page.getByText("TPS48", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Request Royal Mail label" }).click();
    await page.getByText("Label request rejected", { exact: true }).waitFor();
    assert.equal(await page.getByText("Ready to request a label", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Request Royal Mail label" }).count(), 0);
    assert.equal(attempts, 1);
    assert.equal(serviceChecks, 0);
    await page.locator('input[name="weightGrams"]').fill("1650");
    await page.getByRole("button", { name: "Check service for this parcel" }).click();
    await page.getByText("TPS48 · 1,650 g · NR1 1AA. This service is unavailable for this parcel.").waitFor();
    assert.equal(serviceChecks, 1);
    await page.locator('input[name="postcode"]').fill("NR3 1AA");
    assert.equal(await page.locator("#wServiceAdvice").isVisible(), false);
    assert.equal(attempts, 1);
    await page.getByRole("button", { name: "Back to dispatch queue" }).click();
    await action.waitFor();
    await page.waitForFunction(() => document.activeElement?.closest("[data-queue-order]"));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

test("Admin opens the booked parcel from the scan queue without a manual dispatch or another postage purchase", async t => {
  const tracking = "https://www.royalmail.com/track-your-item#/tracking-results/AB123456789GB";
  const {page, action} = await adminDispatchPage(t,desktop,
    {stage:"tracking",stageLabel:"Awaiting scan",action:"shipping",actionLabel:"View tracking"},
    route => {
      assert.equal(route.request().method(),"GET");
      const result = labelled({...eligible(),trackingEnabled:true});
      Object.assign(result.shipment,{labelDownloadedAt:Date.now(),trackingUrl:tracking,destination:{address:"30 New Lane, Norwich",postcode:"NR3 1AA"}});
      result.scanDispatch = {state:"awaiting",confirmed:0,total:1};
      return route.fulfill({json:result});
    });
  const writes=[];
  page.on("request",req=>{if(req.url().includes("/wholesale/orders/") && req.method()!=="GET") writes.push(req.method());});
  await action.click();
  const sheet=page.locator("#wRoyalMailForm");
  await sheet.getByText("Awaiting Royal Mail scan",{exact:true}).waitFor();
  await sheet.getByText(/30 New Lane/).waitFor();
  assert.equal(await sheet.getByRole("link",{name:"Track on Royal Mail"}).getAttribute("href"),tracking);
  assert.equal(await sheet.getByRole("button",{name:/Confirm dispatch|Request Royal Mail label/}).count(),0);
  await sheet.getByRole("button",{name:"Done",exact:true}).click();
  const queue=page.getByRole("region",{name:"Dispatch queue"});
  await queue.locator('[data-queue-stage="work"][aria-pressed="true"]').waitFor();
  assert.equal(await action.count(),0);
  assert.deepEqual(writes,[]);
});

for (const [description,device] of [["phone order",phone],["desktop inspector",desktop]]) {
  test("Admin finishes preparation from the " + description + " and picks up the next parcel", async t => {
    const context = await browser.newContext(device);
    t.after(() => context.close());
    const [name,value] = adminCookie.split("=");
    await context.addCookies([{name,value,url:server.base}]);
    const page = await context.newPage(), writes = [];
    page.on("request", req => { if (req.url().includes("/api/admin/wholesale/") && req.method() !== "GET") writes.push(req.url()); });
    const state = labelled(eligible());
    Object.assign(state.shipment,{labelDownloadedAt:Date.now()});
    state.scanDispatch = {state:"awaiting",confirmed:0,total:1};
    await page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping", route => route.fulfill({json:state}));
    await page.goto(server.base + "/admin#wholesale/orders");
    await page.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
    const journey = page.locator(device === phone ? "#wAdminJourney" : "#wAdminPreviewJourney");
    const done = journey.getByRole("button",{name:"Done",exact:true});
    await done.waitFor();
    assert.ok((await journey.getByRole("button",{name:"View tracking"}).getAttribute("class")).includes("soft"));
    if (device === phone) {
      await page.locator("#wNote").fill("Bring tasting cards");
      await journey.getByRole("button",{name:"View tracking"}).click();
      const shipping = page.locator("#wRoyalMailForm");
      const discard = page.getByRole("dialog",{name:"Discard unsaved order edits?"});
      await shipping.getByRole("button",{name:"Done",exact:true}).click();
      await discard.getByRole("button",{name:"Cancel",exact:true}).click();
      await shipping.getByRole("button",{name:"Back to order",exact:true}).click();
      assert.equal(await page.locator("#wNote").inputValue(),"Bring tasting cards");
      await done.click();
      await discard.getByRole("button",{name:"Cancel",exact:true}).click();
      assert.equal(await page.locator("#wNote").inputValue(),"Bring tasting cards");
      await page.locator("#wNote").fill("");
    }
    await done.click();
    const queue = page.getByRole("region",{name:"Dispatch queue"});
    await queue.waitFor();
    await page.waitForFunction(() => document.querySelector('[data-queue-stage="work"]')?.getAttribute("aria-pressed")==="true");
    assert.equal(new URL(page.url()).hash, "#wholesale/orders/postal");
    assert.deepEqual(writes,[]);
  });
}

test("an Admin order retains unsaved edits when reviewing its delivery and offers only the current shipping action", async t => {
  const context=await browser.newContext(phone);
  t.after(()=>context.close());
  const [name,value]=adminCookie.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  const page=await context.newPage(), writes=[];
  page.on("request",req=>{if(req.url().includes("/wholesale/orders/") && req.method()!=="GET") writes.push(req.method());});
  await page.route("**/api/admin/wholesale/orders/"+order.id+"/shipping",route=>route.fulfill({json:eligible()}));
  await page.goto(server.base+"/admin#wholesale/orders");
  await page.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
  const journey=page.locator("#wAdminJourney[data-loaded]");
  await journey.getByRole("heading",{name:"Prepare a Royal Mail label"}).waitFor();
  assert.equal(await journey.getByRole("button").count(),1);
  assert.equal((await page.locator("#wStatus option").allTextContents()).includes("Dispatched"),false);
  await page.locator("#wNote").fill("Delivery note being edited");
  await journey.getByRole("button",{name:"Prepare Royal Mail label"}).click();
  await page.getByRole("button",{name:"Back to order",exact:true}).click();
  assert.equal(await page.locator("#wNote").inputValue(),"Delivery note being edited");
  assert.deepEqual(writes,[]);
});

test("a staff dispatch deep link opens the real queue and discards its rows when access is lost", async (t) => {
  const context = await browser.newContext(phone);
  t.after(() => context.close());
  const [name, value] = staffCookie.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage();
  await page.goto(server.base + "/orders#dispatch");
  const queue = page.getByRole("region", { name: "Dispatch queue" });
  await queue.locator('[data-queue-order="' + order.id + '"]').waitFor();
  assert.equal(await page.getByRole("button", { name: "Postal stages", exact: true }).getAttribute("aria-pressed"), "true");
  await page.route("**/api/staff-orders/dispatch-queue?**", route => route.fulfill({ status: 403, json: { code: "permission_denied" } }));
  await queue.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("You no longer have access to wholesale orders.").waitFor();
  assert.equal(await page.locator("[data-queue-order]").count(), 0);
});

test("a lost label response is recovered in the staff dialog without a second purchase", async (t) => {
  let state = eligible(), purchases = 0, reads = 0;
  const { dialog } = await staffPage(t, phone, async route => {
    if (route.request().method() === "POST") {
      purchases++;
      state = labelled(state);
      return route.abort();
    }
    reads++;
    return route.fulfill({ json: state });
  });
  await dialog.getByRole("button", { name: "Review label request" }).click();
  await dialog.getByRole("button", { name: "Request Royal Mail label" }).click();
  await dialog.getByRole("button", { name: "Download label PDF" }).waitFor({ timeout: 20000 });
  assert.equal(purchases, 1);
  assert.ok(reads >= 2);
});

test("an unconfirmed purchase shows its evidence and next check without tracking noise or another purchase", async t => {
  const refreshes = new Map();
  const at = Date.UTC(2025, 10, 28, 12, 7);
  const requestProblem = "The connection closed before the postage request could be confirmed.";
  const latestProblem = "Click & Drop has not confirmed an order number.";
  const details = route => {
    const url = route.request().url();
    if (route.request().method() === "POST") {
      assert.ok(url.endsWith("/refresh"), "only recovery may contact the server");
      refreshes.set(url, (refreshes.get(url) || 0) + 1);
    }
    const reads = refreshes.get(url) || 0;
    return route.fulfill({ json: { ...eligible(), canCreate: false, canLinkOrder: true, linkOperation: "held", trackingWarning: latestProblem,
      shipment: { state: "review", requestedAt: at, checkedAt: at + 600000, requestProblem, problem: latestProblem,
        recovery: { status: reads === 2 ? "needs_admin" : "checking", attempts: 2 + reads,
          nextCheckAt: [at + 60000, Date.now() + 15 * 60000, null][reads] } } } });
  };
  const staff = await staffPage(t, desktop, details);
  const admin = await adminDispatchPage(t, phone,
    { stage: "attention", stageLabel: "Needs attention", action: "shipping", actionLabel: "Review booking" }, details);
  await admin.page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping/refresh", details);
  await admin.action.click();
  for (const panel of [admin.page.locator("#wRoyalMailForm"), staff.dialog]) {
    await panel.getByText("Postage request unconfirmed", { exact: true }).waitFor();
    await panel.getByText("Queued for an automatic check. The queue runs every five minutes.", { exact: true }).waitFor();
    await panel.getByText(/Requested .*12:07/).waitFor();
    await panel.getByText(/Last checked .*12:17/).waitFor();
    assert.equal(await panel.getByText(latestProblem, { exact: false }).count(), 1, "one copy of the latest check");
    await panel.getByText(requestProblem, { exact: false }).waitFor();
    assert.doesNotMatch(await panel.innerText(), /carrier scans|latest Royal Mail scan|booking you already made/i);
    assert.equal(await panel.getByRole("button", { name: /Request Royal Mail label|Review label request|Download label PDF/ }).count(), 0);
    const check = panel.getByRole("button", { name: "Check label request", exact: true });
    await check.click();
    await panel.getByText(/Eligible for an automatic check from .*\(UK time\)\. The queue runs every five minutes/).waitFor();
    await check.click();
    await panel.getByText(/Automatic checks have stopped/).waitFor();
    assert.equal(await panel.getByText(/The queue runs every five minutes/).count(), 0);
  }
  assert.deepEqual([...refreshes.values()], [2, 2]);
  const recovery = admin.page.getByRole("region", { name: "Check in Click & Drop" });
  await recovery.getByText(order.id, { exact: true }).waitFor();
  await recovery.getByRole("button", { name: "Link existing booking" }).waitFor();
  await admin.page.getByRole("button", { name: "Back to dispatch queue" }).click();
  await admin.action.waitFor();
});

test("Admin can open a held order’s billing account and return to the queue", async t => {
  const { page, action } = await adminDispatchPage(t, desktop,
    { stage: "attention", stageLabel: "Needs attention", action: "account", actionLabel: "Review billing account" }, route => route.abort());
  const stage = page.locator('[data-queue-stage="attention"]');
  await stage.click();
  const dispatchHash = new URL(page.url()).hash;
  await action.press("Enter");
  await page.waitForURL(url => url.hash === "#payment-hub/invoices?tool=legacy-account&customer=" + order.customerId + "&from=dispatch");
  await page.locator("#sheet").getByRole("heading", {name:"Billing account", exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForURL(url => url.hash === dispatchHash);
  await page.waitForFunction(id => document.activeElement?.closest("[data-queue-order]")?.dataset.queueOrder === id, order.id);
  // A delayed companion hashchange must leave the queue restored by popstate in place.
  assert.ok(await stage.evaluate(async filter => {
    const focused = document.activeElement;
    window.dispatchEvent(new HashChangeEvent("hashchange", {newURL: location.href}));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return filter.isConnected && document.activeElement === focused;
  }), "the restored parcel keeps focus without remounting the queue");
  assert.equal(await action.evaluate(button => document.activeElement === button), true);
  assert.equal(await stage.getAttribute("aria-pressed"), "true");
});

// The owner's request, 27 Nov 2026: request the label from the order's dispatch step, then mark it dispatched or keep it
// Ready and come back later, without leaving for a separate Royal Mail window.
for (const [name, options] of [["phone", phone], ["ipad", { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true }], ["desktop", desktop]]) for (const colorScheme of ["light", "dark"]) {
  test(`the dispatch step requests the Royal Mail label, then keeps the order Ready (${name}, ${colorScheme})`, async (t) => {
    const context = await browser.newContext({ ...options, colorScheme });
    t.after(() => context.close());
    const [cookieName, value] = staffCookie.split("=");
    await context.addCookies([{ name: cookieName, value, url: server.base }]);
    const page = await context.newPage();
    const errors = []; page.on("pageerror", (e) => errors.push(e.message));
    let state = eligible(), posts = 0;
    const booking = Promise.withResolvers();
    await page.route("**/api/staff-orders/orders/" + order.id + "/shipping**", async (route) => {
      if (route.request().method() === "POST") {
        posts++;
        assert.equal(route.request().postDataJSON().weightGrams, 1555);
        await booking.promise;
        state = labelled(state);
      }
      return route.fulfill({ json: state });
    });
    await mockReadyPreflight(page);
    await page.goto(server.base + "/orders");
    await page.locator('[data-order-id="' + order.id + '"]').click();
    await page.locator(options.isMobile ? "#orderDialog" : "#packingDesk").locator("[data-royal-mail]").click();
    const ship=page.getByRole("dialog",{name:"Royal Mail",exact:true});
    await ship.getByRole("list",{name:"Delivery journey"}).waitFor();
    const grams = ship.getByRole("spinbutton", { name: "Packed parcel weight (grams)" });
    assert.equal(await grams.inputValue(), "1555");
    await ship.getByRole("button", { name: "Review label request" }).click();
    const posted = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/shipping"));
    try {
      await ship.getByRole("button", { name: "Request Royal Mail label" }).click();
      await posted;
      assert.equal(await ship.getByRole("button", { name: "Mark dispatched" }).count(), 0);
    } finally {
      booking.resolve();
    }
    await ship.getByRole("button", { name: "Download label PDF" }).waitFor();
    assert.equal(posts, 1);
    assert.match(await ship.getByRole("link",{name:"Track with Royal Mail"}).getAttribute("href"), /AB123456789GB/);
    assert.equal(await ship.getByRole("button",{name:"Mark dispatched"}).count(),0);
    await page.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/ship-this-order-${name}-${colorScheme}.png` });
    await ship.getByRole("button", { name: "Done" }).click();
    await ship.waitFor({ state: "hidden" });
    assert.equal((await call("GET", "/api/wholesale/orders/" + order.id)).order.status, "Ready");
    assert.deepEqual(errors, []);
  });
}


test('staff can close Royal Mail during its first download and retry a failed download without requesting postage', async t => {
  const context = await browser.newContext(phone);
  t.after(() => context.close());
  const [name, value] = staffCookie.split('=');
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage(), release = Promise.withResolvers(), downloading = Promise.withResolvers();
  let reads = 0, writes = 0, downloads = 0;
  await page.route('**/api/staff-orders/orders/' + order.id + '/shipping', route => {
    if (route.request().method() === 'GET') reads++; else writes++;
    return route.fulfill({ json: eligible() });
  });
  await page.route(/\/orders\/shipping\.js(?:[?#].*)?$/, async route => {
    if (++downloads === 1) {
      downloading.resolve();
      await release.promise;
      return route.abort();
    }
    if (downloads === 2) return route.abort();
    return route.continue();
  });
  await page.goto(server.base + '/orders');
  await page.locator('[data-order-id="' + order.id + '"]').click();
  const open = page.locator('#orderDialog [data-royal-mail]'), dialog = page.locator('#shippingDialog');
  await page.locator('#orderDialog [data-shipping-summary-copy]').getByText('Ready for a Royal Mail label', { exact: true }).waitFor();
  const summaryReads = reads;
  try {
    await open.click();
    await downloading.promise;
    await dialog.getByRole('button', { name: 'Close Royal Mail' }).click();
  } finally { release.resolve(); }
  await page.waitForFunction(() => !document.querySelector('#shippingDialog').open);
  await page.waitForFunction(() => !document.querySelector('script[src*="/orders/shipping.js"]:not(template script)'));
  assert.equal(reads, summaryReads, 'a cancelled download must not read the shipment');
  await open.click();
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await dialog.getByRole('spinbutton', { name: 'Packed parcel weight (grams)' }).waitFor();
  assert.equal(reads, summaryReads + 1);
  assert.equal(writes, 0);
});

// Parcelforce books a box plan as one consignment (the owner's request, 30 Nov 2026): one review and one request for
// every box, then one download of all the labels; the boxes themselves offer no booking or label of their own.
for (const [device, options] of [["phone", { ...phone, colorScheme: "light" }], ["iPad", { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true, colorScheme: "dark" }]]) {
  test("staff book every box as one Parcelforce consignment on " + device, async t => {
    const base = { ...eligible(), multiBox: true, canCreate: false, boxCount: 2, boxesReadyForHandover: 0, bookingService: "NDA",
      scanDispatch: { state: "preparing", confirmed: 0, total: 2, parcels: [{ number: 1, state: "preparing" }, { number: 2, state: "preparing" }] } };
    const box = (number, shipment) => ({ number, weightGrams: number === 1 ? 18800 : 19800, contents: [], canCreate: false, canDownloadLabel: false,
      shipment, ...(shipment ? { inConsignment: true } : {}) });
    let booked = false, requests = 0, downloads = 0;
    const plan = () => ({ ...base, planVersion: "plan-1", canChangePlan: !booked, bookAsConsignment: true,
      boxes: [1, 2].map(n => box(n, booked ? { state: "labelled", orderId: 701, trackingNumber: "PK00000701" + n + "GB" } : null)),
      consignment: { reference: order.id + "-C2", boxCount: 2, weightGrams: 38600, canCreate: !booked, canDownloadLabel: booked,
        shipment: booked ? { state: "labelled", orderId: 701, weightGrams: 38600 } : null } });
    const { page, dialog } = await staffPage(t, options, async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/boxes/all/preflight")) return route.fulfill({ json: { ready: true, issues: [], billingSource: "delivery", billingRevision: 0 } });
      if (url.pathname.endsWith("/boxes/all/book")) {
        const body = route.request().postDataJSON();
        assert.equal(body.weightGrams, 38600);
        assert.equal(body.planVersion, "plan-1");
        requests++; booked = true;
        return route.fulfill({ status: 201, json: plan() });
      }
      if (url.pathname.endsWith("/boxes/all/label")) { downloads++; return route.fulfill({ body: "%PDF-1.7\n%%EOF\n", headers: { "content-type": "application/pdf" } }); }
      if (url.pathname.endsWith("/boxes")) return route.fulfill({ json: plan() });
      assert.ok(!/\/boxes\/[0-9]/.test(url.pathname), "no box is booked or labelled on its own");
      return route.fulfill({ json: base });
    });
    await dialog.getByRole("button", { name: "Manage boxes" }).click();
    const all = dialog.getByRole("region", { name: "All 2 boxes · one Parcelforce consignment" });
    await all.waitFor();
    assert.equal(await dialog.getByRole("button", { name: /^Confirm box/ }).count(), 0);
    // The same Confirm button sits under the boxes too; it goes once the review opens.
    assert.equal(await dialog.getByRole("button", { name: "Confirm all 2 boxes" }).count(), 2);
    await all.getByRole("button", { name: "Confirm all 2 boxes" }).click();
    await all.getByText("18,800 g + 19,800 g = 38,600 g").waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Confirm all 2 boxes" }).count(), 0);
    await all.getByText(/one Parcelforce consignment for all 2 boxes/).waitFor();
    const request = all.getByRole("button", { name: "Buy labels for all 2 boxes" });
    await page.waitForFunction(el => !el.disabled, await request.elementHandle());
    await request.click();
    const download = all.getByRole("button", { name: "Download labels for all 2 boxes" });
    await download.waitFor();
    assert.equal(requests, 1);
    assert.equal(await dialog.getByText("Booked in the consignment with the other boxes.").count(), 2);
    assert.equal(await dialog.getByRole("button", { name: /^(Download label for|Check) box/ }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: `${process.env.SHOT_DIR || "/tmp"}/royal-mail-consignment-${device}.png`, fullPage: true });
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    assert.match(file.suggestedFilename(), /All-boxes\.pdf$/);
    assert.equal(downloads, 1);
  });
}
