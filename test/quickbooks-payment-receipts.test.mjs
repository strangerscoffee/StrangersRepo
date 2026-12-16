import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { remoteDatabase } from '../scripts/migrate-d1.mjs';
import { quickBooksVars, startQuickBooksProvider } from './quickbooks-provider.mjs';

const bundle = await build({stdin:{resolveDir:process.cwd(),contents:`
  export {ensureSchema} from './src/schema';
  export {handleQuickBooks} from './src/quickbooks';
  export {handleWebhook} from './src/quickbooks/webhooks';
  export {processEvents} from './src/quickbooks/jobs';
  export {configured,connection,exchange} from './src/quickbooks/connection';
  export {seal} from './src/quickbooks/crypto';
  export {paymentEvidence,paymentEvidenceHold,projectPayment} from './src/quickbooks/paymentReceipts';
  export {migrateInternalShopPayments} from './src/quickbooks/internalShopPayments';
  export {maybeAutoReservePayment,savedPaymentReceipt} from './src/quickbooks/paymentReservations';
  export {runPaymentReceiptSync} from './src/quickbooks/paymentReceiptSync';
  export {queuePaymentIntegrityRechecks} from './src/quickbooks/paymentHealth';
  export {runQuickBooksReceiptSlice} from './src/quickbooks/paymentReceiptBackground';
`}, bundle:true, platform:'node', format:'esm', write:false});
const app = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const origin = 'http://127.0.0.1', root = '/api/admin/wholesale/quickbooks', realm = '1234567890', secret = 'fixture-receipt-webhook-secret';
const admin = { role:'admin', id:'admin-fixture' };
const clock = () => new Date().toISOString();
const day = 86_400_000;
const snapshotAt = daysAgo => new Date(Date.now() - day * daysAgo).toISOString();
const cash = (id='88', extra={}) => ({
  Id:id, SyncToken:'0', TotalAmt:132, UnappliedAmt:132, TxnDate:'2024-01-10', PaymentRefNum:'WS-1042',
  CustomerRef:{value:'23',name:'Maple & Rye'}, MetaData:{CreateTime:'2024-01-10T08:00:00Z',LastUpdatedTime:clock()}, ...extra,
});
const line = (amount, type, id) => ({ Amount:amount, LinkedTxn:[{TxnType:type,TxnId:id}] });
const shopName = 'Strangers Roastery', liveCompany = 'STRANGERS COFFEE COMPANY LTD';
const shopRef = {value:'63',name:shopName};
const shopReceipt = (extra = {}) => cash('20',{
  TxnDate:'2019-03-29', TotalAmt:18.53, UnappliedAmt:0, CurrencyRef:{value:'GBP'}, CustomerRef:shopRef,
  Line:[line(18.53,'Invoice','61')], ...extra,
});
const event = (id, paymentId, op='updated') => ({
  specversion:'1.0', id, intuitaccountid:realm, intuitentityid:paymentId, type:`qbo.payment.${op}.v1`, time:clock(),
});

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:'), provider = await startQuickBooksProvider();
  t.after(async () => { sqlite.close(); await provider.stop(); });
  let beforeBatch;
  const db = remoteDatabase('0'.repeat(32), '00000000-0000-0000-0000-000000000000', 'fixture-token', async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    await beforeBatch?.(batch);
    sqlite.exec('BEGIN');
    try {
      const result = batch.map(({sql,params}) => ({success:true,results:sqlite.prepare(sql).all(...params),
        meta:sqlite.prepare('SELECT changes() AS changes').get()}));
      sqlite.exec('COMMIT');
      return Response.json({success:true,result});
    } catch (error) {
      sqlite.exec('ROLLBACK');
      return Response.json({success:false,errors:[{message:error.message}]},{status:400});
    }
  });
  const env = {...quickBooksVars(provider.origin), ADMIN_HOST:'', QUICKBOOKS_REDIRECT_URI:origin+root+'/callback',
    QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN:secret, DB:db};
  const req = new Request(origin+root+'/receipts');
  await app.ensureSchema(env);
  const connect = async (mode, company, generation, name = 'Fixture QuickBooks') => {
    const config = await app.configured(req,env,mode);
    const tokens = await app.exchange(config,{grant_type:'authorization_code',code:'test-code'});
    const encrypted = await app.seal(tokens,env.QUICKBOOKS_TOKEN_KEY,company,generation,mode);
    sqlite.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation=?,company_name=?,status='connected',country='GB',currency='GBP',
      token_data=?,token_version=1,version=version+1,updated_at=? WHERE environment=?`)
      .run(company,generation,name,encrypted,Date.now(),mode);
  };
  await connect('production',realm,'current-live');
  sqlite.exec("UPDATE quickbooks_settings SET active_environment='production'");
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('customer','maple',?,1,1)")
    .run(JSON.stringify({business:'Maple and Rye Wholesale'}));
  sqlite.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('production',?,?,1,1)")
    .run(realm,JSON.stringify({customerLinks:{maple:'23'}}));
  const read = async (suffix='', actor=admin) => app.handleQuickBooks(new Request(origin+root+'/receipts'+suffix),env,
    'quickbooks/receipts'+suffix.split('?')[0],actor);
  const deliver = async notice => {
    const body = JSON.stringify([notice]), tasks = [];
    const response = await app.handleWebhook(new Request(origin+'/api/quickbooks/webhook/production',{
      method:'POST', body, headers:{'intuit-signature':createHmac('sha256',secret).update(body).digest('base64')},
    }),env,{waitUntil:promise=>tasks.push(promise)},app.processEvents);
    await Promise.all(tasks);
    assert.equal(response.status,200);
  };
  return {env,sqlite,provider,req,read,deliver,connect,beforeBatch(hook){beforeBatch=hook;}};
}

const norfolkName = 'Norfolk Cycling Events';
const norfolkId = 'norfolk-events';

async function norfolkFixture(t) {
  const base = await fixture(t);
  const {env,sqlite} = base;
  const live = await app.connection(env,'production'), now = Date.now();
  const business = (id, name, postcode) => sqlite.prepare(
    "INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('customer',?,?,1,1)")
    .run(id,JSON.stringify({business:name,postcode}));
  const identity = (id, name, {eligible=1,child=0,company='',qualified=name}={}) => sqlite.prepare(
    "INSERT INTO qb_history_identities VALUES('receipt-directory',?,?,?,?,?,?,?)")
    .run(id,name,company,qualified,'',child,eligible);
  business(norfolkId,norfolkName);
  sqlite.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,published_at)
    VALUES('receipt-directory',?,?,?,1,'2023-01-01','2024-12-31',?,'published',?)`)
    .run(realm,live.generation,live.version,now,now);
  sqlite.prepare(`INSERT INTO qb_history_directory(run_id,cursor,expected,complete,captured_at)
    VALUES('receipt-directory',3,2,1,?)`).run(now);
  sqlite.exec("UPDATE qb_history_settings SET active_run='receipt-directory'");
  identity('23','Maple & Rye');
  identity('253',norfolkName);
  const payment = cash('2530',{CustomerRef:{value:'253',name:norfolkName},TotalAmt:108,UnappliedAmt:0,Line:[line(108,'Invoice','2531')]});
  await app.projectPayment(env,live,payment.Id,payment,now);
  return {...base,live,business,payment};
}

test('the fully allocated Norfolk Cycling Events receipt matches automatically across the admin register', async t => {
  const {read,sqlite,provider} = await norfolkFixture(t);
  const scoped = await (await read('?status=applied&accountId='+norfolkId)).json();
  assert.equal(scoped.receipts[0].status,'applied');
  assert.equal(scoped.receipts[0].matchedAccountId,norfolkId);
  assert.equal(scoped.receipts[0].matchedAccountName,norfolkName);
  const {receipt} = await (await read('/2530')).json();
  assert.equal(receipt.customerId,'253');
  assert.equal(receipt.customerName,norfolkName);
  assert.equal(receipt.totalPence,10800);
  assert.equal(receipt.unappliedPence,0);
  assert.equal(receipt.accountId,null);
  assert.equal(receipt.matchedAccountId,norfolkId);
  assert.equal(receipt.matchedAccountName,norfolkName);
  assert.equal(receipt.status,'applied');
  assert.equal(receipt.reviewKind,null);
  assert.equal(receipt.reason,'');
  assert.deepEqual(receipt.allocations.map(({id,amountPence})=>({id,amountPence})),[{id:'2531',amountPence:10800}]);
  assert.equal(scoped.count,1);
  assert.equal(scoped.accountEvidence.verified,false);
  assert.equal(scoped.summary.receivedPence,0);
  assert.equal(scoped.summary.availablePence,0);
  assert.equal(scoped.accountEvidence.lastCheckedAt,null);
  const applied = await (await read('?status=applied')).json();
  assert.equal(applied.summary.receivedPence,10800);
  assert.equal((await (await read('?accountId='+norfolkId+'&orderId=unrelated')).json()).count,0);
  assert.equal(scoped.receipts[0].paymentId,receipt.paymentId);
  assert.equal(scoped.receipts[0].matchedAccountId,norfolkId);
  assert.equal((await (await read('?status=decision')).json()).count,0);
  const csv = await (await read('/export.csv?accountId='+norfolkId)).text();
  assert.equal(csv.split('\r\n').length,2);
  const [headings,row] = csv.split('\r\n').map(line=>line.split(','));
  assert.equal(row[headings.indexOf('"Business"')],'"Norfolk Cycling Events"');
  assert.equal(row[headings.indexOf('"Receipt ownership"')],'"Matched by name"');
  assert.doesNotMatch(csv,/Verify which wholesale business owns/);
  for (const path of ['', '/2530', '/export.csv?accountId='+norfolkId]) {
    await assert.rejects(()=>read(path,{role:'staff',id:'staff-fixture'}),{status:403});
  }
  assert.equal(sqlite.prepare("SELECT json_extract(data,'$.customerLinks.norfolk-events') AS id FROM quickbooks_environment_mappings").get().id,null);
  for (const table of ['qb_history_links','qb_history_aliases','qb_history_auto_owners','qb_payment_reservations']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0);
  }
  assert.equal(provider.state.calls.filter(call=>call.method==='POST'&&call.path.includes('/v3/company/')).length,0);
});

test('same-name ownership review exposes scoped candidate postcodes without assigning credit', async t => {
  const {env,live,read,sqlite,business,provider} = await norfolkFixture(t);
  business('other-norfolk',norfolkName,'cb7 4xx');
  sqlite.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.postcode','NR1 2XX') WHERE id=?`).run(norfolkId);
  const payment = cash('2532',{CustomerRef:{value:'253',name:norfolkName},TotalAmt:72,UnappliedAmt:72});
  await app.projectPayment(env,live,payment.Id,payment,Date.now());
  const providerCalls = provider.state.calls.length;
  const detail = async () => (await (await read('/2532')).json()).receipt;
  const { ownerCandidates, accountId, matchedAccountId, availablePence, reviewKind } = await detail();
  assert.deepEqual(ownerCandidates, [
    { id:norfolkId, business:norfolkName, postcode:'NR1 2XX' },
    { id:'other-norfolk', business:norfolkName, postcode:'CB7 4XX' },
  ]);
  assert.deepEqual([accountId,matchedAccountId,availablePence,reviewKind],[null,null,0,'decision']);
  const register = await (await read('')).json();
  assert.equal(Object.hasOwn(register.receipts.find(receipt => receipt.paymentId==='2532'),'ownerCandidates'),false);
  sqlite.exec(`INSERT INTO qb_history_identities
    SELECT run_id,'254',display_name,company_name,qualified_name,email,child,0 FROM qb_history_identities WHERE remote_id='253'`);
  assert.deepEqual((await detail()).ownerCandidates,[]);
  sqlite.exec("DELETE FROM qb_history_identities WHERE remote_id='254'; UPDATE qb_history_directory SET complete=0");
  assert.deepEqual((await detail()).ownerCandidates,[]);
  sqlite.exec("UPDATE qb_history_directory SET complete=1");
  sqlite.prepare('INSERT INTO qb_history_links VALUES(?,?,?,?,1)').run(realm,live.generation,'other-norfolk','254');
  assert.deepEqual((await detail()).ownerCandidates,[]);
  assert.equal((await detail()).availablePence,0);
  assert.equal(provider.state.calls.length,providerCalls);
});

test('a matching name does not make unapplied cash available or authorize an order reservation', async t => {
  const {env,live,read,sqlite,provider} = await norfolkFixture(t);
  const orderId = 'WS-' + '1'.repeat(32);
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('order',?,?,1,1)")
    .run(orderId,JSON.stringify({customerId:norfolkId,reference:'NORFOLK-1',preview:false,totalPence:10800}));
  env.QUICKBOOKS_AUTO_RESERVE_COMPANY = 'production:'+realm;
  const payment = cash('2532',{CustomerRef:{value:'253',name:norfolkName},TotalAmt:108,UnappliedAmt:24,
    PaymentRefNum:'NORFOLK-1',Line:[line(84,'Invoice','2531')]});
  await app.projectPayment(env,live,payment.Id,payment,Date.now());
  provider.state.payments.production.set(payment.Id,payment);
  provider.state.customers.push({Id:'253',DisplayName:norfolkName,Active:true,CurrencyRef:{value:'GBP'}});
  const unapplied = cash('2533',{CustomerRef:payment.CustomerRef,TotalAmt:108,UnappliedAmt:108});
  await app.projectPayment(env,live,unapplied.Id,unapplied,Date.now());
  const providerCalls = provider.state.calls.length;
  const list = async (query='') => (await (await read('?'+query)).json());
  const fields = ({paymentId,status,matchedAccountId,matchedAccountName,accountId,unappliedPence,availablePence,reviewKind}) =>
    ({paymentId,status,matchedAccountId,matchedAccountName,accountId,unappliedPence,availablePence,reviewKind});
  const expected = [['2533','unapplied',10800],['2532','unapplied',2400],['2530','applied',0]]
    .map(([paymentId,status,unappliedPence])=>({paymentId,status,matchedAccountId:norfolkId,matchedAccountName:norfolkName,
      accountId:null,unappliedPence,availablePence:0,reviewKind:null}));
  const register = await list();
  assert.deepEqual(register.receipts.map(fields),expected);
  assert.equal(register.summary.receivedPence,32400);
  assert.equal(register.summary.availablePence,0);
  assert.equal(register.summary.needsDecisionCount,0);
  assert.equal(register.summary.unverifiedCreditCount,2);
  assert.equal((await list('status=decision')).count,0);
  const account = 'accountId='+norfolkId;
  const scoped = await list(account);
  assert.deepEqual(scoped.receipts.map(fields),expected);
  assert.deepEqual(scoped.accountEvidence,{verified:false,lastCheckedAt:null});
  assert.equal(scoped.summary.receivedPence,0);
  assert.equal(scoped.summary.availablePence,0);
  assert.equal(scoped.summary.unverifiedCreditCount,2);
  assert.equal((await list(account+'&status=available')).count,0);
  assert.deepEqual((await list(account+'&status=unapplied')).receipts.map(fields),expected.slice(0,2));
  assert.deepEqual((await list(account+'&status=applied')).receipts.map(fields),expected.slice(1));
  assert.equal((await list('accountId=maple')).count,0);

  const csv = await (await read('/export.csv?'+account)).text();
  const [headers,...rows] = csv.split('\r\n').map(row=>row.split(','));
  const column = name => rows.map(row=>row[headers.indexOf('"'+name+'"')]);
  assert.deepEqual(column('Payment ID'),['"2533"','"2532"','"2530"']);
  assert.deepEqual(column('Business'),Array(3).fill('"'+norfolkName+'"'));
  assert.deepEqual(column('Receipt ownership'),Array(3).fill('"Matched by name"'));
  assert.deepEqual(column('Available pence'),Array(3).fill('"0"'));
  assert.equal(provider.state.calls.length,providerCalls);

  for (const row of expected) {
    const {receipt} = await (await read('/'+row.paymentId)).json();
    assert.deepEqual(fields(receipt),row);
    assert.equal(receipt.reason,'');
  }
  assert.equal(sqlite.prepare("SELECT json_extract(data,'$.customerLinks.norfolk-events') AS id FROM quickbooks_environment_mappings").get().id,null);
  for (const table of ['qb_history_links','qb_history_aliases','qb_history_auto_owners','qb_payment_applications']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0);
  }
  const saved = await app.savedPaymentReceipt(env,live,payment.Id);
  await app.maybeAutoReservePayment(env,live,saved);
  sqlite.prepare(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,'Fixture Admin','fixture admin','admin','hash','salt',1,1)`).run(admin.id);
  const reserve = () => app.handleQuickBooks(new Request(origin+root+'/receipts/2532/reserve?realmId='+realm,{
    method:'POST',body:JSON.stringify({version:saved.version,orderId}),
  }),env,'quickbooks/receipts/2532/reserve',admin,undefined,{user:admin,sessionVersion:1,exp:Date.now()+60000,sid:'fixture'});
  await assert.rejects(reserve,{status:409,code:'payment_review_required',
    message:'Choose one saved order belonging to the confirmed accounting customer.'});
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_payment_reservations').get().n,0);

  sqlite.prepare("UPDATE quickbooks_environment_mappings SET data=json_set(data,'$.customerLinks.norfolk-events','253')").run();
  await app.maybeAutoReservePayment(env,live,saved);
  const hold = sqlite.prepare('SELECT order_id,local_customer_id,amount_pence FROM qb_payment_reservations').get();
  assert.deepEqual({...hold},{order_id:orderId,local_customer_id:norfolkId,amount_pence:2400});
});

test('reservation preview verifies the order and fences changed amounts before writing a hold', async t => {
  const {env,sqlite,provider,read,deliver} = await fixture(t);
  const orderId = 'WS-' + 'a'.repeat(32);
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('order',?,?,1,1)")
    .run(orderId,JSON.stringify({customerId:'maple',reference:'WS-1042',preview:false,totalPence:9000}));
  sqlite.prepare(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,'Fixture Admin','fixture admin','admin','hash','salt',1,1)`).run(admin.id);
  provider.state.payments.production.set('88',cash());
  await deliver(event('preview-88','88'));
  const {receipt} = await (await read('/88')).json();
  const post = (verb, body) => {
    const route = `/receipts/88/${verb}`;
    return app.handleQuickBooks(new Request(`${origin}${root}${route}?env=production&realmId=${realm}`,{
      method:'POST',body:JSON.stringify({version:receipt.version,...body}),
    }),env,'quickbooks'+route,admin,undefined,{user:admin,sessionVersion:1,exp:Date.now()+60000,sid:'fixture'});
  };
  const before = await (await post('reserve-preview',{orderId:'WS-1042'})).json();
  assert.deepEqual(before,{orderId,orderReference:'WS-1042',orderVersion:1,orderTotalPence:9000,
    amountPence:9000,availablePence:13200,remainingPence:4200});
  const holds = () => sqlite.prepare('SELECT COUNT(*) AS n FROM qb_payment_reservations').get().n;
  assert.equal(holds(),0);
  const confirm = {orderId,orderVersion:before.orderVersion,expectedPence:before.amountPence,expectedAvailablePence:before.availablePence};
  await assert.rejects(() => post('reserve',{...confirm,expectedPence:8000}),{status:409,code:'payment_changed'});
  assert.equal(holds(),0);
  sqlite.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.totalPence',8500),version=version+1 WHERE id=?").run(orderId);
  await assert.rejects(() => post('reserve',confirm),{status:409,code:'payment_changed'});
  assert.equal(holds(),0);
  const updated = await (await post('reserve-preview',{orderId:'WS-1042'})).json();
  const applied = await (await post('reserve',{...confirm,orderVersion:updated.orderVersion,expectedPence:updated.amountPence})).json();
  assert.equal(applied.reservation.amountPence,8500);
  assert.equal(holds(),1);
});

