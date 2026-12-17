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
  payment:{paid:true,status:'paid',outstandingPence:0,totalPence:123456789},totals:{grossPence:123456789,netPence:123456789,vatPence:0}
});
const response = (invoices, nextCursor, count = 3) => ({count,nextCursor,invoices,summary:{outstandingPence:0,overduePence:0,overdueCount:0,reviewCount:0}});
for (const [device,width] of [['phone',320],['desktop',1440]]) {
  test(`Trade invoice pagination preserves current disclosure and keyboard focus on ${device}`, {timeout:30000}, async () => {
    const ctx = await browser.newContext({viewport:{width,height:device==='phone'?852:1000}, reducedMotion:'reduce'});
    const [name,value] = buyer.split('='); await ctx.addCookies([{name,value,url:srv.base}]);
    let enter, release, beginRefresh, releaseRefresh;
    const started = new Promise(r=>enter=r), hold = new Promise(r=>release=r);
    const refreshStarted = new Promise(r=>beginRefresh=r), refreshHold = new Promise(r=>releaseRefresh=r);
    let firstPages = 0, finalReads = 0;
    try {
      const page = await ctx.newPage();
      await page.route('**/api/wholesale/invoices*', async route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (!cursor) {
          if (++firstPages > 1) { beginRefresh(); await refreshHold; }
          return route.fulfill({json:{...response([invoice('1002','2026-11-10')],'fixture-next'),statementAvailable:true}});
        }
        if (cursor === 'fixture-end') {
          finalReads++;
          return route.fulfill({json:response([invoice('1000','2026-09-12')],null)});
        }
        assert.equal(cursor,'fixture-next'); enter(); await hold;
        return route.fulfill({json:response([invoice('1001','2026-10-12')],'fixture-end')});
      });
      await page.goto(srv.base + '/wholesale/');
      await page.locator('#products[aria-busy="false"]').waitFor();
      await openWholesaleOrders(page);
      await page.locator('#history-invoices').click();
      const details = page.locator('[data-customer-invoice="1002"] details');
      await details.waitFor();
      assert.ok(await page.locator('[data-statement-pdf]').evaluate(link=>{
        const box = link.getBoundingClientRect(), body = link.closest('#orders-body').getBoundingClientRect();
        return box.left >= body.left && box.right <= body.right + 1 && box.height >= 44 && link.scrollWidth <= link.clientWidth + 1;
      }), 'the statement link fits the history window and has a full touch target');
      assert.ok(await page.locator('.invoice-card-total strong').evaluate(amount=>{
        const range=document.createRange(); range.selectNodeContents(amount);
        const head=amount.closest('.invoice-card-head').getBoundingClientRect();
        return range.getClientRects().length === 1 && range.getBoundingClientRect().right <= head.right + 1;
      }),'the complete monetary amount fits on one line');
      const adjustments = page.locator('#invoice-adjustments');
      let adjustmentReads = 0;
      await page.route('**/api/wholesale/invoices/adjustments*', async route => {
        adjustmentReads++;
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        assert.equal(cursor, adjustmentReads === 1 ? null : 'older');
        const item = { id: cursor ? '2-b' : '1-a', day: '2026-11-11', number: 'ABC-12345678901234567890',
          grossPence: cursor ? -600 : -123456789, kind: cursor ? 'refund' : 'credit' };
        return route.fulfill({ json: { items: [item], nextCursor: cursor ? null : 'older' } });
      });
      await adjustments.locator('summary').press('Enter');
      const credits = adjustments.locator('[data-adjustment-pdf]');
      await credits.first().waitFor();
      assert.equal(await credits.first().getAttribute('href'), '/api/wholesale/invoices/adjustments/1-a/pdf');
      assert.match(await credits.first().textContent(), /Credit note.*-£1,234,567\.89/s);
      await adjustments.getByRole('button', { name: 'Load earlier documents' }).press('Enter');
      await credits.nth(1).waitFor();
      assert.equal(adjustmentReads, 2);
      assert.match(await credits.nth(1).textContent(), /Refund.*-£6\.00/s);
      assert.ok(await credits.nth(1).evaluate(link => document.activeElement === link));
      assert.ok(await credits.evaluateAll(links => links.every(link =>
        link.getBoundingClientRect().height >= 44 && link.scrollWidth <= link.clientWidth + 1)));
      const more = page.locator('#invoice-more');
      await more.press('Enter');
      await started;
      assert.equal(await more.evaluate(el => el === document.activeElement),true,'requesting an invoice page retains its keyboard anchor');
      await page.keyboard.press('Enter');
      const summary = details.locator('summary');
      await summary.focus();
      await page.keyboard.press('Enter');
      assert.equal(await details.getAttribute('open'),'');
      release();
      await page.locator('[data-customer-invoice="1001"]').waitFor();
      assert.equal(await page.locator('[data-statement-pdf]').count(),0,'a response without statement access withdraws the link');
      assert.equal(await credits.count(), 0, 'losing account document access also removes loaded credit notes and refunds');
      assert.ok(await adjustments.isHidden());
      const dir = process.env.WHOLESALE_INVOICE_SCREENSHOTS;
      if (dir) { await mkdir(dir,{recursive:true}); await page.screenshot({path:`${dir}/${device}.png`}); }
      assert.equal(await details.getAttribute('open'),'', 'the invoice opened during pagination remains expanded');
      assert.equal(await summary.evaluate(node=>node===document.activeElement),true,'the newly expanded summary keeps keyboard focus');
      assert.equal(await page.locator('#invoice-count').textContent(),'Showing 2 of 3 invoices');
      await more.focus();
      await page.keyboard.press('Enter');
      await more.waitFor({state:'hidden'});
      assert.equal(finalReads,1);
      assert.equal(await page.locator('[data-customer-invoice="1000"] summary').evaluate(el=>el===document.activeElement),true,'new invoices are reachable after the paging control disappears');
      await page.locator('#refresh-invoices').press('Enter');
      await refreshStarted;
      assert.equal(await page.locator('#refresh-invoices').evaluate(el=>el===document.activeElement),true,'refresh stays focused while waiting');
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

test('reopening history waits for invoice visibility before displaying a previous read', async () => {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 }, reducedMotion:'reduce' });
  const [name, value] = buyer.split('=');
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const invoiceStarted = Promise.withResolvers(), invoiceGate = Promise.withResolvers();
  const invoiceSettled = Promise.withResolvers();
  let revoked = false, invoiceReads = 0;
  const page = await ctx.newPage();
  try {
    await page.route('**/api/wholesale/invoices*', async route => {
      if (++invoiceReads > 1) {
        invoiceStarted.resolve(); await invoiceGate.promise;
        try {
          await route.fulfill({ json: { ...response([invoice('late', '2026-11-11')], null), statementAvailable: true } });
        } catch (error) {
          if (!route.request().failure()) throw error;
        } finally {
          invoiceSettled.resolve();
        }
        return;
      }
      return route.fulfill({ json: { ...response([invoice('old', '2026-11-10')], null), statementAvailable: true } });
    });
    await page.route('**/api/wholesale/session', async route => {
      const result = await route.fetch();
      if (!revoked || route.request().headers()['x-sc-session-check']) return route.fulfill({ response: result });
      started.resolve();
      await gate.promise;
      return route.fulfill({ json: { ...await result.json(), invoices: false } });
    });
    await page.goto(srv.base + '/wholesale/');
    await openWholesaleOrders(page);
    await page.locator('#history-invoices').click();
    const old = page.locator('[data-customer-invoice="old"]');
    await old.waitFor();
    assert.equal(await page.locator('[data-statement-pdf]').count(), 1);
    await page.locator('#refresh-invoices').click();
    await invoiceStarted.promise;
    await page.locator('#orders-dialog [data-close]').click();
    revoked = true;
    await openWholesaleOrders(page);
    await started.promise;
    const tab = page.locator('#history-invoices');
    if (await tab.isVisible()) await tab.click();
    assert.ok(await old.isHidden(), 'a previous permission cannot expose cached invoices while the current check is pending');
    assert.equal(await page.locator('[data-statement-pdf]').count(), 0, 'the statement link is removed while access is being checked');
    assert.ok(await tab.isHidden());
    gate.resolve();
    await page.locator('#order-history[aria-busy="false"]').waitFor();
    assert.equal(await old.count(), 0, 'a revoked permission clears previously available invoice details');
    assert.equal(await page.locator('#customer-invoice-summary').textContent(), '');
    invoiceGate.resolve(); await invoiceSettled.promise;
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await page.locator('[data-customer-invoice]').count(), 0, 'a held refresh cannot restore the withdrawn invoices');
    assert.equal(await page.locator('[data-statement-pdf]').count(), 0, 'a held refresh cannot restore statement access');
  } finally { gate.resolve(); invoiceGate.resolve(); await page.unrouteAll({behavior:'wait'}); await ctx.close(); }
});

