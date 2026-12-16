import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// Slow data, navigation races and runtime accessibility preferences across all five apps.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {startServer,SETUP_CODE} from './harness.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
let srv,browser,admin,buyer;
async function api(path,body,cookie=admin){const r=await fetch(srv.base+path,{method:'POST',headers:{'content-type':'application/json',cookie:cookie||''},body:JSON.stringify(body)});const data=await r.json();assert.ok(r.ok,path+': '+JSON.stringify(data));return{data,cookie:(r.headers.getSetCookie().find(v=>/^sf(?:bb|_wholesale)_session=[\w-]/.test(v))||'').split(';')[0]};}
before(async()=>{
 srv=await startServer({writeLimit:4000});admin=(await api('/api/auth/setup',{name:'Motion Owner',username:'motionowner',password:'motion-owner-password',code:SETUP_CODE},'')).cookie;
 const {customer}=(await api('/api/admin/wholesale/customers',{business:'Motion Test Coffee',contact:'Test Buyer',email:'motion@example.test',address:'10 Test Street',postcode:'NR1 1AA',status:'Active'})).data;
 const a=(await api(`/api/admin/wholesale/customers/${customer.id}/account`,{username:'motionbuyer'})).data;
 buyer=(await api('/api/wholesale/auth/change-password',{username:'motionbuyer',password:a.temporaryPassword,newPassword:'motion-buyer-password'},'')).cookie;
 browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
});
after(async()=>{await browser?.close();await srv?.stop();});
async function screen(viewport,colorScheme,cookie=admin){const context=await browser.newContext({viewport,colorScheme});const [name,value]=cookie.split('=');await context.addCookies([{name,value,url:srv.base}]);const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));return{context,page,errors};}
async function held(page,path){let release,entered;const gate=new Promise(r=>release=r),arrived=new Promise(r=>entered=r);let active=true;await page.route(url=>url.pathname===path,async route=>{if(active){entered();await gate;}await route.continue();});return{arrived,release:()=>{active=false;release();}};}
async function scaffold(page,selector,label){const node=page.locator(selector+' .sc-skeleton').first();await node.waitFor();assert.ok(await node.getAttribute('aria-label'));assert.equal(await node.locator('button,input,a').count(),0,'loading shapes are not interactive');assert.equal(await node.locator('.sc-sk-shapes').getAttribute('aria-hidden'),'true');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'skeleton fits screen');if(process.env.MOTION_SCREENSHOT_DIR){await mkdir(process.env.MOTION_SCREENSHOT_DIR,{recursive:true});await page.screenshot({path:`${process.env.MOTION_SCREENSHOT_DIR}/${label}.png`});}}
for(const [device,viewport] of [['phone',{width:393,height:852}],['ipad',{width:820,height:1180}]])for(const color of ['light','dark']){
 test(`motion loading Admin ${device} ${color}: first data, stale navigation and runtime reduced motion`,{timeout:60000},async()=>{
  const {context,page,errors}=await screen(viewport,color);let first,old;
  try{first=await held(page,'/api/admin/overview');await page.goto(srv.base+'/admin/');await first.arrived;await scaffold(page,'#main',`admin-${device}-${color}`);assert.equal(await page.locator('#main').getAttribute('aria-busy'),'true');first.release();await page.locator('#main[aria-busy="false"]').waitFor();
   old=await held(page,'/api/admin/people');
   await page.locator('#adminMenu[data-go="more"]').click();
   await page.locator('#main [data-go="people"]').click();await old.arrived;await scaffold(page,'#main',`people-${device}-${color}`);
   const cancelled=page.waitForEvent('requestfailed',{predicate:request=>new URL(request.url()).pathname==='/api/admin/people',timeout:10000});
   await page.locator('#adminMenu[data-go="more"]').click();
   await page.locator('#main [data-go="activity"]').click();await page.locator('#main[aria-busy="false"]').waitFor();
   old.release();assert.match((await cancelled).failure().errorText,/abort/i);
   assert.match(await page.locator('#main h1').textContent(),/Activity/,'the abandoned request leaves the current view in place');
   await page.evaluate(()=>SC.reveal(document.querySelector('#main')));await page.emulateMedia({reducedMotion:'reduce'});await page.waitForFunction(()=>!document.querySelector('#main').getAnimations().some(a=>a.id==='sc-reveal'));
   assert.deepEqual(errors,[]);
  }finally{first?.release();old?.release();await context.close();}
 });
 test(`motion loading rota ${device} ${color}: calendar scaffold and page failure recovery`,{timeout:60000},async()=>{
  const {context,page,errors}=await screen(viewport,color);let gate;
  try{gate=await held(page,'/api/rota/week');await page.goto(srv.base+'/rota/#week');await gate.arrived;await scaffold(page,'#page',`rota-${device}-${color}`);assert.equal(await page.locator('#page').getAttribute('aria-busy'),'true');gate.release();await page.locator('#page[aria-busy="false"]').waitFor();assert.equal(await page.locator('#page .sc-skeleton').count(),0);
   await page.route('**/api/rota/leave/dashboard',r=>r.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'Test service unavailable'})}));await page.evaluate(()=>location.hash='#leave');await page.locator('#page[aria-busy="false"]').waitFor();await page.waitForFunction(()=>document.body.dataset.page==='leave');await page.locator('#page .sc-skeleton').waitFor({state:'hidden'});assert.ok((await page.locator('#page').textContent()).trim());await page.unroute('**/api/rota/leave/dashboard');await page.evaluate(()=>location.hash='#mine');await page.waitForFunction(()=>document.body.dataset.page==='mine');await page.locator('#page[aria-busy="false"]').waitFor();assert.equal(await page.locator('#page .sc-skeleton').count(),0);assert.deepEqual(errors,[]);
  }finally{gate?.release();await context.close();}
 });
 test(`motion loading diary ${device} ${color}: first snapshots gate controls and empty results finish loading`,{timeout:60000},async()=>{
  const {context,page,errors}=await screen(viewport,color);let gate;
  try{gate=await held(page,'/api/db/poll');await page.goto(srv.base+'/');await gate.arrived;await scaffold(page,'#diaryLoading',`diary-${device}-${color}`);assert.equal(await page.locator('[data-panel="day"]').evaluate(n=>n.inert),true);assert.equal(await page.locator('[data-panel="day"]').isVisible(),false);gate.release();await page.waitForFunction(()=>document.querySelector('#diaryLoading')?.hidden&&!document.documentElement.hasAttribute('data-sc-session-locked'));assert.equal(await page.locator('[data-panel="day"]').evaluate(n=>n.inert),false);assert.equal(await page.locator('[data-panel="day"]').getAttribute('aria-busy'),'false');assert.deepEqual(errors,[]);
  }finally{gate?.release();await context.close();}
 });
 test(`motion loading wholesale ${device} ${color}: products, history, invoices and static reduced-motion shapes`,{timeout:60000},async()=>{
  const {context,page,errors}=await screen(viewport,color,buyer);let catalogue,orders,invoices;
  try{catalogue=await held(page,'/api/wholesale/catalogue');await page.goto(srv.base+'/wholesale/');await catalogue.arrived;await scaffold(page,'#catalogue-status',`catalogue-${device}-${color}`);assert.equal(await page.locator('#toast').isVisible(),false,'loading does not show an empty notification');assert.equal(await page.locator('#products > article').count(),0);await page.emulateMedia({reducedMotion:'reduce'});assert.equal(await page.locator('.sc-sk-bar').first().evaluate(n=>getComputedStyle(n,'::after').animationName),'none');catalogue.release();await page.locator('#products[aria-busy="false"]').waitFor();await page.locator('#catalogue-status').waitFor({state:'hidden'});assert.ok(await page.locator('#products > article').count());
   orders=await held(page,'/api/wholesale/orders');invoices=await held(page,'/api/wholesale/invoices');await openWholesaleOrders(page);await orders.arrived;await scaffold(page,'#order-history',`history-${device}-${color}`);orders.release();await page.locator('#order-history[aria-busy="false"]').waitFor();assert.match(await page.locator('#order-history').textContent(),/Your orders will appear/);
   await page.locator('#history-invoices').click();await invoices.arrived;await scaffold(page,'#customer-invoices-list',`invoices-${device}-${color}`);invoices.release();await page.locator('#customer-invoices-list[aria-busy="false"]').waitFor();assert.equal(await page.locator('#orders-dialog').evaluate(n=>getComputedStyle(n).scale),'none');await page.keyboard.press('Escape');await page.locator('#orders-dialog').waitFor({state:'hidden'});assert.equal(await page.evaluate(()=>document.activeElement.id),'account-toggle');assert.deepEqual(errors,[]);
  }finally{catalogue?.release();orders?.release();invoices?.release();await context.close();}
 });
 test(`motion loading staff orders ${device} ${color}: access proof precedes orders and customer scaffolds`,{timeout:60000},async()=>{
  const {context,page,errors}=await screen(viewport,color);let orders,customers;
  try{orders=await held(page,'/api/staff-orders/orders');await page.goto(srv.base+'/orders');await orders.arrived;await scaffold(page,'#accessStatus',`staff-orders-${device}-${color}`);assert.equal(await page.locator('#ordersContent').isVisible(),false,'pending permissions never reveal old orders');orders.release();await page.locator('#ordersContent').waitFor();await page.locator('#orderList[aria-busy="false"]').waitFor();customers=await held(page,'/api/staff-orders/customers');await page.locator('[data-view="customers"]').click();await customers.arrived;await scaffold(page,'#customerList',`staff-customers-${device}-${color}`);customers.release();await page.locator('#customerList[aria-busy="false"]').waitFor();assert.equal(await page.locator('#customerList .sc-skeleton').count(),0);assert.deepEqual(errors,[]);
  }finally{orders?.release();customers?.release();await context.close();}
 });
}

