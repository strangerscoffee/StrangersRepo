import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { remoteDatabase } from '../scripts/migrate-d1.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'payment-register-test-'));
after(() => rm(scratch, {recursive:true, force:true}));
async function load(name, resolveDir = process.cwd()) {
  const bundle = await build({stdin:{resolveDir,contents:`
    export { applySchema } from './src/schema';
    export { handlePaymentReceiptRoutes } from './src/quickbooks/paymentReceiptRoutes';
    export { RECEIPT_STALE_AFTER } from './src/quickbooks/paymentReceiptSync';
  `},bundle:true,platform:'node',format:'esm',write:false,nodePaths:[join(process.cwd(),'node_modules')]});
  const file = join(scratch, name + '.mjs');
  await writeFile(file, bundle.outputFiles[0].contents);
  return import(pathToFileURL(file));
}
const app = await load('projected');
const day = 86_400_000;
const now = Date.parse('2026-12-12T12:00:00Z');
const realm = '123';
const mode = 'production';
const query = (filters = '') => 'http://127.0.0.1/api/admin/wholesale/quickbooks/receipts?environment=production&' + filters;
const body = async (DB, filters, library = app) => {
  const response = await library.handlePaymentReceiptRoutes(new Request(query(filters)), {DB}, '/receipts');
  assert.equal(response.status, 200);
  return response.json();
};

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  t.mock.method(Date, 'now', () => now);
  let hook, summaryReads = 0;
  const DB = remoteDatabase('0'.repeat(32), '00000000-0000-0000-0000-000000000000', 'fixture', async (_url, request) => {
    const {batch} = JSON.parse(request.body);
    hook?.(batch);
    sqlite.exec('BEGIN');
    try {
      const result = batch.map(({sql,params}) => {
        if (sql.includes('AS receivedPence')) summaryReads++;
        return {success:true, results:sqlite.prepare(sql).all(...params)};
      });
      sqlite.exec('COMMIT');
      return Response.json({success:true,result});
    } catch (error) {
      sqlite.exec('ROLLBACK');
      return Response.json({success:false,errors:[{message:error.message}]},{status:400});
    }
  });
  await app.applySchema({DB});
  sqlite.exec(`
    UPDATE quickbooks_connections SET realm_id='${realm}',generation='live',version=2,company_name='Fixture',
      status='connected',country='GB',currency='GBP' WHERE environment='${mode}';
    INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      VALUES ('${mode}','${realm}','live',2,'cdc',${now-day},${now});
    INSERT INTO wholesale_preview(kind,id,data,updated_at,version)
      VALUES ('customer','local','{"business":"Test Account"}',1,1);
    INSERT INTO quickbooks_environment_mappings VALUES ('${mode}','${realm}','{"customerLinks":{"local":"23"}}',1,1);
  `);
  const insert = sqlite.prepare(`INSERT INTO qb_payment_receipts (environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES ('${mode}','${realm}',?,'live',2,?,'Fixture Receipt','AB-123',?,'GBP',?,?, 'cash',?,'',0,?,?,?,'','')`);
  const payment = (id, customer, date, amount, unapplied = amount, status = 'available', time = now) =>
    insert.run(String(id), customer, date, amount, unapplied, status, time, time, time);
  return {sqlite, DB, payment, summaryReads: () => summaryReads, beforeBatch(fn) { hook = fn; }};
}

