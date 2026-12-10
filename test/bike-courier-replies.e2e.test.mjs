import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";

// Bike courier replies end to end (the owner's request, 9 Dec 2026): a signed WhatsApp webhook reaches the Worker, the
// reply goes to the orders Slack channel and the Order alerts email, and shows on the staff order and in Admin.
const SECRET = "fixture-whatsapp-app-secret";
let server, browser, mock, admin, orderId;
const slack = [], emails = [];

async function call(method, path, data, cookie = admin) {
  const response = await fetch(server.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}) });
  const text = await response.text();
  assert.ok(response.ok, path + ": " + text);
  const session = response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value));
  return { body: JSON.parse(text), cookie: session?.split(";")[0] };
}
async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(check());
}

before(async () => {
  mock = createServer((rq, rs) => { let b = ""; rq.on("data", d => (b += d)); rq.on("end", () => {
    if (rq.url === "/slack") { slack.push(JSON.parse(b)); rs.writeHead(200).end("ok"); }
    else { emails.push(JSON.parse(b)); rs.writeHead(200, { "content-type": "application/json" }).end('{"id":"x"}'); }
  }); }).listen(0, "127.0.0.1");
  await new Promise(r => mock.once("listening", r));
  const port = mock.address().port;
  server = await startServer({ writeLimit: 3000, vars: { WHATSAPP_APP_SECRET: SECRET, WHATSAPP_PHONE_NUMBER_ID: "104",
    RESEND_API_KEY: "re_test_key", RESEND_API_URL: `http://127.0.0.1:${port}/emails`, SLACK_TEST_HOOKS: "1", SLACK_ORDERS_WEBHOOK_URL: `http://127.0.0.1:${port}/slack` } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  admin = (await call("POST", "/api/auth/setup", { name: "Casey Evans", username: "owner", password: "owner-password", code: SETUP_CODE })).cookie;
  const settings = (await call("GET", "/api/admin/wholesale/bike-courier")).body;
  await call("PUT", "/api/admin/wholesale/bike-courier/settings", { version: settings.version, courierNumber: "+447700900200", optedIn: true,
    readyTemplate: settings.readyTemplate, language: settings.language });
  const { customer } = (await call("POST", "/api/admin/wholesale/customers", { business: "Market Lane Coffee", status: "Active", contact: "Alex",
    phone: "01603 000000", email: "alex@example.test", address: "12 Market Lane, Norwich", postcode: "NR2 1AB", localBikeDelivery: true })).body;
  const { products } = (await call("GET", "/api/staff-orders/catalogue?customer=" + customer.id)).body;
  const product = products[0];
  orderId = (await call("POST", "/api/staff-orders/orders", { requestId: crypto.randomUUID(), customerId: customer.id, source: "Email",
    lines: [{ productId: product.id, pack: product.packs[0], grind: product.grinds[0].id ?? product.grinds[0], quantity: 2 }],
    delivery: "Local bike delivery" })).body.order.id;
  // The Ready message WhatsApp accepted, as the outbox records it.
  server.sql(`INSERT INTO bike_courier_notifications(order_id,kind,recipient,parameters,state,next_at,provider_id,created_at,updated_at)
    VALUES('${orderId}','ready','+447700900200','[]','accepted',0,'wamid.ready-e2e',${Date.now()},${Date.now()})`);
});
after(async () => { await browser?.close(); await server?.stop(); mock?.close(); });

test("Meta's check and a signed reply reach Slack, the Order alerts email and the order", async () => {
  const token = "sc-" + createHmac("sha256", SECRET).update("strangers bike courier replies v1").digest("hex").slice(0, 40);
  const check = await fetch(`${server.base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=987`);
  assert.equal(check.status, 200);
  assert.equal(await check.text(), "987");
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "103", changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "104" }, messages: [{ from: "447700900200", id: "wamid.in-e2e", timestamp: String(Math.floor(Date.now() / 1000)),
      type: "text", text: { body: "Accepted, collecting at 2" }, context: { id: "wamid.ready-e2e" } }] } }] }] });
  const post = signature => fetch(server.base + "/api/whatsapp/webhook", { method: "POST", body,
    headers: { "content-type": "application/json", "x-hub-signature-256": signature } });
  assert.equal((await post("sha256=" + "0".repeat(64))).status, 401);
  const signed = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
  assert.equal((await post(signed)).status, 200);
  assert.equal((await post(signed)).status, 200);
  await until(() => slack.some(p => /bike courier replied/.test(p.text)));
  const message = slack.find(p => /bike courier replied/.test(p.text));
  assert.match(message.text, /Market Lane Coffee/);
  assert.match(message.text, /> Accepted, collecting at 2/);
  assert.match(message.text, new RegExp(`/orders#${orderId}\\|Open the order>`));
  await until(() => emails.some(e => /Bike courier replied/.test(e.subject)));
  const mail = emails.find(e => /Bike courier replied/.test(e.subject));
  assert.match(mail.text, /Accepted, collecting at 2/);
  await new Promise(r => setTimeout(r, 500));
  assert.equal(slack.filter(p => /bike courier replied/.test(p.text)).length, 1, "Meta's retry isn't announced again");
  const order = (await call("GET", "/api/staff-orders/orders/" + orderId)).body.order;
  assert.equal(order.bikeCourierReplies[0].text, "Accepted, collecting at 2");
});

