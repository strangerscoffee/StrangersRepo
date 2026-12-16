import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {startServer,SETUP_CODE} from './harness.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
let srv,browser,ADMIN;
before(async()=>{
 srv=await startServer({writeLimit:3000});
 const response=await fetch(srv.base+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Loader Owner',username:'loader.owner',password:'loader-password',code:SETUP_CODE})});
 assert.equal(response.status,200);ADMIN=response.headers.getSetCookie().find(v=>/^sfbb_session=[\w-]/.test(v)).split(';')[0];
 browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
});
after(async()=>{await browser?.close();await srv?.stop();});
async function contextFor(viewport={width:1180,height:820},colorScheme='light'){
 const context=await browser.newContext({viewport,colorScheme});const[name,value]=ADMIN.split('=');await context.addCookies([{name,value,url:srv.base}]);return context;
}
const loaded=page=>page.locator('#wOrdersTitle').waitFor();
for(const[device,viewport]of[['phone',{width:393,height:852}],['iPad',{width:1180,height:820}],['desktop',{width:1440,height:1000}]])for(const colorScheme of['light','dark']){
 test(`loader ${device} ${colorScheme}: branded private shield, reduced motion and lean Admin bootstrap`,{timeout:45000},async()=>{
  const context=await contextFor(viewport,colorScheme),page=await context.newPage(),errors=[],calls=[];let release,captured;
  const held=new Promise(r=>release=r),ready=new Promise(r=>captured=r);let first=true;
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>calls.push(new URL(r.url()).pathname));
  await page.route('**/api/auth/me',async route=>{
   if(first&&route.request().headers()['x-sc-session-check']==='1'){
    first=false;const response=await route.fetch();captured();await held;await route.fulfill({response});
   }else await route.continue();
  });
  try{
   await page.goto(srv.base+'/admin#wholesale');await ready;
   await page.locator('#sc-session-shield').waitFor();
   assert.equal(await page.locator('#sc-session-shield [role="img"][aria-label="Strangers Coffee"]').count(),1);
   assert.equal(await page.locator('#sc-session-shield button').isVisible(),false,'retry is reserved for an actual failure');
   assert.equal(await page.locator('#sc-session-shield').getAttribute('aria-busy'),'true');
   const geometry=await page.locator('.sc-loading-logo').evaluate(node=>{const b=node.getBoundingClientRect();return{width:b.width,height:b.height,mask:getComputedStyle(node).maskImage,inside:b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight};});
   assert.equal(geometry.width,144);assert.ok(geometry.height>=80);assert.ok(geometry.inside);assert.match(geometry.mask,/logo.svg/);
   assert.equal(await page.locator('#main').isVisible(),false,'no private UI is visible before fresh asynchronous proof');
   assert.equal(calls.filter(p=>p.startsWith('/api/admin/')).length,0);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.emulateMedia({reducedMotion:'reduce'});
   assert.equal(await page.locator('.sc-loading-track').evaluate(n=>getComputedStyle(n,'::before').animationName),'none');
   if(process.env.LOADER_SCREENSHOT_DIR){await mkdir(process.env.LOADER_SCREENSHOT_DIR,{recursive:true});await page.screenshot({path:`${process.env.LOADER_SCREENSHOT_DIR}/loader-${device}-${colorScheme}.png`});}
   assert.equal(calls.filter(p=>p==='/logo.svg').length,1,'the preloaded logo is reused by the mask');
   release();await loaded(page);
   assert.equal(calls.includes('/api/rota/links'),false,'bootstrap app links remove a whole request from Admin startup');
   assert.deepEqual(errors,[]);
  }finally{release?.();await context.close();}
 });
}
for(const[path,label,phase]of[['/admin#wholesale','Admin','bootstrap'],['/rota/','Rota','proof'],['/','Diary','proof']]){
 test(`loader ${label}: retry resumes the original startup after a ${phase} connection failure`,{timeout:45000},async()=>{
  const context=await contextFor(),page=await context.newPage();let fail=true,failed=0;
  await page.route('**/api/auth/me',async route=>{
   const proof=route.request().headers()['x-sc-session-check']==='1';
   if(fail&&proof===(phase==='proof')){failed++;await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'unavailable'})});}
   else await route.continue();
  });
  try{
   await page.goto(srv.base+path);await page.locator('#sc-session-shield[data-phase="error"] button').waitFor();
   assert.ok(failed>0);assert.equal(await page.locator('#sc-session-shield').getAttribute('aria-busy'),'false');
   fail=false;await page.evaluate(()=>document.querySelector('#sc-session-shield button').click());
   await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-sc-session-locked'));
   if(label==='Admin')await loaded(page);
   else if(label==='Diary')await page.waitForFunction(()=>typeof S!=='undefined'&&S.myUserId);
   else await page.locator('#avatarBtn').getAttribute('aria-label');
   assert.equal(await page.locator('#sc-session-shield').isVisible(),false);
  }finally{await context.close();}
 });
}
test('loader batches one activation burst but a later focus invalidates an in-flight proof',{timeout:45000},async()=>{
 const context=await contextFor(),page=await context.newPage();let release,captured,count=0;
 try{
  await page.goto(srv.base+'/admin#wholesale');await loaded(page);
  const held=new Promise(r=>release=r),ready=new Promise(r=>captured=r);
  await page.route('**/api/auth/me',async route=>{count++;const response=await route.fetch();if(count===1){captured();await held;}await route.fulfill({response});});
  await page.evaluate(()=>{dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});
  await ready;assert.equal(count,1,'same-turn events start one proof after the burst');
  await page.evaluate(()=>dispatchEvent(new Event('focus')));release();
  await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-sc-session-locked'));
  assert.equal(count,2,'a later activation cannot accept the older response');
 }finally{release?.();await context.close();}
});
test('a view can require a fresh compact proof after an earlier proof already in flight', {timeout:45000}, async()=>{
 const context=await contextFor(),page=await context.newPage();
 const held=Promise.withResolvers(),first=Promise.withResolvers();
 let checks=0;
 try{
  await page.goto(srv.base+'/admin#wholesale');await loaded(page);
  await page.route('**/api/auth/me',async route=>{
   if(route.request().headers()['x-sc-session-check']!=='1')return route.continue();
   if(++checks!==1)return route.continue();
   const response=await route.fetch();first.resolve();await held.promise;await route.fulfill({response});
  });
  await page.evaluate(()=>{window.earlierProof=SC.ensureSession({force:true});});
  await first.promise;
  await page.evaluate(()=>{window.viewProof=SC.ensureSession({force:true,afterPending:true});});
  assert.equal(checks,1,'ordinary concurrent checks remain coalesced while the first is active');
  held.resolve();
  assert.deepEqual(await page.evaluate(()=>Promise.all([window.earlierProof,window.viewProof])),[true,true]);
  assert.equal(checks,2,'the view proof does not reuse a request started before the new boundary');
 }finally{held.resolve();await context.close();}
});
test('a delayed private body reuses the successful current proof after a same-user activation',{timeout:45000},async()=>{
 const context=await contextFor(),page=await context.newPage();let count=0;
 await page.addInitScript(()=>{
  const nativeFetch=window.fetch.bind(window);
  window.fetch=async(input,init)=>{
   const response=await nativeFetch(input,init);
   if(window.holdLoaderBody&&input==='/api/admin/people'){
    window.holdLoaderBody=false;const body=new Uint8Array(await response.arrayBuffer());
    return new Response(new ReadableStream({start(controller){window.loaderBodyHeld=true;window.releaseLoaderBody=()=>{controller.enqueue(body);controller.close();};}}),{status:response.status,headers:response.headers});
   }
   return response;
  };
 });
 try{
  await page.goto(srv.base+'/admin#wholesale');await loaded(page);
  await page.route('**/api/auth/me',async route=>{count++;await route.continue();});
  await page.evaluate(()=>{window.holdLoaderBody=true;fetch('/api/admin/people').then(r=>r.json()).then(()=>window.loaderBodyDone=true);});
  await page.waitForFunction(()=>window.loaderBodyHeld);
  await page.evaluate(()=>{dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'));});
  await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-sc-session-locked'));
  assert.equal(count,1);await page.evaluate(()=>window.releaseLoaderBody());await page.waitForFunction(()=>window.loaderBodyDone);
  assert.equal(count,1,'body readers share the proof just completed instead of issuing another request');
 }finally{await page.evaluate(()=>window.releaseLoaderBody?.()).catch(()=>{});await context.close();}
});

async function openPersonDraft(page, value) {
 await page.goto(srv.base + '/admin#people');
 await page.getByRole('button', { name: 'Add person', exact: true }).click();
 const name = page.locator('#fName');
 await name.fill(value);
 return name;
}

for (const succeeds of [true, false]) {
 test(`Admin quietly verifies a foreground reconnect and ${succeeds ? 'resumes the pending action' : 'protects the form when verification fails'}`, { timeout: 45000 }, async () => {
  const context = await contextFor(), page = await context.newPage();
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let verifiedUser, checks = 0;
  try {
   // Record the real form's POST at the network boundary without creating a user.
   await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.loaderWrites = [];
    window.fetch = (input, init) => {
     if (input === '/api/admin/users' && init?.method === 'POST') {
      const headers = new Headers(init.headers);
      window.loaderWrites.push({ id: headers.get('x-expected-user-id'), role: headers.get('x-expected-user-role'), name: JSON.parse(init.body).name });
      return Promise.resolve(Response.json({ message: 'Test submission received' }, { status: 422 }));
     }
     return nativeFetch(input, init);
    };
   });
   const name = await openPersonDraft(page, 'Unsubmitted name');
   await page.route('**/api/auth/me', async route => {
    if (route.request().headers()['x-sc-session-check'] !== '1') return route.continue();
    checks++;
    started.resolve();
    await held.promise;
    if (!succeeds) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
    const response = await route.fetch();
    verifiedUser = (await response.json()).user;
    await route.fulfill({ response });
   });
   await page.evaluate(() => {
    dispatchEvent(new Event('online'));
    // A member of staff can act in the same turn that connectivity returns.
    document.querySelector('#fName').form.requestSubmit();
   });
   await started.promise;
   assert.equal(await page.locator('#sc-session-shield').isVisible(), false);
   assert.equal(await name.isVisible(), true);
   assert.equal(await name.evaluate(field => field === document.activeElement), true);
   assert.equal(await name.inputValue(), 'Unsubmitted name');
   assert.deepEqual(await page.evaluate(() => window.loaderWrites), [], 'the action waits for the current proof');
   held.resolve();
   if (succeeds) {
    await page.getByText('Test submission received', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.loaderWrites), [{ id: verifiedUser.id, role: verifiedUser.role, name: 'Unsubmitted name' }]);
    assert.equal(await name.evaluate(field => field === document.activeElement), true);
    assert.equal(await name.inputValue(), 'Unsubmitted name');
   } else {
    await page.locator('#sc-session-shield[data-phase="error"] button').waitFor();
    assert.equal(await name.isVisible(), false);
    assert.equal(await page.locator('#main').isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.loaderWrites), []);
   }
   assert.equal(checks, 1);
  } finally { held.resolve(); await context.close(); }
 });
}