test('the projected register shares totals across page cursors and invalidates after evidence and identity edits', async t => {
  const {sqlite, DB, payment, summaryReads} = await fixture(t);
  for (let i=1;i<=55;i++) payment(i,'23','2026-10-20',1000);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM qb_payment_register_revision').get().n,1,
    'migration leaves revisions passive while the previous Worker serves');
  const first = await body(DB);
  assert.equal(first.count,55);
  assert.equal(first.summary.availablePence,55_000);
  assert.equal(summaryReads(),1);
  assert.deepEqual(await body(DB),first);
  const second = await body(DB,'cursor='+encodeURIComponent(first.nextCursor));
  assert.equal(second.receipts.length,5);
  assert.equal(second.summary.availablePence,55_000);
  assert.equal(summaryReads(),1);
  assert.equal(new Set([...first.receipts,...second.receipts].map(row=>row.paymentId)).size,55);

  sqlite.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES ('new-evidence','production','123','Payment','55','update',${now+3000},${now+3000})`);
  const pending = await body(DB);
  assert.equal(pending.receipts.find(row=>row.paymentId==='55').reviewKind,'refresh');
  assert.equal(pending.summary.availablePence,54_000);
  assert.equal(summaryReads(),2);

  sqlite.exec("UPDATE quickbooks_events SET state='processing',lease_owner='worker',lease_until=1 WHERE event_key='new-evidence'");
  assert.equal((await body(DB)).summary.availablePence,54_000);
  assert.equal(summaryReads(),2, 'payment event lease claims retain the same review classification');

  sqlite.exec(`DELETE FROM quickbooks_events WHERE event_key='new-evidence';
    INSERT INTO qb_payment_evidence_holds VALUES ('production','123','55','23',1,1,${now},'admin')`);
  const held = await body(DB);
  assert.equal(held.receipts.find(row=>row.paymentId==='55').status,'held');
  assert.equal(held.summary.availablePence,54_000);

  sqlite.exec(`UPDATE wholesale_preview SET data='{"business":"Renamed Account"}' WHERE id='local'`);
  assert.equal((await body(DB)).receipts[0].accountName,'Renamed Account');

  sqlite.exec(`UPDATE quickbooks_environment_mappings SET data='{}'`);
  const groups = await body(DB,'status=decision');
  assert.equal(groups.count,54);
  assert.equal(groups.displayCount,1);
  assert.equal(groups.receipts[0].ownershipReceiptCount,54);
  assert.equal(groups.receipts[0].ownershipReceiptPence,54_000);
  assert.deepEqual(await body(DB,'status=decision'),groups);

  sqlite.exec(`INSERT INTO qb_payment_splits(id,environment,realm_id,payment_id,customer_id,local_customer_id,receipt_version,total_pence,
      payment_token,before_pence,after_pence,baseline,targets,provider,generation,connection_version,actor,created_at,status)
    VALUES ('split-1','production','123','54','23','local',1,1000,'0',1000,0,'[]','[]','fixture','live',2,'admin',${now},'uncertain')`);
  const split = await body(DB,'status=decision');
  assert.equal(split.count,53);
  assert.equal(split.summary.awaitingRefreshCount,1);
  assert.equal(split.receipts[0].ownershipReceiptCount,53);
});

test('format-one pages and totals cannot bring fully applied receipts back to the decisions queue', async t => {
  const {sqlite, DB, payment, summaryReads} = await fixture(t);
  payment(1,'81','2026-10-20',1000,0,'applied');

  // The pre-#449 Worker saved this ownership decision without changing the source receipt.
  const oldPage = {
    payment_id:'1',customer_id:'81',customer_name:'Fixture Receipt',account_id:null,account_name:null,
    matched_account_id:null,matched_account_name:null,reference:'AB-123',txn_date:'2026-10-20',currency:'GBP',
    total_pence:1000,unapplied_pence:0,reserved_pence:0,available_pence:0,display_status:'review',review_kind:'decision',
    review_issue:'ownership',internal_shop:0,effect:'cash',review_reason:'Verify which wholesale business owns this QuickBooks customer.',
    reason:'',provider_updated_at:now,observed_at:now,version:1,
  };
  const oldSummary = {
    count:1,displayCount:null,receivedPence:1000,reservedPence:0,heldPence:0,availablePence:0,reviewCount:1,
    awaitingRefreshCount:0,needsDecisionCount:1,unverifiedCreditCount:0,internalPence:0,externalPence:1000,
    awaitingAllocationPence:0,from:'2026-10-20',to:'2026-10-20',accountVerified:null,lastCheckedAt:null,
  };
  sqlite.exec("UPDATE qb_payment_register_revision SET activation=2,revision=1 WHERE environment='' AND realm_id=''");
  const seed = sqlite.prepare("INSERT INTO qb_payment_register_projection VALUES('production',?,?,'1:0',?)");
  for (const [status,pageSlot,summarySlot] of [['all',31,82],['decision',16,67]]) {
    const key = [1,realm,'live',2,'connected',[status,'all',null,null]];
    const grouped = status === 'decision';
    seed.run(pageSlot,JSON.stringify([...key,['newest',null]]),JSON.stringify([
      grouped ? {...oldPage,ownershipReceiptCount:1,ownershipReceiptPence:1000} : oldPage,
    ]));
    seed.run(summarySlot,JSON.stringify(key),JSON.stringify({...oldSummary,displayCount:grouped ? 1 : null}));
  }

  const register = await body(DB);
  const decisions = await body(DB,'status=decision');
  assert.equal(register.summary.needsDecisionCount,0);
  assert.equal(register.receipts[0].status,'applied');
  assert.equal(register.receipts[0].reviewKind,null);
  assert.equal(register.summary.receivedPence,1000);
  assert.equal(decisions.summary.needsDecisionCount,0);
  assert.equal(decisions.displayCount,0);
  assert.deepEqual(decisions.receipts,[]);
  assert.equal(summaryReads(),2,'both saved summaries were skipped on upgrade');
  assert.deepEqual(await body(DB),register);
  assert.deepEqual(await body(DB,'status=decision'),decisions);
  assert.equal(summaryReads(),2,'the next read uses the replacement projections');
  assert.deepEqual(await body(DB,'q=AB-123'),register);
  assert.deepEqual(await body(DB,'status=decision&q=AB-123'),decisions);
});

test('format-two receipt projections cannot revive a zero-value allocation decision', async t => {
  const {sqlite, DB, payment, summaryReads} = await fixture(t);
  const reason = 'Check how this zero-value payment affects the account.';
  payment(1493,'81','2026-10-20',0,0,'review');
  sqlite.prepare("UPDATE qb_payment_receipts SET effect='noncash',reason=? WHERE payment_id='1493'").run(reason);
  const oldPage = {
    payment_id:'1493',customer_id:'81',customer_name:'Fixture Receipt',account_id:null,account_name:null,
    matched_account_id:null,matched_account_name:null,reference:'AB-123',txn_date:'2026-10-20',currency:'GBP',
    total_pence:0,unapplied_pence:0,reserved_pence:0,available_pence:0,display_status:'review',review_kind:'decision',
    review_issue:'receipt',internal_shop:0,effect:'noncash',review_reason:reason,reason,
    provider_updated_at:now,observed_at:now,version:1,
  };
  const oldSummary = {
    count:1,displayCount:null,receivedPence:0,reservedPence:0,heldPence:0,availablePence:0,reviewCount:1,
    awaitingRefreshCount:0,needsDecisionCount:1,unverifiedCreditCount:0,internalPence:0,externalPence:0,
    awaitingAllocationPence:0,from:'2026-10-20',to:'2026-10-20',accountVerified:null,lastCheckedAt:null,
  };
  sqlite.exec("UPDATE qb_payment_register_revision SET activation=2,revision=1 WHERE environment='' AND realm_id=''");
  const seed = sqlite.prepare("INSERT INTO qb_payment_register_projection VALUES('production',?,?,'1:0',?)");
  for (const [status,pageSlot,summarySlot] of [['all',32,83],['decision',47,98]]) {
    const key = [2,realm,'live',2,'connected',[status,'all',null,null]];
    seed.run(pageSlot,JSON.stringify([...key,['newest',null]]),JSON.stringify([oldPage]));
    seed.run(summarySlot,JSON.stringify(key),JSON.stringify({...oldSummary,displayCount:status==='decision' ? 1 : null}));
  }
  const register = await body(DB);
  const decisions = await body(DB,'status=decision');
  assert.equal(register.summary.reviewCount,0);
  assert.equal(register.receipts[0].status,'recorded');
  assert.equal(register.receipts[0].reason,'');
  assert.equal(decisions.displayCount,0);
  assert.deepEqual(decisions.receipts,[]);
  assert.equal(summaryReads(),2);
  assert.deepEqual(await body(DB),register);
  assert.deepEqual(await body(DB,'status=decision'),decisions);
  assert.equal(summaryReads(),2);
  assert.deepEqual(await body(DB,'q=AB-123'),register);
  assert.deepEqual(await body(DB,'status=decision&q=AB-123'),decisions);
});

test('broad receipt summaries keep held, reserved and pending amounts scoped to their evidence', async t => {
  const {sqlite, DB, payment} = await fixture(t);
  for (const [id, customer, amount] of [[1,'23',1000],[2,'23',1500],[3,'23',1800],[4,'23',2000],[5,'23',2200],
    [6,'23',0],[7,'44',3000],[8,'23',900]]) {
    payment(id,customer,'2026-11-20',amount,amount,id===6?'void':'available');
  }
  const reserve = sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,
    customer_id,currency,amount_pence,requested_pence,applied_pence,status,reason,allocation_baseline,created_at,updated_at,updated_by)
    VALUES(?,?,'123',?,?,'local','23','GBP',?,1000,?,?,?,?,1,1,'fixture')`);
  reserve.run('active-a','production','1','WS-1',250,0,'reserved','','[]');
  reserve.run('active-b','production','1','WS-2',100,0,'reserved','','[]');
  reserve.run('changed','production','2','WS-3',100,200,'review',
    'The QuickBooks allocation changed. Recheck the original receipt and invoice.','[]');
  reserve.run('legacy','production','3','WS-4',200,100,'reserved','',null);
  reserve.run('other-environment','sandbox','4','WS-5',900,0,'review','','[]');
  reserve.run('void','production','6','WS-6',200,0,'reserved','','[]');
  sqlite.exec(`
    INSERT INTO qb_internal_shop_customers(environment,realm_id,customer_id,source_payment_id,confirmed_at)
      VALUES ('production','123','44','7',${now});
    INSERT INTO qb_payment_evidence_holds VALUES ('production','123','4','99',1,1,${now},'fixture');
    INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,state,created_at) VALUES
      ('done','production','123','Payment','4','update',${now+5000},'done',${now+5000}),
      ('older','production','123','Payment','4','update',${now-5000},'queued',${now-5000}),
      ('newer','production','123','Payment','5','update',${now+5000},'queued',${now+5000}),
      ('blocked','production','123','Payment','5','update',${now+5000},'review',${now+5000}),
      ('pending','production','123','Payment','8','update',${now+5000},'queued',${now+5000});
  `);
  const broad = await body(DB);
  assert.deepEqual(broad.summary,{count:8,receivedPence:6300,reservedPence:350,heldPence:800,availablePence:2650,
    reviewCount:5,awaitingRefreshCount:1,needsDecisionCount:4,unverifiedCreditCount:0});
  assert.deepEqual(broad.totals,{internalPence:3000,externalPence:6300,awaitingAllocationPence:900,
    from:'2026-11-20',to:'2026-11-20'});
  for (const filters of ['', 'scope=external&from=2026-11-01', 'scope=internal', 'status=decision', 'status=refresh', 'status=reserved']) {
    const [register, byReference] = [await body(DB,filters),await body(DB,'q=AB-123&'+filters)];
    assert.deepEqual(register,byReference,filters);
  }
});

