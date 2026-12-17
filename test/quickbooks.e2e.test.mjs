import { openInvoiceDocument, openPaymentHub, selectInvoiceView } from "./admin-workspace-helpers.mjs";
import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// End-to-end accounting controls. Only the loopback simulator receives financial requests.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {startServer,SETUP_CODE} from './harness.mjs';
import {startQuickBooksProvider,quickBooksVars} from './quickbooks-provider.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
let srv,provider,browser,ADMIN,BUYER,customer,settings;
const root='/api/admin/wholesale/quickbooks';
const webhookToken='live-webhook-token-for-browser-tests';
async function api(method,path,body,cookie=ADMIN){const r=await fetch(srv.base+path,{method,redirect:'manual',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});const data=await r.json();assert.ok(r.ok,path+': '+JSON.stringify(data));return{data,cookie:(r.headers.getSetCookie().find(v=>/^sf(?:bb|_wholesale)_session=[\w-]/.test(v))||'').split(';')[0]};}
async function issued(reference = ""){
 const profile=(await api('GET','/api/wholesale/session',undefined,BUYER)).data.customer;
 const order=(await api('POST','/api/wholesale/orders',{requestId:crypto.randomUUID(),customerVersion:profile.version,delivery:'Roastery collection',reference,lines:[{productId:'brazil',pack:'kilo',grind:'beans',quantity:2,price:1800}]},BUYER)).data.order;
 return(await api('POST',`/api/admin/wholesale/orders/${order.id}/invoice`,{orderVersion:order.version,settingsVersion:settings.version,invoiceDate:'2026-11-10',supplyDate:'2026-11-09'})).data.invoice;
}
before(async()=>{
 provider=await startQuickBooksProvider();srv=await startServer({writeLimit:5000,vars:({base})=>({...quickBooksVars(provider.origin),QUICKBOOKS_REDIRECT_URI:base+root+'/callback',QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN:webhookToken})});
 ADMIN=(await api('POST','/api/auth/setup',{name:'QB UI Owner',username:'owner',password:'owner-password',code:SETUP_CODE},null)).cookie;
 customer=(await api('POST','/api/admin/wholesale/customers',{business:'Example QB Cafe',address:'Test address',postcode:'NR1 1AA',accountsEmail:'billing@example.test',status:'Active',paymentTerms:'net-30'})).data.customer;
 const account=(await api('POST',`/api/admin/wholesale/customers/${customer.id}/account`,{username:'ui.buyer'})).data;
 BUYER=(await api('POST','/api/wholesale/auth/change-password',{username:'ui.buyer',password:account.temporaryPassword,newPassword:'buyer-password'},null)).cookie;
 settings=(await api('PUT','/api/admin/wholesale/invoice-settings',{ifVersion:0,seller:{legalName:'Example UK Sandbox Ltd',address:'Test business address',vatNumber:'GB123456789',companyNumber:'',email:'',phone:''},priceBasis:'inclusive',vatRates:[{id:'standard',label:'Standard sales VAT',basisPoints:2000}],defaultCoffeeRateId:'standard',deliveryRateId:'standard',invoicePrefix:'SC-',firstInvoiceNumber:1,paymentInstructions:'Test instructions',confirmed:true})).data;
 browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
});
after(async()=>{await browser?.close();await srv?.stop();await provider?.stop();});
async function context(cookie,viewport,colorScheme){const context=await browser.newContext({viewport,colorScheme});const [name,value]=cookie.split('=');await context.addCookies([{name,value,url:srv.base}]);return context;}

