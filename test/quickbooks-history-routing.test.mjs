import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { HISTORY_ROUTING_CTE, HISTORY_SCOPE_VALID } from "../src/quickbooks/historyRouting.ts";
import { HISTORY_ALIAS_SCHEMA } from "../src/quickbooks/historyAliasesSchema.ts";
import { HISTORY_DELTA_SCHEMA } from "../src/quickbooks/historyDeltaSchema.ts";
import { SMART_HISTORY_SCHEMA } from "../src/quickbooks/historySmartSchema.ts";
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
    CREATE TABLE wholesale_invoiced_elsewhere(order_id TEXT PRIMARY KEY,customer_id TEXT,environment TEXT,realm_id TEXT,remote_id TEXT,remote_customer_id TEXT NOT NULL DEFAULT '');
    CREATE INDEX wholesale_invoiced_elsewhere_remote ON wholesale_invoiced_elsewhere(environment,realm_id,remote_id);
    CREATE TABLE wholesale_accounts(id TEXT PRIMARY KEY,customer_id TEXT UNIQUE,approval_status TEXT);
    CREATE TABLE wholesale_invites(customer_id TEXT,email TEXT,used_at INTEGER);
    CREATE TABLE sales_history(date TEXT,doc TEXT,kind TEXT,customer TEXT,pence INTEGER);
    CREATE TABLE quickbooks_settings(id INTEGER PRIMARY KEY,active_environment TEXT);
    INSERT INTO quickbooks_settings VALUES(1,'sandbox');
  `);
  for (const statement of [...SMART_HISTORY_SCHEMA,...HISTORY_ALIAS_SCHEMA,...HISTORY_DELTA_SCHEMA]) db.exec(statement);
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
  const elsewhere = db.prepare("INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id) VALUES(?,?,'production',?,?)");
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
  db.prepare("INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id) VALUES(?,'reviewed','production',?,?)").run("NOW-LINKED", connection.realm, "31");
  assert.equal(rows()[0].disposition, "duplicate");
  db.exec("DELETE FROM wholesale_invoiced_elsewhere");
  map({ customerLinks: {} });
  db.exec("DELETE FROM qb_history_links");
  confirm("another-confirmed", 101);
  confirm("history-only", 103);
  assert(rows().every(row => row.disposition === "conflict" && row.owner === null), "restoring data under the same versions cannot reassign approved ownership");
});

function smartDirectory(db) {
  db.exec("INSERT INTO qb_history_directory(run_id,captured_at,complete) VALUES('run',1,1)");
  return {
    local(id, business, email = '', extra = {}) {
      db.prepare("INSERT INTO wholesale_preview VALUES('customer',?,?)").run(id, JSON.stringify({ business,email,...extra }));
    },
    remote(id, display, email = '', { company = '', qualified = display, child = 0, eligible = 1 } = {}) {
      db.prepare("INSERT INTO qb_history_identities VALUES('run',?,?,?,?,?,?,?)")
        .run(String(id), display, company, qualified, email, child, eligible);
    },
    results() {
      const rows = db.prepare(HISTORY_ROUTING_CTE + ' SELECT remote_id,local_id,method,disposition,uploaded_report FROM routed').all('run');
      return Object.fromEntries(rows.map(row => [row.remote_id,row]));
    },
  };
}

test('automatic customer matching uses whole names, trusted inboxes and the full directory in both directions', t => {
  const { db,stage } = setup(t);
  const { local,remote,results } = smartDirectory(db);
  local('Mill', 'Mill & Wharf Limited','accounts@mill.example');
  remote(201,'Mill and Wharf Ltd.','accounts@mill.example');
  local('Books', 'Book Room','new@books.example',{quickbooksName:'Book Room Norwich'});
  remote(202,'Book Room Norwich');
  local('Legume', 'Beanery','buyer@beans.example');
  remote(203,'Beanery Trading UK','buyer@beans.example');
  local('East','Eastern Coffee','joint@example.test');
  local('West','Western Coffee','joint@example.test');
  remote(204,'Holding company','joint@example.test');
  local('parent','The Gables');
  local('branch','The Gables:Barrow');
  remote(205,'Barrow','',{company:'The Gables',qualified:'The Gables:Barrow',child:1});
  local('self','A separate buyer','self@example.test');
  db.exec("INSERT INTO wholesale_accounts VALUES('portal','self','approved')");
  remote(206,'Different organisation','self@example.test');
  local('pending','Potential buyer','pending@example.test');
  db.exec("INSERT INTO wholesale_accounts VALUES('application','pending','pending')");
  remote(207,'Potential buyer','pending@example.test');
  local('first','North Pier','pier@example.test');
  local('second','South Pier','elsewhere@example.test');
  remote(208,'South Pier','pier@example.test');
  local('arch','Arch Roasters','shared@arch.example');
  remote(209,'Arch Roasters','shared@arch.example');
  remote(210,'Retired Arch','shared@arch.example',{eligible:0});
  local('generic','Cash Sales');
  remote(211,'Cash Sales');
  local('ownership-change','Exchange Yard','original@exchange.example');
  remote(212,'Exchange Yard','new-operator@other.example');
  for(let ref=201;ref<=212;ref++)stage(ref,ref);
  let found=results();
  const matched = Object.entries(found).filter(([,r])=>r.local_id).map(([id,r])=>[id,r.local_id,r.method]);
  assert.deepEqual(matched, [['201','Mill','name-email'],['202','Books','name'],['203','Legume','email'],['205','branch','name']]);
  assert.equal(found['208'].disposition,'conflict');
  assert.equal(found['212'].disposition,'conflict','a name alone cannot overrule a different verified inbox');
  db.exec("INSERT INTO wholesale_invites VALUES('self','self@example.test',90)");
  assert.equal(results()['206'].local_id,'self');
  db.exec("DELETE FROM wholesale_invites; INSERT INTO qb_history_admin_emails VALUES('self','self@example.test')");
  assert.equal(results()['206'].method,'email');
  db.exec(`UPDATE wholesale_preview SET data=json_set(data,'$.email','new@example.test') WHERE id='self';
    UPDATE wholesale_preview SET data=json_set(data,'$.email','self@example.test') WHERE id='self'`);
  assert.equal(results()['206'].local_id,null, 'changing the address back does not restore admin verification');
});

test('shared billing inboxes produce at most one candidate row per remote customer and never assign an ambiguous sale', t => {
  const {db,stage}=setup(t);
  const {local,remote}=smartDirectory(db);
  for(let i=1;i<=200;i++){
    const name='Independent branch '+i;
    local('branch-'+i,name,'shared@billing.example');
    remote(4000+i,name,'shared@billing.example');
    stage(6000+i,4000+i);
  }
  local('independent','Independent buyer','single@billing.example');
  remote(4500,'Independent buyer','single@billing.example');
  stage(6500,4500);
  const keys=db.prepare(HISTORY_ROUTING_CTE+' SELECT COUNT(*) AS entries,COUNT(DISTINCT remote_id) AS customers FROM candidates').get('run');
  assert.deepEqual({...keys},{entries:201,customers:201});
  const groups=db.prepare(HISTORY_ROUTING_CTE+' SELECT disposition,COUNT(*) AS n,SUM(net) AS net FROM routed GROUP BY disposition ORDER BY disposition').all('run');
  assert.deepEqual(groups.map(row=>({...row})),[
    {disposition:'conflict',n:200,net:200000},{disposition:'matched',n:1,net:1000},
  ]);
});

test('a remembered customer ID survives a rename and cannot move transactions to a different buyer', t => {
  const { db,stage } = setup(t);
  const { local,remote,results } = smartDirectory(db);
  local('old','The Courtyard');
  remote(301,'New trading name');
  stage(401,301,{approved:'old'});
  db.prepare("INSERT INTO qb_history_auto_owners VALUES(?,?,?,?)").run(connection.realm,connection.generation,'301','old');
  db.exec("UPDATE qb_history_runs SET state='published'");
  assert.equal(results()['401'].method,'remembered');
  local('other','New trading name');
  assert.equal(results()['401'].local_id,null,'another account cannot inherit a pinned ID');
  db.exec("DELETE FROM wholesale_preview WHERE id='other'; UPDATE qb_history_identities SET eligible=0");
  assert.equal(results()['401'].local_id,null,'an inactive QuickBooks record cannot use an old automatic link');
});

test('the same uploaded report is identified once and repeated provider references are held', t => {
  const { db,stage } = setup(t);
  const { local,remote,results } = smartDirectory(db);
  local('yard','Yard Coffee');remote(401,'Yard Coffee');
  stage(501,401,{number:'FILE-100'});
  stage(502,401,{number:'FILE-OTHER'});
  stage(503,401,{number:'REPEATED'});
  stage(504,401,{number:'REPEATED'});
  db.prepare("INSERT INTO sales_history VALUES(?,'FILE-100','Invoice','Yard Coffee',400),(?,'FILE-100','Invoice','Yard Coffee',600),(?,'FILE-OTHER','Invoice','Another company',1000)").run(day,day,day);
  let found=results();
  assert.equal(found[501].uploaded_report,1);
  assert.equal(found[501].disposition,'matched','keep the only canonical invoice in the account ledger');
  assert.equal(found[502].uploaded_report,0,'date and total alone do not identify a report');
  for(const id of [503,504])assert.equal(found[id].disposition,'conflict');
  db.prepare("INSERT INTO wholesale_invoices VALUES(7,'FILE-100','yard',?)").run(JSON.stringify({invoiceDate:day,totals:{netPence:1000,grossPence:1200}}));
  assert.equal(results()[501].disposition,'duplicate','a matching site invoice is already the canonical ledger entry');
  stage(505,401,{number:'NEW-REFERENCE',date:'2026-08-08'});
  const amount=JSON.stringify({supplyDate:'2026-08-08',totals:{grossPence:'1200.00'}});
  db.prepare("INSERT INTO wholesale_invoices VALUES(8,'LEGACY','yard',?)").run(amount);
  assert.equal(results()[505].disposition,'conflict','automatic ownership still checks a legacy invoice amount and supply date');
  db.prepare("UPDATE wholesale_invoices SET data=json_set(data,'$.totals.grossPence','1200p') WHERE seq=8").run();
  assert.equal(results()[505].disposition,'matched','a nonnumeric amount cannot establish an overlap');
});

test('1,500 reviewed documents reconcile and paginate with indexed customer lookups', async t => {
  const { db,stage }=setup(t);
  const { local,remote }=smartDirectory(db);
  const report=db.prepare("INSERT INTO sales_history VALUES(?,?,'Invoice',?,?)");
  db.exec('BEGIN');
  for(let account=1;account<=125;account++) {
    const name='Norwich Wholesale '+account;
    local('business-'+account,name);
    remote(1000+account,name);
    db.prepare("INSERT INTO qb_history_aliases VALUES(?,?,?,?,1,'reviewed','','',1,'scale')")
      .run(connection.realm,connection.generation,String(1000+account),'business-'+account);
    for(let n=0;n<12;n++) {
      const id=10000+account*12+n,number='BOOK-'+id;
      stage(id,1000+account,{number,approved:'business-'+account});
      if(n%2===0) {
        report.run(day,number,name,800);
        report.run(day,number,name,200);
      }
    }
  }
  db.exec('COMMIT');
  const row=db.prepare(HISTORY_ROUTING_CTE+` SELECT COUNT(*) AS documents,COUNT(DISTINCT local_id) AS owners,
    SUM(uploaded_report) AS files,SUM(net) AS total FROM routed WHERE disposition='matched'`).get('run');
  assert.deepEqual({...row},{documents:1500,owners:125,files:750,total:1500000});
  db.exec("UPDATE qb_history_runs SET state='published'; UPDATE qb_history_settings SET active_run='run'");
  const {outputFiles}=await build({entryPoints:[new URL('../src/quickbooks/historyState.ts',import.meta.url).pathname],
    bundle:true,write:false,format:'esm',platform:'browser'});
  const {matchedPage,reviewPage}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'));
  const statements=[];
  const env={DB:{prepare(sql) {
    return {bind:(...args)=>({all() {
      statements.push({sql,args});
      return {results:db.prepare(sql).all(...args)};
    }})};
  }}};
  const first=await matchedPage(env,'run',0,'');
  assert.equal(statements.length,1,'rows, count and current scope share one reconciliation');
  const [{sql,args}]=statements;
  const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail);
  assert.ok(plan.some(step=>/SEARCH c USING .*\(kind=\? AND id=\?\)/.test(step)),
    'the transaction lookup must use the full customer key rather than compare each transaction with every business');
  assert.ok(plan.some(step=>step.includes('qb_history_delta_merged_document (realm=? AND generation=? AND entity=? AND remote_id=?)')),
    'an affected-document check must seek one typed provider ID');
  assert.ok(plan.some(step=>step.includes('qb_history_delta_open_survivor (realm=? AND generation=? AND survivor_id=? AND event_day>?')),
    'an unknown-origin check must seek the specific surviving customer and event date');
  assert.ok(plan.some(step=>step.includes('qb_history_alias_business (realm=? AND generation=? AND local_id=?)')),
    'the remote ID lookup seeks the exact wholesale business');
  assert.ok(plan.some(step=>step.includes('qb_history_alias_document_ref (run_id=? AND kind=? AND doc_number=? AND day=? AND gross=?)')),
    'each duplicate check among linked historical IDs seeks the exact document facts');
  assert.deepEqual([first.total,first.matches.length,first.nextOffset],[1500,30,30]);
  const second=await matchedPage(env,'run',first.nextOffset,'');
  assert.equal(new Set([...first.matches,...second.matches].map(row=>row.documentId)).size,60);
  const search=await matchedPage(env,'run',0,'wHOLESALE 125');
  assert.equal(search.total,12);
  assert.ok(search.matches.every(row=>row.localId==='business-125'));
  assert.equal(search.matches.filter(row=>row.uploadedReport).length,6);
  assert.deepEqual(await matchedPage(env,'run',500,'business-125'),{matches:[],total:12,nextOffset:null});
  assert.deepEqual(await reviewPage(env,'run',0),{review:[],reviewTotal:0,nextOffset:null});

  // A site invoice introduced after publication must disappear from matches immediately.
  const linked=first.matches[0];
  db.prepare("INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id) VALUES(?,?,'production',?,?)")
    .run('late-order',linked.localId,connection.realm,linked.documentId);
  assert.equal((await matchedPage(env,'run',0,linked.number)).total,0);
  const withheld=await reviewPage(env,'run',0);
  assert.deepEqual([withheld.reviewTotal,withheld.review[0].number,withheld.review[0].disposition],[1,linked.number,'duplicate']);
  assert.deepEqual(await reviewPage(env,'run',30),{review:[],reviewTotal:1,nextOffset:null});
  const other=first.matches[1];
  db.prepare("UPDATE qb_history_docs SET approved_owner='business-125' WHERE run_id='run' AND kind=? AND remote_id=?")
    .run(other.kind,other.documentId);
  assert.equal((await matchedPage(env,'run',0,other.number)).total,0,'another business cannot inherit a reviewed document');
  assert.equal((await matchedPage(env,'run',0,'business-125')).total,12);
  db.exec("UPDATE qb_history_settings SET active_run='replacement'");
  await assert.rejects(matchedPage(env,'run',0,''),error=>error.code==='quickbooks_history_changed');
  db.exec("UPDATE qb_history_settings SET active_run='run'; UPDATE quickbooks_connections SET realm_id='other-realm'");
  await assert.rejects(reviewPage(env,'run',0),error=>error.code==='quickbooks_history_changed');

});

test('a conflicting manual invoice attribution holds other documents on the same QuickBooks customer', t=>{
  const { db,stage }=setup(t);
  const { local,remote,results }=smartDirectory(db);
  local('quays','The Quays');local('old-quays','Former Quays operator');
  remote(600,'The Quays');stage(601,600);stage(602,600);
  db.prepare("INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id) VALUES('manual','old-quays','production',?,'601')").run(connection.realm);
  const found=results();
  assert.equal(found[602].disposition,'conflict');
  assert.equal(found[602].local_id,null);
});

test('legacy, verified and withdrawn historic billing IDs retain branch and document ownership', t => {
  const {db,stage,rows,map}=setup(t);
  const {local,remote}=smartDirectory(db);
  local('north','Quay:North');
  local('south','Quay:South');
  local('group','Quay');
  map({customerLinks:{north:'501',south:'502'}});
  for (const [id,name] of [[501,'Quay:North'],[503,'Quay:North old'],[502,'Quay:South'],[504,'Quay:South old']]) {
    remote(id,name.split(':')[1],'billing@quay.example',{company:'Quay',qualified:name,child:1,eligible:1});
  }
  const add=(localId,remoteId,enabled=1) => db.prepare(`INSERT INTO qb_history_aliases VALUES(?,?,?,?,?,'reviewed','Historical account','',1,'changes')`)
    .run(connection.realm,connection.generation,String(remoteId),localId,enabled);
  add('north',503);add('south',504);
  db.prepare("INSERT INTO qb_history_links VALUES(?,?,?,?,1)").run(connection.realm,connection.generation,'north','501');
  stage(9501,501,{number:'SAME',approved:'north'});
  stage(9502,503,{number:'SAME',approved:'north'});
  stage(9503,503,{number:'OTHER',approved:'north'});
  stage(9504,504,{number:'OTHER',approved:'south'});
  const byId=()=>Object.fromEntries(rows().map(r=>[r.id,r]));
  let result=byId();
  assert.match(result[9501].reason,/Two billing IDs/);
  assert.match(result[9502].reason,/Two billing IDs/);
  assert.equal(result[9503].owner,'north');
  assert.equal(result[9504].owner,'south','a different branch may use the same amount and reference');
  db.exec("UPDATE qb_history_runs SET state='published'; UPDATE qb_history_aliases SET enabled=0 WHERE remote_id='503'");
  assert.match(byId()[9503].reason,/withdrew/);
  db.exec("UPDATE qb_history_aliases SET enabled=1 WHERE remote_id='503'; INSERT INTO qb_history_auto_owners VALUES('live-realm','confirmed-generation','503','south')");
  assert.equal(byId()[9503].owner,null,'an older contrary owner holds the sale');
  db.exec("DELETE FROM qb_history_auto_owners; INSERT INTO qb_history_delta_holds VALUES('live-realm','confirmed-generation','Invoice','9504',0)");
  assert.equal(byId()[9504].owner,null,'a newer snapshot cannot clear a validated hold by age');
  db.exec("DELETE FROM qb_history_delta_holds; INSERT INTO qb_history_delta_holds VALUES('live-realm','confirmed-generation','Customer','504',0)");
  assert.equal(byId()[9504].owner,null,'a customer reparent/merge also holds its documents');
  db.exec("UPDATE qb_history_delta_holds SET generation='historical-generation'");
  assert.equal(byId()[9504].owner,'south');
  // A pre-correction bulk response cannot override the last independently observed association.
  db.prepare(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,
    source_at,seen_at,pending,provider_at,provider_ref,provider_present) VALUES(?,?,'Invoice','9504','','','',1,2,2,0,2,'503',1)`)
    .run(connection.realm,connection.generation);
  assert.match(byId()[9504].reason,/changed this record/);
  db.exec("UPDATE qb_history_delta_mirror SET provider_ref='504',provider_conflict=1");
  assert.equal(byId()[9504].owner,null,'conflicting point reads at one provider version stay private');
  db.exec("UPDATE qb_history_delta_mirror SET provider_conflict=0");
  assert.equal(byId()[9504].owner,'south');
  db.exec("UPDATE qb_history_delta_mirror SET entity='Customer',remote_id='504',provider_void=1");
  assert.equal(byId()[9504].owner,null,'an independently observed inactive customer stays private');
  db.exec('DELETE FROM qb_history_delta_mirror');
  db.prepare(`INSERT INTO qb_history_delta_merges(realm,generation,event_key,source_id,survivor_id,source_child,seen_at,source_run,event_day,event_at)
    VALUES(?,?,'transferred','503','504',0,2,'prior','2026-09-18',10)`).run(connection.realm,connection.generation);
  db.prepare("INSERT INTO qb_history_delta_merge_docs VALUES(?,?,'transferred','Invoice','9504')").run(connection.realm,connection.generation);
  stage(9505,504,{number:'UNRELATED',approved:'south'});
  stage(9506,504,{number:'UNSEEN-BEFORE-MERGE',approved:'south'});
  stage(9507,504,{number:'NEW-SALE',date:'2026-09-19',approved:'south'});
  db.prepare("INSERT INTO qb_history_delta_associations(realm,generation,entity,remote_id,customer_ref,first_seen) VALUES(?,?,'Invoice','9505','504',9)")
    .run(connection.realm,connection.generation);
  db.prepare("INSERT INTO qb_history_delta_associations(realm,generation,entity,remote_id,customer_ref,first_seen) VALUES(?,?,'Invoice','9506','504',10)")
    .run(connection.realm,connection.generation);
  for(const outcome of ['pending','proved','unproven']){
    db.prepare("UPDATE qb_history_delta_merges SET state=? WHERE event_key='transferred'").run(outcome);
    const after=byId();
    assert.match(after[9504].reason,/moved this record in a customer merge/);
    assert.equal(after[9504].owner,null,'a transferred document never moves to a different customer record on a provider event alone');
    assert.equal(after[9505].owner,'south','the surviving business retains its independently owned documents');
    assert.equal(after[9506].owner,null,'an older sale first observed on the survivor at or after the merge has unknown origin');
    assert.equal(after[9507].owner,'south','a new post-merge sale follows the ordinary ownership rules');
  }
  db.exec("UPDATE qb_history_delta_merges SET state='confirmed'");
  assert.equal(byId()[9504].owner,'south','a fully confirmed identity can use the reviewed owner');
  db.exec("UPDATE qb_history_aliases SET source='invoice',verified_at=2 WHERE remote_id='504'");
  assert.match(byId()[9504].reason,/next complete history check/,'a freshly inferred ID cannot restore access on an old capture');
  db.exec("UPDATE qb_history_runs SET created_at=3");
  assert.equal(byId()[9504].owner,'south','a later verified capture may approve the historical owner');

});