test('an expired invoice visibility check cannot sign out a later My orders visit', { timeout: 30000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const previousStarted = Promise.withResolvers(), checkPrevious = Promise.withResolvers();
  const previousStatus = Promise.withResolvers(), releasePrevious = Promise.withResolvers();
  try {
    const credentials = { username: 'invoice.buyer', password: 'local-buyer-password' };
    const previous = (await post('/api/wholesale/auth/login', credentials)).cookie;
    async function useSession(cookie) {
      const [name, value] = cookie.split('=');
      await ctx.addCookies([{ name, value, url: srv.base }]);
    }
    await useSession(previous);
    await page.addInitScript(() => {
      const send = window.fetch;
      let tracking = false, historyChecks = 0;
      window.addEventListener('fixture:track-invoice-check', () => { tracking = true; }, { once: true });
      window.fetch = async function (input, options) {
        const headers = new Headers(options?.headers);
        // The first opening checks the orders owner, then checks invoice visibility.
        if (!tracking || input !== '/api/wholesale/session' || headers.has('x-sc-session-check') || ++historyChecks !== 2) {
          return send.call(this, input, options);
        }
        headers.set('x-fixture-previous-visit', '1');
        // The shared fetch wrapper retains the signal while the test delays its transport.
        const response = await send.call(this, input, { ...options, headers, signal: undefined });
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.documentElement.dataset.previousInvoiceCheckSettled = 'true';
        }));
        return response;
      };
    });
    await page.goto(srv.base + '/wholesale/');
    await page.locator('#products[aria-busy="false"]').waitFor();
    await page.evaluate(() => dispatchEvent(new Event('fixture:track-invoice-check')));
    await page.route('**/api/wholesale/session', async route => {
      const headers = await route.request().allHeaders();
      if (!headers['x-fixture-previous-visit']) return route.continue();
      previousStarted.resolve();
      await checkPrevious.promise;
      const response = await route.fetch({ headers: { ...headers, cookie: previous } });
      previousStatus.resolve(response.status());
      await releasePrevious.promise;
      await route.fulfill({ response });
    });
    await page.route('**/api/wholesale/invoices', route => route.fulfill({
      json: response([invoice('current-visit', '2026-11-10')], null, 1),
    }));

    await openWholesaleOrders(page);
    await previousStarted.promise;
    await page.locator('#order-history[aria-busy="false"]').waitFor();
    const tab = page.getByRole('button', { name: 'Invoices', exact: true });
    assert.ok(await tab.isHidden(), 'the first visit is still checking invoice access');
    await post('/api/wholesale/auth/logout', {}, previous);
    checkPrevious.resolve();
    assert.equal(await previousStatus.promise, 401);
    await page.getByRole('button', { name: 'Close order history' }).click();

    const current = (await post('/api/wholesale/auth/login', credentials)).cookie;
    await useSession(current);
    await openWholesaleOrders(page);
    await tab.click();
    const currentInvoice = page.locator('[data-customer-invoice="current-visit"]');
    await currentInvoice.waitFor();
    const signIn = /\/wholesale\/signin\/?$/;
    const previousFinished = Promise.any([
      page.waitForURL(signIn, { timeout: 5000 }),
      page.locator('html[data-previous-invoice-check-settled]').waitFor({ state: 'attached', timeout: 5000 }),
    ]);
    releasePrevious.resolve();
    await previousFinished;
    assert.equal(new URL(page.url()).pathname, '/wholesale/', 'an old 401 leaves the renewed session in place');
    assert.ok(await currentInvoice.isVisible());

    await post('/api/wholesale/auth/logout', {}, current);
    await Promise.all([
      page.waitForURL(signIn, { timeout: 5000 }),
      page.getByRole('button', { name: 'Refresh invoices', exact: true }).click(),
    ]);
  } finally {
    checkPrevious.resolve();
    releasePrevious.resolve();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await ctx.close();
  }
});