test('Manual export review explains a number conflict and withholds the link action on a phone', {timeout:30000}, async () => {
 const invoice=await issued(),adminContext=await context(ADMIN,{width:393,height:852},'light');
 const page=await adminContext.newPage(),realmId='1234567890';
 const row={id:987,environment:'sandbox',realmId,companyName:'Example company',number:invoice.number,state:'review',createdAt:Date.now(),attempts:1,
  numberConflict:true,remoteId:'5100',lastError:`Number taken: ${invoice.number} belongs to Other Ledger Customer (£4,174.43) in QuickBooks. The export for Example QB Cafe is on hold.`};
 try{
  await page.route('**/quickbooks/status?**',async route=>{
   const response=await route.fetch(),data=await response.json();
   await route.fulfill({response,json:{...data,connection:{...data.connection,realmId}}});
  });
  await page.route('**/quickbooks/exports?**',route=>route.fulfill({json:{exports:[row]}}));
  await page.route('**/quickbooks/exports/987/review?**',route=>route.fulfill({json:{export:row,preview:{}}}));
  await page.goto(srv.base+'/admin#wholesale');
  await openPaymentHub(page);
  await selectInvoiceView(page,'invoices');
  await openInvoiceDocument(page, page.locator(`[data-act="wh-invoice-open"][data-id="${invoice.id}"]`));
  await page.getByRole('button',{name:'Open QuickBooks'}).click();
  const detail=page.locator('#qbExportDetail');
  await detail.getByText('Not linked',{exact:true}).waitFor();
  assert.equal(await detail.getByRole('button',{name:'Link existing invoice'}).count(),0);
  const retry=detail.getByRole('button',{name:'Review and retry original export'});
  assert.equal(await retry.getAttribute('aria-describedby'),'qbExportReason');
  assert.equal(await detail.locator('#qbExportReason').textContent(),row.lastError);
  await retry.focus();
  assert.equal(await retry.evaluate(button=>button===document.activeElement),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
 }finally{await adminContext.close();}
});

for(const [device,viewport]of [['phone',{width:393,height:852}],['ipad',{width:820,height:1180}],['desktop',{width:1440,height:1000}]])for(const colorScheme of ['light','dark']){
 test(`QuickBooks ${device} ${colorScheme}: tested Sandbox export, Live readiness, switching and customer balances`,{timeout:180000},async()=>{
  const invoice=await issued(),adminContext=await context(ADMIN,viewport,colorScheme),customerContext=await context(BUYER,viewport,colorScheme);
  const page=await adminContext.newPage(),buyer=await customerContext.newPage(),errors=[];for(const p of [page,buyer])p.on('pageerror',e=>errors.push(e.message));
  const shot=async(suffix,p=page)=>{assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'no horizontal overflow');if(process.env.WHOLESALE_SCREENSHOT_DIR){await mkdir(process.env.WHOLESALE_SCREENSHOT_DIR,{recursive:true});await p.screenshot({path:`${process.env.WHOLESALE_SCREENSHOT_DIR}/quickbooks-${device}-${colorScheme}-${suffix}.png`});}};
  const openMain=async()=>{await page.goto(srv.base+'/admin?test='+crypto.randomUUID()+'#settings/quickbooks');await page.getByRole('button',{name:'Manage QuickBooks',exact:true}).click();await page.locator('#qbConnectionForm').waitFor();};
  const openIssued=async()=>{if(!new URL(page.url()).hash.startsWith('#payment-hub'))await openPaymentHub(page);await selectInvoiceView(page, 'invoices');await openInvoiceDocument(page,page.locator(`[data-act="wh-invoice-open"][data-id="${invoice.id}"]`));};
  async function connect(scope='Sandbox'){
   await page.locator('#qbConnectionForm h3',{hasText:scope+' connection'}).waitFor();
   if(await page.locator('[data-sheet="qb-disconnect"]').count()){await page.locator('[data-sheet="qb-disconnect"]').click();await page.locator('#qbDisconnectForm button[type="submit"]').click();await page.locator('[data-sheet="qb-connect"]').waitFor();}
   await page.locator('[data-sheet="qb-connect"]').click();await page.locator('#qbConfirmCompany').waitFor();assert.match(await page.locator('#qbConnectionForm').textContent(),new RegExp('Example UK '+scope+' Ltd'));
   await page.locator('#qbVatNumber').fill('GB123456789');await page.locator('#qbConfirmCompany').check();await page.locator('#qbConnectionForm button[type="submit"]').click();await page.locator('[data-sheet="qb-browse"]').first().waitFor();
   assert.equal(new URL(page.url()).search,'','OAuth parameters are removed after being captured');
  }
  async function map(){
   await page.locator('#qbMappingForm').waitFor();
   async function choose(key,id){await page.locator(`[data-sheet="qb-choice"][data-key="${key}"]`).click();await page.locator(`#qbReferenceList [data-id="${id}"]`).click();await page.locator('#qbMappingForm').waitFor();}
   const unlinked=await page.locator('[data-key="customerId"]').textContent();if(!/Example customer|Reference #/.test(unlinked))assert.match(unlinked,/Add or match automatically/,'the customer can be left for automatic invoicing to find or add');
   await choose('customerId','3');await choose('coffeeItemId','50');await choose('deliveryItemId','51');await choose('termId','30');await page.locator('[data-sheet="qb-tax"]').click();await page.locator('#qbReferenceList [data-id="3"]').click();
   assert.match(await page.locator('[data-key="customerId"]').textContent(),/Example customer 3/,'same numeric customer and VAT IDs retain separate names');
   await page.locator('#qbMappingReview').check();await shot('mappings');await page.locator('#qbMappingForm button[type="submit"]').click();await page.locator('#qbInvoicePreview').waitFor();
  }
  async function send(){
   assert.match(await page.locator('#qbInvoicePreview').textContent(),/No invoice has been sent/);assert.match(await page.locator('#qbInvoicePreview').textContent(),/£36.00/);
   const posts=provider.state.calls.filter(call=>call.method==='POST'&&call.path.endsWith('/invoice')).length;
   await page.locator('#qbInvoicePreview button[type="submit"]').click();assert.equal(provider.state.calls.filter(call=>call.method==='POST'&&call.path.endsWith('/invoice')).length,posts,'native review checkbox gates sending');
   await page.locator('#qbExportReview').check();await shot('review');await page.locator('#qbInvoicePreview button[type="submit"]').click();await page.locator('#qbExportState',{hasText:'Linked'}).waitFor();await shot('linked');
  }
  try{
   await openMain();await connect();await shot('connection');
   await page.locator('[data-sheet="qb-readiness"]').click();await page.locator('#qbLiveReview').waitFor();assert.equal((await api('GET',root+'/status')).data.activeEnvironment,'sandbox','opening Live readiness does not activate Live');await shot('readiness');await page.locator('#qbLiveReview [data-sheet="wi-back"]').first().click();
   await page.locator('[data-sheet="qb-browse"][data-kind="customer"]').click();await page.locator('#qbReferenceList .qb-reference-row').first().waitFor();assert.equal(await page.locator('#qbReferenceList .qb-reference-row').count(),100);await page.locator('[data-sheet="qb-next"]').click();await page.waitForFunction(()=>document.querySelectorAll('#qbReferenceList .qb-reference-row').length===1);await page.locator('#qbReferenceList [data-sheet="wi-back"]').first().click();
   await page.locator('#qbConnectionForm [data-sheet="wi-back"]').first().click();await openIssued();await page.locator('[data-sheet="wi-quickbooks"]').click();await map();await send();
   const sandbox=(await api('GET',root+'/exports?environment=sandbox&invoiceId='+invoice.id)).data.exports[0];
   provider.state.pay('sandbox',sandbox.remoteId,18);await page.locator('[data-sheet="qb-balance"]').click();await page.locator('#qbExportDetail strong',{hasText:'Part paid'}).waitFor();
   provider.state.pay('sandbox',sandbox.remoteId,0);await page.locator('[data-sheet="qb-balance"]').click();await page.locator('#qbExportDetail strong',{hasText:/^Paid$/}).waitFor();
   assert.equal((await api('GET','/api/wholesale/invoices/'+invoice.id,undefined,BUYER)).data.invoice.payment.paid,false,'Sandbox testing never alters customer payment status');
   await openMain();await page.locator('[data-sheet="qb-scope"]').click();await connect('Live');await page.locator('[data-sheet="qb-map-invoice"]').click();await page.locator(`[data-sheet="qb-pick-invoice"][data-id="${invoice.id}"]`).click();await map();
   assert.equal(await page.locator('#qbInvoicePreview button[type="submit"]').count(),0,'Live setup remains a review while Sandbox is active');
   await page.locator('[data-sheet="qb-setup"]').click();await page.locator('[data-sheet="qb-readiness"]').click();await page.locator('#qbLiveReview button[type="submit"]').waitFor();
   for(const checkbox of await page.locator('[data-attestation]').all())await checkbox.check();await shot('live-review');await page.locator('#qbLiveReview button[type="submit"]').click();await page.locator('[data-sheet="qb-activate-live"]').click();await page.locator('#qbSwitchReview').check();await page.locator('#qbModeForm button[type="submit"]').click();await page.locator('[data-sheet="qb-mode"][data-mode="production"][aria-pressed="true"]').waitFor();
   await shot('live');await page.locator('#qbConnectionForm [data-sheet="wi-back"]').first().click();
   // Returning from setup can reopen the invoice picker; a fresh page makes this a new invoice action.
   await page.goto(srv.base+'/admin?test='+crypto.randomUUID()+'#wholesale');await openPaymentHub(page);await openIssued();await page.locator('[data-sheet="wi-quickbooks"]').click();await page.locator('#qbMappingReview').check();await page.locator('#qbMappingForm button[type="submit"]').click();await send();
   const live=(await api('GET',root+'/exports?environment=production&invoiceId='+invoice.id)).data.exports[0];provider.state.pay('production',live.remoteId,20);
   await page.locator('[data-sheet="qb-balance"]').click();await page.locator('#qbExportDetail strong',{hasText:'Part paid'}).waitFor();await page.locator('#qbExportDetail [data-sheet="wi-back"]').first().click();await page.locator('#wiIssuedInvoice').waitFor();assert.equal(await page.locator('[data-sheet="wi-payment"]').count(),0,'QuickBooks owns payment recording after a Live link');assert.match(await page.locator('#wiIssuedInvoice').textContent(),/£20.00/);
   await openMain();await page.locator('[data-sheet="qb-mode"][data-mode="sandbox"]').click();await page.locator('#qbSwitchReview').check();await page.locator('#qbModeForm button[type="submit"]').click();await page.locator('[data-sheet="qb-mode"][data-mode="sandbox"][aria-pressed="true"]').waitFor();
   await page.getByRole('link',{name:'Open accounting activity in Payment Hub'}).click();await page.getByRole('button',{name:'Open QuickBooks activity',exact:true}).click();await page.locator('[data-sheet="qb-history"]').click();await page.locator('#qbExportHistory').waitFor();await shot('history');
   await buyer.goto(srv.base+'/wholesale/');await buyer.locator('#products article').first().waitFor();await openWholesaleOrders(buyer);await buyer.locator('#history-invoices').click();const card=buyer.locator(`[data-customer-invoice="${invoice.id}"]`);await card.waitFor();assert.match(await card.textContent(),/Part paid/);assert.match(await card.textContent(),/Remaining balance\s+£20.00/);assert.match(await card.textContent(),/Payment status checked/);await shot('customer-partial',buyer);
   // Live refresh stays available while Sandbox is active and targets the existing Live link.
   await page.goto(srv.base+'/admin?test='+crypto.randomUUID()+'#wholesale');await openPaymentHub(page);await openIssued();await page.locator('[data-sheet="wi-quickbooks"]').click();await page.locator('#sheetTitle',{hasText:'QuickBooks Live'}).waitFor();provider.state.pay('production',live.remoteId,0);await page.locator('[data-sheet="qb-balance"]').click();await page.locator('#qbExportDetail strong',{hasText:/^Paid$/}).waitFor();await buyer.locator('#refresh-invoices').click();await card.locator('.invoice-state.paid').waitFor();assert.equal(await card.locator('.invoice-balance').count(),0);assert.ok(!(await card.textContent()).includes('Not set'));
   const paymentId='950'+invoice.id;
   const remote=provider.state.invoices.production.get(live.remoteId);
   if(device==='phone'&&colorScheme==='light'){
    remote.BillAddr.Line2='Updated billing address';
    srv.sql(`UPDATE quickbooks_observations SET status='review',outstanding_pence=NULL,paid_pence=NULL,reason='Previous verification failed' WHERE export_id=${live.id}`);
    await page.goto(srv.base+'/admin?test='+crypto.randomUUID()+'#wholesale');
    await openPaymentHub(page);
    await openIssued();
    await page.locator('#wiIssuedInvoice .wi-issued-status').getByText('Paid',{exact:true}).waitFor();
    await page.getByRole('region',{name:'QuickBooks balance'}).getByText('The QuickBooks billing address differs from the issued invoice.').waitFor();
    await page.locator('[data-sheet="wi-quickbooks"]').click();
    await page.locator('#qbExportDetail strong',{hasText:/^Paid$/}).waitFor();
   }
   remote.LinkedTxn=[{TxnType:'Payment',TxnId:paymentId}];
   await api('POST',root+'/exports/'+live.id+'/refresh?environment=production',{});
   provider.state.pay('production',live.remoteId,36);
   remote.LinkedTxn=[];
   provider.state.payments.production.set(paymentId,{Id:paymentId,TotalAmt:0,PrivateNote:'Voided',Line:[]});
   const notification=JSON.stringify([{specversion:'1.0',id:'void-'+paymentId,type:'qbo.payment.voided.v1',intuitaccountid:'1234567890',intuitentityid:paymentId}]);
   const signature=createHmac('sha256',webhookToken).update(notification).digest('base64');
   const received=await fetch(srv.base+'/api/quickbooks/webhook/production',{method:'POST',headers:{'content-type':'application/json','intuit-signature':signature},body:notification});
   assert.equal(received.status,200);
   await page.waitForFunction(async({url,id})=>{
    const response=await fetch(url);
    const result=await response.json();
    return result.export?.invoiceId===id&&result.export.observation?.payment_voided===1;
   },{url:root+'/exports/'+live.id+'?environment=production',id:invoice.id});
   await page.locator('[data-sheet="qb-balance"]').click();
   await page.locator('#qbExportDetail').getByText('Payment voided in QuickBooks.',{exact:true}).waitFor();
   await buyer.locator('#refresh-invoices').click();
   await card.getByText('Payment voided',{exact:true}).waitFor();
   assert.match(await card.locator('.invoice-balance').textContent(),/£36\.00/);

   provider.state.pay('production',live.remoteId,0);
   remote.TotalAmt=0;
   remote.PrivateNote='Voided\n'+remote.PrivateNote;
   remote.Line=[];
   await page.locator('[data-sheet="qb-balance"]').click();
   await page.locator('#qbExportDetail strong',{hasText:/^Voided$/}).waitFor();
   await page.locator('#qbExportDetail [data-sheet="wi-back"]').first().click();
   await page.locator('#wiIssuedInvoice .wi-issued-status').getByText('Voided',{exact:true}).waitFor();
   assert.match(await page.locator('#wiIssuedInvoice').textContent(),/£0\.00 due/);
   assert.equal(await page.locator('#wiIssuedInvoice').getByRole('heading',{name:'How to pay'}).count(),0);
   await buyer.locator('#refresh-invoices').click();
   await card.getByText('Voided',{exact:true}).waitFor();
   await card.getByText('Payment history, receipts and details',{exact:true}).click();
   await card.getByRole('heading',{name:'Payment history',exact:true}).waitFor();
   assert.equal(await card.locator('[data-payment-instructions]').count(),0);
   assert.equal(await card.locator('[data-invoice-pdf]').getAttribute('href'),'/api/wholesale/invoices/'+invoice.id+'/pdf');
   assert.match(await card.textContent(),/£0\.00 due/);
   assert.equal(await card.getByText('How to pay',{exact:true}).count(),0);
   assert.deepEqual(errors,[]);const storage=await page.evaluate(()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}}));assert.ok(!storage.includes('fake-access'));assert.ok(!storage.includes('fake-refresh'));
  }finally{await adminContext.close();await customerContext.close();}
 });
}

