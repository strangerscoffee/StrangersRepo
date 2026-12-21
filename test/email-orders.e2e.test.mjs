// The Email orders tab on the staff orders page (src/emailOrders/, public/orders/email-orders.js): a customer's email
// beside its draft, the trial banner, and (after the trial) placing it through "New order for a customer", prefilled,
// which marks the email placed. On a phone and an iPad, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, mock, ADMIN, STAFF, n = 0;
const ADDRESS = "orders@in.example.test";
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
async function mail(subject, coffee) {
  const raw = `From: Lune Buyer <sam@lune.example>\r\nTo: sales@strangerscoffee.com\r\nSubject: ${subject}\r\nMessage-ID: <e2e${++n}.${Date.now()}@lune.example>\r\nContent-Type: text/plain\r\n\r\nMorning! Could we get 3 x 1kg of the ${coffee}, beans please, for delivery.\r\nCheers, Sam\r\n`;
  await fetch(`${srv.base}/cdn-cgi/handler/email?from=sales%40strangerscoffee.com&to=${encodeURIComponent(ADDRESS)}`, { method: "POST", body: raw });
  for (let i = 0; i < 60; i++) {
    const row = srv.sql(`SELECT id,state FROM email_orders WHERE subject='${subject}'`)[0];
    if (row && row.state !== "reading") return row.id;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error("not read");
}
async function setTrial(trial) {
  const s = (await call("GET", "/api/staff-orders/email-orders/settings")).body.settings;
  await call("PUT", "/api/staff-orders/email-orders/settings", { ifVersion: s.version, enabled: true, trial, address: ADDRESS, dailyNeurons: 8000 });
}

before(async () => {
  mock = createServer((rq, rs) => { let body = ""; rq.on("data", d => (body += d)); rq.on("end", () => {
    const coffee = rq.url === "/ai" ? /1kg of the (.+?), beans/.exec(JSON.parse(body).messages.at(-1).content)[1] : "";
    if (rq.url === "/ai") rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ response: { isOrder: true, usual: false, items: [{ coffee, size: "1kg", grind: "beans", quantity: 3 }], delivery: "delivery", location: "", reference: "", notes: "", summary: `3 × 1 kg ${coffee}, beans, for delivery.` }, usage: { prompt_tokens: 800, completion_tokens: 100 } }));
    else rs.writeHead(200).end("ok");
  }); });
  await new Promise(r => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ writeLimit: 4000, vars: { SLACK_TEST_HOOKS: "1", EMAIL_ORDERS_AI_URL: `http://127.0.0.1:${mock.address().port}/ai` } });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  await call("POST", "/api/admin/wholesale/customers", { business: "Lune Café", contact: "Sam Buyer", email: "sam@lune.example", address: "1 Elm Hill", postcode: "NR3 1HN", status: "Active" });
  const staff = (await call("POST", "/api/admin/users", { name: "Sam Packer", username: "packer", role: "staff", password: "temporary-password" })).body.user;
  await call("PUT", `/api/admin/users/${staff.id}/orders-access`, { ifVersion: 0, enabled: true });
  STAFF = (await call("POST", "/api/auth/change", { username: "packer", password: "temporary-password", newPassword: "packer-own-password" }, null)).cookie;
});
after(async () => { await b?.close(); await srv?.stop(); mock?.close(); });

