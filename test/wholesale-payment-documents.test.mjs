import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
  export { applySchema } from "./src/schema";
  export { projectPayment } from "./src/quickbooks/paymentReceipts";
  export { paymentDocuments } from "./src/invoicing/paymentDocuments";
` }, bundle: true, platform: "node", format: "esm", write: false });
const { applySchema, projectPayment, paymentDocuments } = await import("data:text/javascript;base64," +
  Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const now = Date.parse("2026-12-12T12:00:00Z");
const line = (Amount, TxnId = "51", TxnType = "Invoice") => ({ Amount, LinkedTxn: [{ TxnId, TxnType }] });

async function fixture(t) {
  t.mock.method(Date, "now", () => now);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const DB = remoteDatabase("0".repeat(32), "00000000-0000-0000-0000-000000000000", "fixture", async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    const result = batch.map(({ sql, params }) => ({ success: true, results: db.prepare(sql).all(...params),
      meta: db.prepare("SELECT changes() AS changes").get() }));
    return Response.json({ success: true, result });
  });
  await applySchema({ DB });
  db.exec(`
    UPDATE quickbooks_connections SET status='connected',realm_id='123',country='GB',currency='GBP',
      generation='live',version=4 WHERE environment='production';
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
      ('customer','a','{"business":"Same Name"}',1,1),('customer','b','{"business":"Same Name"}',1,1);
    INSERT INTO qb_history_links VALUES('123','live','a','45',1);
    INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid,paid_date,paid_at,payment_reference)
      SELECT value,'INV-'||value,'order-'||value,CASE WHEN value=3 THEN 'b' ELSE 'a' END,'key-'||value,
        '{"invoiceDate":"2026-10-01","totals":{"grossPence":1000}}',1,'private',1,'2026-10-11',${now},'private'
      FROM json_each('[1,2,3]');
    INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES(1,'production','123','private','',1,'request','','{"CustomerRef":{"value":"45"}}','','','private','{}','[]','live',1,'linked','51',1,1);
    INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,sync_token,read_started_at,observed_at)
      VALUES(1,'paid',0,1000,'2',${now},${now});
  `);
  const company = db.prepare("SELECT * FROM quickbooks_connections WHERE environment='production'").get();
  async function receipt(Id = "60", TotalAmt = 10, Line = [line(10)], extra = {}) {
    const projected = await projectPayment({ DB }, company, Id, {
      Id, TotalAmt, Line, SyncToken: "1", UnappliedAmt: 0, TxnDate: "2026-11-06", PaymentRefNum: "private",
      MetaData: { LastUpdatedTime: new Date(now).toISOString() }, CustomerRef: { value: "45", name: "private" }, ...extra,
    }, now);
    assert.ok(projected.saved);
  }
  const read = (ids, buyer = "a") => paymentDocuments({ DB }, buyer, ids);
  return { db, receipt, read, invoice: async () => (await read([1]))[0] };
}

test("manual dates come only from the issued business's current paid record and never override a live link", async t => {
  const { db, read } = await fixture(t);
  const [manual, live] = await read();
  assert.deepEqual(manual, { id: 2, number: "INV-2", invoiceDate: "2026-10-01", totalPence: 1000,
    source: "Strangers", status: "paid", balancePence: 0, appliedPence: 1000, checkedAt: now,
    payments: [{ date: "2026-10-11", amountPence: 1000 }], adjustments: [] });
  assert.equal(live.status, "settled");
  assert.deepEqual(live.payments, []);
  assert.deepEqual(await read([2, 2, 3]), [manual]);
  assert.deepEqual(await read([1], "b"), []);
  assert.deepEqual(await read([]), []);
  db.exec("UPDATE quickbooks_exports SET state='sending',write_started_at=1");
  assert.equal((await read([1]))[0].status, "review", "a potentially posted invoice cannot fall back to the manual payment");
  db.exec("UPDATE quickbooks_exports SET environment='sandbox'");
  assert.equal((await read([1]))[0].status, "paid", "sandbox activity cannot affect live invoice evidence");
  for (const change of ["paid=0", "paid=1,paid_date=NULL", "paid_date='2026-02-29'", "paid_date='2030-01-01'"]) {
    db.exec("UPDATE wholesale_invoices SET " + change + " WHERE seq=2");
    assert.deepEqual((await read([2]))[0].payments, []);
  }
  db.exec("UPDATE wholesale_preview SET data='{\"hidePrices\":true}' WHERE id='a'");
  assert.deepEqual(await read(), []);
});

test("a receipt counts only this invoice's allocation, grouping duplicate lines, excluding overpayments and sorting by transaction date", async t => {
  const { db, receipt, invoice } = await fixture(t);
  await receipt("60", 13, [line(2.25), line(3.75), line(5, "52")], { UnappliedAmt: 2 });
  db.exec("UPDATE quickbooks_observations SET status='unpaid',paid_pence=0,outstanding_pence=1000");
  assert.equal((await invoice()).status, "review", "an allocation contradicts the previous unpaid balance");
  db.exec("UPDATE quickbooks_observations SET status='part-paid',paid_pence=600,outstanding_pence=400");
  assert.deepEqual(await invoice(), { id: 1, number: "INV-1", invoiceDate: "2026-10-01", totalPence: 1000,
    source: "QuickBooks", status: "part-paid", balancePence: 400, appliedPence: 600, checkedAt: now,
    payments: [{ date: "2026-11-06", amountPence: 600 }], adjustments: [] });
  await receipt("61", 4, [line(4)], { TxnDate: "2026-10-26" });
  assert.equal((await invoice()).status, "review", "allocations exceed the verified applied amount");
  db.exec("UPDATE quickbooks_observations SET status='paid',paid_pence=1000,outstanding_pence=0");
  const paid = await invoice();
  assert.equal(paid.status, "paid");
  assert.deepEqual(paid.payments, [{ date: "2026-10-26", amountPence: 400 }, { date: "2026-11-06", amountPence: 600 }]);
  assert.doesNotMatch(JSON.stringify(paid), /private|realm|request|paymentId|reference/);
});

test("credit applications never inflate payment receipts, including when one payment combines credit and cash", async t => {
  const { db, receipt, invoice } = await fixture(t);
  const credit = line(10, "77", "CreditMemo");
  await receipt("60", 0, [line(10), credit]);
  const credited = await invoice();
  assert.equal(credited.status, "settled");
  assert.deepEqual(credited.payments, []);
  assert.deepEqual(credited.adjustments, [{ date: "2026-11-06", amountPence: 1000 }]);
  await receipt("60", 7, [line(10), line(3, "77", "CreditMemo")], { SyncToken: "2" });
  const mixed = await invoice();
  assert.equal(mixed.status, "settled");
  assert.deepEqual(mixed.payments, [{ date: "2026-11-06", amountPence: 700 }]);
  assert.deepEqual(mixed.adjustments, [{ date: "2026-11-06", amountPence: 300 }]);
  await receipt("60", 7, [line(10), line(7, "52"), credit], { SyncToken: "3" });
  const ambiguous = await invoice();
  assert.deepEqual(ambiguous.payments, []);
  assert.deepEqual(ambiguous.adjustments, []);
  db.exec("UPDATE quickbooks_observations SET status='voided',paid_pence=0");
  assert.equal((await invoice()).status, "voided");
});

test("unconfirmed invoices, conflicting business ownership and pending invoice edits cannot prove payment", async t => {
  const { db, receipt, invoice } = await fixture(t);
  await receipt();
  for (const change of [
    "UPDATE quickbooks_observations SET status='review',reason='private'",
    "UPDATE quickbooks_observations SET invoice_issue='private'",
    "UPDATE quickbooks_observations SET paid_pence=1111",
    "UPDATE quickbooks_exports SET payload='{}'",
    "UPDATE quickbooks_exports SET connection_generation='previous'",
    "UPDATE quickbooks_connections SET status='disconnected'",
    "DELETE FROM qb_history_links",
    "INSERT INTO quickbooks_environment_mappings VALUES('production','123','{\"customerLinks\":{\"b\":\"45\"}}',1,1)",
    "INSERT INTO qb_internal_shop_customers VALUES('production','123','45','20',1)",
    `INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,merged_id,operation,event_at,source,created_at)
      VALUES('123','live','merge','Customer','88','45','merge',${now},'webhook',${now})`,
    `INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      VALUES('edit','production','123','Invoice','51','update',${now},${now})`,
  ]) {
    db.exec("SAVEPOINT mutate; " + change);
    const row = await invoice();
    assert.equal(row.status, "review", change);
    assert.equal(row.balancePence, null);
    assert.equal(row.appliedPence, null);
    assert.deepEqual(row.payments, []);
    db.exec("ROLLBACK TO mutate; RELEASE mutate");
  }
});

test("only fresh, unreversed, unambiguous GBP evidence can support a dated receipt", async t => {
  const { db, receipt, invoice } = await fixture(t);
  await receipt();
  for (const change of [
    ...["currency='EUR'", "customer_id='99'", "status='review'", "status='deleted'", "status='void'",
      "connection_generation='old'", "connection_version=3", "txn_date='2026-02-30'", "txn_date='2028-01-01'",
      "sync_token=-1", "total_pence=999"].map(field => "UPDATE qb_payment_receipts SET " + field),
    "UPDATE qb_payment_allocations SET reversed=1",
    "UPDATE qb_payment_allocations SET amount_pence=NULL",
    "INSERT INTO quickbooks_payment_voids VALUES('production','123','60',1)",
    "INSERT INTO qb_payment_evidence_holds VALUES('production','123','60','45',1,1,1,'private')",
    `INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      VALUES('delete','production','123','Payment','60','delete',${now},${now})`,
  ]) {
    db.exec("SAVEPOINT mutate; " + change);
    assert.deepEqual((await invoice()).payments, [], change);
    db.exec("ROLLBACK TO mutate; RELEASE mutate");
  }
  db.exec(`UPDATE qb_payment_receipts SET read_started_at=1,provider_updated_at=1,observed_at=1`);
  assert.deepEqual((await invoice()).payments, []);
  db.exec(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
    VALUES ('production','123','live',4,'cdc',1,${now})`);
  assert.equal((await invoice()).status, "paid");
  db.exec("UPDATE quickbooks_observations SET observed_at=1,read_started_at=1");
  assert.equal((await invoice()).status, "review");
  db.exec(`INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint)
    VALUES ('production','123','${new Date(now).toISOString()}')`);
  assert.equal((await invoice()).status, "paid");
  db.exec(`INSERT INTO quickbooks_payment_links VALUES(1,'65');
    INSERT INTO quickbooks_payment_voids VALUES('production','123','65',${now})`);
  assert.equal((await invoice()).status, "review", "a new reversal invalidates an older balance");
  db.exec(`UPDATE quickbooks_observations SET payment_voided=1,read_started_at=${now},observed_at=${now}`);
  assert.equal((await invoice()).status, "paid", "an unrelated historical reversal cannot erase a newly confirmed payment");
});
