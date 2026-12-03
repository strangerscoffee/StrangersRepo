import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HISTORY_ROUTING_CTE, HISTORY_SCOPE_VALID } from "../src/quickbooks/historyRouting.ts";
import { HISTORY_SCHEMA } from "../src/quickbooks/historySchema.ts";

const day = "2026-09-18";
const connection = { realm: "live-realm", generation: "confirmed-generation", version: 7, mappingVersion: 3, linkVersion: 2 };
const common = {
  customerLinks: { reviewed: "101", legacy: "102", "legacy-collision": "104", "wrong-outbound": "109" },
};

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const statement of HISTORY_SCHEMA) db.exec(statement);
  db.exec(`
    CREATE TABLE quickbooks_connections(environment TEXT PRIMARY KEY,status TEXT,country TEXT,currency TEXT,realm_id TEXT,generation TEXT,version INTEGER);
    CREATE TABLE quickbooks_environment_mappings(environment TEXT,realm_id TEXT,version INTEGER,data TEXT,PRIMARY KEY(environment,realm_id));
    CREATE TABLE quickbooks_exports(id INTEGER PRIMARY KEY,environment TEXT,realm_id TEXT,remote_id TEXT,state TEXT,invoice_id INTEGER,payload TEXT NOT NULL DEFAULT '{}');
    CREATE UNIQUE INDEX quickbooks_remote_link ON quickbooks_exports(environment,realm_id,remote_id) WHERE remote_id<>'';
    CREATE TABLE wholesale_preview(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));
    CREATE TABLE wholesale_invoices(seq INTEGER PRIMARY KEY,invoice_number TEXT UNIQUE,customer_id TEXT,data TEXT);
    CREATE INDEX wholesale_invoices_customer ON wholesale_invoices(customer_id,seq DESC);
    CREATE TABLE wholesale_invoiced_elsewhere(order_id TEXT PRIMARY KEY,customer_id TEXT,environment TEXT,realm_id TEXT,remote_id TEXT);
    CREATE INDEX wholesale_invoiced_elsewhere_remote ON wholesale_invoiced_elsewhere(environment,realm_id,remote_id);
    CREATE TABLE quickbooks_settings(id INTEGER PRIMARY KEY,active_environment TEXT);
    INSERT INTO quickbooks_settings VALUES(1,'sandbox');
  `);
  db.prepare("INSERT INTO quickbooks_connections VALUES('production','connected','GB','GBP',?,?,?)")
    .run(connection.realm, connection.generation, connection.version);
  const map = data => db.prepare(`INSERT INTO quickbooks_environment_mappings VALUES('production',?,?,?)
    ON CONFLICT(environment,realm_id) DO UPDATE SET data=excluded.data`).run(connection.realm, connection.mappingVersion, JSON.stringify(data));
  map(common);
  const confirm = (localId, remoteId, generation = connection.generation) => db.prepare("INSERT INTO qb_history_links VALUES(?,?,?,?,1)")
    .run(connection.realm, generation, localId, String(remoteId));
  for (const [localId, remoteId] of Object.entries({ reviewed: 101, "history-only": 103, "confirmed-collision": 104,
    "missing-local": 105, "wrong-outbound": 108, "another-confirmed": 110 })) confirm(localId, remoteId);
  confirm("expired-proof", 106, "retired-generation");
  db.prepare("INSERT INTO qb_history_link_versions VALUES(?,?,?)").run(connection.realm, connection.generation, connection.linkVersion);
  const customer = db.prepare("INSERT INTO wholesale_preview VALUES('customer',?,?)");
  for (const id of ["reviewed", "legacy", "history-only", "legacy-collision", "confirmed-collision", "expired-proof", "wrong-outbound", "another-confirmed"]) {
    customer.run(id, JSON.stringify({ business: "Same business label", email: "same@example.invalid" }));
  }
  db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,link_version,from_day,to_day,created_at)
    VALUES('run',?,?,?,?,?,'2026-01-01','2026-12-31',1)`)
    .run(connection.realm, connection.generation, connection.version, connection.mappingVersion, connection.linkVersion);
  const insert = db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner)
    VALUES('run',?,?,?,?,?,?,?,?,?,?,?)`);
  function stage(id, customerRef, options = {}) {
    const { kind = "Invoice", date = day, number = "QBO-" + id, net = 1000, gross = 1200, balance = kind === "Invoice" ? 400 : null,
      issue = "", lines = JSON.stringify([{ item: "55", qty: 1, net }]), approved = "" } = options;
    insert.run(kind, String(id), date, String(customerRef), number, net, gross, balance, issue, lines, approved);
  }
  const rows = () => db.prepare(HISTORY_ROUTING_CTE + ` SELECT kind,remote_id AS id,customer_ref AS customer,local_id AS owner,
    disposition,reason,net,gross,balance FROM routed ORDER BY kind,remote_id`).all("run").map(row => ({ ...row }));
  const valid = () => db.prepare(`SELECT ${HISTORY_SCOPE_VALID} AS valid FROM qb_history_runs r WHERE r.id='run'`).get().valid;
  return { db, stage, rows, map, valid, confirm };
}

