import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {startServer,SETUP_CODE} from './harness.mjs';
import {startQuickBooksProvider,quickBooksVars} from './quickbooks-provider.mjs';
let srv,provider,ADMIN,OTHER,STAFF,BUYER,customer,first,template;
const root='/api/admin/wholesale/quickbooks';
const cookieOf=r=>(r.headers.getSetCookie().find(v=>/^sf(?:bb|_wholesale)_session=[\w-]/.test(v))||'').split(';')[0];
async function call(method,path,body,cookie=ADMIN,environment='sandbox'){
 const url=srv.base+path+(path.startsWith(root)?(path.includes('?')?'&':'?')+'environment='+environment:'');
 const res=await fetch(url,{method,redirect:'manual',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)}),text=await res.text();let data;try{data=JSON.parse(text);}catch{}
 return{status:res.status,body:data,text,cookie:cookieOf(res)};
}
async function ok(method,path,body,cookie=ADMIN,environment='sandbox'){const r=await call(method,path,body,cookie,environment);assert.ok(r.status>=200&&r.status<400,path+': '+r.text);return r;}
async function state(environment='sandbox'){return(await ok('GET',root+'/status',undefined,ADMIN,environment)).body;}
async function connect(environment='sandbox'){
 const old=await state(environment);if(['connected','pending'].includes(old.connection.status))await ok('POST',root+'/disconnect',{ifVersion:old.connection.version},ADMIN,environment);
 const started=(await ok('POST',root+'/connect',{},ADMIN,environment)).body,nonce=new URL(started.authorizeUrl).searchParams.get('state');
 await ok('GET',root+'/callback?code=test-code&realmId=1234567890&state='+nonce,undefined,ADMIN,environment);const pending=await state(environment);
 await ok('POST',root+'/confirm',{ifVersion:pending.connection.version,vatNumber:'GB123456789',confirmed:true},ADMIN,environment);
 const mappings=(await ok('GET',root+'/mappings',undefined,ADMIN,environment)).body;
 await ok('PUT',root+'/mappings',{ifVersion:mappings.version,connectionVersion:(await state(environment)).connection.version,customer:{localId:customer.id,quickbooksId:'3'},coffeeItemId:'50',deliveryItemId:'51',taxMappings:[{rateId:'standard',basisPoints:2000,taxCodeId:'3'},{rateId:'zero',basisPoints:0,taxCodeId:'4'},{rateId:'exempt',basisPoints:0,taxCodeId:'5'}],term:{localId:'net-30',quickbooksId:'30'},reviewed:true},ADMIN,environment);
 // This suite observes every provider call for export and webhook authorization.
 // Start each connected company with a completed receipt poll and a future due time.
 // The QuickBooks app settings suite exercises the real scheduled receipt alarms.
 const now=Date.now();
 const [receiptCursor]=await srv.sqlAsync(`INSERT OR REPLACE INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,
   phase,scan_started_at,snapshot_count,covered_through,last_success_at,next_at)
   SELECT environment,realm_id,generation,version,'cdc',${now},0,${now},${now},${now+86_400_000}
   FROM quickbooks_connections WHERE environment='${environment}' AND status='connected' RETURNING environment`);
 assert.equal(receiptCursor?.environment,environment);
}
async function issued({basis='inclusive',quantity=2,rate='standard',delivery=0,pack='kilo',fulfilment='Roastery collection',reference=''}={}){
 const old=(await ok('GET','/api/admin/wholesale/invoice-settings')).body;
 const saved=(await ok('PUT','/api/admin/wholesale/invoice-settings',{ifVersion:old.version,seller:{legalName:'Example Merchant Ltd',address:'Test merchant address',vatNumber:'GB123456789',companyNumber:'',email:'',phone:''},priceBasis:basis,vatRates:[{id:'standard',label:'Standard',basisPoints:2000},{id:'zero',label:'Zero rated',basisPoints:0},{id:'exempt',label:'Exempt',basisPoints:0}],defaultCoffeeRateId:rate,deliveryRateId:'standard',invoicePrefix:'QB-',firstInvoiceNumber:1,paymentInstructions:'Test bank instructions',confirmed:true})).body;
 const profile=(await ok('GET','/api/wholesale/session',undefined,BUYER)).body.customer;
 const order=(await ok('POST','/api/wholesale/orders',{requestId:crypto.randomUUID(),customerVersion:profile.version,delivery:fulfilment,reference,lines:[{productId:'brazil',pack,grind:'beans',quantity,price:pack==='quarter'?500:1800}]},BUYER)).body.order;
 return(await ok('POST',`/api/admin/wholesale/orders/${order.id}/invoice`,{orderVersion:order.version,settingsVersion:saved.version,invoiceDate:'2026-11-10',supplyDate:'2026-11-09',deliveryCharge:{pence:delivery,description:'Delivery',vatRateId:'standard'}})).body.invoice;
}
async function review(invoice,environment='sandbox'){return(await ok('GET',root+`/invoices/${invoice.id}/preview`,undefined,ADMIN,environment)).body;}
async function send(invoice,environment='sandbox',extra={}){const reviewed=await review(invoice,environment);assert.notEqual(reviewed.preview.state,'blocked',JSON.stringify(reviewed.preview));const sent=await call('POST',root+`/invoices/${invoice.id}/export`,{fingerprint:reviewed.preview.fingerprint,connectionVersion:reviewed.connectionVersion,mappingVersion:reviewed.mappingVersion,modeVersion:reviewed.modeVersion,reviewed:true,...extra},ADMIN,environment);if(sent.status===200||sent.status===202)await ok('POST',root+'/exports/'+sent.body.export.id+'/process',{},ADMIN,environment);return sent;}
async function settled(id,environment='sandbox',states=['linked','review','paused','uncertain']){
 let last;for(let attempt=0;attempt<200;attempt++){last=(await ok('GET',root+'/exports/'+id,undefined,ADMIN,environment)).body.export;if(states.includes(last.state))return last;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Export did not settle: '+JSON.stringify(last));
}
async function retry(saved,environment='sandbox'){await ok('POST',root+`/exports/${saved.id}/retry`,{ifVersion:saved.version,modeVersion:(await state(environment)).modeVersion,reviewed:true},ADMIN,environment);await ok('POST',root+'/exports/'+saved.id+'/process',{},ADMIN,environment);return settled(saved.id,environment);}
const posts=(environment='sandbox')=>provider.state.calls.filter(c=>c.method==='POST'&&c.path.endsWith('/invoice')&&c.path.startsWith('/'+environment+'/'));
const assertNoProviderCalls=(since,message)=>assert.deepEqual(provider.state.calls.slice(since).map(({method,path})=>({method,path})),[],message);
before(async()=>{
 provider=await startQuickBooksProvider();srv=await startServer({scheduled:true,writeLimit:5000,vars:({base})=>({...quickBooksVars(provider.origin),QUICKBOOKS_SANDBOX_WEBHOOK_TOKEN:'sandbox-verifier-secret-for-tests',QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN:'production-verifier-secret-for-tests',QUICKBOOKS_REDIRECT_URI:base+root+'/callback',RESEND_API_KEY:'fixture-resend-key',RESEND_API_URL:provider.origin+'/resend'})});
 ADMIN=(await ok('POST','/api/auth/setup',{name:'Integration Owner',username:'owner',password:'owner-password',code:SETUP_CODE},null)).cookie;
 for(const [role,username]of [['admin','other'],['staff','staff']]){await ok('POST','/api/admin/users',{name:username,username,role,password:'temporary-password'});const r=await ok('POST','/api/auth/change',{username,password:'temporary-password',newPassword:username+'-password'},null);if(role==='admin')OTHER=r.cookie;else STAFF=r.cookie;}
 customer=(await ok('POST','/api/admin/wholesale/customers',{business:'Export Cafe',email:'orders@cafe.example',accountsEmail:'billing@cafe.example',address:'1 Test Road',postcode:'NR1 1AA',status:'Active',paymentTerms:'net-30'})).body.customer;
 const account=(await ok('POST',`/api/admin/wholesale/customers/${customer.id}/account`,{username:'export.buyer'})).body;
 BUYER=(await ok('POST','/api/wholesale/auth/change-password',{username:'export.buyer',password:account.temporaryPassword,newPassword:'buyer-password'},null)).cookie;await connect();
});
after(async()=>{await srv?.stop();await provider?.stop();});
test('Exports and environment controls require a current admin; production stays gated until testing is complete',async()=>{
 const before=provider.state.calls.length;
 for(const cookie of [null,STAFF,BUYER])for(const [method,path,body]of [['PUT','/mode',{}],['POST','/approve-live',{}],['POST','/invoices/1/export',{}],['POST','/exports/1/retry',{}],['POST','/exports/1/process',{}],['POST','/exports/1/link-existing',{}],['POST','/exports/1/refresh',{}],['GET','/exports']])assert.ok([401,403].includes((await call(method,root+path,body,cookie)).status));
 assertNoProviderCalls(before,'denied export and environment controls do not contact QuickBooks');const s=await state();assert.equal(s.activeEnvironment,'sandbox');assert.equal((await call('PUT',root+'/mode',{ifVersion:s.modeVersion,environment:'production',reviewed:true})).status,409);
});
test('Sandbox export preserves prices, VAT, terms, supply dates, addresses and source identity without customer payment changes',async()=>{
 first=await issued();const sent=await send(first);assert.equal(sent.status,202,sent.text);const saved=await settled(sent.body.export.id);assert.equal(saved.state,'linked',JSON.stringify(saved));assert.equal(saved.observation.status,'unpaid');
 const posted=posts().at(-1),payload=JSON.parse(posted.body);template=structuredClone(provider.state.invoices.sandbox.get(saved.remoteId));
 assert.equal(payload.AllowOnlinePayment,true);assert.equal(payload.AllowOnlineCreditCardPayment,true);assert.equal(payload.DocNumber,first.number);assert.equal(payload.GlobalTaxCalculation,'TaxInclusive');assert.equal(payload.Line[0].Amount,30);assert.equal(payload.Line[0].SalesItemLineDetail.TaxInclusiveAmt,36);assert.equal(payload.TxnTaxDetail.TotalTax,6);assert.equal(payload.DueDate,'2026-12-10');assert.equal(payload.Line[0].SalesItemLineDetail.ServiceDate,'2026-11-09');assert.equal(payload.SalesTermRef.value,'30');assert.match(payload.PrivateNote,/Test bank instructions/);assert.ok(!posted.body.includes('Integration Owner'));assert.ok(!posted.body.includes('issuedBy'));
 const customerInvoice=(await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice;assert.equal(customerInvoice.payment.paid,false);assert.equal(customerInvoice.accounting,undefined);
});
test('The current quarter-bag price and saved delivery charge retain exact VAT pence on export',async()=>{
 const invoice=await issued({pack:'quarter',quantity:1,delivery:744,fulfilment:'Delivery'}),sent=await send(invoice),saved=await settled(sent.body.export.id);assert.equal(saved.state,'linked',JSON.stringify(saved));
 const payload=JSON.parse(posts().at(-1).body);assert.equal(payload.Line.length,2);assert.equal(payload.Line[0].Amount,4.17);assert.equal(payload.Line[0].SalesItemLineDetail.TaxInclusiveAmt,5);assert.equal(payload.Line[1].Amount,6.2);assert.equal(payload.Line[1].SalesItemLineDetail.TaxInclusiveAmt,7.44);assert.equal(payload.Line[1].SalesItemLineDetail.ItemRef.value,'51');assert.equal(payload.TxnTaxDetail.TotalTax,2.07);assert.equal(invoice.totals.grossPence,1244);
});
test('Concurrent sends and exact retries recover one durable operation and one remote invoice',async()=>{
 const invoice=await issued(),r=await review(invoice),body={fingerprint:r.preview.fingerprint,connectionVersion:r.connectionVersion,mappingVersion:r.mappingVersion,modeVersion:r.modeVersion,reviewed:true},before=posts().length;
 const responses=await Promise.all(Array.from({length:6},()=>call('POST',root+`/invoices/${invoice.id}/export`,body)));assert.ok(responses.every(r=>[200,202].includes(r.status)),responses.map(r=>r.text).join('\n'));assert.equal(new Set(responses.map(r=>r.body.export.id)).size,1);
 await Promise.all(responses.map(response=>ok('POST',root+'/exports/'+response.body.export.id+'/process',{})));const saved=await settled(responses[0].body.export.id);assert.equal(saved.state,'linked',JSON.stringify(saved));assert.equal(posts().length-before,1);const again=await call('POST',root+`/invoices/${invoice.id}/export`,body);assert.equal(again.body.export.id,saved.id);assert.equal(posts().length-before,1);
});
test('Manual export queueing requires the initiating Admin session until the job is saved',async()=>{
 const invoice=await issued(),reviewed=await review(invoice),before=posts().length;
 const path=root+`/invoices/${invoice.id}/export`;
 const body={fingerprint:reviewed.preview.fingerprint,connectionVersion:reviewed.connectionVersion,mappingVersion:reviewed.mappingVersion,modeVersion:reviewed.modeVersion,reviewed:true};
 const signIn=()=>ok('POST','/api/auth/login',{username:'other',password:'other-password'},null);
 const {cookie:reviewer}=await signIn();
 const {promise:wait,resolve:release}=Promise.withResolvers();
 provider.state.readGate={path:'/preferences',wait,once:true};
 const sending=call('POST',path,body,reviewer);
 try{
  for(let i=0;i<200&&provider.state.readGate;i++)await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(provider.state.readGate,null,'the local company check is in progress');
  await ok('POST','/api/auth/logout',{},reviewer);
  release();
  const response=await sending;
  assert.equal(response.status,401,response.text);
  assert.equal(response.body.code,'unauthenticated');
  assert.deepEqual((await ok('GET',root+`/exports?invoiceId=${invoice.id}`)).body.exports,[]);
  assert.equal(posts().length,before);
 }finally{release();provider.state.readGate=null;await sending.catch(()=>{});}

 const {cookie:replacement}=await signIn();
 const sent=await ok('POST',path,body,replacement);
 await ok('POST','/api/auth/logout',{},replacement);
 await ok('POST',root+`/exports/${sent.body.export.id}/process`,{});
 const saved=await settled(sent.body.export.id);
 assert.equal(saved.state,'linked',JSON.stringify(saved));
 assert.equal(posts().length,before+1);
});
test('An accepted invoice with a lost response is recovered by its original number and request marker',async()=>{
 const invoice=await issued();provider.state.dropCreateResponse=true;const before=provider.state.invoices.sandbox.size,sent=await send(invoice),uncertain=await settled(sent.body.export.id);provider.state.dropCreateResponse=false;
 assert.equal(uncertain.state,'uncertain',JSON.stringify(uncertain));assert.equal(provider.state.invoices.sandbox.size,before+1);const callsBefore=posts().length,saved=await retry(uncertain);assert.equal(saved.state,'linked',JSON.stringify(saved));assert.equal(posts().length,callsBefore);assert.equal(provider.state.invoices.sandbox.size,before+1);
});
test('Rate-limit retries preserve the exact frozen body and request ID across local paid metadata changes',async()=>{
 const invoice=await issued();provider.state.rateLimitNext=true;const sent=await send(invoice),pending=await settled(sent.body.export.id);assert.equal(pending.state,'uncertain');const original=posts().at(-1);
 await ok('PATCH',`/api/admin/wholesale/invoices/${invoice.id}/payment`,{ifVersion:invoice.payment.version,paid:true,reference:'Test paid locally'});const saved=await retry(pending);assert.equal(saved.state,'linked',JSON.stringify(saved));const retried=posts().at(-1);assert.equal(retried.body,original.body);assert.equal(new URLSearchParams(retried.query).get('requestid'),new URLSearchParams(original.query).get('requestid'));
});
test('a refused invoice write only runs again through its original durable export',async()=>{
 const invoice=await issued(),before=posts().length,refreshes=provider.state.refreshes;
 const invoices=provider.state.invoices.sandbox.size;
 provider.state.rejectNextInvoiceToken=true;
 const sent=await send(invoice),pending=await settled(sent.body.export.id);
 assert.equal(pending.state,'uncertain',JSON.stringify(pending));
 assert.equal(posts().length,before+1);
 assert.equal(provider.state.invoices.sandbox.size,invoices);
 assert.equal(provider.state.refreshes,refreshes+1);
 assert.equal((await state()).connection.status,'connected');
 const saved=await retry(pending);
 assert.equal(saved.state,'linked');
 assert.equal(posts().length,before+2);
 assert.equal(posts()[before].query,posts()[before+1].query);
 assert.equal(provider.state.invoices.sandbox.size,invoices+1);
});
test('Remote financial differences enter review without another create or false sandbox evidence',async()=>{
 const invoice=await issued({basis:'exclusive'});provider.state.createTransform=remote=>{remote.TotalAmt+=0.01;remote.Balance=remote.TotalAmt;};const sent=await send(invoice),saved=await settled(sent.body.export.id);provider.state.createTransform=null;
 assert.equal(saved.state,'review');assert.match(saved.lastError,/amounts differ/);assert.ok(saved.remoteId);const before=posts().length,retried=await retry(saved);assert.equal(retried.state,'review');assert.equal(posts().length,before);assert.equal(srv.readSql('SELECT sandbox_eligible FROM quickbooks_exports WHERE id='+saved.id)[0].sandbox_eligible,0);
});
test('An existing manual invoice requires explicit matching adoption and is never recreated',async()=>{
 const invoice=await issued(),manual=structuredClone(template);manual.Id='5000';manual.DocNumber=invoice.number;manual.PrivateNote='Existing bookkeeping entry';provider.state.invoices.sandbox.set(manual.Id,manual);
 const before=posts().length,sent=await send(invoice),saved=await settled(sent.body.export.id);assert.equal(saved.state,'review',JSON.stringify(saved));assert.equal(saved.remoteId,'5000');assert.equal(posts().length,before);
 const linked=await ok('POST',root+`/exports/${saved.id}/link-existing`,{ifVersion:saved.version,remoteId:'5000',modeVersion:(await state()).modeVersion,reviewed:true});assert.equal(linked.body.export.state,'linked');assert.equal(linked.body.export.createdRemote,false);assert.equal(posts().length,before);
});

test('A different customer’s QuickBooks invoice holds the export and retry preserves our original number',async()=>{
 const invoice=await issued(),clash=structuredClone(template);
 Object.assign(clash,{Id:'5100',DocNumber:invoice.number,CustomerRef:{value:'99',name:'Other Ledger Customer'},TotalAmt:4174.43,TxnDate:'2026-11-09',PrivateNote:'Private QuickBooks bookkeeping entry'});
 provider.state.invoices.sandbox.set(clash.Id,clash);
 const prior=structuredClone(clash),before=posts().length,sent=await send(invoice),saved=await settled(sent.body.export.id);
 assert.equal(saved.state,'review',JSON.stringify(saved));
 assert.equal(saved.numberConflict,true);
 assert.ok(!saved.remoteId,'the other customer’s invoice is not an adoption candidate');
 assert.equal(saved.number,invoice.number);
 assert.match(saved.lastError,/Number taken:/);
 for(const detail of [invoice.number,'Other Ledger Customer','Export Cafe','£4,174.43','9 Nov'])assert.ok(saved.lastError.includes(detail),saved.lastError);
 assert.doesNotMatch(saved.lastError,/Change that invoice's number|next usual number|Private QuickBooks bookkeeping entry/);
 const buyerCopy=await ok('GET','/api/wholesale/invoices/'+invoice.id,undefined,BUYER);
 assert.equal(buyerCopy.body.invoice.number,invoice.number);
 assert.doesNotMatch(buyerCopy.text,/Other Ledger Customer|4,174\.43|Private QuickBooks bookkeeping entry/);
 const stillHeld=await retry(saved);
 assert.equal(stillHeld.state,'review');
 assert.equal(posts().length,before);
 assert.deepEqual(provider.state.invoices.sandbox.get(clash.Id),prior);

 // A separately reconciled QuickBooks ledger now leaves the original number free.
 clash.DocNumber='10239';clash.SyncToken='1';
 const reconciled=structuredClone(clash),done=await retry(stillHeld);
 assert.equal(done.state,'linked',JSON.stringify(done));
 assert.notEqual(done.remoteId,clash.Id);
 assert.equal(posts().length,before+1);
 assert.equal(JSON.parse(posts().at(-1).body).DocNumber,invoice.number);
 assert.equal(provider.state.invoices.sandbox.get(done.remoteId).DocNumber,invoice.number);
 assert.deepEqual(provider.state.invoices.sandbox.get(clash.Id),reconciled,'the previously conflicting invoice is left alone');
});
test('A customer or coffee linked by another order while this one is sending does not stop it',async()=>{
 const invoice=await issued(),before=posts().length,reviewed=await review(invoice);let release;
 // The first preferences read is the queueing check; pause on the second, just before the invoice is written.
 provider.state.readGate={path:'/preferences',skip:1,wait:new Promise(resolve=>{release=resolve;}),once:true};
 try{
  const sent=await call('POST',root+`/invoices/${invoice.id}/export`,{fingerprint:reviewed.preview.fingerprint,connectionVersion:reviewed.connectionVersion,mappingVersion:reviewed.mappingVersion,modeVersion:reviewed.modeVersion,reviewed:true});assert.ok([200,202].includes(sent.status),sent.text);
  const processing=call('POST',root+'/exports/'+sent.body.export.id+'/process',{});
  for(let i=0;i<400&&provider.state.readGate;i++)await new Promise(resolve=>setTimeout(resolve,25));assert.equal(provider.state.readGate,null,'paused before sending');
  // Automatic invoicing linking another order's customer saves the same references with a new version.
  await srv.sqlAsync("UPDATE quickbooks_environment_mappings SET version=version+1 WHERE environment='sandbox'");
  release();await processing;
  const saved=await settled(sent.body.export.id);assert.equal(saved.state,'linked',JSON.stringify(saved));assert.equal(posts().length,before+1);
 }finally{release?.();provider.state.readGate=null;}
});
test('Sandbox payment evidence and explicit company review are required before Live can be activated',async()=>{
 const sandboxBefore=await state();await connect('production');assert.equal((await state()).connection.version,sandboxBefore.connection.version,'Live OAuth must not replace Sandbox credentials');
 const firstExport=(await ok('GET',root+'/exports?invoiceId='+first.id)).body.exports[0];
 provider.state.pay('sandbox',firstExport.remoteId,18);let refreshed=await ok('POST',root+`/exports/${firstExport.id}/refresh`,{});assert.equal(refreshed.body.export.observation.status,'part-paid');assert.equal(refreshed.body.export.observation.outstanding_pence,1800);
 provider.state.pay('sandbox',firstExport.remoteId,0);refreshed=await ok('POST',root+`/exports/${firstExport.id}/refresh`,{});assert.equal(refreshed.body.export.observation.status,'paid');
 const local=(await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice;assert.equal(local.payment.paid,false);assert.equal(local.accounting,undefined,'Sandbox payment data never changes customer invoices');
 const ready=(await ok('GET',root+'/readiness')).body;assert.ok(ready.checks.every(c=>c.ok),JSON.stringify(ready));assert.equal(ready.ready,false);
 const body={ifVersion:ready.modeVersion,connectionVersion:ready.connectionVersion,fingerprint:ready.fingerprint,reviewed:true,attestations:{company:true,vat:true,rounding:true,payments:true,fees:true}};
 assert.equal((await call('POST',root+'/approve-live',{...body,attestations:{}})).status,400);assert.equal((await call('POST',root+'/approve-live',{...body,fingerprint:'stale'})).status,409);
 const approved=(await ok('POST',root+'/approve-live',body)).body;assert.equal(approved.ready,true);assert.equal((await state()).activeEnvironment,'sandbox');
 await ok('PUT',root+'/mode',{ifVersion:approved.modeVersion,environment:'production',reviewed:true});assert.equal((await state('production')).activeEnvironment,'production');assert.equal((await state('production')).capabilities.invoiceExport,true);assert.equal((await state()).capabilities.invoiceExport,false);
});
test('Live exports and payment balances are environment scoped, customer owned and financially immutable',async()=>{
 const before=srv.readSql('SELECT data,paid FROM wholesale_invoices WHERE seq='+first.id)[0],sent=await send(first,'production');assert.equal(sent.status,202,sent.text);const saved=await settled(sent.body.export.id,'production');assert.equal(saved.state,'linked',JSON.stringify(saved));assert.equal(saved.remoteId,'1000','same remote IDs may exist in different environments');
 const sandbox=(await ok('GET',root+'/exports?invoiceId='+first.id)).body.exports[0];assert.notEqual(sandbox.id,saved.id);assert.notEqual(srv.readSql('SELECT request_id FROM quickbooks_exports WHERE id='+sandbox.id)[0].request_id,srv.readSql('SELECT request_id FROM quickbooks_exports WHERE id='+saved.id)[0].request_id);
 const pdfBefore=Buffer.from(await(await fetch(srv.base+`/api/wholesale/invoices/${first.id}/pdf`,{headers:{cookie:BUYER}})).arrayBuffer());
 provider.state.pay('production',saved.remoteId,18);await ok('POST',root+`/exports/${saved.id}/refresh`,{},ADMIN,'production');let own=(await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice;
 assert.equal(own.payment.status,'part-paid');assert.equal(own.payment.outstandingPence,1800);assert.equal(own.payment.paidPence,1800);assert.equal(own.payment.source,'quickbooks');for(const key of ['exportId','reason'])assert.equal(own.accounting[key],undefined);
 const second=(await ok('POST','/api/admin/wholesale/customers',{business:'Other Export Cafe',address:'Another test address',postcode:'NR2 1AA',status:'Active'})).body.customer,account=(await ok('POST',`/api/admin/wholesale/customers/${second.id}/account`,{username:'other.buyer'})).body;
 const buyer=(await ok('POST','/api/wholesale/auth/change-password',{username:'other.buyer',password:account.temporaryPassword,newPassword:'other-buyer-password'},null)).cookie;
 assert.equal((await call('GET','/api/wholesale/invoices/'+first.id,undefined,buyer)).status,404);const others=(await ok('GET','/api/wholesale/invoices',undefined,buyer)).body;assert.equal(others.count,0);assert.equal(others.summary.outstandingPence,0);
 provider.state.pay('production',saved.remoteId,0);await ok('POST',root+`/exports/${saved.id}/refresh`,{},ADMIN,'production');own=(await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice;assert.equal(own.payment.paid,true);assert.equal(own.payment.outstandingPence,0);
 assert.equal((await call('PATCH',`/api/admin/wholesale/invoices/${first.id}/payment`,{ifVersion:own.payment.version,paid:false})).status,409,'managed payment metadata cannot be changed through the local paid toggle');
 assert.deepEqual(srv.readSql('SELECT data,paid FROM wholesale_invoices WHERE seq='+first.id)[0],before);const pdfAfter=Buffer.from(await(await fetch(srv.base+`/api/wholesale/invoices/${first.id}/pdf`,{headers:{cookie:BUYER}})).arrayBuffer());assert.deepEqual(pdfAfter,pdfBefore);
});
const live = "production";
const todayPath = "/api/admin/wholesale/invoicing/today";
const recoveryPath = (id, action = "") => `${root}/exports/${id}/recovery${action}`;
const readRecovery = async id => (await ok("GET", recoveryPath(id), undefined, ADMIN, live)).body.recovery;
const checkRecovery = async recovery => (await ok("POST", recoveryPath(recovery.exportId, "-check"), { ifVersion: recovery.version }, ADMIN, live)).body.recovery;
const retryRecovery = (recovery, confirmed = true, cookie = ADMIN) =>
  call("POST", recoveryPath(recovery.exportId, "-retry"), { ifVersion: recovery.version, confirmed }, cookie, live);
const accountingWrites = () => provider.state.calls.filter(call => call.method === "POST" && /\/invoice(?:\/\d+\/send)?$/.test(call.path));

test("A buyer's dispatched legacy delivery keeps its exact total through invoicing and a replayed QuickBooks payment", async () => {
  const orderPath = "/api/wholesale/orders";
  const session = (await ok("GET", "/api/wholesale/session", undefined, BUYER)).body;
  const placed = {
    requestId: crypto.randomUUID(), orderingIdentity: session.me.id, customerVersion: session.customer.version,
    delivery: "Delivery", reference: "TEST-DELIVERY-TO-RECEIPT",
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2, price: 1800 }],
  };
  const firstSubmission = await ok("POST", orderPath, placed, BUYER);
  const { order } = firstSubmission.body;
  assert.equal(firstSubmission.status, 201);
  assert.deepEqual([order.pence, order.deliveryPence, order.totalPence], [3600, 744, 4344]);

  // Model a restored order from before the grand total was stored.
  await srv.sqlAsync(`UPDATE wholesale_preview SET data=json_remove(data,'$.totalPence') WHERE kind='order' AND id='${order.id}'`);
  const replay = await ok("POST", orderPath, placed, BUYER);
  assert.equal(replay.status, 200);
  assert.deepEqual([replay.body.order.id, replay.body.order.totalPence], [order.id, 4344]);
  assert.equal((await ok("GET", orderPath, undefined, BUYER)).body.orders.find(row => row.id === order.id).totalPence, 4344);

  const staff = (await ok("GET", "/api/auth/me", undefined, STAFF)).body.user;
  await ok("PUT", `/api/admin/users/${staff.id}/orders-access`, { ifVersion: 0, enabled: true });
  const packing = `/api/staff-orders/orders/${order.id}`;
  const preparing = (await ok("PATCH", packing, { ifVersion: order.version, status: "Preparing" }, STAFF)).body.order;
  assert.equal("totalPence" in preparing, false, "packing permissions do not expose financial amounts");
  const premature = await call("PATCH", packing, { ifVersion: preparing.version, status: "Ready", requirePacked: true }, STAFF);
  assert.equal(premature.body.code, "packing_incomplete");
  const packed = (await ok("PATCH", packing + "/packing", { ifVersion: preparing.version, packedLines: [0] }, STAFF)).body.order;
  const ready = (await ok("PATCH", packing, { ifVersion: packed.version, status: "Ready", requirePacked: true }, STAFF)).body.order;

  const adminOrder = `/api/admin/wholesale/orders/${order.id}`;
  const dispatch = { ifVersion: ready.version, status: "Dispatched", customerId: order.customerId,
    manualHandover: true, trackingUrl: "PK006165419GB" };
  const dispatched = (await ok("PATCH", adminOrder, dispatch)).body.order;
  assert.equal((await call("PATCH", adminOrder, dispatch)).status, 409);
  assert.deepEqual(dispatched.trackingNumbers, ["PK006165419GB"]);
  assert.equal((await srv.sqlAsync(`SELECT count(*) AS n FROM wholesale_email_outbox WHERE event_key='dispatch:${order.id}'`))[0].n, 1);
  const readyToInvoice = (await ok("GET", todayPath + "?q=" + placed.reference)).body.ready;
  assert.deepEqual(readyToInvoice.map(row => [row.id, row.totalPence]), [[order.id, 4344]]);

  const draft = (await ok("GET", adminOrder + "/invoice")).body;
  const config = (await ok("GET", "/api/admin/wholesale/invoice-settings")).body;
  const reviewed = { orderVersion: dispatched.version, settingsVersion: config.version, billingRevision: draft.billing.revision,
    invoiceDate: order.date, supplyDate: order.date, deliveryCharge: { pence: 744, vatRateId: "standard" },
    lineVatRateIds: ["standard"] };
  const issuedOnce = (await ok("POST", adminOrder + "/invoice", reviewed)).body.invoice;
  assert.deepEqual(issuedOnce.totals, { netPence: 3620, vatPence: 724, grossPence: 4344 });
  assert.equal((await ok("POST", adminOrder + "/invoice", reviewed)).body.invoice.id, issuedOnce.id);

  const writes = posts(live).length;
  const sent = await send(issuedOnce, live);
  const linked = await settled(sent.body.export.id, live);
  assert.equal(linked.state, "linked", JSON.stringify(linked));
  assert.equal(posts(live).length, writes + 1);
  const tracked = (await ok("GET", `${orderPath}/${order.id}`, undefined, BUYER)).body.order;
  assert.equal(tracked.totalPence, 4344);
  assert.deepEqual(tracked.trackingNumbers, ["PK006165419GB"]);

  const paymentId = "9921";
  provider.state.payments.production.set(paymentId, {
    Id: paymentId, CustomerRef: { value: "3", name: customer.business }, CurrencyRef: { value: "GBP" },
    SyncToken: "0", TotalAmt: 12, UnappliedAmt: 0, TxnDate: order.date, PaymentRefNum: "TEST-DELIVERY-RECEIPT",
    MetaData: { LastUpdatedTime: new Date().toISOString() },
    Line: [{ Amount: 12, LinkedTxn: [{ TxnType: "Invoice", TxnId: linked.remoteId }] }],
  });
  provider.state.pay(live, linked.remoteId, 31.44);
  const notice = event("buyer-to-payment-journey", paymentId, "payment", "created");
  for (let i = 0; i < 2; i++) assert.equal((await webhook(live, notice)).status, 200);
  const buyerInvoice = await waitBalance(issuedOnce.id, 3144);
  assert.deepEqual([buyerInvoice.payment.status, buyerInvoice.payment.paidPence], ["part-paid", 1200]);
  assert.equal((await srv.sqlAsync("SELECT count(*) AS n FROM quickbooks_events WHERE event_key LIKE 'production:%:buyer-to-payment-journey'"))[0].n, 1);
  const receiptPath = root + "/receipts/" + paymentId;
  let receipt;
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await call("GET", receiptPath, undefined, ADMIN, live);
    if (response.status === 200) { receipt = response.body.receipt; break; }
    assert.equal(response.status, 404, response.text);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(receipt, "Payment Hub sees the same provider receipt");
  assert.equal(receipt.accountId, customer.id);
  assert.deepEqual([receipt.totalPence, receipt.unappliedPence, receipt.availablePence], [1200, 0, 0]);
  assert.deepEqual(receipt.allocations.map(row => [row.invoiceId, row.orderIds, row.amountPence]), [[issuedOnce.id, [order.id], 1200]]);
  assert.equal((await call("GET", receiptPath, undefined, BUYER, live)).status, 401);
  const other = (await ok("POST", "/api/wholesale/auth/login", { username: "other.buyer", password: "other-buyer-password" }, null)).cookie;
  assert.equal((await call("GET", orderPath + "/" + order.id, undefined, other)).status, 404);
  assert.equal((await call("GET", orderPath + "/" + order.id + "/invoice", undefined, other)).status, 404);
});

test("Live posting recovery links the accepted invoice through a read-only check and leaves its automatic customer email pending", async () => {
  const autoPath = "/api/admin/wholesale/auto-invoicing";
  const switches = (await ok("GET", autoPath)).body;
  const profile = (await ok("GET", "/api/wholesale/session", undefined, BUYER)).body.customer;
  const reference = "TEST-RECOVERY-ACCEPTED";
  const order = (await ok("POST", "/api/wholesale/orders", {
    requestId: crypto.randomUUID(), customerVersion: profile.version, delivery: "Roastery collection", reference,
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2, price: 1800 }],
  }, BUYER)).body.order;
  const source = `order:${order.id}`;
  const before = accountingWrites().length;
  let exported, autoItem;
  await ok("PUT", autoPath, { ifVersion: switches.version, issue: true, quickbooks: true, email: true });
  try {
    provider.state.dropCreateResponse = true;
    await ok("PATCH", `/api/admin/wholesale/orders/${order.id}`, { ifVersion: order.version, status: "Dispatched", customerId: order.customerId, note: "" });
    for (let attempt = 0; attempt < 100; attempt++) {
      autoItem = (await ok("GET", autoPath)).body.items.find(row => row.source === source);
      if (autoItem?.quickbooks?.state === "queued") await ok("POST", `${root}/exports/${autoItem.quickbooks.id}/process`, {}, ADMIN, live);
      if (autoItem?.quickbooks?.state === "uncertain") {
        exported = (await ok("GET", `${root}/exports/${autoItem.quickbooks.id}`, undefined, ADMIN, live)).body.export;
        break;
      }
      if (attempt % 8 === 7) await cron();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(exported, `Automatic invoicing did not reach the provider write: ${JSON.stringify(autoItem)}`);
    assert.equal(exported.state, "uncertain");
    assert.equal(exported.remoteId, "");
    assert.equal(accountingWrites().length, before + 1);
    const retained = [...provider.state.invoices.production.values()].find(invoice => invoice.DocNumber === exported.number);
    assert.ok(retained, "the provider accepted the original invoice before its socket closed");
    assert.equal(retained.EmailStatus, "NotSet");
    provider.state.dropCreateResponse = false;

    const today = () => ok("GET", todayPath).then(response => response.body);
    const row = (await today()).issues.find(issue => issue.id === exported.invoiceId);
    assert.equal(row.recovery.state, "unconfirmed");
    assert.equal(row.recovery.orderReference, reference);
    assert.equal(row.recovery.totalPence, 3600);
    assert.ok(row.recovery.attemptedAt > 0);
    const beforeCheck = provider.state.calls.length;
    const checked = await checkRecovery(row.recovery);
    assert.equal(checked.state, "linked");
    assert.equal(checked.remoteNumber, exported.number);
    assert.equal(checked.emailState, "pending");
    assert.equal(checked.canRetry, false);
    assert.ok(checked.checkedAt >= checked.attemptedAt);
    assert.ok(checked.resolvedAt >= checked.checkedAt);
    assert.ok(checked.activity.length >= 2);
    const checkedCalls = provider.state.calls.slice(beforeCheck).filter(call => call.path.startsWith("/production/"));
    assert.ok(checkedCalls.length > 0, "the check consulted the original Live QuickBooks company");
    assert.ok(checkedCalls.every(call => call.method === "GET"), "the check is read-only in QuickBooks");

    const reloaded = await readRecovery(exported.id);
    assert.deepEqual(reloaded, checked);
    const workspace = await today();
    assert.ok(!workspace.issues.some(issue => issue.id === exported.invoiceId));
    assert.deepEqual(workspace.resolved.find(issue => issue.id === exported.invoiceId).recovery, checked);
    const [operation] = await srv.sqlAsync(`SELECT state,remote_id,email_state FROM quickbooks_exports WHERE id=${exported.id}`);
    assert.deepEqual(operation, { state: "linked", remote_id: retained.Id, email_state: "" });

    await srv.sqlAsync(`UPDATE wholesale_auto_invoices SET retry_at=0 WHERE source='${source}'`);
    let job;
    for (let attempt = 0; attempt < 8; attempt++) {
      await cron();
      job = (await ok("GET", autoPath)).body.items.find(row => row.source === source);
      if (job?.state === "done") break;
    }
    assert.equal(job?.state, "done", "the automatic job finished without emailing the recovered invoice");
    assert.equal(accountingWrites().length, before + 1, "the read-only check and scheduled pass neither post nor email");
    assert.equal(retained.EmailStatus, "NotSet");
  } finally {
    provider.state.dropCreateResponse = false;
    const current = (await ok("GET", autoPath)).body;
    await ok("PUT", autoPath, { ifVersion: current.version, issue: false, quickbooks: false, email: false });
  }
});

test("Live posting recovery holds an incomplete, empty, wrong-customer or duplicate lookup", async () => {
  const invoice = await issued({ reference: "TEST-RECOVERY-HELD" });
  const before = accountingWrites().length;
  let pending;
  provider.state.dropCreateResponse = true;
  try {
    const sent = await send(invoice, live);
    pending = await settled(sent.body.export.id, live, ["uncertain"]);
  } finally {
    provider.state.dropCreateResponse = false;
  }
  assert.equal(accountingWrites().length, before + 1);
  const original = [...provider.state.invoices.production.values()].find(remote => remote.DocNumber === invoice.number);
  assert.ok(original);
  const lookupPath = "/production/v3/company/1234567890/query";
  let recovery = await readRecovery(pending.id);
  try {
    provider.state.fail = { path: lookupPath, status: 503 };
    recovery = await checkRecovery(recovery);
    assert.equal(recovery.state, "unavailable");
    assert.equal(recovery.canRetry, false);
    assert.ok(recovery.checkedAt >= recovery.attemptedAt);
  } finally {
    provider.state.fail = null;
  }

  const held = async () => {
    recovery = await checkRecovery(recovery);
    assert.equal(recovery.state, "unresolved");
    assert.equal(recovery.canRetry, false);
    assert.equal((await retryRecovery(recovery)).status, 409);
    assert.equal((await ok("GET", root + "/exports/" + pending.id, undefined, ADMIN, live)).body.export.remoteId, "");
  };
  provider.state.invoices.production.delete(original.Id);
  try {
    // A successful query can omit the invoice while there is still no proof of rejection.
    await held();
    await srv.sqlAsync(`UPDATE quickbooks_exports SET retry_at=0 WHERE id=${pending.id}`);
    await ok("POST", `${root}/exports/${pending.id}/process`, {}, ADMIN, live);
    assert.equal(accountingWrites().length, before + 1, "a due worker cannot repeat a posting whose outcome is unknown");
    recovery = await readRecovery(pending.id);
    const { PrivateNote, ...withoutRequestMarker } = original;
    assert.ok(PrivateNote);
    provider.state.invoices.production.set(original.Id, withoutRequestMarker);
    await held();
    provider.state.invoices.production.set(original.Id, { ...original, CustomerRef: { value: "99" } });
    await held();
    provider.state.invoices.production.set(original.Id, original);
    provider.state.invoices.production.set("77101", { ...original, Id: "77101" });
    await held();
  } finally {
    provider.state.invoices.production.delete("77101");
    provider.state.invoices.production.set(original.Id, original);
  }

  const beforeDenied = provider.state.calls.length;
  for (const cookie of [null, STAFF, BUYER]) {
    const body = { ifVersion: recovery.version };
    assert.ok([401, 403].includes((await call("GET", recoveryPath(pending.id), undefined, cookie, live)).status));
    assert.ok([401, 403].includes((await call("POST", recoveryPath(pending.id, "-check"), body, cookie, live)).status));
    assert.ok([401, 403].includes((await retryRecovery(recovery, true, cookie)).status));
  }
  assertNoProviderCalls(beforeDenied, "denied recovery requests do not read or write QuickBooks");
  assert.equal(accountingWrites().length, before + 1);
});

test("Live posting recovery requires a new confirmation for a verified first rejection and reuses the frozen request", async () => {
  const invoice = await issued({ reference: "TEST-RECOVERY-RETRY" });
  const before = accountingWrites().length;
  provider.state.rejectNextInvoiceToken = true;
  let pending;
  try {
    const sent = await send(invoice, live);
    pending = await settled(sent.body.export.id, live, ["review", "queued", "uncertain"]);
  } finally {
    provider.state.rejectNextInvoiceToken = false;
  }
  const original = accountingWrites().at(-1);
  assert.equal(accountingWrites().length, before + 1);
  assert.equal([...provider.state.invoices.production.values()].some(remote => remote.DocNumber === invoice.number), false);
  const unconfirmed = await readRecovery(pending.id);
  const verified = await checkRecovery(unconfirmed);
  assert.equal(verified.state, "retryable");
  assert.equal(verified.canRetry, true);
  assert.equal(accountingWrites().length, before + 1);
  assert.equal((await retryRecovery(verified, false)).status, 400);

  const rechecked = await checkRecovery(verified);
  assert.ok(rechecked.version > verified.version);
  assert.equal((await retryRecovery(verified)).status, 409, "an older check cannot approve the retry");
  assert.equal(accountingWrites().length, before + 1);

  const results = await Promise.all([retryRecovery(rechecked), retryRecovery(rechecked)]);
  assert.deepEqual(results.map(result => result.status).sort(), [202, 409], results.map(result => result.text).join("\n"));
  await ok("POST", `${root}/exports/${pending.id}/process`, {}, ADMIN, live);
  const linked = await settled(pending.id, live, ["linked"]);
  assert.equal((await readRecovery(pending.id)).state, "posted");
  assert.equal(accountingWrites().length, before + 2);
  const retried = accountingWrites().at(-1);
  assert.equal(retried.path, original.path);
  assert.equal(retried.query, original.query, "the provider receives the original request ID");
  assert.equal(retried.body, original.body, "the provider receives the frozen posting payload");
  assert.deepEqual([...provider.state.invoices.production.values()].filter(remote => remote.DocNumber === invoice.number).map(remote => remote.Id), [linked.remoteId]);
});

test('A verified unsent Live conflict can take the next number once, on the same website invoice and export', async () => {
 const production='production', numberPath='/api/admin/wholesale/invoice-settings/numbering';
 const changeNumbering=async shared=>{
  const current=(await ok('GET','/api/admin/wholesale/invoice-settings')).body;
  await ok('PUT',numberPath,{ifVersion:current.version,shared});
 };
 const originalRemote={...structuredClone(template),Id:'76100',DocNumber:'10292',CustomerRef:{value:'99',name:'Roastery Account'}};
 provider.state.invoices.production.set(originalRemote.Id,originalRemote);
 await changeNumbering(true);
 try {
  const invoice=await issued();
  assert.equal(invoice.number,'10293');
  const foreign={...structuredClone(originalRemote),Id:'76101',DocNumber:'10293',TotalAmt:4174.43,TxnDate:'2026-11-09'};
  provider.state.invoices.production.set(foreign.Id,foreign);
  const priorForeign=structuredClone(foreign),before=posts(production).length;
  const sent=await send(invoice,production),held=await settled(sent.body.export.id,production);
  assert.equal(held.state,'review');
  assert.equal(posts(production).length,before);
  const beforeExport=srv.readSql(`SELECT request_id,source_hash,payload FROM quickbooks_exports WHERE id=${held.id}`)[0];
  const coverage=srv.readSql(`SELECT order_id,invoice_id FROM wholesale_invoice_coverage WHERE invoice_id=${invoice.id}`);
  const route=root+`/exports/${held.id}/correct-number`;
  const review=(await ok('GET',route,undefined,ADMIN,production)).body;
  assert.equal(review.number,'10293');
  assert.equal(review.nextNumber,'10294');
  assert.equal(review.invoiceId,invoice.id);
  assert.deepEqual(review.blockingInvoice,{number:'10293',remoteId:'76101',customerRef:'99',
    customerName:'Roastery Account',invoiceDate:'2026-11-09',totalPence:417443,currency:'GBP'});
  const confirm={ifVersion:review.version,nextNumber:review.nextNumber,requestKey:crypto.randomUUID(),reviewed:true};
  assert.equal((await call('POST',route,confirm,STAFF,production)).status,403);
  assert.ok([401,403].includes((await call('POST',route,confirm,BUYER,production)).status));
  assert.equal((await call('POST',route,{...confirm,reviewed:false},ADMIN,production)).status,400);
  assert.equal((await call('POST',route,{...confirm,nextNumber:'10295'},ADMIN,production)).status,409);
  const allocatedElsewhere={...structuredClone(foreign),Id:'76102',DocNumber:'10294'};
  provider.state.invoices.production.set(allocatedElsewhere.Id,allocatedElsewhere);
  assert.equal((await call('POST',route,confirm,ADMIN,production)).status,409,'the displayed number has been taken');
  provider.state.invoices.production.delete(allocatedElsewhere.Id);
  await srv.sqlAsync(`INSERT INTO qb_history_aliases(realm,generation,remote_id,local_id,enabled,source,display_name,evidence_id,verified_at,mutation)
    SELECT realm_id,generation,'99','${customer.id}',1,'reviewed','Owner alias','fixture',${Date.now()},'fixture-correction' FROM quickbooks_connections WHERE environment='production'`);
  assert.equal((await call('POST',route,confirm,ADMIN,production)).status,409,'a known QuickBooks alias can belong to the same wholesale business');
  await srv.sqlAsync("DELETE FROM qb_history_aliases WHERE mutation='fixture-correction'");
  const mappedCustomer=provider.state.customers.find(record=>record.Id==='3');
  mappedCustomer.Active=false;
  try {
   const unavailable=await call('POST',route,confirm,ADMIN,production);
   assert.equal(unavailable.status,400);
   assert.match(unavailable.body.message,/active QuickBooks customer/);
  }finally{mappedCustomer.Active=true;}
  await srv.sqlAsync(`UPDATE wholesale_invoices SET payment_version=2 WHERE seq=${invoice.id}`);
  assert.equal((await call('POST',route,confirm,ADMIN,production)).status,409,'past payment activity disqualifies the correction');
  await srv.sqlAsync(`UPDATE wholesale_invoices SET payment_version=1 WHERE seq=${invoice.id}`);
  await srv.sqlAsync(`UPDATE quickbooks_exports SET write_attempted_at=1 WHERE id=${held.id}`);
  assert.equal((await call('POST',route,confirm,ADMIN,production)).status,409,'a prior rejected write is still a write attempt');
  await srv.sqlAsync(`UPDATE quickbooks_exports SET write_attempted_at=0 WHERE id=${held.id}`);

  const results=await Promise.all([ok('POST',route,confirm,ADMIN,production),ok('POST',route,confirm,ADMIN,production)]);
  assert.equal(results.filter(result=>!result.body.correction.repeated).length,1);
  const row=results[0].body.export;
  assert.equal(row.id,held.id);
  assert.equal(row.number,'10294');
  assert.equal(posts(production).length,before,'confirmation queues the reviewed export');
  assert.deepEqual(srv.readSql(`SELECT order_id,invoice_id FROM wholesale_invoice_coverage WHERE invoice_id=${invoice.id}`),coverage);
  const corrected=(await ok('GET','/api/wholesale/invoices/'+invoice.id,undefined,BUYER)).body.invoice;
  assert.equal(corrected.number,'10294');
  assert.equal(corrected.originalInvoiceNumber,'10293');
  for (const key of ['id','customerId','invoiceDate','supplyDate','dueDate','totals','lines']) assert.deepEqual(corrected[key],invoice[key]);
  const pdf=await fetch(srv.base+`/api/wholesale/invoices/${invoice.id}/pdf`,{headers:{cookie:BUYER}});
  assert.equal(pdf.status,200);
  const pdfText = [...Buffer.from(await pdf.arrayBuffer()).toString('latin1').matchAll(/<([0-9a-f]+)>\s*Tj/g)]
    .map(match=>new TextDecoder('windows-1252').decode(Buffer.from(match[1],'hex'))).join('\n');
  assert.match(pdfText,/Replaces invoice\s+10293/);
  assert.match(pdfText,/10294/);
  const audit=srv.readSql(`SELECT original_number,corrected_number,original_invoice,original_export FROM wholesale_invoice_number_corrections WHERE invoice_id=${invoice.id}`);
  assert.equal(audit.length,1);
  assert.equal(audit[0].original_number,'10293');
  assert.equal(audit[0].corrected_number,'10294');
  assert.equal(JSON.parse(audit[0].original_invoice).number,'10293');
  assert.equal(JSON.parse(audit[0].original_export).requestId,beforeExport.request_id);
  assert.deepEqual(JSON.parse(audit[0].original_export).payload,JSON.parse(beforeExport.payload));

  await ok('POST',root+`/exports/${held.id}/process`,{},ADMIN,production);
  const linked=await settled(held.id,production);
  assert.equal(linked.state,'linked',JSON.stringify(linked));
  assert.equal(posts(production).length,before+1);
  const sentPayload=JSON.parse(posts(production).at(-1).body);
  assert.equal(sentPayload.DocNumber,'10294');
  assert.match(sentPayload.CustomerMemo.value,/Replaces invoice 10293/);
  assert.equal(provider.state.invoices.production.get(linked.remoteId).DocNumber,'10294');
  assert.deepEqual(provider.state.invoices.production.get(foreign.Id),priorForeign);
  const replay=(await ok('POST',route,confirm,ADMIN,production)).body;
  assert.equal(replay.correction.repeated,true);
  assert.equal(replay.export.state,'linked');
  assert.equal(posts(production).length,before+1);
 }finally{await changeNumbering(false);}
});
test('Reminder previews use the current QuickBooks balance and accounts email, and sending rechecks both',async()=>{
 const invoice=await issued(),sent=await send(invoice,'production');
 const linked=await settled(sent.body.export.id,'production');
 assert.equal(linked.state,'linked',JSON.stringify(linked));
 const remote=provider.state.pay('production',linked.remoteId,18);
 remote.DueDate='2020-03-01';
 const path='/api/admin/wholesale/invoices/'+invoice.id+'/reminders';
 const messages=provider.state.reminderEmails;
 assert.equal((await call('POST',path+'/preview',{},STAFF)).status,403);
 assert.ok([401,403].includes((await call('POST',path+'/send',{token:'made-up'},BUYER)).status));
 assert.equal((await call('POST',path+'/preview',{},null)).status,401);
 const initial=(await ok('POST',path+'/preview',{})).body;
 assert.equal(initial.to,'billing@cafe.example');
 assert.equal(initial.amountPence,1800);
 assert.match(initial.text,/£18.00 outstanding/);
 assert.equal(messages.length,0);

 const onHold=(await ok('PUT',path+'/hold',{ifVersion:0,held:true,reason:'Customer disputes the invoice'})).body;
 assert.equal((await call('POST',path+'/preview',{})).body.code,'reminder_held');
 assert.equal((await call('POST',path+'/send',{token:initial.token})).body.code,'reminder_held');
 await ok('PUT',path+'/hold',{ifVersion:onHold.hold.version,held:false});
 const stale=(await ok('POST',path+'/preview',{})).body;
 provider.state.pay('production',linked.remoteId,12);
 assert.equal((await call('POST',path+'/send',{token:stale.token})).body.code,'reminder_changed');
 assert.equal(messages.length,0);
 const preview=(await ok('POST',path+'/preview',{})).body;
 assert.equal(preview.amountPence,1200);
 assert.equal((await call('POST',path+'/send',{token:preview.token},OTHER)).body.code,'reminder_changed');
 const record=(await ok('GET','/api/admin/wholesale/customers?q=Export%20Cafe')).body.customers.find(row=>row.id===customer.id);
 const customerPath='/api/admin/wholesale/customers/'+customer.id;
 const changed=(await ok('PUT',customerPath,{...record,ifVersion:record.version,accountsEmail:'new-billing@cafe.example'})).body.customer;
 assert.equal((await call('POST',path+'/send',{token:preview.token})).body.code,'reminder_changed');
 assert.equal(messages.length,0);
 await ok('PUT',customerPath,{...record,ifVersion:changed.version});
 const competing=(await ok('POST',path+'/preview',{})).body;
 const deliveries=await Promise.all([call('POST',path+'/send',{token:preview.token}),call('POST',path+'/send',{token:competing.token})]);
 assert.equal(deliveries.filter(result=>result.status===200&&result.body.reminder.status==='accepted').length,1,JSON.stringify(deliveries));
 assert.equal(messages.length,1);
 assert.deepEqual(messages[0].message.to,['billing@cafe.example']);
 assert.match(messages[0].message.text,/£12.00 outstanding/);
 const accepted=deliveries.find(result=>result.status===200).body.reminder;
 assert.equal((await ok('GET',path)).body.history[0].id,accepted.id);
 const winner=deliveries[0].status===200?preview:competing;
 assert.equal((await ok('POST',path+'/send',{token:winner.token})).body.reminder.id,accepted.id);
 assert.equal(messages.length,1);

 const pending=(await ok('POST',path+'/preview',{})).body;
 provider.state.pay('production',linked.remoteId,0);
 assert.equal((await call('POST',path+'/send',{token:pending.token})).body.code,'reminder_settled');
 assert.equal(messages.length,1);
 provider.state.fail={path:'/invoice/'+linked.remoteId,status:503};
 try{assert.equal((await call('POST',path+'/preview',{})).body.code,'reminder_balance_unconfirmed');}
 finally{provider.state.fail=null;}
 provider.state.pay('production',linked.remoteId,18);
 const another=(await ok('POST',path+'/preview',{})).body;
 provider.state.resendStatus=503;
 let uncertain;
 try{uncertain=(await ok('POST',path+'/send',{token:another.token})).body.reminder;}
 finally{provider.state.resendStatus=0;}
 assert.equal(uncertain.status,'unknown');
 assert.equal((await call('POST',path+'/preview',{})).body.code,'reminder_unconfirmed');
 await ok('POST',path+'/confirm',{id:uncertain.id,reviewed:true,accepted:false});
 assert.equal((await ok('POST',path+'/preview',{})).body.amountPence,1800);
});
test('Live billing review changes future draft defaults and reopens when the QuickBooks address changes again',async()=>{
 const invoice=await issued(),sent=await send(invoice,'production');
 const linked=await settled(sent.body.export.id,'production');
 assert.equal(linked.state,'linked',JSON.stringify(linked));
 const remote=provider.state.invoices.production.get(linked.remoteId);
 const original=remote.BillAddr;
 remote.BillAddr={Line1:'Export Cafe',Line2:'7 Account Road',City:'Norwich',PostalCode:'NR3 1AA'};
 const exportPath=root+'/exports/'+linked.id;
 await ok('POST',exportPath+'/refresh',{},ADMIN,'production');
 const invoicePath='/api/admin/wholesale/invoices/'+invoice.id;
 assert.match((await ok('GET',invoicePath)).body.invoice.accounting.invoiceIssue,/billing/);
 const path=exportPath+'/billing-review',review=(await ok('GET',path,undefined,ADMIN,'production')).body;
 assert.equal(review.strangers.postcode,'NR1 1AA');
 assert.equal(review.quickbooks.postcode,'NR3 1AA');
 assert.equal(review.posted,true);
 const before=posts('production').length;
 await ok('POST',path,{token:review.token,choice:'quickbooks'},ADMIN,'production');
 const saved=(await ok('GET',invoicePath)).body.invoice;
 assert.deepEqual(saved.billTo,invoice.billTo);
 assert.equal(saved.accounting.invoiceIssue,'');
 assert.equal(saved.billingHistory[0].postcode,'NR3 1AA');
 assert.equal(posts('production').length,before);
 assert.equal((await ok('GET','/api/wholesale/invoices/'+invoice.id,undefined,BUYER)).body.invoice.billingHistory,undefined);
 const profile=(await ok('GET','/api/wholesale/session',undefined,BUYER)).body.customer;
 const order=(await ok('POST','/api/wholesale/orders',{requestId:crypto.randomUUID(),customerVersion:profile.version,delivery:'Roastery collection',lines:[{productId:'brazil',pack:'kilo',grind:'beans',quantity:2,price:1800}]},BUYER)).body.order;
 const draft='/api/admin/wholesale/orders/'+order.id+'/invoice';
 const billing=(await ok('GET',draft)).body.billing;
 assert.equal(billing.billTo.postcode,'NR3 1AA');
 const config=(await ok('GET','/api/admin/wholesale/invoice-settings')).body;
 const data={orderVersion:order.version,settingsVersion:config.version,billingRevision:billing.revision,invoiceDate:'2026-11-10',supplyDate:'2026-11-09'};
 assert.equal((await ok('POST',draft+'/preview',data)).body.invoice.billTo.postcode,'NR3 1AA');
 assert.equal((await call('POST',draft,{...data,billingRevision:0})).status,409);
 remote.BillAddr.PostalCode='NR3 2AA';
 await ok('POST',exportPath+'/refresh',{},ADMIN,'production');
 assert.match((await ok('GET',invoicePath)).body.invoice.accounting.invoiceIssue,/billing/);
 const again=(await ok('GET',path,undefined,ADMIN,'production')).body;
 await ok('POST',path,{token:again.token,choice:'strangers'},ADMIN,'production');
 remote.BillAddr=original;
});
test('A payment recorded after Live review holds the export until the new payment is reviewed',async()=>{
 const invoice=await issued();
 const before=posts('production').length;
 let release;
 provider.state.readGate={path:'/production/v3/company/1234567890/query',once:true,wait:new Promise(resolve=>release=resolve)};
 let pending, paid;
 try{
  const sent=await send(invoice,'production');
  assert.equal(sent.status,202);
  pending=sent.body.export;
  for(let attempt=0;attempt<200&&provider.state.readGate;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(provider.state.readGate,null,'the saved export reached the read before creation');
  paid=(await ok('PATCH',`/api/admin/wholesale/invoices/${invoice.id}/payment`,{ifVersion:invoice.payment.version,paid:true},OTHER)).body.invoice;
  assert.equal(paid.payment.paid,true);
 }finally{release();provider.state.readGate=null;}
 const held=await settled(pending.id,'production');
 assert.equal(held.state,'review');
 assert.match(held.lastError,/Review the payment/);
 assert.equal(posts('production').length,before);

 const path=root+`/exports/${held.id}`;
 const reviewed=(await ok('GET',path+'/review',undefined,ADMIN,'production')).body;
 assert.equal(reviewed.paidLocally,true);
 assert.equal(reviewed.paidInvoiceVersion,paid.payment.version);
 const approval={ifVersion:held.version,modeVersion:(await state('production')).modeVersion,reviewed:true};
 const retryWith=body=>call('POST',path+'/retry',{...approval,...body},ADMIN,'production');
 assert.equal((await retryWith({})).body.code,'quickbooks_paid_invoice');
 assert.equal((await retryWith({paidInvoiceConfirmed:true,paidInvoiceVersion:invoice.payment.version})).body.code,'quickbooks_payment_changed');
 const confirmed=await retryWith({paidInvoiceConfirmed:true,paidInvoiceVersion:reviewed.paidInvoiceVersion});
 assert.equal(confirmed.status,202,confirmed.text);
 await ok('POST',path+'/process',{},ADMIN,'production');
 assert.equal((await settled(held.id,'production')).state,'linked');
 assert.equal(posts('production').length,before+1);
});

test('Local payment cannot race a Live create and unlocks after a definite first rejection',async()=>{
 const invoice=await issued();
 let release;
 provider.state.rateLimitNext=true;
 provider.state.readGate={path:'/production/v3/company/1234567890/invoice',once:true,wait:new Promise(resolve=>release=resolve)};
 const recordPayment=()=>call('PATCH',`/api/admin/wholesale/invoices/${invoice.id}/payment`,{ifVersion:invoice.payment.version,paid:true},OTHER);
 try{
  const sent=await send(invoice,'production');
  assert.equal(sent.status,202);
  for(let attempt=0;attempt<200&&provider.state.readGate;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(provider.state.readGate,null,'the create request is in flight');
  const blocked=await recordPayment();
  assert.equal(blocked.status,409,blocked.text);
  assert.equal(blocked.body.code,'quickbooks_managed_payment');
  release();
  const pending=await settled(sent.body.export.id,'production',['queued']);
  assert.ok(pending.retryAt>Date.now());
  const payment=await recordPayment();
  assert.equal(payment.status,200,payment.text);
  assert.equal(payment.body.invoice.payment.paid,true);
 }finally{release();provider.state.readGate=null;provider.state.rateLimitNext=false;}
});

test('a refused Live write followed by a token outage keeps the provider backoff and only unlocks a proven first rejection',async()=>{
 const refused=await issued(),previouslyUncertain=await issued(),before=posts('production').length;
 const remoteCount=provider.state.invoices.production.size;
 const recordPayment=invoice=>call('PATCH',`/api/admin/wholesale/invoices/${invoice.id}/payment`,{ifVersion:invoice.payment.version,paid:true},OTHER);
 try{
  provider.state.fail={path:'/production/v3/company/1234567890/invoice',status:503};
  const initial=await send(previouslyUncertain,'production');
  const uncertain=await settled(initial.body.export.id,'production');
  assert.equal(uncertain.state,'uncertain');
  provider.state.fail={path:'/token',status:503,retryAfter:'600'};
  provider.state.rejectNextInvoiceToken=true;
  const started=Date.now(),sent=await send(refused,'production');
  const pending=await settled(sent.body.export.id,'production',['queued','uncertain','review','paused']);
  assert.equal(pending.state,'queued',JSON.stringify(pending));
  assert.ok(pending.retryAt>=started+600000);
  assert.equal((await recordPayment(refused)).status,200);
  const retrying=await call('POST',root+`/exports/${uncertain.id}/retry`,{ifVersion:uncertain.version,modeVersion:(await state('production')).modeVersion,reviewed:true},ADMIN,'production');
  assert.equal(retrying.status,409,retrying.text);
  assert.equal(retrying.body.code,'quickbooks_recovery_required');
  assert.equal((await recordPayment(previouslyUncertain)).body.code,'quickbooks_managed_payment');
  assert.equal(posts('production').length,before+2);
  assert.equal(provider.state.invoices.production.size,remoteCount);
 }finally{provider.state.rejectNextInvoiceToken=false;provider.state.fail=null;}
});

test('An older in-flight QuickBooks response cannot roll back a newer payment revision',async()=>{
 const invoice=await issued(),sent=await send(invoice,'production'),saved=await settled(sent.body.export.id,'production');assert.equal(saved.state,'linked',JSON.stringify(saved));
 const partial=structuredClone(provider.state.pay('production',saved.remoteId,18));let release;const before=provider.state.calls.length;
 provider.state.readGate={path:'/production/v3/company/1234567890/invoice/'+saved.remoteId,once:true,wait:new Promise(resolve=>release=resolve),response:{Invoice:partial}};
 const old=call('POST',root+`/exports/${saved.id}/refresh`,{},ADMIN,'production');for(let i=0;i<500&&!provider.state.calls.slice(before).some(c=>c.path.endsWith('/invoice/'+saved.remoteId));i++)await new Promise(r=>setTimeout(r,10));
 provider.state.pay('production',saved.remoteId,0);const fresh=await ok('POST',root+`/exports/${saved.id}/refresh`,{},ADMIN,'production');assert.equal(fresh.body.export.observation.status,'paid');release();assert.equal((await old).status,200);
 const final=(await ok('GET',root+'/exports/'+saved.id,undefined,ADMIN,'production')).body.export;assert.equal(final.observation.status,'paid');assert.equal(final.observation.sync_token,'2');
});
test('Live activation never authorises an untested price basis or VAT treatment',async()=>{
 const invoice=await issued({basis:'exclusive'}),config=(await ok('GET','/api/admin/wholesale/invoice-settings')).body;
 await ok('PUT','/api/admin/wholesale/invoice-settings',{...config.settings,priceBasis:'inclusive',ifVersion:config.version});
 const before=posts('production').length,sent=await send(invoice,'production');assert.equal(sent.status,409,sent.text);assert.equal(sent.body.code,'quickbooks_untested_vat');assert.equal(posts('production').length,before);
});
test('Live payment status survives invoice edits and reports the QuickBooks balance beside the saved document',async()=>{
 const invoice=await issued();
 const sent=await send(invoice,'production');
 const linked=await settled(sent.body.export.id,'production');
 assert.equal(linked.state,'linked');
 const route=root+`/exports/${linked.id}/refresh`;
 const customerPath='/api/wholesale/invoices/'+invoice.id;
 const adminPath='/api/admin/wholesale/invoices/'+invoice.id;
 const remote=provider.state.pay('production',linked.remoteId,0);
 const originalBilling=remote.BillAddr,originalDelivery=remote.ShipAddr;
 remote.CustomerRef.name='QuickBooks Display Name';
 remote.BillAddr={Line1:remote.CustomerRef.name,Line2:originalBilling.Line1,Line3:originalBilling.Line2+', '+originalBilling.PostalCode};
 remote.ShipAddr={Line1:originalDelivery.Line2,PostalCode:originalDelivery.PostalCode.replaceAll(' ','')};
 await ok('POST',route,{},ADMIN,'production');
 const reformatted=(await ok('GET',adminPath)).body.invoice;
 assert.equal(reformatted.payment.status,'paid');
 assert.equal(reformatted.accounting.invoiceIssue,'');
 assert.equal(reformatted.accounting.invoiceChanged,undefined);
 assert.deepEqual(reformatted.billTo,invoice.billTo);

 remote.ShipAddr={...originalDelivery,PostalCode:'NR2 2BB'};
 await ok('POST',route,{},ADMIN,'production');
 assert.equal((await ok('GET',adminPath)).body.invoice.accounting.invoiceIssue,'The QuickBooks delivery postcode differs from the issued invoice.');
 remote.ShipAddr=originalDelivery;
 remote.BillAddr={...originalBilling};
 remote.BillAddr.Line2='Updated invoicing address';
 await ok('POST',route,{},ADMIN,'production');
 const paid=(await ok('GET',customerPath,undefined,BUYER)).body.invoice;
 assert.equal(paid.payment.status,'paid');
 assert.equal(paid.payment.outstandingPence,0);
 assert.equal(paid.accounting.invoiceChanged,true);
 assert.equal(paid.accounting.invoiceIssue,undefined);
 assert.deepEqual(paid.billTo,invoice.billTo);
 assert.equal((await ok('GET',adminPath)).body.invoice.accounting.invoiceIssue,'The QuickBooks billing address differs from the issued invoice.');

 provider.state.pay('production',linked.remoteId,23);
 remote.DueDate='2020-03-01';
 remote.TotalAmt=108;
 await srv.sqlAsync(`UPDATE wholesale_invoices SET paid=1 WHERE seq=${invoice.id}`);
 await ok('POST',route,{},ADMIN,'production');
 const current=(await ok('GET',customerPath,undefined,BUYER)).body.invoice;
 assert.equal(current.payment.status,'part-paid');
 assert.equal(current.payment.paid,false);
 assert.equal(current.payment.outstandingPence,2300);
 assert.equal(current.payment.totalPence,10800);
 assert.equal(current.payment.dueDate,'2020-03-01');
 assert.equal(current.dueDate,invoice.dueDate);
 assert.deepEqual(current.totals,invoice.totals);
 assert.equal(current.accounting.reason,undefined);
 assert.match((await ok('GET',adminPath)).body.invoice.accounting.reason,/payment record differs/);
 for(const queue of ['overdue','review'])assert.ok((await ok('GET','/api/admin/wholesale/invoices?queue='+queue)).body.invoices.some(row=>row.id===invoice.id));

 const customerRef=remote.CustomerRef;
 provider.state.pay('production',linked.remoteId,0);
 remote.CustomerRef={value:'999'};
 await ok('POST',route,{},ADMIN,'production');
 const unresolved=(await ok('GET',customerPath,undefined,BUYER)).body.invoice;
 assert.equal(unresolved.payment.status,'review');
 assert.equal(unresolved.payment.outstandingPence,null);
 assert.equal(unresolved.payment.totalPence,undefined);
 assert.match((await ok('GET',adminPath)).body.invoice.accounting.reason,/customer or currency/);
 provider.state.pay('production',linked.remoteId,0);
 remote.CustomerRef=customerRef;
 await ok('POST',route,{},ADMIN,'production');
});
test('Environment switching waits for an active send, while existing Live balances remain readable in Sandbox',async()=>{
 const invoice=await issued();let release;const before=provider.state.calls.length;provider.state.readGate={path:'/production/v3/company/1234567890/query',once:true,wait:new Promise(resolve=>release=resolve)};
 const sent=await send(invoice,'production');for(let i=0;i<500&&!provider.state.calls.slice(before).some(c=>c.path.endsWith('/query'));i++)await new Promise(r=>setTimeout(r,10));
 const current=await state();const blocked=await call('PUT',root+'/mode',{ifVersion:current.modeVersion,environment:'sandbox',reviewed:true});assert.equal(blocked.status,409,blocked.text);assert.equal(blocked.body.code,'quickbooks_busy');
 release();const saved=await settled(sent.body.export.id,'production');assert.equal(saved.state,'linked',JSON.stringify(saved));await ok('PUT',root+'/mode',{ifVersion:(await state()).modeVersion,environment:'sandbox',reviewed:true});
 provider.state.pay('production',saved.remoteId,0);await ok('POST',root+`/exports/${saved.id}/refresh`,{},ADMIN,'production');assert.equal((await ok('GET','/api/wholesale/invoices/'+invoice.id,undefined,BUYER)).body.invoice.payment.paid,true);
});

function event(id,entityId,entity='invoice',operation='updated',realm='1234567890'){return[{specversion:'1.0',id,source:'intuit.test',type:`qbo.${entity}.${operation}.v1`,datacontenttype:'application/json',time:new Date().toISOString(),intuitaccountid:realm,intuitentityid:entityId,data:{}}];}
async function webhook(environment,data,secret){const body=JSON.stringify(data),signature=createHmac('sha256',secret||(environment==='sandbox'?'sandbox-verifier-secret-for-tests':'production-verifier-secret-for-tests')).update(body).digest('base64');const response=await fetch(srv.base+'/api/quickbooks/webhook/'+environment,{method:'POST',headers:{'content-type':'application/json','intuit-signature':signature},body});return{status:response.status,text:await response.text()};}
async function waitForInvoice(invoiceId,check){
 let invoice;
 for(let i=0;i<200;i++){
  invoice=(await ok('GET','/api/wholesale/invoices/'+invoiceId,undefined,BUYER)).body.invoice;
  if(check(invoice))return invoice;
  await new Promise(resolve=>setTimeout(resolve,25));
 }
 throw new Error('Customer invoice did not reach the expected state: '+JSON.stringify(invoice.payment));
}
const waitBalance=(invoiceId,expected)=>waitForInvoice(invoiceId,invoice=>invoice.payment.outstandingPence===expected&&invoice.payment.status!=='review');
async function cron(){const response=await fetch(srv.base+'/__scheduled?cron='+encodeURIComponent('*/5 * * * *'));assert.equal(response.status,200,await response.text());await new Promise(r=>setTimeout(r,50));}
test('Webhook signatures, environment isolation, unknown companies and unsupported employee data fail closed',async()=>{
 const before=provider.state.calls.length;
 const eventKeys=()=>srv.readSql('SELECT event_key FROM quickbooks_events ORDER BY event_key');
 const existingEvents=eventKeys();
 const bad=await fetch(srv.base+'/api/quickbooks/webhook/production',{method:'POST',headers:{'content-type':'application/json','intuit-signature':'invalid'},body:'{}'});assert.equal(bad.status,401);
 assert.equal((await webhook('production',event('wrong-key','1000'),'sandbox-verifier-secret-for-tests')).status,401);
 assert.equal((await webhook('production',event('unknown-realm','1000','invoice','updated','999999'))).status,200);
 assert.equal((await webhook('production',event('employee-event','1000','employee'))).status,200);
 assertNoProviderCalls(before,'invalid or unsupported webhooks do not contact QuickBooks');assert.deepEqual(eventKeys(),existingEvents);
});
test('Signed invoice events update only Live balances and exact webhook replays remain idempotent',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0];provider.state.pay('production',live.remoteId,18);
 const payload=event('live-invoice-event',live.remoteId),before=provider.state.calls.filter(c=>c.path==='/production/v3/company/1234567890/invoice/'+live.remoteId).length;
 assert.equal((await webhook('production',payload)).status,200);await waitBalance(first.id,1800);assert.equal((await webhook('production',payload)).status,200);
 await new Promise(r=>setTimeout(r,50));assert.equal(srv.readSql("SELECT COUNT(*) AS n FROM quickbooks_events WHERE event_key LIKE 'production:%:live-invoice-event'")[0].n,1);
 assert.equal(provider.state.calls.filter(c=>c.path==='/production/v3/company/1234567890/invoice/'+live.remoteId).length-before,1);
 const sandbox=(await ok('GET',root+'/exports?invoiceId='+first.id)).body.exports[0];provider.state.pay('sandbox',sandbox.remoteId,10);assert.equal((await webhook('sandbox',event('sandbox-invoice-event',sandbox.remoteId))).status,200);await new Promise(r=>setTimeout(r,75));assert.equal((await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice.payment.outstandingPence,1800);
});
test('Legacy and CloudEvents test wrappers are accepted without persisting provider addresses or private fields',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0];provider.state.pay('production',live.remoteId,0);
 const legacy={eventNotifications:[{realmId:'1234567890',dataChangeEvent:{entities:[{name:'Invoice',id:live.remoteId,operation:'Update',lastUpdated:new Date().toISOString(),private:'NEVER-PERSIST-WEBHOOK-PRIVATE'}]}}]};
 assert.equal((await webhook('production',[{specversion:'1.0',type:'qbo.invoice.updated.v1',data:legacy}])).status,200);await waitBalance(first.id,0);assert.ok(!JSON.stringify(srv.readSql('SELECT * FROM quickbooks_events')).includes('NEVER-PERSIST-WEBHOOK-PRIVATE'));
});
test('Payment creates and deletions reconcile linked invoices without creating money transactions',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0],before=posts('production').length;
 provider.state.pay('production',live.remoteId,20);provider.state.payments.production.set('900',{Id:'900',Line:[{LinkedTxn:[{TxnType:'Invoice',TxnId:live.remoteId}]}]});
 assert.equal((await webhook('production',event('payment-created','900','payment','created'))).status,200);await waitBalance(first.id,2000);
 provider.state.pay('production',live.remoteId,30);provider.state.payments.production.set('900',{Id:'900',Line:[]});
 assert.equal((await webhook('production',event('payment-reallocated','900','payment','updated'))).status,200);await waitBalance(first.id,3000);
 provider.state.pay('production',live.remoteId,36);provider.state.payments.production.delete('900');assert.equal((await webhook('production',event('payment-deleted','900','payment','deleted'))).status,200);
 assert.equal((await waitBalance(first.id,3600)).payment.hasVoidedPayment,undefined);
 assert.equal(posts('production').length,before);assert.ok(!provider.state.calls.some(c=>c.method==='POST'&&c.path.endsWith('/payment')));
});
test('A verified voided payment shows alongside the reopened Live balance with cleared links',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0];
 const paymentId='910';
 provider.state.pay('production',live.remoteId,0);
 const payment={Id:paymentId,TotalAmt:36,Line:[{LinkedTxn:[{TxnType:'Invoice',TxnId:live.remoteId}]}]};
 provider.state.payments.production.set(paymentId,payment);
 assert.equal((await webhook('production',event('live-void-create',paymentId,'payment','created'))).status,200);
 assert.equal((await waitBalance(first.id,0)).payment.hasVoidedPayment,undefined);

 const voided={Id:paymentId,TotalAmt:0,PrivateNote:'Voided\nOriginal payment memo',Line:[]};
 provider.state.payments.sandbox.set(paymentId,voided);
 assert.equal((await webhook('sandbox',event('sandbox-void',paymentId,'payment','voided'))).status,200);
 assert.equal((await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice.payment.hasVoidedPayment,undefined);

 provider.state.pay('production',live.remoteId,23);
 provider.state.payments.production.set(paymentId,voided);
 const notice=event('live-payment-void',paymentId,'payment','voided');
 assert.equal((await webhook('production',notice)).status,200);
 const fresh=await waitForInvoice(first.id,invoice=>invoice.payment.hasVoidedPayment===true&&invoice.payment.outstandingPence===2300);
 assert.equal(fresh.payment.status,'part-paid');
 assert.equal(fresh.payment.paid,false);
 assert.equal(fresh.payment.paidPence,1300);
 assert.equal((await ok('GET',root+`/exports/${live.id}`,undefined,ADMIN,'production')).body.export.observation.payment_voided,1);
 assert.equal((await webhook('production',notice)).status,200);
 assert.equal(srv.readSql("SELECT COUNT(*) AS n FROM quickbooks_payment_voids WHERE environment='production' AND payment_id='910'")[0].n,1);
});
test('A reopened balance checks saved invoice payment links even when the void notification is missed',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0];
 const remote=provider.state.pay('production',live.remoteId,0);
 remote.LinkedTxn=[{TxnType:'Payment',TxnId:'911'}];
 const refresh=()=>ok('POST',root+`/exports/${live.id}/refresh`,{},ADMIN,'production');
 await refresh();
 assert.equal(srv.readSql("SELECT COUNT(*) AS n FROM quickbooks_payment_links WHERE payment_id='911'")[0].n,1);
 provider.state.pay('production',live.remoteId,36);
 remote.LinkedTxn=[];
 provider.state.payments.production.set('911',{Id:'911',TotalAmt:0,PrivateNote:'Voided',Line:[]});
 await refresh();
 const confirmed=()=>srv.readSql("SELECT COUNT(*) AS n FROM quickbooks_payment_voids WHERE environment='production' AND payment_id='911'")[0].n;
 for(let count=0;count<10&&!confirmed();count++)await cron();
 assert.equal(confirmed(),1);
 assert.equal((await waitBalance(first.id,3600)).payment.hasVoidedPayment,true);
});
test('Scheduled change capture recovers missed notifications using only saved invoice links',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0];provider.state.pay('production',live.remoteId,12.34);
 await srv.sqlAsync('UPDATE quickbooks_reconciliation SET updated_at=0');
 for(let count=0;count<12;count++){await cron();const own=(await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice;if(own.payment.outstandingPence===1234)break;}
 assert.equal((await ok('GET','/api/wholesale/invoices/'+first.id,undefined,BUYER)).body.invoice.payment.outstandingPence,1234);assert.ok(provider.state.calls.some(c=>c.path.endsWith('/cdc')));
});
test('Zeroed invoice totals require review until QuickBooks confirms a void',async()=>{
 const live=(await ok('GET',root+'/exports?invoiceId='+first.id,undefined,ADMIN,'production')).body.exports[0];
 const before=(await ok('GET','/api/wholesale/invoices',undefined,BUYER)).body;
 const original=before.invoices.find(invoice=>invoice.id===first.id);
 const remote=provider.state.pay('production',live.remoteId,0);
 remote.TotalAmt=0;
 await srv.sqlAsync(`UPDATE wholesale_invoices SET paid=1,paid_date='2026-11-10' WHERE seq=${first.id}`);
 await ok('POST',root+`/exports/${live.id}/refresh`,{},ADMIN,'production');
 const unknown=await waitForInvoice(first.id,invoice=>invoice.payment.status==='review');
 assert.equal(unknown.payment.paid,false);
 assert.equal(unknown.accounting.reason,undefined);

 provider.state.pay('production',live.remoteId,0);
 remote.PrivateNote='Voided\n'+remote.PrivateNote;
 remote.Line=[];
 assert.equal((await webhook('production',event('invoice-voided',live.remoteId,'invoice','voided'))).status,200);
 const voided=await waitForInvoice(first.id,invoice=>invoice.payment.status==='voided');
 assert.equal(voided.payment.paid,false);
 assert.equal(voided.payment.paidDate,null);
 assert.equal(voided.payment.outstandingPence,0);
 assert.deepEqual(voided.totals,original.totals);
 const listed=(await ok('GET','/api/wholesale/invoices',undefined,BUYER)).body;
 assert.equal(listed.summary.outstandingPence,before.summary.outstandingPence-original.payment.outstandingPence);
 const overdue=(await ok('GET','/api/admin/wholesale/invoices?queue=overdue')).body;
 assert.ok(!overdue.invoices.some(invoice=>invoice.id===first.id));
 const pdf=await ok('GET',`/api/wholesale/orders/${first.orderId}/invoice/pdf`,undefined,BUYER);
 const strings=[...pdf.text.matchAll(/<([0-9a-f]+)>\s*Tj/g)].map(match=>Buffer.from(match[1],'hex').toString('latin1'));
 assert.ok(strings.includes('VOIDED - VAT INVOICE'));
 assert.ok(strings.includes('Amount due £0.00'));
 assert.ok(!strings.includes('Test bank instructions'));
});
test('Missed-event reconciliation receives a scheduled turn even with an older notification backlog',async()=>{
 // An earlier scheduled run keeps reading in the background after its request returns: let it finish first.
 for(let i=0;i<100&&srv.readSql("SELECT COUNT(*) AS n FROM quickbooks_events WHERE state='processing' OR (state='queued' AND retry_at<="+Date.now()+")")[0].n;i++)await new Promise(r=>setTimeout(r,100));
 await new Promise(r=>setTimeout(r,300));
 await srv.sqlAsync("UPDATE quickbooks_reconciliation SET updated_at=0,retry_at=0,lease_owner=NULL,lease_until=0;WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10) INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at) SELECT 'fairness-fixture:'||x,'production','1234567890','Invoice','999999','refresh',1,1 FROM n");
 const before=provider.state.calls.filter(call=>call.path.endsWith('/cdc')).length;await cron();
 assert.ok(provider.state.calls.filter(call=>call.path.endsWith('/cdc')).length>before);assert.equal(srv.readSql("SELECT COUNT(*) AS n FROM quickbooks_events WHERE event_key LIKE 'fairness-fixture:%' AND state='queued'")[0].n,10,'catch-up was not starved by the old queue');
 await srv.sqlAsync("DELETE FROM quickbooks_events WHERE event_key LIKE 'fairness-fixture:%'");
});
test('An admin losing access while a queued export is checked cannot create its remote invoice',async()=>{
 const invoice=await issued(),reviewed=await review(invoice),owner=(await ok('GET','/api/auth/me',undefined,OTHER)).body.user;
 let release;const wait=new Promise(resolve=>{release=resolve;});provider.state.readGate={path:'/query',wait,once:true};const before=posts().length;
 try{
  const sent=await ok('POST',root+`/invoices/${invoice.id}/export`,{fingerprint:reviewed.preview.fingerprint,connectionVersion:reviewed.connectionVersion,mappingVersion:reviewed.mappingVersion,modeVersion:reviewed.modeVersion,reviewed:true},OTHER);
  await ok('POST',root+'/exports/'+sent.body.export.id+'/process',{},OTHER);
  for(let i=0;i<200&&provider.state.readGate;i++)await new Promise(r=>setTimeout(r,10));assert.equal(provider.state.readGate,null,'worker reached provider identity check');
  await ok('PATCH','/api/admin/users/'+owner.id,{role:'staff'});release();
  const saved=await settled(sent.body.export.id);assert.equal(saved.state,'review',JSON.stringify(saved));assert.equal(posts().length,before);assert.match(saved.lastError,/Administrator access changed/);
 }finally{release();provider.state.readGate=null;await ok('PATCH','/api/admin/users/'+owner.id,{role:'admin'});}
});
test('A changed frozen request cannot be sent on retry, and customer invoice DTOs omit employee/payment notes',async()=>{
 const invoice=await issued();provider.state.rateLimitNext=true;const sent=await send(invoice),saved=await settled(sent.body.export.id);assert.equal(saved.state,'uncertain');const before=posts().length;
 await srv.sqlAsync("UPDATE quickbooks_exports SET payload='{}' WHERE id="+saved.id);const checked=await retry(saved);assert.equal(checked.state,'review');assert.match(checked.lastError,/saved export changed/);assert.equal(posts().length,before);
 await ok('PATCH',`/api/admin/wholesale/invoices/${invoice.id}/payment`,{ifVersion:invoice.payment.version,paid:true,reference:'INTERNAL-PAYMENT-REFERENCE'});
 for(const url of ['/api/wholesale/invoices/'+invoice.id,'/api/wholesale/orders/'+invoice.orderId+'/invoice']){const own=(await ok('GET',url,undefined,BUYER)).body.invoice;assert.equal(own.issuedBy,null);assert.equal(own.payment.reference,'');}
 const listed=(await ok('GET','/api/wholesale/invoices',undefined,BUYER)).body.invoices.find(value=>value.id===invoice.id);assert.equal(listed.issuedBy,null);assert.equal(listed.payment.reference,'');
});
test('Runtime backups preserve original operations and links while excluding credentials, leases and active Live state',async()=>{
 await srv.sqlAsync("INSERT INTO qb_history_aliases(realm,generation,local_id,remote_id,enabled,source,verified_at,evidence_id,display_name,mutation) VALUES('backup-test','old-generation','business','250',0,'reviewed',10,'','Private directory name','mutation-token')");
 const created=(await ok('POST','/api/admin/backups',{})).body,data=(await ok('GET','/api/admin/backups/'+created.backup.id)).body,qb=data.quickbooks;
 assert.equal(qb.mode,'disconnected-on-restore');assert.equal(qb.settings.active_environment,'sandbox');assert.equal(qb.settings.live_approval,null);assert.ok(qb.exports.length>=10);
 for(const row of qb.exports){assert.ok(row.request_id&&row.payload&&row.source_hash);assert.ok(!('lease_owner'in row));assert.ok(!('lease_until'in row));assert.ok(['linked','review'].includes(row.state));}
 for(const row of [...qb.events,...qb.reconciliation]){assert.ok(!('lease_owner'in row));assert.ok(!('lease_until'in row));}
 assert.deepEqual(qb.historyAliases.find(row=>row.realm==='backup-test'),{realm:'backup-test',generation:'old-generation',local_id:'business',remote_id:'250',enabled:0,source:'reviewed',verified_at:10,evidence_id:''});
 const serialized=JSON.stringify(qb);for(const secret of ['fake-access','fake-refresh','token_data','state_hash','client_secret'])assert.ok(!serialized.includes(secret),secret+' must be absent');
 const linked=qb.exports.find(row=>row.environment==='production'&&row.invoice_id===first.id);assert.ok(linked.remote_id);assert.ok(linked.company_name);assert.ok(qb.observations.some(row=>row.export_id===linked.id));
});
test('Payment backup retains providers and holds and restores in-flight applications and splits as uncertain',async()=>{
 await srv.sqlAsync(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
   amount_pence,requested_pence,status,created_at,updated_at,updated_by)
   VALUES('backup-hold','sandbox','1234567890','919','WS-BACKUP','fixture-business','3','GBP',1200,1200,'reserved',1,1,'fixture')`);
 await srv.sqlAsync(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,provider_invoice_id,
   connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,
   payment_token,amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,submitted_at,actor,created_at)
   VALUES('backup-application','backup-hold','sandbox','1234567890','919',12,'123','backup-generation',1,1,1,13,1,1,
   '2',1200,1200,1200,'{}','{}','fixture','sending',1,'fixture',1)`);
 await srv.sqlAsync(`INSERT INTO qb_payment_splits(id,environment,realm_id,payment_id,customer_id,local_customer_id,total_pence,
   receipt_version,payment_token,before_pence,after_pence,baseline,targets,provider,generation,connection_version,actor,created_at,status)
   VALUES('backup-split','sandbox','1234567890','920','3','fixture-business',600,1,'2',1000,400,'[]',
   '[{"invoiceId":12,"amountPence":600}]','fixture','backup-generation',1,'fixture',1,'sending')`);
 await srv.sqlAsync(`INSERT INTO qb_payment_evidence_holds(environment,realm_id,payment_id,customer_id,active,version,changed_at,changed_by)
   VALUES('sandbox','1234567890','921','3',1,2,3,'fixture')`);
 const created=(await ok('POST','/api/admin/backups',{})).body;
 const qb=(await ok('GET','/api/admin/backups/'+created.backup.id)).body.quickbooks;
 const application=qb.paymentApplications.find(row=>row.id==='backup-application');
 assert.equal(application.provider,'fixture');
 assert.equal(application.status,'uncertain');
 assert.equal(application.payment_id,'919');
 assert.equal(application.payload,'{}');
 assert.equal(qb.paymentReservations.find(row=>row.id==='backup-hold').amount_pence,1200);
 assert.equal(qb.paymentReservationAudit.find(row=>row.reservation_id==='backup-hold').status,'reserved');
 const split=qb.paymentSplits.find(row=>row.id==='backup-split');
 assert.deepEqual([split.status,split.provider,split.payment_id,split.total_pence],['uncertain','fixture','920',600]);
 assert.deepEqual(JSON.parse(split.targets),[{invoiceId:12,amountPence:600}]);
 assert.deepEqual(qb.paymentEvidenceHolds.find(row=>row.payment_id==='921'),{
  environment:'sandbox',realm_id:'1234567890',payment_id:'921',customer_id:'3',active:1,version:2,changed_at:3,changed_by:'fixture',
 });
 assert.equal(qb.settings.live_approval,null);
});
test('Export history pages original companies without mixing Sandbox and Live or losing invoice lookup after reconnect',async()=>{
 const initial=(await ok('GET',root+'/exports')).body.exports.length;
 await srv.sqlAsync(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<55) INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,created_at,updated_at) SELECT 'sandbox','previous-test-company','Previous sandbox',e.company_vat,10000+n.x,'history-test-'||n.x,e.fingerprint,e.payload,e.payload_hash,e.source_hash,e.created_by,e.preview,e.profiles,e.connection_generation,e.mapping_version,'review',e.created_at,e.updated_at FROM n CROSS JOIN quickbooks_exports e WHERE e.id=(SELECT MIN(id) FROM quickbooks_exports)`);
 let cursor=null;const found=[];do{const page=(await ok('GET',root+'/exports'+(cursor?'?cursor='+cursor:''))).body;assert.ok(page.exports.length<=50);found.push(...page.exports);cursor=page.nextCursor;}while(cursor);
 assert.equal(found.length,initial+55);assert.equal(new Set(found.map(row=>row.id)).size,found.length);assert.ok(found.every(row=>row.environment==='sandbox'));assert.equal(found.filter(row=>row.realmId==='previous-test-company').length,55);
 const old=(await ok('GET',root+'/exports?invoiceId=10001')).body.exports;assert.equal(old.length,1);assert.equal(old[0].realmId,'previous-test-company');assert.equal((await call('GET',root+'/exports?cursor=invalid')).status,400);
});
