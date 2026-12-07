import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { startServer, SETUP_CODE } from './harness.mjs';
import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');
let srv, browser, buyer;
async function post(path, data, auth) {
  const response = await fetch(srv.base + path, {method:'POST', headers:{'content-type':'application/json', ...(auth ? {cookie:auth} : {})}, body:JSON.stringify(data)});
  const result = await response.json();
  assert.ok(response.ok, path + ': ' + JSON.stringify(result));
  return {result, cookie:(response.headers.getSetCookie().find(v=>/^sf(?:bb|_wholesale)_session=[\w-]/.test(v))||'').split(';')[0]};
}
before(async () => {
  srv = await startServer();
  const admin = (await post('/api/auth/setup', {name:'Test Owner',username:'owner',password:'local-owner-password',code:SETUP_CODE})).cookie;
  const {customer} = (await post('/api/admin/wholesale/customers',{business:'Fixture Coffee',contact:'Fixture Buyer',email:'buyer@example.test',address:'10 Fixture Street',postcode:'NR1 1AA',status:'Active'},admin)).result;
  const {temporaryPassword} = (await post(`/api/admin/wholesale/customers/${customer.id}/account`,{username:'focus.buyer'},admin)).result;
  buyer = (await post('/api/wholesale/auth/change-password',{username:'focus.buyer',password:temporaryPassword,newPassword:'local-buyer-password'})).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async()=>{await browser?.close(); await srv?.stop();});
const order = (id, day, status = 'New') => ({
  id, createdAt:Date.UTC(2026,10,day), packs:2, pence:2200, status, delivery:'Roastery collection',
  locationSnapshot:{ name: 'Market café' },
  lines:[{quantity:2,title:'FixtureCoffee'.repeat(6),packLabel:'1 kg',grindLabel:'Whole beans',price:1100}]
});
const newer = order('WS-1002',10);
const earlier = order('WS-1001',5);
const last = order('WS-1000',1);
const response = (orders, nextCursor, count = 3) => ({count,nextCursor,orders});
const focused = locator => locator.evaluate(node=>node===document.activeElement);
const gate = () => {
  let begin, release;
  const started = new Promise(r=>begin=r), hold = new Promise(r=>release=r);
  return {begin, release, started, hold};
};

for (const [device,width] of [['phone',393],['desktop',1440]]) {
  test(`Trade orders keep the current open card and keyboard place after a delayed update on ${device}`, {timeout:30000}, async () => {
    const ctx = await browser.newContext({viewport:{width,height:device==='phone'?852:1000}, reducedMotion:'reduce'});
    const [name,value] = buyer.split('='); await ctx.addCookies([{name,value,url:srv.base}]);
    const append = gate(), finalPage = gate(), refresh = gate(), removed = gate(), backFromInvoices = gate();
    let reads = 0, lastReads = 0;
    const refreshCursors = [];
    try {
      const page = await ctx.newPage();
      await page.route('**/api/wholesale/orders*', async route => {
        const url = new URL(route.request().url());
        if (url.pathname !== '/api/wholesale/orders') return route.continue();
        const cursor = url.searchParams.get('cursor');
        if (cursor) {
          if (reads > 1) {
            refreshCursors.push(cursor);
            switch (cursor) {
              case 'refresh-next': return route.fulfill({json:response([earlier],'refresh-last')});
              case 'refresh-last': return route.fulfill({json:response([last],null)});
              case 'removed-next':
              case 'background-next': return route.fulfill({json:response([last],null,2)});
              default: assert.fail('Refresh reused an earlier cursor: ' + cursor);
            }
          }
          if (cursor === 'fixture-last') {
            lastReads++;
            finalPage.begin(); await finalPage.hold;
            return route.fulfill({json:response([earlier,last],null)});
          }
          assert.equal(cursor,'fixture-next'); append.begin(); await append.hold;
          return route.fulfill({json:response([order('WS-1002',10,'Preparing'),earlier],'fixture-last')});
        }
        switch (++reads) {
          case 2:
            refresh.begin(); await refresh.hold;
            return route.fulfill({json:response([newer],'refresh-next')});
          case 3:
            removed.begin(); await removed.hold;
            return route.fulfill({json:response([earlier],'removed-next',2)});
          case 4:
            backFromInvoices.begin(); await backFromInvoices.hold;
            return route.fulfill({json:response([earlier],'background-next',2)});
        }
        return route.fulfill({json:response([newer],'fixture-next')});
      });
      await page.goto(srv.base + '/wholesale/');
      await page.locator('#products[aria-busy="false"]').waitFor();
      await openWholesaleOrders(page);
      const card = page.locator('[data-history-order="WS-1002"]');
      const details = card.locator('details'), summary = details.locator('summary');
      await details.waitFor();
      assert.match(await card.locator('.history-summary').first().innerText(), /Market café/, 'the order location is visible before expanding details');
      await page.locator('#history-more').click();
      await append.started;
      await summary.focus();
      await page.keyboard.press('Enter');
      assert.equal(await details.getAttribute('open'),'');
      assert.ok(await card.locator('.history-lines li').first().evaluate(row=>{
        const range = document.createRange(); range.selectNodeContents(row.querySelector('span'));
        return range.getBoundingClientRect().right <= row.querySelector('strong').getBoundingClientRect().left;
      }),'a long coffee name keeps clear of its line total');
      append.release();
      await page.locator('[data-history-order="WS-1001"]').waitFor();
      const dir = process.env.WHOLESALE_ORDER_FOCUS_SCREENSHOTS;
      if (dir) { await mkdir(dir,{recursive:true}); await page.screenshot({path:`${dir}/${device}.png`}); }
      assert.equal(await page.locator('[data-history-order]').count(),2,'append deduplicates page overlap');
      assert.match(await card.locator('.order-state').textContent(),/Preparing/,'overlap still updates order status');
      assert.equal(await details.getAttribute('open'),'','opening details during pagination is not undone');
      assert.equal(await focused(summary),true,'the selected summary keeps keyboard focus');
      const more = page.locator('#history-more');
      await more.focus();
      await page.keyboard.press('Enter');
      await finalPage.started;
      assert.equal(await more.isDisabled(),true);
      assert.equal(await focused(more),true,'the busy control retains keyboard focus');
      await page.keyboard.press('Enter');
      finalPage.release();
      await more.waitFor({state:'hidden'});
      assert.equal(lastReads,1,'busy activation does not request another page');
      assert.equal(await focused(page.locator('[data-history-order="WS-1000"] summary')),true,'the last page moves owned focus to its first newly loaded order');
      await page.locator('#refresh-orders').click();
      await refresh.started;
      await summary.focus();
      await page.keyboard.press('Enter');
      assert.equal(await details.getAttribute('open'),null);
      const reorder = card.locator('[data-reorder]');
      await reorder.focus();
      refresh.release();
      await page.locator('#order-history[aria-busy="false"]').waitFor();
      assert.equal(await details.getAttribute('open'),null,'closing details during refresh is not undone');
      assert.equal(await focused(reorder),true,'refresh preserves focus on the selected action');
      await page.locator('#refresh-orders').click();
      await removed.started;
      await summary.focus();
      removed.release();
      await card.waitFor({state:'detached'});
      assert.equal(await focused(page.locator('#orders-body')),true,'removing the active order leaves focus inside the list');
      assert.equal(await page.locator('#history-count').innerText(),'Showing 2 of 2 orders');
      assert.equal(await page.locator('[data-history-order="WS-1000"]').count(),1,'refresh retains the order on the second page');
      await page.locator('#refresh-orders').click();
      await backFromInvoices.started;
      await page.locator('#history-invoices').click();
      backFromInvoices.release();
      await page.locator('#order-history[aria-busy="false"]').waitFor({state:'attached'});
      assert.equal(await focused(page.locator('#history-invoices')),true,'completion cannot pull focus from the other section');
      assert.deepEqual(refreshCursors,['refresh-next','refresh-last','removed-next','background-next']);
    } finally { append.release(); finalPage.release(); refresh.release(); removed.release(); backFromInvoices.release(); await ctx.close(); }
  });
}
