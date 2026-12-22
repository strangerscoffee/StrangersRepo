import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {startServer,SETUP_CODE} from './harness.mjs';
import {applyAdminSearchFilters, selectInvoiceView} from './admin-workspace-helpers.mjs';
// Production assets may use a content-addressed release path; fault injection
// and message assertions should target the same logical asset in either build.
const logicalPath = pathname => pathname.replace(/^\/_releases\/[a-f0-9]{20}(?=\/)/, '');
const logicalError = message => message.replace(/^Couldn't load (\S+)$/, (_, path) => "Couldn't load " + logicalPath(path));
const {chromium}=createRequire(import.meta.url)('playwright');let srv,browser,admin;
before(async()=>{
 srv=await startServer({writeLimit:5000});const r=await fetch(srv.base+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Asset Owner',username:'assets.owner',password:'asset-test-password',code:SETUP_CODE})});assert.equal(r.status,200);admin=r.headers.getSetCookie().find(c=>/^sfbb_session=[\w-]/.test(c)).split(';')[0];browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
});
after(async()=>{await browser?.close();await srv?.stop();});
async function context(viewport={width:393,height:852},colorScheme='light'){
 const ctx=await browser.newContext({viewport,colorScheme}),[name,value]=admin.split('=');await ctx.addCookies([{name,value,url:srv.base}]);return ctx;
}
for(const [device,viewport] of [['phone',{width:393,height:852}],['iPad',{width:1180,height:820}]])for(const colorScheme of ['light','dark']){
 test(`Admin recovers one lost core and stylesheet request on ${device} ${colorScheme}`,async()=>{
  const ctx=await context(viewport,colorScheme),page=await ctx.newPage(),errors=[],reports=[],counts=new Map();page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{const path=logicalPath(new URL(route.request().url()).pathname);if(path==='/api/errors'){reports.push(route.request().postDataJSON());await route.fulfill({json:{code:'synthetic'}});return;}if(path==='/shared/core.js'||path==='/shared/focus.js'||path.endsWith('.css')){const n=counts.get(path)||0;counts.set(path,n+1);if(!n){await route.abort('failed');return;}}await route.continue();});
  try{await page.goto(srv.base+'/admin#wholesale');await page.getByRole('heading',{name:'Orders & dispatch',exact:true}).waitFor();assert.equal(await page.locator('#sc-error').count(),0);assert.deepEqual(errors,[]);assert.deepEqual(reports,[]);assert.equal(counts.get('/shared/core.js'),2);assert.equal(counts.get('/shared/focus.js'),2);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);if(process.env.SHOT_DIR){await mkdir(process.env.SHOT_DIR,{recursive:true});await page.screenshot({path:process.env.SHOT_DIR+`/admin-recovered-${device}-${colorScheme}.png`,fullPage:true});}}
  catch(error){console.error('Asset recovery diagnostic',JSON.stringify({url:page.url(),text:(await page.locator('body').innerText()).slice(0,1600),errors,reports,counts:[...counts]}));throw error;}
  finally{await ctx.close();}
 });
}
test('a persistent core failure stops dependants and reports the original failure once',async()=>{
 const ctx=await context(),page=await ctx.newPage(),errors=[],reports=[],calls=[];let attempts=0;page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>calls.push(logicalPath(new URL(r.url()).pathname)));
 await page.route('**/shared/core.js*',async route=>{attempts++;await route.abort('failed');});await page.route('**/api/errors',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({json:{code:'synthetic'}});});
 try{await page.goto(srv.base+'/admin');await page.locator('#sc-error').waitFor();await page.getByRole('button',{name:'Hide'}).click();await page.locator('#main').getByRole('button',{name:'Reload Admin'}).waitFor();assert.equal(attempts,2);assert.equal(await page.evaluate(()=>typeof SCWholesalePacking),'undefined');assert.equal(calls.includes('/shared/wholesale-packing.js'),false);assert.deepEqual(errors,[]);assert.equal(reports.length,1);assert.equal(logicalError(reports[0].message),"Couldn't load /shared/core.js");assert.equal(calls.some(p=>p.startsWith('/api/admin/')),false);}
 finally{await ctx.close();}
});
test('a remembered Admin page after session loss loads its code and returns to sign-in without SC errors',async()=>{
 const ctx=await context(),page=await ctx.newPage(),errors=[],paths=[];page.on('pageerror',e=>errors.push(e.message));const r=await fetch(srv.base+'/admin',{headers:{cookie:admin}}),html=await r.text();await ctx.clearCookies();await page.route(srv.base+'/admin',async route=>route.fulfill({contentType:'text/html',body:html}));
 page.on('request', request=>paths.push(new URL(request.url()).pathname));
 await page.addInitScript(() => {
  if (location.pathname === '/admin') addEventListener('pagehide', () => {
   sessionStorage.setItem('sickness-module-at-exit', typeof window.AdminSickness);
  });
 });
 try{await page.goto(srv.base+'/admin#sickness');await page.waitForURL(/\/signin/);assert.deepEqual(errors,[]);assert.equal(await page.locator('#sc-error').count(),0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('sickness-module-at-exit')), 'undefined',
   'the public script can preload, but an expired session never executes the sickness module');
  assert.deepEqual(paths.filter(path => path.startsWith('/api/admin/') || path.startsWith('/api/rota/')), [],
   'an expired session never requests private workspace data');
 }
 finally{await ctx.close();}
});
test('a stylesheet that fails twice stays visible as one real error while core startup completes',async()=>{
 const ctx=await context(),page=await ctx.newPage(),reports=[],errors=[];let attempts=0;page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/theme.css*',async route=>{attempts++;await route.abort('failed');});await page.route('**/api/errors',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({json:{code:'synthetic'}});});
 try{await page.goto(srv.base+'/admin#wholesale');await page.getByRole('heading',{name:'Orders & dispatch',exact:true}).waitFor();await page.locator('#sc-error').waitFor();assert.equal(attempts,2);assert.deepEqual(errors,[]);assert.equal(reports.length,1);assert.equal(logicalError(reports[0].message),"Couldn't load /theme.css");}
 finally{await ctx.close();}
});

