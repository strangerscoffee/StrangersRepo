import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const bundle = async name => {
  const { outputFiles: [code] } = await build({ entryPoints: ["src/" + name + ".ts"],
    bundle: true, write: false, format: "esm", platform: "node" });
  return import("data:text/javascript;base64," + Buffer.from(code.contents).toString("base64"));
};

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE wholesale_preview(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE crm_account_records(customer TEXT,due TEXT,source TEXT,mode TEXT,kind TEXT,complete INTEGER);`);
  const chunks = [];
  const DB = remoteDatabase("0".repeat(32), "00000000-0000-0000-0000-000000000000", "fixture", async (_url, req) => {
    const { batch } = JSON.parse(req.body);
    db.exec("BEGIN");
    try {
      const result = batch.map(({ sql, params }) => {
        const results = db.prepare(sql).all(...params);
        if (sql.startsWith("SELECT COUNT(*) AS n,MAX(id)")) chunks.push(results[0].n);
        return { success: true, results };
      });
      db.exec("COMMIT");
      return Response.json({ success: true, result });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  return { db, DB, chunks };
}

test("compact CRM facts backfill in bounded ranges and follow corrections, cancellation and removal atomically", async t => {
  const { db, DB, chunks } = fixture(t);
  const { migrateCrmOrderFacts } = await bundle("crmOrderFacts");
  db.exec(`INSERT INTO wholesale_preview(kind,id,data)
    WITH RECURSIVE orders(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM orders WHERE i<2010)
    SELECT 'order',printf('%04d',i),json_object('customerId','a','status','Dispatched','preview',0,'createdAt',42,
      'pence',500,'deliveryPence',100,'note','Private delivery detail') FROM orders`);
  await migrateCrmOrderFacts(DB);
  assert.deepEqual(chunks, [1000, 1000, 10]);
  // Simulate an interrupted backfill and two cold Workers resuming it. Even
  // before conflict handling, each missing fact should be inserted only once.
  db.exec(`DELETE FROM crm_order_facts WHERE order_id='0500';
    CREATE TRIGGER reject_duplicate_fact BEFORE INSERT ON crm_order_facts
    WHEN EXISTS (SELECT 1 FROM crm_order_facts WHERE order_id=NEW.order_id)
    BEGIN SELECT RAISE(ABORT,'recomputed existing fact'); END;`);
  await Promise.all([migrateCrmOrderFacts(DB), migrateCrmOrderFacts(DB)]);
  db.exec("DROP TRIGGER reject_duplicate_fact");
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM crm_order_facts").get().n;
  const one = () => db.prepare("SELECT * FROM crm_order_facts WHERE order_id='0500'").get();
  assert.equal(count(), 2010);
  assert.equal(one().total_pence, 600);
  assert.doesNotMatch(JSON.stringify(one()), /Private delivery detail/);
  const update = db.prepare("UPDATE wholesale_preview SET data=json_patch(data,?) WHERE kind='order' AND id='0500'");
  const edit = patch => update.run(JSON.stringify(patch));
  edit({ createdAt: 50, customerId: "b", previousRunId: "previous", dispatchDate: "2027-03-28", totalPence: 0 });
  assert.deepEqual({ ...one() }, { order_id: "0500", customer: "b", created_at: 50, status: "Dispatched", total_pence: 0, skipped: 0, due: "2027-03-28" });
  edit({ totalPence: -1, skipped: { reason: "closed" } });
  assert.equal(one().total_pence, null);
  assert.equal(one().skipped, 1);
  edit({ totalPence: "500", status: "Cancelled" });
  assert.equal(one().total_pence, null);
  assert.equal(one().status, "Cancelled");
  db.exec("BEGIN");
  edit({ deletedAt: 55 });
  assert.equal(one(), undefined);
  db.exec("ROLLBACK");
  assert.equal(one().status, "Cancelled");
  for (const patch of [{ preview: true }, { customerId: null }, { createdAt: "42" }, { deletedAt: 55 }]) {
    db.exec("BEGIN");
    edit(patch);
    assert.equal(one(), undefined);
    db.exec("ROLLBACK");
  }
  db.exec("INSERT OR REPLACE INTO wholesale_preview VALUES('order','0500','{}')");
  assert.equal(count(), 2009);
  db.exec("DELETE FROM wholesale_preview WHERE id='0001'");
  assert.equal(count(), 2008);
});

test("Insights keeps personal records out of the report input and preserves line prices, weights and customer identity", async t => {
  const { db } = fixture(t);
  const { siteOrders } = await bundle("insights");
  const now = Date.parse("2026-12-15T12:00:00Z");
  const order = {
    preview: false, status: "Preparing", createdAt: now, packedLines: [0], dispatchDate: "2026-12-16",
    customerSnapshot: { id: "a", name: "Bakery", phone: "PRIVATE" },
    locationSnapshot: { name: "North", address: "PRIVATE" }, note: "PRIVATE", trackingUrl: "PRIVATE",
    lines: [{ productId: "brazil", title: "B", pack: "kilo", quantity: 2, price: 1800, grams: 1000 }],
  };
  db.prepare("INSERT INTO wholesale_preview VALUES ('order','one',?)").run(JSON.stringify(order));
  db.exec(`INSERT INTO wholesale_preview VALUES ('customer','a','{"business":"New bakery name"}')`);
  let data;
  const DB = { prepare: sql => ({ all() {
    const results = db.prepare(sql).all();
    data = JSON.stringify(results);
    return { results };
  } }) };
  const report = await siteOrders({ DB }, "2026-12-15");
  assert.doesNotMatch(data, /PRIVATE/);
  assert.equal(report.lines[0].grams, 2000);
  assert.equal(report.lines[0].pence, 3600);
  assert.equal(report.lines[0].customer, "New bakery name");
  assert.equal(report.lines[0].identity, "account:a");
  assert.equal(report.facts[0].locationName, "North");
  assert.equal(report.facts[0].business, "Bakery");
  assert.deepEqual(report.open, []);
  const facts = await siteOrders({ DB }, "2026-12-15", "facts");
  assert.doesNotMatch(data, /PRIVATE|New bakery name|accountName/);
  assert.deepEqual(facts.facts, report.facts);
  assert.equal(facts.first, report.first);
  assert.deepEqual(facts.lines, []);
  assert.deepEqual(facts.open, []);
});

test("Forecast evidence reads no orders until a saved week has closed", async () => {
  const { forecastReview } = await bundle("insightsPlanningStore");
  const saved = [];
  const env = { DB: { prepare: sql => sql, batch: async () => [{ results: saved }, { results: [] }] } };
  let reads = 0;
  const load = async () => { reads++; return []; };
  const review = () => forecastReview(env, "2026-12-15", load);
  assert.deepEqual((await review()).weeks, []);
  saved.push({ week:"2026-12-14", at:1, data:'[{"coffee":"campo"}]' });
  assert.equal((await review()).weeks[0].rows[0].actual, null);
  assert.equal(reads, 0);
  saved.push({ week:"2026-12-07", at:2, data:'[{"coffee":"campo"}]' });
  assert.equal((await review()).weeks[1].rows[0].actual, 0);
  assert.equal(reads, 1);
});
