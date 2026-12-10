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
`}, bundle:true, platform:'node', format:'esm', write:false});
const app = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const origin = 'http://127.0.0.1', root = '/api/admin/wholesale/quickbooks', realm = '1234567890', secret = 'fixture-receipt-webhook-secret';
const admin = { role:'admin', id:'admin-fixture' };
const clock = () => new Date().toISOString();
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
  const db = remoteDatabase('0'.repeat(32), '00000000-0000-0000-0000-000000000000', 'fixture-token', async (_url, request) => {
    const { batch } = JSON.parse(request.body);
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
  return {env,sqlite,provider,req,read,deliver,connect};
}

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
  assert.match(outstandingCheck.reason,/outcome of the payment application needs confirmation/);
  assert.equal((await records('/31')).receipt.reservations[0].status,'uncertain');

  await project(cash('33',{CustomerRef:{value:'63',name:'Renamed shop customer'}}));
  const now = Date.now();
  sqlite.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    VALUES('pending-shop','production',?,'Payment','33','update',?,?)`).run(realm,now+10000,now+10000);
  const pending = (await records('?status=review')).receipts.find(row => row.paymentId==='33');
  assert.equal(pending.internalShop,true);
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
  assert.deepEqual(page.summary,{count:1,receivedPence:13200,reservedPence:0,heldPence:0,availablePence:13200,reviewCount:0});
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

test('older unapplied receipts backfill; CDC advances only after point reads and voids retain their allocation history', async t => {
  const { env, sqlite, provider, req, read, deliver } = await fixture(t);
  const company = await app.connection(env,'production'), receipts = provider.state.payments.production;
  receipts.set('88',cash('88',{ MetaData:{CreateTime:'2024-01-10T08:00:00Z',LastUpdatedTime:'2024-01-10T08:00:00Z'} }));
  const poll = async () => {
    sqlite.exec('UPDATE qb_payment_sync SET next_at=0');
    return app.runPaymentReceiptSync(req,env,company);
  };
  await poll(); // count the company inventory
  const snapshot = await poll();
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
  await poll(); // verify inventory count
  await poll(); // sweep absent records
  const correction = cash('88',{SyncToken:'1',UnappliedAmt:32,Line:[line(100,'Invoice','51')]});
  receipts.set('88',correction);
  const cdc = await poll();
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
  const company = await app.connection(env,'production');
  provider.state.payments.production.set('88',cash('88',{UnappliedAmt:32,Line:[line(100,'Invoice','51')]}));
  await deliver(event('known-allocation','88','created'));
  const hold = sqlite.prepare(`SELECT (${app.paymentEvidenceHold('e')}) AS held
    FROM (SELECT ? AS environment, ? AS realm_id, ? AS remote_id, 1 AS id) e`);
  assert.equal(hold.get('production',realm,'51').held,0);
  await app.runPaymentReceiptSync(req,env,company);
  sqlite.exec('UPDATE qb_payment_sync SET next_at=0');
  const page = await app.runPaymentReceiptSync(req,env,company);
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
  assert.equal(review.availablePence,0);
});