test('Overview loads its own assets and switching sections loads the requested workspace',async()=>{
 const ctx=await context({width:1440,height:900}),page=await ctx.newPage(),paths=[];
 page.on('request',request=>paths.push(new URL(request.url()).pathname));
 try {
  await page.goto(srv.base+'/admin');
  await page.locator('#main[aria-busy="false"] .admin-overview').waitFor();
  const heavySections=/(?:wholesale[^/]*|consumer[^/]*|royal-mail[^/]*|dispatch-queue|quickbooks|payment-hub[^/]*)\.(?:js|css)$/;
  assert.deepEqual(paths.filter(path=>heavySections.test(path)),[],'no Wholesale, Payment Hub, Royal Mail or Consumer scripts or styles on Overview');
  assert.ok(paths.some(path=>path.endsWith('/admin/overview.js')));

  const nav=page.locator('#sideNav');
  const open = page.getByRole('button', { name: 'Open order queue' });
  await open.hover();
  await open.focus();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.deepEqual(paths.filter(path => heavySections.test(path)), [], 'hover and restored focus leave other workspaces cold');
  await page.mouse.down();
  await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname.endsWith('/admin/wholesale.js')));
  assert.equal(await page.evaluate(() => typeof WholesaleAdmin), 'undefined');
  assert.equal(paths.some(path => path.startsWith('/api/admin/wholesale')), false, 'pressing warms files without opening the order queue');
  await page.mouse.up();
  await page.getByRole('heading',{name:'Orders & dispatch',exact:true}).waitFor();
  assert.ok(paths.some(path=>path.endsWith('/admin/wholesale.js')));
  for(const feature of ['consumer','royal-mail-labels','wholesale-invoices','payment-hub-allocation','payment-hub-receipts','wholesale-boxes','dispatch-queue','wholesale-shipping']){
   assert.equal(paths.some(path => path.endsWith('/'+feature+'.js') || path.endsWith('/'+feature+'.css')), false, feature+' is deferred on the Orders route');
  }

  const loaded=paths.filter(path=>path.endsWith('/admin/wholesale.js')).length;
  await nav.locator('button[data-go="overview"]').click();
  await page.locator('#main[aria-busy="false"] .admin-overview').waitFor();
  await nav.getByRole('button',{name:'Orders',exact:true}).click();
  await page.getByRole('heading',{name:'Orders & dispatch',exact:true}).waitFor();
  assert.equal(paths.filter(path=>path.endsWith('/admin/wholesale.js')).length,loaded,'a return visit reuses the loaded section');
  await page.getByRole('button', { name: 'Postal stages', exact: true }).click();
  await page.locator('#wDispatchQueue .dq').waitFor();
  for (const extension of ['.js', '.css']) assert.ok(paths.some(path => path.endsWith('/shared/dispatch-queue'+extension)));
  assert.equal(paths.some(path => /\/(?:wholesale-boxes|wholesale-shipping)\.(?:js|css)$/.test(path)), false, 'the queue loads the shipping sheet only when a parcel is opened');
 } finally {await ctx.close();}
});