test('the Live register can match an exact receipt name before any historical directory is published', async t => {
  const {env,sqlite,read,provider} = await fixture(t);
  const live = await app.connection(env,'production');
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('customer',?,?,1,1)")
    .run(norfolkId,JSON.stringify({business:norfolkName}));
  const receipt = (id, remoteId) => cash(id,{CustomerRef:{value:remoteId,name:norfolkName}});
  const save = payment => app.projectPayment(env,live,payment.Id,payment,Date.now());
  const list = async query => (await (await read('?'+query)).json());
  const payment = receipt('2530','253');
  await save(payment);
  const providerCalls = provider.state.calls.length;
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_runs').get().n,0);
  const {receipts,summary} = await list('accountId='+norfolkId);
  assert.deepEqual(receipts.map(({paymentId,matchedAccountId,reviewKind,availablePence})=>
    ({paymentId,matchedAccountId,reviewKind,availablePence})),[
    {paymentId:'2530',matchedAccountId:norfolkId,reviewKind:null,availablePence:0},
  ]);
  assert.equal(summary.needsDecisionCount,0);
  assert.equal(provider.state.calls.length,providerCalls);

  const withdraw = sqlite.prepare(`INSERT INTO qb_history_aliases
    VALUES(?,?, '253',?,0,'reviewed',?,'',1,'fixture-withdrawal')`);
  withdraw.run(realm,live.generation,norfolkId,norfolkName);
  assert.equal((await list('accountId='+norfolkId)).count,0);
  assert.equal((await list('status=decision')).receipts[0].paymentId,payment.Id);
  sqlite.exec("DELETE FROM qb_history_aliases WHERE remote_id='253'");

  await save(receipt('2540','254'));
  const ambiguous = await list('status=decision');
  assert.deepEqual(ambiguous.receipts.map(row=>row.paymentId),['2540','2530']);
  assert.ok(ambiguous.receipts.every(row=>row.matchedAccountId===null && row.availablePence===0));
  assert.equal(ambiguous.summary.needsDecisionCount,2);
  assert.equal((await list('accountId='+norfolkId)).count,0);

  const remote = {Id:'253',DisplayName:'NORFOLK CYCLING EVENTS',Active:true,CurrencyRef:{value:'GBP'}};
  provider.state.customers.push(remote);
  sqlite.prepare(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,'Fixture Admin','fixture admin','admin','hash','salt',1,1)`).run(admin.id);
  const selected = await app.savedPaymentReceipt(env,live,payment.Id);
  const confirm = () => app.handleQuickBooks(new Request(origin+root+'/history/customer-link?environment=production',{
    method:'PUT',headers:{origin},body:JSON.stringify({localId:norfolkId,quickbooksId:'253',ifVersion:1,linkVersion:0,
      connectionVersion:live.version,confirmed:true,realmId:realm,receiptId:payment.Id,receiptVersion:selected.version,suggestedByName:true}),
  }),env,'quickbooks/history/customer-link',admin);
  const rejected = {status:409,code:'quickbooks_receipt_suggestion_changed'};
  const assertNoLink = () => assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_links').get().n,0);
  await assert.rejects(confirm,rejected);
  assertNoLink();
  sqlite.exec("DELETE FROM qb_payment_receipts WHERE payment_id='2540'");

  remote.DisplayName = 'Norfolk Cycling Group';
  await assert.rejects(confirm,rejected);
  assertNoLink();
  remote.DisplayName = 'NORFOLK CYCLING EVENTS';
  sqlite.exec(`UPDATE wholesale_preview SET data=json_set(data,'$.accountsEmail','accounts@maple.example.test')
    WHERE kind='customer' AND id='maple'`);
  remote.PrimaryEmailAddr = {Address:'accounts@maple.example.test'};
  await assert.rejects(confirm,rejected);
  assertNoLink();
  delete remote.PrimaryEmailAddr;

  assert.equal((await confirm()).status,200);
  const verified = await list('accountId='+norfolkId);
  assert.equal(verified.accountEvidence.verified,true);
  assert.equal(verified.receipts[0].accountId,norfolkId);
  assert.equal(verified.receipts[0].availablePence,13200);
});

test('a new QuickBooks customer can match from a receipt observed after the directory capture', async t => {
  const {env,sqlite,live,business,read} = await norfolkFixture(t);
  business('oak-cycles','Oak Cycles');
  const {captured_at} = sqlite.prepare('SELECT captured_at FROM qb_history_directory').get();
  const payment = cash('2540',{CustomerRef:{value:'254',name:'Oak Cycles'},
    MetaData:{LastUpdatedTime:new Date(captured_at-1).toISOString()}});
  const save = input => app.projectPayment(env,live,input.Id,input,Date.now());
  const register = async query => (await (await read('?'+query)).json());
  await save(payment);
  assert.equal((await register('accountId=oak-cycles')).count,0);
  assert.equal((await register('status=decision')).receipts[0].paymentId,payment.Id);

  await save({...payment,SyncToken:'1',MetaData:{LastUpdatedTime:new Date(captured_at+1).toISOString()}});
  const matched = await register('accountId=oak-cycles');
  assert.equal(matched.count,1);
  assert.equal(matched.receipts[0].matchedAccountId,'oak-cycles');
  assert.equal(matched.receipts[0].reviewKind,null);
  assert.equal(matched.receipts[0].availablePence,0);
  assert.equal(matched.accountEvidence.verified,false);
});

test('a receipt with an independent accounting error still needs a decision', async t => {
  const {env,live,payment,read} = await norfolkFixture(t);
  const unclear = {...payment,Id:'2534',UnappliedAmt:24,Line:[line(83,'Invoice','2531')]};
  await app.projectPayment(env,live,unclear.Id,unclear,Date.now());
  const register = await (await read('?status=decision')).json();
  assert.equal(register.summary.needsDecisionCount,1);
  assert.equal(register.count,1);
  assert.equal(register.receipts[0].paymentId,unclear.Id);
  assert.equal(register.receipts[0].reviewKind,'decision');
  assert.equal(register.receipts[0].availablePence,0);
  assert.match(register.receipts[0].reason,/applied amount does not agree/);
});

test('confirming a name match for credit rechecks the evidence at the write', async t => {
  const {env,live,read,sqlite,provider,payment,business,beforeBatch} = await norfolkFixture(t);
  const openPayment = {...payment, Id:'2532',UnappliedAmt:24,Line:[line(84,'Invoice','2531')]};
  await app.projectPayment(env,live,openPayment.Id,openPayment,Date.now());
  const remote = {Id:'253',DisplayName:norfolkName,FullyQualifiedName:norfolkName,Active:true,CurrencyRef:{value:'GBP'}};
  provider.state.customers.push(remote);
  sqlite.prepare(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,'Fixture Admin','fixture admin','admin','hash','salt',1,1)`).run(admin.id);
  const detail = async id => (await (await read('/'+id)).json()).receipt;
  const receipt = await detail(openPayment.Id);
  assert.equal(receipt.matchedAccountId,norfolkId);
  assert.equal(receipt.reviewKind,null);
  assert.equal(receipt.reason,'');
  const confirm = (fields, selected = receipt) => app.handleQuickBooks(new Request(origin+root+'/history/customer-link?environment=production',{
    method:'PUT',headers:{origin},body:JSON.stringify({localId:norfolkId,quickbooksId:'253',ifVersion:1,linkVersion:0,
      connectionVersion:live.version,confirmed:true,realmId:realm,receiptId:selected.paymentId,receiptVersion:selected.version,...fields}),
  }),env,'quickbooks/history/customer-link',admin);
  const stale = {status:409,code:'quickbooks_receipt_suggestion_changed'};
  const assertNoWrites = () => {
    for (const table of ['qb_history_links','qb_history_link_versions']) {
      assert.equal(sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,0);
    }
  };
  const changeBeforeWrite = change => beforeBatch(batch => {
    if (batch.some(({sql}) => sql.includes('INSERT INTO qb_history_link_versions'))) {
      beforeBatch(undefined);
      change();
    }
  });

  await t.test('a duplicate created between the receipt read and final write',async () => {
    changeBeforeWrite(() => business('duplicate-norfolk',norfolkName));
    await assert.rejects(() => confirm({suggestedByName:true}),stale);
    assertNoWrites();
    assert.equal((await detail(openPayment.Id)).matchedAccountId,null);
    sqlite.exec("DELETE FROM wholesale_preview WHERE id='duplicate-norfolk'");
  });

  await t.test('a withdrawn accounting ID',async () => {
    changeBeforeWrite(() => sqlite.prepare(`INSERT INTO qb_history_aliases VALUES(?,?,'253',?,0,'reviewed',?,'',1,'fixture-withdrawal')`)
      .run(realm,live.generation,norfolkId,norfolkName));
    await assert.rejects(() => confirm({suggestedByName:true}),stale);
    assertNoWrites();
    assert.equal((await detail(openPayment.Id)).matchedAccountId,null);
    sqlite.exec("DELETE FROM qb_history_aliases WHERE remote_id='253'");
  });

  await t.test('a settled match that has no remaining ownership decision',async () => {
    const settled = await detail(payment.Id);
    assert.equal(settled.matchedAccountId,norfolkId);
    assert.equal(settled.reviewKind,null);
    await assert.rejects(() => confirm({suggestedByName:true},settled),stale);
    assertNoWrites();
  });

  await t.test('the live customer changes before the saved directory or feed',async () => {
    for (const [field, value] of Object.entries({DisplayName:'Norfolk Cycling Group', CompanyName:'New Norfolk Company',
      FullyQualifiedName:'Parent:' + norfolkName, PrimaryEmailAddr:{Address:'new@example.test'}, ParentRef:{value:'8'},
      CurrencyRef:{value:'EUR'}, Active:false})) {
      const before = remote[field];
      remote[field] = value;
      assert.equal((await detail(openPayment.Id)).matchedAccountId,norfolkId);
      await assert.rejects(() => confirm({suggestedByName:true}),stale,field);
      assertNoWrites();
      if (before === undefined) delete remote[field];
      else remote[field] = before;
    }
  });

  await t.test('an eligible suggestion can be confirmed',async () => {
    assert.equal((await confirm({suggestedByName:true})).status,200);
    assert.equal((await detail(openPayment.Id)).accountId,norfolkId);
    sqlite.exec('DELETE FROM qb_history_links; DELETE FROM qb_history_link_versions');
  });

  await t.test('an explicit selection can still confirm an ambiguous name',async () => {
    business('duplicate-norfolk',norfolkName);
    remote.DisplayName = 'Norfolk Cycling Group';
    assert.equal((await detail(openPayment.Id)).matchedAccountId,null);
    assert.equal((await confirm({})).status,200);
    assert.equal((await detail(openPayment.Id)).accountId,norfolkId);
  });
});

