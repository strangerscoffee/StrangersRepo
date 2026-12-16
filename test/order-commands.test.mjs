import assert from "node:assert/strict";
import { test } from "node:test";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

test("order status, command, refresh validators, audit and dispatch work have one outcome", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const id = "WS-" + "A".repeat(32);
  const order = { preview: false, customerId: null, business: "Test bakery", status: "New",
    delivery: "Roastery collection", createdAt: Date.now(), grams: 1000, lines: [], note: "" };
  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('order',?,?,1,?)")
    .bind(id, JSON.stringify(order), Date.now()).run();
  const path = "/api/admin/wholesale/orders/" + id;
  const key = crypto.randomUUID();
  const patch = (ifVersion, status, operation = key) => fixture.request(admin, path, "PATCH",
    { ifVersion, status, customerId: null }, fixture.cookie, { "idempotency-key": operation });
  const state = async () => db.prepare(`SELECT
    (SELECT version FROM wholesale_preview WHERE id=?) version,
    (SELECT count(*) FROM order_commands) commands,
    (SELECT count(*) FROM audit_log WHERE kind='wholesale_order_status') audits,
    (SELECT count(*) FROM wholesale_auto_invoices) intents,
    (SELECT revision FROM workspace_revisions WHERE scope='orders') orders,
    (SELECT revision FROM workspace_revisions WHERE scope='overview') workforce,
    (SELECT revision FROM workspace_revisions WHERE scope='overviewTrade') trade`).bind(id).first();
  const before = await state();
  const pair = await Promise.all([patch(1, "Preparing"), patch(1, "Preparing")]);
  for (const response of pair) {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.equal(JSON.parse(text).order.version, 2);
  }
  const after = await state();
  assert.deepEqual([after.version, after.commands, after.audits, after.intents], [2, 1, 1, 0]);
  assert.notEqual(before.orders, after.orders);
  assert.notEqual(before.trade, after.trade);
  assert.equal(before.workforce, after.workforce);
  assert.equal((await patch(1, "Ready")).status, 409);
  assert.equal((await patch(2, "Dispatched")).status, 409);
  assert.equal((await patch(1, "Preparing", crypto.randomUUID())).status, 409);
  assert.deepEqual(await state(), after);
  // Force the final intent write to fail. The preceding order, receipt,
  // audit, email and validators must all roll back even after the CAS won.
  await db.prepare("INSERT INTO wholesale_auto_invoicing(id,data,version,updated_at) VALUES (1,?,1,1)")
    .bind(JSON.stringify({ issue: true, since: 1 })).run();
  await db.prepare(`CREATE TRIGGER fail_intent BEFORE INSERT ON wholesale_auto_invoices
    BEGIN SELECT RAISE(ABORT,'fixture failed intent'); END`).run();
  const dispatch = crypto.randomUUID();
  assert.equal((await patch(2, "Dispatched", dispatch)).status, 500);
  assert.deepEqual(await state(), after);
  await db.prepare("DROP TRIGGER fail_intent").run();
  assert.equal((await patch(2, "Dispatched", dispatch)).status, 200);
  const committed = await state();
  assert.deepEqual([committed.version, committed.commands, committed.audits, committed.intents], [3, 2, 2, 1]);
  assert.equal((await patch(1, "Preparing")).status, 409, "never replay a superseded result");
  assert.equal((await patch(2, "Dispatched", dispatch)).status, 200);
  assert.deepEqual(await state(), committed);
});