test('Orders opens before Payment Hub downloads, and a missing invoice dependency leaves People working',async()=>{
 const ctx=await context({width:1440,height:900}),page=await ctx.newPage(),errors=[],reports=[];
 const invoicesMayFinish = Promise.withResolvers();
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/admin/wholesale-invoice-workflows.js*', async route=>{
  await invoicesMayFinish.promise;
  await route.abort('failed');
 });
 await page.route('**/api/errors',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({json:{code:'synthetic'}});});
 try{
  await page.goto(srv.base+'/admin#wholesale/orders');
  await page.getByRole('heading',{name:'Orders & dispatch',exact:true}).waitFor();
  const downloads = Promise.all(['wholesale-invoice-workflows.js','wholesale-invoice-workspace.js'].map(file=>
   page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/admin/'+file))
  ));
  await page.locator('#sideNav').getByRole('button',{name:'Payment Hub',exact:true}).click();
  await downloads;
  invoicesMayFinish.resolve();
  await page.locator('#main').getByText('Payment Hub couldn’t start.').waitFor();
  await page.locator('#main').getByRole('button',{name:'Reload Admin'}).waitFor();
  await page.locator('#sideNav [data-go="people"]').click();
  await page.getByRole('heading',{name:'People',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>typeof WholesaleInvoices),'undefined');
  assert.deepEqual(errors,[]);
  assert.deepEqual(reports.map(report=>logicalError(report.message)),["Couldn't load /admin/wholesale-invoice-workflows.js"]);
 } finally {invoicesMayFinish.resolve();await ctx.close();}
});

