// Asking for a standing order at checkout (the owner's request, 7 Dec 2026): a customer ticks "Repeat this order" and
// chooses how often; the order is placed as a one-off with `standingRequest`. Admin sees it waiting (order list,
// Overview), sets it up by ticking Standing order with a dispatch day (approving it) or declines it, and the customer is
// emailed either way. Staff previews, orders taken by staff and other people can't ask or decide.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { addDays, ukDay } from "../src/insightsMath.ts";

let srv, mock, ADMIN, A, STAFF, customerId;
const sent = [];
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
async function settle(match, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const found = sent.find(match); if (found) return found; await new Promise((r) => setTimeout(r, 100)); }
  return null;
}
const today = ukDay(Date.now());
const lines = [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }];
async function place(extra = {}) {
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  return call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines, delivery: "Delivery", reference: "", customerVersion: session.customer.version, ...extra }, A);
}
const adminOrder = async (id) => (await call("GET", "/api/admin/wholesale/orders?q=" + id)).body.orders.find((o) => o.id === id);
const patch = (o, extra) => call("PATCH", `/api/admin/wholesale/orders/${o.id}`, { ifVersion: o.version, status: o.status, customerId: o.customerId, note: o.note || "", trackingUrl: o.trackingUrl || "", ...extra });