test('a warm Admin return immediately conceals private content and shows the sign-in message only if proof is slow', { timeout: 45000 }, async () => {
 const context = await contextFor(), page = await context.newPage();
 const held = Promise.withResolvers(), started = Promise.withResolvers();
 try {
  await page.goto(srv.base + '/admin#wholesale');
  await loaded(page);
  await page.route('**/api/auth/me', async route => {
   if (route.request().headers()['x-sc-session-check'] !== '1') return route.continue();
   started.resolve();
   await held.promise;
   await route.continue();
  });
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  const shield = page.locator('#sc-session-shield'), branding = shield.locator('.sc-loading');
  const concealedOnBlur = await page.evaluate(() => {
   dispatchEvent(new Event('blur'));
   return document.querySelector('#sc-session-shield').open && getComputedStyle(document.querySelector('#main')).visibility === 'hidden';
  });
  assert.equal(concealedOnBlur, true, 'private work is hidden in the blur event itself');
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  assert.equal(await page.locator('#sc-session-shield[data-quiet]').isVisible(), true);
  assert.equal(await branding.isVisible(), false);
  await page.clock.runFor(249);
  await started.promise;
  assert.equal(await branding.isVisible(), false);
  assert.equal(await page.locator('#main').isVisible(), false);
  await page.clock.runFor(1000);
  assert.equal(await branding.isVisible(), true, 'a slow return gets visible progress while the page stays private');
  assert.equal(await page.locator('#main').isVisible(), false);
  held.resolve();
  await page.clock.resume();
  await shield.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#main').isVisible(), true);
 } finally { held.resolve(); await context.close(); }
});