test('a verified email suggests a differently named receipt owner and is rechecked on explicit confirmation', async t => {
  const {env,live,read,sqlite,provider,payment,beforeBatch} = await norfolkFixture(t);
  const email = 'finance@example.test', business = 'Coastal Roastery';
  const detail = async () => (await (await read('/2532')).json()).receipt;
  const openPayment = {...payment, Id:'2532',UnappliedAmt:24,Line:[line(84,'Invoice','2531')]};
  await app.projectPayment(env,live,openPayment.Id,openPayment,Date.now());
  sqlite.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.business',?,'$.accountsEmail',?) WHERE id=?").run(business,email,norfolkId);
  sqlite.prepare("UPDATE qb_history_identities SET email=? WHERE remote_id='253'").run(email);
  assert.deepEqual((await detail()).ownerCandidates,[], 'typing an address does not verify it');
  sqlite.prepare('INSERT INTO qb_history_admin_emails VALUES(?,?)').run(norfolkId,email);
  const suggested = await detail();
  assert.deepEqual(suggested.ownerCandidates,[{id:norfolkId,business,postcode:null,evidence:'email'}]);
  assert.equal(suggested.accountId,null);
  assert.equal(suggested.matchedAccountId,null);
  assert.equal(suggested.availablePence,0);
  assert.equal((await (await read('?accountId='+norfolkId)).json()).count,0);

  const remote = {Id:'253',DisplayName:norfolkName,FullyQualifiedName:norfolkName,Active:true,CurrencyRef:{value:'GBP'},PrimaryEmailAddr:{Address:email}};
  provider.state.customers.push(remote);
  sqlite.prepare(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,'Fixture Admin','fixture admin','admin','hash','salt',1,1)`).run(admin.id);
  const confirm = (fields = {}) => app.handleQuickBooks(new Request(origin+root+'/history/customer-link?environment=production',{
    method:'PUT',headers:{origin},body:JSON.stringify({localId:norfolkId,quickbooksId:'253',ifVersion:1,linkVersion:0,connectionVersion:live.version,
      confirmed:true,realmId:realm,receiptId:suggested.paymentId,receiptVersion:suggested.version,suggestedByEmail:true,receiptOwnershipGroup:true,...fields}),
  }),env,'quickbooks/history/customer-link',admin);
  const changed = {status:409,code:'quickbooks_receipt_suggestion_changed'};
  await assert.rejects(()=>confirm({suggestedByName:true}),{status:400});
  remote.PrimaryEmailAddr.Address = 'changed@example.test';
  await assert.rejects(confirm,changed);
  remote.PrimaryEmailAddr.Address = email;

  beforeBatch(batch => {
    if (!batch.some(({sql}) => sql.includes('INSERT INTO qb_history_link_versions'))) return;
    beforeBatch(undefined);
    sqlite.prepare('DELETE FROM qb_history_admin_emails WHERE local_id=?').run(norfolkId);
  });
  await assert.rejects(confirm,changed);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM qb_history_links').get().count,0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM qb_history_link_versions').get().count,0);
  sqlite.prepare('INSERT INTO qb_history_admin_emails VALUES(?,?)').run(norfolkId,email);
  assert.equal((await confirm()).status,200);
  assert.equal((await detail()).accountId,norfolkId);
  assert.equal((await detail()).availablePence,2400);
  assert.equal(sqlite.prepare("SELECT json_extract(data,'$.customerLinks.norfolk-events') AS id FROM quickbooks_environment_mappings").get().id,null);
});

test('the receipt name match is withheld when the directory, customer or recorded ownership conflicts', async t => {
  const {sqlite,read,live,business} = await norfolkFixture(t);
  const cases = [
    ['directory read is incomplete',"UPDATE qb_history_directory SET complete=0","UPDATE qb_history_directory SET complete=1"],
    ['directory belongs to a previous connection version',"UPDATE qb_history_runs SET connection_version=connection_version-1","UPDATE qb_history_runs SET connection_version=connection_version+1"],
    ['customer is an ineligible directory row',"UPDATE qb_history_identities SET eligible=0 WHERE remote_id='253'","UPDATE qb_history_identities SET eligible=1 WHERE remote_id='253'"],
    ['customer is a child billing record',"UPDATE qb_history_identities SET child=1 WHERE remote_id='253'","UPDATE qb_history_identities SET child=0 WHERE remote_id='253'"],
    ['only the receipt label is an exact match',`UPDATE qb_history_identities
      SET display_name='Norfolk Cycling',qualified_name='Norfolk Cycling' WHERE remote_id='253'`,
      `UPDATE qb_history_identities SET display_name='${norfolkName}',qualified_name='${norfolkName}' WHERE remote_id='253'`],
    ['the saved receipt names a different customer',`UPDATE qb_payment_receipts
      SET customer_name='Maple & Rye' WHERE environment='production' AND payment_id='2530'`,
      `UPDATE qb_payment_receipts SET customer_name='${norfolkName}' WHERE environment='production' AND payment_id='2530'`],
    ['the directory email is independently verified for another business',() => {
      sqlite.exec(`UPDATE wholesale_preview SET data=json_set(data,'$.accountsEmail','accounts@maple.example.test')
        WHERE kind='customer' AND id='maple';
        INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,created_at,updated_at)
          VALUES('maple-account','maple','maple-fixture','hash','salt','approved',1,1);
        INSERT INTO qb_history_admin_emails(local_id,email) VALUES('maple','accounts@maple.example.test');
        UPDATE qb_history_identities SET email='accounts@maple.example.test' WHERE remote_id='253';`);
    },`DELETE FROM qb_history_admin_emails WHERE local_id='maple';
      DELETE FROM wholesale_accounts WHERE customer_id='maple';
      UPDATE wholesale_preview SET data=json_remove(data,'$.accountsEmail') WHERE kind='customer' AND id='maple';
      UPDATE qb_history_identities SET email='' WHERE remote_id='253';`],
    ['a different customer ID created after capture is still queued',()=>sqlite.prepare(`INSERT INTO qb_history_feed_events
      (realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at)
      SELECT ?,?,'new-customer','Customer','254','create',captured_at+1,'webhook',captured_at+1
      FROM qb_history_directory WHERE run_id='receipt-directory'`).run(realm,live.generation),
      "DELETE FROM qb_history_feed_events WHERE event_key='new-customer'"],
    ['a different post-capture customer point read is still pending',()=>sqlite.prepare(`INSERT INTO qb_history_delta_mirror
      (realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending,provider_at,provider_present)
      SELECT ?,?,'Customer','254','{}','254','',1,captured_at+1,captured_at+1,1,captured_at+1,1
      FROM qb_history_directory WHERE run_id='receipt-directory'`).run(realm,live.generation),
      "DELETE FROM qb_history_delta_mirror WHERE entity='Customer' AND remote_id='254'"],
    ['the QuickBooks customer has an unresolved change',()=>sqlite.prepare(
      "INSERT INTO qb_history_delta_holds VALUES(?,?,'Customer','253',1)").run(realm,live.generation),
      "DELETE FROM qb_history_delta_holds WHERE remote_id='253'"],
    ['another local business shares the name',()=>business('other-norfolk',norfolkName),"DELETE FROM wholesale_preview WHERE id='other-norfolk'"],
    ['another QuickBooks ID shares the name, even when inactive',`INSERT INTO qb_history_identities
      SELECT run_id,'254',display_name,company_name,qualified_name,email,child,0 FROM qb_history_identities WHERE remote_id='253'`,
      "DELETE FROM qb_history_identities WHERE remote_id='254'"],
    ['the accounting ID is explicitly withdrawn',()=>sqlite.prepare(`INSERT INTO qb_history_aliases
      VALUES(?,?, '253',?,0,'reviewed',?,'',1,'fixture-withdrawal')`).run(realm,live.generation,norfolkId,norfolkName),
      'DELETE FROM qb_history_aliases'],
    ['another QuickBooks ID is already linked to the local business',()=>sqlite.prepare(
      "INSERT INTO qb_history_links VALUES(?,?,?,'254',1)").run(realm,live.generation,norfolkId),'DELETE FROM qb_history_links'],
    ['this accounting ID is contested across mappings and confirmed links',()=>sqlite.prepare(
      "INSERT INTO qb_history_links VALUES(?,?,'maple','253',1)").run(realm,live.generation),'DELETE FROM qb_history_links'],
    ['the allocated invoice belongs to another business even with no recorded accounting customer ID',()=>sqlite.prepare(
      `INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
        txn_date,total_pence,order_total_pence,actor,created_at)
        VALUES('invoice-owner-conflict','maple','production',?,'2531','NORFOLK-001','2024-01-10',10800,10800,'fixture',1)`)
      .run(realm),"DELETE FROM wholesale_invoiced_elsewhere WHERE order_id='invoice-owner-conflict'"],
    ['the wholesale account is pending',()=>sqlite.prepare(`INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,created_at,updated_at)
      VALUES('norfolk-account',?,'norfolk-fixture','hash','salt','pending',1,1)`).run(norfolkId),'DELETE FROM wholesale_accounts'],
  ];
  const detail = async () => (await (await read('/2530')).json()).receipt;
  assert.equal((await detail()).matchedAccountId,norfolkId);
  sqlite.exec("UPDATE qb_history_settings SET active_run=''");
  assert.equal((await detail()).matchedAccountId,norfolkId);
  sqlite.exec(`UPDATE qb_history_settings SET active_run='receipt-directory';
    UPDATE qb_history_runs SET realm='98765';
    UPDATE qb_history_identities SET eligible=0 WHERE remote_id='253';`);
  assert.equal((await detail()).matchedAccountId,norfolkId);
  sqlite.exec(`UPDATE qb_history_identities SET eligible=1 WHERE remote_id='253';
    UPDATE qb_payment_receipts SET customer_name='' WHERE environment='production' AND payment_id='2530';`);
  assert.equal((await detail()).matchedAccountId,null);
  // Fully applied in QuickBooks, so no owner is asked for (the owner's decision, 14 Dec 2026)...
  assert.equal((await detail()).reviewKind,null);
  // ...until money is left on it.
  sqlite.exec("UPDATE qb_payment_receipts SET status='available',unapplied_pence=800 WHERE environment='production' AND payment_id='2530'");
  assert.equal((await detail()).reviewKind,'decision');
  sqlite.prepare("UPDATE qb_payment_receipts SET customer_name=? WHERE environment='production' AND payment_id='2530'").run(norfolkName);
  sqlite.prepare("UPDATE qb_history_runs SET realm=? WHERE id='receipt-directory'").run(realm);
  for (const [reason,change,restore] of cases) {
    await t.test(reason,async () => {
      if (typeof change==='string') sqlite.exec(change);
      else change();
      try {
        const receipt = await detail();
        assert.equal(receipt.matchedAccountId,null);
        assert.equal(receipt.accountId,null);
        assert.equal(receipt.reviewKind,'decision');
        assert.equal((await (await read('?accountId='+norfolkId)).json()).count,0);
      } finally {
        sqlite.exec(restore);
      }
    });
  }
  assert.equal((await detail()).matchedAccountId,norfolkId);
  sqlite.prepare('INSERT INTO qb_history_links VALUES(?,?,?,?,1)').run(realm,live.generation,norfolkId,'253');
  assert.equal((await detail()).accountId,norfolkId);
  assert.equal((await detail()).matchedAccountId,null);
  assert.equal((await (await read('?accountId='+norfolkId)).json()).accountEvidence.verified,true);
  sqlite.exec('DELETE FROM qb_history_links');
  assert.equal((await detail()).matchedAccountId,norfolkId);
});

test('a Live receipt name match stays out of Sandbox and yields to the internal shop ID', async t => {
  const {env,sqlite,live,read,connect,payment} = await norfolkFixture(t);
  await connect('sandbox',realm,'same-realm-sandbox');
  const sandbox = await app.connection(env,'sandbox');
  await app.projectPayment(env,sandbox,payment.Id,payment,Date.now());
  sqlite.exec("UPDATE qb_payment_receipts SET status='available',unapplied_pence=800 WHERE environment='sandbox' AND payment_id='2530'");
  const sandboxPage = await (await read('?environment=sandbox&status=decision')).json();
  assert.equal(sandboxPage.count,1);
  assert.equal(sandboxPage.receipts[0].matchedAccountId,null);
  assert.equal((await (await read('?environment=sandbox&accountId='+norfolkId)).json()).count,0);

  sqlite.prepare(`INSERT INTO qb_internal_shop_customers(environment,realm_id,customer_id,source_payment_id,confirmed_at)
    VALUES('production',?,'253','2530',1)`).run(live.realm_id);
  const internal = await (await read('?scope=internal')).json();
  assert.equal(internal.count,1);
  assert.equal(internal.receipts[0].internalShop,true);
  assert.equal(internal.receipts[0].matchedAccountId,null);
  assert.equal(internal.receipts[0].accountId,null);
  assert.equal((await (await read('?accountId='+norfolkId)).json()).count,0);
});

test('Payment evidence distinguishes cash, credit applications and reversals and rejects unclear currency or allocations', () => {
  const company = { currency:'GBP' }, check = payment => app.paymentEvidence(company,payment,Date.now());
  assert.equal(check(cash()).status,'available');
  assert.equal(check(cash('88',{ UnappliedAmt:24, Line:[line(108,'Invoice','51')] })).unappliedPence,2400);
  assert.equal(check(cash('88',{ TotalAmt:0, UnappliedAmt:0, Line:[line(100,'Invoice','51'),line(100,'CreditMemo','55')] })).effect,'credit');
  assert.equal(check(cash('88',{ TotalAmt:0, UnappliedAmt:0, PrivateNote:'Voided' })).status,'void');
  assert.equal(check(cash('88',{ CurrencyRef:{value:'GBPx'} })).status,'review');
  assert.equal(check(cash('88',{ TxnDate:'2024-01-10-extra' })).status,'review');
  assert.equal(check(cash('88',{ UnappliedAmt:1 })).status,'review');
  const grouped = check(cash('88',{TotalAmt:0,UnappliedAmt:0,Line:[{Amount:100,LinkedTxn:[{TxnId:'51',TxnType:'Invoice'},{TxnId:'55',TxnType:'CreditMemo'}]}]}));
  assert.equal(grouped.status,'review');
  assert.deepEqual(grouped.allocations.map(line=>line.amountPence),[null,null]);
});

test('a late internal shop proof classifies existing and future customer receipts by ID, regardless of display name', async t => {
  const {env,sqlite,provider,read,connect} = await fixture(t);
  const project = async (payment, mode = 'production') => app.projectPayment(env,await app.connection(env,mode),payment.Id,payment,Date.now());
  const records = async suffix => (await read(suffix)).json();
  const bindings = () => sqlite.prepare('SELECT environment,realm_id,customer_id,source_payment_id FROM qb_internal_shop_customers').all().map(row => ({...row}));

  await connect('sandbox',realm,'sandbox',liveCompany);
  await project(shopReceipt(),'sandbox');
  await project(shopReceipt()); // The current production company name is different.
  assert.deepEqual(bindings(),[]);

  await connect('production',realm,'live-verified',liveCompany);
  const matchingOrder = 'WS-' + 'A'.repeat(32);
  await project(cash('31',{ CustomerRef:shopRef, PaymentRefNum:'WS-1042' }));
  await project(cash('32',{ CustomerRef:{value:'23',name:shopName} }));
  await project(shopReceipt({SyncToken:'1',TotalAmt:18.52,Line:[line(18.52,'Invoice','61')]}));
  await project(shopReceipt({SyncToken:'2',TxnDate:'2019-03-30'}));
  await project(shopReceipt({SyncToken:'3',UnappliedAmt:1,Line:[line(17.53,'Invoice','61')]}));
  assert.deepEqual(bindings(),[]);
  assert.equal((await records('/31')).receipt.status,'review');
  assert.equal((await records('/31')).receipt.internalShop,false);

  await project(shopReceipt({SyncToken:'4'}));
  assert.deepEqual(bindings(),[{environment:'production',realm_id:realm,customer_id:'63',source_payment_id:'20'}]);
  const paid = (await records('/20')).receipt;
  assert.equal(paid.internalShop,true);
  assert.equal(paid.status,'applied');
  assert.equal(paid.totalPence,1853);
  assert.equal(paid.reason,'');
  assert.equal(paid.allocations[0].amountPence,1853);
  const earlier = (await records('/31')).receipt;
  assert.equal(earlier.internalShop,true);
  assert.equal(earlier.unappliedPence,13200);
  assert.equal(earlier.availablePence,0);
  assert.equal((await records('/32')).receipt.internalShop,false);
  assert.equal((await records('/20?env=sandbox')).receipt.internalShop,false);
  assert.equal((await records('?status=review')).count,0);
  assert.deepEqual((await records('?status=available')).receipts.map(row => row.paymentId),['32']);
  assert.equal((await records('?status=applied')).count,0);
  assert.equal((await records('')).summary.receivedPence,13200);
  assert.equal((await records('?scope=internal')).summary.receivedPence,15053);
  assert.equal((await records('?scope=external')).count,1);
  const exported = await (await read('/export.csv?scope=internal')).text();
  assert.match(exported, /"Receipt ownership"/);
  assert.match(exported, /"1853".*"Internal shop"/);

  // Even an existing wholesale mapping and an exact order reference cannot spend this receipt.
  sqlite.prepare(`UPDATE quickbooks_environment_mappings SET data=? WHERE environment='production'`)
    .run(JSON.stringify({customerLinks:{maple:'63'}}));
  sqlite.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,1)`)
    .run(matchingOrder,JSON.stringify({customerId:'maple',reference:'WS-1042',preview:false,totalPence:20000}));
  const company = await app.connection(env,'production');
  await app.maybeAutoReservePayment(env,company,await app.savedPaymentReceipt(env,company,'31'));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_payment_reservations').get().n,0);
  assert.equal((await records('?accountId=maple')).count,0);
  const request = (verb, data) => app.handleQuickBooks(new Request(`${origin}${root}/receipts/31/${verb}?environment=production&realmId=${realm}`,{
    method:'POST',body:JSON.stringify({version:earlier.version,...data}),
  }),env,`quickbooks/receipts/31/${verb}`,admin,undefined,{user:admin,sessionVersion:1,exp:Date.now()+60000,sid:'fixture'});
  await assert.rejects(() => request('reserve',{orderId:matchingOrder}),{status:409,code:'payment_review_required'});
  await assert.rejects(() => request('apply',{reservationId:'old-hold'}),{status:409,code:'payment_review_required'});

  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
      currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by)
    VALUES('old-hold','production',?,'31',?,'maple','63','GBP',500,500,'reserved',1,1,'fixture')`).run(realm,matchingOrder);
  const held = (await records('/31')).receipt;
  assert.equal(held.status,'review');
  assert.equal(held.reviewKind,'decision');
  assert.equal(held.reservedPence,500);
  assert.equal(held.reservations[0].canApply,false);
  assert.match(held.reason,/order reservation needs a QuickBooks check/);
  sqlite.prepare(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,provider_invoice_id,
      connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,payment_token,
      amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,actor,created_at)
    VALUES('old-application','old-hold','production',?,'31',1,'61',?,?,?,1,1,1,1,'0',500,13200,500,'[]','{}','fixture','uncertain','fixture',1)`)
    .run(realm,company.generation,company.version,earlier.version);
  await project(cash('31',{CustomerRef:shopRef,SyncToken:'1',TotalAmt:0,UnappliedAmt:0,PrivateNote:'Voided'}));
  const outstandingCheck = (await records('?status=review')).receipts.find(row => row.paymentId==='31');
  assert.equal(outstandingCheck.status,'void');
  assert.equal(outstandingCheck.reviewKind,'decision');
  assert.match(outstandingCheck.reason,/outcome of the payment application needs confirmation/);
  assert.equal((await records('/31')).receipt.reservations[0].status,'uncertain');

  await project(cash('33',{CustomerRef:{value:'63',name:'Renamed shop customer'}}));
  const now = Date.now();
  sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('pending-shop','production',?,'Payment','33','update',?,?)`).run(realm,now+10000,now+10000);
  const pending = (await records('?status=review')).receipts.find(row => row.paymentId==='33');
  assert.equal(pending.internalShop,true);
  assert.equal(pending.reviewKind,'refresh');
  assert.match(pending.reason,/change is still being checked/);
  sqlite.prepare(`UPDATE quickbooks_events SET state='done' WHERE event_key='pending-shop'`).run();

  await project(shopReceipt({SyncToken:'5',TotalAmt:0,PrivateNote:'Voided',Line:undefined}));
  const voided = (await records('/20')).receipt;
  assert.equal(voided.internalShop,true);
  assert.equal(voided.status,'void');
  assert.equal(voided.allocations[0].status,'Reversed');
  await connect('production',realm,'live-reconnected','QuickBooks company renamed');
  await project(cash('34',{CustomerRef:{value:'63',name:'Renamed shop customer'}}));
  assert.equal((await records('/34')).receipt.internalShop,true);

  await connect('production','98765','another-realm',liveCompany);
  await project(shopReceipt({CustomerRef:{value:'89',name:shopName}}));
  await project(cash('34',{CustomerRef:shopRef}));
  assert.equal((await records('/20')).receipt.internalShop,false);
  assert.equal((await records('/34')).receipt.internalShop,false);
  assert.equal(bindings().length,1);
  assert.equal(provider.state.calls.filter(call=>call.method==='POST'&&call.path.includes('/v3/company/')).length,0);
});

test('the internal shop migration classifies the established customer from the saved historical receipt', async t => {
  const {env,sqlite,read} = await fixture(t);
  const company = await app.connection(env,'production');
  await app.projectPayment(env,company,'20',shopReceipt(),Date.now());
  await app.projectPayment(env,company,'31',cash('31',{CustomerRef:{value:'63',name:'Renamed Customer'}}),Date.now());
  assert.equal((await (await read('/31')).json()).receipt.internalShop,false);
  sqlite.prepare(`UPDATE quickbooks_connections SET company_name=? WHERE environment='production'`).run(liveCompany);
  sqlite.exec('DROP TABLE qb_internal_shop_customers');
  await app.migrateInternalShopPayments(env);
  const receipt = (await (await read('/31')).json()).receipt;
  assert.equal(receipt.internalShop,true);
  assert.equal(receipt.availablePence,0);
  assert.equal(receipt.reason,'');
});

test('signed replay records one receipt and scopes available credit to verified customer and company', async t => {
  const { env, sqlite, provider, req, read, deliver, connect } = await fixture(t);
  const fixtureReceipt = cash();
  provider.state.payments.production.set('88',fixtureReceipt);
  const payment = event('receipt-88','88','created');
  await deliver(payment);
  await deliver(payment);
  assert.equal(provider.state.calls.filter(call=>call.path.endsWith('/payment/88')).length,1);
  const response = await read('?q=Maple%20and%20Rye');
  const page = await response.json();
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(page.company.environment,'production');
  assert.equal(page.count,1);
  assert.deepEqual(page.summary,{count:1,receivedPence:13200,reservedPence:0,heldPence:0,availablePence:13200,reviewCount:0,
    awaitingRefreshCount:0,needsDecisionCount:0,unverifiedCreditCount:0});
  assert.equal(page.receipts[0].accountId,'maple');
  assert.equal(page.receipts[0].version,1);
  assert.equal((await (await read('?accountId=maple')).json()).count,1);
  assert.equal((await (await read('?accountId=map')).json()).count,0);
  assert.equal((await (await read('?orderId=WS-1042')).json()).count,0);
  const first = (await (await read('/88?env=production&realmId='+realm)).json()).receipt;
  assert.equal(first.reference,'WS-1042');
  assert.deepEqual(first.allocations,[]);
  await assert.rejects(()=>read('',{role:'staff'}),{status:403});
  await assert.rejects(()=>read('/88?env=production&realmId=9'),{status:409});
  await connect('sandbox','9','sandbox-company');
  await assert.rejects(()=>read('/88?env=sandbox&realmId=9'),{status:404});
  const company = await app.connection(env,'production');
  const corrected = cash('88',{ SyncToken:'1', CustomerRef:{value:'99',name:'Unresolved'}, PaymentRefNum:'=99+1' });
  await app.projectPayment(env,company,'88',corrected,Date.now());
  const unresolved = (await (await read('/88')).json()).receipt;
  assert.equal(unresolved.status,'review');
  assert.equal(unresolved.availablePence,0);
  assert.equal(unresolved.accountId,null);
  const csv = await read('/export.csv?status=review&q=unresolved&from=2024-01-01&to=2024-01-31');
  assert.match(csv.headers.get('content-type'), /^text\/csv/);
  const document = await csv.text();
  assert.match(document, /"'=99\+1"/);
  assert.match(document, /"Held for review pence"/);
  assert.equal(document.split('\r\n').length,2);
  const wrongMonth = await (await read('/export.csv?from=2024-02-01')).text();
  assert.equal(wrongMonth.split('\r\n').length,1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_payment_receipts').get().n,1);
  assert.equal(provider.state.calls.filter(call=>call.method==='POST'&&call.path.includes('/v3/company/')).length,0);
});

async function syncDriver(env, sqlite, req) {
  const company = await app.connection(env,'production');
  const status = () => sqlite.prepare('SELECT * FROM qb_payment_sync').get();
  const poll = async () => {
    sqlite.exec('UPDATE qb_payment_sync SET next_at=0');
    return app.runPaymentReceiptSync(req,env,company);
  };
  const process = keys => keys.length ? app.processEvents(req,env,keys.length,keys) : undefined;
  const until = async (predicate, { processKeys = true, max = 60 } = {}) => {
    for (let i = 0; i < max; i++) {
      const keys = await poll();
      if (predicate(keys)) return keys;
      if (processKeys) await process(keys);
    }
    assert.fail('Receipt sync did not reach the expected state. Stored state: ' + JSON.stringify(status()));
  };
  return {company,poll,process,status,until};
}

function settledReceipt(id, at, extra = {}) {
  return cash(id,{
    TxnDate:at.slice(0,10),UnappliedAmt:0,Line:[line(132,'Invoice','51')],
    MetaData:{CreateTime:at,LastUpdatedTime:at},...extra,
  });
}

test('receipt review separates background refreshes from decisions across register pages, detail and CSV', async t => {
  const {env,sqlite,read,connect} = await fixture(t);
  const live = await app.connection(env,'production'), now = Date.now(), historicalAt = snapshotAt(200);
  const linked = settledReceipt('59378',historicalAt,{PaymentRefNum:'Linked historical receipt'});
  const ownerUnknown = cash('60001',{CustomerRef:{value:'76',name:'Unverified business'}});
  const discrepancy = cash('60002',{UnappliedAmt:120,Line:[line(50,'Invoice','52')]});
  const parked = cash('60003');
  for (const payment of [linked,ownerUnknown,discrepancy,parked]) await app.projectPayment(env,live,payment.Id,payment,now);
  sqlite.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
    txn_date,total_pence,order_total_pence,actor,created_at,remote_customer_id)
    VALUES('linked-order','maple','production',?,'51','INV-LINKED',?,13200,13200,'fixture',?,'23')`)
    .run(realm,linked.TxnDate,now);
  sqlite.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,scan_started_at,snapshot_count,position)
    VALUES('production',?,?,?,?,100,56)`).run(realm,live.generation,live.version,now);
  sqlite.prepare("UPDATE qb_payment_receipts SET observed_at=? WHERE environment='production'").run(now-day);
  sqlite.exec(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM n WHERE id<50)
    INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    SELECT environment,realm_id,CAST(n.id+61000 AS TEXT),connection_generation,connection_version,
      customer_id,customer_name,'Imported receipt '||n.id,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key
    FROM qb_payment_receipts CROSS JOIN n WHERE payment_id='59378'`);
  const queuePayment = sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at,state)
    VALUES(?,?,?,'Payment',?,'update',?,?,?)`);
  queuePayment.run('parked-live','production',realm,'60003',now+1,now+1,'paused');
  const obsoleteAt = Date.parse(linked.MetaData.LastUpdatedTime)-10_000;
  queuePayment.run('parked-obsolete','production',realm,linked.Id,obsoleteAt,obsoleteAt,'paused');
  await connect('sandbox',realm,'same-realm-sandbox');
  const sandbox = await app.connection(env,'sandbox');
  sqlite.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('sandbox',?,?,1,1)")
    .run(realm,JSON.stringify({customerLinks:{maple:'23'}}));
  await app.projectPayment(env,sandbox,linked.Id,linked,now);
  queuePayment.run('parked-sandbox','sandbox',realm,linked.Id,now+1,now+1,'review');
  queuePayment.run('parked-other-company','production','98765',linked.Id,now+1,now+1,'review');

  const page = async suffix => (await (await read(suffix)).json());
  const register = await page('?status=review');
  assert.equal(register.sync.historyComplete,false);
  assert.equal(register.sync.historyVerified,55);
  assert.equal(register.receipts.length,50);
  assert.deepEqual(register.summary,{count:54,receivedPence:0,reservedPence:0,heldPence:0,availablePence:0,reviewCount:54,
    awaitingRefreshCount:51,needsDecisionCount:3,unverifiedCreditCount:0});
  const decision = await page('?status=decision');
  assert.deepEqual(decision.receipts.map(row => [row.paymentId,row.reviewKind]),[['60003','decision'],['60002','decision'],['60001','decision']]);
  assert.deepEqual(decision.receipts.map(row => row.reason),[
    'The QuickBooks payment change needs another check. Select “Check for receipts” to retry.',
    'The applied amount does not agree with the linked transactions.',
    'Verify which wholesale business owns this QuickBooks customer.',
  ]);
  assert.equal(decision.summary.reviewCount,3);
  assert.equal(decision.summary.awaitingRefreshCount,51);
  const refresh = await page('?status=refresh');
  assert.equal(refresh.summary.reviewCount,51);
  assert.equal(refresh.summary.needsDecisionCount,3);
  assert.ok(refresh.receipts.every(row => row.reviewKind==='refresh' && row.status==='review' && row.availablePence===0));
  assert.ok(refresh.nextCursor);
  const followup = await page('?status=refresh&cursor='+encodeURIComponent(refresh.nextCursor));
  assert.deepEqual(followup.receipts.map(row => row.paymentId),[linked.Id]);
  assert.deepEqual(followup.summary,refresh.summary);

  sqlite.exec("UPDATE qb_payment_receipts SET total_pence=134250 WHERE payment_id='61050'");
  const moneyMatch = await page('?status=refresh&q=' + encodeURIComponent('£1,342.50'));
  assert.deepEqual(moneyMatch.receipts.map(row => row.paymentId),['61050']);
  const largest = await page('?status=refresh&sort=largest');
  assert.equal(largest.receipts[0].paymentId,'61050');
  const sortedRest = await page('?status=refresh&sort=largest&cursor='+encodeURIComponent(largest.nextCursor));
  assert.equal(new Set([...largest.receipts,...sortedRest.receipts].map(row => row.paymentId)).size,51);
  await assert.rejects(() => read('?status=refresh&cursor='+encodeURIComponent(largest.nextCursor)),{status:400});
  const byBusiness = await page('?sort=business');
  const businessRest = await page('?sort=business&cursor='+encodeURIComponent(byBusiness.nextCursor));
  assert.equal(new Set([...byBusiness.receipts,...businessRest.receipts].map(row => row.paymentId)).size,54);

  const detail = (await page('/'+linked.Id)).receipt;
  assert.equal(detail.reviewKind,'refresh');
  assert.equal(detail.needsReview,true);
  assert.equal(detail.unappliedPence,0);
  assert.equal(detail.allocations[0].invoiceNumber,'INV-LINKED');
  assert.deepEqual(detail.allocations[0].orderIds,['linked-order']);
  const focused = await page('?status=refresh&q=inv-linked&accountId=maple');
  assert.deepEqual(focused.receipts.map(row => row.paymentId),[linked.Id]);
  assert.equal(focused.summary.awaitingRefreshCount,1);
  assert.equal(focused.summary.needsDecisionCount,0);
  const refreshCsv = await (await read('/export.csv?status=refresh&q=inv-linked&accountId=maple')).text();
  assert.match(refreshCsv,/"Review category"\r\n[^\r\n]+"59378"[^\r\n]+"Awaiting QuickBooks refresh"$/);
  const decisionCsv = await (await read('/export.csv?status=decision')).text();
  assert.equal(decisionCsv.split('\r\n').length,4);
  assert.ok(decisionCsv.split('\r\n').slice(1).every(row => row.endsWith('"Needs your decision"')));
  const sandboxRegister = await page('?status=review&environment=sandbox');
  assert.equal(sandboxRegister.summary.awaitingRefreshCount,0);
  assert.equal(sandboxRegister.summary.needsDecisionCount,1);

  await app.projectPayment(env,live,linked.Id,linked,Date.now());
  const checked = (await page('/'+linked.Id)).receipt;
  assert.equal(checked.status,'applied');
  assert.equal(checked.reviewKind,null);
  assert.equal((await page('?status=review')).summary.awaitingRefreshCount,50);
});

function paymentPointReads(provider) {
  return provider.state.calls.flatMap(call => {
    const match = /\/payment\/(\d+)$/.exec(call.path);
    return match ? [match[1]] : [];
  });
}

test('a recent receipt pass exposes settled receipts ahead of legacy history with safe row-level fallback', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {process,until} = await syncDriver(env,sqlite,req);
  const recentAt = snapshotAt(15), historicAt = snapshotAt(200);
  const receipts = provider.state.payments.production;
  receipts.set('10',settledReceipt('10',historicAt));
  receipts.set('11',settledReceipt('11',recentAt));
  receipts.set('12',settledReceipt('12',recentAt,{UnappliedAmt:32,Line:[line(100,'Invoice','51')]}));
  receipts.set('13',settledReceipt('13',recentAt));
  receipts.set('14',settledReceipt('14',recentAt));
  provider.state.paymentQuery = (_, page) => page.Payment ? {
    ...page, Payment:page.Payment.map(receipt => receipt.Id === '13' ? {...receipt,sparse:true,Line:undefined}
      : receipt.Id === '14' ? {...receipt,Line:[line(132,'FutureTxnType','51')]} : receipt),
  } : page;
  const fallback = await until(keys => keys.length > 0);
  const pending = (await (await read('')).json()).sync;
  assert.equal(pending.lastSuccessAt,null);
  await process(fallback);
  await until(() => sqlite.prepare("SELECT COUNT(*) AS n FROM qb_payment_receipts WHERE payment_id IN ('11','12','13','14')").get().n === 4);
  const first = await (await read('')).json();
  assert.deepEqual(first.receipts.map(row => row.paymentId).sort(),['11','12','13','14']);
  assert.equal(first.sync.lastSuccessAt,null);
  assert.equal(first.summary.availablePence,3200);
  assert.deepEqual(paymentPointReads(provider).sort(),['12','13','14']);
  await until(() => Boolean(sqlite.prepare('SELECT last_success_at FROM qb_payment_sync').get()?.last_success_at));
  const full = await (await read('')).json();
  assert.equal(full.count,5);
  assert.equal(full.summary.receivedPence,5*13200);
  assert.equal(full.summary.availablePence,3200);
  assert.ok(full.sync.lastSuccessAt);
  assert.equal(full.sync.coveredFrom,historicAt.slice(0,10));
  assert.equal(paymentPointReads(provider).includes('11'),false);
  assert.equal(provider.state.calls.filter(call => call.method==='POST'&&call.path.includes('/v3/company/')).length,0);
});

test('a partial historical import retains its saved position while the inclusive recent pass runs', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {company,status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(200), first = settledReceipt('10',at);
  const recent = settledReceipt('12',snapshotAt(89));
  const outside = settledReceipt('11',snapshotAt(90));
  for (const payment of [first,outside,recent]) provider.state.payments.production.set(payment.Id,payment);
  const started = Date.now()-300_000;
  sqlite.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,scan_started_at,snapshot_count,position)
    VALUES('production',?,?,?,?,3,2)`).run(realm,company.generation,company.version,started);
  await app.projectPayment(env,company,first.Id,first,started);
  await until(() => Boolean(sqlite.prepare('SELECT complete FROM qb_payment_sync_recent').get()?.complete));
  const during = await (await read('')).json();
  assert.equal(during.sync.recentFrom,recent.TxnDate);
  assert.equal(during.sync.recentComplete,true);
  assert.equal(during.sync.recentVerified,1);
  assert.equal(during.sync.recentTotal,1);
  assert.equal(during.sync.historyVerified,1);
  assert.equal(during.sync.historyTotal,3);
  assert.equal(during.sync.historyComplete,false);
  assert.equal(during.sync.lastSuccessAt,null);
  assert.equal(status().position,2);
  assert.deepEqual(during.receipts.map(row => row.paymentId).sort(),['10','12']);
  await until(() => Boolean(status()?.last_success_at));
  const complete = await (await read('')).json();
  assert.equal(complete.sync.historyComplete,true);
  assert.equal(complete.sync.historyVerified,3);
  assert.equal(complete.summary.receivedPence,39600);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM qb_payment_allocations").get().n,3);
});

