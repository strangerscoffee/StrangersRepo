import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { migrateRoasting } from "../src/roastingLedger.ts";

const line = (productId, quantity = 1, grams = 1000) => ({ productId, grams, quantity });

async function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE wholesale_preview(kind TEXT, id TEXT, data TEXT, PRIMARY KEY(kind,id));
    CREATE TABLE insights_stock_counts(coffee TEXT PRIMARY KEY, grams INTEGER NOT NULL);`);
  const install = () => migrateRoasting({ prepare: sql => sql, batch: statements => statements.forEach(sql => db.exec(sql)) });
  await install();
  const upsert = db.prepare(`INSERT INTO wholesale_preview(kind,id,data) VALUES(?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data`);
  const order = (fields, id = "one", kind = "order") => upsert.run(kind, id, JSON.stringify({
    status: "Preparing", preview: false, lines: [line("a"), line("b", 2)], ...fields,
  }));
  const stock = coffee => db.prepare("SELECT revision,dirty FROM roasting_stock_state WHERE coffee=?").get(coffee);
  const count = coffee => db.prepare(`INSERT INTO insights_stock_counts VALUES(?,1000)
    ON CONFLICT(coffee) DO UPDATE SET grams=excluded.grams`).run(coffee);
  const rows = () => db.prepare("SELECT coffee,revision,dirty FROM roasting_stock_state ORDER BY coffee").all().map(Object.values);
  return { db, order, stock, count, rows, install };
}

test("a packing change rejects a count based on the old stock revision even before the first count", async t => {
  const { db, order, stock, count, rows, install } = await fixture(t);
  order({});
  const revision = stock("a")?.revision ?? 0;
  assert.deepEqual(rows(), []);
  order({ packedLines: [0] });
  assert.deepEqual(rows(), [["a", 1, 1]]);
  const stale = db.prepare(`INSERT INTO insights_stock_counts SELECT 'a',1000
    WHERE COALESCE((SELECT revision FROM roasting_stock_state WHERE coffee='a'),0)=?`).run(revision);
  assert.equal(stale.changes, 0);
  count("a");
  await install();
  assert.deepEqual(rows(), [["a", 2, 0]]);
  order({ packedLines: [1, 0] });
  assert.deepEqual(rows(), [["a", 2, 0], ["b", 1, 1]]);
  count("b");
  order({ packedLines: [0, 1] });
  order({ status: "Ready" });
  order({ status: "Ready", trackingUrl: "new-tracking" });
  order({ status: "Dispatched" });
  assert.deepEqual(rows(), [["a", 2, 0], ["b", 2, 0]]);
  order({ status: "Preparing", packedLines: [1] });
  assert.deepEqual(rows(), [["a", 3, 1], ["b", 2, 0]]);
  order({ status: "New" });
  assert.deepEqual(rows(), [["a", 3, 1], ["b", 3, 1]]);
});

test("editing a ready order checks net packed grams for repeated coffees and changes only affected rows", async t => {
  const { order, count, rows } = await fixture(t);
  const ready = (...lines) => order({ status: "Ready", lines });
  ready(line("a", 2, 250), line("b"), line("a", 2, 250));
  count("a");
  count("b");
  ready(line("b", 2), line("a"));
  assert.deepEqual(rows(), [["a", 2, 0], ["b", 3, 1]]);
  ready(line("b", 2), line("c"));
  assert.deepEqual(rows(), [["a", 3, 1], ["b", 3, 1], ["c", 1, 1]]);
  ready(line("b", 2), line("c", 3));
  assert.deepEqual(rows(), [["a", 3, 1], ["b", 3, 1], ["c", 2, 1]]);
});

test("inactive orders, unrelated tables, rollback and deletion preserve a consistent stock history", async t => {
  const { db, order, rows } = await fixture(t);
  const ready = { status: "Ready" };
  order(ready, "ignored", "catalogue");
  order({ ...ready, preview: true });
  order({ ...ready, skipped: {} });
  order({ ...ready, deletedAt: 1 });
  order({ status: "Cancelled", packedLines: [1] });
  assert.deepEqual(rows(), []);
  order(ready);
  const active = [["a", 1, 1], ["b", 1, 1]];
  assert.deepEqual(rows(), active);
  db.exec("BEGIN");
  order({ ...ready, deletedAt: 1 });
  assert.deepEqual(rows(), [["a", 2, 1], ["b", 2, 1]]);
  db.exec("ROLLBACK");
  assert.deepEqual(rows(), active);
  db.exec("DELETE FROM wholesale_preview WHERE kind='order'");
  assert.deepEqual(rows(), [["a", 2, 1], ["b", 2, 1]]);
});

test("a packed line with uncertain weight invalidates only that coffee, even when the known weights balance", async t => {
  const { order, stock, count } = await fixture(t);
  const fields = { status: "Ready", lines: [line("a"), line("b")] };
  order(fields);
  count("b");
  for (const malformed of [{ grams: 1000 }, { quantity: 1 }, { grams: 0, quantity: 1 },
    { grams: "250", quantity: 1 }, { grams: 250, quantity: -1 }, { grams: 250, quantity: true }]) {
    count("a");
    order({ ...fields, lines: [...fields.lines, { productId: "a", ...malformed }] });
    assert.equal(stock("a").dirty, 1);
    assert.equal(stock("b").dirty, 0);
    count("a");
    order(fields);
    assert.equal(stock("a").dirty, 1, "removing an unknown packed amount also requires a count");
  }
});