for (const allowed of [true, false]) test(`invoice verification retry respects a confirmed ${allowed ? 'grant' : 'denial'}`, async () => {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 }, reducedMotion:'reduce' });
  const [name, value] = buyer.split('=');
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const page = await ctx.newPage();
  let retrying = false, checks = 0, invoiceReads = 0;
  try {
    await page.goto(srv.base + '/wholesale/');
    await page.locator('#products[aria-busy="false"]').waitFor();
    await page.route('**/api/wholesale/session', async route => {
      const result = await route.fetch();
      if (route.request().headers()['x-sc-session-check']) return route.fulfill({ response:result });
      const json = await result.json();
      if (!retrying) delete json.invoices;
      else {
        checks++; started.resolve(); await gate.promise;
        json.invoices = allowed;
      }
      await route.fulfill({ json });
    });
    await page.route('**/api/wholesale/invoices*', route => {
      invoiceReads++;
      return route.fulfill({ json: response([invoice('verified', '2026-11-10')], null) });
    });
    await openWholesaleOrders(page);
    const retry = page.getByRole('button', { name:'Retry invoice check' });
    const tab = page.locator('#history-invoices');
    await retry.waitFor();
    await page.locator('#order-history[aria-busy="false"]').waitFor();
    assert.ok(await tab.isHidden(), 'a missing flag cannot reveal invoices');
    assert.equal(await page.locator('#customer-invoice-summary').textContent(), '');
    assert.ok(await page.locator('#refresh-orders').isEnabled());
    retrying = true;
    await retry.press('Enter');
    await started.promise;
    assert.ok(await retry.isDisabled());
    assert.ok(await retry.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Enter');
    assert.ok(await tab.isHidden());
    assert.equal(invoiceReads, 0);
    assert.equal(checks, 1, 'repeated activation while verification is pending starts one check');
    gate.resolve();
    await retry.waitFor({ state:'hidden' });
    if (allowed) {
      assert.ok(await tab.evaluate(el => el === document.activeElement));
      await tab.press('Enter');
      await page.locator('[data-customer-invoice="verified"]').waitFor();
    } else {
      assert.ok(await tab.isHidden());
      assert.ok(await page.locator('#orders-body').evaluate(el => el === document.activeElement));
      assert.equal(invoiceReads, 0);
    }
  } finally { gate.resolve(); await page.unrouteAll({behavior:'wait'}); await ctx.close(); }
});

