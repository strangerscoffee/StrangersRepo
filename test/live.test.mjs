// Live updates (src/live.ts): a page's WebSocket to GET /api/live is told the change counters the moment a write
// lands, answers keep-alives, and is refused when signed out or opened from another site. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
const wsUrl = () => srv.base.replace(/^http/, "ws") + "/api/live";
// Under wrangler dev the Worker sees the live address (staffstrangerscoffee.com), which pages' Origin matches.
const ORIGIN = "https://staffstrangerscoffee.com";

/** Opens a live connection; resolves with it once open, or rejects with how it failed. */
function connect({ cookie = ADMIN, origin = ORIGIN, workspace } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl() + (workspace ? "?workspace=" + workspace : ""), { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
    const got = [];
    ws.addEventListener("message", (e) => got.push(String(e.data)));
    ws.addEventListener("open", () => resolve({ ws, got }));
    ws.addEventListener("error", () => reject(new Error("refused")));
  });
}
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  return null;
}
const counters = (got) => got.filter((m) => m.startsWith("{")).map((m) => JSON.parse(m));

before(async () => {
  srv = await startServer();
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
});
after(() => srv?.stop());

test("signed out, or from another site, the live connection is refused", async () => {
  await assert.rejects(connect({ cookie: null }), /refused/);
  await assert.rejects(connect({ origin: "https://evil.example" }), /refused/);
  await assert.rejects(connect({ origin: null }), /refused/);
  // Not a WebSocket: says so.
  assert.equal((await fetch(srv.base + "/api/live", { headers: { cookie: ADMIN } })).status, 426);
});

test("a write is pushed to every open page at once, as the change counters only", async () => {
  const a = await connect(), b = await connect();
  const before = await (await fetch(srv.base + "/api/changes", { headers: { cookie: ADMIN } })).json();
  const w = await fetch(srv.base + "/api/db/set", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "suppliers/s1", data: { name: "Easters" } }) });
  assert.equal(w.status, 200);
  for (const p of [a, b]) {
    const c = await until(() => counters(p.got).find((m) => m.docs > before.docs));
    assert.ok(c, "told about the diary save: " + JSON.stringify(p.got));
    assert.deepEqual(Object.keys(c).sort(), ["accounts", "docs", "rota"], "counters only, no data");
  }
  // A rota change moves the rota counter.
  const s = await fetch(srv.base + "/api/rota/sites/cafe", { method: "PUT", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ minPeople: 2 }) });
  assert.equal(s.status, 200, await s.text());
  assert.ok(await until(() => counters(a.got).find((m) => m.rota > before.rota)), "told about the rota change");
  // Reads don't push anything.
  const n = a.got.length;
  await fetch(srv.base + "/api/db/get", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "suppliers/s1" }) });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(a.got.length, n);
  // Keep-alives are answered.
  a.ws.send("ping");
  assert.ok(await until(() => a.got.includes("pong")));
  a.ws.close(); b.ws.close();
});

test("a closed page is simply dropped; the next write still reaches the others", async () => {
  const a = await connect(), b = await connect();
  a.ws.close();
  await new Promise((r) => setTimeout(r, 200));
  await fetch(srv.base + "/api/db/set", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "suppliers/s2", data: { name: "Bidfood" } }) });
  assert.ok(await until(() => counters(b.got).length), "the open one is told");
  b.ws.close();
});

test("a burst of simultaneous diary saves reaches the exact committed revision on both hosts", async () => {
  const clients = await Promise.all([connect(), connect({ workspace: "rota" })]);
  try {
    const versions = await Promise.all(Array.from({ length: 24 }, async (_, i) => {
      const r = await fetch(srv.base + "/api/db/set", { method: "POST", headers: {
        "content-type": "application/json", cookie: ADMIN,
      }, body: JSON.stringify({ path: "handover/parallel-" + i, data: { text: "test" }, ifVersion: 0 }) });
      assert.equal(r.status, 200);
      return (await r.json()).ver;
    }));
    assert.equal(new Set(versions).size, versions.length);
    for (const client of clients) {
      assert.ok(await until(() => counters(client.got).some(m => m.docs === Math.max(...versions))));
      const seq = counters(client.got).map(m => m.docs);
      assert.deepEqual(seq, seq.toSorted((a, b) => a - b));
    }
  } finally { for (const { ws } of clients) ws.close(); }
});