test('Needs customer link shows only ownership work and keeps individual receipt totals and exports', async t => {
  const {sqlite, DB, payment} = await fixture(t);
  payment(11,'44','2026-10-20',1000);
  payment(12,'44','2026-10-21',1100);
  payment(13,'44','2026-10-25',777);
  payment(14,'','2026-10-20',2500);
  payment(15,'','2026-10-19',1500);
  payment(16,'23','2026-10-21',1600);
  payment(17,'444','2026-10-21',1700,1700,'review');
  payment(18,'45','2026-10-21',1800);
  payment(19,'44','2026-10-21',0,0,'void');
  payment(20,'77','2026-10-21',2000);
  sqlite.exec(`UPDATE qb_payment_receipts SET connection_generation='old' WHERE payment_id='13';
    UPDATE qb_payment_receipts SET reference='Specific receipt' WHERE payment_id='11';
    INSERT INTO qb_payment_evidence_holds VALUES ('production','123','18','45',1,1,${now},'fixture');
    INSERT INTO qb_internal_shop_customers VALUES ('production','123','77','20',${now});
    INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      VALUES ('pending-verified','production','123','Payment','16','update',${now+3000},${now+3000});`);

  const filter = 'status=ownership';
  const page = await body(DB,filter);
  assert.deepEqual(page.receipts.map(row=>[row.paymentId,row.ownershipReceiptCount,row.ownershipReceiptPence]),
    [['13',undefined,undefined],['12',2,2100],['14',undefined,undefined],['15',undefined,undefined]]);
  assert.equal(page.count,5);
  assert.equal(page.displayCount,4);
  assert.equal(page.summary.reviewCount,5);
  assert.equal(page.summary.needsDecisionCount,5);
  assert.equal(page.summary.awaitingRefreshCount,0);
  assert.equal(page.summary.receivedPence,6100);
  assert.equal(page.summary.availablePence,0);
  assert.deepEqual(await body(DB,filter),page);
  assert.equal((await body(DB,filter+'&scope=internal')).count,0);
  const dated = await body(DB,filter+'&from=2026-10-21&to=2026-10-21');
  assert.deepEqual(dated.receipts.map(row=>[row.paymentId,row.ownershipReceiptCount]),[['12',1]]);
  const searched = await body(DB,filter+'&q=Specific%20receipt&sort=business');
  assert.equal(searched.count,1);
  assert.equal(searched.displayCount,1);
  assert.deepEqual(searched.receipts.map(row=>[row.paymentId,row.ownershipReceiptCount]),[['11',1]]);

  const csvUrl = new URL(query(filter));
  csvUrl.pathname += '/export.csv';
  const csv = await app.handlePaymentReceiptRoutes(new Request(csvUrl),{DB},'/receipts/export.csv');
  assert.equal(csv.status,200);
  assert.deepEqual((await csv.text()).trimEnd().split('\r\n').slice(1).map(row=>JSON.parse(row.split(',')[3])), ['13','12','14','11','15']);

  sqlite.exec(`INSERT INTO wholesale_preview(kind,id,data,updated_at,version)
    VALUES ('customer','confirmed','{"business":"Confirmed business"}',1,1);
    UPDATE quickbooks_environment_mappings SET data='{"customerLinks":{"local":"23","confirmed":"44"}}';`);
  const linked = await body(DB,filter);
  assert.deepEqual(linked.receipts.map(row=>row.paymentId),['14','15']);
  assert.equal(linked.count,2);
  assert.equal(linked.displayCount,2);
});