for (const [device, viewport] of [
  ['phone', { width: 320, height: 852 }],
  ['desktop', { width: 1440, height: 1000 }]
]) {
  test(`Invoice keyboard navigation survives a failed page and changing refresh on ${device}`, {timeout:30000}, async () => {
    const ctx = await browser.newContext({ viewport, reducedMotion:'reduce' });
    const [name, value] = buyer.split('=');
    await ctx.addCookies([{ name, value, url:srv.base }]);
    const failedPage = Promise.withResolvers(), releaseFailure = Promise.withResolvers();
    const refresh = Promise.withResolvers(), releaseRefresh = Promise.withResolvers();
    const current = invoice('current', '2026-11-10');
    const previous = invoice('earlier', '2026-10-12');
    const oldest = invoice('oldest', '2026-09-12');
    let firstReads = 0, earlierReads = 0;
    try {
      const page = await ctx.newPage();
      await page.route('**/api/wholesale/invoices*', async route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (cursor === 'fixture-next') {
          if (++earlierReads === 1) {
            failedPage.resolve();
            await releaseFailure.promise;
            return route.fulfill({ status:503, json:{ error:'Invoices temporarily unavailable' } });
          }
          return route.fulfill({json:response([previous, oldest], null)});
        }
        if (++firstReads === 1) return route.fulfill({json:response([current], 'fixture-next')});
        refresh.resolve();
        await releaseRefresh.promise;
        const updated = response([
          invoice('newest', '2026-11-12'), invoice('newer', '2026-11-11'), current, previous, oldest
        ], null, 5);
        updated.summary.reviewCount = 1;
        return route.fulfill({json:updated});
      });
      await page.goto(srv.base + '/wholesale/');
      await openWholesaleOrders(page);
      const tab = page.locator('#history-invoices');
      await tab.waitFor();
      await tab.press('Enter');
      const summary = page.locator('[data-customer-invoice="current"] summary');
      await summary.waitFor();
      const more = page.locator('#invoice-more');
      await more.press('Enter');
      await failedPage.promise;
      await page.keyboard.press('Enter');
      assert.equal(await more.evaluate(node => node === document.activeElement), true);
      releaseFailure.resolve();
      await page.getByText('Couldn’t load earlier invoices. Try again.').waitFor();
      assert.equal(await more.evaluate(node => node === document.activeElement), true);
      assert.equal(earlierReads, 1);
      await page.keyboard.press('Enter');
      const earlier = page.locator('[data-customer-invoice="earlier"] summary');
      await earlier.waitFor();
      assert.equal(await earlier.evaluate(node => node === document.activeElement), true);

      await page.locator('#refresh-invoices').press('Enter');
      await refresh.promise;
      await summary.press('Enter');
      const top = (await summary.boundingBox()).y;
      releaseRefresh.resolve();
      await page.locator('[data-customer-invoice="newest"]').waitFor();
      await page.getByText('1 invoice has an unconfirmed balance.', {exact:false}).waitFor();
      assert.equal(await summary.evaluate(node => node === document.activeElement && node.parentElement.open), true);
      const after = (await summary.boundingBox()).y;
      assert.ok(Math.abs(after - top) <= 1, `the focused invoice stays at its reading position (${top} → ${after})`);
    } finally {
      releaseFailure.resolve();
      releaseRefresh.resolve();
      await ctx.close();
    }
  });
}

