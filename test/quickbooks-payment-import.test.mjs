import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const bundle = await build({stdin:{resolveDir:process.cwd(),contents:`
  export { applySchema } from './src/schema';
  export { connection } from './src/quickbooks/connection';
  export { handlePaymentReceiptRoutes } from './src/quickbooks/paymentReceiptRoutes';
  export { projectPayment } from './src/quickbooks/paymentReceipts';
  export { paymentRegisterProjection } from './src/quickbooks/paymentRegisterProjection';
`},bundle:true,platform:'node',format:'esm',write:false});
const app = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const day = 86_400_000;
const invoice = (id, amount) => ({Amount:amount,LinkedTxn:[{TxnType:'Invoice',TxnId:id}]});

async function fixture(t) {
  const runtime = new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name:'payment-import',compatibilityDate:'2026-10-01',
    manifest:{mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response();}}'}}},
    env:{DB:{type:'d1',name:'payment-import'}},
  }}]});
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database('DB');
  await app.applySchema({DB});
  const now = Date.now();
  await DB.batch([
    DB.prepare(`UPDATE quickbooks_connections SET realm_id='123',generation='live',version=2,company_name='Fixture',
      status='connected',country='GB',currency='GBP' WHERE environment='production'`),
    DB.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      VALUES ('production','123','live',2,'cdc',?,?)`).bind(now-day,now),
    DB.prepare(`INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES ('customer','local','{"business":"Fixture"}',1,1)`),
    DB.prepare(`INSERT INTO quickbooks_environment_mappings VALUES ('production','123','{"customerLinks":{"local":"23"}}',1,1)`),
  ]);
  const company = await app.connection({DB},'production');
  const save = (payment, at, env = {DB}) => app.projectPayment(env,company,'55',payment,at);
  const register = async () => {
    const response = await app.handlePaymentReceiptRoutes(new Request('http://127.0.0.1/api/admin/wholesale/quickbooks/receipts?environment=production'),
      {DB}, '/receipts');
    assert.equal(response.status,200);
    return (await response.json()).receipts[0];
  };
  const allocations = async () => (await DB.prepare(`SELECT line_number,link_number,txn_type,txn_id,amount_pence,reversed
    FROM qb_payment_allocations WHERE environment='production' AND realm_id='123' AND payment_id='55'
    ORDER BY line_number,link_number`).all()).results.map(Object.values);
  const revision = () => DB.prepare(`SELECT revision FROM qb_payment_register_revision WHERE environment='production' AND realm_id='123'`).first('revision');
  const receipt = (token, line, changes = {}) => ({Id:'55',SyncToken:String(token),TotalAmt:10,UnappliedAmt:0,TxnDate:'2026-10-20',
    CustomerRef:{value:'23',name:'Fixture'},MetaData:{LastUpdatedTime:new Date(now + token).toISOString()},Line:line,...changes});
  return {DB, company, now, save, register, allocations, revision, receipt};
}

test('D1 rechecks preserve unchanged allocation rows and still refresh the active register', async t => {
  const {DB, now, save, register, allocations, revision, receipt} = await fixture(t);
  let observedAt = now;
  t.mock.method(Date,'now',() => observedAt);
  const initial = receipt(0,[invoice('170',4),invoice('190',6)]);
  await save(initial,now);
  const first = await register();
  assert.equal(first.observedAt,now);
  const revisionBefore = await revision() ?? 0;
  const before = await allocations();
  const writes = [];
  const inspected = {DB:{prepare:sql=>DB.prepare(sql),async batch(statements) {
    const result = await DB.batch(statements);
    if (statements.length > 2) writes.push(...result.map(({meta}) => meta.changes));
    return result;
  }}};
  observedAt += 10;
  const recheck = await save(initial,observedAt,inspected);
  assert.deepEqual(recheck,{saved:true,previousInvoiceIds:['170','190']});
  assert.deepEqual(writes,[2,0,0]);
  assert.equal(await revision(),revisionBefore+1);
  assert.deepEqual(await allocations(),before);
  const updated = await register();
  assert.equal(updated.version,first.version);
  assert.equal(updated.observedAt,observedAt);

  const changed = receipt(1,[invoice('190',10)]);
  await save(changed,observedAt);
  assert.deepEqual(await allocations(),[[0,0,'Invoice','190',1000,0]]);
  assert.equal((await register()).version,first.version+1);

  const review = receipt(2,undefined,{CurrencyRef:{value:'EUR'}});
  await save(review,observedAt);
  assert.deepEqual(await allocations(),[[0,0,'Invoice','190',1000,0]],'an incomplete review retains prior allocation evidence');

  const voided = receipt(3,[invoice('180',10)],{TotalAmt:0,PrivateNote:'Voided'});
  await save(voided,observedAt);
  const reversed = [[0,0,'Invoice','190',1000,1],[1000,0,'Invoice','180',1000,1]];
  assert.deepEqual(await allocations(),reversed);
  await save(voided,observedAt,inspected);
  assert.deepEqual(writes.slice(-3),[2,0,0]);
  assert.deepEqual(await allocations(),reversed);

  await save(receipt(4,[invoice('177',10)]),observedAt);
  assert.deepEqual(await allocations(),[[0,0,'Invoice','177',1000,0]],'a newer live receipt removes reversal-only positions');
  await save(receipt(5,[],{UnappliedAmt:10}),observedAt);
  assert.deepEqual(await allocations(),[]);
});

test('a newer D1 import wins if another import reaches its fenced batch later', async t => {
  const {DB, company, now, save, register, allocations, receipt} = await fixture(t);
  await save(receipt(0,[invoice('170',10)]),now);
  await register();
  const projection = app.paymentRegisterProjection({DB},company,['import-race'],['newest']);
  const earlier = await projection.readRevision().first('revision');
  const delayed = {DB:{prepare:sql=>DB.prepare(sql),async batch(statements) {
    if (statements.length > 2) await save(receipt(2,[invoice('180',10)]),now+2);
    return DB.batch(statements);
  }}};
  assert.equal((await save(receipt(1,[invoice('190',4),invoice('195',6)]),now+1,delayed)).saved,false);
  assert.deepEqual(await allocations(),[[0,0,'Invoice','180',1000,0]]);
  assert.equal((await register()).version,2);
  const beforePause = await projection.readRevision().first('revision');
  await projection.save(beforePause, [{version:2}]);
  await projection.save(earlier, [{version:1}]);
  assert.equal((await projection.load()).page,'[{"version":2}]','the newer import fences an earlier result');

  await DB.prepare("UPDATE qb_payment_register_revision SET activation=0 WHERE environment='' AND realm_id=''").run();
  await save(receipt(3,[invoice('193',10)]),now+3);
  await projection.save(beforePause, [{version:0}]);
  assert.equal(await DB.prepare("SELECT value FROM qb_payment_register_projection WHERE cache_key LIKE '%import-race%'").first('value'),
    '[{"version":2}]','the pause fences publication while the projection is disabled');
  await DB.prepare("UPDATE qb_payment_register_revision SET activation=1 WHERE environment='' AND realm_id=''").run();
  await register();
  const reactivated = await projection.readRevision().first('revision');
  await projection.save(reactivated, [{version:3}]);
  await projection.save(beforePause, [{version:2}]);
  assert.equal((await projection.load()).page,'[{"version":3}]','reactivation fences a delayed pre-pause result');
  assert.deepEqual(await allocations(),[[0,0,'Invoice','193',1000,0]]);
  assert.equal((await register()).version,3);
});