test('a late correction exactly on the inclusive CDC overlap boundary is projected once', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {process,status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(30), initial = settledReceipt('88',at);
  provider.state.payments.production.set('88',initial);
  await until(() => Boolean(status()?.last_success_at));
  const checkpoint = status().covered_through;
  const boundary = new Date(checkpoint - 120_000).toISOString();
  const corrected = settledReceipt('88',at,{SyncToken:'1',TotalAmt:120,Line:[line(120,'Invoice','56')],
    MetaData:{CreateTime:at,LastUpdatedTime:boundary}});
  provider.state.payments.production.set('88',corrected);
  const work = await until(keys => keys.length > 0);
  assert.equal(status().covered_through,checkpoint);
  await process(work);
  await until(() => status().covered_through > checkpoint);
  const first = await (await read('/88')).json();
  assert.equal(first.receipt.totalPence,12000);
  assert.deepEqual(first.receipt.allocations.map(allocation => allocation.id),['56']);
  const overlapRead = provider.state.calls.filter(call => call.path.endsWith('/cdc')).at(-1);
  assert.equal(new URLSearchParams(overlapRead.query).get('changedSince'),boundary);
  sqlite.prepare('UPDATE qb_payment_sync SET covered_through=?').run(checkpoint);
  const replay = await until(keys => keys.length > 0);
  await process(replay);
  await until(() => status().covered_through > checkpoint);
  const second = await (await read('/88')).json();
  assert.equal(second.receipt.version,first.receipt.version);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_payment_allocations').get().n,1);
});