for (const [screen, width, height, dark] of [["phone", 390, 844, true], ["iPad", 820, 1180, false]]) {
  test("the reply shows on the staff order and in Admin on " + screen, async () => {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 700, hasTouch: true, reducedMotion: "reduce", colorScheme: dark ? "dark" : "light" });
    const [name, value] = admin.split("=");
    await context.addCookies([{ name, value, url: server.base }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(9000);
    try {
      await page.goto(server.base + "/orders#" + orderId);
      const replies = page.locator("#orderDialog[open] .courier-replies");
      await replies.getByRole("heading", { name: "Courier replied" }).waitFor();
      assert.equal(await replies.locator("q").innerText(), "Accepted, collecting at 2");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

      await page.goto(server.base + "/admin#wholesale");
      await selectWholesaleSection(page, "bike-courier");
      const panel = page.locator(".w-bike-replies");
      await panel.getByRole("heading", { name: "Courier replies" }).waitFor();
      await panel.getByText("“Accepted, collecting at 2”").waitFor();
      await panel.getByText("Market Lane Coffee").waitFor();
      assert.match(await panel.innerText(), /\/api\/whatsapp\/webhook/);
      assert.match(await panel.innerText(), /sc-[0-9a-f]{40}/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

// Collection hours edited in Admin (the owner's request, 10 Dec 2026).
for (const [screen, width, height, dark, start] of [["phone", 390, 844, true, "09:00"], ["iPad", 820, 1180, false, "10:30"]]) {
  test("collection hours can be changed in Admin on " + screen, async () => {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 700, hasTouch: true, reducedMotion: "reduce", colorScheme: dark ? "dark" : "light" });
    const [name, value] = admin.split("=");
    await context.addCookies([{ name, value, url: server.base }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(9000);
    try {
      await page.goto(server.base + "/admin#wholesale");
      await selectWholesaleSection(page, "bike-courier");
      await page.getByRole("button", { name: "Edit hours" }).click();
      const sheet = page.locator("#sheet .w-bike-hours");
      await sheet.getByRole("heading", { name: "Collection hours" }).waitFor();
      const monday = sheet.locator('[data-day="1"]'), friday = sheet.locator('[data-day="5"]');
      await monday.getByLabel("From").fill(start);
      await monday.getByLabel("Until").fill("08:00");
      await sheet.getByRole("button", { name: "Save hours" }).click();
      await sheet.getByText("Monday: the finish must be after the start.").waitFor();
      await monday.getByLabel("Until").fill("15:00");
      if (await friday.getByRole("checkbox").isChecked()) await friday.getByRole("checkbox").uncheck();
      assert.ok(await friday.getByLabel("From").isDisabled());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await sheet.getByRole("button", { name: "Save hours" }).click();
      const label = start === "09:00" ? "Mon 9am–3pm, Tue–Thu 8am–4pm" : "Mon 10:30am–3pm, Tue–Thu 8am–4pm";
      await page.getByText(label + ". Orders marked Ready").waitFor();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
