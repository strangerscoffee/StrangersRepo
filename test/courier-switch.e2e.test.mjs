import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";

// Switching one order between Royal Mail and the bike courier (the owner's request, 10 Dec 2026).
let server, browser, admin, customer;
async function call(method, path, data) {
  const response = await fetch(server.base + path, { method, headers: { "content-type": "application/json", ...(admin ? { cookie: admin } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const text = await response.text();
  assert.ok(response.ok, path + ": " + text);
  const session = response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value));
  return { body: JSON.parse(text), cookie: session?.split(";")[0] };
}
const place = async (delivery = "Delivery") => (await call("POST", "/api/staff-orders/orders", { requestId: crypto.randomUUID(), customerId: customer.id, source: "Email",
  lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2 }], delivery })).body.order;

before(async () => {
  server = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  admin = (await call("POST", "/api/auth/setup", { name: "Casey Evans", username: "owner", password: "owner-password", code: SETUP_CODE })).cookie;
  customer = (await call("POST", "/api/admin/wholesale/customers", { business: "Switch Café", status: "Active", contact: "Sam", email: "sam@switch.example",
    address: "2 Switch Road, Norwich", postcode: "NR2 2SS" })).body.customer;
});
after(async () => { await browser?.close(); await server?.stop(); });

async function open(width, height, dark) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 700, hasTouch: true, reducedMotion: "reduce", colorScheme: dark ? "dark" : "light" });
  const [name, value] = admin.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(9000);
  return { context, page, errors };
}

for (const [screen, width, height, dark] of [["phone", 390, 844, true], ["iPad", 820, 1180, false]]) {
  test("staff switch an order to the bike courier and back on " + screen, async () => {
    const order = await place();
    const { context, page, errors } = await open(width, height, dark);
    try {
      await page.goto(server.base + "/orders#" + order.id);
      const detail = page.locator("#orderDetail");
      const switcher = detail.locator(".courier-switch");
      await switcher.getByText("Royal Mail", { exact: true }).waitFor();
      await switcher.getByRole("button", { name: "Send by bike courier instead" }).click();
      await page.getByRole("button", { name: "Send by bike courier", exact: true }).click();
      await switcher.getByText("Bike courier", { exact: true }).waitFor();
      await detail.getByRole("heading", { name: "Local bike delivery" }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await switcher.getByRole("button", { name: "Send by Royal Mail instead" }).click();
      await page.getByText("The bike courier won't be told about this order.").waitFor();
      await page.getByRole("button", { name: "Send by Royal Mail", exact: true }).click();
      await switcher.getByText("Royal Mail", { exact: true }).waitFor();
      const saved = (await call("GET", "/api/staff-orders/orders/" + order.id)).body.order;
      assert.equal(saved.delivery, "Delivery");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("a Ready order switched to bike asks for its boxes and weight", async () => {
  let order = await place();
  for (const status of ["Preparing", "Ready"]) order = (await call("PATCH", "/api/staff-orders/orders/" + order.id, { ifVersion: order.version, status, note: "", trackingUrl: "" })).body.order;
  const { context, page, errors } = await open(390, 844, false);
  try {
    await page.goto(server.base + "/orders#" + order.id);
    await page.locator("#orderDetail .courier-switch").getByRole("button", { name: "Send by bike courier instead" }).click();
    const dialog = page.locator(".courier-parcel-dialog");
    await dialog.getByRole("heading", { name: "Send by bike courier" }).waitFor();
    await dialog.getByLabel("Number of boxes").fill("1");
    await dialog.getByLabel("Packed weight (kg)").fill("1");
    await dialog.getByRole("button", { name: "Tell the courier" }).click();
    await dialog.getByText(/packed weight of at least 2 kg/).waitFor();
    await dialog.getByLabel("Packed weight (kg)").fill("2.6");
    await dialog.getByRole("button", { name: "Tell the courier" }).click();
    await page.locator("#orderDetail .courier-switch").getByText("Bike courier", { exact: true }).waitFor();
    const saved = (await call("GET", "/api/staff-orders/orders/" + order.id)).body.order;
    assert.deepEqual(saved.bikeParcel, { boxes: 1, weightGrams: 2600 });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Admin switches an order from its order sheet", async () => {
  const order = await place();
  const { context, page, errors } = await open(1280, 900, true);
  try {
    await page.goto(server.base + "/admin#wholesale");
    await selectWholesaleSection(page, "orders");
    await page.getByRole("button", { name: new RegExp("Switch Café") }).first().click();
    const sheet = page.locator("#sheet .w-order-sheet");
    const switcher = sheet.locator(".w-courier-switch");
    await switcher.getByText("Royal Mail", { exact: true }).waitFor();
    await switcher.getByRole("button", { name: "Send by bike courier instead" }).click();
    await page.getByRole("button", { name: "Send by bike courier", exact: true }).click();
    await page.locator("#sheet .w-courier-switch").getByText("Bike courier", { exact: true }).waitFor();
    assert.equal((await call("GET", "/api/staff-orders/orders/" + order.id)).body.order.delivery, "Local bike delivery");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
