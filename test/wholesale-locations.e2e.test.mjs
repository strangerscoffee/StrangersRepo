import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";
import { openWholesaleBasket, openWholesaleOrders, openWholesaleAccount } from './wholesale-ui-helpers.mjs';
// Customer location drafts/defaults and immutable delivery snapshots across the native admin editor.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sfbb_session=[\w-]/.test(value)) || "").split(";")[0];
async function api(method, path, body, cookie = ADMIN) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return { response, body: result };
}
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  const setup = await api("POST", "/api/auth/setup", { name: "Locations Admin", username: "owner", password: "locations-owner-password", code: SETUP_CODE }, null);
  ADMIN = cookieOf(setup.response);
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await srv?.stop(); });
async function screenshot(page, name) {
  if (!process.env.WHOLESALE_SCREENSHOT_DIR) return;
  await mkdir(process.env.WHOLESALE_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/${name}.png` });
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const layouts = [
  ["phone", { width: 393, height: 852 }],
  ["iPad", { width: 1180, height: 820 }],
  ["desktop", { width: 1440, height: 900 }],
];
for (const [device, viewport] of layouts) for (const color of ["light", "dark"]) {
  test(`wholesale locations ${device} ${color}: customer drafts/defaults, selected checkout snapshot and admin edits`, { timeout: 150000 }, async () => {
    const username = `locations.${device.toLowerCase()}.${color}`, business = `${device} ${color} Location Coffee`;
    const customer = (await api("POST", "/api/admin/wholesale/customers", { business, contact: "Coffee Buyer", email: `${username}@example.test`, status: "Active", paymentTerms: "net-30", note: "Private account note" })).body.customer;
    const account = (await api("POST", `/api/admin/wholesale/customers/${customer.id}/account`, { username })).body;
    const password = username + "-password";
    await api("POST", "/api/wholesale/auth/change-password", { username, password: account.temporaryPassword, newPassword: password }, null);
    const options = { viewport, colorScheme: color, hasTouch: device !== "desktop", isMobile: device === "phone" };
    const customerContext = await browser.newContext(options), adminContext = await browser.newContext(options);
    const [cookieName, cookieValue] = ADMIN.split("=");
    await adminContext.addCookies([{ name: cookieName, value: cookieValue, url: srv.base }]);
    try {
      const page = await customerContext.newPage(), admin = await adminContext.newPage(), errors = [];
      for (const current of [page, admin]) current.on("pageerror", (error) => errors.push(error.message));
      const profile = () => page.evaluate(() => fetch("/api/wholesale/session").then((response) => response.json()).then((result) => result.customer));
      async function customerLocation(values) {
        await page.locator("#location-dialog").waitFor();
        for (const [field, value] of Object.entries(values)) await page.locator(`#location-form [name="${field}"]`).fill(value);
        await page.locator("#save-location").click();
        await page.locator("#location-dialog").waitFor({ state: "hidden" });
        await page.locator("#account-save-note.saved").waitFor();
      }
      async function saveCustomer() {
        await page.locator('#save-account').click();
        await page.locator("#account-dialog").waitFor({ state: "hidden" });
        return profile();
      }
      async function openAdminCustomer() {
        await selectWholesaleSection(admin, "customers");
        await admin.locator(`[data-act="wh-customer"][data-id="${customer.id}"]`).click();
        await admin.locator("#wCustomerForm").waitFor();
      }
      async function adminLocation(values) {
        await admin.locator("#wLocationForm").waitFor();
        for (const [field, value] of Object.entries(values)) await admin.locator("#wLocation" + field).fill(value);
        await admin.locator('#wLocationForm button[type="submit"]').click();
        await admin.locator("#wCustomerForm").waitFor();
      }
      async function saveAdmin() {
        await admin.locator('#wCustomerForm button[type="submit"]').click();
        await admin.locator("#scrim").waitFor({ state: "hidden" });
        return profile();
      }

      await page.goto(srv.base + "/wholesale/signin");
      await page.locator("#username").fill(username); await page.locator("#password").fill(password);
      await page.locator("#login-submit").click(); await page.waitForURL(/\/wholesale\/$/);
      await page.locator("#products article").first().waitFor();
      await openWholesaleAccount(page); await page.locator("#account-dialog").waitFor();
      assert.equal(await page.locator("#account-business").textContent(), business);
      assert.equal(await page.locator('#account-form input[name="business"]:not([readonly]):not([hidden])').count(), 0);
      assert.equal(await page.locator('[data-location-remove="primary"]').count(), 0, "the primary delivery location cannot be removed");
      await page.locator('[data-location-edit="primary"]').click();
      await customerLocation({ name: "Main café", contact: "Main Manager", phone: "01603 111111", address: "10 Dove Street\nNorwich", postcode: "NR2 1DE", deliveryNotes: "Front counter" });
      await page.locator("#add-location").click();
      await customerLocation({ name: "Riverside café", contact: "Riverside Manager", phone: "01603 222222", address: "20 Riverside Road\nNorwich", postcode: "NR1 2AB", deliveryNotes: "Use loading door" });
      assert.equal((await profile()).locations.length, 2, "each location is saved as soon as its window is");
      let current = await saveCustomer();
      assert.equal(current.business, business); assert.equal(current.locations.length, 2);
      let riverside = current.locations.find((location) => location.name === "Riverside café");
      assert.ok(uuid.test(riverside.id), "new delivery locations receive a persisted server UUID");
      assert.equal(current.locations[0].id, "primary");
      await openWholesaleAccount(page);
      await page.locator(`[data-location-edit="${riverside.id}"]`).click();
      await customerLocation({ address: "22 Riverside Road\nNorwich", deliveryNotes: "Ring the side bell" });
      // A native blur/change must not replace the target between pointerdown and click.
      // Locator.click may retry a detached button and conceal a lost real-world gesture.
      const phone = page.locator('#account-form [name="phone"]');
      await phone.fill("01603 111112");
      const makeDefault = page.locator(`[data-location-default="${riverside.id}"]`);
      await makeDefault.scrollIntoViewIfNeeded();
      const defaultBounds = await makeDefault.boundingBox();
      assert.ok(defaultBounds);
      await page.mouse.click(defaultBounds.x + defaultBounds.width / 2, defaultBounds.y + defaultBounds.height / 2);
      await page.locator(`[data-account-location="${riverside.id}"] .location-default`).waitFor();
      await phone.fill("01603 111111");
      await page.locator("#account-locations").scrollIntoViewIfNeeded();
      await screenshot(page, `locations-account-${device}-${color}`);
      current = await saveCustomer(); riverside = current.locations.find((location) => location.id === riverside.id);
      assert.equal(current.defaultLocationId, riverside.id); assert.equal(riverside.address, "22 Riverside Road\nNorwich");
      assert.equal(current.address, "10 Dove Street\nNorwich", "changing the default does not overwrite the primary location");

      const card = page.locator('article[data-product="brazil"]');
      await card.locator('button[type="submit"]').click();
      await openWholesaleBasket(page); await page.locator("#review-order").click(); await page.locator("#review-dialog").waitFor();
      assert.equal(await page.locator("#review-business").textContent(), business);
      assert.equal(await page.locator('#review-form [name="locationId"]').inputValue(), riverside.id, "checkout starts at the saved default location");
      assert.match(await page.locator("#delivery-summary").textContent(), /22 Riverside Road/);
      await page.locator("#review-location").click(); await page.locator("#location-choice-dialog").waitFor();
      await page.locator('[name="location-choice"][value="primary"]').check();
      await page.locator("#location-choice-dialog .close-button").click();
      assert.equal(await page.locator('#review-form [name="locationId"]').inputValue(), riverside.id, "cancelling the location sheet preserves the reviewed choice");
      await page.locator("#review-location").click();
      await page.locator('[name="location-choice"][value="primary"]').check();
      await screenshot(page, `locations-checkout-choice-${device}-${color}`);
      await page.locator("#confirm-location").click();
      assert.equal(await page.locator('#review-form [name="locationId"]').inputValue(), "primary");
      assert.match(await page.locator("#delivery-summary").textContent(), /10 Dove Street/);
      await page.locator('#review-form [name="reference"]').fill(username);
      await page.locator("#submit-preview-order").click(); await page.locator("#preview-complete").waitFor();
      let order = (await api("GET", "/api/admin/wholesale")).body.orders.find((row) => row.reference === username);
      assert.ok(order); assert.equal(order.locationId, "primary"); assert.equal(order.locationSnapshot.name, "Main café");
      assert.equal(order.locationSnapshot.address, "10 Dove Street\nNorwich"); assert.equal(order.customerSnapshot.address, order.locationSnapshot.address);
      assert.equal(order.customerSnapshot.contact, "Main Manager"); assert.equal(order.deliveryNotes, "Front counter");
      assert.equal(Object.hasOwn(order.customerSnapshot, "locations"), false, "an order snapshots only its selected location");
      assert.equal((await profile()).defaultLocationId, riverside.id, "a checkout choice does not change the saved default");
      await page.locator("#preview-complete [data-close]").click();

      await admin.goto(srv.base + "/admin#wholesale"); await openAdminCustomer();
      assert.equal(await admin.locator("#wDefaultLocation").inputValue(), riverside.id);
      await admin.locator('#wLocations [data-sheet="location-edit"][data-index="0"]').click();
      assert.equal(await admin.locator("#wLocationName").inputValue(), "Main café");
      await screenshot(admin, `locations-admin-editor-${device}-${color}`);
      await adminLocation({ Address: "11 Dove Street\nNorwich", Contact: "Updated Main Manager", Notes: "New instructions for future orders" });
      await admin.locator('[data-sheet="location-add"]').click();
      await adminLocation({ Name: "Airport kiosk", Contact: "Airport Manager", Phone: "01603 333333", Address: "3 Airport Road\nNorwich", Postcode: "NR6 1AA", Notes: "Reception desk" });
      current = await saveAdmin();
      const airport = current.locations.find((location) => location.name === "Airport kiosk");
      assert.ok(uuid.test(airport.id)); assert.equal(current.locations.length, 3);
      await openAdminCustomer();
      await admin.locator('[data-sheet="customer-choice"][data-choice="wDefaultLocation"]').click();
      await admin.locator(`#wCustomerChoice [data-sheet="customer-choice-apply"][data-value="${airport.id}"]`).click();
      await admin.locator('#wCustomerForm').waitFor();
      const riversideIndex = current.locations.findIndex((location) => location.id === riverside.id);
      await admin.locator(`#wLocations [data-sheet="location-edit"][data-index="${riversideIndex}"]`).click();
      await admin.locator('[data-sheet="location-remove"]').click();
      await admin.locator('[data-sheet="location-remove-confirm"]').click();
      await admin.locator("#wCustomerForm").waitFor();
      current = await saveAdmin();
      assert.equal(current.defaultLocationId, airport.id); assert.equal(current.locations.length, 2);
      assert.equal(current.locations.some((location) => location.id === riverside.id), false);
      assert.equal(current.address, "11 Dove Street\nNorwich");
      order = (await api("GET", "/api/admin/wholesale")).body.orders.find((row) => row.reference === username);
      assert.equal(order.locationSnapshot.address, "10 Dove Street\nNorwich", "later location edits do not rewrite the saved delivery agreement");
      assert.equal(order.locationSnapshot.contact, "Main Manager");
      await selectWholesaleSection(admin, "orders");
      await admin.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
      if (device === "desktop") {
        const preview = admin.locator("#wOrderPreview");
        assert.match(await preview.locator(".w-preview-destination").textContent(), /Main café/);
        await preview.locator(`[data-act="wh-edit-preview"][data-id="${order.id}"]`).click();
      }
      assert.match(await admin.locator("#sheet").textContent(), /Main café/);
      assert.match(await admin.locator("#sheet").textContent(), /10 Dove Street/);
      await openWholesaleOrders(page); await page.locator(`[data-history-order="${order.id}"]`).waitFor();
      const historyCard = page.locator(`[data-history-order="${order.id}"]`);
      assert.match(await historyCard.locator(".history-summary").first().textContent(), /Main café/);
      await historyCard.locator("summary").click();
      const details = await page.locator(`[data-history-order="${order.id}"] .history-details`).textContent();
      assert.match(details, /Main café/); assert.match(details, /10 Dove Street/); assert.doesNotMatch(details, /11 Dove Street|Airport kiosk/);
      await screenshot(page, `locations-saved-history-${device}-${color}`);
      for (const currentPage of [page, admin]) assert.ok(await currentPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "customer/admin location flows fit the viewport");
      assert.deepEqual(errors, []);
    } finally { await customerContext.close(); await adminContext.close(); }
  });
}