for (const [device, width] of [['phone', 320], ['desktop', 1440]]) {
  test(`Refreshing preserves loaded invoice pages and the earlier reading position on ${device}`, { timeout: 30000 }, async () => {
    const ctx = await browser.newContext({ viewport: { width, height: 852 }, reducedMotion: 'reduce' });
    const [name, value] = buyer.split('=');
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const failedPage = Promise.withResolvers(), failedGate = Promise.withResolvers();
    const refreshedPage = Promise.withResolvers(), refreshGate = Promise.withResolvers();
    const newer = invoice('1003', '2026-11-12');
    const newest = invoice('1006', '2026-11-13');
    const earlier = invoice('1002', '2026-11-10');
    const older = invoice('1001', '2026-10-12');
    const oldest = invoice('1000', '2026-09-12');
    const refreshedEarlier = {
      ...earlier,
      paymentTerms: { label: '14 days from invoice' },
      payment: { ...earlier.payment, paid: false, status: 'overdue', outstandingPence: 123456789 }
    };
    const requests = [];
    let phase = 'initial';
    try {
      const page = await ctx.newPage();
      await page.route('**/api/wholesale/invoices*', async route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        requests.push(cursor);
        if (phase === 'initial') {
          return route.fulfill({ json: cursor
            ? response([earlier, older], '1001', 5)
            : response([newer, invoice('1005', '2026-11-13')], '1003', 5) });
        }
        if (!cursor) return route.fulfill({ json: response([newest, invoice('1004', '2026-11-13')], '1004', 6) });
        if (cursor === '1002') return route.fulfill({ json: response([older, oldest], null, 6) });
        if (phase === 'failure') {
          failedPage.resolve();
          await failedGate.promise;
          return route.fulfill({ status: 503, json: { error: 'Invoices temporarily unavailable' } });
        }
        refreshedPage.resolve();
        await refreshGate.promise;
        return route.fulfill({ json: response([newer, refreshedEarlier], '1002', 6) });
      });
      await page.goto(srv.base + '/wholesale/');
      await openWholesaleOrders(page);
      await page.locator('#history-invoices').click();
      await page.locator('#invoice-more').click();
      const summary = page.locator('[data-customer-invoice="1002"] summary');
      await summary.press('Enter');
      const list = page.locator('#customer-invoices-list');
      const refresh = page.locator('#refresh-invoices');
      const idle = () => page.locator('#customer-invoices-list[aria-busy="false"]').waitFor();

      phase = 'failure';
      await refresh.press('Enter');
      await Promise.race([failedPage.promise, idle()]);
      assert.deepEqual(requests, [null, '1003', null, '1004']);
      assert.equal(await list.locator('[data-customer-invoice="1004"]').count(), 0, 'the fresh first page waits for the earlier page');
      failedGate.resolve();
      await page.getByText('Refresh unavailable. Showing the last loaded invoices.').waitFor();
      assert.ok(await summary.evaluate(el => el.parentElement.open));
      assert.equal(await list.locator('[data-customer-invoice="1005"]').count(), 1);

      phase = 'success';
      await refresh.press('Enter');
      await refreshedPage.promise;
      await summary.focus();
      const top = (await summary.boundingBox()).y;
      refreshGate.resolve();
      await idle();
      assert.equal(await list.locator('[data-customer-invoice="1005"]').count(), 0, 'an invoice absent from the refreshed pages is removed');
      assert.equal(await list.locator('[data-customer-invoice="1002"] .invoice-state').textContent(), 'Overdue');
      assert.ok(await summary.evaluate(el => el === document.activeElement && el.parentElement.open));
      assert.ok(Math.abs((await summary.boundingBox()).y - top) <= 1);
      assert.equal(await page.locator('#invoice-count').textContent(), 'Showing 4 of 6 invoices');
      await page.locator('#invoice-more').press('Enter');
      await list.locator('[data-customer-invoice="1000"]').waitFor();
      assert.deepEqual(requests, [null, '1003', null, '1004', null, '1004', '1002']);
    } finally {
      failedGate.resolve();
      refreshGate.resolve();
      await ctx.close();
    }
  });
}