test("history routes only exact, actively confirmed ownership and retains signed accounting documents", t => {
  const { db, stage, rows, valid } = setup(t);
  stage(11, 101);
  stage(12, 102);
  stage(13, 103, { kind: "SalesReceipt" });
  stage(14, 104);
  stage(15, 105);
  stage(16, 106);
  stage(17, 108);
  stage(18, 109);
  stage(19, 101, { kind: "CreditMemo", net: -500, gross: -600 });
  stage(20, 101, { kind: "RefundReceipt", net: -400, gross: -480 });
  stage(21, 99999);
  stage(22, 101, { kind: "Estimate" });
  stage(23, 101, { date: "2026-02-31" });
  stage(24, 101, { gross: 10, net: 5, balance: 20 });
  stage(25, 101, { issue: "Voided in QuickBooks" });
  stage(26, 101, { lines: "invalid json" });
  stage(27, "", { kind: "SalesReceipt" });
  stage(28, 101, { date: "2025-12-31" });
  stage(29, 101, { balance: null });
  assert.equal(valid(), 1, "read-only Live history is unaffected by the Sandbox outbound switch");
  const byId = new Map(rows().map(row => [row.id, row]));
  const expected = {
    11: ["matched", "reviewed"], 12: ["unmatched", null], 13: ["matched", "history-only"],
    14: ["conflict", null], 15: ["unmatched", null], 16: ["unmatched", null], 17: ["conflict", null], 18: ["unmatched", null],
    19: ["matched", "reviewed"], 20: ["matched", "reviewed"], 21: ["unmatched", null], 22: ["unsupported", null],
    23: ["unsupported", null], 24: ["unsupported", null], 25: ["unsupported", null], 26: ["unsupported", null],
    27: ["unsupported", null], 28: ["unsupported", null], 29: ["matched", "reviewed"],
  };
  assert.deepEqual(Object.fromEntries([...byId].map(([key, row]) => [key, [row.disposition, row.owner]])), expected);
  assert.equal(byId.get("19").net, -500);
  assert.equal(byId.get("20").gross, -480);
  assert.equal(byId.get("29").balance, null, "verified sales remain reportable while the balance stays unknown");
  assert.match(byId.get("14").reason, /more than one wholesale business/);
  assert.match(byId.get("17").reason, /outbound customer/);
  db.exec("UPDATE quickbooks_environment_mappings SET version=4");
  assert.equal(valid(), 0);
  assert(rows().every(row => row.disposition === "conflict" && row.owner === null));
  db.exec("UPDATE quickbooks_environment_mappings SET version=3");
  db.exec("UPDATE qb_history_link_versions SET version=3");
  assert.equal(valid(), 0, "a history-only link change fences the old review");
  db.exec("UPDATE qb_history_link_versions SET version=2");
  db.exec("UPDATE quickbooks_connections SET generation='new-generation'");
  assert.equal(valid(), 0);
  db.exec(`UPDATE quickbooks_connections SET generation='${connection.generation}', version=8`);
  assert.equal(valid(), 0);
});

