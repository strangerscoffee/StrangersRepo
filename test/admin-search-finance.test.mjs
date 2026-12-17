import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export { crmAccountDirectory } from './src/crmAccountDirectory'; export { financeSearchSources } from './src/adminSearchFinance'; export { applySchema } from './src/schema';",
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { applySchema, crmAccountDirectory, financeSearchSources } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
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
  return { sqlite, entry, statements, directory: query => crmAccountDirectory({DB}, new URLSearchParams(query)), applyMigrations: () => applySchema({ DB }), search: (source, q, hidden = false, options) => financeSearchSources.find(item => item.name === source).search({ DB }, q, hidden, undefined, options) };
}

test("receipt names are scored once without merging customers or reviving stale receipts", async t => {
  const { sqlite, statements, entry, search } = await fixture(t);
  entry.run("production","101","63815","live",2,"99","abc/123","2026-11-03");
  entry.run("production","101","63816","live",2,"100","abc/123","2026-11-04");
  sqlite.exec("UPDATE qb_payment_receipts SET currency='USD' WHERE payment_id='63816'");
  statements.length = 0;
  for (const [q, options] of [["foods wren"], ["ABC/123", {intent:"payment"}]]) {
    const hits = await search("Payments", q, false, options);
    assert.deepEqual(hits.map(row => row.id), ["63815", "63811"]);
  }
  const plans = statements.flatMap(({ sql, params }) => sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params));
  for (const index of ["qb_receipts_search_name", "qb_receipts_search_reference"]) {
    assert.ok(plans.some(({detail}) => detail.includes("SEARCH") && detail.includes(index)), index);
  }
  const hidden = await search("Payments", "foods wren", true);
  assert.deepEqual(hidden.map(row => row.id), ["63815", "63811"]);
  assert.ok(hidden.every(row => !("amountPence" in row) && !row.details.some(item => item.label === "Payment reference")));
  assert.deepEqual(await search("Payments", "ABC/123", true, {intent:"payment"}), []);
});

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

test("conflicting customer links or invoice ownership suppress alias matches across finance search", async t => {
  const { sqlite, search } = await fixture(t);
  sqlite.exec("UPDATE qb_history_aliases SET display_name='Orchard Trading' WHERE remote_id='21'");
  const sources = ["Invoices","Payments","QuickBooks customers"];
  for (const source of sources) assert.equal((await search(source,"Orchard Trading")).length,1);
  sqlite.exec("INSERT INTO qb_history_links VALUES('101','live','another','21',1)");
  for (const source of sources) assert.deepEqual(await search(source,"Orchard Trading"),[],source);
  sqlite.exec(`DELETE FROM qb_history_links;
    INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
      txn_date,total_pence,order_total_pence,actor,created_at,remote_customer_id)
    VALUES ('other-order','another','production','101','888','777','2026-11-01',500,500,'fixture',1,'21')`);
  for (const source of sources) assert.deepEqual(await search(source,"Orchard Trading"),[],source);
  const direct = await search("QuickBooks customers","Wren Foods Ltd");
  assert.deepEqual(direct.map(item => [item.id,item.status]), [["21","QuickBooks-only customer"]]);
});

