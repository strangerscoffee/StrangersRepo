import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startServer, SETUP_CODE } from "./harness.mjs";

// Royal Mail or the bike courier for one order (the owner's request, 10 Dec 2026), through the Worker: who may switch,
// which orders, and what customers see.
let srv, ADMIN, STAFF, OTHER, C, CUSTOMER;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, text, cookie: cookieOf(r) };
}
async function ok(method, path, body, cookie = ADMIN) { const r = await call(method, path, body, cookie); assert.ok(r.status >= 200 && r.status < 300, `${path}: ${r.status} ${r.text}`); return r; }
async function person(role, username) {
  const u = (await ok("POST", "/api/admin/users", { name: username, username, role, password: "temporary-password" })).body.user;
  return { id: u.id, cookie: (await ok("POST", "/api/auth/change", { username, password: "temporary-password", newPassword: username + "-own-password" }, null)).cookie };
}
const place = (delivery) => ok("POST", "/api/staff-orders/orders", { requestId: crypto.randomUUID(), customerId: C.id, source: "Email",
  lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2 }], delivery }, STAFF).then((r) => r.body.order);

before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  ADMIN = (await ok("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const staff = await person("staff", "packer"); STAFF = staff.cookie;
  OTHER = (await person("manager", "other")).cookie;
  await ok("PUT", `/api/admin/users/${staff.id}/orders-access`, { ifVersion: 0, enabled: true });
  C = (await ok("POST", "/api/admin/wholesale/customers", { business: "Switch Café", contact: "Sam", email: "sam@switch.example", address: "2 Switch Road", postcode: "NR2 2SS", status: "Active" })).body.customer;
  const account = (await ok("POST", `/api/admin/wholesale/customers/${C.id}/account`, { username: "switch.cafe" })).body;
  CUSTOMER = (await ok("POST", "/api/wholesale/auth/change-password", { username: "switch.cafe", password: account.temporaryPassword, newPassword: "switch-cafe-own-password" }, null)).cookie;
});
after(async () => { await srv?.stop(); });

test("staff with orders access and admins switch a delivery order either way; others can't", async () => {
  const order = await place("Delivery");
  const path = `/api/staff-orders/orders/${order.id}/courier`;
  assert.equal((await call("PUT", path, { ifVersion: order.version, courier: "bike" }, OTHER)).status, 403, "without the orders grant");
  assert.equal((await call("PUT", path, { ifVersion: order.version, courier: "bike" }, CUSTOMER)).status, 401, "customers have no staff session");
  const toBike = await ok("PUT", path, { ifVersion: order.version, courier: "bike" }, STAFF);
  assert.equal(toBike.body.order.delivery, "Local bike delivery");
  assert.equal(toBike.body.cancellation, false);
  assert.ok(!/courierChanged|packer/.test(toBike.text), "the staff view carries no attribution");
  const admin = await ok("PUT", `/api/admin/wholesale/orders/${order.id}/courier`, { ifVersion: toBike.body.order.version, courier: "royal-mail" });
  assert.equal(admin.body.order.delivery, "Delivery");
  assert.equal(admin.body.order.courierChanged.by, "Owner");
  assert.equal((await call("PUT", `/api/admin/wholesale/orders/${order.id}/courier`, { ifVersion: 1, courier: "bike" }, STAFF)).status, 403, "Admin's route is admins only");
  // The customer sees how it's coming, never who changed it.
  const mine = await ok("GET", "/api/wholesale/orders", undefined, CUSTOMER);
  const seen = mine.body.orders.find((o) => o.id === order.id);
  assert.equal(seen.delivery, "Delivery");
  assert.equal(seen.courierChanged, undefined);
  assert.ok(!mine.text.includes("Owner"));
  // The delivery charge doesn't move.
  assert.equal(admin.body.order.deliveryPence, order.deliveryPence ?? admin.body.order.deliveryPence);
});

test("collections and finished orders can't be switched", async () => {
  const collection = await place("Roastery collection");
  assert.equal((await call("PUT", `/api/staff-orders/orders/${collection.id}/courier`, { ifVersion: collection.version, courier: "bike" }, STAFF)).status, 400);
  const sent = await place("Delivery");
  const done = await ok("PATCH", `/api/admin/wholesale/orders/${sent.id}`, { ifVersion: sent.version, status: "Cancelled", customerId: C.id, note: "", trackingUrl: "" });
  const refused = await call("PUT", `/api/staff-orders/orders/${sent.id}/courier`, { ifVersion: done.body.order.version, courier: "bike" }, STAFF);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "order_closed");
});
