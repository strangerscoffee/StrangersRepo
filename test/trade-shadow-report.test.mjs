import assert from "node:assert/strict";
import { test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const path = "/api/admin/reporting/trade-shadow";
const scope = "trade-active-orders-shadow-v2";
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const summerNight = Date.parse("2026-06-01T23:30:00.000Z");
const savedOrder = { status: "New", preview: false, createdAt: summerNight, date: "2026-06-01", dispatchDate: "2026-06-05", packs: 3, grams: 2250, pence: 5410 };
const fixture = [
  ["shadow-new", { ...savedOrder, deliveryPence: 400 }],
  ["shadow-ready", { ...savedOrder, status: "Ready", packs: 1, grams: 250, totalPence: 0 }],
  ["shadow-legacy", { ...savedOrder, status: "Preparing", createdAt: null, date: "2026-06-03", dispatchDate: null, grams: -1 }],
  ["shadow-winter", { ...savedOrder, createdAt: Date.parse("2026-12-01T23:30:00.000Z"), packs: 0, grams: 0, pence: 0 }],
  ["shadow-preview", { ...savedOrder, preview: true }],
  ["shadow-deleted", { ...savedOrder, deletedAt: summerNight }],
  ["shadow-cancelled", { ...savedOrder, status: "Cancelled" }],
  ["shadow-dispatched", { ...savedOrder, status: "Dispatched" }],
];

const cookieOf = response => response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(";")[0];

test("Admin can rebuild and compare an active trade report at one revision without altering orders", { timeout: 90000 }, async t => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const call = (method, endpoint, cookie, body) => fetch(srv.base + endpoint, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const admin = cookieOf(await call("POST", "/api/auth/setup", null, {
    code: SETUP_CODE, name: "Report Owner", username: "report.owner", password: "owner-test-password",
  }));
  await call("POST", "/api/admin/users", admin, {
    name: "Report Staff", username: "report.staff", role: "staff", password: "staff-test-password",
  });
  const staff = cookieOf(await call("POST", "/api/auth/change", null, {
    username: "report.staff", password: "staff-test-password", newPassword: "staff-new-test-password",
  }));
  assert.equal((await call("GET", path)).status, 401);
  assert.equal((await call("GET", path, staff)).status, 403);
  assert.equal((await call("POST", path, staff)).status, 403);
  assert.equal((await call("GET", path, admin)).headers.get("cache-control"), "no-store");
  assert.equal((await (await call("GET", path, admin)).json()).status, "unbuilt");

  await srv.sqlAsync(`INSERT INTO wholesale_preview (kind, id, data, version, updated_at) VALUES ${fixture.map(([id, order]) =>
    `('order', ${quote(id)}, ${quote(JSON.stringify(order))}, 1, ${summerNight})`).join(",")}`);
  const rebuild = () => call("POST", path, admin).then(async response => {
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  });
  const verify = () => call("GET", path, admin).then(response => response.json());
  const before = await srv.sqlAsync("SELECT id, version, data FROM wholesale_preview WHERE kind='order' ORDER BY id");
  const liveBefore = await (await call("GET", "/api/changes", admin)).json();
  const built = await rebuild();
  assert.equal(built.status, "rebuilt");
  assert.equal(built.orderCount, 4);
  const checked = await verify();
  assert.equal(checked.status, "matching");
  assert.equal(checked.sourceRevision, built.sourceRevision);
  assert.equal(checked.snapshotRevision, built.sourceRevision);
  assert.deepEqual(checked.differences, { missing: 0, extra: 0, changed: 0 });
  assert.deepEqual(checked.creationDays, [
    { creationDay: "2026-06-02", orders: 2, bags: 4, grams: 2500, pence: 5810 },
    { creationDay: "2026-06-03", orders: 1, bags: 3, grams: null, pence: 5410 },
    { creationDay: "2026-12-01", orders: 1, bags: 0, grams: 0, pence: 0 },
  ]);
  const noDifferences = { differences: { missing: 0, extra: 0, changed: 0 }, examples: [] };
  assert.deepEqual(checked.operational, { orders: noDifferences, statusDispatchTotals: noDifferences });
  assert.deepEqual(await (await call("GET", "/api/changes", admin)).json(), liveBefore);
  assert.deepEqual(await srv.sqlAsync("SELECT id, version, data FROM wholesale_preview WHERE kind='order' ORDER BY id"), before);

  // A version-matched report can have intact order IDs and bad operational fields.
  // Isolate this mismatch by leaving the original status and date totals intact.
  await srv.sqlAsync(`UPDATE reporting_open_orders SET status = 'Ready', day = '2026-06-06', grams = 1 WHERE id = 'shadow-new'`);
  const wrongFields = await verify();
  assert.equal(wrongFields.status, "mismatch");
  assert.equal(wrongFields.sourceRevision, built.sourceRevision);
  assert.deepEqual(wrongFields.differences, noDifferences.differences);
  assert.deepEqual(wrongFields.creationDays, checked.creationDays);
  assert.deepEqual(wrongFields.operational.orders, {
    differences: { missing: 0, extra: 0, changed: 1 },
    examples: [{ id: "shadow-new", difference: "changed", fields: ["status", "dispatchDay", "grams"] }],
  });
  assert.deepEqual(wrongFields.operational.statusDispatchTotals, noDifferences);
  await srv.sqlAsync(`UPDATE reporting_open_orders SET status = 'New', day = '2026-06-05', grams = 2250 WHERE id = 'shadow-new';
    UPDATE reporting_order_totals SET orders = 10, grams = 1 WHERE status = 'New' AND day = '2026-06-05'`);
  const wrongTotal = await verify();
  assert.equal(wrongTotal.status, "mismatch");
  assert.equal(wrongTotal.snapshotRevision, wrongTotal.sourceRevision);
  assert.deepEqual(wrongTotal.operational.orders, noDifferences);
  assert.deepEqual(wrongTotal.operational.statusDispatchTotals, {
    differences: { missing: 0, extra: 0, changed: 1 },
    examples: [{ status: "New", dispatchDay: "2026-06-05", difference: "changed", fields: ["orders", "grams"] }],
  });

  // A different order ID can leave daily totals identical. Verification still catches the discrepancy.
  await srv.sqlAsync(`UPDATE reporting_order_totals SET orders = 2, grams = 2250 WHERE status = 'New' AND day = '2026-06-05';
    UPDATE reporting_insights SET data = json_set(data, '$.orders[1].id', 'shadow-unrelated') WHERE scope = '${scope}'`);
  const mismatch = await verify();
  assert.equal(mismatch.status, "mismatch");
  assert.deepEqual(mismatch.creationDays, checked.creationDays);
  assert.deepEqual(mismatch.differences, { missing: 1, extra: 1, changed: 0 });
  assert.deepEqual(mismatch.operational, checked.operational);
  assert.deepEqual(mismatch.sourceCreationDays, mismatch.creationDays);
  assert.deepEqual(mismatch.examples, [
    { id: "shadow-unrelated", difference: "extra" },
    { id: "shadow-new", difference: "missing" },
  ]);

  await srv.sqlAsync("UPDATE wholesale_preview SET data = json_set(data, '$.status', 'Dispatched'), version = version + 1 WHERE id = 'shadow-new'");
  const stale = await verify();
  assert.equal(stale.status, "stale");
  assert.ok(stale.sourceRevision > stale.snapshotRevision);
  assert.equal(stale.snapshotRevision, built.sourceRevision);
  assert.equal(stale.creationDays, undefined);
  const next = await rebuild();
  assert.equal(next.orderCount, 3);
  const current = await verify();
  assert.equal(current.status, "matching");
  assert.deepEqual(current.creationDays[0], { creationDay: "2026-06-02", orders: 1, bags: 1, grams: 250, pence: 0 });
});