test('an in-flight check and a heartbeat keep an unfocused Admin private until a fast same-user return', { timeout: 45000 }, async () => {
 const context = await contextFor(), page = await context.newPage();
 let checks = 0;
 try {
  // Install before navigation so the page's real 15-second heartbeat uses this clock.
  await page.clock.install({ time: Date.now() });
  const name = await openPersonDraft(page, 'Unfinished private draft');
  await page.clock.pauseAt(Date.now() + 1000);
  page.on('request', request => {
   if (request.headers()['x-sc-session-check'] === '1') checks++;
  });
  await page.evaluate(() => {
   const read = Response.prototype.json;
   const captured = Promise.withResolvers(), held = Promise.withResolvers();
   // Deliver the server's previous identity snapshot only after the page loses focus.
   Response.prototype.json = async function (...args) {
    if (!this.url.endsWith('/api/auth/me')) return read.apply(this, args);
    Response.prototype.json = read;
    const data = await read.apply(this, args);
    captured.resolve();
    await held.promise;
    return data;
   };
   window.releaseEarlierIdentity = held.resolve;
   dispatchEvent(new Event('online'));
   return captured.promise;
  });
  await page.evaluate(() => {
   const shield = document.querySelector('#sc-session-shield');
   window.privacyFailures = [];
   window.adminAway = true;
   const observe = () => {
    if (shield.open && getComputedStyle(shield.querySelector('.sc-loading')).visibility === 'visible') window.privacyFailures.push('branding displayed');
    if (window.adminAway && getComputedStyle(document.querySelector('#fName')).visibility === 'visible') window.privacyFailures.push('private draft displayed while away');
   };
   new MutationObserver(observe).observe(shield, { attributes: true });
   new MutationObserver(observe).observe(document.documentElement, { attributes: true, attributeFilter: ['data-sc-session-locked'] });
   dispatchEvent(new Event('blur'));
   observe();
   window.releaseEarlierIdentity();
  });
  await page.clock.runFor(16000);
  assert.equal(checks, 1, 'the background heartbeat does not request another identity');
  assert.equal(await name.isVisible(), false);
  assert.equal(await page.locator('#sc-session-shield[data-quiet]').isVisible(), true);
  await page.evaluate(() => {
   const shield = document.querySelector('#sc-session-shield');
   window.fastReturnComplete = new Promise(resolve => {
    const observer = new MutationObserver(() => { if (!shield.open) { observer.disconnect(); resolve(); } });
    observer.observe(shield, { attributes: true });
   });
   window.adminAway = false;
   dispatchEvent(new Event('focus'));
  });
  await page.clock.runFor(1);
  await page.evaluate(() => window.fastReturnComplete);
  assert.equal(checks, 2, 'returning obtains a fresh proof under the current cookie');
  assert.deepEqual(await page.evaluate(() => window.privacyFailures), []);
  assert.equal(await name.isVisible(), true);
  assert.equal(await name.inputValue(), 'Unfinished private draft');
 } finally { await context.close(); }
});