test('the old Invoicing URL opens Payment Hub with verified, coalesced reads while its code loads', { timeout: 30000 }, async () => {
 const ctx = await context({ width: 1440, height: 900 }), page = await ctx.newPage();
 const proof = Promise.withResolvers(), allowProof = Promise.withResolvers();
 const code = Promise.withResolvers(), allowCode = Promise.withResolvers();
 const root = '/api/admin/wholesale';
 const warmed = ['/navigation', '/quickbooks/receipts?status=decision', '/invoicing/today', '/auto-invoicing'].map(path => root + path);
 // The empty fixture has no QuickBooks company, so the Today reader falls back to all reviews.
 const fallback = root + '/quickbooks/receipts?status=review';
 const requests = [], privateReads = Promise.withResolvers();
 let proofs = 0;
 page.on('request', request => {
  const url = new URL(request.url()), path = url.pathname + url.search;
  if (!path.startsWith(root)) return;
  requests.push({ path, role: request.headers()['x-expected-user-role'] });
  if (warmed.every(path => requests.some(request => request.path === path))) privateReads.resolve();
 });
 await page.route('**/api/auth/me', async route => {
  if (route.request().headers()['x-sc-session-check'] === '1') {
   proofs++;
   proof.resolve();
   await allowProof.promise;
  }
  await route.continue();
 });
 await page.route('**/admin/wholesale-invoices.js*', async route => {
  code.resolve();
  await allowCode.promise;
  await route.continue();
 });
 await page.route('**/api/admin/wholesale/navigation', route => route.fulfill({ json: { pendingAccounts: 2 } }));
 try {
  await page.goto(srv.base + '/admin#wholesale/invoices', { waitUntil: 'domcontentloaded' });
  await Promise.all([proof.promise, code.promise]);
  assert.deepEqual(requests, [], 'private reads wait for fresh identity verification');
  allowProof.resolve();
  await privateReads.promise;
  assert.deepEqual(requests.map(request => request.path).sort(), [...warmed].sort(), 'only the four warmup reads start while the code is held');
  assert.equal(await page.evaluate(() => typeof WholesaleInvoices), 'undefined');
  allowCode.resolve();
  await page.waitForURL(url => url.hash === '#payment-hub');
  await page.getByRole('heading', { name: 'Payment Hub', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Work queue', exact: true }).waitFor();
  await page.getByText('Connect QuickBooks to check for payment exceptions.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Expand Wholesale sections', exact: true }).click();
  await page.getByRole('button', { name: '2 accounts await review', exact: true }).waitFor();
  assert.deepEqual(requests.map(request => request.path).sort(), [...warmed, fallback].sort(), 'Today reuses the four warmup reads and makes one aggregate fallback');
  assert.equal(proofs, 2, 'one fresh check protects consuming the prepared reads after the public assets load');
  assert.ok(requests.every(request => request.role === 'admin'), 'read requests are bound to the verified Admin role');
 } finally {
  allowProof.resolve();
  allowCode.resolve();
  await ctx.close();
 }
});

for (const [device, viewport] of [
 ['phone', { width: 390, height: 844 }], ['desktop', { width: 1440, height: 900 }],
]) test(`Payment Hub navigation follows its responsive layout after delayed styles on ${device}`, { timeout: 30000 }, async () => {
 const ctx = await context(viewport), page = await ctx.newPage();
 const requested = Promise.withResolvers(), release = Promise.withResolvers();
 await page.route('**/admin/wholesale-invoices.css*', async route => {
  requested.resolve();
  await release.promise;
  await route.continue();
 });
 try {
  await page.goto(srv.base + '/admin#payment-hub', { waitUntil: 'domcontentloaded' });
  await requested.promise;
  await page.locator('#main[aria-busy="true"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#main .iw-navigation').count(), 0, 'the Hub waits for its stylesheet before rendering navigation');
  release.resolve();
  await selectInvoiceView(page, 'invoices');
  await page.locator('#main[aria-busy="false"] .wi-records').waitFor();
  const tabs = page.getByRole('navigation', { name:'Payment Hub views' });
  const payments = tabs.getByRole('link', { name:'Payments', exact:true });
  assert.deepEqual(await tabs.getByRole('link').allTextContents(), ['Today', 'Payments', 'Invoices', 'Reconcile']);
  assert.equal(await payments.isVisible(), true);
  if (device === 'desktop') {
   await page.setViewportSize({ width: 390, height: 844 });
  }
  await selectInvoiceView(page, 'payments');
  assert.equal(await payments.getAttribute('aria-current'), 'page');
 } finally {
  release.resolve();
  await ctx.close();
 }
});

test('a revoked session cannot reveal prepared Payment Hub data after its asset finishes', { timeout: 30000 }, async () => {
 const ctx = await context({ width: 1440, height: 900 }), page = await ctx.newPage();
 const code = Promise.withResolvers(), allowCode = Promise.withResolvers();
 const proof = Promise.withResolvers();
 let expired = false;
 await page.addInitScript(() => {
  if (location.pathname !== '/admin') return;
  new MutationObserver(() => {
   if (document.querySelector('.wi-workspace')) sessionStorage.setItem('invoice-rendered', 'yes');
  }).observe(document, { childList: true, subtree: true });
 });
 await page.route('**/api/auth/me', async route => {
  if (!expired || route.request().headers()['x-sc-session-check'] !== '1') return route.continue();
  const response = await route.fetch();
  proof.resolve(await response.json());
  await route.fulfill({ response });
 });
 await page.route('**/admin/wholesale-invoices.js*', async route => {
  code.resolve();
  await allowCode.promise;
  await route.continue().catch(() => {});
 });
 try {
  const prepared = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/wholesale/invoicing/today' && response.ok());
  await page.goto(srv.base + '/admin#payment-hub', { waitUntil: 'domcontentloaded' });
  const [, response] = await Promise.all([code.promise, prepared]);
  await response.finished();
  await ctx.clearCookies();
  expired = true;
  allowCode.resolve();
  assert.equal((await proof.promise).user, null, 'the finished section checks access again');
  await page.waitForURL(/\/signin/);
  await page.locator('#signin').waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('invoice-rendered')), null);
 } finally {
  allowCode.resolve();
  await ctx.close();
 }
});