test("QuickBooks desktop light keeps the requested invoice open across a live register refresh", { timeout: 45000 }, async () => {
  const invoice = await issued(), admin = await context(ADMIN, { width: 1440, height: 1000 }, "light");
  const page = await admin.newPage(), live = Promise.withResolvers(), pending = Promise.withResolvers();
  try {
    await page.routeWebSocket("**/api/live*", socket => live.resolve(socket));
    await page.goto(srv.base + "/admin#payment-hub/invoices");
    const open = page.locator(`#iwRegisterPreview [data-act="wh-invoice-document"][data-id="${invoice.id}"]`);
    await open.waitFor();
    const original = await open.elementHandle();
    // Hold the document request while the live refresh independently re-reads the same invoice.
    await page.route(`**/api/admin/wholesale/invoices/${invoice.id}`, route => pending.resolve(route), { times: 1 });
    await open.click();
    const documentRequest = await pending.promise;
    (await live.promise).send(JSON.stringify({ accounts: 999999, rota: 1, docs: 1 }));
    await page.waitForFunction(button => !button.isConnected, original);
    await open.waitFor();
    await documentRequest.continue();
    const sheet = page.locator("#wiIssuedInvoice");
    await sheet.getByRole("button", { name: "Open QuickBooks" }).waitFor();
    assert.match(await sheet.locator("#sheetTitle").textContent(), new RegExp(invoice.number));
    await sheet.getByRole("button", { name: "Close invoice window" }).click();
    await open.and(page.locator(":focus")).waitFor();
  } finally {
    await admin.close();
  }
});