test("staff wholesale writes immediately notify other open workspaces", async () => {
  const post = (path, body) => fetch(srv.base + path, { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify(body) });
  const created = await post("/api/admin/wholesale/customers", { business: "Live test shop", contact: "Test buyer", email: "live@example.test", address: "1 Test Road", postcode: "NR1 1AA", status: "Active" });
  assert.equal(created.status, 201);
  const { customer } = await created.json();
  const before = await (await fetch(srv.base + "/api/changes", { headers: { cookie: ADMIN } })).json();
  const { ws, got } = await connect();
  try {
    const order = await post("/api/staff-orders/orders", { customerId: customer.id, requestId: crypto.randomUUID(), source: "Phone", delivery: "Roastery collection", lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 1 }] });
    assert.equal(order.status, 201, await order.text());
    assert.ok(await until(() => counters(got).some(update => update.accounts > before.accounts)));
  } finally { ws.close(); }
});


test("trade writes skip Rota connections and polls, while staff grants still invalidate both", async () => {
  const write = (path, body, method = "POST") => fetch(srv.base + path, {
    method, headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify(body),
  });
  const created = await write("/api/admin/users", {
    name: "Workspace Staff", username: "workspace.staff", password: "test-staff-password", role: "staff",
  });
  assert.equal(created.status, 200, await created.clone().text());
  const { user } = await created.json();
  const login = await write("/api/auth/change", {
    username: "workspace.staff", password: "test-staff-password", newPassword: "updated-staff-password",
  });
  const STAFF = cookieOf(login);
  assert.ok(STAFF, await login.clone().text());
  const changes = () => fetch(srv.base + "/api/changes", { headers: { cookie: STAFF } }).then(r => r.json());
  const access = () => fetch(srv.base + "/api/auth/me", { headers: { cookie: STAFF } }).then(r => r.json());
  const trade = await connect(), rota = await connect({ workspace: "rota", cookie: STAFF });
  try {
    assert.equal((await access()).capabilities.staffOrders, false);
    const before = await changes();
    const customer = await write("/api/admin/wholesale/customers", {
      business: "Workspace test shop", contact: "Test buyer", email: "scope@example.test", status: "Active",
    });
    assert.equal(customer.status, 201, await customer.text());
    assert.ok(await until(() => counters(trade.got).some(c => c.accounts > before.accounts)));
    const afterTrade = await changes();
    assert.equal(afterTrade.rota, before.rota);
    assert.ok(afterTrade.accounts > before.accounts);
    rota.ws.send("ping");
    assert.ok(await until(() => rota.got.includes("pong")));
    assert.ok(counters(rota.got).every(c => c.accounts <= before.accounts));

    const path = "/api/admin/users/" + user.id + "/orders-access";
    const granted = await write(path, { ifVersion: 0, enabled: true }, "PUT");
    assert.equal(granted.status, 200, await granted.text());
    assert.ok(await until(() => counters(rota.got).some(c => c.rota > before.rota)));
    assert.equal((await access()).capabilities.staffOrders, true);
    const grantedChanges = await changes();
    assert.ok(grantedChanges.rota > before.rota);

    rota.ws.close();
    const revoked = await write(path, { ifVersion: 1, enabled: false }, "PUT");
    assert.equal(revoked.status, 200, await revoked.text());
    const reopened = await connect({ workspace: "rota", cookie: STAFF });
    try {
      assert.ok((await changes()).rota > grantedChanges.rota, "poll recovers a missed grant change");
      assert.equal((await access()).capabilities.staffOrders, false);
    } finally { reopened.ws.close(); }
  } finally { trade.ws.close(); rota.ws.close(); }
});