for (const [device, viewport] of layouts.filter(([device]) => device !== "iPad")) {
  test(`wholesale locations ${device}: recover concurrent buyer account changes and lost replies`, { timeout: 90000 }, async () => {
    const username = `locations.conflict.${device}`, password = `${username}-password`;
    const customer = (await api("POST", "/api/admin/wholesale/customers", {
      business: `Shared Account ${device}`, email: "original@example.test", status: "Active",
      locations: [
        { id: "primary", name: "Main location", contact: "Original Buyer", address: "10 Dove Street", postcode: "NR2 1DE" },
        { name: "Riverside café", address: "20 Riverside Road", postcode: "NR1 2AB" },
      ],
    })).body.customer;
    const invitation = (await api("POST", `/api/admin/wholesale/customers/${customer.id}/account`, { username })).body;
    await api("POST", "/api/wholesale/auth/change-password", { username, password: invitation.temporaryPassword, newPassword: password }, null);

    const context = await browser.newContext({ viewport, hasTouch: device === "phone", isMobile: device === "phone" });
    const account = tab => tab.getByRole("dialog", { name: "Business details" });
    const saveButton = tab => account(tab).getByRole("button", { name: "Save details", exact: true });
    const locationRow = (tab, name) => account(tab).getByRole("article").filter({ hasText: name });
    const accountWrite = response => response.url().endsWith("/api/wholesale/account") && response.request().method() === "PUT";
    async function openAccount(tab) {
      await openWholesaleAccount(tab);
      await account(tab).waitFor();
    }
    async function writes(tab, action) {
      const [response] = await Promise.all([tab.waitForResponse(accountWrite), action()]);
      assert.equal(response.status(), 200, "the change is saved");
    }
    async function closeAccount(tab) {
      await saveButton(tab).click();
      await account(tab).waitFor({ state: "hidden" });
    }
    async function saveAccount(tab) {
      await writes(tab, () => saveButton(tab).click());
      await account(tab).waitFor({ state: "hidden" });
    }
    async function addLocation(tab, name, address, postcode) {
      await account(tab).getByRole("button", { name: "Add location" }).click();
      const editor = tab.locator("#location-dialog");
      await editor.getByLabel("Location name").fill(name);
      await editor.getByLabel("Delivery address").fill(address);
      await editor.getByLabel("Postcode").fill(postcode);
      await editor.getByRole("button", { name: "Save location" }).click();
    }
    async function removeLocation(tab, name) {
      await locationRow(tab, name).getByRole("button", { name: "Remove", exact: true }).click();
      await tab.getByRole("button", { name: "Remove location", exact: true }).click();
    }

    try {
      const editor = await context.newPage();
      const profile = async () => {
        const { status, body } = await editor.evaluate(async () => {
          const response = await fetch("/api/wholesale/session");
          return { status: response.status, body: await response.json() };
        });
        assert.equal(status, 200, body.message);
        return body.customer;
      };
      await editor.goto(srv.base + "/wholesale/signin");
      await editor.locator("#username").fill(username);
      await editor.locator("#password").fill(password);
      await editor.locator("#login-submit").click();
      await editor.waitForURL(/\/wholesale\/$/);
      const otherTab = await context.newPage();
      await otherTab.goto(srv.base + "/wholesale/");
      await openAccount(editor);
      await openAccount(otherTab);

      await account(editor).getByLabel("Contact name", { exact: true }).fill("Draft Buyer");
      await account(otherTab).getByLabel("Order email").fill("dispatch@example.test");
      await writes(otherTab, () => locationRow(otherTab, "Riverside café").getByRole("button", { name: "Make default" }).click());
      await closeAccount(otherTab);
      await writes(editor, () => addLocation(editor, "Market café", "30 Market Place", "NR2 1AA"));
      await closeAccount(editor);
      let saved = await profile();
      assert.equal(saved.contact, "Draft Buyer");
      assert.equal(saved.email, "dispatch@example.test");
      const riverside = saved.locations.find(location => location.name === "Riverside café");
      const market = saved.locations.find(location => location.name === "Market café");
      assert.equal(saved.defaultLocationId, riverside.id, "the other tab's default survives the save");
      assert.equal(market?.address, "30 Market Place", "the locally added location survives the save");

      await openAccount(editor);
      await openAccount(otherTab);
      await account(editor).getByLabel("Order email").fill("my-orders@example.test");
      await account(otherTab).getByLabel("Order email").fill("latest-orders@example.test");
      await locationRow(otherTab, "Riverside café").getByRole("button", { name: "Edit location" }).click();
      const otherLocationEditor = otherTab.locator("#location-dialog");
      await otherLocationEditor.getByLabel("Delivery address").fill("22 Riverside Road");

      // Let the other tab commit after the editor checks its account and before the write reaches the worker.
      await editor.route("**/api/wholesale/account", async route => {
        await writes(otherTab, () => otherLocationEditor.getByRole("button", { name: "Save location" }).click());
        await closeAccount(otherTab);
        await route.continue();
      }, { times: 1 });
      const staleWrite = editor.waitForResponse(accountWrite);
      await removeLocation(editor, "Riverside café");
      assert.equal((await staleWrite).status(), 409);

      const conflicts = editor.locator("#account-conflicts");
      await conflicts.waitFor();
      const emailChoice = conflicts.getByRole("group", { name: "Order email" });
      const locationChoice = conflicts.getByRole("group", { name: "Riverside café location" });
      assert.match(await emailChoice.innerText(), /latest-orders@example\.test/);
      assert.match(await emailChoice.innerText(), /my-orders@example\.test/);
      assert.match(await locationChoice.innerText(), /22 Riverside Road/);
      assert.match(await locationChoice.innerText(), /Remove Riverside café/);
      assert.equal(await conflicts.locator("input:checked").count(), 0, "overlapping edits require the buyer's decision");
      saved = await profile();
      assert.equal(saved.email, "latest-orders@example.test");
      assert.equal(saved.locations.find(location => location.id === riverside.id)?.address, "22 Riverside Road");

      await emailChoice.getByRole("radio", { name: /Use my edit/i }).check();
      await locationChoice.getByRole("radio", { name: /Use saved value/i }).check();
      await saveAccount(editor);
      saved = await profile();
      assert.equal(saved.email, "my-orders@example.test");
      assert.equal(saved.locations.find(location => location.id === riverside.id)?.address, "22 Riverside Road");
      assert.equal(saved.defaultLocationId, riverside.id, "keeping the saved location also keeps it as default");

      await openAccount(editor);
      await account(editor).getByLabel("Contact name", { exact: true }).fill("Updated Buyer");
      // Finish the write on the server, then lose its reply before the browser learns the new location ID.
      await editor.route("**/api/wholesale/account", async route => {
        assert.equal((await route.fetch()).status(), 200);
        await route.abort("failed");
      }, { times: 1 });
      await addLocation(editor, "Station café", "40 Station Road", "NR1 1EF");
      await editor.locator("#account-error").waitFor();
      const station = (await profile()).locations.find(location => location.name === "Station café");
      assert.ok(station?.id, "the first save committed the location despite the lost reply");

      await removeLocation(editor, "Station café");
      await editor.locator("#account-save-note.saved").waitFor();
      await closeAccount(editor);
      saved = await profile();
      assert.equal(saved.contact, "Updated Buyer");
      assert.equal(saved.locations.some(location => location.name === station.name), false, "the successful retry persists the removal");
    } finally {
      await context.close();
    }
  });
}

