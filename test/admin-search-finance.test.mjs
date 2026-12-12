import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export { financeSearchSources } from './src/adminSearchFinance'; export { applySchema } from './src/schema';",
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { applySchema, financeSearchSources } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const now = Date.parse("2026-12-12T12:00:00Z");

async function fixture(t) {
  t.mock.method(Date, "now", () => now);
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const statements = [];
  const DB = remoteDatabase("0".repeat(32), "00000000-0000-0000-0000-000000000000", "fixture", async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    statements.push(...batch);
    sqlite.exec("BEGIN");
    try {
      const result = batch.map(({ sql, params }) => ({ success: true, results: sqlite.prepare(sql).all(...params) }));
      sqlite.exec("COMMIT");
      return Response.json({ success: true, result });
    } catch (error) {
      sqlite.exec("ROLLBACK");
      return Response.json({ success: false, errors: [{ message: error.message }] }, { status: 400 });
    }
  });
  await applySchema({ DB });
  sqlite.exec(`
    UPDATE quickbooks_connections SET realm_id='101',generation='live',version=2,
      status='connected',country='GB',currency='GBP' WHERE environment='production';
    INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      VALUES ('production','101','live',2,'cdc',${now - 100000},${now});
    INSERT INTO wholesale_preview(kind,id,data,updated_at,version)
      VALUES ('customer','local','{"business":"Wren Foods Ltd"}',1,1);
    INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid)
      VALUES (1,'INV-10483','order','local','request','{"invoiceDate":"2026-12-11","totals":{"grossPence":12600}}',1,'fixture',1);
    INSERT INTO qb_history_aliases(realm,generation,remote_id,local_id,enabled,source,display_name,evidence_id,verified_at,mutation)
      VALUES ('101','live','21','local',1,'reviewed','Wren Coffee','fixture',1,'test'),
        ('101','live','22','local',0,'reviewed','Withdrawn Alias','fixture',1,'test');
    INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state)
      VALUES ('active','101','live',2,0,'2026-11-01','2026-11-30',${now},'published'),
        ('old','103','old',2,0,'2026-11-01','2026-11-30',${now},'published');
    INSERT INTO qb_history_directory(run_id,complete,captured_at)
      VALUES ('active',1,${now}),('old',1,${now});
    INSERT INTO qb_history_identities(run_id,remote_id,display_name,company_name,qualified_name,email,child,eligible)
      VALUES ('active','21','Wren Foods Ltd','','Wren Foods Ltd','',0,1),
        ('active','31','Wren Coffee','','Wren Coffee','',0,1),
        ('active','41','Wren Coffee','','Wren Coffee: Branch','',1,1),
        ('old','51','Wren Coffee','','Wren Coffee Wrong Company','',0,1);
  `);
  const entry = sqlite.prepare(`INSERT INTO qb_payment_receipts
    (environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,reference,txn_date,
     currency,total_pence,unapplied_pence,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES (?,?,?,?,?,?,'Wren Foods Ltd',?,?,'GBP',12600,0,'cash','applied','',0,${now},${now},${now},'','')`);
  entry.run("production","101","63811","live",2,"21","ABC/123","2026-11-01");
  entry.run("production","101","63812","live",1,"21","ABC/123","2026-11-01");
  entry.run("sandbox","101","63813","live",2,"21","ABC/123","2026-11-01");
  entry.run("production","103","63814","old",2,"21","ABC/123","2026-11-01");
  return { sqlite, entry, statements, applyMigrations: () => applySchema({ DB }), search: (source, q, hidden = false, options) => financeSearchSources.find(item => item.name === source).search({ DB }, q, hidden, undefined, options) };
}