test("QuickBooks lookup checks the retained customer feed once and excludes both sides of a pending merge", async t => {
  const { sqlite, search, statements } = await fixture(t);
  sqlite.exec(`WITH RECURSIVE retained(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM retained WHERE n<2500)
    INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,state,created_at)
    SELECT '101','live','retained-'||n,'Customer','21','update',1,'webhook','done',1 FROM retained;
    INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,merged_id,source,state,created_at)
    VALUES ('101','live','merge','Customer','31','merge',1,'41','webhook','queued',1),
      ('101','other','old','Customer','21','update',1,'','webhook','queued',1),
      ('101','live','other-kind','Invoice','21','update',1,'','webhook','queued',1)`);
  const ids = async () => (await search("QuickBooks customers","Wren Coffee")).map(hit => hit.id);
  assert.deepEqual(await ids(),["21"]);
  const {sql,params} = statements.at(-1);
  const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params);
  assert.equal(plan.filter(row => row.detail === "MATERIALIZE changed_customers").length,1);
  assert.equal(plan.filter(row => /^(SEARCH|SCAN) f\b/.test(row.detail)).length,1);
  sqlite.exec("UPDATE qb_history_feed_events SET state='capture' WHERE event_key='merge'");
  assert.deepEqual(await ids(),["21"]);
  sqlite.exec(`UPDATE qb_history_feed_events SET state='done',created_at=${now+1} WHERE event_key='merge'`);
  assert.deepEqual(await ids(),["21"]);
  sqlite.exec(`UPDATE qb_history_directory SET captured_at=${now+2} WHERE run_id='active'`);
  assert.deepEqual(await ids(),["21","31","41"]);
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

test("finance combines names or references with exact totals and inclusive dates before limiting results", async t => {
  const { sqlite, entry, statements, search } = await fixture(t);
  // Enough newer records to hide the original in both an amount and a business page.
  for (let i = 0; i < 35; i++) {
    entry.run("production", "101", "newer-" + i, "live", 2, "21", "other", "2026-12-12");
    sqlite.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES (?,?,'local',?,'{"invoiceDate":"2026-12-12","totals":{"grossPence":12600}}',1,'fixture')`)
      .run("NEW-" + i, "order-" + i, "request-" + i);
  }
  entry.run("production", "101", "other", "live", 2, "91", "unrelated", "2026-11-02");
  sqlite.exec("UPDATE qb_payment_receipts SET customer_name='Other Cafe' WHERE payment_id='other'");
  const options = { intent: "amount", amountPence: 12600, dateFrom: "2026-11-01", dateTo: "2026-12-11" };
  const ids = async (source, text, filters = options) => (await search(source, text, false, filters)).map(item => item.id);
  statements.length = 0;
  for (const [source, ref, id] of [["Invoices", "inv-104", "1"], ["Payments", "abc/123", "63811"]]) {
    assert.deepEqual(await ids(source, ref), [id]);
    assert.deepEqual(await ids(source, "Coffee Wren"), [id], "A verified alias can find the right register row");
    assert.deepEqual(await ids(source, "Wren Foods", { ...options, intent: source === "Invoices" ? "invoice" : "payment" }), [id]);
    assert.deepEqual(await ids(source, "Wren", { ...options, amountPence: 12599 }), []);
    assert.deepEqual(await ids(source, "Wren", { ...options, dateTo: "2026-10-31" }), []);
    assert.deepEqual(await ids(source, "unrelated cafe"), []);
    assert.deepEqual(await search(source, "Wren", true, options), []);
  }
  const plans = statements.flatMap(({ sql, params }) => sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params));
  for (const index of ["wholesale_invoices_gross_amount", "qb_payment_receipts_amount"]) {
    assert.ok(plans.some(({ detail }) => detail.includes("SEARCH") && detail.includes(index)), index);
  }
  const date = { intent: null, dateFrom: "2026-11-02", dateTo: "2026-11-02" };
  assert.deepEqual(await ids("Payments", "", date), ["other"]);
  assert.deepEqual(await ids("Payments", "Other Cafe", date), ["other"]);
  assert.deepEqual(await ids("Payments", "Wren Coffee", date), []);
  assert.deepEqual(await ids("QuickBooks customers", "Wren", date), []);
  assert.deepEqual(await ids("QuickBooks customers", "Wren", { intent: null, status: "open" }), []);
  sqlite.exec(`UPDATE wholesale_preview SET data='{"business":"Wren 3915"}' WHERE kind='customer' AND id='local';
    UPDATE qb_payment_receipts SET customer_name='Wren 3915' WHERE payment_id='63811'`);
  for (const [source, intent, ref, id] of [["Invoices", "invoice", "inv-10483", "1"], ["Payments", "payment", "63811", "63811"]]) {
    assert.deepEqual(await ids(source, ref, { ...options, intent }), [id]);
    assert.deepEqual(await ids(source, "3915", { ...options, intent }), [], "A labelled ID is not a business name");
  }
  sqlite.exec("INSERT INTO qb_history_links VALUES('101','live','another','21',1)");
  assert.deepEqual(await ids("Payments", "Wren Coffee"), [], "Conflicting links cannot supply a name");
  assert.deepEqual(await ids("Invoices", "Wren Coffee"), []);
  assert.deepEqual(await ids("Payments", "abc/123"), ["63811"], "The direct reference still works");
});

test("invoice status uses the invoice register's Live evidence and London due day", async t => {
  const { sqlite, search } = await fixture(t);
  const ids = async status => (await search("Invoices", "", false, { intent: "invoice", status })).map(hit => hit.id);
  assert.deepEqual(await ids("settled"), ["1"]);
  sqlite.exec(`UPDATE wholesale_invoices SET paid=0,data=json_set(data,'$.dueDate','2026-12-12')`);
  assert.deepEqual(await ids("open"), ["1"]);
  assert.deepEqual(await ids("overdue"), []);
  sqlite.exec(`UPDATE wholesale_invoices SET data=json_set(data,'$.dueDate','2026-12-11')`);
  assert.deepEqual(await ids("overdue"), ["1"]);
  const [hit] = await search("Invoices", "Wren", false, { intent: "invoice", status: "overdue", amountPence: 12600 });
  assert.equal(hit.status, "Overdue");
  assert.ok(hit.details.some(item => item.label === "Matched by" && item.value.includes("Invoice total")));
  sqlite.exec(`UPDATE wholesale_invoices SET paid=1;
    INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES('production','101','Fixture','',1,'test-1','','{}','','','fixture','{}','{}','live',2,'linked','21',0,0)`);
  assert.deepEqual(await ids("review"), ["1"]);
  assert.deepEqual(await ids("settled"), [], "Unconfirmed linked invoices must not appear paid");
  assert.deepEqual(await ids("overdue"), []);
  assert.deepEqual(await ids("applied"), []);
});

test("combined receipt filters distinguish applied, unapplied and stale QuickBooks evidence", async t => {
  const { sqlite, search } = await fixture(t);
  const lookup = (status, extra = {}, q = "") => search("Payments", q, false, { intent: "payment", status, ...extra });
  assert.deepEqual((await lookup("applied")).map(hit => hit.id), ["63811"]);
  assert.deepEqual(await lookup("open"), []);
  assert.deepEqual(await lookup("unapplied"), []);
  assert.deepEqual(await lookup("applied", { amountPence: 12601 }), []);
  sqlite.exec("UPDATE qb_payment_receipts SET status='available', unapplied_pence=2300");
  assert.deepEqual(await lookup("applied"), []);
  const [hit] = await lookup("unapplied", { amountPence: 12600 }, "Wren Coffee");
  assert.equal(hit.id, "63811");
  assert.equal(hit.status, "Unapplied in QuickBooks");
  assert.equal(hit.amountPence, 12600, "Match the payment total, not the remaining credit");
  sqlite.exec("UPDATE qb_payment_receipts SET status='review'");
  assert.deepEqual((await lookup("review")).map(hit => hit.id), ["63811"]);
  sqlite.exec("UPDATE qb_payment_receipts SET status='applied', unapplied_pence=0");
  sqlite.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES ('pending','production','101','Payment','63811','update',${now + 3000},${now + 3000})`);
  assert.deepEqual(await lookup("applied"), []);
  assert.deepEqual(await lookup("refresh", { amountPence: 12600 }), []);
  const [pending] = await lookup("refresh", { dateTo: "2026-11-01" }, "ABC/123");
  assert.equal(pending.status, "Needs refresh");
  assert.equal("amountPence" in pending, false);
  sqlite.exec("DELETE FROM quickbooks_events; UPDATE qb_payment_sync SET covered_through=1");
  assert.deepEqual(await lookup("applied", { amountPence: 12600 }, "63811"), []);
  assert.deepEqual((await lookup("refresh")).map(row => row.id), ["63811"]);
});

test("Customers finds linked trading names and distinct read-only QuickBooks records in one search", async t => {
  const { sqlite, entry, directory } = await fixture(t);
  for (const feature of ["workspace", "customers", "account.billing", "sources.wholesale", "account.people", "account.access"]) {
    sqlite.prepare("INSERT OR REPLACE INTO crm_features(id,enabled,changed_at,revision) VALUES(?,1,1,1)").run(feature);
  }
  sqlite.exec(`UPDATE wholesale_preview SET data=json_set(data,'$.quickbooksName','Norfolk Retail Ltd') WHERE id='local';
    UPDATE qb_history_identities SET company_name='Bank Street Limited' WHERE remote_id='31';`);
  entry.run("production","101","615","live",2,"31","Paid","2026-12-01");
  entry.run("production","101","616","live",1,"31","Old company","2026-12-02");
  const find = async (q, filter = {}) => (await directory({includeQuickBooks:"1",q,...filter})).customers;
  const records = await find("coffee wren");
  const customer = records.find(item => item.source === "wholesale");
  assert.equal(customer.id, "wholesale:local");
  assert.equal(customer.matchedName, "Wren Coffee");
  const accounting = records.filter(item => item.source === "quickbooks");
  assert.deepEqual(accounting.map(item => item.customerId), ["31","41"]);
  assert.equal(accounting[1].name, "Wren Coffee: Branch");
  assert.deepEqual(accounting[0].latestReceipt, {payment:"615",realmId:"101",env:"production"});
  assert.equal(accounting[1].latestReceipt,null);
  assert.deepEqual(await find("street bank"), [accounting[0]]);
  assert.deepEqual(await find("31"), [accounting[0]]);
  assert.deepEqual(await find("#31"), [accounting[0]]);
  assert.deepEqual((await find("norfolk retail")).map(item => item.id), ["wholesale:local"]);
  assert.deepEqual(await find("Wren Coffee",{source:"wholesale"}),[customer]);
  assert.deepEqual(await find("Wren Coffee",{source:"consumer"}),[]);
  assert.deepEqual(await find("Wren Coffee",{status:"pending"}),[]);
  assert.deepEqual(await find("Withdrawn Alias"),[]);
  assert.deepEqual(await find("Wren Coffee",{includeQuickBooks:"0"}),[]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM wholesale_preview WHERE kind='customer'").get().n,1);
  sqlite.exec("INSERT INTO qb_history_links VALUES('101','live','another','21',1)");
  assert.deepEqual(await find("Wren Coffee"),accounting, "a conflicting alias cannot select a wholesale profile");
  sqlite.exec("DELETE FROM qb_history_links");
  const add = sqlite.prepare(`INSERT INTO qb_history_identities(run_id,remote_id,display_name,company_name,qualified_name,email,child,eligible)
    VALUES ('active',?,'Same Trading Name','','Same Trading Name','',0,1)`);
  for (let id = 100; id < 132; id++) add.run(String(id));
  const first = await directory({q:"same trading",includeQuickBooks:"1"});
  assert.equal(first.customers.length,30);
  const second = await find("same trading",{cursor:first.nextCursor});
  assert.equal(second.length,2);
  assert.equal(new Set([...first.customers,...second].map(item => item.id)).size,32);
  sqlite.exec("UPDATE crm_features SET enabled=0 WHERE id='account.billing'");
  assert.deepEqual(await find("Wren Coffee"),[]);
  assert.deepEqual(await find("norfolk retail"),[]);
  sqlite.exec("UPDATE crm_features SET enabled=1; UPDATE quickbooks_connections SET version=version+1");
  assert.deepEqual(await find("street bank"),[]);
  assert.deepEqual(await find("Wren Coffee"),[]);
});

test("inclusive invoice and Live receipt ranges combine with names, statuses and dates using amount indexes", async t => {
  const { sqlite, entry, search, statements } = await fixture(t);
  for (const [id, total] of [["2",12601], ["3",12599], ["4",0]]) {
    entry.run("production","101",id,"live",2,"21","range-" + id,"2026-11-03");
    sqlite.prepare("UPDATE qb_payment_receipts SET total_pence=? WHERE payment_id=?").run(total,id);
    sqlite.prepare(`INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid)
      VALUES (?,?,?,'local',?,?,1,'fixture',1)`).run(+id,"INV-" + id,id,id,
        JSON.stringify({ invoiceDate:"2026-11-03", totals:{ grossPence:total } }));
  }
  sqlite.exec(`INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES (5,'INV-5','legacy','local','legacy','{"totals":{"grossPence":"12600"}}',1,'fixture')`);
  const ids = async (source, options, q = "") => (await search(source,q,false,{ intent:"amount", ...options })).map(hit => hit.id);
  const range = { minPence:12600, maxPence:12601 };
  statements.length = 0;
  for (const [source, original, status] of [["Invoices","1","settled"],["Payments","63811","applied"]]) {
    assert.deepEqual(await ids(source, range), ["2",original]);
    assert.deepEqual(await ids(source, { ...range, status, dateFrom:"2026-11-03", dateTo:"2026-11-03" }, "Wren Coffee"), ["2"]);
    assert.deepEqual(await ids(source, { minPence:12601 }), ["2"]);
    assert.deepEqual(await ids(source, { maxPence:0 }), ["4"]);
    assert.deepEqual(await ids(source, { minPence:0, maxPence:0 }), ["4"]);
    assert.deepEqual(await ids(source, range, "Wrong customer"), []);
  }
  const plans = statements.flatMap(({sql,params}) => sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params));
  for (const index of ["wholesale_invoices_gross_amount","qb_payment_receipts_amount"]) {
    assert.ok(plans.some(({ detail }) => detail.includes("SEARCH") && detail.includes(index) && detail.includes(">")),index);
  }
  statements.length = 0;
  for (const source of ["Payments","Invoices","QuickBooks customers"]) {
    for (const invalid of [{ minPence:1.1 }, { maxPence:-1 }, { minPence:1, maxPence:0 },
        { minPence:0, amountPence:1 }, { maxPence:Infinity }]) {
      assert.deepEqual(await ids(source,invalid,"Wren"),[]);
    }
    assert.deepEqual(await search(source,"Wren",true,range),[]);
  }
  assert.deepEqual(await search("QuickBooks customers","Wren",false,range),[]);
  assert.equal(statements.length,0);
  sqlite.exec("UPDATE qb_payment_receipts SET effect='no-cash' WHERE payment_id='2'");
  assert.deepEqual(await ids("Payments",range),["63811"]);
  sqlite.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES ('pending','production','101','Payment','63811','update',${now+3000},${now+3000})`);
  assert.deepEqual(await ids("Payments",range),[]);
  sqlite.exec("DELETE FROM quickbooks_events; UPDATE qb_payment_sync SET covered_through=1");
  assert.deepEqual(await ids("Payments",range),[]);
  assert.deepEqual(await ids("Payments",{ ...range, status:"refresh" }),[]);
});

test("a customer and a financial reference must match the same record", async t => {
  const { search, sqlite, entry } = await fixture(t);
  entry.run("production","101","90001","live",2,"91","ABC/123","2026-11-01");
  sqlite.exec(`UPDATE qb_payment_receipts SET customer_name='Another cafe' WHERE payment_id='90001';
    INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES (2,'INV-104830','longer','local','longer','{"totals":{"grossPence":12600}}',1,'fixture')`);
  const ids = async (source,q,options = {},hidden = false) => (await search(source,q,hidden,options)).map(hit => hit.id);
  assert.deepEqual(await ids("Payments","Wren #ABC/123"),["63811"]);
  assert.deepEqual(await ids("Payments","Wren #63811"),["63811"]);
  assert.deepEqual(await ids("Payments","Wren #90001"),[]);
  assert.deepEqual(await ids("Payments","Wren #ABC/123",{},true),[]);
  assert.deepEqual(await ids("Payments","abc/123 Wren",{ intent:"payment" }),["63811"]);
  assert.deepEqual(await ids("Payments","#63811"),["63811"]);
  assert.deepEqual(await ids("Invoices","Wren INV-10483"),["1"]);
  assert.deepEqual(await ids("Invoices","Another cafe INV-10483"),[]);
  for (const [source,q,id] of [["Invoices","inv-10483 Wren Coffee","1"],["Payments","63811 Wren Coffee","63811"]]) {
    const intent = source === "Invoices" ? "invoice" : "payment";
    const options = { intent, minPence:12599, maxPence:12600 };
    assert.deepEqual(await ids(source,q,options),[id]);
    assert.deepEqual(await ids(source,q,{...options,maxPence:12599}),[]);
    assert.deepEqual(await ids(source,q,{...options,dateFrom:"2026-12-12"}),[]);
    const [hit] = await search(source,q,false,options);
    const why = hit.details.find(fact => fact.label === "Matched by").value;
    assert.match(why,/Verified QuickBooks alias/);
    assert.match(why,/total range/);
  }
  sqlite.exec("INSERT INTO qb_history_links VALUES('101','live','another','21',1)");
  assert.deepEqual(await ids("Payments","Wren Coffee #63811"),[]);
  assert.deepEqual(await ids("Invoices","Wren Coffee INV-10483"),[]);
});

test("expanded finance searches respect bounded result windows and keep the initial ordering", async t => {
  const { sqlite, entry, search } = await fixture(t);
  const invoice = sqlite.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES (?,?,'local',?,'{"totals":{"grossPence":12600}}',1,'fixture')`);
  const customer = sqlite.prepare(`INSERT INTO qb_history_identities(run_id,remote_id,display_name,company_name,qualified_name,email,child,eligible)
    VALUES ('active',?,'Wren','','Wren','',0,1)`);
  for (let i = 0; i < 40; i++) {
    const key = "item-" + i;
    invoice.run("INV-" + key,key,key);
    // QuickBooks identifiers need not sort in transaction date order.
    entry.run("production","101",key,"live",2,"21","range",i === 0 ? "2026-12-10" : "2026-11-03");
    customer.run(key);
  }
  for (const source of ["Invoices","Payments","QuickBooks customers"]) {
    for (const base of source === "QuickBooks customers" ? [{}] : [{},{minPence:100}]) {
      const ids = async resultLimit => (await search(source,"Wren",false,{ ...base,resultLimit })).map(hit => hit.id);
      const window = await ids(31);
      assert.equal(new Set(window).size,31);
      if (source === "Payments") assert.equal(window[0],"item-0");
      assert.deepEqual(await ids(9),window.slice(0,9));
      assert.deepEqual(await ids(undefined),window.slice(0,12));
      assert.deepEqual(await ids("31; DELETE FROM wholesale_invoices"),window.slice(0,12));
    }
  }
  for (const [source,q] of [["Invoices","INV-item-"], ["Payments","Wren Coffee"]]) {
    const ids = async resultLimit => (await search(source,q,false,{ resultLimit })).map(hit => hit.id);
    const window = await ids(31);
    assert.equal(window.length,31);
    assert.equal(window[0],source === "Invoices" ? "41" : "item-0");
    assert.deepEqual(await ids(9),window.slice(0,9));
  }
});

test("explicit named receipt searches find the live customer while a reference lookup stays strict", async t => {
  const {search} = await fixture(t);
  const byName = await search("Payments", "Wren Foods", false, {intent:"payment",named:true});
  assert.deepEqual(byName.map(hit => hit.id),["63811"]);
  assert.deepEqual(await search("Payments","Wren Foods",false,{intent:"payment"}),[]);
});
