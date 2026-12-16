import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { migrateReporting } from "../src/reporting.ts";

const { outputFiles } = await build({
  entryPoints: ["src/roastingDemand.ts"], bundle: true, write: false, format: "esm", platform: "node",
});
const { roastingDemandStatement, buildRoastingDemand } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const today = "2026-12-16";
const line = (productId = "campo", quantity = 1, grams = 1000) => ({
  productId, title: "Coffee " + productId, grams, quantity, price: 47839, recipe: "Private recipe",
});

async function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE wholesale_preview(kind TEXT, id TEXT, version INTEGER, data TEXT, PRIMARY KEY(kind,id));
    CREATE TABLE sales_history(id TEXT); CREATE TABLE sales_history_products(id TEXT); CREATE TABLE insights_settings(id INTEGER)`);
  const env = { DB: { prepare: sql => sql, batch: statements => statements.forEach(sql => db.exec(sql)) } };
  await migrateReporting(env);
  const sql = roastingDemandStatement(env);
  const upsert = db.prepare(`INSERT INTO wholesale_preview(kind,id,version,data) VALUES('order',?,1,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data, version=version+1`);
  const put = (id, patch = {}) => upsert.run(id, JSON.stringify({
    status: "New", preview: false, lines: [line()], dispatchDate: today, createdAt: Date.parse(today),
    business: "Coffee Club", reference: id + "-ref", delivery: "Roastery collection",
    customerSnapshot: { email: "private@example.com" }, customerNote: "Secret note", ...patch,
  }));
  const records = () => db.prepare(sql).all();
  return { put, records, demand: (...options) => buildRoastingDemand(records(), today, ...options), db, sql };
}

test("only unpacked lines of live wholesale orders contribute, with one versioned link per coffee per order", async t => {
  const { put, demand, records } = await fixture(t);
  for (const status of ["Ready", "Cancelled", "Dispatched"]) put(status, { status });
  put("preview", { preview: true });
  put("ambiguous", { preview: undefined });
  put("skipped", { skipped: { by: "buyer" } });
  put("deleted", { deletedAt: 1 });
  put("finished", { packedLines: [0] });
  put("partial");
  put("partial", {
    status: "Preparing", lines: [line("a", 4), line("b", 1), line("a", 2, 250), line("c", 3, 500)],
    packedLines: [1], tab: { at: 1234 }, originalLines: [line("a", 99)], repeatLines: [line("c", 8)],
  });
  assert.doesNotMatch(JSON.stringify(records()), /private@example|Private recipe|Secret note|47839/);
  const result = demand();
  assert.equal(result.orderCount, 1);
  assert.equal(result.demandGrams, 6000);
  assert.equal(result.bags, 9);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.rows.map(r => [r.coffee, r.demandGrams, r.bags]), [["a", 4500, 6], ["c", 1500, 3]]);
  assert.deepEqual(result.rows[0].orders, [{
    id: "partial", version: 2, business: "Coffee Club", reference: "partial-ref", dispatchDate: today,
    delivery: "Roastery collection", grams: 4500, bags: 6,
    lines: [{ index: 0, unitGrams: 1000, grams: 4000, bags: 4 }, { index: 2, unitGrams: 250, grams: 500, bags: 2 }],
  }]);
  put("partial", { status: "Ready" });
  assert.deepEqual(demand().rows, []);
});

test("past dispatch dates take precedence, later orders stay separate and undated orders require opt-in", async t => {
  const { put, demand } = await fixture(t);
  put("today", { lines: [line("a", 10)] });
  put("late", { lines: [line("b", 1, 250), line("c", 1)], dispatchDate: "2026-12-15" });
  put("later", { lines: [line("b", 7)], dispatchDate: "2026-12-18", previousRunId: "past" });
  put("unscheduled", { lines: [line("a", 10), line("d", 100)], dispatchDate: null, date: "2026-12-14" });
  const plan = demand();
  assert.deepEqual(plan.rows.map(r => r.coffee), ["c", "b", "a", "d"]);
  assert.deepEqual(plan.rows[1].orders.map(r => r.id), ["late", "later"]);
  assert.deepEqual([plan.demandGrams, plan.overdueGrams, plan.futureGrams, plan.undatedGrams], [11250, 1250, 7000, 110000]);
  assert.deepEqual([plan.orderCount, plan.overdueCount, plan.futureCount, plan.undatedCount], [2, 1, 1, 1]);
  assert.equal(plan.rows[1].dueDay, "2026-12-15");
  assert.equal(plan.rows[3].dueDay, null);
  const horizon = demand("2026-12-18");
  assert.deepEqual([horizon.orderCount, horizon.futureGrams, horizon.demandGrams], [3, 0, 18250]);
  const included = demand("2026-12-18", true);
  assert.deepEqual([included.orderCount, included.demandGrams, included.undatedGrams], [4, 128250, 110000]);
  assert.equal(included.rows[3].orders[0].dispatchDate, null);
  assert.throws(() => demand("2026-12-15"), RangeError);
  assert.throws(() => demand("2026-02-30"), RangeError);
});

test("damaged evidence raises actionable exceptions instead of inventing demand", async t => {
  const { put, demand } = await fixture(t);
  put("bad-lines", { lines: [line("a", 0), line("b", 1.5), line("c", 1, "250"), line("d", true),
    line("e", 1, null), line("f", 1, -1), null, "unknown", { title: "Campo" }, line("g", 2)] });
  put("marks", { packedLines: ["0"] });
  put("unknown-order", { lines: [] });
  put("day", { dispatchDate: "2026-02-29" });
  const plan = demand();
  assert.equal(plan.demandGrams, 2000);
  assert.equal(plan.undatedGrams, 1000);
  assert.deepEqual(plan.issues.filter(row => row.id === "bad-lines").map(row => row.line), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(plan.issues.filter(row => row.line === null).length, 3);
  assert.deepEqual(plan.rows[0].orders[0].lines.map(row => row.index), [9]);
});

test("the plan consumes the entire active index, rechecks original eligibility and ignores historic order volume", async t => {
  const { put, db, sql, demand } = await fixture(t);
  for (let i = 0; i < 300; ++i) put(String(i), { status: i < 210 ? "New" : "Dispatched" });
  db.exec("INSERT INTO reporting_open_orders(id, status, day, grams) VALUES ('299','New','2026-12-16',1000)");
  const operations = db.prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail).join("\n");
  assert.match(operations, /SEARCH o USING INDEX .*\(kind=\? AND id=\?\)/);
  assert.doesNotMatch(operations, /SCAN o\b/);
  const plan = demand();
  assert.equal(plan.orderCount, 210);
  assert.equal(plan.demandGrams, 210000);
  assert.equal(plan.rows[0].orders.length, 210);
});