test("already represented identities, unresolved exports and financial overlap cannot add history", t => {
  const { db, stage, rows } = setup(t);
  const invoice = db.prepare("INSERT INTO wholesale_invoices VALUES(?,?,?,?)");
  invoice.run(1, "LOCAL-1", "reviewed", JSON.stringify({ invoiceDate: day, totals: { grossPence: 1200 } }));
  invoice.run(2, "REUSED", "another-confirmed", JSON.stringify({ supplyDate: day, totals: { grossPence: 2600 } }));
  const exported = db.prepare("INSERT INTO quickbooks_exports(id,environment,realm_id,remote_id,state,invoice_id) VALUES(?,?,?,?,?,?)");
  exported.run(1, "production", connection.realm, "1001", "linked", 1);
  exported.run(2, "production", connection.realm, "1002", "review", 1);
  exported.run(3, "sandbox", connection.realm, "1003", "linked", 1);
  exported.run(4, "production", "previous-company", "1004", "linked", 1);
  exported.run(5, "production", connection.realm, "1008", "linked", 1);
  const elsewhere = db.prepare("INSERT INTO wholesale_invoiced_elsewhere VALUES(?,?,'production',?,?)");
  elsewhere.run("ORD-A", "reviewed", connection.realm, "1005");
  elsewhere.run("ORD-B", "reviewed", connection.realm, "1005");
  elsewhere.run("ORD-C", "reviewed", connection.realm, "1006");
  elsewhere.run("ORD-D", "another-confirmed", connection.realm, "1006");
  elsewhere.run("ORD-E", "another-confirmed", connection.realm, "1008");
  stage(1001, 101, { number: "changed-number", gross: 1300 });
  stage(1002, 101);
  stage(1003, 101, { date: "2026-08-01" });
  stage(1004, 101, { date: "2026-08-01" });
  stage(1005, 101);
  stage(1006, 101);
  stage(1007, 101, { number: "REUSED", gross: 2700 });
  stage(1008, 101);
  stage(1009, 101, { number: "different" });
  stage(1010, 101, { issue: "Strangers invoice reference needs review" });
  stage(1011, 110, { net: 2500, gross: 2600 });
  stage(1001, 101, { kind: "SalesReceipt", gross: 1600 });
  const byKey = new Map(rows().map(row => [row.kind + row.id, row]));
  const result = id => byKey.get("Invoice" + id).disposition;
  assert.equal(result(1001), "duplicate");
  assert.equal(result(1002), "conflict");
  assert.equal(result(1003), "matched");
  assert.equal(result(1004), "matched");
  assert.equal(result(1005), "duplicate");
  assert.equal(result(1006), "conflict");
  assert.match(byKey.get("Invoice1007").reason, /already uses this number/);
  assert.equal(result(1008), "conflict");
  assert.match(byKey.get("Invoice1009").reason, /same amount and date/);
  assert.equal(result(1010), "conflict");
  assert.equal(result(1011), "conflict", "the original supply date also exposes a conflict");
  assert.equal(byKey.get("SalesReceipt1001").disposition, "matched", "the invoice ID belongs to its document kind");
  db.prepare("UPDATE quickbooks_exports SET payload=? WHERE id=1")
    .run(JSON.stringify({ CustomerRef: { value: "103" } }));
  stage(1012, 103);
  const contested = rows().find(row => row.id === "1012");
  assert.equal(contested.disposition, "conflict", "a frozen Live invoice attributes that exact remote customer to another business");
  assert.equal(contested.owner, null);
});

test("approval keeps only the same exact reviewed owner and rechecks later billing conflicts", t => {
  const { db, stage, rows, map, confirm } = setup(t);
  stage(31, 101, { approved: "reviewed" });
  stage(32, 103, { approved: "another-confirmed" });
  stage(33, 103);
  assert(rows().every(row => row.disposition === "matched"), "reading proposes eligible owners for review");
  for (const state of ["ready", "published"]) {
    db.prepare("UPDATE qb_history_runs SET state=?").run(state);
    assert.deepEqual(rows().map(row => row.disposition), ["matched", "conflict", "conflict"]);
  }
  db.prepare("INSERT INTO wholesale_invoiced_elsewhere VALUES(?,'reviewed','production',?,?)").run("NOW-LINKED", connection.realm, "31");
  assert.equal(rows()[0].disposition, "duplicate");
  db.exec("DELETE FROM wholesale_invoiced_elsewhere");
  map({ customerLinks: {} });
  db.exec("DELETE FROM qb_history_links");
  confirm("another-confirmed", 101);
  confirm("history-only", 103);
  assert(rows().every(row => row.disposition === "conflict" && row.owner === null), "restoring data under the same versions cannot reassign approved ownership");
});