test('largest-first pagination includes every unknown-amount receipt after known amounts', async t => {
  const {DB, payment} = await fixture(t);
  for (let i=100; i<230; i++) {
    const amount = i<155 ? 1000 : null;
    payment(i,String(i+1000),i%2===0 ? '2026-10-20' : '',amount);
  }
  payment(230,'1100','2026-10-21',null);

  for (const filters of ['sort=largest', 'sort=largest&q=AB-123', 'sort=largest&status=decision', 'sort=largest&status=review', 'sort=largest&status=ownership']) {
    const grouped = filters.includes('status=');
    const first = await body(DB,filters);
    assert.equal(first.count,131);
    assert.equal(first.receipts.length,50);
    if (grouped) {
      const group = first.receipts.find(row=>row.paymentId==='100');
      assert.equal(first.displayCount,130);
      assert.equal(group.ownershipReceiptCount,2);
      assert.equal(group.ownershipReceiptPence,1000);
    }
    const second = await body(DB,filters+'&cursor='+encodeURIComponent(first.nextCursor));
    assert.equal(second.receipts.length,50);
    assert.deepEqual(second.receipts.map(row=>row.totalPence),[...Array(5).fill(1000),...Array(45).fill(null)]);
    assert.deepEqual(JSON.parse(atob(second.nextCursor)).slice(4),['largest',null]);
    const third = await body(DB,filters+'&cursor='+encodeURIComponent(second.nextCursor));
    assert.equal(third.receipts.length,grouped ? 30 : 31);
    assert.equal(third.nextCursor,null);
    assert.ok(third.receipts.every(row=>row.totalPence===null));
    assert.equal(new Set([...first.receipts,...second.receipts,...third.receipts].map(row=>row.paymentId)).size,grouped ? 130 : 131);
  }
});