test("wholesale locations phone: reverting a phone edit supersedes a late account save", { timeout: 90000 }, async () => {
  const username = "locations.late-phone", openingPhone = "01603 111111", draftPhone = "01603 222222";
  const { body: { customer } } = await api("POST", "/api/admin/wholesale/customers", {
    business: "Late Phone Café", contact: "Coffee Buyer", phone: openingPhone, status: "Active",
  });
  const { body: invitation } = await api("POST", `/api/admin/wholesale/customers/${customer.id}/account`, { username });
  const { response } = await api("POST", "/api/wholesale/auth/change-password", {
    username, password: invitation.temporaryPassword, newPassword: `${username}-password`,
  }, null);
  const sessionCookie = response.headers.getSetCookie().find(value => /^sf_wholesale_session=[\w-]/.test(value));
  assert.ok(sessionCookie);
  const [name, value] = sessionCookie.split(";")[0].split("=");
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
  try {
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    const account = page.getByRole("dialog", { name: "Business details" });
    const phone = account.getByLabel("Phone", { exact: true });
    const save = account.getByRole("button", { name: "Save details", exact: true });
    const writes = [];
    page.on("request", request => {
      if (request.method() === "PUT" && request.url().endsWith("/api/wholesale/account")) writes.push(request.postDataJSON());
    });
    await page.goto(srv.base + "/wholesale/");
    await openWholesaleAccount(page);
    assert.equal(await phone.inputValue(), openingPhone);
    await save.click();
    await account.waitFor({ state: "hidden" });
    assert.equal(writes.length, 0, "a true no-op does not write a new account version");

    await openWholesaleAccount(page);
    await phone.fill(draftPhone);
    // Deliver this request to the worker only after the buyer has reverted and saved.
    await page.route("**/api/wholesale/account", route => route.abort("failed"), { times: 1 });
    await save.click();
    await page.locator("#account-error").waitFor();
    const [lateWrite] = writes;
    assert.equal(lateWrite?.phone, draftPhone);

    await phone.fill(openingPhone);
    await save.click();
    await account.waitFor({ state: "hidden" });
    const writesBeforeDelivery = writes.length;
    const lateStatus = await page.evaluate(async body => (await fetch("/api/wholesale/account", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })).status, lateWrite);
    const { body: current } = await api("GET", "/api/wholesale/session", undefined, `${name}=${value}`);
    assert.equal(current.customer.phone, openingPhone, "the late write cannot restore the abandoned phone edit");
    assert.equal(lateStatus, 409);
    assert.equal(writesBeforeDelivery, 2, "the retry orders the reverted edit ahead of the late request");
  } finally {
    await context.close();
  }
});