const browserQuickBooks = (environment, path, method = "GET", body) =>
  api(method, root + path + (path.includes("?") ? "&" : "?") + "environment=" + environment, body).then(result => result.data);

async function postBrowserFixture(invoice, environment) {
  const reviewed = await browserQuickBooks(environment, `/invoices/${invoice.id}/preview`);
  assert.equal(reviewed.exportReady, true, JSON.stringify(reviewed.exportReasons));
  const { export: queued } = await browserQuickBooks(environment, `/invoices/${invoice.id}/export`, "POST", {
    fingerprint: reviewed.preview.fingerprint, connectionVersion: reviewed.connectionVersion,
    mappingVersion: reviewed.mappingVersion, modeVersion: reviewed.modeVersion, reviewed: true,
  });
  await browserQuickBooks(environment, `/exports/${queued.id}/process`, "POST", {});
  let saved;
  for (let attempt = 0; attempt < 100; attempt++) {
    ({ export: saved } = await browserQuickBooks(environment, `/exports/${queued.id}`));
    if (["linked", "uncertain", "review"].includes(saved.state)) return saved;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`Export did not settle: ${JSON.stringify(saved)}`);
}

async function prepareRecoveryLive() {
  for (const environment of ["sandbox", "production"]) {
    let { connection } = await browserQuickBooks(environment, "/status");
    if (connection.status === "connected") continue;
    const { authorizeUrl } = await browserQuickBooks(environment, "/connect", "POST", {});
    const nonce = new URL(authorizeUrl).searchParams.get("state");
    const callback = await fetch(srv.base + root + `/callback?code=test-code&realmId=1234567890&state=${nonce}`, {
      headers: { cookie: ADMIN }, redirect: "manual",
    });
    assert.equal(callback.status, 303, await callback.text());
    ({ connection } = await browserQuickBooks(environment, "/status"));
    await browserQuickBooks(environment, "/confirm", "POST", { ifVersion: connection.version, vatNumber: "GB123456789", confirmed: true });
    const mappings = await browserQuickBooks(environment, "/mappings");
    await browserQuickBooks(environment, "/mappings", "PUT", {
      ifVersion: mappings.version, connectionVersion: mappings.connectionVersion, customer: { localId: customer.id, quickbooksId: "3" },
      coffeeItemId: "50", deliveryItemId: "51", taxMappings: [{ rateId: "standard", basisPoints: 2000, taxCodeId: "3" }],
      term: { localId: "net-30", quickbooksId: "30" }, reviewed: true,
    });
  }
  let ready = await browserQuickBooks("production", "/readiness");
  if (ready.checks.some(check => !check.ok)) {
    const invoice = await issued("TEST-RECOVERY-SANDBOX");
    const saved = await postBrowserFixture(invoice, "sandbox");
    assert.equal(saved.state, "linked");
    for (const balance of [18, 0]) {
      provider.state.pay("sandbox", saved.remoteId, balance);
      await browserQuickBooks("sandbox", `/exports/${saved.id}/refresh`, "POST", {});
    }
    ready = await browserQuickBooks("production", "/readiness");
  }
  if (!ready.ready) {
    ready = await browserQuickBooks("production", "/approve-live", "POST", {
      ifVersion: ready.modeVersion, connectionVersion: ready.connectionVersion, fingerprint: ready.fingerprint,
      reviewed: true, attestations: { company: true, vat: true, rounding: true, payments: true, fees: true },
    });
  }
  await browserQuickBooks("production", "/mode", "PUT", { ifVersion: ready.modeVersion, environment: "production", reviewed: true });
}