test('rate limiting and an incomplete provider page cannot falsely complete receipt sync', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {poll,status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(10);
  const receipts = provider.state.payments.production;
  receipts.set('87',settledReceipt('87',at));
  receipts.set('88',settledReceipt('88',at));
  const callCount = () => provider.state.calls.filter(call => call.path.endsWith('/query')).length;
  await until(() => callCount() > 0);
  provider.state.fail = {path:'/query',status:429,retryAfter:'60'};
  await until(() => Boolean(status()?.retry_at));
  const delayed = callCount();
  await poll();
  assert.equal(callCount(),delayed);
  assert.equal((await (await read('')).json()).sync.lastSuccessAt,null);
  provider.state.fail = null;
  provider.state.paymentQuery = (_, page) => page.Payment?.length > 1 ?
    {...page, Payment:page.Payment.slice(0,1), maxResults:1} : page;
  sqlite.exec('UPDATE qb_payment_sync SET retry_at=0');
  await until(() => Boolean(status()?.last_error) && callCount() > delayed);
  const incomplete = await (await read('')).json();
  assert.equal(incomplete.count,0);
  assert.equal(incomplete.sync.lastSuccessAt,null);
  provider.state.paymentQuery = null;
  sqlite.exec('UPDATE qb_payment_sync SET retry_at=0');
  await until(() => Boolean(status()?.last_success_at));
  const complete = await (await read('')).json();
  assert.equal(complete.count,2);
  assert.equal(complete.summary.receivedPence,26400);
});

test('a sparse snapshot whose point read cannot find the receipt remains incomplete until a retry verifies it', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {poll,process,status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(10), payment = settledReceipt('88',at);
  const receipts = provider.state.payments.production;
  receipts.set('88',payment);
  provider.state.paymentQuery = (_, page) => page.Payment ? {
    ...page, Payment:[{Id:payment.Id,TxnDate:payment.TxnDate,sparse:true}],
  } : page;
  const keys = await until(work => work.length > 0);
  receipts.delete('88');
  await process(keys);
  await poll();
  const unconfirmed = await (await read('')).json();
  assert.equal(unconfirmed.count,0);
  assert.equal(unconfirmed.sync.recentVerified,0);
  assert.equal(unconfirmed.sync.recentComplete,false);
  assert.equal(unconfirmed.sync.lastSuccessAt,null);
  assert.deepEqual(paymentPointReads(provider),['88']);
  const eventState = sqlite.prepare('SELECT state,retry_at FROM quickbooks_events WHERE event_key=?').get(keys[0]);
  assert.equal(eventState.state,'queued');
  assert.ok(eventState.retry_at > Date.now());
  receipts.set('88',payment);
  provider.state.paymentQuery = null;
  sqlite.prepare('UPDATE quickbooks_events SET retry_at=0 WHERE event_key=?').run(keys[0]);
  await process(keys);
  await until(() => Boolean(status()?.last_success_at));
  const verified = await (await read('/88')).json();
  assert.equal(verified.receipt.status,'applied');
  assert.equal(verified.receipt.allocations[0].amountPence,13200);
  assert.deepEqual(paymentPointReads(provider),['88','88']);
});

test('a rate-limited point check defers the next receipt slice until the saved retry time', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(10);
  for (const id of ['88','89']) provider.state.payments.production.set(id,
    settledReceipt(id,at,{UnappliedAmt:32,Line:[line(100,'Invoice','51')]}));
  const keys = await until(work => work.length > 0);
  assert.equal(keys.length,2);
  provider.state.fail = {path:'/payment/88',status:429,retryAfter:'120'};
  await app.runQuickBooksReceiptSlice(env,'production',req);
  const retryAt = status().retry_at;
  assert.ok(retryAt > Date.now()+110_000);
  assert.equal(await app.runQuickBooksReceiptSlice(env,'production',req),retryAt);
  assert.deepEqual(paymentPointReads(provider),['88']);
  assert.equal((await (await read('')).json()).sync.lastSuccessAt,null);
  provider.state.fail = null;
  sqlite.exec("UPDATE qb_payment_sync SET retry_at=0; UPDATE quickbooks_events SET retry_at=0 WHERE entity='Payment'");
  await app.runQuickBooksReceiptSlice(env,'production',req);
  await app.runQuickBooksReceiptSlice(env,'production',req);
  assert.deepEqual(paymentPointReads(provider),['88','88','89']);
  assert.equal((await (await read('')).json()).summary.availablePence,6400);
});