for (const scenario of ['different account', 'empty page after account change', 'permission withdrawn']) {
  test(`A multi-page refresh clears invoices for ${scenario}`, { timeout: 30000 }, async () => {
    const ctx = await browser.newContext();
    const [name, value] = buyer.split('=');
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const reload = Promise.withResolvers();
    const earlier = invoice('1001', '2026-10-12');
    let refreshing = false, switched = false;
    try {
      const page = await ctx.newPage();
      await page.route('**/api/wholesale/invoices*', route => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        if (!cursor) return route.fulfill({ json: response([invoice('1002', '2026-11-10')], '1002', 2) });
        if (!refreshing) return route.fulfill({ json: response([earlier], null, 2) });
        switched = true;
        const rows = scenario === 'different account'
          ? [{ ...earlier, customerId: 'different-business' }]
          : scenario === 'permission withdrawn' ? [earlier] : [];
        return route.fulfill({ json: response(rows, null, rows.length) });
      });
      await page.route('**/api/wholesale/session', async route => {
        const result = await route.fetch();
        if (!switched) return route.fulfill({ response: result });
        const current = await result.json();
        return route.fulfill({ json: scenario === 'permission withdrawn'
          ? { ...current, invoices: false }
          : { ...current, me: { ...current.me, id: 'different-account' } } });
      });
      await page.route('**/wholesale/', async route => {
        if (!switched) return route.continue();
        // A 204 lets the test inspect the cleared page after the reload was requested.
        await route.fulfill({ status: 204 });
        reload.resolve();
      });
      await page.goto(srv.base + '/wholesale/');
      await openWholesaleOrders(page);
      const tab = page.locator('#history-invoices');
      await tab.click();
      await page.locator('#invoice-more').click();
      await page.locator('[data-customer-invoice="1001"]').waitFor();

      refreshing = true;
      await page.locator('#refresh-invoices').click();
      if (scenario !== 'permission withdrawn') await reload.promise;
      await tab.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-customer-invoice]').count(), 0);
      assert.equal(await page.locator('#customer-invoice-summary').textContent(), '');
    } finally {
      await ctx.close();
    }
  });
}