test("Today posting recovery checks a real provider on phone and desktop and confirms a retry separately", { timeout: 120000 }, async () => {
  await prepareRecoveryLive();
  const writes = () => provider.state.calls.filter(call => call.method === "POST" && /\/(invoice(?:\/\d+\/send)?|resend)$/.test(call.path));
  const issueFor = async ({ page, recoverBy, invoice, device, baseline }) => {
    await page.goto(srv.base + "/admin#wholesale");
    await openPaymentHub(page);
    await selectInvoiceView(page, "today");
    const row = page.locator(".iw-item").filter({ hasText: invoice.number }).filter({
      has: page.getByRole("button", { name: "Review invoice", exact: true }),
    });
    const open = row.getByRole("button", { name: "Review invoice", exact: true });
    await open.click();
    const panel = page.getByRole("region", { name: "QuickBooks posting", exact: true });
    await panel.waitFor();
    assert.equal(await panel.getByRole("heading", { name: "QuickBooks posting", exact: true }).evaluate(heading => document.activeElement === heading), true);
    assert.match(await panel.textContent(), new RegExp(invoice.orderReference));
    assert.equal(await panel.getByText("Customer email", { exact: true }).count(), 1);
    const check = panel.getByRole("button", { name: "Check QuickBooks", exact: true });
    const fits = async (action, name) => {
      await action.scrollIntoViewIfNeeded();
      assert.equal(await action.evaluate(button => {
        const box = button.getBoundingClientRect();
        return box.width >= 44 && box.height >= 40 && box.left >= 0 && box.right <= innerWidth + 1 &&
          box.top >= 0 && box.bottom <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth + 1 &&
          button.scrollWidth <= button.clientWidth + 1;
      }), true, `${name} fits and can be tapped at the ${device} viewport`);
    };
    const checkViaPage = async (button, expected) => {
      const response = page.waitForResponse(value => value.url().includes("/recovery-check?") && value.request().method() === "POST");
      await button.click();
      const checked = await response;
      const body = await checked.json();
      assert.equal(checked.status(), 200, JSON.stringify(body));
      assert.equal(body.recovery.state, expected);
    };
    const screenshot = async name => {
      const folder = process.env.WHOLESALE_SCREENSHOT_DIR;
      if (!folder) return;
      await mkdir(folder, { recursive: true });
      await page.screenshot({ path: `${folder}/invoice-recovery-${device}-${name}.png` });
    };
    const rowBox = await row.boundingBox(), panelBox = await panel.boundingBox();
    assert.ok(rowBox && panelBox);
    if (device === "phone") assert.ok(panelBox.y >= rowBox.y + rowBox.height - 1, "the recovery panel follows the invoice on a phone");
    else assert.ok(panelBox.x >= rowBox.x + rowBox.width - 1, "the recovery panel is beside the invoice on desktop");
    await fits(check, "Check QuickBooks");
    await screenshot(recoverBy === "retry" ? "retry-initial" : "unconfirmed");

    const todayPath = /\/api\/admin\/wholesale\/invoicing\/today(?:\?.*)?$/;
    const allowRefresh = Promise.withResolvers();
    let finishRefresh, viewResult;
    const holdTodayRefresh = route => {
      finishRefresh = allowRefresh.promise.then(() => route.continue());
      return finishRefresh;
    };
    await page.route(todayPath, holdTodayRefresh, { times: 1 });
    const refreshStarted = page.waitForRequest(todayPath, { timeout: 30000 });
    // Report a missing Today refresh below, after the posting result has been checked.
    void refreshStarted.catch(() => {});
    try {
      if (recoverBy === "retry") {
        await checkViaPage(check, "retryable");
        const retry = panel.getByRole("button", { name: "Retry same invoice", exact: true });
        await retry.waitFor();
        assert.equal(writes().length, baseline, "a verified check didn't send an invoice");
        await fits(retry, "Retry same invoice");
        await retry.click();
        await panel.getByRole("heading", { name: "Retry QuickBooks posting?", exact: true }).waitFor();
        const confirm = panel.getByRole("button", { name: "Confirm retry", exact: true });
        await fits(confirm, "Confirm retry");
        await screenshot("retry-confirmation");
        assert.equal(writes().length, baseline, "opening the confirmation didn't send an invoice");
        await panel.getByRole("button", { name: "Back", exact: true }).click();
        await confirm.waitFor({ state: "hidden" });
        assert.equal(writes().length, baseline);
        await retry.click();
        await confirm.click();
        await panel.getByRole("heading", { name: "Posted to QuickBooks", exact: true }).waitFor();
        assert.equal(writes().length, baseline + 1);
        assert.equal(writes().at(-1).query, writes().at(-2).query);
        assert.equal(writes().at(-1).body, writes().at(-2).body);
      } else {
        if (device === "phone") {
          provider.state.fail = { path: "/production/v3/company/1234567890/query", status: 503 };
          try {
            await checkViaPage(check, "unavailable");
            await panel.getByRole("heading", { name: "QuickBooks unavailable", exact: true }).waitFor();
            const again = panel.getByRole("button", { name: "Check again", exact: true });
            await fits(again, "Check again");
            await screenshot("unavailable");
            assert.equal(await panel.getByRole("button", { name: "Retry same invoice" }).count(), 0);
            assert.equal(writes().length, baseline);
          } finally {
            provider.state.fail = null;
          }
          await checkViaPage(panel.getByRole("button", { name: "Check again", exact: true }), "linked");
        } else {
          await checkViaPage(check, "linked");
        }
        await panel.getByRole("heading", { name: "Linked to existing invoice", exact: true }).waitFor();
        assert.equal(writes().length, baseline);
      }
      const email = panel.locator(".iw-recovery-delivery > div").filter({ hasText: "Customer email" });
      await email.getByText("Pending", { exact: true }).waitFor();
      await screenshot(recoverBy === "retry" ? "posted" : "linked");
      const resolvedHeading = page.getByRole("heading", { name: "Resolved today", exact: true });
      await resolvedHeading.waitFor();
      assert.equal(await row.count(), 0);
      viewResult = page.locator(".iw-item").filter({ hasText: invoice.number }).getByRole("button", { name: "View result", exact: true });
      await refreshStarted;
      await panel.getByRole("button", { name: "Close invoice review" }).click();
      await panel.waitFor({ state: "hidden" });
      await viewResult.and(page.locator(":focus")).waitFor();
      const original = await viewResult.elementHandle();
      const search = page.getByRole("searchbox", { name: "Search Payment Hub" });
      const moveFocus = device === "desktop" && recoverBy === "check";
      if (moveFocus) {
        await page.getByText("Find work", { exact: true }).click();
        await search.focus();
        await search.and(page.locator(":focus")).waitFor();
        // Keep the edit local so a debounced search cannot mask the pending Today refresh.
        await search.evaluate((input, number) => {
          input.setRangeText(number, 0, input.value.length);
          input.setSelectionRange(1, 3);
        }, invoice.number);
      }
      allowRefresh.resolve();
      await page.waitForFunction(button => !button.isConnected, original);
      await original.dispose();
      // The refresh replaces the button, so check its identity and focus in a single lookup.
      await (moveFocus ? search : viewResult).and(page.locator(":focus")).waitFor();
      if (moveFocus) {
        assert.deepEqual(await search.evaluate(input => [input.value, input.selectionStart, input.selectionEnd]), [invoice.number, 1, 3]);
      }
    } finally {
      allowRefresh.resolve();
      try { await finishRefresh; }
      finally { await page.unroute(todayPath, holdTodayRefresh); }
    }
    await page.reload();
    await openPaymentHub(page);
    await selectInvoiceView(page, "today");
    await viewResult.click();
    await panel.getByRole("heading", { name: recoverBy === "retry" ? "Posted to QuickBooks" : "Linked to existing invoice", exact: true }).waitFor();
    assert.equal(await panel.getByText("Customer email", { exact: true }).count(), 1);
    assert.equal(writes().length, baseline + (recoverBy === "retry" ? 1 : 0));
    await panel.getByRole("button", { name: "Close invoice review" }).click();
  };

  for (const [device, viewport, colorScheme] of [
    ["phone", { width: 390, height: 844 }, "dark"],
    ["desktop", { width: 1440, height: 1000 }, "light"],
  ]) {
    const admin = await browser.newContext({ viewport, colorScheme, isMobile: device === "phone", hasTouch: device === "phone" });
    const [name, value] = ADMIN.split("=");
    await admin.addCookies([{ name, value, url: srv.base }]);
    const page = await admin.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      const invoice = await issued(`TEST-RECOVERY-${device.toUpperCase()}`);
      const baseline = writes().length;
      provider.state.dropCreateResponse = true;
      try {
        assert.equal((await postBrowserFixture(invoice, "production")).state, "uncertain");
      } finally {
        provider.state.dropCreateResponse = false;
      }
      assert.equal(writes().length, baseline + 1);
      await issueFor({ page, recoverBy: "check", invoice, device, baseline: baseline + 1 });

      if (device === "desktop") {
        const refused = await issued("TEST-RECOVERY-RETRY");
        const beforeRejected = writes().length;
        provider.state.rejectNextInvoiceToken = true;
        try {
          assert.equal((await postBrowserFixture(refused, "production")).state, "review");
        } finally {
          provider.state.rejectNextInvoiceToken = false;
        }
        assert.equal(writes().length, beforeRejected + 1);
        await issueFor({ page, recoverBy: "retry", invoice: refused, device, baseline: beforeRejected + 1 });
      }
      assert.deepEqual(errors, []);
    } finally {
      await admin.close();
    }
  }
});