test('diary first-load outage ends the shimmer and reconnect recovers without unlocking empty controls',{timeout:60000},async()=>{
 const {context,page,errors}=await screen({width:393,height:852},'light');let unavailable=true;
 try{
  await page.route('**/api/db/poll',route=>unavailable?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({code:'unavailable',message:'Synthetic offline data'})}):route.continue());
  await page.goto(srv.base+'/');await page.locator('#diaryLoading .banner').waitFor();assert.equal(await page.locator('#diaryLoading .sc-skeleton').count(),0);assert.equal(await page.locator('[data-panel="day"]').evaluate(n=>n.inert),true);
  unavailable=false;await page.evaluate(()=>dispatchEvent(new Event('online')));await page.waitForFunction(()=>document.querySelector('#diaryLoading')?.hidden&&!document.documentElement.hasAttribute('data-sc-session-locked'));assert.equal(await page.locator('[data-panel="day"]').evaluate(n=>n.inert),false);assert.deepEqual(errors,[]);
 }finally{unavailable=false;await context.close();}
});

test('staff windows use the shared motion and respond to a live reduced-motion change', async () => {
  const {context, page, errors} = await screen({width: 393, height: 640}, 'dark');
  try {
    await page.goto(srv.base + '/orders');
    const trigger = page.locator('#newOrder');
    const dialog = page.locator('#newOrderDialog');
    await trigger.click();
    const opening = await dialog.evaluate(node => {
      const style = getComputedStyle(node);
      return {
        open: node.open,
        scale: style.getPropertyValue('--dialog-start-scale').trim(),
        transitions: style.transitionProperty.split(', '),
      };
    });
    assert.equal(opening.open, true);
    assert.equal(opening.scale, '.985');
    assert.ok(opening.transitions.includes('scale'));
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.waitForFunction(() => getComputedStyle(document.getElementById('newOrderDialog')).transitionProperty === 'none');
    assert.equal(await dialog.evaluate(node => getComputedStyle(node).scale), 'none');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state: 'hidden'});
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('staff Wholesale marks the selected section and reveals content only when motion is enabled', async () => {
  const {context, page, errors} = await screen({width: 320, height: 640}, 'dark');
  try {
    await page.goto(srv.base + '/orders');
    const track = page.getByRole('navigation', {name: 'Wholesale sections'});
    const orders = track.getByRole('button', {name: 'Orders & dispatch', exact: true});
    const tabs = track.getByRole('button', {name: 'Tabs', exact: true});
    const customers = track.getByRole('button', {name: 'Customers', exact: true});
    const assertSelected = async button => {
      assert.equal(await track.locator('button[aria-pressed="true"]').count(), 1);
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      const line = await button.evaluate(node => {
        const style = getComputedStyle(node, '::after');
        return [style.content, style.borderBlockEndStyle, style.borderBlockEndWidth];
      });
      assert.deepEqual(line, ['""', 'solid', '2px']);
    };
    await page.locator('#orderList[aria-busy="false"]').waitFor();
    await assertSelected(orders);
    const readReveals = await watchReveals(page, '#ordersView, #tabsView, #customersView');
    assert.ok(await customers.evaluate(node => getComputedStyle(node).transitionProperty.split(', ').includes('color')));

    await customers.click();
    await page.locator('#customersView').waitFor();
    await assertSelected(customers);
    assert.equal(await orders.evaluate(node => getComputedStyle(node, '::after').content), 'none');
    assert.equal(await readReveals(), 1);

    await tabs.press('Enter');
    await page.locator('#tabsView').waitFor();
    await assertSelected(tabs);
    assert.equal(await tabs.evaluate(node => document.activeElement === node), true);
    assert.equal(await readReveals(), 2);

    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.waitForFunction(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    await orders.click();
    await page.locator('#ordersView').waitFor();
    await assertSelected(orders);
    assert.equal(await orders.evaluate(node => getComputedStyle(node).transitionDuration), '0s');
    assert.equal(await readReveals(), 2);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

async function watchReveals(page, selector) {
  await page.evaluate(target => {
    const animate = Element.prototype.animate;
    window.motionReveals = [];
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.matches(target)) window.motionReveals.push(animation);
      return animation;
    };
  }, selector);
  return () => page.evaluate(() => window.motionReveals.filter(animation => animation.id === 'sc-reveal').length);
}

async function captureReveal(page, label) {
  const directory = process.env.MOTION_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, {recursive: true});
  await page.evaluate(() => {
    const animation = window.motionReveals.findLast(animation => animation.id === 'sc-reveal');
    animation.pause();
  });
  for (const [frame, fraction] of [['start', 0], ['middle', 0.5], ['end', 1]]) {
    await page.evaluate(at => {
      const animation = window.motionReveals.findLast(animation => animation.id === 'sc-reveal');
      if (at === 1) animation.finish();
      else animation.currentTime = animation.effect.getTiming().duration * at;
    }, fraction);
    await page.screenshot({path: `${directory}/${label}-${frame}.png`});
  }
}

test('staff toast replacement keeps the latest message and Undo available with reduced motion', async () => {
  const {context, page, errors} = await screen({width: 393, height: 852}, 'dark');
  try {
    await page.goto(srv.base + '/orders');
    await page.locator('#orderList[aria-busy="false"]').waitFor();
    await page.clock.install();
    const initial = await page.evaluate(() => {
      document.querySelector('#newOrder').focus();
      SC.makeToast(100)('Saving changes');
      SC.makeToast(1000)('Changes saved', ['Undo', () => { document.body.dataset.toastUndone = 'yes'; }]);
      const node = document.querySelector('#toast');
      return {
        text: node.querySelector('span').textContent,
        animation: node.getAnimations().some(animation => animation.id === 'sc-toast-reveal'),
      };
    });
    const toast = page.locator('#toast');
    assert.deepEqual(initial, {text: 'Changes saved', animation: true});
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.waitForFunction(() => !document.querySelector('#toast').getAnimations().length);
    await page.clock.fastForward(250);
    assert.equal(await toast.isVisible(), true, 'a replaced toast timer cannot dismiss the new message');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'newOrder');
    await toast.getByRole('button', {name: 'Undo', exact: true}).press('Enter');
    assert.equal(await toast.isVisible(), false);
    assert.equal(await page.locator('body').getAttribute('data-toast-undone'), 'yes');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('Admin Activity animates a new inspection and preserves open reports during a redraw', async () => {
  for (const message of ['Activity motion sample one', 'Activity motion sample two']) {
    await api('/api/errors', {app: 'Admin', page: '/admin', message, detail: 'Synthetic report for the motion test'});
  }
  const {context, page, errors} = await screen({width: 1440, height: 900}, 'dark');
  try {
    await page.goto(srv.base + '/admin#activity');
    await page.getByRole('button', {name: 'Errors', exact: true}).click();
    await page.locator('#activityDetail .activity-detail-body').waitFor();
    const readReveals = await watchReveals(page, '#activityDetail .activity-detail-body');
    const inspect = page.getByRole('button', {name: /^Inspect event: Activity motion sample/})
      .and(page.locator(':not([aria-pressed="true"])')).first();
    const name = await inspect.getAttribute('aria-label');
    const sameEvent = page.getByRole('button', {name, exact: true});
    await inspect.press('Enter');
    assert.equal(await sameEvent.getAttribute('aria-pressed'), 'true');
    assert.equal(await readReveals(), 1);
    await captureReveal(page, 'admin-activity');
    await sameEvent.press('Enter');
    assert.equal(await readReveals(), 1, 'the same selected event does not replay the entrance');
    assert.equal(await sameEvent.evaluate(node => document.activeElement === node), true);

    const message = name.replace('Inspect event: ', '');
    const report = page.locator('.haserr').filter({hasText: message}).locator('details.errdetail');
    const summary = report.locator('summary');
    await summary.press('Enter');
    assert.equal(await report.getAttribute('open'), '');
    assert.equal(await report.evaluate(node => getComputedStyle(node, '::details-content').animationName), 'sc-disclose-enter');
    const search = page.getByRole('searchbox', {name: 'Search activity'});
    const original = await search.elementHandle();
    await search.fill(message);
    await page.waitForFunction(input => !input.isConnected, original);
    await original.dispose();
    assert.equal(await report.getAttribute('open'), '');
    assert.equal(await report.evaluate(node => getComputedStyle(node, '::details-content').animationName), 'none');
    assert.equal(await readReveals(), 1, 'preserving an open report does not replay the entrance');
    await summary.press('Enter');
    await page.waitForFunction(() => !document.querySelector('details.errdetail[data-sc-disclosure-restored]'));
    await summary.press('Enter');
    assert.equal(await report.evaluate(node => getComputedStyle(node, '::details-content').animationName), 'sc-disclose-enter');
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.waitForFunction(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    assert.equal(await report.evaluate(node => getComputedStyle(node, '::details-content').animationName), 'none');
    assert.equal(await summary.evaluate(node => document.activeElement === node), true);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('Rota reveals the chosen day without replacing its focused button', async () => {
  const {context, page, errors} = await screen({width: 393, height: 852}, 'dark');
  try {
    await page.goto(srv.base + '/rota/#week');
    const strip = page.getByRole('group', {name: 'Day', exact: true});
    await strip.waitFor();
    const next = strip.getByRole('button', {pressed: false}).first();
    const key = await next.getAttribute('data-rota-focus');
    const day = strip.locator(`[data-rota-focus="${key}"]`);
    const original = await day.elementHandle();
    const readReveals = await watchReveals(page, '[data-rota-day-content]');
    await day.press('Enter');
    assert.equal(await day.getAttribute('aria-pressed'), 'true');
    assert.equal(await original.evaluate(node => node.isConnected && document.activeElement === node), true);
    await original.dispose();
    assert.equal(await readReveals(), 1);
    await captureReveal(page, 'staff-rota-day');
    await day.press('Enter');
    assert.equal(await readReveals(), 1, 'reselecting the day keeps its content still');
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.waitForFunction(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    await strip.getByRole('button', {pressed: false}).first().press('Enter');
    assert.equal(await day.getAttribute('aria-pressed'), 'false');
    assert.equal(await readReveals(), 1);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('Diary date navigation only reveals a changed date when motion is enabled', async () => {
  const {context, page, errors} = await screen({width: 393, height: 852}, 'light');
  try {
    await page.goto(srv.base + '/');
    const day = page.locator('[data-panel="day"][aria-busy="false"]');
    await day.waitFor();
    const date = page.locator('#dayDate');
    const start = await date.inputValue();
    const readReveals = await watchReveals(page, '[data-panel="day"]');
    const previous = page.getByRole('button', {name: 'Previous day', exact: true});
    await previous.press('Enter');
    assert.notEqual(await date.inputValue(), start);
    assert.equal(await readReveals(), 1);
    await captureReveal(page, 'staff-diary-day');
    await date.dispatchEvent('change');
    assert.equal(await readReveals(), 1, 'the same date does not replay the entrance');
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.waitForFunction(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    const next = page.getByRole('button', {name: 'Next day', exact: true});
    await next.press('Enter');
    assert.equal(await date.inputValue(), start);
    assert.equal(await readReveals(), 1);
    assert.equal(await day.evaluate(node => node.getAnimations().length), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
