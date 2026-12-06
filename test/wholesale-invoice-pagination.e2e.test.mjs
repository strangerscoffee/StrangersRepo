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
  const {customer} = (await post('/api/admin/wholesale/customers',{business:'Fixture Coffee',contact:'Invoice Buyer',email:'invoices@example.test',address:'10 Fixture Street',postcode:'NR1 1AA',status:'Active'},admin)).result;
  const {temporaryPassword} = (await post(`/api/admin/wholesale/customers/${customer.id}/account`,{username:'invoice.buyer'},admin)).result;
  buyer = (await post('/api/wholesale/auth/change-password',{username:'invoice.buyer',password:temporaryPassword,newPassword:'local-buyer-password'})).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async()=>{await browser?.close(); await srv?.stop();});
const invoice = (id, date) => ({
  id, number:`FIXTURE-${id}`, invoiceDate:date, orderId:`ORDER-${id}`, billTo:{name:'Fixture Coffee',address:'10 Fixture Street',postcode:'NR1 1AA'},
  payment:{paid:true,status:'paid',outstandingPence:0,totalPence:2200},totals:{grossPence:2200,netPence:2200,vatPence:0}
});
const response = (invoices, nextCursor) => ({count:2,nextCursor,invoices,summary:{outstandingPence:0,overduePence:0,overdueCount:0,reviewCount:0}});
for (const [device,width] of [['phone',393],['desktop',1440]]) {
  test(`Trade invoice pagination preserves current disclosure and keyboard focus on ${device}`, {timeout:30000}, async () => {
    const ctx = await browser.newContext({viewport:{width,height:device==='phone'?852:1000}, reducedMotion:'reduce'});
    const [name,value] = buyer.split('='); await ctx.addCookies([{name,value,url:srv.base}]);
    let enter, release, beginRefresh, releaseRefresh;
    const started = new Promise(r=>enter=r), hold = new Promise(r=>release=r);
    const refreshStarted = new Promise(r=>beginRefresh=r), refreshHold = new Promise(r=>releaseRefresh=r);
    let firstPages = 0;
    try {
      const page = await ctx.newPage();
      await page.route('**/api/wholesale/invoices*', async route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (!cursor) {
          if (++firstPages > 1) { beginRefresh(); await refreshHold; }
          return route.fulfill({json:response([invoice('1002','2026-11-10')],'fixture-next')});
        }
        assert.equal(cursor,'fixture-next'); enter(); await hold;
        return route.fulfill({json:response([invoice('1001','2026-10-12')],null)});
      });
      await page.goto(srv.base + '/wholesale/');
      await page.locator('#products[aria-busy="false"]').waitFor();
      await openWholesaleOrders(page);
      await page.locator('#history-invoices').click();
      const details = page.locator('[data-customer-invoice="1002"] details');
      await details.waitFor();
      await page.locator('#invoice-more').click();
      await started;
      const summary = details.locator('summary');
      await summary.focus();
      await page.keyboard.press('Enter');
      assert.equal(await details.getAttribute('open'),'');
      release();
      await page.locator('[data-customer-invoice="1001"]').waitFor();
      const dir = process.env.WHOLESALE_INVOICE_SCREENSHOTS;
      if (dir) { await mkdir(dir,{recursive:true}); await page.screenshot({path:`${dir}/${device}.png`}); }
      assert.equal(await details.getAttribute('open'),'', 'the invoice opened during pagination remains expanded');
      assert.equal(await summary.evaluate(node=>node===document.activeElement),true,'the newly expanded summary keeps keyboard focus');
      assert.equal(await page.locator('#invoice-count').textContent(),'Showing 2 of 2 invoices');
      await page.locator('#refresh-invoices').click();
      await refreshStarted;
      await summary.focus();
      await page.keyboard.press('Enter');
      assert.equal(await details.getAttribute('open'),null);
      const orders = page.locator('#history-orders');
      await orders.click();
      releaseRefresh();
      await page.locator('#customer-invoices-list[aria-busy="false"]').waitFor({state:'attached'});
      assert.equal(await orders.evaluate(node=>node===document.activeElement),true,'invoice completion cannot take focus back from orders');
      await page.locator('#history-invoices').click();
      assert.equal(await details.getAttribute('open'),null,'a disclosure closed during refresh stays closed');
    } finally { release(); releaseRefresh(); await ctx.close(); }
  });
}