test('a time-expired or broken projection falls back to current evidence and an intervening write fences publication', async t => {
  const {sqlite, DB, payment, beforeBatch, summaryReads} = await fixture(t);
  payment(1,'23','2026-10-20',1000,1000,'available',now-app.RECEIPT_STALE_AFTER-1);
  let rebased = false;
  beforeBatch(batch => {
    if (!rebased && batch.some(({sql})=>sql.includes('INSERT INTO qb_payment_register_projection'))) {
      rebased = true;
      sqlite.exec("UPDATE qb_payment_receipts SET total_pence=1300,unapplied_pence=1300,version=2 WHERE payment_id='1'");
    }
  });
  assert.equal((await body(DB)).summary.availablePence,1000);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM qb_payment_register_projection').get().n,0);
  assert.equal((await body(DB)).summary.availablePence,1300);
  assert.equal(summaryReads(),2);
  sqlite.exec("UPDATE qb_payment_register_projection SET value='{'");
  const warn = t.mock.method(console,'warn',()=>{});
  assert.equal((await body(DB)).summary.availablePence,1300);
  assert.equal(warn.mock.callCount(),1);
  assert.equal((await body(DB)).summary.availablePence,1300);
  assert.equal(warn.mock.callCount(),1, 'a corrupt entry is replaced with the recomputed projection');
  sqlite.exec(`UPDATE qb_payment_register_revision SET activation=0 WHERE environment='' AND realm_id='';
    UPDATE qb_payment_receipts SET total_pence=1500,unapplied_pence=1500,version=3 WHERE payment_id='1';`);
  assert.equal((await body(DB)).summary.availablePence,1500);
  assert.equal(sqlite.prepare("SELECT activation FROM qb_payment_register_revision WHERE environment=''").get().activation,0);
  sqlite.exec("UPDATE qb_payment_register_revision SET activation=1 WHERE environment='' AND realm_id=''");
  assert.equal((await body(DB)).summary.availablePence,1500);
  t.mock.method(Date,'now',()=>now+app.RECEIPT_STALE_AFTER+1);
  const stale = await body(DB);
  assert.equal(stale.sync.stale,true);
  assert.equal(stale.summary.availablePence,0);
  assert.equal(stale.receipts[0].reviewKind,'refresh');
});

async function localRegister(t, name) {
  const runtime = new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name,compatibilityDate:'2026-10-01',
    manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response();}}'}}},
    env:{DB:{type:'d1',name}},
  }}]});
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database('DB');
  await app.applySchema({DB});
  await DB.prepare(`UPDATE quickbooks_connections SET realm_id='123',generation='live',version=2,company_name='Fixture',
    status='connected',country='GB',currency='GBP' WHERE environment='production'`).run();
  return DB;
}

test('D1 filters applied receipts and available credit across cold and warm Live reads', async t => {
  const DB = await localRegister(t, 'payment-register-live-filters');
  for (const status of ['applied','available']) {
    const empty = await body(DB,'status='+status+'&scope=external');
    assert.equal(empty.count,0);
    assert.deepEqual(empty.receipts,[]);
  }

  const paid = DB.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
    customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
    provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES('production','123',?,'live',2,?,'Fixture Account','D1-REF','2026-12-10','GBP',?,?,?,?,'',0,?,?,?,'','')`);
  const allocate = DB.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
    VALUES('production','123',?,0,0,'Invoice','11',?)`);
  const reserve = DB.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
    amount_pence,requested_pence,status,allocation_baseline,created_at,updated_at,updated_by)
    VALUES(?,'production','123',?,'WS-1','local','23','GBP',?,?,'reserved','[]',1,1,'fixture')`);
  const at = Date.now();
  await DB.batch([
    DB.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      VALUES ('production','123','live',2,'cdc',?,?)`).bind(at-day,at),
    DB.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
      VALUES('customer','local','{"business":"Fixture Account"}',1,1)`),
    DB.prepare(`INSERT INTO quickbooks_environment_mappings VALUES ('production','123','{"customerLinks":{"local":"23"}}',1,1)`),
    ...[
      ['70','81',1000,0,'cash','applied'],
      ['71','23',1000,600,'cash','available'],
      ['72','23',1000,1000,'cash','available'],
      ['73','23',1000,600,'cash','available'],
      ['74','23',0,0,'noncash','recorded'],
      ['75','23',1000,1000,'cash','available'],
    ].map(row => paid.bind(...row,at,at,at)),
    allocate.bind('71',400),allocate.bind('72',0),allocate.bind('73',400),
    reserve.bind('part-held','71',200,200),reserve.bind('fully-held','72',1000,1000),
    DB.prepare(`INSERT INTO qb_payment_evidence_holds VALUES ('production','123','73','23',1,1,?,'fixture')`).bind(at),
  ]);
  const applied = await body(DB,'status=applied&scope=external');
  const available = await body(DB,'status=available&scope=external');
  assert.deepEqual(applied.receipts.map(row => [row.paymentId,row.status]),[['71','reserved'],['70','applied']]);
  assert.deepEqual(available.receipts.map(row => [row.paymentId,row.status,row.availablePence]),[
    ['75','available',1000],['71','reserved',400],
  ]);
  for (const [status,result] of [['applied',applied],['available',available]]) {
    assert.equal(result.count,2);
    assert.deepEqual(await body(DB,'scope=external&status='+status),result);
    assert.deepEqual(await body(DB,'scope=external&q=D1-REF&status='+status),result);
  }
});

test('the D1 migration preserves old write counts until the register activates and SQLite changes() stays source-only', async t => {
  const DB = await localRegister(t, 'payment-register-migration');
  await DB.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
    VALUES ('production','123','live',2,'cdc',?,?)`).bind(Date.now()-day,Date.now()).run();
  const event = key => DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES (?,'production','123','Payment','55','create',?,?)`).bind(key,Date.now(),Date.now());
  assert.equal((await event('old-worker').run()).meta.changes,1);
  assert.equal((await body(DB)).count,0);
  const [active, count] = await DB.batch([event('new-worker'),DB.prepare('SELECT changes() AS count')]);
  assert.equal(active.meta.changes,2);
  assert.equal(count.results[0].count,1);
  assert.equal((await body(DB)).count,0);
  await DB.prepare("UPDATE qb_payment_register_revision SET activation=0 WHERE environment='' AND realm_id=''").run();
  assert.equal((await event('rolled-back-worker').run()).meta.changes,1);
});

test('order revisions follow invoice events and only the matching company’s linked payments', async t => {
  const {sqlite} = await fixture(t);
  const seq = () => sqlite.prepare("SELECT seq FROM workspace_revisions WHERE scope='orders'").get().seq;
  const event = sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES (?,'production',?,?,?,'create',1,1)`);
  const before = seq();
  event.run('first','123','Payment','55');
  assert.equal(seq(),before);
  event.run('invoice','123','Invoice','77');
  assert.equal(seq(),before+1);
  sqlite.exec(`INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,
    payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,created_at,updated_at)
    VALUES(888,'production','123','Test','',888,'invoice-888','','{}','','','test','{}','{}','live',1,1,1)`);
  const unlinked = seq();
  sqlite.exec("INSERT INTO quickbooks_payment_links VALUES(888,'55')");
  assert.equal(seq(),unlinked+1);
  event.run('other','999','Payment','55');
  assert.equal(seq(),unlinked+1);
  event.run('matched','123','Payment','55');
  assert.equal(seq(),unlinked+2);
  sqlite.exec("UPDATE quickbooks_events SET entity_id='66' WHERE event_key='matched'");
  assert.equal(seq(),unlinked+3,'the old link stops contributing');
  sqlite.exec("DELETE FROM quickbooks_events WHERE event_key='first'");
  assert.equal(seq(),unlinked+4);
});