test('leaving Overview while its first read is pending keeps the newer page', { timeout: 30000 }, async () => {
 const ctx = await context({ width: 1440, height: 900 }), page = await ctx.newPage();
 const code = Promise.withResolvers(), allowCode = Promise.withResolvers();
 const data = Promise.withResolvers(), allowData = Promise.withResolvers();
 const errors = [];
 page.on('pageerror', error => errors.push(error.message));
 await page.route('**/admin/overview.js*', async route => {
  code.resolve();
  await allowCode.promise;
  await route.continue().catch(() => {});
 });
 await page.route('**/api/admin/overview', async route => {
  data.resolve();
  await allowData.promise;
  await route.continue().catch(() => {});
 });
 try {
  await page.goto(srv.base + '/admin#overview', { waitUntil: 'domcontentloaded' });
  await Promise.all([code.promise, data.promise]);
  await page.locator('#sideNav [data-go="people"]').click();
  const people = page.getByRole('heading', { name: 'People', exact: true });
  await people.waitFor();
  allowCode.resolve();
  allowData.resolve();
  await page.evaluate(() => SCAdminAssets.load('overview'));
  assert.equal(new URL(page.url()).hash, '#people');
  assert.equal(await people.isVisible(), true);
  assert.deepEqual(errors, []);
 } finally {
  allowCode.resolve();
  allowData.resolve();
  await ctx.close();
 }
});

test('hiding a report allows the next error to display',async()=>{
 const ctx=await context(),page=await ctx.newPage();
 await page.route('**/api/errors',route=>route.fulfill({json:{code:'synthetic'}}));
 try{
  await page.goto(srv.base+'/admin#people');
  await page.getByRole('heading',{name:'People',exact:true}).waitFor();
  await page.evaluate(()=>SCReportError("First test error",""));
  await page.locator('#sc-error').getByText('First test error').waitFor();
  await page.locator('#sc-error').getByRole('button',{name:'Hide'}).click();
  await page.evaluate(()=>SCReportError("Second test error",""));
  await page.locator('#sc-error').getByText('Second test error').waitFor();
  assert.equal(await page.locator('#sc-error [data-more]').textContent(),'');
 } finally {await ctx.close();}
});

test('an optional script exception is reported once and has inline recovery',async()=>{
 const ctx=await context(),page=await ctx.newPage(),reports=[];
 await page.route('**/admin/sickness.js*',route=>route.fulfill({
  contentType:'text/javascript',body:'throw new Error("Simulated sickness initialization failure");'
 }));
 await page.route('**/api/errors',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({json:{code:'synthetic'}});});
 try {
  await page.goto(srv.base+'/admin#sickness');
  await page.locator('#main').getByText(/Sickness couldn’t start/).waitFor();
  await page.locator('#main').getByRole('button',{name:'Reload Admin'}).waitFor();
  assert.equal(await page.locator('#sc-error').count(),0);
  assert.deepEqual(reports.map(report=>logicalError(report.message)), ['Simulated sickness initialization failure']);
  await page.locator('#adminMenu[data-go="more"]').click();
  await page.locator('#main [data-go="people"]').click();
  await page.getByRole('heading',{name:'People',exact:true}).waitFor();
 } finally {await ctx.close();}
});

test('finishing a section download after navigation leaves the current page and its data request intact',async()=>{
 const ctx=await context({width:1440,height:900}),page=await ctx.newPage(),requests=[];
 const held=Promise.withResolvers();
 page.on('request',request=>requests.push(new URL(request.url()).pathname));
 await page.route('**/admin/sickness.js*',async route=>{
  await held.promise;
  await route.continue();
 });
 try {
  await page.goto(srv.base+'/admin#overview');
  await page.locator('#main[aria-busy="false"] .admin-overview').waitFor();
  const nav=page.locator('#sideNav');
  const requested=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/admin/sickness.js'));
  await nav.getByRole('button',{name:'Sickness',exact:true}).click();
  await requested;
  await nav.locator('[data-go="people"]').click();
  const people=page.getByRole('heading',{name:'People',exact:true});
  await people.waitFor();
  held.resolve();
  await page.evaluate(()=>SCAdminAssets.load('sickness'));
  assert.ok(await people.isVisible());
  assert.equal(new URL(page.url()).hash,'#people');
  assert.equal(requests.includes('/api/rota/sickness'),false,'a superseded section must not request sickness records');
  await nav.getByRole('button',{name:'Sickness',exact:true}).click();
  await page.getByRole('heading',{name:'Sickness',exact:true}).waitFor();
  assert.ok(requests.includes('/api/rota/sickness'));
 } finally {held.resolve();await ctx.close();}
});

