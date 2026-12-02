// Replace label (the owner's request, 2 Dec 2026): staff and Admin cancel an out-of-date Royal Mail label from the
// order and are put straight back on the "request a new label" step. Phone and iPad, light and dark; desktop Admin.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let server, browser, adminCookie, staffCookie, order;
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
  const account = await call("POST", "/api/admin/wholesale/customers/" + customer.id + "/account", { username: "replace-cafe" });
  const { cookie: buyerCookie } = await call("POST", "/api/wholesale/auth/change-password", {
    username: "replace-cafe", password: account.temporaryPassword, newPassword: "replace-cafe-password",
  }, null);
  const placed = await call("POST", "/api/wholesale/orders", {
    requestId: crypto.randomUUID(), delivery: "Delivery", customerVersion: customer.version,
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 1, price: 1800 }],
  }, buyerCookie);
  ({ order } = await call("PATCH", "/api/admin/wholesale/orders/" + placed.order.id, {
    ifVersion: placed.order.version, customerId: customer.id, status: "Ready",
  }));
});
after(async () => { await browser?.close(); await server?.stop(); });

const recipient = { name: "Example Packer", line1: "10 Example Road", city: "Norwich", county: "Norfolk", postcode: "NR1 1AA" };
const fresh = () => ({ enabled: true, bookingEnabled: true, bookingConfigured: true, canCreate: true, orderVersion: order.version,
  shipment: null, trackingEnabled: false, eligibility: { eligible: true }, bookingService: "TPS48", bookingVersion: 2, recipient,
  canDownloadLabel: false, canReplaceLabel: false });
// A label made before the customer added bags: out of date, so it can be replaced.
const outOfDate = () => ({ ...fresh(), canCreate: false, canReplaceLabel: true,
  shipment: { state: "labelled", orderId: 10001, weightGrams: 1200, trackingNumber: "AB123456789GB", orderChanged: true } });
const shots = process.env.SHOT_DIR || "/tmp";

const devices = [["phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
  ["ipad", { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true }]];
for (const [name, options] of devices) for (const colorScheme of ["light", "dark"]) {
  test(`staff replace an out-of-date label from the order (${name}, ${colorScheme})`, async t => {
    const context = await browser.newContext({ ...options, colorScheme });
    t.after(() => context.close());
    const [cookieName, value] = staffCookie.split("=");
    await context.addCookies([{ name: cookieName, value, url: server.base }]);
    const page = await context.newPage();
    const errors = []; page.on("pageerror", e => errors.push(e.message));
    let state = outOfDate(), replaced = [];
    await page.route("**/api/staff-orders/orders/" + order.id + "/shipping**", route => {
      if (route.request().url().endsWith("/replace")) {
        replaced.push(route.request().postDataJSON());
        if (replaced.length === 1) return route.fulfill({ status: 409, json: { code: "royal_mail_replace_refused", message: "Royal Mail said: E1: Order has been despatched" } });
        state = fresh();
        return route.fulfill({ json: { replaced: true, cancelled: [10001], tracking: ["AB123456789GB"] } });
      }
      return route.fulfill({ json: state });
    });
    await page.goto(server.base + "/orders");
    await page.locator('[data-order-id="' + order.id + '"]').click();
    await page.locator("#orderDialog").locator("[data-royal-mail]").click();
    const dialog = page.getByRole("dialog", { name: "Royal Mail" });
    await dialog.getByText("Replace the label so it matches the order.").waitFor();
    await dialog.getByRole("button", { name: "Replace label" }).click();
    const panel = dialog.getByRole("group", { name: "Replace the Royal Mail label" });
    assert.match(await panel.innerText(), /charges for a cancelled label/);
    // Both the reason and the tick are needed before anything is sent.
    await panel.getByRole("button", { name: "Cancel old label and replace" }).click();
    await panel.getByRole("alert").filter({ hasText: "Say briefly why" }).waitFor();
    await panel.getByLabel("Why it's being replaced").fill("Customer added two bags");
    await panel.getByRole("button", { name: "Cancel old label and replace" }).click();
    await panel.getByRole("alert").filter({ hasText: "Tick to confirm" }).waitFor();
    assert.equal(replaced.length, 0);
    await panel.getByLabel(/The old label is off the box/).check();
    await panel.getByRole("button", { name: "Cancel old label and replace" }).click();
    await panel.getByRole("alert").filter({ hasText: "Order has been despatched" }).waitFor();
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "nothing spills sideways");
    await page.screenshot({ path: `${shots}/replace-label-staff-${name}-${colorScheme}.png` });
    await panel.getByRole("button", { name: "Cancel old label and replace" }).click();
    await dialog.getByText("Old label cancelled in Click & Drop. Request a new label below.").waitFor();
    await dialog.getByRole("spinbutton", { name: "Packed parcel weight (grams)" }).waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Replace label" }).count(), 0);
    assert.deepEqual(replaced[1], { confirmRemoved: true, reason: "Customer added two bags", ifVersion: order.version });
    assert.deepEqual(errors, []);
  });
}

test("Admin replaces a label from the Royal Mail shipping sheet", async t => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  t.after(() => context.close());
  const [cookieName, value] = adminCookie.split("=");
  await context.addCookies([{ name: cookieName, value, url: server.base }]);
  const page = await context.newPage();
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  let state = { ...outOfDate(), shipment: { ...outOfDate().shipment, orderChanged: false } }, sent = null;
  await page.route("**/api/admin/wholesale/orders/" + order.id + "/shipping**", route => {
    if (route.request().url().endsWith("/replace")) {
      sent = route.request().postDataJSON(); state = fresh();
      return route.fulfill({ json: { replaced: true, cancelled: [10001], tracking: [] } });
    }
    return route.fulfill({ json: state });
  });
  await page.goto(server.base + "/admin#wholesale/orders");
  await page.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
  await page.getByRole("region", { name: "Delivery journey", exact: true }).getByRole("button", { name: /^(Open label|Review postage|Prepare Royal Mail label)$/ }).first().click();
  await page.locator("#sheet").getByRole("button", { name: "Replace label" }).click();
  const panel = page.getByRole("group", { name: "Replace the Royal Mail label" });
  await panel.getByLabel("Why it's being replaced").fill("Wrong weight on the label");
  await panel.getByLabel(/The old label is off the box/).check();
  await page.screenshot({ path: `${shots}/replace-label-admin-desktop.png` });
  await panel.getByRole("button", { name: "Cancel old label and replace" }).click();
  await page.locator('input[name="weightGrams"]').waitFor();
  assert.deepEqual(sent, { confirmRemoved: true, reason: "Wrong weight on the label", ifVersion: order.version });
  assert.deepEqual(errors, []);
});
