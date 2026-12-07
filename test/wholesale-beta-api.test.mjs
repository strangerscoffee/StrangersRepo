import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN, STAFF, MANAGER;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sfbb_session=[\w-]/.test(value)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json(), cookie: cookieOf(response) };
}
before(async () => {
  srv = await startServer();
  const setup = await call("POST", "/api/auth/setup", { name: "Beta Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null);
  assert.equal(setup.status, 200); ADMIN = setup.cookie;
  for (const role of ["staff", "manager"]) {
    assert.equal((await call("POST", "/api/admin/users", { name: role, username: role, role, password: "temporary-password" })).status, 200);
    const login = await call("POST", "/api/auth/change", { username: role, password: "temporary-password", newPassword: role + "-own-password" }, null);
    assert.equal(login.status, 200);
    if (role === "staff") STAFF = login.cookie; else MANAGER = login.cookie;
  }
  srv.sql(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 205)
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
    SELECT 'customer', '00000000-0000-4000-8000-' || printf('%012d',x), json_object('business','Coffee partner ' || printf('%03d',x),'contact','Buyer ' || x,'email','buyer' || x || '@example.com','status','Active','note','Private'),1,1700000000000 FROM n;
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 205)
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
    SELECT 'order','WS-' || printf('%032d',x),json_object('business','Coffee partner ' || printf('%03d',x),'customerId','00000000-0000-4000-8000-' || printf('%012d',x),'reference','PO ' || x,'createdName','Buyer ' || x,'createdBy','wholesale:fixture','status','New','preview',json('false'),'grams',1000,'pence',3700,'packs',1,'lines',json('[]'),'note','Private','requestKey','secret-digest'),1,1700000000000 FROM n;
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
      ('order','PREVIEW-FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF','{"business":"Staff preview","preview":true,"status":"New","grams":99000,"lines":[]}',1,1700000000000),
      ('order','WS-FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF','{"business":"Completed partner","preview":false,"status":"Dispatched","grams":1000,"lines":[]}',1,1700000000000);
    INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,active,created_at,updated_at) VALUES
      ('account-205','00000000-0000-4000-8000-000000000205','older.pending','fixture','fixture','pending',0,1700000000000,1700000000000);`);
});
after(async () => { await srv?.stop(); });

test("wholesale beta: indexed admin pages expose older orders/customers and all-record preparation totals", async () => {
  const bootstrap = (await call("GET", "/api/admin/wholesale")).body;
  assert.equal(bootstrap.stage, "beta");
  assert.equal(bootstrap.orders.length, 200); assert.equal(bootstrap.customers.length, 200);
  assert.deepEqual(bootstrap.stats.statusCounts, { New: 206, Dispatched: 1 }, "filter counts cover every page and include staff preview orders");
  assert.equal(bootstrap.stats.openOrders, 205); assert.equal(bootstrap.stats.gramsToPrepare, 205000);
  assert.equal(bootstrap.stats.totalCustomers, 205); assert.equal(bootstrap.stats.pendingAccounts, 1);
  assert.equal(bootstrap.stats.visibleCoffees, 14); assert.equal(bootstrap.stats.totalCoffees, 14);
  assert.ok(bootstrap.orderCursor); assert.ok(bootstrap.customerCursor);
  const orders = (await call("GET", "/api/admin/wholesale/orders?cursor=" + encodeURIComponent(bootstrap.orderCursor))).body;
  assert.equal(orders.count, 207); assert.equal(orders.orders.length, 7); assert.equal(orders.nextCursor, null);
  assert.equal(new Set([...bootstrap.orders, ...orders.orders].map((row) => row.id)).size, 207, "equal timestamps page by id without duplicates");
  for (const order of [...bootstrap.orders, ...orders.orders]) assert.equal(order.requestKey, undefined);
  const customers = (await call("GET", "/api/admin/wholesale/customers?cursor=" + encodeURIComponent(bootstrap.customerCursor))).body;
  assert.equal(customers.count, 205); assert.equal(customers.customers.length, 5); assert.equal(customers.nextCursor, null);
  assert.equal(new Set([...bootstrap.customers, ...customers.customers].map((row) => row.id)).size, 205);
  assert.equal(customers.accounts.length, 1); assert.equal(customers.accounts[0].username, "older.pending");
  assert.equal(customers.accounts[0].password_hash, undefined);
  const pending = (await call("GET", "/api/admin/wholesale/customers?approval=pending")).body;
  assert.equal(pending.count, 1); assert.equal(pending.customers[0].id, "00000000-0000-4000-8000-000000000205");
});

test("wholesale beta: admin search reaches older records, escapes literal wildcards and validates filters/cursors", async () => {
  srv.sql("UPDATE wholesale_preview SET data = json_set(data, '$.business', 'Older 100%_Coffee Partner') WHERE kind = 'customer' AND id = '00000000-0000-4000-8000-000000000205'");
  for (const q of ["100%_", "%", "buyer205@example.com", "OLDER 100%_"]) {
    const page = (await call("GET", "/api/admin/wholesale/customers?q=" + encodeURIComponent(q))).body;
    assert.equal(page.count, 1, q); assert.equal(page.customers[0].id, "00000000-0000-4000-8000-000000000205");
  }
  const order = (await call("GET", "/api/admin/wholesale/orders?q=" + encodeURIComponent("PO 205"))).body;
  assert.equal(order.count, 1); assert.equal(order.orders[0].reference, "PO 205");
  const dispatched = (await call("GET", "/api/admin/wholesale/orders?status=Dispatched")).body;
  assert.equal(dispatched.count, 1); assert.equal(dispatched.orders[0].business, "Completed partner");
  const injection = (await call("GET", "/api/admin/wholesale/customers?q=" + encodeURIComponent("%' OR 1=1 --"))).body;
  assert.equal(injection.count, 0);
  for (const query of ["cursor=not-a-cursor", "cursor=9007199254740992:id", "status=not-a-status", "approval=not-an-approval", "q=" + "a".repeat(121)]) {
    assert.equal((await call("GET", "/api/admin/wholesale/customers?" + query)).status, 400, query);
  }
  assert.equal((await call("GET", "/api/admin/wholesale/orders?approval=pending")).status, 400);
});

test("wholesale beta: paged management routes remain admin-only", async () => {
  const switched = await call("POST", "/api/wholesale/orders", { orderingIdentity: "another-account" }, STAFF);
  assert.equal(switched.status, 409); assert.equal(switched.body.code, "account_changed");
  for (const path of ["/api/admin/wholesale/orders", "/api/admin/wholesale/orders?workspace=1", "/api/admin/wholesale/orders/WS-" + "0".repeat(32) + "/bag-options", "/api/admin/wholesale/customers?approval=pending"]) {
    assert.equal((await call("GET", path, undefined, null)).status, 401);
    for (const cookie of [STAFF, MANAGER]) assert.equal((await call("GET", path, undefined, cookie)).status, 403);
  }
});

const orderPath = "/api/admin/wholesale/orders";
const orderId = suffix => "WS-" + String(suffix).padStart(32, "0");
const customerId = suffix => "00000000-0000-4000-8000-" + String(suffix).padStart(12, "0");

test("Orders workspace scopes references to the filtered page and retains global counters and warnings", async () => {
  const firstId = orderId(1), completedId = orderId("F".repeat(32));
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.lines',json('[{"productId":"brazil"},{"productId":"brazil"}]'),'$.dispatchDate','2080-01-10')
    WHERE kind='order' AND id='${firstId}';
    UPDATE wholesale_preview SET data=json_set(data,'$.standingIssue',json('{"code":"delivery_location_missing"}')) WHERE kind='order' AND id='${completedId}';
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
      ('catalogue','brazil','{"product":{"id":"brazil","title":"Brazil","name":"Brazil","colours":["#123456"],"colourStyle":"solid","prices":{"quarter":600,"kilo":2000}}}',1,1),
      ('catalogue','unrelated','{"product":{"id":"unrelated","title":"Another coffee","name":"Another coffee","colours":["#FEDCBA"],"prices":{"quarter":600,"kilo":2000}}}',1,1);`);
  const queue = orderPath + "?workspace=1&queue=prepare&sort=ordered";
  const first = (await call("GET", queue)).body;
  assert.equal(first.count, 205);
  assert.equal(first.orders.length, 200);
  assert.equal(first.customers.length, 200);
  assert.ok(first.nextCursor);
  const second = (await call("GET", queue + "&cursor=" + encodeURIComponent(first.nextCursor))).body;
  assert.equal(second.count, 205);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.customers, ...second.customers].map(customer => customer.id)).size, 205);

  const filter = "?q=" + firstId + "&status=open&dispatch=upcoming&sort=dispatch";
  const focused = (await call("GET", orderPath + filter + "&workspace=1")).body;
  const legacy = (await call("GET", orderPath + filter)).body;
  assert.deepEqual({ orders: focused.orders, nextCursor: focused.nextCursor, count: focused.count }, legacy);
  assert.equal(legacy.orders.length, 1);
  assert.equal(focused.orders[0].requestKey, undefined);
  assert.deepEqual(focused.customers, [{ id: customerId(1), business: "Coffee partner 001" }]);
  assert.deepEqual(focused.productColours, [{ id: "brazil", colours: ["#123456"], colourStyle: "solid" }]);
  assert.deepEqual(focused.stats, { statusCounts: { New: 206, Dispatched: 1 }, openOrders: 205, toPrepare: 205, ready: 0, pendingAccounts: 1 });
  assert.deepEqual(focused.standingIssues, [{ id: completedId, business: "Completed partner", count: 1 }]);
  assert.deepEqual(Object.keys(focused).sort(), ["orders", "nextCursor", "count", "customers", "productColours", "statuses", "stats", "standingIssues", "standingRequests", "links"].sort());

  const none = (await call("GET", orderPath + "?workspace=1&q=no-such-partner")).body;
  assert.deepEqual(none.customers, []);
  assert.deepEqual(none.productColours, []);
  assert.deepEqual(none.stats, focused.stats);
  assert.equal((await call("GET", orderPath + "?workspace=1&cursor=invalid")).status, 400);
});