test('staged query evidence from a previous connection generation uses a fresh point read', async t => {
  const {env,sqlite,provider,req,read,connect} = await fixture(t);
  const {process,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(10), initial = settledReceipt('88',at);
  provider.state.payments.production.set(initial.Id,initial);
  const keys = await until(work => work.length > 0);
  assert.ok(sqlite.prepare('SELECT 1 FROM qb_payment_snapshot_reads WHERE event_key=?').get(keys[0]));
  await connect('production',realm,'new-generation');
  provider.state.payments.production.set(initial.Id,settledReceipt(initial.Id,at,{
    SyncToken:'1',TotalAmt:120,Line:[line(120,'Invoice','56')],
    MetaData:{CreateTime:at,LastUpdatedTime:clock()},
  }));
  await process(keys);
  assert.deepEqual(paymentPointReads(provider),['88']);
  const {receipt,sync} = await (await read('/88')).json();
  assert.equal(receipt.totalPence,12000);
  assert.equal(receipt.allocations[0].id,'56');
  assert.equal(sync.lastSuccessAt,null);
});

test('older unapplied receipts backfill; CDC advances only after point reads and voids retain their allocation history', async t => {
  const { env, sqlite, provider, req, read, deliver } = await fixture(t);
  const company = await app.connection(env,'production'), receipts = provider.state.payments.production;
  receipts.set('88',cash('88',{ MetaData:{CreateTime:'2024-01-10T08:00:00Z',LastUpdatedTime:'2024-01-10T08:00:00Z'} }));
  const {poll,until} = await syncDriver(env,sqlite,req);
  const snapshot = await until(keys => keys.length > 0);
  assert.equal(snapshot.length,1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_payment_receipts').get().n,0);
  await app.processEvents(req,env,2,snapshot);
  assert.equal((await (await read('/88')).json()).receipt.availablePence,13200);
  const order = 'WS-' + 'A'.repeat(32);
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('order',?,?,1,1)")
    .run(order, JSON.stringify({ customerId:'maple', reference:'WS-1042', totalPence:13200, preview:false }));
  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
    currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline) VALUES('hold-88','production',?,'88',?,'maple',
    '23','GBP',1000,1000,'reserved',1,1,'admin','[]')`).run(realm,order);
  const correction = cash('88',{SyncToken:'1',UnappliedAmt:32,Line:[line(100,'Invoice','51')]});
  receipts.set('88',correction);
  const cdc = await until(keys => keys.length > 0);
  assert.equal(cdc.length,1);
  assert.equal((await (await read('')).json()).sync.lastSuccessAt,null);
  await app.processEvents(req,env,2,cdc);
  await poll();
  const checked = await (await read('/88')).json();
  assert.equal(checked.sync.coveredFrom,'2024-01-10');
  assert.ok(checked.sync.lastSuccessAt);
  assert.equal(checked.receipt.status,'reserved');
  assert.equal(checked.receipt.availablePence,2200);
  assert.equal((await (await read('?status=applied')).json()).count,1);
  assert.equal((await (await read('?orderId='+order)).json()).summary.reservedPence,1000);
  assert.equal(checked.receipt.allocations[0].id,'51');
  assert.equal(checked.receipt.allocations[0].amountPence,10000);
  receipts.set('88',cash('88',{SyncToken:'2',UnappliedAmt:0,TotalAmt:0,PrivateNote:'Voided'}));
  await deliver(event('void-88','88','voided'));
  const voided = (await (await read('/88')).json()).receipt;
  assert.equal(voided.status,'void');
  assert.equal(voided.availablePence,0);
  assert.equal(voided.allocations[0].status,'Reversed');
  assert.equal(voided.reservations[0].status,'released');
  assert.equal(voided.reservedPence,0);
  // A delayed response serving the preceding revision must never revive it.
  await assert.rejects(()=>app.projectPayment(env,company,'88',correction,Date.now()),{status:503});
  assert.equal((await (await read('/88')).json()).receipt.status,'void');
});

test('a pending receipt backfill holds reminders only for its linked company invoice', async t => {
  const { env, sqlite, provider, req, deliver } = await fixture(t);
  provider.state.payments.production.set('88',cash('88',{UnappliedAmt:32,Line:[line(100,'Invoice','51')]}));
  await deliver(event('known-allocation','88','created'));
  const hold = sqlite.prepare(`SELECT (${app.paymentEvidenceHold('e')}) AS held
    FROM (SELECT ? AS environment, ? AS realm_id, ? AS remote_id, 1 AS id) e`);
  assert.equal(hold.get('production',realm,'51').held,0);
  const {until} = await syncDriver(env,sqlite,req);
  const page = await until(keys => keys.length > 0);
  assert.equal(page.length,1);
  assert.equal(hold.get('production',realm,'51').held,1);
  assert.equal(hold.get('sandbox',realm,'51').held,0);
  assert.equal(hold.get('production','9','51').held,0);
  assert.equal(hold.get('production',realm,'52').held,0);
  await app.processEvents(req,env,2,page);
  assert.equal(hold.get('production',realm,'51').held,0);
});

test('a delayed provider revision leaves previously available money under review', async t => {
  const { sqlite, provider, read, deliver } = await fixture(t);
  const updated = new Date(Date.now()-60_000).toISOString();
  provider.state.payments.production.set('88',cash('88',{
    MetaData:{CreateTime:'2024-01-10T08:00:00Z',LastUpdatedTime:updated},
  }));
  await deliver({...event('initial-88','88','updated'),time:updated});
  assert.equal((await (await read('/88')).json()).receipt.availablePence,13200);
  await deliver(event('correction-88','88','updated'));
  assert.equal(sqlite.prepare("SELECT state FROM quickbooks_events WHERE event_key LIKE '%:correction-88'").get().state,'queued');
  const review = (await (await read('/88')).json()).receipt;
  assert.equal(review.status,'review');
  assert.equal(review.reviewKind,'refresh');
  assert.equal(review.availablePence,0);
  sqlite.prepare("UPDATE quickbooks_events SET state='review' WHERE event_key LIKE '%:correction-88'").run();
  const blocked = (await (await read('/88')).json()).receipt;
  assert.equal(blocked.reviewKind,'decision');
  assert.match(blocked.reason,/Check for receipts/);
  assert.equal(blocked.availablePence,0);
});

test('same-time CDC revisions must be confirmed before moving the receipt watermark', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {company,poll,process,status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(30), changedAt = new Date(Date.now()-60_000).toISOString();
  const payments = provider.state.payments.production;
  const earlier = cash('88',{TxnDate:at.slice(0,10),SyncToken:'1',MetaData:{CreateTime:at,LastUpdatedTime:changedAt}});
  const corrected = {...earlier,SyncToken:'2',UnappliedAmt:0,Line:[line(132,'Invoice','51')]};
  payments.set('88',earlier);
  await until(() => Boolean(status()?.last_success_at));
  const checkpoint = status().covered_through;
  payments.set('88',corrected);
  const keys = await until(work => work.length > 0);
  payments.set('88',earlier);
  await process(keys);
  await poll();
  assert.equal(status().covered_through,checkpoint);
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(keys[0]).state,'queued');
  assert.equal((await (await read('/88')).json()).receipt.availablePence,0);
  // A later manual check can receive the same delayed provider revision.
  const createdAt = sqlite.prepare('SELECT created_at FROM quickbooks_events WHERE event_key=?').get(keys[0]).created_at;
  await app.projectPayment(env,company,'88',earlier,createdAt+1);
  assert.equal((await (await read('/88')).json()).receipt.availablePence,0);
  payments.set('88',corrected);
  sqlite.prepare('UPDATE quickbooks_events SET retry_at=0 WHERE event_key=?').run(keys[0]);
  await process(keys);
  await until(() => status().covered_through > checkpoint);
  assert.equal((await (await read('/88')).json()).receipt.status,'applied');
});

test('a verified deletion supersedes a blocked snapshot read and lets receipt coverage advance', async t => {
  const {env,sqlite,provider,req,read,deliver,connect} = await fixture(t);
  const {poll,process,status,until} = await syncDriver(env,sqlite,req);
  const at = snapshotAt(10);
  const payments = provider.state.payments.production;
  payments.set('88',cash('88',{TxnDate:at.slice(0,10),MetaData:{CreateTime:at,LastUpdatedTime:at}}));
  payments.set('90',settledReceipt('90',at));
  const keys = await until(work => work.length > 0);
  payments.delete('88');
  await process(keys);
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(keys[0]).state,'queued');
  await connect('sandbox',realm,'same-realm-sandbox');
  const sandbox = await app.connection(env,'sandbox'), startedAt = Date.now();
  await app.projectPayment(env,sandbox,'88',null,startedAt,{operation:'delete',at:startedAt});
  await poll();
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(keys[0]).state,'queued');
  await deliver({...event('stale-delete-88','88','deleted'),time:at});
  await poll();
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(keys[0]).state,'queued');
  await deliver(event('delete-scanned-88','88','deleted'));
  assert.equal((await (await read('/88')).json()).receipt.status,'deleted');
  sqlite.exec('UPDATE qb_payment_sync SET retry_at=0');
  await until(() => Boolean(status()?.last_error));
  assert.match(status().last_error,/inventory changed/);
  sqlite.exec('UPDATE qb_payment_sync SET retry_at=0');
  await until(() => Boolean(status()?.last_success_at));
  assert.equal((await (await read('/90')).json()).receipt.status,'applied');
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(keys[0]).state,'done');
});

test('failed manual receipt checks suspend only that company receipt and a verified read restores it', async t => {
  const {env,sqlite,provider,read,deliver,connect} = await fixture(t);
  const payments = provider.state.payments.production;
  const original = cash('88');
  payments.set('88',original);
  payments.set('90',cash('90',{PaymentRefNum:'Clean neighbor'}));
  await deliver(event('initial-88','88'));
  await deliver(event('initial-90','90'));
  await connect('sandbox',realm,'same-realm-sandbox');
  const sandbox = await app.connection(env,'sandbox');
  sqlite.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('sandbox',?,?,1,1)")
    .run(realm,JSON.stringify({customerLinks:{maple:'23'}}));
  await app.projectPayment(env,sandbox,'88',original,Date.now());

  const detail = async suffix => (await (await read(suffix)).json()).receipt;
  const refresh = version => app.handleQuickBooks(new Request(`${origin}${root}/receipts/88/refresh?environment=production&realmId=${realm}`,{
    method:'POST',body:JSON.stringify({version}),
  }),env,'quickbooks/receipts/88/refresh',admin);
  const version = (await detail('/88')).version;
  payments.delete('88');
  await assert.rejects(() => refresh(version),{status:409,code:'payment_review_required'});
  const missing = await detail('/88');
  assert.equal(missing.status,'review');
  assert.equal(missing.reviewKind,'decision');
  assert.equal(missing.availablePence,0);
  assert.equal(missing.unappliedPence,13200);
  assert.match(missing.reason,/could not find/);
  assert.equal((await detail('/90')).availablePence,13200);
  assert.equal((await detail('/88?environment=sandbox')).availablePence,13200);
  const csv = await (await read('/export.csv?status=review')).text();
  assert.match(csv,/"88".*"review","13200","13200","0","0","0"/);

  payments.set('88',original);
  assert.equal((await (await refresh(missing.version)).json()).receipt.availablePence,13200);
  provider.state.fail = {path:'/payment/88',status:503};
  const restored = await detail('/88');
  await assert.rejects(() => refresh(restored.version),{status:503});
  const unavailable = await detail('/88');
  assert.equal(unavailable.status,'review');
  assert.equal(unavailable.reviewKind,'decision');
  assert.equal(unavailable.availablePence,0);
  assert.match(unavailable.reason,/check could not be completed/);
  const company = await app.connection(env,'production');
  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
    currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    VALUES('manual-hold','production',?,'88','fixture-order','maple','23','GBP',1200,1200,'reserved',1,1,'fixture','[]')`).run(realm);
  sqlite.prepare(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,provider_invoice_id,
    connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,payment_token,
    amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,actor,created_at)
    VALUES('manual-uncertain','manual-hold','production',?,'88',1,'51',?,?,?,1,1,1,1,'0',1200,13200,1200,'[]','{}','fixture','uncertain','fixture',1)`)
    .run(realm,company.generation,company.version,unavailable.version);
  sqlite.prepare("UPDATE qb_payment_receipts SET observed_at=? WHERE environment='production' AND payment_id='88'").run(Date.now()-day);
  const unsettled = await detail('/88');
  assert.equal(unsettled.reviewKind,'decision');
  assert.match(unsettled.reason,/outcome of the payment application needs confirmation/);
  assert.equal(unsettled.reservations[0].canApply,false);
  const decisions = await (await read('?status=decision')).json();
  assert.equal(decisions.summary.heldPence,1200);
  assert.equal(decisions.summary.awaitingRefreshCount,0);
  sqlite.exec("DELETE FROM qb_payment_applications WHERE id='manual-uncertain'");
  sqlite.exec("DELETE FROM qb_payment_reservations WHERE id='manual-hold'");
  provider.state.fail = null;
  const recovered = (await (await refresh(unavailable.version)).json()).receipt;
  assert.equal(recovered.availablePence,13200);

  provider.state.fail = {path:'/payment/88',status:400,faultCode:'610'};
  const reserve = app.handleQuickBooks(new Request(`${origin}${root}/receipts/88/reserve?environment=production&realmId=${realm}`,{
    method:'POST',body:JSON.stringify({version:recovered.version,orderId:'fixture-order'}),
  }),env,'quickbooks/receipts/88/reserve',admin,undefined,{user:admin,sessionVersion:1,exp:Date.now()+60000,sid:'fixture'});
  await assert.rejects(() => reserve,{status:409,code:'payment_review_required'});
  assert.equal((await detail('/88')).availablePence,0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM qb_payment_reservations').get().count,0);
});

test('the review queue and CSV retain open holds on a terminal external receipt', async t => {
  const {env,sqlite,provider,read,deliver} = await fixture(t);
  const payments = provider.state.payments.production;
  payments.set('88',cash('88'));
  await deliver(event('initial-88','88'));
  payments.set('90',cash('90',{TotalAmt:0,UnappliedAmt:0,PrivateNote:'Voided'}));
  await deliver(event('clean-90','90','voided'));
  const company = await app.connection(env,'production');
  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
      currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    VALUES('hold','production',?,'88','fixture-order','maple','23','GBP',1200,1200,'reserved',1,1,'fixture','[]')`).run(realm);
  sqlite.prepare(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,provider_invoice_id,
      connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,payment_token,
      amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,actor,created_at)
    VALUES('uncertain','hold','production',?,'88',1,'51',?,?,1,1,1,1,1,'0',1200,13200,1200,'[]','{}','fixture','uncertain','fixture',1)`)
    .run(realm,company.generation,company.version);
  payments.set('88',cash('88',{SyncToken:'1',TotalAmt:0,UnappliedAmt:0,PrivateNote:'Voided'}));
  await deliver(event('void-88','88','voided'));
  const queue = await (await read('?status=review')).json();
  assert.deepEqual(queue.receipts.map(row => [row.paymentId,row.status,row.needsReview]),[['88','void',true]]);
  assert.equal(queue.summary.heldPence,1200);
  assert.equal(queue.summary.reservedPence,0);
  assert.equal(queue.summary.reviewCount,1);
  assert.equal(queue.summary.needsDecisionCount,1);
  const csv = await (await read('/export.csv?status=review')).text();
  assert.match(csv,/"88".*"void","0","0","0","1200","0"/);
  const detail = (await (await read('/88')).json()).receipt;
  assert.equal(detail.reservations[0].status,'uncertain');
  assert.equal(detail.reservations[0].canApply,false);
  const clean = (await (await read('/90')).json()).receipt;
  assert.equal(clean.status,'void');
  assert.equal(clean.needsReview,false);
  assert.equal(clean.reviewKind,null);

  payments.delete('88');
  await deliver(event('delete-88','88','deleted'));
  const deleted = await (await read('?status=review')).json();
  assert.equal(deleted.receipts[0].status,'deleted');
  assert.equal(deleted.receipts[0].reviewKind,'decision');
  assert.equal(deleted.summary.heldPence,1200);
});

test('receipt detail reads its balance, invoice allocations and holds from the same snapshot', async t => {
  const {env,sqlite,provider,read,deliver,connect,beforeBatch} = await fixture(t);
  const original = cash('88');
  provider.state.payments.production.set('88',original);
  await deliver(event('receipt-before-detail','88'));
  const company = await app.connection(env,'production');
  await connect('sandbox',realm,'same-realm-sandbox');
  const sandbox = await app.connection(env,'sandbox');
  await app.projectPayment(env,sandbox,'88',cash('88',{UnappliedAmt:0,Line:[line(132,'Invoice','90')]}),Date.now());
  const hold = `INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
    currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    VALUES(?,?,?,'88',?,'maple','23','GBP',1200,1200,'reserved',1,1,'fixture','[]')`;
  sqlite.prepare(hold).run('sandbox-hold','sandbox',realm,'sandbox-order');
  const originalDetail = (await (await read('/88')).json()).receipt;
  assert.equal(originalDetail.availablePence,13200);
  assert.deepEqual(originalDetail.allocations,[]);
  assert.deepEqual(originalDetail.reservations,[]);

  let switched = false;
  beforeBatch(async queries => {
    if (!queries.some(({sql}) => sql.includes('a.txn_type AS type,a.txn_id AS id'))) return;
    beforeBatch(undefined);
    await app.projectPayment(env,company,'88',cash('88',{SyncToken:'1',UnappliedAmt:0,Line:[line(132,'Invoice','51')]}),Date.now());
    sqlite.prepare(hold).run('live-hold','production',realm,'live-order');
    switched = true;
  });
  const detail = (await (await read('/88')).json()).receipt;
  assert.equal(switched,true);
  assert.equal(detail.status,'review');
  assert.match(detail.reason,/allocation check found a difference/);
  assert.equal(detail.availablePence,0);
  assert.equal(detail.reservedPence,1200);
  assert.equal(detail.version,originalDetail.version+1);
  assert.deepEqual(detail.allocations.map(entry => [entry.id,entry.amountPence]),[['51',13200]]);
  assert.deepEqual(detail.reservations.map(entry => entry.id),['live-hold']);
  const sandboxDetail = (await (await read('/88?environment=sandbox')).json()).receipt;
  assert.deepEqual(sandboxDetail.allocations.map(entry => entry.id),['90']);
  assert.deepEqual(sandboxDetail.reservations.map(entry => entry.id),['sandbox-hold']);

  beforeBatch(queries => {
    if (!queries.some(({sql}) => sql.includes('a.txn_type AS type,a.txn_id AS id'))) return;
    beforeBatch(undefined);
    sqlite.prepare("UPDATE quickbooks_connections SET generation='reconnected',version=version+1 WHERE environment='production'").run();
  });
  await assert.rejects(() => read('/88'), {status:409,code:'quickbooks_changed'});
});

test('the account register preserves paging, totals and CSV only for the uniquely verified owner', async t => {
  const {env,sqlite,read,connect} = await fixture(t);
  const live = await app.connection(env,'production'), now = Date.now();
  await app.projectPayment(env,live,'88',cash('88',{PaymentRefNum:'Test target seed'}),now);
  sqlite.exec(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM n WHERE id<52)
    INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    SELECT environment,realm_id,CAST(n.id+100 AS TEXT),connection_generation,connection_version,
      customer_id,customer_name,'Test target '||n.id,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key
    FROM qb_payment_receipts CROSS JOIN n WHERE payment_id='88'`);
  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
      currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    VALUES('indexed-held','production',?,'88','test-order','maple','23','GBP',1200,1200,'review',1,1,'fixture','[]')`).run(realm);
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,updated_at,version) VALUES('customer','neighbor',?,1,1)")
    .run(JSON.stringify({business:'Verified neighbor'}));
  sqlite.prepare("UPDATE quickbooks_environment_mappings SET data=? WHERE environment='production'")
    .run(JSON.stringify({customerLinks:{maple:'23',neighbor:'99'}}));
  await app.projectPayment(env,live,'99',cash('99',{CustomerRef:{value:'99',name:'Neighbor'},PaymentRefNum:'Different receipt'}),now);
  await connect('sandbox',realm,'same-realm-sandbox');
  const sandbox = await app.connection(env,'sandbox');
  sqlite.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('sandbox',?,?,1,1)")
    .run(realm,JSON.stringify({customerLinks:{maple:'23'}}));
  await app.projectPayment(env,sandbox,'88',cash('88',{PaymentRefNum:'Sandbox receipt'}),now);

  const register = async params => (await (await read('?' + params)).json());
  for (const filter of ['', '&status=available', '&status=review', '&orderId=test-order', '&from=2024-01-01&to=2024-01-31']) {
    const control = await register('q=Test+target' + filter);
    const {accountEvidence, ...scoped} = await register('accountId=maple' + filter);
    assert.deepEqual(scoped,control);
    assert.equal(accountEvidence.verified,true);
    const unfilteredCsv = await (await read('/export.csv?q=Test+target' + filter)).text();
    assert.equal(await (await read('/export.csv?accountId=maple' + filter)).text(),unfilteredCsv);
    if (control.nextCursor) {
      const cursor = '&cursor=' + encodeURIComponent(control.nextCursor);
      const {accountEvidence: laterEvidence, ...next} = await register('accountId=maple' + filter + cursor);
      assert.deepEqual(next,await register('q=Test+target' + filter + cursor));
      assert.deepEqual(laterEvidence,accountEvidence);
    }
  }
  const loaded = await register('accountId=maple');
  assert.equal(loaded.count,53);
  assert.equal(loaded.summary.heldPence,1200);
  assert.equal(loaded.summary.availablePence,52*13200);
  assert.equal((await register('accountId=maple&environment=sandbox')).receipts[0].reference,'Sandbox receipt');

  const emptyAccount = async id => {
    const empty = await register('accountId=' + id);
    assert.equal(empty.count,0);
    assert.equal(empty.accountEvidence.verified,false);
    assert.equal((await (await read('/export.csv?accountId=' + id)).text()).split('\r\n').length,1);
  };
  await emptyAccount('missing');
  const link = sqlite.prepare('INSERT INTO qb_history_links(realm,generation,local_id,remote_id,confirmed_at) VALUES(?,?,?,?,?)');
  // Duplicate ownership must be checked across all pairs even in an account-specific read.
  link.run(realm,live.generation,'neighbor','23',now);
  await emptyAccount('maple');
  await emptyAccount('neighbor');
  sqlite.exec('DELETE FROM qb_history_links');
  link.run(realm,live.generation,'maple','24',now);
  await emptyAccount('maple');
  sqlite.exec('DELETE FROM qb_history_links');

  sqlite.prepare(`INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,created_at,updated_at)
    VALUES('maple-account','maple','maple-fixture','hash','salt','pending',?,?)`).run(now,now);
  await emptyAccount('maple');
  sqlite.exec("UPDATE wholesale_accounts SET approval_status='approved' WHERE id='maple-account'");
  sqlite.prepare(`INSERT INTO qb_internal_shop_customers(environment,realm_id,customer_id,source_payment_id,confirmed_at)
    VALUES('production',?,'23','88',?)`).run(realm,now);
  await emptyAccount('maple');
  assert.equal((await register('accountId=maple&environment=sandbox')).count,1);
});

test('a scheduled receipt slice resumes a batch parked for review after a verified deletion', async t => {
  const {env,sqlite,provider,req,deliver} = await fixture(t);
  const slice = () => app.runQuickBooksReceiptSlice(env,'production',req);
  const at = snapshotAt(10), payments = provider.state.payments.production;
  payments.set('88',cash('88',{TxnDate:at.slice(0,10),MetaData:{CreateTime:at,LastUpdatedTime:at}}));
  await slice();
  await slice();
  const snapshot = sqlite.prepare("SELECT event_key,state FROM quickbooks_events WHERE operation='snapshot'").get();
  payments.delete('88');
  await slice();
  sqlite.prepare('UPDATE quickbooks_events SET attempts=8,retry_at=0 WHERE event_key=?').run(snapshot.event_key);
  await slice();
  assert.equal(await slice(),null);
  const sync = sqlite.prepare('SELECT last_error,last_success_at FROM qb_payment_sync');
  assert.match(sync.get().last_error,/need another check/);
  assert.equal(sync.get().last_success_at,0);
  const readsBefore = provider.state.calls.length;
  sqlite.exec('UPDATE qb_payment_sync SET next_at=0');
  assert.equal(await slice(),null);
  assert.equal(provider.state.calls.length,readsBefore);
  await deliver(event('delete-after-batch-parked','88','deleted'));
  const retryAt = Date.now()+60_000;
  sqlite.prepare('UPDATE qb_payment_sync SET retry_at=?').run(retryAt);
  assert.equal(await slice(),retryAt);
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(snapshot.event_key).state,'review');
  sqlite.exec('UPDATE qb_payment_sync SET next_at=0,retry_at=0');
  assert.equal(typeof await slice(),'number');
  assert.equal(sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?').get(snapshot.event_key).state,'done');
  assert.equal(sync.get().last_success_at,0);

  // Let the scheduler resume after the ordinary inventory-restart delay.
  for (let attempt=0; attempt<12 && !sync.get().last_success_at; attempt++) {
    sqlite.exec('UPDATE qb_payment_sync SET next_at=0,retry_at=0');
    await slice();
  }
  assert.ok(sync.get().last_success_at);
});

test('tokenless CDC still needs a verified point-read timestamp before advancing coverage', async t => {
  const {env,sqlite,provider,req,read} = await fixture(t);
  const {poll,process,status,until} = await syncDriver(env,sqlite,req);
  await until(() => Boolean(status()?.last_success_at));
  const checkpoint = status().covered_through;
  const at = snapshotAt(10), changedAt = new Date(checkpoint-30_000).toISOString();
  const advertised = cash('88',{TxnDate:at.slice(0,10),MetaData:{CreateTime:at,LastUpdatedTime:changedAt}});
  delete advertised.SyncToken;
  const payments = provider.state.payments.production;
  payments.set('88',advertised);
  const keys = await until(work => work.length > 0);
  assert.match(keys[0],/:update:$/);
  const retry = () => sqlite.prepare('UPDATE quickbooks_events SET retry_at=0 WHERE event_key=?').run(keys[0]);
  for (const time of [undefined, 'invalid-date']) {
    payments.set('88',{...advertised,SyncToken:'0',MetaData:{CreateTime:at,LastUpdatedTime:time}});
    retry();
    await process(keys);
    await poll();
    assert.equal(status().covered_through,checkpoint);
    assert.equal((await (await read('')).json()).count,0);
  }
  payments.set('88',{...advertised,SyncToken:'0'});
  retry();
  await process(keys);
  await until(() => status().covered_through > checkpoint);
  assert.equal((await (await read('/88')).json()).receipt.availablePence,13200);
});

test('receipt slices share the turn between urgent notices and the current batch and stop at a provider delay', async t => {
  const {env,sqlite,provider,req} = await fixture(t);
  const slice = () => app.runQuickBooksReceiptSlice(env,'production',req);
  const date = snapshotAt(10), now = Date.now();
  const received = sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES(?,'production',?,'Payment',?,?,?,?)`);
  const state = sqlite.prepare('SELECT state FROM quickbooks_events WHERE event_key=?');
  const payments = provider.state.payments.production;
  for (let id=91;id<=97;id++) {
    payments.set(String(id),cash(String(id),{TxnDate:date.slice(0,10),MetaData:{CreateTime:date,LastUpdatedTime:date}}));
  }
  await slice();
  await slice();
  for (let id=80;id<=82;id++) {
    payments.set(String(id),cash(String(id),{MetaData:{CreateTime:date,LastUpdatedTime:new Date(now).toISOString()}}));
    received.run('ordinary:'+id,realm,String(id),id===82?'check':'update',now,now);
  }
  const pointReads = () => provider.state.calls.filter(call => /\/payment\/\d+$/.test(call.path))
    .map(call => call.path.split('/').at(-1));
  provider.state.fail = {path:'/payment/82',status:429,retryAfter:'120'};
  assert.ok(await slice() >= Date.now()+60_000);
  assert.deepEqual(pointReads(),['82']);
  assert.equal(state.get('ordinary:82').state,'queued');
  assert.equal(await slice(),sqlite.prepare('SELECT retry_at FROM qb_payment_sync').get().retry_at);
  assert.deepEqual(pointReads(),['82']);

  provider.state.fail = null;
  sqlite.exec('UPDATE quickbooks_events SET retry_at=0; UPDATE qb_payment_sync SET retry_at=0');
  await slice();
  assert.equal(pointReads()[1],'82');
  assert.equal(state.get('ordinary:80').state,'queued');
  assert.equal(state.get('ordinary:81').state,'queued');
  const pendingHistory = sqlite.prepare("SELECT COUNT(*) AS count FROM quickbooks_events WHERE state<>'done' AND operation='snapshot'");
  const pending = pendingHistory.get().count;
  // Even while ordinary jobs are ready, an older page gets its own D1 budget.
  sqlite.prepare("UPDATE quickbooks_events SET created_at=? WHERE operation='snapshot'").run(Date.now()-21_000);
  await slice();
  assert.ok(pendingHistory.get().count < pending);
  assert.equal(state.get('ordinary:80').state,'queued');
});