const runs = [];
for (const [name, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["iPad", { width: 1180, height: 820 }, false]]) for (const scheme of ["light", "dark"]) runs.push([name, viewport, isMobile, scheme]);
const coffees = [["Brazil", "brazil", "Brazil Fazenda Bom Jesus Natural"], ["Colombia", "colombia", "Colombia Anserma Natural"], ["Ethiopia", "ethiopia", "Ethiopia Idido Anaerobic Natural"], ["Christmas", "christmas", "Christmas Blend"]];
for (const [i, [name, viewport, isMobile, scheme]] of runs.entries()) {
  const [, coffeeId, title] = coffees[i], said = title;
  test(`email orders on ${name} (${scheme}): the email beside its draft, the trial, then placing it`, async () => {
    await setTrial(true);
    const subject = `Order ${name} ${scheme}`, id = await mail(subject, said);
    const context = await b.newContext({ viewport, isMobile, hasTouch: isMobile, colorScheme: scheme });
    const [cookieName, value] = STAFF.split("=");
    await context.addCookies([{ name: cookieName, value, url: srv.base }]);
    try {
      const page = await context.newPage();
      await page.goto(srv.base + "/orders#email");
      await page.locator(".eo-trial").waitFor();
      const row = page.locator(`[data-email-id="${id}"]`);
      await row.waitFor();
      assert.match(await row.innerText(), /Lune Café/);
      assert.match(await row.innerText(), /Waiting for approval/);
      assert.match(await row.innerText(), i ? /≠ Differs from WS-/ : /Not entered by hand yet/, "the trial compares it with the order entered by hand nearest in time");
      await row.click();
      const dialog = page.locator("#emailDialog");
      await dialog.locator(".eo-body").waitFor();
      assert.match(await dialog.locator(".eo-body").innerText(), new RegExp(`3 x 1kg of the ${said}`));
      assert.ok((await dialog.locator(".eo-lines").innerText()).includes(`3 × ${title}`));
      assert.equal(await dialog.getByRole("button", { name: "Review and place order" }).count(), 0, "not during the trial");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, "nothing wider than the screen");
      // Staff correct the draft here: 4 bags instead of 3, and a second coffee.
      await dialog.getByRole("button", { name: "Edit draft" }).click();
      const editor = dialog.locator(".eo-edit-lines");
      await editor.waitFor();
      assert.doesNotMatch(await dialog.locator(".eo-draft").innerText(), /\bnull\b/);
      await editor.getByRole("spinbutton", { name: "Bags" }).fill("4");
      await dialog.locator("[data-eo-add]").click();
      await editor.locator('[data-line="1"] [data-field="coffee"]').selectOption("colombia" === coffeeId ? "brazil" : "colombia");
      for (const box of await dialog.locator(".eo-edit-line").all()) {
        const r = await box.boundingBox(), d = await dialog.boundingBox();
        assert.ok(r.x >= d.x && r.x + r.width <= d.x + d.width + 1, "each coffee fits inside the window");
      }
      await dialog.locator("[data-eo-save]").click();
      await page.locator("#toast", { hasText: "Draft saved" }).waitFor();
      await dialog.locator(".eo-edited").waitFor();
      assert.ok((await dialog.locator(".eo-lines").innerText()).includes(`4 × ${title}`));
      assert.match(await dialog.locator(".eo-lines").innerText(), /Added by staff/);
      await dialog.getByRole("button", { name: "Close", exact: true }).first().click();

      await setTrial(false);
      await page.reload();
      await row.waitFor();
      await row.click();
      await dialog.getByRole("button", { name: "Review and place order" }).click();
      const order = page.locator("#newOrderDialog");
      await order.locator(".no-from-email").waitFor();
      await order.locator("#noCoffee-1").waitFor();
      assert.equal(await order.locator("#noCoffee-1").inputValue(), coffeeId);
      assert.equal(await order.getByRole("spinbutton", { name: "Bags of coffee 1" }).inputValue(), "4", "the corrected draft");
      await order.locator("#noCoffee-2").waitFor();
      assert.equal(await order.locator("#noDelivery").inputValue(), "Delivery");
      await order.locator("#placeOrder").click();
      await page.locator("#toast", { hasText: "Order placed for Lune Café" }).waitFor();
      const saved = srv.sql(`SELECT state, approved_by, order_id FROM email_orders WHERE id='${id}'`)[0];
      assert.deepEqual([saved.state, saved.approved_by], ["approved", "Sam Packer"]);
      assert.match(saved.order_id, /^WS-/);
    } finally { await context.close(); }
  });
}

test("admins change the settings on the same tab: switches, receiving address, AI limit and approved senders", async () => {
  const context = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const [cookieName, value] = ADMIN.split("=");
  await context.addCookies([{ name: cookieName, value, url: srv.base }]);
  try {
    const page = await context.newPage();
    await page.goto(srv.base + "/orders#email");
    await page.getByRole("button", { name: "Settings" }).click();
    const dialog = page.locator("#emailDialog");
    await dialog.getByText("Approved senders").waitFor();
    assert.match(await dialog.innerText(), /Used today: \d+ in \d+ emails?/);
    await dialog.getByPlaceholder("name@business.co.uk").fill("barista@lune.example");
    await dialog.getByPlaceholder("Find the business").fill("Lune");
    await dialog.getByRole("button", { name: "Lune Café" }).click();
    await dialog.getByRole("button", { name: "Approve address" }).click();
    await dialog.getByText("barista@lune.example").waitFor();
    await dialog.getByRole("button", { name: "Save settings" }).click();
    await page.locator("#toast", { hasText: "Email order settings saved" }).waitFor();
    assert.equal(srv.sql("SELECT customer_id FROM email_order_senders WHERE email='barista@lune.example'").length, 1);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1);
  } finally { await context.close(); }
});