for (const signal of ['storage', 'online']) test(`${signal} during an earlier check discards the previous Admin’s pending save after a switch`, { timeout: 45000 }, async () => {
 const context = await contextFor(), page = await context.newPage();
 const held = Promise.withResolvers(), started = Promise.withResolvers(), submitted = [];
 try {
  const peer = { username: 'loader.peer.' + signal, name: 'Loader Peer ' + signal, role: 'admin', password: 'temporary-password' };
  const created = await context.request.post(srv.base + '/api/admin/users', { data: peer });
  assert.ok(created.ok(), 'second Admin exists in the local fixture');
  const login = await fetch(srv.base + '/api/auth/change', {
   method: 'POST', headers: { 'content-type': 'application/json' },
   body: JSON.stringify({ username: peer.username, password: peer.password, newPassword: 'peer-final-password' })
  });
  assert.equal(login.status, 200);
  const peerSession = login.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(';')[0];
  const name = await openPersonDraft(page, 'Private draft belonging to first Admin');
  await page.route('**/api/admin/users', async route => {
   submitted.push(route.request().postData());
   await route.fulfill({ status: 422, json: { message: 'Unexpected submission' } });
  });
  let first = true;
  await page.route('**/api/auth/me', async route => {
   if (!first || route.request().headers()['x-sc-session-check'] !== '1') return route.continue();
   first = false;
   const stale = await route.fetch();
   started.resolve();
   await held.promise;
   await route.fulfill({ response: stale });
  });
  await page.evaluate(() => {
   dispatchEvent(new Event('online'));
   document.querySelector('#fName').form.requestSubmit();
  });
  await started.promise;
  const [cookieName, cookieValue] = peerSession.split('=');
  await context.addCookies([{ name: cookieName, value: cookieValue, url: srv.base }]);
  if (signal === 'storage') {
   await page.evaluate(() => dispatchEvent(new StorageEvent('storage', { key: 'sc.session.event', newValue: 'peer signed in' })));
   assert.equal(await name.isVisible(), false, 'the cross-tab identity signal immediately conceals the previous draft');
  } else {
   // A change on another staff origin may produce no local storage event in Admin.
   await page.evaluate(() => dispatchEvent(new Event('online')));
  }
  held.resolve();
  await page.locator(`#adminMenu[title="Signed in as ${peer.name}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.locator('#whoName').textContent(), peer.name);
  assert.equal(await name.count(), 0, 'the second Admin cannot inherit the previous form');
  assert.deepEqual(submitted, [], 'no write was sent under either Admin');
 } finally { held.resolve(); await context.close(); }
});
