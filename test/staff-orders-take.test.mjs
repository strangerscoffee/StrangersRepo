// Taking an order for a customer (it came by email, phone or at the door): staff with wholesale orders access and
// admins place a real customer order from the staff orders page, at the catalogue's prices (which that page never
// shows), with the same checks as the ordering site; the customer is emailed a confirmation only when asked, and
// never sees who took it; a retry with the same request ID never places it twice.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, mock, ADMIN, STAFF, OTHER, staffId, C, CUSTOMER;
const sent = [];
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, text, cookie: cookieOf(r) };
}
async function ok(method, path, body, cookie = ADMIN) { const r = await call(method, path, body, cookie); assert.ok(r.status >= 200 && r.status < 300, `${path}: ${r.status} ${r.text}`); return r; }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function person(role, username) {
  const u = (await ok("POST", "/api/admin/users", { name: username === "packer" ? "Pat Packer" : "Olly Other", username, role, password: "temporary-password" })).body.user;
  return { id: u.id, cookie: (await ok("POST", "/api/auth/change", { username, password: "temporary-password", newPassword: username + "-own-password" }, null)).cookie };
}
const order = (fields = {}) => ({ requestId: crypto.randomUUID(), customerId: C.id, source: "Email", lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2 }], delivery: "Roastery collection", ...fields });

before(async () => {
  mock = createServer((rq, rs) => { let b = ""; rq.on("data", (d) => (b += d)); rq.on("end", () => {
    try { sent.push(JSON.parse(b)); } catch {}
    if (rq.url === "/slack") rs.writeHead(200).end("ok");
    else rs.writeHead(200, { "content-type": "application/json" }).end('{"id":"x"}');
  }); });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ writeLimit: 3000, vars: { WHOLESALE_MINIMUM_ORDER_GRAMS: "6000", RESEND_API_KEY: "re_test_key", RESEND_API_URL: `http://127.0.0.1:${mock.address().port}/emails`, SLACK_TEST_HOOKS: "1", SLACK_ORDERS_WEBHOOK_URL: `http://127.0.0.1:${mock.address().port}/slack` } });
  ADMIN = (await ok("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const staff = await person("staff", "packer"); STAFF = staff.cookie; staffId = staff.id;
  OTHER = (await person("staff", "other")).cookie;
  await ok("PUT", `/api/admin/users/${staffId}/orders-access`, { ifVersion: 0, enabled: true });
  C = (await ok("POST", "/api/admin/wholesale/customers", { business: "Door Café", contact: "Dee", email: "dee@door.example", address: "1 Door Lane", postcode: "NR1 1DD", note: "PRIVATE_NOTE", status: "Active" })).body.customer;
  const account = (await ok("POST", `/api/admin/wholesale/customers/${C.id}/account`, { username: "door.cafe" })).body;
  CUSTOMER = (await ok("POST", "/api/wholesale/auth/change-password", { username: "door.cafe", password: account.temporaryPassword, newPassword: "door-cafe-own-password" }, null)).cookie;
});
after(async () => { await srv?.stop(); mock?.close(); });

test("the coffees a customer can order, for staff: sizes and grinds, no prices", async () => {
  const r = await ok("GET", `/api/staff-orders/catalogue?customer=${C.id}`, undefined, STAFF);
  assert.ok(r.body.products.length > 0);
  assert.ok(r.body.products.every((p) => p.packs.length && p.grinds.length));
  assert.ok(!/"prices?"|"pence"/.test(r.text), "no prices");
  assert.deepEqual(r.body.sources, ["Email", "In person", "Phone", "Other"]);
  assert.equal((await call("GET", `/api/staff-orders/catalogue?customer=${C.id}`, undefined, OTHER)).status, 403, "without the grant");
  assert.equal((await call("GET", "/api/staff-orders/catalogue?customer=nobody", undefined, STAFF)).status, 404);
});