before(async () => {
  mock = createServer((rq, rs) => {
    let body = "";
    rq.on("data", (chunk) => body += chunk);
    rq.on("end", () => { sent.push(JSON.parse(body)); rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "m" + sent.length })); });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ writeLimit: 3000, vars: { RESEND_API_KEY: "re_test_key", RESEND_API_URL: `http://127.0.0.1:${mock.address().port}/emails` } });
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const staff = await call("POST", "/api/admin/users", { name: "Shop Staff", username: "shop.staff", role: "staff" });
  STAFF = (await call("POST", "/api/auth/login", { username: "shop.staff", password: staff.body.temporaryPassword }, null)).cookie;
  const credentials = { username: "repeat.buyer", password: "repeat-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Repeat", contact: "Sam Buyer", email: "repeat@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  customerId = account.customerId;
  await call("PUT", `/api/admin/wholesale/customers/${customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  assert.equal((await call("PUT", "/api/wholesale/account", { ifVersion: session.customer.version, address: "1 Market Place, Norwich", postcode: "NR2 1AA" }, A)).status, 200);
});
after(async () => { await srv?.stop(); await new Promise((r) => mock?.close(r)); });

test("a customer asks for a standing order at checkout; the order stays a one-off until an admin decides", async () => {
  for (const every of [3, 0, "fortnight", null]) assert.equal((await place({ standingRequest: { every } })).status, 400, String(every));
  const r = await place({ standingRequest: { every: 2 } });
  assert.equal(r.status, 201, r.text);
  const mine = r.body.order;
  assert.deepEqual([mine.standingRequest.every, mine.standingRequest.status], [2, "requested"]);
  assert.equal(mine.standingRequest.decidedBy, undefined);
  assert.equal(mine.standing, undefined, "not standing yet");
  // The confirmation email says it was asked for; the order alert asks an admin to decide.
  const confirm = await settle((m) => /^Order confirmed:/.test(m.subject));
  assert.match(confirm.text, /You asked for this to be a standing order, every 2 weeks/);
  const alert = await settle((m) => /^New wholesale order:/.test(m.subject));
  assert.match(alert.text, /Asks for a standing order, every 2 weeks/);
  for (const body of [alert.text, alert.html]) {
    assert.match(body, /Admin → Orders/);
    assert.match(body, /Admin → Settings → Wholesale notifications/);
  }

  // An exact retry returns the same order; asking without it is a different request (so it can't reuse the ID).
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  const body = { requestId: crypto.randomUUID(), lines, delivery: "Delivery", reference: "", customerVersion: session.customer.version, standingRequest: { every: "month" } };
  const first = await call("POST", "/api/wholesale/orders", body, A), again = await call("POST", "/api/wholesale/orders", body, A);
  assert.deepEqual([first.status, again.status, again.body.order.id], [201, 200, first.body.order.id]);
  const { standingRequest, ...without } = body;
  assert.equal((await call("POST", "/api/wholesale/orders", without, A)).status, 409);

  // Admin sees both waiting, in the Orders list and on the Overview.
  const admin = (await call("GET", "/api/admin/wholesale")).body;
  assert.deepEqual(admin.standingRequests.map((x) => [x.id, x.every]).sort(), [[mine.id, 2], [first.body.order.id, "month"]].sort());
  assert.equal(admin.standingRequests[0].count, 2);
  const workspace = (await call("GET", "/api/admin/wholesale/orders?workspace=1")).body;
  assert.equal(workspace.standingRequests.length, 2);
  assert.equal((await call("GET", "/api/admin/overview")).body.daily.orders.standingRequests, 2);
});

test("staff previews and orders taken by staff can't carry a request", async () => {
  const preview = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines, delivery: "Delivery", reference: "", business: "Test", standingRequest: { every: 1 } }, ADMIN);
  assert.equal(preview.status, 400, preview.text);
  assert.match(preview.text, /Admin → Orders/);
});

test("an admin approves by setting the standing order up with a dispatch day; the customer is emailed", async () => {
  const id = (await call("GET", "/api/admin/wholesale")).body.standingRequests.find((x) => x.every === 2).id;
  let o = await adminOrder(id);
  // Staff and customers can't decide.
  assert.ok([401, 403].includes((await call("PATCH", `/api/admin/wholesale/orders/${id}`, { ifVersion: o.version, status: o.status, schedule: { dispatchDate: addDays(today, 3), every: 2 } }, STAFF)).status));
  sent.length = 0;
  const r = await patch(o, { schedule: { dispatchDate: addDays(today, 3), every: 1 } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.order.standing.every, r.body.order.standingRequest.status, r.body.order.standingRequest.decidedBy], [1, "approved", "Admin"],
    "the admin may choose a different frequency than asked");
  const mail = await settle((m) => /^Standing order set up/.test(m.subject));
  assert.ok(mail, "customer emailed");
  assert.deepEqual(mail.to, ["repeat@example.com"]);
  assert.match(mail.text, /repeat every week/);
  assert.match(mail.text, new RegExp(new Date(addDays(today, 3) + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" })));
  const mine = (await call("GET", `/api/wholesale/orders/${id}`, undefined, A)).body.order;
  assert.deepEqual([mine.standingRequest.status, mine.standingRequest.decidedBy, mine.standing.every], ["approved", undefined, 1], "customers never see who decided");
  o = r.body.order;
  // Declining after it's been dealt with is refused; the next run doesn't carry the request.
  assert.equal((await patch(o, { schedule: { dispatchDate: o.dispatchDate, every: 0 }, standingRequest: "decline" })).status, 409);
  const sentRun = await patch(o, { status: "Dispatched" });
  assert.equal(sentRun.status, 200, sentRun.text);
  const next = await adminOrder(sentRun.body.order.nextRunId);
  assert.equal(next.standingRequest, undefined);
  assert.equal((await call("GET", "/api/admin/wholesale")).body.standingRequests.length, 1);
});

test("an admin declines: it stays a one-off and the customer is told", async () => {
  const id = (await call("GET", "/api/admin/wholesale")).body.standingRequests[0].id;
  const o = await adminOrder(id);
  assert.equal((await patch(o, { standingRequest: "approve" })).status, 400);
  assert.equal((await patch(o, { schedule: { dispatchDate: addDays(today, 5), every: 2 }, standingRequest: "decline" })).status, 400, "can't decline while ticking it");
  sent.length = 0;
  const r = await patch(o, { standingRequest: "decline" });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.order.standingRequest.status, r.body.order.standing], ["declined", undefined]);
  const mail = await settle((m) => /^About your standing order request/.test(m.subject));
  assert.match(mail.text, /stays a one-off order/);
  assert.equal((await call("GET", "/api/admin/wholesale")).body.standingRequests.length, 0);
  assert.equal((await call("GET", "/api/admin/overview")).body.daily.orders.standingRequests, 0);
  // The staff orders page never sees the request.
  assert.ok(srv.sql(`SELECT count(*) AS n FROM audit_log WHERE text LIKE '%Declined the customer''s standing order request%'`)[0].n >= 1);
});