test('a stalled direct section download allows navigation and a timed-out script cannot run late',async()=>{
 const ctx=await context({width:1440,height:900}),page=await ctx.newPage();
 const held=Promise.withResolvers(), lateResponse=Promise.withResolvers();
 await page.route('**/admin/sickness.js*',async route=>{
  await held.promise;
  await route.fulfill({contentType:'text/javascript',body:'window.AdminSickness = () => { throw new Error("late optional module executed"); };'}).catch(()=>{}).finally(lateResponse.resolve);
 });
 await page.route('**/api/errors',route=>route.fulfill({json:{code:'synthetic'}}));
 try {
  const requested=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/admin/sickness.js'));
  await page.goto(srv.base+'/admin#sickness',{waitUntil:'domcontentloaded'});
  await requested;
  const nav=page.locator('#sideNav');
  await nav.locator('[data-go="people"]').click();
  await page.getByRole('heading',{name:'People',exact:true}).waitFor();
  await nav.getByRole('button',{name:'Sickness',exact:true}).click();
  await page.locator('#main').getByText(/Sickness couldn’t start/).waitFor();
  held.resolve();
  await lateResponse.promise;
  assert.equal(await page.evaluate(()=>typeof AdminSickness),'undefined');
  await page.unroute('**/admin/sickness.js*');
  await page.getByRole('button',{name:'Reload Admin'}).click();
  await page.getByRole('heading',{name:'Sickness',exact:true}).waitFor();
 } finally {held.resolve();await ctx.close();}
});

for (const approved of [true, false]) {
 test(approved ? 'a pending proof warms the latest route and only the verified route requests data' : 'a rejected QuickBooks return warms public invoice files and never opens a private connection', async () => {
  const ctx = await context(), page = await ctx.newPage();
  const proof = Promise.withResolvers(), release = Promise.withResolvers();
  const requests = [], sockets = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  await page.route('**/api/auth/me', async route => {
   if (route.request().headers()['x-sc-session-check'] !== '1') return route.continue();
   proof.resolve();
   await release.promise;
   if (approved) return route.continue();
   return route.fulfill({ status: 401, json: { user: null } });
  });
  await ctx.routeWebSocket('**/api/live', socket => {
   sockets.push(socket);
   if (sockets.length === 1) socket.close();
  });
  try {
   const url = approved ? '/admin#overview' : '/admin?quickbooks=review&qbEnvironment=production';
   await page.goto(srv.base + url, { waitUntil: 'domcontentloaded' });
   await proof.promise;
   const script = approved ? '/admin/overview.js' : '/admin/quickbooks.js';
   const style = approved ? '/admin/overview.css' : '/admin/wholesale-invoices.css';
   await page.waitForFunction(paths => paths.every(path => performance.getEntriesByType('resource')
    .some(entry => new URL(entry.name).pathname.endsWith(path))), [script, style]);
   if (approved) {
    await page.evaluate(() => { location.hash = 'sickness'; });
    await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname.endsWith('/admin/sickness.js')));
   }
   // An online/visible tab can reconnect live updates once it has subscribed.
   await page.evaluate(() => window.dispatchEvent(new Event('online')));
   assert.equal(await page.evaluate(() => [window.AdminOverview, window.AdminSickness, window.WholesaleAdmin, window.WholesaleQuickBooks].some(Boolean)), false);
   assert.equal(await page.locator('#sideNav button').count(), 0);
   assert.deepEqual(requests.filter(path => path.startsWith('/api/') && path !== '/api/auth/me'), []);
   assert.equal(sockets.length, 0);
   if (!approved) await ctx.clearCookies();
   release.resolve();
   if (approved) {
    await page.getByRole('heading', { name: 'Sickness', exact: true }).waitFor();
    assert.ok(requests.includes('/api/rota/sickness'));
    assert.equal(requests.includes('/api/admin/overview'), false);
    assert.equal(await page.evaluate(() => typeof window.AdminOverview), 'undefined');
    await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname === '/api/changes'));
    const deadline = Date.now() + 5000;
    while (sockets.length < 2 && Date.now() < deadline) await page.waitForTimeout(50);
    assert.ok(sockets.length >= 2, 'the verified Admin reconnects when the live socket drops');
   } else {
    await page.waitForURL(/\/signin/);
    assert.equal(requests.some(path => path.startsWith('/api/admin/') || path.startsWith('/api/rota/')), false);
    assert.equal(sockets.length, 0);
   }
  } finally { release.resolve(); await ctx.close(); }
 });
}