test("staff take an order for a customer: a real order at today's prices, emailed only when asked, never twice", async () => {
  sent.length = 0;
  const body = order({ source: "In person", reference: "Door 1", customerNote: "Collecting at 3" });
  const r = await call("POST", "/api/staff-orders/orders", body, STAFF);
  assert.equal(r.status, 201, r.text);
  assert.match(r.body.order.id, /^WS-/);
  assert.equal(r.body.order.business, "Door Café");
  assert.equal(r.body.order.takenSource, "In person");
  assert.ok(!/"price"|"pence"|Pat Packer/.test(r.text), "the staff page gets no prices or who took it");
  // Admin sees the real order, priced from the catalogue, and who took it.
  const admin = (await ok("GET", "/api/admin/wholesale")).body;
  const saved = admin.orders.find((o) => o.id === r.body.order.id);
  const brazil = admin.products.find((p) => p.id === "brazil");
  assert.deepEqual([saved.preview, saved.customerId, saved.createdName, saved.takenFor.source, saved.lines[0].price, saved.pence], [false, C.id, "Pat Packer", "In person", brazil.prices.kilo, brazil.prices.kilo * 2]);
  assert.equal(saved.customerNote, "Collecting at 3");
  // Its Slack post links to the staff orders page by its full address (a bare "/orders" doesn't open from Slack).
  const post = srv.sql(`SELECT payload FROM slack_order_posts WHERE order_id = '${r.body.order.id}'`)[0];
  assert.ok(post, "the order is posted to Slack");
  assert.match(JSON.parse(post.payload).text, /\n<https?:\/\/[^/|>]+\/orders\|Open wholesale orders>$/);
  // The same request again returns the same order.
  const again = await call("POST", "/api/staff-orders/orders", body, STAFF);
  assert.equal(again.status, 200); assert.equal(again.body.order.id, r.body.order.id);
  await wait(800);
  assert.equal(sent.filter((m) => (m.to || []).includes("dee@door.example")).length, 0, "no confirmation unless asked");
  // The team's order alert still goes out, saying who entered it and how it came in.
  const alert = sent.find((m) => (m.to || []).includes("sales@strangerscoffee.com") && m.text.includes(r.body.order.id));
  assert.ok(alert, "the Order alerts addresses are emailed");
  assert.match(alert.subject, /^New wholesale order \(entered by staff\): Door Café/);
  assert.match(alert.text, /Entered by: Pat Packer \(in person\)/);
  assert.equal(sent.filter((m) => m.text?.includes(r.body.order.id) && (m.to || []).includes("sales@strangerscoffee.com")).length, 1, "once, even after the retry");
  // The customer sees it in My orders, without who took it.
  const mine = await ok("GET", "/api/wholesale/orders", undefined, CUSTOMER);
  assert.match(mine.text, new RegExp(r.body.order.id));
  assert.ok(!mine.text.includes("Pat Packer"), "the customer never sees the employee's name");
  // Asked to, the customer gets a confirmation.
  const emailed = await call("POST", "/api/staff-orders/orders", order({ emailCustomer: true }), STAFF);
  assert.equal(emailed.status, 201, emailed.text);
  const end = Date.now() + 4000; while (Date.now() < end && !sent.some((m) => (m.to || []).includes("dee@door.example"))) await wait(100);
  assert.ok(sent.some((m) => (m.to || []).includes("dee@door.example")), "confirmation sent");
});