test('indexed sorted pages and queue totals match the live register on 100,000 payments', {skip:process.env.QB_REGISTER_BENCHMARK!=='1'}, async t => {
  const {sqlite,DB,payment,summaryReads} = await fixture(t);
  const insertPayments = () => {
    const started = performance.now();
    sqlite.exec('BEGIN');
    for (let i=1;i<=100_000;i++) {
      const date = new Date(now-(i%420)*day).toISOString().slice(0,10);
      const customer = i%15 ? '23' : String(40+i%600);
      const status = i%100===0 ? 'void' : i%13===0 ? 'applied' : i%91===0 ? 'review' : 'available';
      const amount = 1000+i%200_000;
      payment(i,customer,date,amount,status==='available'?amount:0,status);
    }
    sqlite.exec('COMMIT');
    return Math.round(performance.now()-started);
  };
  sqlite.exec("UPDATE qb_payment_register_revision SET activation=2 WHERE environment='' AND realm_id=''");
  const projectedInsertMs = insertPayments();
  const baselineDir = process.env.QB_REGISTER_BASELINE_DIR;
  const baseline = baselineDir ? await load('baseline',baselineDir) : app;
  const timed = async (filters, lib) => {
    const started = performance.now();
    const output = await body(DB, filters, lib);
    return {output, ms: Math.round((performance.now()-started)*100)/100};
  };
  const timeBaseline = async filters => {
    if (baselineDir) return timed(filters,baseline);
    sqlite.exec("UPDATE qb_payment_register_revision SET activation=0 WHERE environment='' AND realm_id=''");
    try {
      return await timed(filters,baseline);
    } finally {
      sqlite.exec("UPDATE qb_payment_register_revision SET activation=2 WHERE environment='' AND realm_id=''");
    }
  };
  for (const filters of ['', 'sort=largest', 'scope=external&from=2026-11-01&to=2026-12-12', 'status=applied', 'q=AB-123']) {
    const before = await timeBaseline(filters);
    const cold = await timed(filters,app);
    assert.deepEqual(cold.output,before.output);
    const measured = [];
    for (let i=0;i<5;i++) {
      const warm = await timed(filters,app);
      assert.deepEqual(warm.output,before.output);
      measured.push(warm.ms);
    }
    const reads = summaryReads();
    const cursorFilter = filters+'&cursor='+encodeURIComponent(before.output.nextCursor);
    const beforePage = await timeBaseline(cursorFilter);
    const page = await timed(cursorFilter,app);
    assert.deepEqual(page.output,beforePage.output);
    assert.equal(summaryReads()-reads,filters.startsWith('q=')?2:1);
    t.diagnostic(JSON.stringify({payments:100_000,filters,baselineMs:before.ms,coldMs:cold.ms,warmMs:measured,baselinePageMs:beforePage.ms,newCursorMs:page.ms}));
  }
  for (const {name} of sqlite.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'qb_register_*'").all()) {
    sqlite.exec(`DROP TRIGGER ${name}`);
  }
  sqlite.exec(`DROP INDEX qb_payment_receipts_amount; DROP INDEX qb_payment_register_pending; DROP INDEX qb_payment_register_blocked;
    DELETE FROM qb_payment_receipts;`);
  const baselineInsertMs = insertPayments();
  t.diagnostic(JSON.stringify({payments:100_000,projectedInsertMs,baselineInsertMs}));
});

