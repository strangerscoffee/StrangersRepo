import assert from "node:assert/strict";
import { test } from "node:test";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

test("a standing command replays only the parent revision it rolled over or deferred", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const customerId = "WC-" + "A".repeat(32);
  const seed = (kind, id, record) => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES (?,?,?,1,?)")
    .bind(kind, id, JSON.stringify(record), Date.now()).run();
  await seed("customer", customerId, { business: "Test bakery", contact: "Sam", email: "sam@example.com", status: "Active" });
  const line = { productId: "campo", pack: "kilo", grind: "beans", grams: 1000, quantity: 1, price: 1800 };
  const setup = async (letter, status, lineItem = line) => {
    const id = "WS-" + letter.repeat(32), key = crypto.randomUUID();
    await seed("order", id, { preview: false, customerId, business: "Test bakery", status: "New", createdAt: Date.now(),
      dispatchDate: "2030-01-01", standing: { every: 1, seriesId: id, run: 1 }, delivery: "Roastery collection",
      grams: 1000, packs: 1, totalPence: 1800, lines: [lineItem], note: "" });
    const send = () => fixture.request(admin, "/api/admin/wholesale/orders/" + id, "PATCH",
      { ifVersion: 1, status, customerId }, fixture.cookie, { "idempotency-key": key });
    const receipt = () => db.prepare("SELECT version FROM order_commands WHERE operation=? AND order_id=?").bind(key, id).first("version");
    return { id, send, receipt };
  };
  for (const [letter, status, blocked] of [["A", "Dispatched", false], ["B", "Cancelled", true]]) {
    const { id, send, receipt } = await setup(letter, status, blocked ? { ...line, productId: "missing" } : line);
    const execute = async () => {
      const response = await send(), text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text).order;
    };
    const saved = await execute();
    assert.equal(saved.version, 3);
    assert.equal(await receipt(), 3);
    if (blocked) assert.equal(saved.standingIssue.code, "catalogue_changed");
    else assert.ok(saved.nextRunId);
    assert.deepEqual(await execute(), saved);
    assert.equal(await db.prepare("SELECT COUNT(*) FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.previousRunId')=?")
      .bind(id).first("COUNT(*)"), blocked ? 0 : 1);
    await db.prepare("UPDATE wholesale_preview SET version=version+1 WHERE kind='order' AND id=?").bind(id).run();
    assert.equal((await send()).status, 409);
  }

  // A failure inserting the child must roll both parent and receipt back to
  // the already committed status update. Recovery is a separate operation.
  const interrupted = await setup("D", "Cancelled");
  await db.prepare(`CREATE TRIGGER fail_standing_run BEFORE INSERT ON wholesale_preview
    WHEN NEW.kind='order' AND json_extract(NEW.data,'$.previousRunId') IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'fixture failed standing run'); END`).run();
  assert.equal((await interrupted.send()).status, 500);
  await db.prepare("DROP TRIGGER fail_standing_run").run();
  assert.equal(await interrupted.receipt(), 2);
  const parent = await db.prepare("SELECT version,data FROM wholesale_preview WHERE kind='order' AND id=?")
    .bind(interrupted.id).first();
  assert.equal(parent.version, 2);
  assert.equal(JSON.parse(parent.data).nextRunId, undefined);

  // Simulate another writer winning between status save and rollover.
  const { id, send, receipt } = await setup("C", "Cancelled");
  await db.prepare(`CREATE TRIGGER competing_order_update AFTER INSERT ON order_commands
    BEGIN UPDATE wholesale_preview SET version=version+1 WHERE kind='order' AND id=NEW.order_id; END`).run();
  assert.equal((await send()).status, 200);
  assert.equal(await receipt(), 2, "never claim the concurrent writer's revision");
  assert.equal(await db.prepare("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?").bind(id).first("version"), 3);
  assert.equal((await send()).status, 409);
});