test('a cold Payment Hub opens all four views before Order tools and keeps one privacy listener on return', { timeout: 60000 }, async () => {
 const ctx = await context({ width: 1440, height: 900 }), page = await ctx.newPage();
 const assets = [], errors = [];
 page.on('request', request => assets.push(logicalPath(new URL(request.url()).pathname)));
 page.on('pageerror', error => errors.push(error.message));
 const view = name => page.locator('#main[aria-busy="false"] [data-ph-view="' + name + '"]').waitFor();
 try {
  await page.goto(srv.base + '/admin#payment-hub/payments');
  await view('payments');
  assert.equal(assets.filter(path => path === '/api/admin/wholesale/quickbooks/receipts').length, 1, 'the scoped read reuses the initial result');
  const privacy = page.locator('.ph-mast [data-act="wh-privacy"]');
  await privacy.click();
  assert.equal(await privacy.getAttribute('aria-pressed'), 'true');
  for (const name of ['invoices', 'reconciliation', 'today']) {
   await selectInvoiceView(page, name);
   await view(name);
  }
  assert.ok(assets.includes('/admin/payment-hub.js'));
  const orders = ['/admin/wholesale.js', '/admin/wholesale-print.js', '/admin/wholesale-print.css',
   '/shared/wholesale-preparation.js', '/shared/wholesale-preparation.css',
   '/shared/wholesale-packing.js', '/shared/wholesale-packing.css'];
  assert.deepEqual(assets.filter(path => orders.includes(path)), [], 'finance visits neither preload nor run order tools');
  assert.equal(assets.some(path => path === '/api/admin/wholesale/orders'), false);
  await page.locator('#sideNav [data-go="wholesale"]').click();
  await page.getByRole('heading', { name: 'Orders & dispatch', exact: true }).waitFor();
  for (const path of orders) assert.ok(assets.includes(path), path + ' loads for orders');
  await page.goBack();
  await view('today');
  assert.equal(await privacy.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('h');
  assert.equal(await privacy.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(errors, []);
 } finally {
  await ctx.close();
 }
});

test('pressing a Payment Hub shortcut loads the pinned payroll assets without starting a payroll request', async t => {
 const ctx = await context({width:1440,height:900});
 t.after(() => ctx.close());
 const page = await ctx.newPage(), paths = [];
 page.on('request', request => paths.push(logicalPath(new URL(request.url()).pathname)));
 await page.goto(srv.base + '/admin#settings/data');
 await page.locator('#main[aria-busy="false"]').waitFor();
 const link = page.locator('a[href="#payment-hub/reconciliation?tool=payroll"]').first();
 await link.waitFor({state:'attached'});
 await link.dispatchEvent('keydown', {key:'Enter'});
 await page.waitForFunction(() => performance.getEntriesByType('resource').some(e => new URL(e.name).pathname.endsWith('/shared/payroll-review.js')), null, {timeout:10000});
 assert.equal(await page.evaluate(() => typeof window.SCPayroll), 'undefined');
 assert.equal(paths.some(path => path.startsWith('/api/rota/hours')), false);
 assert.equal(paths.some(path => path.endsWith('/admin/wholesale-print.js')), false);
});

test('Roastery follows Orders in the five hubs, is searchable and opens from the dock without preloading on Today', {timeout:45000}, async t => {
 const ctx = await context({width:1440,height:900});
 t.after(() => ctx.close());
 const page = await ctx.newPage(), paths = [];
 page.on('request', request => paths.push(logicalPath(new URL(request.url()).pathname)));
 await page.goto(srv.base + '/admin');
 await page.locator('#main[aria-busy="false"] .admin-overview').waitFor();
 const work = await page.locator('#sideNav [data-go]').evaluateAll(buttons => buttons.map(button => button.dataset.go));
 const hubs = ['overview','crm','wholesale','roasting','schedule'];
 assert.deepEqual(work.slice(0, 5), hubs);
 assert.equal(paths.some(path => path.startsWith('/admin/roasting.') || path === '/api/admin/roasting'), false);
 await page.locator('#desktopFindPage').click();
 await applyAdminSearchFilters(page.getByRole("dialog", {name:"Search Admin"}), {scope:"pages"});
 await page.locator('#adminPageQuery').fill('green coffee stock');
 await page.locator('[data-search-result="page:roasting"]').click();
 await page.locator('#main[aria-busy="false"] .rh-hub').waitFor();
 assert.equal(new URL(page.url()).hash, '#roasting');
 assert.equal(await page.locator('#workspaceSection').textContent(), 'Roastery');
 assert.equal(paths.filter(path => path === '/api/admin/roasting').length, 1);
 await page.setViewportSize({width:390,height:844});
 await page.locator('#adminMenu[data-go="more"]').click();
 await page.locator('#main .more-work').waitFor();
 const dock = page.locator('#tabBar button[data-go]');
 assert.deepEqual(await dock.evaluateAll(buttons => buttons.map(button => button.dataset.go)), hubs);
 assert.deepEqual(await dock.locator('.tab-label').allTextContents(), ['Today','Customers','Orders','Roastery','People']);
 await page.locator('#tabBar [data-go="roasting"]').click();
 await page.locator('#main[aria-busy="false"] .rh-hub').waitFor();
 assert.equal(await page.locator('#mobileWorkspaceSection').textContent(), 'Roastery');
 for (const asset of ['js','css']) assert.equal(paths.filter(path => path === '/admin/roasting.' + asset).length, 1);
});

// Measure the source files actually requested on a cold visit. Source bytes and a
// fixed gzip level make this reproducible on busy runners and across build modes.
test('cold Admin visits stay inside per-hub script and stylesheet budgets', async t => {
 const {readFileSync} = await import('node:fs');
 const {gzipSync} = await import('node:zlib');
 // A fresh database otherwise redirects Directory to Settings after startup.
 for (const feature of ['workspace', 'customers', 'sources.wholesale']) {
  const response = await fetch(srv.base + '/api/admin/crm/features/' + feature, {
   method: 'PUT', headers: {cookie: admin, origin: srv.base, 'content-type': 'application/json'}, body: JSON.stringify({enabled: true}),
  });
  assert.equal(response.status, 200, 'Enable ' + feature + ' in the test database');
 }
 const sizes = new Map();
 const budgets = [
  // Route, expected workspace script, maximum files, source KiB, gzip KiB.
  ['overview', 'overview', 12, 585, 160],
  ['crm/customers', 'crm', 14, 750, 195],
  ['payment-hub/payments', 'payment-hub', 20, 1230, 315],
  ['wholesale/orders/all', 'wholesale', 19, 975, 260],
  ['roasting', 'roasting', 12, 605, 165],
  ['schedule', 'people', 13, 570, 155],
  // Every shared part is on this page, so it grows with them. The download stays inside the same limit.
  ['parts', 'parts', 16, 690, 185],
 ];
 for (const [route, script, maxFiles, maxSource, maxGzip] of budgets) {
  const ctx = await context(), page = await ctx.newPage(), paths = new Set();
  page.on('request', request => {
   const url = new URL(request.url());
   if (url.origin === srv.base && /\.(css|js)$/.test(url.pathname)) paths.add(logicalPath(url.pathname));
  });
  try {
   await page.goto(srv.base + '/admin#' + route);
   await page.locator('#main[aria-busy="false"]').waitFor();
   if (route === 'crm/customers') await page.getByRole('search', {name: 'Find customers'}).waitFor();
   assert.ok(paths.has('/admin/' + script + '.js'), 'Expected the ' + route + ' workspace');
   let source = 0, gzip = 0;
   for (const path of paths) {
    if (!sizes.has(path)) {
     const content = readFileSync(new URL('../public' + path, import.meta.url));
     sizes.set(path, {source: content.length, gzip: gzipSync(content, {level: 9}).length});
    }
    source += sizes.get(path).source;
    gzip += sizes.get(path).gzip;
   }
   const report = route + ': ' + paths.size + ' files, ' + Math.ceil(source / 1024) + ' KiB source, ' + Math.ceil(gzip / 1024) + ' KiB gzip';
   t.diagnostic(report);
   assert.ok(paths.size <= maxFiles && source <= maxSource * 1024 && gzip <= maxGzip * 1024,
    report + ' exceeds ' + [maxFiles, maxSource, maxGzip].join(' / ') + '. Loaded ' + [...paths].join(', '));
  } finally { await ctx.close(); }
 }
});