test('daily reconciliation uses saved coverage, verified cash dates and a current company fence', async t => {
  const { sqlite, DB, payment, beforeBatch } = await fixture(t);
  const invoice = sqlite.prepare(`INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES(?,? ,?,'local','fixture',?,?,'fixture')`);
  const exported = sqlite.prepare(`INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,
    fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES(?,'production','123','Fixture','',?,?,'','{"CustomerRef":{"value":"23"}}','','','fixture','{}','[]','live',1,'linked',?,1,1)`);
  const observation = sqlite.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,sync_token,
    reason,read_started_at,observed_at,due_date) VALUES(?,?,?,?,'1','',?,?,?)`);
  const order = sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)");
  const coverage = sqlite.prepare("INSERT OR IGNORE INTO wholesale_invoice_coverage(order_id,invoice_id) VALUES(?,?)");
  const allocation = sqlite.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_id,
    txn_type,amount_pence) VALUES('production','123',?,0,0,?,'Invoice',1000)`);
  for (const [seq, issued, due, status] of [
    [1,'2026-11-01','2026-11-07','paid'], [2,'2026-11-07','2026-11-14','paid'],
    [3,'2026-11-18','2026-12-01','unpaid'], [4,'2026-12-05','2026-12-20','unpaid'],
    [5,'2026-12-05','2026-12-21','part-paid'],[6,'2026-12-05','2026-12-22','unlinked'],
    [7,'2026-12-05','2026-12-23','unpaid'], [10,'2026-11-13','2026-11-17','paid'],
  ]) {
    const issuedAt = Date.parse(issued + 'T12:00:00Z');
    const orderId = 'WS-' + String(seq).padStart(32,'0');
    order.run(orderId, JSON.stringify({ customerId:'local', preview:false, status:'Dispatched', dispatchedAt:issuedAt, reference:'PUR-' + seq, locationSnapshot:{id:'primary',name:'Shop'} }), issuedAt);
    invoice.run(seq, 'FIX-' + seq, orderId, JSON.stringify({ invoiceDate:issued, orderReference:'PUR-' + seq, billTo:{name:'Test Account'}, deliveryLocation:{name:'Shop'}, totals:{grossPence:1000} }), issuedAt);
    coverage.run(orderId, seq);
    if (status === 'unlinked') continue;
    exported.run(seq, seq, 'req-' + seq, String(200 + seq));
    observation.run(seq,status,status === 'paid' ? 0 : 800,status === 'paid' ? 1000 : status === 'part-paid' ? 200 : 0,
      seq === 7 ? now - 2 * day : now, seq === 7 ? now - 2 * day : now, due);
    if (status === 'paid') {
      payment(seq,'23',seq===10?'2026-11-16':seq===2?'2026-11-12':due,1000,0,'applied');
      allocation.run(String(seq),String(200 + seq));
    }
  }
  order.run('WS-' + '8'.padStart(32,'0'),JSON.stringify({customerId:'local',preview:false,status:'Dispatched',dispatchedAt:now - day,reference:'UNBILLED'}),now);
  order.run('WS-' + '9'.padStart(32,'0'),JSON.stringify({customerId:'local',preview:false,status:'Dispatched',dispatchedAt:now - day,tab:{at:now - day},reference:'OPEN TAB'}),now);
  payment(1493,'23','2026-12-04',0,0,'review');
  sqlite.exec(`UPDATE qb_payment_receipts SET effect='noncash',reason='Check how this zero-value payment affects the account.' WHERE payment_id='1493';
    INSERT INTO quickbooks_payment_links VALUES(5,'1493'), (10,'1493');`);
  sqlite.exec("INSERT INTO quickbooks_payment_links VALUES(5,'99977'); UPDATE wholesale_preview SET data=json_set(data,'$.quickbooksName','Trading label') WHERE id='local';");
  const read = async (action, qs = '') => {
    const result = await app.handlePaymentReceiptRoutes(new Request(query(qs)), {DB}, action);
    assert.equal(result.status, 200);
    return result.json();
  };
  const before = sqlite.prepare('SELECT total_changes() AS count').get().count;
  let applied = await read('/receipts/2');
  assert.deepEqual(applied.receipt.verifiedAccount, {tradingName:'Trading label',locations:[{id:'primary',name:'Test Account'}]});
  const initial = await read('/receipts/health');
  assert.ok(initial.daily, 'daily checks run against the full migrated fixture');
  assert.deepEqual(initial.daily.unbilled.map(entry => entry.reference), ['UNBILLED']);
  assert.deepEqual(initial.daily.exceptions.map(entry => [entry.number,entry.issue,entry.paymentId]), [
    ['FIX-7','invoice-check',null],['FIX-6','invoice-not-linked',null],['FIX-5','receipt-check','99977'],
  ]);
  assert.deepEqual(initial.daily.due.map(entry => [entry.number,entry.balancePence,entry.estimatedReceipt]),
    [['FIX-4',800,{day:'2026-12-19',count:3}]]);
  assert.deepEqual(initial.daily.overdue.map(entry => [entry.number,entry.estimatedReceipt]), [['FIX-3',undefined]]);
  assert.deepEqual(initial.daily.late.map(entry => [entry.number,entry.previous.map(previous => previous.number)]), [['FIX-3',['FIX-10','FIX-2']]]);
  assert.equal(sqlite.prepare('SELECT total_changes() AS count').get().count,before);
  sqlite.exec(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('late-invoice','production','123','Invoice','204','update',${now},${now})`);
  const changed = (await read('/receipts/health')).daily;
  assert.ok(changed.exceptions.some(entry => entry.number==='FIX-4' && entry.issue==='invoice-check'));
  assert.deepEqual(changed.due,[]);
  sqlite.exec(`UPDATE qb_payment_sync SET covered_through=${now-2*day}`);
  const stale = (await read('/receipts/health')).daily;
  assert.equal(stale.receiptCoverage,false);
  assert.deepEqual(stale.late,[]);
  assert.deepEqual(stale.due,[]);
  sqlite.exec(`UPDATE qb_payment_sync SET covered_through=${now};
    UPDATE quickbooks_events SET state='done' WHERE event_key='late-invoice';
    INSERT INTO qb_payment_evidence_holds VALUES('production','123','10','23',1,1,${now},'fixture')`);
  const heldHistory = (await read('/receipts/health')).daily;
  assert.deepEqual(heldHistory.due.map(entry => [entry.number,entry.estimatedReceipt]), [['FIX-4',null]]);
  // A new invoice still waiting for the nightly comparison isn't listed for its first two weeks; an older one is.
  sqlite.exec(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending)
    VALUES('123','live','Invoice','204','','','',0,0,0,1)`);
  const listed = async () => (await read('/receipts/health')).daily.exceptions.some(entry => entry.number==='FIX-4' && entry.issue==='invoice-check');
  const issuedOn = date => sqlite.exec(`UPDATE wholesale_invoices SET data=json_set(data,'$.invoiceDate','${date}') WHERE seq=4`);
  issuedOn(new Date(now - 14 * day).toISOString().slice(0,10));
  assert.equal(await listed(), false);
  issuedOn(new Date(now - 15 * day).toISOString().slice(0,10));
  assert.equal(await listed(), true);
  issuedOn('2026-12-05');
  sqlite.exec("DELETE FROM qb_history_delta_mirror WHERE remote_id='204'");
  const sandbox = await app.handlePaymentReceiptRoutes(new Request('http://127.0.0.1/receipts/health?environment=sandbox'),{DB},'/receipts/health');
  assert.equal((await sandbox.json()).daily,null);
  sqlite.exec("UPDATE wholesale_preview SET data=json_set(data,'$.customerId','other') WHERE kind='order' AND id='WS-00000000000000000000000000000002'");
  applied = await read('/receipts/2');
  assert.deepEqual(applied.receipt.verifiedAccount.locations,[]);
  sqlite.exec("UPDATE quickbooks_environment_mappings SET data='{}'");
  applied = await read('/receipts/2');
  assert.equal(applied.receipt.verifiedAccount, undefined);
  beforeBatch(statements => { if (statements.some(({sql}) => sql.includes('source AS MATERIALIZED'))) throw new Error('fixture daily outage'); });
  const recovered = await read('/receipts/health');
  assert.ok(recovered.health);
  assert.equal(recovered.daily,null);
});

