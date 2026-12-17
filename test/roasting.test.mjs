// Roasting Hub contract against an isolated local Worker, real D1 triggers and KV backups.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addDays, ukDay } from "../src/insightsMath.ts";
import { SETUP_CODE, startServer } from "./harness.mjs";

let srv, admin;
const hub = "/api/admin/roasting";
const insights = "/api/admin/wholesale/insights";
const cookieOf = r => r.headers.getSetCookie().find(c => /^sfbb_session=[\w-]/.test(c))?.split(";")[0];

async function call(method, path, body, cookie = admin, headers = {}) {
  const res = await fetch(srv.base + path, {
    method, headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json(), cookie: cookieOf(res), cache: res.headers.get("cache-control") };
}
async function expect(pending, status = 200) {
  const response = await pending;
  assert.equal(response.status, status, JSON.stringify(response.data).slice(0, 400));
  return response.data;
}
const plan = (params = "") => expect(call("GET", hub + params));
const row = (snapshot, coffee) => snapshot.rows.find(r => r.coffee === coffee);
const command = (action, fields) => ({ action, requestId: crypto.randomUUID(), ...fields });
const send = body => call("POST", hub, body);
const save = async (action, fields) => assert.equal((await expect(send(command(action, fields)))).ok, true);

async function addLot(coffee, code, grams) {
  await save("lot", { coffee, code, supplier: "Test Estate", grams });
  const record = (await plan()).lots.find(l => l.coffee === coffee && l.code === code);
  assert.equal(record.availableGrams, grams);
  return record;
}
const roast = (lot, status) => command("batch", {
  lotId: lot.id, ifVersion: lot.version, greenGrams: 10000, roastedGrams: 8200, status, note: "Test roast",
});

before(async () => {
  srv = await startServer();
  const setup = await call("POST", "/api/auth/setup", {
    name: "Hub Owner", username: "hub.owner", password: "fixture-password", code: SETUP_CODE,
  });
  admin = setup.cookie;
  assert.ok(admin);
});
after(() => srv?.stop());

test("only the current Admin session can read the plan or commit a roast", async () => {
  const employee = await expect(call("POST", "/api/admin/users", {
    name: "Shift Manager", username: "shift.manager", role: "manager",
  }));
  const login = await call("POST", "/api/auth/change", {
    username: "shift.manager", password: employee.password, newPassword: "changed-fixture-password",
  }, null);
  assert.equal(login.status, 200);
  assert.ok(login.cookie);
  const input = command("lot", { coffee: "brazil", code: "BLOCKED", supplier: "Test Estate", grams: 20000 });
  for (const [method, body] of [["GET", undefined], ["POST", input]]) {
    await expect(call(method, hub, body, null), 401);
    await expect(call(method, hub, body, login.cookie), 403);
    const mismatch = await expect(call(method, hub, body, admin, { "x-expected-user-id": login.data.user.id }), 409);
    assert.equal(mismatch.code, "session_changed");
  }
  assert.equal((await call("GET", hub)).cache, "no-store");
  assert.equal(srv.readSql("SELECT * FROM roasting_lots WHERE code='BLOCKED'").length, 0);
  await expect(call("GET", hub + "?ahead=-1"), 400);
  await expect(call("GET", hub + "?undated=true"), 400);
  await expect(call("DELETE", hub), 405);
});

test("the live plan deducts usable stock once and shares batch settings with Insights", async () => {
  const coffee = "brazil", today = ukDay(Date.now());
  const bag = (quantity, grams = 1000) => ({ productId: coffee, title: "Bom Jesus", quantity, grams });
  const orders = [
    { status: "Preparing", packedLines: [1], lines: [bag(7), bag(3)] },
    { dispatchDate: addDays(today, -1), lines: [bag(5, 250)] },
    { dispatchDate: addDays(today, 1) }, { dispatchDate: null },
    { preview: true }, { status: "Cancelled" }, { status: "Ready" }, { skipped: true }, { deletedAt: 1 },
  ];
  await srv.sqlAsync(orders.map((patch, i) => {
    const order = { status: "New", preview: false, business: "Test Cafe", dispatchDate: today,
      createdAt: Date.now(), lines: [bag(1)], customerSnapshot: { email: "private@example.test" }, ...patch };
    return "INSERT INTO wholesale_preview (kind,id,data,version,updated_at) VALUES ('order','order-" + i +
      "','" + JSON.stringify(order).replaceAll("'", "''") + "',1,1)";
  }).join(";\n"));
  const first = await plan(), current = row(first, coffee);
  assert.equal(first.today, today);
  assert.deepEqual([first.orderCount, first.demandGrams, current.overdueGrams, current.futureGrams, current.undatedGrams],
    [2, 8250, 1250, 1000, 1000]);
  assert.doesNotMatch(JSON.stringify(first), /private@example/);
  assert.equal(first.settings.yieldGrams, null, "unconfirmed default yield must not drive production");
  assert.deepEqual([current.stockGrams, current.remainingGrams, current.batchesNeeded], [null, null, null]);
  assert.equal((await plan("?ahead=1&undated=1")).demandGrams, 10250);

  const historyUntil = addDays(today, -30);
  const original = await expect(call("PUT", insights + "/settings", {
    batchKg: 9, yieldKg: 7, ifVersion: first.settings.version, historyUntil,
  }));
  const settings = { chargeGrams: 10000, yieldGrams: 8000, ifVersion: original.version };
  await expect(send(command("settings", { ...settings, yieldGrams: 10100 })), 400);
  await save("settings", settings);
  await expect(send(command("settings", settings)), 409);
  const shared = await expect(call("GET", insights + "/settings"));
  assert.deepEqual([shared.batchKg, shared.yieldKg, shared.historyUntil], [10, 8, historyUntil]);

  const count = { coffee, grams: 0, ifVersion: current.stockVersion, countedDay: today };
  await save("stock", count);
  await expect(send(command("stock", count)), 409);
  assert.equal(row(await plan(), coffee).batchesNeeded, 2, "a counted zero is distinct from a missing count");
  const inventory = await expect(call("GET", insights + "/stock"));
  const version = inventory.counts.find(c => c.coffee === coffee).version;
  await expect(call("PUT", insights + "/stock", { coffee, grams: 250, ifVersion: version, countedDay: today }));
  const counted = row(await plan(), coffee);
  assert.deepEqual([counted.stockGrams, counted.remainingGrams, counted.batchesNeeded], [250, 8000, 1]);
  await srv.sqlAsync("UPDATE wholesale_preview SET version=version+1,data=json_set(data,'$.packedLines',json('[0,1]')) WHERE kind='order' AND id='order-0'");
  const packed = row(await plan(), coffee);
  assert.equal(packed.demandGrams, 1250);
  assert.deepEqual([packed.stockChanged, packed.stockGrams, packed.batchesNeeded], [true, null, null]);
  await expect(send(command("stock", { ...count, ifVersion: counted.stockVersion })), 409);
});

test("a held batch consumes green once, releases once and remains traceable through the backup", async () => {
  const coffee = "colombia", lot = await addLot(coffee, "CO-345", 25000);
  await expect(send(command("lot", { coffee, code: "co-345", supplier: "Test Estate", grams: 25000 })), 409);
  await save("stock", { coffee, countedDay: ukDay(Date.now()), grams: 500, ifVersion: row(await plan(), coffee).stockVersion });
  const input = roast(lot, "held");
  for (const result of await Promise.all([send(input), send(input)])) assert.equal((await expect(result)).ok, true);
  await expect(send({ ...input, roastedGrams: 8100 }), 409);
  const held = await plan("?q=co-345"), original = row(held, coffee);
  assert.equal(held.batches.length, 1);
  const [batch] = held.batches;
  assert.deepEqual([batch.lotId, batch.operator, batch.status, batch.supplier], [lot.id, "Hub Owner", "held", "Test Estate"]);
  assert.deepEqual([original.greenGrams, original.heldGrams, original.releasedGrams, original.stockGrams], [15000, 8200, 0, 500]);

  const release = command("release", { batchId: batch.id });
  await expect(send(release));
  await expect(send(release));
  await expect(send(command("release", { batchId: batch.id })), 409);
  const released = await plan("?q=" + encodeURIComponent(batch.code));
  const fresh = row(released, coffee);
  assert.equal(released.batches[0].status, "released");
  assert.deepEqual([fresh.greenGrams, fresh.heldGrams, fresh.releasedGrams, fresh.stockGrams], [15000, 0, 8200, 8700]);
  await expect(send(command("stock", { coffee, countedDay: ukDay(Date.now()), grams: 500, ifVersion: original.stockVersion })), 409);
  const filtered = await plan("?q=no-such-batch");
  assert.equal(filtered.batches.length, 0);
  assert.equal(row(filtered, coffee).releasedGrams, 8200, "filtering batch history must not change the plan");

  const { backup } = await expect(call("POST", "/api/admin/backups"));
  const { roasting } = await expect(call("GET", "/api/admin/backups/" + backup.id));
  assert.equal(roasting.lots.find(l => l.id === lot.id).grams, 15000);
  assert.equal(roasting.batches.find(b => b.id === batch.id).lot_id, lot.id);
  assert.equal(roasting.stockState.find(s => s.coffee === coffee).revision, fresh.stockVersion);
  for (const event of [input, release]) {
    assert.equal(roasting.events.filter(e => e.request_id === event.requestId).length, 1);
  }
});

test("two different batch requests for one lot version cannot overdraw green stock", async () => {
  const coffee = "ethiopia", lot = await addLot(coffee, "ET-7", 12000);
  await expect(send({ ...roast(lot, "released"), roastedGrams: 10001 }), 400);
  const before = row(await plan(), coffee);
  const results = await Promise.all([send(roast(lot, "released")), send(roast(lot, "released"))]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const snapshot = await plan("?q=ET-7");
  assert.equal(snapshot.batches.length, 1);
  const rowAfter = row(snapshot, coffee);
  assert.equal(rowAfter.stockGrams, null, "a release cannot confirm an unknown opening balance");
  assert.deepEqual([rowAfter.greenGrams, rowAfter.releasedGrams], [2000, 8200]);
  await expect(send(command("stock", { coffee, countedDay: snapshot.today, ifVersion: before.stockVersion, grams: 0 })), 409);
  const updated = snapshot.lots.find(l => l.id === lot.id);
  await expect(send(roast(updated, "released")), 409);
  await expect(send(command("recount", { lotId: lot.id, ifVersion: lot.version, grams: 2500 })), 409);
  await save("recount", { lotId: lot.id, ifVersion: updated.version, grams: 2500 });
  assert.equal(row(await plan(), coffee).greenGrams, 2500);
});

test("a failed batch transaction rolls back the request ID, green deduction and roast entry together", async () => {
  const coffee = "decaf", lot = await addLot(coffee, "DC-201", 11000);
  const input = roast(lot, "held");
  await srv.sqlAsync("CREATE TRIGGER fail_roast AFTER INSERT ON roasting_batches BEGIN SELECT RAISE(ABORT,'test rollback'); END");
  try {
    const response = await send(input);
    assert.ok(response.status >= 500, JSON.stringify(response.data));
    assert.equal(srv.readSql("SELECT * FROM roasting_events WHERE request_id='" + input.requestId + "'").length, 0);
    const failed = await plan("?q=DC-201");
    assert.equal(row(failed, coffee).greenGrams, 11000);
    assert.deepEqual(failed.batches, []);
  } finally {
    await srv.sqlAsync("DROP TRIGGER fail_roast");
  }
  await expect(send(input));
  assert.equal(row(await plan(), coffee).greenGrams, 1000);
});

test("a prior-day hold stays visible and counts only upon release, with whole charges per lot", async () => {
  const { settings } = await plan();
  if (settings.chargeGrams !== 10000) {
    await save("settings", {chargeGrams:10000,yieldGrams:8000,ifVersion:settings.version});
  }
  const coffee = "brazil", lot = await addLot(coffee,"BR-A",15000);
  await addLot(coffee,"BR-B",5000);
  const batch = roast(lot,"held");
  await expect(send(batch));
  await srv.sqlAsync(`UPDATE roasting_batches SET day='2024-01-01',at=1704103200000 WHERE id='${batch.requestId}'`);
  const onHold = await plan("?held=1"), detail = row(onHold,coffee);
  assert.ok(onHold.heldCount > 0);
  assert.ok(onHold.batches.some(b => b.id === batch.requestId));
  assert.ok(onHold.batches.every(b => b.status === "held"));
  assert.deepEqual([detail.greenGrams,detail.greenBatches,detail.heldGrams,detail.batchCount],[10000,0,8200,0]);
  await save("stock", {coffee,grams:0,ifVersion:detail.stockVersion,countedDay:onHold.today});
  await save("release", {batchId:batch.requestId});
  const current = await plan("?held=1");
  assert.equal(current.heldCount,onHold.heldCount-1);
  assert.equal(row(current,coffee).releasedGrams,8200);
  assert.equal(row(current,coffee).stockGrams,8200);
});

test("an overnight count form cannot refresh stale stock, but a lost acknowledgement can still be retried", async () => {
  const coffee = "house", snapshot = await plan(), yesterday = addDays(snapshot.today, -1);
  const fields = { coffee, grams: 1100, ifVersion: row(snapshot, coffee).stockVersion };
  await expect(send(command("stock", fields)), 400);
  await expect(send(command("stock", { ...fields, countedDay: yesterday })), 409);
  const input = command("stock", { ...fields, countedDay: snapshot.today });
  await expect(send(input));
  // Simulate the next London day without changing the Worker clock.
  await srv.sqlAsync(`
    UPDATE roasting_events SET payload=json_set(payload,'$.countedDay','${yesterday}') WHERE request_id='${input.requestId}';
    UPDATE insights_stock_counts SET counted_day='${yesterday}' WHERE coffee='${coffee}'`);
  const prior = row(await plan(), coffee);
  const retry = { ...input, countedDay: yesterday };
  await expect(send(retry));
  await expect(send({ ...retry, grams: 1200 }), 409);
  await expect(send(command("stock", { ...fields, countedDay: yesterday, ifVersion: prior.stockVersion })), 409);
  const current = row(await plan(), coffee);
  assert.deepEqual([current.countedDay, current.stockVersion, current.stockGrams, current.lastStockGrams],
    [yesterday, prior.stockVersion, null, 1100]);
});

test("tracing a green lot uses its ID before filtering or limiting the batch ledger", async () => {
  const selected = await addLot("brazil", "Shared-01", 24000);
  const other = await addLot("colombia", "Shared-01", 24000);
  await expect(send(roast(selected, "held")));
  await expect(send(roast(other, "released")));
  const broad = await plan("?q=shared-01");
  assert.equal(broad.batches.length, 2);
  const trace = "?lotId=" + selected.id;
  const result = await plan(trace);
  assert.deepEqual(result.batches.map(b => b.lotId), [selected.id]);
  assert.deepEqual(result.rows, broad.rows, "tracing never changes production totals");
  assert.deepEqual((await plan(trace + "&q=Test+Estate&held=1")).batches, result.batches);
  assert.deepEqual((await plan(trace + "&q=absent")).batches, []);
  assert.deepEqual((await plan("?lotId=" + other.id + "&held=1")).batches, []);
  await expect(call("GET", hub + "?lotId="), 400);
  await expect(call("GET", hub + "?lotId=Shared-01"), 400);
  const target = result.batches[0];
  const exact = "?batchCode=" + target.code;
  await srv.sqlAsync(`UPDATE roasting_batches SET note='${target.code}' WHERE lot_id='${other.id}'`);
  assert.equal((await plan("?q=" + target.code)).batches.length, 2, "a mention in a note is not a batch identity");
  assert.deepEqual((await plan(exact)).batches, [target]);
  assert.deepEqual((await plan(exact + "&lotId=" + other.id)).batches, []);
  await expect(call("GET", hub + "?batchCode=RH-123"), 400);
  await expect(call("GET", hub + "?batchCode="), 400);
});