test("a verified alias finds linked money and leaves same-name QuickBooks-only customers distinct", async t => {
  const { search } = await fixture(t);
  const invoices = await search("Invoices", "Wren Coffee");
  assert.deepEqual(invoices.map(row => [row.title, row.score, row.amountPence]), [["Invoice INV-10483",90,12600]]);
  assert.equal((await search("Invoices", "invoice inv-10483"))[0].score, 100);
  assert.equal((await search("Invoices", "Wren Foods Ltd"))[0].score, 90);
  assert.equal((await search("Invoices", "foods wren"))[0].score, 45);
  assert.equal((await search("Invoices", "Withdrawn Alias")).length, 0);
  const receipts = await search("Payments", "Wren Coffee");
  assert.deepEqual(receipts.map(row => [row.id,row.score]), [["63811",90]]);
  assert.equal((await search("Payments", "coffee wren"))[0].score, 45);
  const qb = await search("QuickBooks customers", "Wren Coffee");
  assert.deepEqual(qb.map(row => [row.id,row.status]), [
    ["21","Linked customer"],["31","QuickBooks-only customer"],["41","QuickBooks-only customer"],
  ]);
  assert.notEqual(qb[0].route, qb[1].route);
  assert.equal(qb[2].title, "Wren Coffee: Branch");
  assert.equal((await search("QuickBooks customers", "branch wren"))[0].id, "41");
});