test('a successful read combines covered queued changes and retains in-flight arrivals and higher CDC tokens', async t => {
  const {env,sqlite,provider,req} = await fixture(t);
  const now = Date.now()-10_000;
  const time = new Date(now).toISOString();
  const id = '88';
  const put = (token, amount) => provider.state.payments.production.set(id,
    cash(id,{SyncToken:token,TotalAmt:amount,UnappliedAmt:amount,MetaData:{CreateTime:snapshotAt(10),LastUpdatedTime:time}}));
  put('2',132);
  const receive = (key, created = now) => sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES(?,'production',?,'Payment',?,'update',?,?)`).run(key,realm,id,now,created);
  const keys = ['notice-a','notice-b',`receipt-sync:x:cdc:Payment:${id}:${now}:update:2`,`receipt-sync:x:cdc:Payment:${id}:${now}:update:3`];
  keys.forEach(key => receive(key));
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  provider.state.readGate = {path:'/payment/88',wait,once:true};
  const read = app.processEvents(req,env,1,[keys[0]]);
  const paymentReads = () => provider.state.calls.filter(call => call.path.endsWith('/payment/88')).length;
  try {
    for (let turn=0;turn<100 && !paymentReads();turn++) await new Promise(resolve => setTimeout(resolve,5));
    assert.equal(paymentReads(),1);
    receive('notice-arrived-after-start',Date.now());
  } finally {
    release();
  }
  await read;
  const states = () => sqlite.prepare('SELECT event_key,state FROM quickbooks_events ORDER BY event_key').all()
    .map(({event_key,state}) => [event_key,state]);
  assert.deepEqual(states(),[
    [keys[0],'done'],['notice-arrived-after-start','queued'],[keys[1],'done'],[keys[2],'done'],[keys[3],'queued'],
  ]);
  put('3',99);
  await app.processEvents(req,env,1,[keys[3]]);
  assert.equal(paymentReads(),2);
  assert.ok(states().every(([,state]) => state === 'done'));
  assert.deepEqual({...sqlite.prepare('SELECT total_pence,sync_token FROM qb_payment_receipts').get()},
    {total_pence:9900,sync_token:3});
});

test('account financial position uses verified Live evidence with nonadditive receipt totals and stable history', async t => {
  const {env, sqlite, read} = await fixture(t);
  const live = await app.connection(env, 'production');
  const now = Date.now();
  sqlite.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,
    phase,scan_started_at,covered_through,covered_from) VALUES('production',?,?,?,'cdc',?,?,'2024-01-01')`)
    .run(realm, live.generation, live.version, now - 1000, now);
  sqlite.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES('LEDGER-326','ledger-order','maple','ledger-order',?,?,'Fixture Admin')`)
    .run(JSON.stringify({invoiceDate:'2024-02-01',totals:{grossPence:32650}}), now);
  await app.projectPayment(env, live, '900', cash('900',{TotalAmt:150,UnappliedAmt:150}), now);
  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
    amount_pence,requested_pence,status,allocation_baseline,created_at,updated_at,updated_by)
    VALUES('hold-1','production',?,'900','WS-EXAMPLE','maple','23','GBP',5000,5000,'reserved','[]',?,?,'Fixture Admin')`)
    .run(realm, now, now);
  await app.projectPayment(env, live, '901', cash('901',{TotalAmt:999,UnappliedAmt:999,
    CustomerRef:{value:'999',name:'Maple & Rye'}}), now);
  const suffix = '/account-position/maple';
  let position = await (await read(suffix)).json();
  assert.equal(position.status,'verified');
  assert.equal(position.creditComplete,true);
  assert.equal(position.invoices.outstandingPence,32650);
  assert.deepEqual(position.credit,{unappliedPence:15000,reservedPence:5000,heldPence:0,availablePence:10000,reviewCount:0});
  assert.equal(position.illustrativeNetPence,22650);
  assert.deepEqual(position.events.map(event => event.kind), ['reservation-reserved','invoice','payment']);
  assert.equal(position.events.some(event => event.paymentId === '901'),false);
  assert.equal((await (await read('/account-position/unverified')).json()).status,'ownership-unconfirmed');
  await assert.rejects(read(suffix,{role:'staff',id:'staff-fixture'}), {status:403});
  await assert.rejects(read(suffix+'?env=sandbox'), {status:400});

  const copies = sqlite.prepare(`INSERT INTO qb_payment_receipts
    SELECT environment,realm_id,?,connection_generation,connection_version,customer_id,customer_name,reference,txn_date,
      currency,0,0,'credit','applied',reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key,version
    FROM qb_payment_receipts WHERE payment_id='900'`);
  for (let i=0;i<35;i++) copies.run(String(1000+i));
  position = await (await read(suffix)).json();
  assert.equal(position.events.length,30);
  const later = await (await read(suffix+'?before='+encodeURIComponent(position.next))).json();
  assert.equal(later.events.length,8);
  assert.equal(later.next,null);
  assert.equal(new Set([...position.events,...later.events].map(event => event.eventKey)).size,38);
  await assert.rejects(read('/account-position/unverified?before='+encodeURIComponent(position.next)), {status:400});

  sqlite.exec("UPDATE qb_payment_sync SET last_error='Synthetic sync delay' WHERE environment='production'");
  position = await (await read(suffix)).json();
  assert.equal(position.creditComplete,false);
  assert.equal(position.illustrativeNetPence,null);
  assert.equal(position.invoices.outstandingPence,32650);
});

test('financial health reports scoped evidence, pauses overdrawn credit and queues a recovery read', async t => {
  const { env, sqlite, read, provider, req, connect } = await fixture(t);
  const company = await app.connection(env, 'production');
  const now = Date.now(), orderId = 'WS-' + '6'.repeat(32);
  const project = async (receipt, scope = company) => {
    await app.projectPayment(env, scope, receipt.Id, receipt, Date.now());
    provider.state.payments[scope.environment].set(receipt.Id, receipt);
  };
  await project(cash('720'));
  await project(cash('721'));
  await project(cash('722', { CustomerRef:{ value:'77',name:'Fixture owner' } }));
  await connect('sandbox', '55555', 'current-sandbox');
  await project(cash('990'), await app.connection(env, 'sandbox'));
  sqlite.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,1)`)
    .run(orderId, JSON.stringify({ customerId:'maple', reference:'FIXTURE-ORDER', preview:false, totalPence:25000 }));
  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
    currency,amount_pence,requested_pence,status,allocation_baseline,created_at,updated_at,updated_by)
    VALUES('overdraw','production',?,'720',?,'maple','23','GBP',15000,15000,'reserved','[]',?,?,'fixture')`)
    .run(realm, orderId, now, now);
  sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at,state)
    VALUES('old-fixture','production',?,'Payment','722','check',?,?,'paused')`).run(realm, now - day, now - day);
  sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('other-fixture','sandbox','55555','Payment','990','check',?,?)`).run(now - day * 2, now - day * 2);
  sqlite.prepare('INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint) VALUES(?,?,?)')
    .run('production', realm, new Date(now).toISOString());
  const invoiceId = Number(sqlite.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES('HEALTH-20',?,'maple','invoice-health','{}',?,'fixture')`).run(orderId, now).lastInsertRowid);
  const exportId = Number(sqlite.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,
    fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES('production',?,'Fixture QuickBooks','',?,'health','health','{}','hash','source','fixture','{}','[]',?,1,'linked','64',?,?)`)
    .run(realm, invoiceId, company.generation, now, now).lastInsertRowid);
  sqlite.prepare(`INSERT INTO quickbooks_observations(export_id,status,reason,read_started_at,observed_at)
    VALUES(?,'review','The saved invoice totals differ from QuickBooks.',?,?)`).run(exportId, now, now);
  const get = async () => {
    const response = await read('/health?env=production&realmId=' + realm);
    assert.equal(response.status, 200);
    return (await response.json()).health;
  };
  const beforeProvider = provider.state.calls.length;
  const data = await get();
  assert.equal(data.receiptSample, 3);
  assert.equal(data.receiptVerified, 3);
  assert.deepEqual(data.allocation, { count:1, firstId:'720' });
  assert.equal(data.duplicate.count, 2);
  assert.deepEqual(data.ownership, { count:1, firstId:'722' });
  assert.equal(data.oldestPayment.id, '722');
  assert.equal(data.oldestPayment.at, now - day);
  assert.equal(data.oldestPayment.state, 'paused');
  assert.equal(data.oldestPayment.receiptSaved, 1);
  assert.equal(data.invoiceSync.stale, false);
  assert.deepEqual(data.invoiceSync.unconfirmed, { count:1, firstId:invoiceId });
  assert.deepEqual(data.difference, { count:1, firstId:invoiceId });
  assert.equal(provider.state.calls.length, beforeProvider, 'readout does not contact QuickBooks');
  await assert.rejects(() => read('/health?env=production&realmId=55555'), { status:409 });
  await assert.rejects(() => read('/health', { role:'staff' }), { status:403 });
  const receipt = (await (await read('/720')).json()).receipt;
  assert.equal(receipt.availablePence, 0);
  assert.equal(receipt.status, 'review');
  assert.match(receipt.reason, /allocation check found a difference/);

  await Promise.all([app.queuePaymentIntegrityRechecks(env, company), app.queuePaymentIntegrityRechecks(env, company)]);
  const alarms = sqlite.prepare("SELECT event_key,entity_id FROM quickbooks_events WHERE event_key GLOB 'payment-integrity:*'").all();
  assert.deepEqual(alarms.map(row => row.entity_id), ['720']);
  await app.processEvents(req, env, 1, alarms.map(row => row.event_key));
  assert.equal(sqlite.prepare("SELECT state FROM quickbooks_events WHERE event_key=?").get(alarms[0].event_key).state, 'done');
  const after = await get();
  assert.deepEqual(after.allocation, { count:0,firstId:null });
  assert.equal(after.duplicate.count, 2, 'suspected duplicates require human review');
  assert.equal(after.oldestPayment.id, '722', 'recovery leaves other queued work intact');
  assert.deepEqual(sqlite.prepare("SELECT amount_pence FROM qb_payment_reservation_audit WHERE reservation_id='overdraw' ORDER BY version")
    .all().map(row => row.amount_pence), [15000,13200]);
  assert.equal(provider.state.calls.filter(call => call.method==='POST' && call.path.includes('/v3/company/')).length, 0);
});

test('financial health detects overlapping allocation claims and missing reservation audit evidence', async t => {
  const { env, sqlite, read } = await fixture(t);
  const company = await app.connection(env, 'production');
  const purchase = cash('730', { UnappliedAmt:67, Line:[line(65,'Invoice','61')] });
  await app.projectPayment(env, company, purchase.Id, purchase, Date.now());
  const addClaim = sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,
    currency,amount_pence,requested_pence,applied_pence,status,provider_invoice_id,allocation_baseline,allocation_claims,created_at,updated_at,updated_by)
    VALUES(?,'production',?,'730',?,'maple','23','GBP',0,2000,2000,'released','61','[]',?,1,1,'fixture')`);
  addClaim.run('first-claim',realm,'WS-' + '1'.repeat(32),'[[0,2000]]');
  addClaim.run('second-claim',realm,'WS-' + '2'.repeat(32),'[[2000,4000]]');
  const issues = async () => (await (await read('/health')).json()).health.allocation.count;
  assert.equal(await issues(), 0);
  sqlite.exec("UPDATE qb_payment_reservations SET allocation_claims='[[1999,3999]]',version=2 WHERE id='second-claim'");
  assert.equal(await issues(), 1);
  sqlite.exec("UPDATE qb_payment_reservations SET allocation_claims='[[2000,4000]]',version=3 WHERE id='second-claim'");
  assert.equal(await issues(), 0);
  sqlite.exec("DELETE FROM qb_payment_reservation_audit WHERE reservation_id='second-claim' AND version=3");
  assert.equal(await issues(), 1);
});

test('ownership groups are company scoped across pages and one guarded confirmation respects invoice evidence', async t => {
  const {env,live,read,sqlite,provider,connect,beforeBatch} = await norfolkFixture(t);
  const tradingName = norfolkName + ' Limited trading as Riverside Rides';
  const identity = {Id:'253',DisplayName:tradingName,FullyQualifiedName:tradingName,Active:true,CurrencyRef:{value:'GBP'}};
  provider.state.customers.push(identity);
  sqlite.prepare("UPDATE qb_history_identities SET display_name=?,qualified_name=? WHERE remote_id='253'").run(tradingName,tradingName);
  sqlite.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.quickbooksName',?) WHERE id=?").run(norfolkName + ' Ltd',norfolkId);
  sqlite.prepare("UPDATE qb_payment_receipts SET customer_name=? WHERE payment_id='2530'").run(tradingName);
  sqlite.prepare(`WITH RECURSIVE n(id) AS (VALUES(3000) UNION ALL SELECT id+1 FROM n WHERE id<3098)
    INSERT INTO qb_payment_receipts SELECT environment,realm_id,CAST(n.id AS TEXT),connection_generation,connection_version,customer_id,customer_name,
      'RIDE-'||n.id,txn_date,currency,total_pence,0,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,
      evidence_key,write_key,version FROM qb_payment_receipts CROSS JOIN n WHERE payment_id='2530'`).run();
  const competitor = cash('4200',{CustomerRef:{value:'254',name:'Norfolk Cycling Event Limited'}});
  await app.projectPayment(env,live,competitor.Id,competitor,Date.now());
  await connect('sandbox','76543','sandbox-fixture');
  const sandbox = await app.connection(env,'sandbox');
  const sandboxPayment = cash('3098',{CustomerRef:{value:'253',name:tradingName}});
  await app.projectPayment(env,sandbox,sandboxPayment.Id,sandboxPayment,Date.now());
  // Only receipts with money still unapplied ask for an owner (the owner's decision, 14 Dec 2026).
  sqlite.exec("UPDATE qb_payment_receipts SET status='available',unapplied_pence=800 WHERE customer_id='253'");

  const queue = await (await read('?status=decision')).json();
  assert.equal(queue.count,101);
  assert.equal(queue.displayCount,2);
  assert.equal(queue.receipts.find(row => row.customerId==='253').ownershipReceiptCount,100);
  assert.equal(queue.receipts.find(row => row.customerId==='254').ownershipReceiptCount,1);
  let offset = null;
  const affected = new Map();
  do {
    const group = await (await read('/3098/ownership'+(offset ? '?offset='+offset : ''))).json();
    assert.equal(group.count,100);
    assert.equal(group.confirmationId,'3098');
    for (const row of group.receipts) {
      assert.equal(affected.has(row.paymentId),false);
      assert.equal(row.customerId,'253');
      assert.equal(row.totalPence,10800);
      assert.equal(row.availablePence,0);
      affected.set(row.paymentId,row);
    }
    offset = group.nextOffset;
  } while (offset !== null);
  assert.equal(affected.size,100);
  assert.equal((await (await read('/3098/ownership?env=sandbox&realmId=76543')).json()).count,1);
  await assert.rejects(()=>read('/3098/ownership?env=sandbox&realmId='+realm),{status:409});

  const detail = async () => (await (await read('/3098')).json()).receipt;
  assert.deepEqual((await detail()).ownerCandidates,[{ id:norfolkId,business:norfolkName,postcode:null,evidence:'trading' }]);
  sqlite.prepare(`INSERT INTO qb_history_aliases VALUES(?,?,'253',?,1,'reviewed',?,'',1,'fixture-reviewed')`)
    .run(realm,live.generation,norfolkId,tradingName);
  assert.deepEqual((await detail()).ownerCandidates,[{ id:norfolkId,business:norfolkName,postcode:null,evidence:'alias' }]);
  assert.equal((await detail()).accountId,null);
  assert.equal((await detail()).availablePence,0);
  sqlite.prepare("UPDATE qb_history_aliases SET enabled=0 WHERE remote_id='253'").run();
  assert.deepEqual((await detail()).ownerCandidates,[]);
  sqlite.prepare("UPDATE qb_history_aliases SET enabled=1 WHERE remote_id='253'").run();

  sqlite.prepare(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at)
    VALUES(?,'Fixture Admin','fixture admin','admin','hash','salt',1,1)`).run(admin.id);
  const confirm = () => app.handleQuickBooks(new Request(origin+root+'/history/customer-link?environment=production',{
    method:'PUT',headers:{origin},body:JSON.stringify({localId:norfolkId,quickbooksId:'253',ifVersion:1,linkVersion:0,
      connectionVersion:live.version,confirmed:true,realmId:realm,receiptId:'3098',receiptVersion:affected.get('3098').version,receiptOwnershipGroup:true}),
  }),env,'quickbooks/history/customer-link',admin);
  beforeBatch(batch => {
    if (!batch.some(({sql}) => sql.includes('INSERT INTO qb_history_link_versions'))) return;
    beforeBatch(undefined);
    sqlite.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
      txn_date,total_pence,order_total_pence,actor,created_at)
      VALUES('conflict','maple','production',?,'2531','INV-2531','2024-01-10',10800,10800,'fixture',1)`).run(realm);
  });
  await assert.rejects(confirm,{status:409,code:'quickbooks_receipt_owner_changed'});
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM qb_history_links').get().count,0);
  sqlite.exec("DELETE FROM wholesale_invoiced_elsewhere WHERE order_id='conflict'");
  assert.equal((await confirm()).status,200);
  assert.equal((await detail()).accountId,norfolkId);
  assert.equal((await (await read('/3098/ownership')).json()).count,0);
  assert.equal((await (await read('/4200')).json()).receipt.accountId,null);
  for (const [index,label] of [norfolkName,norfolkName+' Ltd',norfolkName+' Limited',norfolkName.toUpperCase()].entries()) {
    const payment = cash(String(4500+index),{ CustomerRef:{ value:'253',name:label } });
    await app.projectPayment(env,live,payment.Id,payment,Date.now());
    const {receipt} = await (await read('/'+payment.Id)).json();
    assert.equal(receipt.accountId,norfolkId);
    assert.equal(receipt.availablePence,13200);
  }
});

test('account financial position withholds the net for unpinned, pending or stale invoices', async t => {
  const {env, sqlite, read} = await fixture(t);
  const live = await app.connection(env,'production'), now = Date.now();
  sqlite.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,
    phase,scan_started_at,covered_through,covered_from) VALUES('production',?,?,?,'cdc',?,?,'2024-01-01')`)
    .run(realm,live.generation,live.version,now - 1000,now);
  sqlite.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
    txn_date,total_pence,order_total_pence,actor,created_at) VALUES('paired-order','maple','production',?,'123','PAIRED-123',
      '2024-01-10',1000,1000,'fixture',?)`).run(realm,now);
  sqlite.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
    txn_date,total_pence,order_total_pence,actor,created_at) VALUES('no-invoice-order','maple','production',?,'none:no-invoice-order',
      'No invoice required','2024-01-10',0,1000,'fixture',?)`).run(realm,now);
  const position = async () => (await read('/account-position/maple')).json();
  let data = await position();
  assert.equal(data.invoices.unconfirmed,1);
  assert.equal(data.illustrativeNetPence,null);
  assert.equal(data.events.some(event => event.reference === 'PAIRED-123'),false);
  sqlite.exec("UPDATE wholesale_invoiced_elsewhere SET remote_customer_id='23' WHERE order_id='paired-order'");
  sqlite.prepare(`INSERT INTO quickbooks_matched_observations(environment,realm_id,remote_id,status,outstanding_pence,read_started_at,
    observed_at,observed_customer_id) VALUES('production',?,'123','unpaid',1000,?,?,'23')`).run(realm,now,now);

  const invoiceId = Number(sqlite.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES('AUTHORED-124','authored-order','maple','ledger-124',?,?,'fixture')`)
    .run(JSON.stringify({invoiceDate:'2024-01-11',totals:{grossPence:2000}}),now).lastInsertRowid);
  const exportId = Number(sqlite.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,
    fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES('production',?,'Fixture QuickBooks','',?,'ledger-124','ledger-124',?,'hash','source','fixture','{}','[]',?,1,'linked','124',?,?)`)
    .run(realm,invoiceId,JSON.stringify({CustomerRef:{value:'23'}}),live.generation,now,now).lastInsertRowid);
  sqlite.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at)
    VALUES(?,'unpaid',2000,0,?,?)`).run(exportId,now,now);
  data = await position();
  assert.equal(data.invoices.unconfirmed,0);
  assert.equal(data.illustrativeNetPence,3000);
  await app.projectPayment(env,live,'990',cash('990',{TotalAmt:10,UnappliedAmt:0,Line:[line(10,'Invoice','124')]}),now);
  data = await position();
  assert.equal(data.events.find(event => event.kind === 'allocation')?.amountPence,1000);

  const pending = sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES(?,'production',?,'Invoice',?,'update',?,?)`);
  pending.run('invoice-123',realm,'123',now,now);
  pending.run('invoice-124',realm,'124',now,now);
  data = await position();
  assert.equal(data.invoices.unconfirmed,2);
  assert.equal(data.invoices.outstandingPence,0);
  assert.equal(data.illustrativeNetPence,null);
  sqlite.exec("UPDATE quickbooks_events SET state='done' WHERE entity='Invoice'; UPDATE quickbooks_observations SET read_started_at=1");
  data = await position();
  assert.equal(data.invoices.unconfirmed,1);
  assert.equal(data.invoices.outstandingPence,1000);
  assert.equal(data.illustrativeNetPence,null);
});

