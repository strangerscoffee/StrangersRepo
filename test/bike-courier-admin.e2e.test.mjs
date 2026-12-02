import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";

let server, browser, adminCookie;
const base = "/api/admin/wholesale/bike-courier";

async function api(method, path, body, cookie = adminCookie) {
  const response = await fetch(server.base + path, {
    method, headers: { "content-type": "application/json", ...(cookie ? {cookie} : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, method + " " + path + " " + response.status + (response.ok ? "" : " " + await response.text()));
  return {data: await response.json(), cookie: response.headers.getSetCookie().find(v => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v))?.split(";")[0]};
}
before(async () => {
  server = await startServer({writeLimit: 1000});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  adminCookie = (await api("POST", "/api/auth/setup", {name: "Preview Owner", username: "owner", password: "owner-test-pass", code: SETUP_CODE})).cookie;
});
after(async () => { await browser?.close(); await server?.stop(); });

for (const [screen, width, height] of [["phone",390,844], ["desktop",1440,900]]) {
  test("Admin bike settings, customer routing and packed order on " + screen, async () => {
    const context = await browser.newContext({viewport:{width,height}, isMobile:screen === "phone", hasTouch:screen === "phone", colorScheme:screen === "phone" ? "dark" : "light"});
    const [name,value] = adminCookie.split("=");
    await context.addCookies([{name,value,url:server.base}]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(9000);
    try {
      await page.goto(server.base + "/admin#wholesale");
      await selectWholesaleSection(page, "bike-courier");
      assert.ok(await page.getByRole("button", {name:"Connect WhatsApp"}).isDisabled());
      await page.getByRole("button", {name:"Edit settings"}).click();
      const form = page.locator(".w-bike-form");
      await form.getByLabel("Courier WhatsApp number").fill("+447700900123");
      await form.getByRole("checkbox").check();
      await form.getByRole("button", {name:"Save settings"}).click();
      await form.waitFor({state:"detached"});
      assert.equal((await api("GET", base)).data.courierNumber, "+447700900123");
      await page.getByRole("button", {name:"Edit settings"}).click();
      await form.getByLabel("Courier WhatsApp number").fill("+447700900124");
      assert.equal(await form.getByRole("checkbox").isChecked(), false);
      await form.getByRole("button", {name:"Cancel"}).click();

      // Preview a connected, opted-in, fictional sender without contacting a provider.
      const settings = {...(await api("GET", base)).data, configured:true, connected:true, ready:true, sender:"+44 1632 960 176", templatesVerified:true};
      let verifications = 0;
      await page.route(url => url.pathname.startsWith(base), async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === base + "/verify") verifications++;
        const json = path === base + "/connect"
          ? {url:server.base + "/admin?bike_connection=cancelled#wholesale/bike-courier"}
          : path === base + "/notifications" ? {notifications:[{
          orderId:"WS-DEMO-1042", kind:"ready", status:"accepted", updatedAt:Date.UTC(2026,11,2,9,45),
        }]} : settings;
        await route.fulfill({json});
      });
      await page.getByRole("button", {name:"Refresh", exact:true}).click();
      await page.getByText("Accepted by WhatsApp", {exact:true}).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.WHOLESALE_SCREENSHOT_DIR) {
        await page.locator("#toast").waitFor({state:"hidden"});
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({path:process.env.WHOLESALE_SCREENSHOT_DIR + "/bike-setup-" + screen + ".png", animations:"disabled"});
      }
      await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === base + "/verify"),
        page.getByRole("button", {name:"Verify templates"}).click(),
      ]);
      assert.equal(verifications, 1);
      await page.getByText("Templates verified.", {exact:true}).waitFor();
      await page.getByRole("button", {name:"Reconnect",exact:true}).click();
      await page.getByRole("status").filter({hasText:"WhatsApp connection cancelled."}).waitFor();
      assert.equal(new URL(page.url()).searchParams.has("bike_connection"), false);
      await page.unrouteAll({behavior:"wait"});

      const business = "Orchard House " + screen;
      const customer = (await api("POST", "/api/admin/wholesale/customers", {
        business, address:"5 Orchard Close", postcode:"NR1 1AA", email:"orders@orchard.example", status:"Active",
      })).data.customer;
      await selectWholesaleSection(page, "customers");
      await page.locator('[data-act="wh-customer"][data-id="' + customer.id + '"]').click();
      await page.getByRole("checkbox", {name:"Local bike delivery",exact:true}).check();
      await page.getByRole("button", {name:"Save customer",exact:true}).click();
      await page.locator("#wCustomerForm").waitFor({state:"detached"});
      assert.ok((await api("GET", "/api/admin/wholesale")).data.customers.find(c => c.id === customer.id).localBikeDelivery);
      const username = "orchard." + screen;
      const account = (await api("POST", "/api/admin/wholesale/customers/" + customer.id + "/account", {username})).data;
      const buyer = (await api("POST", "/api/wholesale/auth/change-password", {username, password:account.temporaryPassword, newPassword:"orchard-own-password"}, "")).cookie;
      const session = (await api("GET", "/api/wholesale/session", undefined, buyer)).data;
      const order = (await api("POST", "/api/wholesale/orders", {requestId:crypto.randomUUID(), lines:[{productId:"brazil", pack:"kilo", grind:"beans", quantity:2, price:1800}], delivery:"Delivery", customerVersion:session.customer.version}, buyer)).data.order;
      assert.equal(order.delivery, "Local bike delivery");
      await selectWholesaleSection(page, "orders");
      await page.locator('[data-act="wh-order"][data-id="' + order.id + '"]').click();
      if (screen === "desktop") await page.getByRole("button", {name:"Open order",exact:true}).click();
      const sheet = page.locator(".w-order-sheet");
      assert.equal(await sheet.getByText("Delivery address at checkout").isVisible(), true);
      assert.equal(await sheet.locator('#wStatus option[value="Dispatched"], #wStatus option:text-is("Dispatched")').count(),0);
      await sheet.getByLabel("Order status").selectOption({label:"Ready"});
      await sheet.getByLabel("Number of boxes").fill("2");
      await sheet.getByLabel("Packed weight (kg)").fill("2.125");
      await sheet.getByRole("button", {name:"Save order",exact:true}).click();
      await sheet.waitFor({state:"detached"});
      assert.deepEqual((await api("GET", "/api/admin/wholesale")).data.orders.find(o => o.id === order.id).bikeParcel, {boxes:2, weightGrams:2125});
      await page.locator('[data-act="wh-order"][data-id="' + order.id + '"]').click();
      if (screen === "desktop") {
        await page.locator('[data-act="wh-pack"][data-id="' + order.id + '"]').click();
      } else {
        await sheet.getByRole("button", {name:"Review dispatch"}).click();
      }
      await page.getByRole("button", {name:"Review bike dispatch"}).click();
      const dispatch = page.locator("#wDispatchOrderForm");
      assert.ok(await dispatch.getByText("2 boxes · 2.125 kg").isVisible());
      assert.equal(await dispatch.locator("#wDispatchTracking").count(), 0);
      await dispatch.getByRole("button", {name:"Confirm dispatch"}).click();
      await dispatch.waitFor({state:"detached"});
      const saved = (await api("GET", "/api/admin/wholesale")).data.orders.find(o => o.id === order.id);
      assert.equal(saved.status, "Dispatched");
      assert.deepEqual(saved.bikeParcel, {boxes:2, weightGrams:2125});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(errors, []);
    } catch (e) {
      console.error("Admin preview", page.url(), errors, (await page.locator("body").innerText()).slice(0,1000));
      throw e;
    } finally { await context.close(); }
  });
}
