import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";

// "Dispatched by" on a dispatched order (the owner's request, 16 Dec 2026), on the staff orders page and in Admin,
// phone and iPad, light and dark.
let server, browser, admin, customer, order;
async function call(method, path, data) {
  const response = await fetch(server.base + path, { method, headers: { "content-type": "application/json", ...(admin ? { cookie: admin } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  const text = await response.text();
  assert.ok(response.ok, path + ": " + text);
  const session = response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value));
  return { body: JSON.parse(text), cookie: session?.split(";")[0] };
}
before(async () => {
  server = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  admin = (await call("POST", "/api/auth/setup", { name: "Casey Evans", username: "owner", password: "owner-password", code: SETUP_CODE })).cookie;
  customer = (await call("POST", "/api/admin/wholesale/customers", { business: "Dispatch Café", status: "Active", contact: "Sam", email: "sam@dispatch.example",
    address: "2 Dispatch Road, Norwich", postcode: "NR2 2SS" })).body.customer;
  order = (await call("POST", "/api/staff-orders/orders", { requestId: crypto.randomUUID(), customerId: customer.id, source: "Email",
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2 }], delivery: "Roastery collection" })).body.order;
  for (const status of ["Preparing", "Ready", "Dispatched"]) order = (await call("PATCH", "/api/staff-orders/orders/" + order.id, { ifVersion: order.version, status, note: "", trackingUrl: "" })).body.order;
  assert.equal(order.dispatchedBy, "Casey Evans");
});
after(async () => { await browser?.close(); await server?.stop(); });

async function open(width, height, dark) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 700, hasTouch: true, reducedMotion: "reduce", colorScheme: dark ? "dark" : "light" });
  const [name, value] = admin.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(12000);
  return { context, page, errors };
}
const shot = (page, name) => process.env.WHOLESALE_SCREENSHOT_DIR ? page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/${name}.png` }) : null;

for (const [screen, width, height, dark] of [["phone", 390, 844, true], ["phone", 320, 700, false], ["iPad", 820, 1180, false], ["iPad", 1180, 820, true]]) {
  test(`staff orders page shows who dispatched it on ${screen} ${width}px`, async () => {
    const { context, page, errors } = await open(width, height, dark);
    try {
      await page.goto(server.base + "/orders#" + order.id);
      const row = page.locator("#orderDetail .details").getByText(/Casey Evans · /);
      await row.waitFor();
      assert.match(await page.locator("#orderDetail .details").innerText(), /Dispatched by\s+Casey Evans · \d/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await row.scrollIntoViewIfNeeded(); await shot(page, `dispatched-by-staff-${width}-${dark ? "dark" : "light"}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
  test(`Admin shows who dispatched it on ${screen} ${width}px`, async () => {
    const { context, page, errors } = await open(width, height, dark);
    try {
      await page.goto(server.base + "/admin#wholesale");
      await selectWholesaleSection(page, "orders");
      const status = page.locator("#wOrderStatus");
      if (await status.isVisible()) await status.selectOption("Dispatched");
      else await page.getByRole("button", { name: "History", exact: true }).or(page.getByRole("tab", { name: "History", exact: true })).first().click();
      await page.getByRole("button", { name: /Dispatch Café/ }).first().click();
      const shown = page.locator("[data-dispatched-by]:visible").first();
      await shown.waitFor();
      assert.match(await shown.innerText(), /Casey Evans · \d/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await shown.scrollIntoViewIfNeeded(); await shot(page, `dispatched-by-admin-${width}-${dark ? "dark" : "light"}`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