test("a delayed wholesale password reset leaves the next customer editor in place", async () => {
  const first = (await api("POST", "/api/admin/wholesale/customers", { business: "Sign-in Fixture Coffee", status: "Active" })).body.customer;
  const second = (await api("POST", "/api/admin/wholesale/customers", { business: "Draft Fixture Coffee", status: "Active" })).body.customer;
  await api("POST", `/api/admin/wholesale/customers/${first.id}/account`, { username: "fixture-reset" });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const [name, value] = ADMIN.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  const resetPath = `/api/admin/wholesale/customers/${first.id}/account/reset-password`;
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await page.route(url => url.pathname === resetPath, async route => {
      const response = await route.fetch();
      received.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    });
    await page.goto(srv.base + "/admin#wholesale");
    await selectWholesaleSection(page, "customers");
    await page.locator(`[data-act="wh-customer"][data-id="${first.id}"]`).click();
    await page.getByRole("button", { name: "Save and manage sign-in" }).click();
    await page.getByRole("button", { name: "Reset password and unlock" }).click();
    assert.equal(await received.promise, 200);
    assert.ok(await page.getByLabel("Username", { exact: true }).isDisabled());
    await page.keyboard.press("Escape");
    await page.locator("#scrim").waitFor({ state: "hidden" });
    await page.locator(`[data-act="wh-customer"][data-id="${second.id}"]`).click();
    await page.locator("#wContact").fill("Unsaved draft");
    release.resolve();
    const feedback = page.getByText("Password reset. Reopen wholesale sign-in to generate a new temporary password.", { exact: true });
    await feedback.or(page.locator("#wTemporaryPassword")).waitFor();
    assert.equal(await page.locator("#wTemporaryPassword").count(), 0, "the response belongs to the closed editor");
    assert.equal(await page.locator("#wContact").inputValue(), "Unsaved draft");
    assert.ok(await page.locator("#wContact").evaluate(input => input === document.activeElement));
    await screenshot(page, "admin-wholesale-account-delayed-reset");
  } finally {
    release.resolve();
    await context.close();
  }
});