test("no minimum for orders staff take (the customer's own checkout keeps it); straight on their tab when ticked", async () => {
  // 2 kg is under the 6 kg minimum: fine when staff take it.
  const small = await call("POST", "/api/staff-orders/orders", order({ onTab: true }), STAFF);
  assert.equal(small.status, 201, small.text);
  assert.equal(small.body.order.onTab, true);
  const saved = (await ok("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === small.body.order.id);
  assert.equal(saved.tab.by, "Pat Packer");
  const tabs = (await ok("GET", "/api/staff-orders/tabs", undefined, STAFF)).body;
  assert.ok(tabs.open.find((t) => t.customerId === C.id)?.orders.some((o) => o.id === small.body.order.id));
  const plain = await call("POST", "/api/staff-orders/orders", order({ onTab: false }), STAFF);
  assert.equal(plain.body.order.onTab, false);
  assert.equal((await call("POST", "/api/staff-orders/orders", order({ onTab: "yes" }), STAFF)).status, 400);
  // The customer ordering themselves still needs 6 kg.
  const session = (await ok("GET", "/api/wholesale/session", undefined, CUSTOMER)).body;
  const own = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2, price: session.customer && (await ok("GET", "/api/wholesale/catalogue", undefined, CUSTOMER)).body.products.find((p) => p.id === "brazil").prices.kilo }], delivery: "Roastery collection", customerVersion: session.customer.version }, CUSTOMER);
  assert.equal(own.status, 409); assert.equal(own.body.code, "below_minimum");
});

test("Admin order entry shares customer options and submission recovery, with an admin-only route", async () => {
  const root = "/api/admin/wholesale/order-entry/";
  for (const path of ["customers?q=Door", "catalogue?customer=" + C.id]) {
    const result = await ok("GET", root + path);
    assert.deepEqual(result.body, (await ok("GET", "/api/staff-orders/" + path, undefined, STAFF)).body);
    assert.equal((await call("GET", root + path, undefined, STAFF)).status, 403);
  }
  const body = order({ source: "Phone", onTab: true });
  assert.equal((await call("POST", root + "orders", body, STAFF)).status, 403);
  const stale = await fetch(srv.base + root + "orders", { method: "POST", body: JSON.stringify(body),
    headers: { cookie: ADMIN, "content-type": "application/json", "x-expected-user-id": staffId } });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "session_changed");
  const placed = await ok("POST", root + "orders", body);
  assert.equal(placed.status, 201);
  const { id, customerId, takenSource, onTab } = placed.body.order;
  assert.deepEqual([customerId, takenSource, onTab], [C.id, "Phone", true]);
  assert.equal((await ok("POST", "/api/staff-orders/orders", body)).body.created, false);
  assert.equal((await ok("GET", root + "orders/" + id + "/receipt")).body.order.id, id);
  assert.equal((await ok("POST", root + "attempts/" + id + "/close", { customerId })).body.closed, false);
  const unplaced = order();
  const unplacedId = "WS-" + unplaced.requestId.replaceAll("-", "").toUpperCase();
  assert.equal((await ok("POST", root + "attempts/" + unplacedId + "/close", { customerId })).body.closed, true);
  assert.equal((await call("POST", root + "orders", unplaced)).status, 409);
  assert.equal((await call("GET", root + "orders/" + unplacedId + "/receipt")).status, 410);
  const another = (await ok("POST", "/api/staff-orders/orders", order(), STAFF)).body.order;
  assert.equal((await call("GET", root + "orders/" + another.id + "/receipt")).status, 404);
  for (const path of ["orders", "orders/" + id, "tabs", "dispatch-queue"]) {
    assert.equal((await call("GET", root + path)).status, 404, path);
  }
});