test('account financial position withholds a published credit when QuickBooks subsequently changes the source', async t => {
  const {env, sqlite, read} = await fixture(t);
  const live = await app.connection(env,'production'), now = Date.now();
  sqlite.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,published_at)
    VALUES('ledger-history',?,?,?,1,'2024-01-01','2024-12-31',?,'published',?)`).run(realm,live.generation,live.version,now,now);
  sqlite.prepare("INSERT INTO qb_history_links VALUES(?,?,'maple','23',?)").run(realm,live.generation,now);
  sqlite.exec("UPDATE qb_history_settings SET active_run='ledger-history'");
  sqlite.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,
    phase,scan_started_at,covered_through,covered_from) VALUES('production',?,?,?,'cdc',?,?,'2024-01-01')`)
    .run(realm,live.generation,live.version,now - 1000,now);
  sqlite.exec(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,issue,lines,approved_owner)
    VALUES('ledger-history','CreditMemo','6600','2024-02-05','23','CREDIT-6600',-2000,-2400,'','[]','maple')`);
  const position = async () => (await read('/account-position/maple')).json();
  let data = await position();
  assert.equal(data.events.find(event => event.kind === 'credit')?.amountPence,-2400);
  assert.equal(data.credit.availablePence,0);
  sqlite.exec(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner)
    VALUES('ledger-history','Invoice','6601','2024-02-06','23','PAID-6601',2000,2400,0,'','[]','maple')`);
  assert.equal((await position()).illustrativeNetPence,0);
  sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('ledger-pending','production',?,'Invoice','6601','update',?,?)`).run(realm,now,now);
  data = await position();
  assert.equal(data.invoices.unconfirmed,1);
  assert.equal(data.illustrativeNetPence,null);
  sqlite.prepare(`INSERT INTO qb_history_delta_holds(realm,generation,entity,remote_id,observed_at)
    VALUES(?,?,'CreditMemo','6600',?)`).run(realm,live.generation,now);
  data = await position();
  assert.equal(data.events.some(event => event.reference === 'CREDIT-6600'),false);
  sqlite.exec("DELETE FROM qb_history_delta_holds WHERE remote_id='6600'");
  sqlite.prepare(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending,
    provider_at,provider_present,provider_ref) VALUES(?,?,'CreditMemo','6600','','23','maple',1,?,?,0,?,1,'24')`)
    .run(realm,live.generation,now,now,now);
  data = await position();
  assert.equal(data.events.some(event => event.reference === 'CREDIT-6600'),false);
});

test('Check owner is asked only for receipts with money still unapplied in QuickBooks', async t => {
  // The owner's decision, 14 Dec 2026: old and QuickBooks-only customers' fully applied payments filled the queue.
  const {sqlite,read} = await norfolkFixture(t);
  // No name match either, so nothing links this QuickBooks customer to a wholesale business.
  sqlite.exec(`UPDATE qb_history_runs SET realm='98765';
    UPDATE qb_payment_receipts SET customer_name='' WHERE environment='production' AND payment_id='2530';`);
  const decisions = async () => (await (await read('?status=decision')).json()).count;
  assert.equal((await (await read('/2530')).json()).receipt.reviewKind,null,'fully applied: nothing to decide');
  assert.equal(await decisions(),0);
  sqlite.exec("UPDATE qb_payment_receipts SET status='available',unapplied_pence=800 WHERE environment='production' AND payment_id='2530'");
  assert.equal((await (await read('/2530')).json()).receipt.reviewKind,'decision','money left on it: Check owner');
  assert.equal(await decisions(),1);
});

test('balanced zero-value receipts remain in history without asking for a decision', async t => {
  const {env,sqlite,read} = await fixture(t);
  const live = await app.connection(env,'production'), now = Date.now();
  const payment = cash('1493',{TotalAmt:0,UnappliedAmt:0,TxnDate:'2019-06-30',PaymentRefNum:'ZERO-FIXTURE'});
  await app.projectPayment(env,live,payment.Id,payment,now);
  const detail = async (id = payment.Id) => (await (await read('/'+id)).json()).receipt;
  const register = async (filter = '') => (await (await read(filter)).json());
  const receipt = await detail();
  const decisions = await register('?status=decision');
  t.diagnostic(JSON.stringify({status:receipt.status,effect:receipt.effect,reason:receipt.reason,decisionCount:decisions.count}));
  assert.deepEqual([receipt.status,receipt.effect,receipt.reviewKind,receipt.reason,receipt.needsReview], ['recorded','noncash',null,'',false]);
  assert.deepEqual([receipt.totalPence,receipt.availablePence,receipt.reservedPence], [0,0,0]);
  assert.equal(decisions.count,0);
  for (const filter of ['decision','review','ownership','applied','available']) assert.equal((await register('?status='+filter)).count,0);

  const withLink = {...payment,Id:'1494',Line:[line(0,'Invoice','51')]};
  await app.projectPayment(env,live,withLink.Id,withLink,now);
  const legacyReason = 'Check how this zero-value payment affects the account.';
  sqlite.prepare("UPDATE qb_payment_receipts SET status='review',reason=? WHERE payment_id='1494'").run(legacyReason);
  const old = await detail('1494');
  assert.equal(old.status,'recorded');
  assert.equal(old.reason,'');
  assert.deepEqual(old.allocations.map(row => [row.type,row.id,row.amountPence]),[['Invoice','51',0]]);
  assert.equal((await register()).summary.reviewCount,0);
  assert.equal((await register()).summary.receivedPence,0);
  assert.equal((await register('?status=decision&q=ZERO-FIXTURE')).count,0);
  const csv = await (await read('/export.csv')).text();
  assert.match(csv, /"noncash","recorded","0","0","0","0","0"/);
  assert.doesNotMatch(csv, /Check how this zero-value payment affects the account|Needs your decision/);
  const account = await (await read('/account-position/maple')).json();
  assert.equal(account.credit.reviewCount,0);
  assert.deepEqual(account.events.map(row => [row.kind,row.paymentId,row.amountPence]).sort(), [
    ['adjustment','1493',null],['adjustment','1494',null],
  ]);
  const oldRow = sqlite.prepare("SELECT status,reason FROM qb_payment_receipts WHERE payment_id='1494'").get();
  assert.deepEqual({...oldRow}, {status:'review',reason:legacyReason}, 'a register read does not rewrite saved provider history');

  const evidenceHold = sqlite.prepare(`SELECT (${app.paymentEvidenceHold('e')}) AS held
    FROM (SELECT 'production' AS environment,? AS realm_id,'51' AS remote_id,1 AS id) e`);
  assert.equal(evidenceHold.get(live.realm_id).held,0);
  // Re-reading the same provider revision uses the new classification and retains its confirmed zero link.
  await app.projectPayment(env,live,withLink.Id,withLink,now);
  assert.equal((await detail('1494')).status,'recorded');
  assert.equal((await detail('1494')).allocations[0].amountPence,0);
  assert.equal(evidenceHold.get(live.realm_id).held,0);
  await app.projectPayment(env,live,withLink.Id,{...withLink,Line:[]},now+2000);
  assert.equal((await detail('1494')).status,'recorded');
  assert.equal((await detail('1494')).allocations[0].amountPence,0,'an omitted zero line stays available in history');
  sqlite.exec("UPDATE qb_payment_receipts SET connection_generation='previous-generation' WHERE payment_id='1494'");
  assert.equal((await detail('1494')).reviewKind,'refresh');
  assert.equal(evidenceHold.get(live.realm_id).held,1);
  sqlite.prepare("UPDATE qb_payment_receipts SET connection_generation=? WHERE payment_id='1494'").run(live.generation);
  assert.equal(evidenceHold.get(live.realm_id).held,0);

  sqlite.prepare("INSERT INTO qb_payment_evidence_holds VALUES('production',?,'1494','23',1,1,?,'fixture')").run(live.realm_id,now);
  assert.equal((await detail('1494')).status,'held');
  assert.equal(evidenceHold.get(live.realm_id).held,1);
  sqlite.exec("UPDATE qb_payment_evidence_holds SET active=0 WHERE payment_id='1494'");
  sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('pending-zero','production',?,'Payment','1494','update',?,?)`).run(live.realm_id,now+5000,now+5000);
  const pending = await detail('1494');
  assert.equal(pending.reviewKind,'refresh');
  assert.equal(evidenceHold.get(live.realm_id).held,1);
  sqlite.exec("DELETE FROM quickbooks_events WHERE event_key='pending-zero'");
  assert.equal((await detail('1494')).status,'recorded');

  sqlite.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,
    customer_id,currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    VALUES('held-zero','production',?,'1494','fixture-order','maple','23','GBP',600,600,'reserved',1,1,'fixture','[]')`).run(live.realm_id);
  const held = await detail('1494');
  assert.equal(held.reviewKind,'decision');
  assert.equal(held.availablePence,0);
  assert.equal(held.reservedPence,600);
  assert.match(held.reason,/allocation check found a difference/);
  assert.equal(evidenceHold.get(live.realm_id).held,1);
  assert.deepEqual((await register('?status=decision')).receipts.map(row => row.paymentId),['1494']);
  assert.equal((await register()).summary.heldPence,600);
  const health = await register('/health');
  assert.deepEqual(health.health.allocation,{count:1,firstId:'1494'});
  assert.equal(health.health.receiptVerified,0);
});

test('a zero-value response without previously recorded links retains the links for review', async t => {
  const {env,sqlite,read} = await fixture(t);
  const live = await app.connection(env,'production'), now = Date.now();
  const original = cash('1493',{UnappliedAmt:0,Line:[line(132,'Invoice','51')]});
  await app.projectPayment(env,live,original.Id,original,now);
  const zero = cash('1493',{TotalAmt:0,UnappliedAmt:0,SyncToken:'1'});
  await app.projectPayment(env,live,zero.Id,zero,now+1000);
  const detail = async () => (await (await read('/1493')).json()).receipt;
  const current = await detail();
  assert.equal(current.reviewKind,'decision');
  assert.equal(current.availablePence,0);
  assert.match(current.reason,/without confirming its previously recorded allocations/);
  assert.deepEqual(current.allocations.map(row => [row.id,row.amountPence,row.status]),[
    ['51',13200,'Last recorded in QuickBooks'],
  ]);

  sqlite.prepare("UPDATE qb_payment_receipts SET reason=? WHERE payment_id='1493'")
    .run('Check how this zero-value payment affects the account.');
  const old = await detail();
  assert.equal(old.reviewKind,'decision','the legacy marker cannot clear a retained positive allocation');
  assert.equal(old.allocations[0].amountPence,13200);
  assert.match(old.reason,/without confirming its previously recorded allocations/);
  const account = await (await read('/account-position/maple')).json();
  assert.equal(account.credit.reviewCount,1);
  assert.ok(account.events.some(row => row.kind==='adjustment' && row.paymentId==='1493' && row.amountPence===null));
  assert.ok(!account.events.some(row => row.kind==='allocation' && row.paymentId==='1493'));

  const zeroLine = {...zero,SyncToken:'2',Line:[line(0,'Invoice','51')]};
  await app.projectPayment(env,live,zeroLine.Id,zeroLine,now+2000);
  const changed = await detail();
  assert.equal(changed.reviewKind,'decision');
  assert.equal(changed.allocations[0].amountPence,13200,'a zero line cannot overwrite a prior substantive allocation');
  assert.equal(changed.allocations[0].status,'Last recorded in QuickBooks');
});

test('register searches legal and saved trading names without changing allocations or ownership', async t => {
  const {read,sqlite,live,env}=await norfolkFixture(t);
  await app.projectPayment(env,live,'88',cash(),Date.now());
  sqlite.exec(`UPDATE qb_history_identities SET company_name='County Sports Ltd' WHERE remote_id='253';
    UPDATE wholesale_preview SET data=json_set(data,'$.quickbooksName','Riverbank Bakery') WHERE id='maple';`);
  const search=async q=>(await (await read('?q='+encodeURIComponent(q))).json()).receipts;
  const before=await search('2530');
  assert.equal(before.length,1);
  assert.deepEqual(await search('County Sports'),before);
  assert.deepEqual((await search('Riverbank Bakery')).map(row=>row.accountId),['maple']);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM qb_history_links").get().n,0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM qb_history_aliases").get().n,0);
  sqlite.prepare("INSERT INTO qb_history_aliases VALUES(?,?,'23','maple',1,'reviewed','Mill House','','1','fixture')")
    .run(realm,live.generation);
  assert.deepEqual((await search('Mill House')).map(row=>row.accountId),['maple']);
  sqlite.exec("UPDATE qb_history_aliases SET enabled=0 WHERE remote_id='23'");
  assert.deepEqual(await search('Mill House'),[]);
  sqlite.exec('UPDATE qb_history_directory SET complete=0');
  assert.deepEqual(await search('County Sports'),[]);
});