test('broad text search matches the deployed register on 100,000 payments and mixed references',
  { skip: !process.env.QB_REGISTER_TEXT_BASELINE, timeout:300_000 }, async t => {
  const { sqlite, DB } = await fixture(t);
  const baseline = await load('text-baseline', process.env.QB_REGISTER_TEXT_BASELINE);
  sqlite.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
    INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    SELECT 'production','123',CAST(x AS TEXT),'live',2,CASE WHEN x%15=0 THEN '4444' ELSE '23' END,
      CASE WHEN x%15=0 THEN 'Local Fixture' ELSE 'Test Account' END,
      'BANK-'||printf('%06d',x),date('2026-12-12','-'||(x%420)||' day'),'GBP',1000+x%200000,
      CASE WHEN x%5=0 THEN 0 ELSE 1000+x%200000 END,'cash',CASE WHEN x%5=0 THEN 'applied' ELSE 'available' END,
      '',0,${now},${now},${now},'','' FROM n;
    INSERT INTO wholesale_preview VALUES('order','WS-REF-567','{"reference":"Branch Purchase PO-369"}',1,1);
    INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
      SELECT environment,realm_id,payment_id,0,0,'Invoice',CASE WHEN CAST(payment_id AS INTEGER)%70=0 THEN '1234' ELSE '94672' END,500
      FROM qb_payment_receipts WHERE status='applied';
    INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
      amount_pence,requested_pence,applied_pence,status,reason,allocation_baseline,created_at,updated_at,updated_by)
      VALUES('reserved','production','123','101','WS-REF-567','local','23','GBP',700,700,0,'reserved','','[]',1,1,'fixture');
  `);
  const read = async (filters, source) => {
    const start = performance.now();
    const output = await body(DB, filters, source);
    return { output, ms:Math.round(performance.now() - start) };
  };
  const scenarios = ['q=bank-', 'q=account', 'q=missing-reference', 'q=1234', 'q=branch+purchase',
    'q=bank-00&from=2026-10-01&scope=external', 'q=bank-&status=decision'];
  const median = values => [...values].sort((a,b) => a-b)[Math.floor(values.length/2)];
  for (const filters of scenarios) {
    const old = [], current = [];
    let first;
    for (let index=0;index<3;index++) {
      const [before, after] = index % 2
        ? await read(filters, app).then(async after => [await read(filters, baseline), after])
        : await read(filters, baseline).then(async before => [before, await read(filters, app)]);
      old.push(before.ms);
      current.push(after.ms);
      assert.deepEqual(after.output, before.output, filters);
      first = after.output;
    }
    if (first.nextCursor) {
      const params = filters + '&cursor=' + encodeURIComponent(first.nextCursor);
      assert.deepEqual((await read(params, app)).output, (await read(params, baseline)).output, 'next page: ' + filters);
    }
    t.diagnostic(JSON.stringify({filters,count:first.count,beforeMs:median(old),afterMs:median(current)}));
  }
});