test("exact receipt reference stays scoped and stale or hidden figures are absent", async t => {
  const { sqlite, entry, search } = await fixture(t);
  sqlite.exec("BEGIN");
  for (let i = 1; i <= 12_500; i++) entry.run("production","101",String(i),"live",2,"91",`other-${i}`,"2026-12-01");
  sqlite.exec("COMMIT");
  const started = performance.now();
  const exact = await search("Payments", "receipt abc/123");
  t.diagnostic(`Exact receipt reference across 12,500 other live receipts completed in ${(performance.now() - started).toFixed(1)} ms in SQLite`);
  assert.deepEqual(exact.map(row => [row.id,row.score,row.amountPence]), [["63811",100,12600]]);
  assert.ok(exact[0].details.some(item => item.label === "Payment reference" && item.value === "ABC/123"));
  assert.equal(exact[0].route, "#payment-hub/payments?payment=63811&realmId=101&env=production");
  const hidden = await search("Payments", "63811", true);
  assert.equal("amountPence" in hidden[0], false);
  assert.equal(hidden[0].details.some(item => item.label === "Payment reference"), false);
  assert.equal((await search("Payments", "%")).length, 0);
  assert.equal("amountPence" in (await search("Invoices", "INV-10483", true))[0], false);
  sqlite.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES ('receipt-update','production','101','Payment','63811','update',${now + 3000},${now + 3000})`);
  assert.equal((await search("Payments", "ABC/123"))[0].status, "Needs refresh");
  assert.equal("amountPence" in (await search("Payments", "ABC/123"))[0], false);
  sqlite.exec("DELETE FROM quickbooks_events; UPDATE qb_payment_sync SET covered_through=1");
  const stale = await search("Payments", "ABC/123");
  assert.equal(stale[0].status, "Needs refresh");
  assert.equal("amountPence" in stale[0], false);
  sqlite.exec("UPDATE quickbooks_connections SET status='disconnected' WHERE environment='production'");
  assert.deepEqual(await search("Payments", "ABC/123"), []);
  assert.deepEqual(await search("QuickBooks customers", "Wren Coffee"), []);
});

test("labelled finance searches use identifiers rather than coincidentally matching a customer", async t => {
  const { sqlite, search } = await fixture(t);
  assert.deepEqual(await search("Invoices", "Wren Foods Ltd", false, { intent: "invoice" }), []);
  assert.deepEqual(await search("Payments", "Wren Foods Ltd", false, { intent: "payment" }), []);
  assert.equal((await search("Invoices", "inv-10483", false, { intent: "invoice" }))[0].id, "1");
  assert.equal((await search("Payments", "abc/123", false, { intent: "payment" }))[0].id, "63811");
  sqlite.exec("UPDATE wholesale_invoices SET invoice_number='Inv-10483' WHERE seq=1");
  assert.equal((await search("Invoices", "inv-10483", false, { intent: "invoice" }))[0].score, 100);
  assert.equal((await search("Invoices", "INV-10", false, { intent: "invoice" }))[0].score, 70);
  sqlite.exec("UPDATE wholesale_invoices SET invoice_number='10483' WHERE seq=1");
  assert.equal((await search("Invoices", "10483", false, { intent: "invoice" }))[0].score, 100);
  assert.deepEqual(await search("Payments", "abc/123", true, { intent: "payment" }), []);
  sqlite.exec("UPDATE qb_payment_receipts SET reference='Payment confirmed' WHERE payment_id='63811'");
  assert.equal((await search("Payments", "payment confirmed", false, { intent: "payment" }))[0].id, "63811");
});

test("exact pence searches use invoice and Live receipt amount indexes and skip amounts that cannot be shown", async t => {
  const { sqlite, entry, statements, applyMigrations, search } = await fixture(t);
  const options = { intent: "amount", amountPence: 12600 };
  const findAmount = (source, hidden = false) => search(source, "£126.00", hidden, options);
  sqlite.exec(`
    INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES (2,'INV-10484','other','local','other','{"totals":{"grossPence":12599}}',1,'fixture'),
      (3,'INV-10485','string','local','string','{"totals":{"grossPence":"12600"}}',1,'fixture'),
      (4,'INV-10486','legacy','local','legacy','{}',1,'fixture');
    DROP INDEX wholesale_invoices_gross_amount;
    DELETE FROM schema_migrations WHERE id=110;
    UPDATE wholesale_invoices SET data='malformed legacy data' WHERE seq=4;
  `);
  await applyMigrations();
  entry.run("production", "101", "63815", "other-generation", 2, "21", "wrong generation", "2026-12-01");
  entry.run("production", "101", "63816", "live", 2, "21", "wrong currency", "2026-12-01");
  entry.run("production", "101", "63817", "live", 2, "21", "wrong status", "2026-12-01");
  entry.run("production", "101", "63818", "live", 2, "21", "wrong effect", "2026-12-01");
  entry.run("production", "101", "63819", "live", 2, "21", "off by one", "2026-12-01");
  sqlite.exec(`
    UPDATE qb_payment_receipts SET currency='EUR' WHERE payment_id='63816';
    UPDATE qb_payment_receipts SET status='void' WHERE payment_id='63817';
    UPDATE qb_payment_receipts SET effect='no-cash' WHERE payment_id='63818';
    UPDATE qb_payment_receipts SET total_pence=12601 WHERE payment_id='63819';
  `);
  statements.length = 0;
  assert.deepEqual((await findAmount("Invoices")).map(hit => [hit.id, hit.amountPence]), [["1", 12600]]);
  assert.deepEqual((await findAmount("Payments")).map(hit => [hit.id, hit.amountPence]), [["63811", 12600]]);
  const plans = statements.flatMap(({ sql, params }) => sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params));
  for (const index of ["wholesale_invoices_gross_amount", "qb_payment_receipts_amount"]) {
    assert.ok(plans.some(({ detail }) => detail.includes("SEARCH") && detail.includes(index)), index);
  }
  assert.deepEqual(await findAmount("Invoices", true), []);
  assert.deepEqual(await findAmount("Payments", true), []);
  assert.deepEqual(await findAmount("QuickBooks customers"), []);

  sqlite.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES ('receipt-update','production','101','Payment','63811','update',${now + 3000},${now + 3000})`);
  assert.deepEqual(await findAmount("Payments"), []);
  sqlite.exec("DELETE FROM quickbooks_events; UPDATE qb_payment_sync SET covered_through=1");
  assert.deepEqual(await findAmount("Payments"), []);
  sqlite.exec(`UPDATE qb_payment_sync SET covered_through=${now}; UPDATE quickbooks_connections SET status='disconnected' WHERE environment='production'`);
  assert.deepEqual(await findAmount("Payments"), []);
  assert.deepEqual((await findAmount("Invoices")).map(hit => hit.id), ["1"]);
});