test("Admin bag options apply customer assignment and return only fields used to edit the order", async () => {
  async function makeCoffee(name, extra) {
    const response = await call("POST", "/api/admin/wholesale/catalogue", {
      title: name, name, origin: "Brazil", process: "Washed", notes: "Private tasting notes",
      categories: ["blend"], prices: { quarter: 650, kilo: 2150 }, active: true, inStock: true, ...extra
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.product;
  }
  const assigned = await makeCoffee("Assigned house coffee", { whiteLabel: [customerId(1)], packs: ["kilo"], prices: { kilo: 2200 } });
  const unassigned = await makeCoffee("Unassigned coffee", { customerOnly: true });
  const other = await makeCoffee("Another business coffee", { whiteLabel: [customerId(2)] });
  const inactive = await makeCoffee("Inactive coffee", { active: false });
  const options = id => call("GET", orderPath + "/" + id + "/bag-options");
  const response = await options(orderId(1));
  assert.equal(response.status, 200);
  const products = response.body.products;
  assert.deepEqual(products.find(coffee => coffee.id === assigned.id), {
    id: assigned.id, name: assigned.name, title: assigned.title, grindOptions: assigned.grindOptions, packs: ["kilo"]
  });
  assert.ok(products.some(coffee => coffee.id === "brazil"));
  for (const coffee of [unassigned, other, inactive]) assert.ok(!products.some(row => row.id === coffee.id), coffee.name);
  assert.ok(products.every(row => Object.keys(row).every(key => ["id", "name", "title", "grindOptions", "packs"].includes(key))));
  assert.equal((await options(orderId("F".repeat(32)))).status, 409);
  assert.equal((await options("PREVIEW-" + "F".repeat(32))).status, 404);
  assert.equal((await options(orderId("E".repeat(32)))).status, 404);
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.deletedAt',1) WHERE kind='order' AND id='${orderId(2)}';
    INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,txn_date,total_pence,order_total_pence,actor,created_at) VALUES ('${orderId(3)}','${customerId(3)}','sandbox','fixture','fixture','EX01','2026-01-01',3700,3700,'fixture',1);`);
  assert.equal((await options(orderId(2))).status, 404);
  const invoiced = await options(orderId(3));
  assert.equal(invoiced.status, 409);
  assert.equal(invoiced.body.code, "invoiced");
});