test("an edited customer must be reviewed before a new order, while an existing receipt can still be recovered", async () => {
  const root = "/api/admin/wholesale/order-entry/";
  const original = (await ok("POST", "/api/admin/wholesale/customers", {
    business:"Moved Café", contact:"Sam", email:"moved@example.test", status:"Active",
    address:"1 Former Street", postcode:"NR3 1HN", note:"Never send to Staff",
  })).body.customer;
  const reviewed = (await ok("GET", root + "catalogue?customer=" + original.id)).body.customer;
  assert.equal(reviewed.version, original.version);
  assert.equal(reviewed.locations[0].address, "1 Former Street");
  assert.equal(reviewed.note, undefined);
  const body = order({ customerId: original.id, customerVersion:reviewed.version, delivery:"Delivery" });
  const placed = await ok("POST", root + "orders", body);
  const updated = (await ok("PUT", "/api/admin/wholesale/customers/" + original.id, {
    business:original.business, contact:original.contact, email:original.email, status:original.status,
    ifVersion: original.version, address:"2 Current Road",
  })).body.customer;
  const retry = await ok("POST", root + "orders", body);
  assert.equal(retry.body.order.id, placed.body.order.id);
  assert.equal(retry.body.created, false);
  assert.equal(retry.body.order.address, "1 Former Street");
  const pending = {...body, requestId:crypto.randomUUID()};
  for (const [route, cookie] of [[root,ADMIN], ["/api/staff-orders/",STAFF]]) {
    const stale = await call("POST", route + "orders", pending, cookie);
    assert.equal(stale.status,409);
    assert.equal(stale.body.code,"account_changed");
  }
  const current = (await ok("GET", "/api/staff-orders/catalogue?customer=" + original.id, undefined, STAFF)).body.customer;
  assert.equal(current.version, updated.version);
  const result = await ok("POST", "/api/staff-orders/orders", {...pending,customerVersion:current.version}, STAFF);
  assert.equal(result.body.order.address, "2 Current Road");
  assert.equal((await call("GET", "/api/wholesale/orders/" + result.body.order.id, undefined, CUSTOMER)).status, 404,
    "the same member of staff taking an order for another business never grants the first buyer access");
});

test("the same checks as the ordering site; only staff with access and admins", async () => {
  for (const bad of [order({ source: "Fax" }), order({ customerId: "00000000-0000-0000-0000-000000000000" }), order({ lines: [{ productId: "nope", pack: "kilo", grind: "beans", quantity: 1 }] }), order({ lines: [] }), order({ delivery: "Drone" })]) {
    const r = await call("POST", "/api/staff-orders/orders", bad, STAFF);
    assert.ok([400, 404].includes(r.status), `${JSON.stringify(bad)}: ${r.status}`);
  }
  assert.equal((await call("POST", "/api/staff-orders/orders", order(), OTHER)).status, 403, "no grant, no orders");
  assert.equal((await call("POST", "/api/staff-orders/orders", order(), null)).status, 401);
  assert.equal((await call("POST", "/api/staff-orders/orders", order(), ADMIN)).status, 201, "admins can too");
  // On hold: refused.
  const current = (await ok("GET", "/api/admin/wholesale")).body.customers.find((x) => x.id === C.id);
  await ok("PUT", `/api/admin/wholesale/customers/${C.id}`, { ...current, ifVersion: current.version, status: "On hold" });
  const held = await call("POST", "/api/staff-orders/orders", order(), STAFF);
  assert.equal(held.status, 403); assert.equal(held.body.code, "account_on_hold");
  // Revoking access stops it.
  await ok("PUT", `/api/admin/users/${staffId}/orders-access`, { ifVersion: 1, enabled: false });
  assert.equal((await call("POST", "/api/staff-orders/orders", order(), STAFF)).status, 403);
  const taken = (await ok('GET', '/api/admin/wholesale')).body.orders.find(o => o.takenFor && o.createdBy === staffId && o.customerId === C.id);
  assert.ok(taken);
  assert.equal((await ok('GET', '/api/wholesale/orders', undefined, STAFF)).body.count, 0);
  assert.deepEqual((await ok('GET', '/api/wholesale/orders/repeat', undefined, STAFF)).body, { order: null });
  assert.equal((await call('GET', '/api/wholesale/orders/' + taken.id, undefined, STAFF)).status, 404);
  assert.equal((await call('GET', '/api/wholesale/orders/' + taken.id, undefined, CUSTOMER)).status, 200);
  assert.equal((await call('GET', '/api/wholesale/orders/' + taken.id, undefined, ADMIN)).status, 200);
});
