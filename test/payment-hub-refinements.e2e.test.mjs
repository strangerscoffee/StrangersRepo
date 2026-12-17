import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const hub = admin + '/#payment-hub';
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const invoicePath = '/api/admin/wholesale/invoices';
const screenshots = process.env.PAYMENT_HUB_REFINEMENT_SCREENSHOTS;
let fixture, browser;

before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  if (screenshots) await mkdir(screenshots, { recursive:true });
});
after(async () => { await browser?.close(); await fixture?.stop(); });

const company = { name:'Example QuickBooks company', realmId:'1234567890', environment:'production', status:'connected', currency:'GBP' };
const reservation = { id:'example-reservation', orderId:'example-order', orderReference:'ORDER-EXAMPLE', invoiceId:52,
  invoiceNumber:'INV-EXAMPLE', status:'reserved', version:2, amountPence:20000, appliedPence:800, canReconcile:true };
const receipt = { paymentId:'6501', reference:'BANK-EXAMPLE-6501', effect:'cash', status:'reserved', currency:'GBP',
  accountId:'example-customer', accountName:'Example Wholesale', totalPence:23344, unappliedPence:23344, reservedPence:20000,
  availablePence:3344, observedAt:Date.parse('2026-12-09'), version:3, reservations:[reservation], allocations:[] };
const applied = { ...receipt, paymentId:'6502', reference:'BANK-EXAMPLE-6502', status:'review', reviewKind:'refresh',
  totalPence:55123, unappliedPence:0, reservedPence:0, availablePence:0, reservations:[] };
const unconfirmed = { ...applied, paymentId:'6503', reference:'BANK-EXAMPLE-6503', totalPence:null, unappliedPence:null,
  reviewKind:'decision', accountId:null, customerId:'1970', customerName:'Example Wholesale',
  reason:'Verify which wholesale business owns this QuickBooks customer.' };

const invoice = (id, business) => ({ id, number:`INV-FIXTURE-${id}`, billTo:{ name:business }, invoiceDate:'2026-12-09',
  payment:{ status:'unpaid', outstandingPence:26800, totalPence:26800 }, paymentTerms:{ label:'30 days' }, totals:{ grossPence:26800 } });
const first = invoice(1040, 'Maple Coffee'), second = invoice(1039, 'Willow Coffee');
const earlier = invoice(1038, 'Cedar Coffee'), last = invoice(1037, 'Elm Coffee');
const invoicePage = (invoices, nextCursor, count = 4) => ({ invoices, nextCursor, count,
  summary:{ count, outstandingPence:107200, overduePence:0, reviewCount:0 } });

async function capture(page, name) {
  if (screenshots) await page.screenshot({ path:`${screenshots}/${name}.png`, animations:'disabled' });
}

for (const [layout, width, height] of [['desktop', 1440, 920], ['mobile', 390, 844]]) {
  test(`Receipt confirmation figures describe the action on ${layout}`, { timeout:30_000 }, async () => {
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch:layout === 'mobile' });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    let enableApply = false, writes = 0;
    const sync = { activity:'waiting' };
    try {
      await context.route(url => url.pathname === receiptPath || url.pathname.startsWith(receiptPath + '/'), route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() !== 'GET') {
          writes++;
          return route.fulfill({ status:400, json:{ message:'This fixture only supports reads.' } });
        }
        if (path === receiptPath) return route.fulfill({ json:{ company, sync, count:3, receipts:[receipt, applied, unconfirmed] } });
        if (path === receiptPath + '/sync') return route.fulfill({ json:{ company, sync } });
        const record = [receipt, applied, unconfirmed].find(entry => path.endsWith('/' + entry.paymentId));
        if (!record) return route.fallback();
        const data = enableApply && record === receipt ? { ...record, reservations:[{ ...reservation, canApply:true }] } : record;
        return route.fulfill({ json:{ company, sync, receipt:data, applyEnabled:enableApply } });
      });
      const form = page.locator('#phReceiptReview');
      const value = label => form.locator('dl > div').filter({ has:page.getByText(label, { exact:true }) }).locator('dd .ph-private-value');
      const selectReceipt = record => page.goto(hub + '/payments?payment=' + record.paymentId);
      const open = (record, action) => page.getByRole('region', { name:record.reference }).getByRole('button', { name:action, exact:true }).click();
      const close = () => form.getByRole('button', { name:'Back', exact:true }).click();

      await selectReceipt(receipt);
      await open(receipt, 'Reserve for order');
      await value('Available on this receipt').waitFor();
      assert.equal(await value('Available on this receipt').innerText(), '£33.44');
      assert.doesNotMatch(await form.ariaSnapshot(), /£233\.44|£200\.00/);
      await form.getByText(/determine how much can be reserved/).waitFor();
      const order = form.getByRole('textbox', { name:'Order reference or ID' });
      assert.equal(await order.inputValue(), receipt.reference);
      await capture(page, `${layout}-reserve-available`);
      await page.keyboard.press('h');
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-hide-figures') &&
        document.querySelector('#phReceiptReview [name=orderId]')?.value === '');
      assert.doesNotMatch(await form.ariaSnapshot(), /Example Wholesale|BANK-EXAMPLE-6501|£33\.44/);
      await form.getByText('Hidden', { exact:true }).first().waitFor();
      await page.keyboard.press('h');
      await value('Available on this receipt').waitFor();
      assert.equal(await order.inputValue(), '', 'revealing figures does not repopulate the cleared reference');
      await close();

      await open(receipt, 'Release reservation');
      await value('Amount to release').waitFor();
      assert.equal(await value('Amount to release').innerText(), '£200.00');
      await close();

      await open(receipt, 'Check QuickBooks');
      await value('Reserved for this order').waitFor();
      assert.equal(await value('Reserved for this order').innerText(), '£200.00');
      assert.equal(await value('Previously applied').innerText(), '£8.00');
      await form.getByText(/If you applied the receipt in QuickBooks/).waitFor();
      await close();

      await selectReceipt(applied);
      await open(applied, 'Check QuickBooks');
      await value('Receipt total').waitFor();
      assert.equal(await value('Receipt total').innerText(), '£551.23');
      assert.equal(await value('Unapplied in QuickBooks').innerText(), '£0.00');
      await capture(page, `${layout}-receipt-check-totals`);
      await close();

      await selectReceipt(unconfirmed);
      await open(unconfirmed, 'Review match');
      await value('Receipt total').waitFor();
      assert.equal(await value('Receipt total').innerText(), 'Unconfirmed');
      await close();

      enableApply = true;
      await selectReceipt(receipt);
      await open(receipt, 'Apply payment');
      await value('Amount to apply').waitFor();
      assert.equal(await value('Amount to apply').innerText(), '£200.00');
      assert.equal(writes, 0);
    } finally { await context.close(); }
  });

  test(`Admin invoice pagination preserves records and keyboard focus on ${layout}`, { timeout:30_000 }, async () => {
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch:layout === 'mobile' });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const pageRequested = Promise.withResolvers(), replyToPage = Promise.withResolvers();
    const detailRequested = Promise.withResolvers(), replyToDetail = Promise.withResolvers();
    const calls = [], details = [];
    let earlierAttempts = 0;
    try {
      await context.route(url => url.pathname === invoicePath, async route => {
        const params = new URL(route.request().url()).searchParams;
        calls.push(Object.fromEntries(params));
        const cursor = params.get('cursor');
        if (cursor === 'earlier' && ++earlierAttempts === 1) {
          pageRequested.resolve();
          await replyToPage.promise;
          return route.fulfill({ status:503, json:{ message:'Fixture page temporarily unavailable.' } });
        }
        if (cursor === 'earlier') return route.fulfill({ json:invoicePage([{ ...first, number:'Duplicate' }, earlier], 'last') });
        if (cursor === 'last') return route.fulfill({ json:invoicePage([last], null) });
        return route.fulfill({ json:invoicePage([first, second], 'earlier') });
      });
      await context.route(url => new RegExp(`^${invoicePath}/\\d+$`).test(url.pathname), async route => {
        const id = Number(new URL(route.request().url()).pathname.split('/').at(-1));
        details.push(id);
        if (id === second.id) { detailRequested.resolve(); await replyToDetail.promise; }
        await route.fulfill({ json:{ invoice:[first, second, earlier, last].find(row => row.id === id), evidence:{} } });
      });
      await page.goto(hub + '/invoices?customer=example-account&branch=market&queue=open&q=fixture');
      const panel = page.getByRole('region', { name:'Invoice register' });
      const list = panel.locator('[data-invoice-list]');
      const count = panel.locator('[data-invoice-count]');
      const row = record => panel.getByRole('button', { name:new RegExp(record.number) });
      const more = panel.getByRole('button', { name:'Load earlier invoices' });
      const preview = page.locator('#iwRegisterPreview');
      const focused = control => control.evaluate(node => document.activeElement === node);
      await row(first).waitFor();
      await row(first).evaluate(node => { node.dataset.fixtureExisting = 'true'; });
      await preview.locator('.ph-detail-subtitle').evaluate(node => { node.dataset.fixtureCurrent = 'true'; });

      await more.press('Enter');
      await pageRequested.promise;
      assert.equal(await focused(more), true);
      assert.equal(await list.getAttribute('aria-busy'), 'true');
      await page.keyboard.press('Enter');
      replyToPage.resolve();
      const notice = panel.locator('[data-invoice-page-status]');
      await notice.waitFor();
      assert.equal(await notice.innerText(), 'Couldn’t load earlier invoices. Try again.');
      assert.equal(await focused(more), true);
      assert.equal(await count.innerText(), '2 of 4');
      assert.equal(earlierAttempts, 1);

      await page.keyboard.press('Enter');
      await row(earlier).waitFor();
      assert.equal(await focused(row(earlier)), true);
      assert.equal(await row(first).getAttribute('data-fixture-existing'), 'true');
      assert.equal(await preview.locator('.ph-detail-subtitle').getAttribute('data-fixture-current'), 'true');
      assert.equal(await row(first).count(), 1);
      assert.equal(await list.getByText('Duplicate').count(), 0);
      assert.equal(await count.innerText(), '3 of 4');
      await capture(page, `${layout}-invoice-page-appended`);

      await more.press('Enter');
      await more.waitFor({ state:'detached' });
      assert.equal(await focused(row(last)), true);
      assert.equal(await count.innerText(), '4 of 4');
      const scope = { queue:'open', q:'fixture', customer:'example-account', branch:'market' };
      assert.deepEqual(calls, [scope, { ...scope, cursor:'earlier' }, { ...scope, cursor:'earlier' }, { ...scope, cursor:'last' }]);
      assert.deepEqual(details, [first.id]);

      await row(second).click();
      await detailRequested.promise;
      await preview.getByText('Loading invoice details…').waitFor();
      assert.doesNotMatch(await preview.ariaSnapshot(), /Maple Coffee|Open invoice|PDF/);
      if (layout === 'mobile') await preview.getByRole('button', { name:'Back to invoices' }).click();
      else await row(last).focus();
      replyToDetail.resolve();
      await preview.locator('[data-act="wh-invoice-document"]').waitFor({ state:'attached' });
      if (layout === 'mobile') assert.equal(await focused(row(second)), true);
      else assert.equal(await focused(row(last)), true);
      assert.equal(await row(second).getAttribute('data-selected'), 'true');
    } finally { replyToPage.resolve(); replyToDetail.resolve(); await context.close(); }
  });
}

test('Invoice actions require current receipt evidence and Balances follows the selection', { timeout:30_000 }, async () => {
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  const overdue = { ...first, payment:{ ...first.payment, source:'quickbooks', status:'overdue', overdue:true } };
  const incomingReceipt = { paymentId:'6100', realmId:company.realmId };
  const requests = [];
  try {
    await context.route(url => url.pathname === invoicePath, route =>
      route.fulfill({ json:invoicePage([overdue, second], null, 2) }));
    await context.route(url => new RegExp(`^${invoicePath}/\\d+$`).test(url.pathname), route => {
      const id = Number(new URL(route.request().url()).pathname.split('/').at(-1));
      requests.push(id);
      if (requests.length === 1) return route.fulfill({ status:503, json:{ message:'Receipt evidence unavailable.' } });
      return route.fulfill({ json:id === first.id ? { invoice:overdue, evidence:{ incomingReceipt } } : { invoice:second, evidence:{} } });
    });
    await page.goto(hub + '/invoices');
    const preview = page.locator('#iwRegisterPreview');
    const panel = page.getByRole('region', { name:'Invoice register' });
    const row = record => panel.getByRole('button', { name:new RegExp(record.number) });
    const balanceWarning = async expected => {
      await panel.getByRole('button', { name:'Balances' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('Invoice balances').waitFor();
      assert.equal(await dialog.getByText('Incoming payment to review').count(), expected);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state:'hidden' });
    };
    await preview.getByText('Receipt evidence unavailable.').waitFor();
    assert.doesNotMatch(await preview.ariaSnapshot(), /Preview reminder|Open invoice|PDF/);
    await panel.getByRole('button', { name:'Settled', exact:true }).waitFor();
    await row(first).click();
    await preview.getByRole('link', { name:'Review receipt' }).waitFor();
    await balanceWarning(1);
    await row(second).click();
    await preview.locator(`[data-act="wh-invoice-document"][data-id="${second.id}"]`).waitFor();
    await balanceWarning(0);
    assert.deepEqual(requests, [first.id, first.id, second.id]);
  } finally { await context.close(); }
});

test('Late invoice pages cannot alter a new search or another Payment Hub view', { timeout:30_000 }, async () => {
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  const replies = [Promise.withResolvers(), Promise.withResolvers()];
  const oldRow = invoice(1100, 'Original result'), newRow = invoice(1101, 'Current result');
  const lateRow = invoice(1102, 'Late result');
  try {
    await page.addInitScript(() => {
      const fetchPage = window.fetch;
      window.fetch = async (input, options) => {
        const url = new URL(input, location.origin), cursor = url.searchParams.get('cursor');
        if (!cursor?.startsWith('hold-')) return fetchPage(input, options);
        // Deliver a response even after the UI cancels the request to check the route guard too.
        const result = await fetchPage(input, { ...options, signal:undefined });
        requestAnimationFrame(() => requestAnimationFrame(() => {
          document.documentElement.dataset.fixturePageSettled = cursor;
        }));
        return result;
      };
    });
    await context.route(url => url.pathname === invoicePath, async route => {
      const params = new URL(route.request().url()).searchParams;
      const cursor = params.get('cursor');
      if (cursor) {
        const index = Number(cursor.at(-1));
        started[index].resolve();
        await replies[index].promise;
        return route.fulfill({ json:invoicePage([lateRow], null, 2) });
      }
      const fresh = params.get('q') === 'current';
      return route.fulfill({ json:invoicePage([fresh ? newRow : oldRow], fresh ? 'hold-1' : 'hold-0', 2) });
    });
    await context.route(url => url.pathname === invoicePath + '/' + oldRow.id || url.pathname === invoicePath + '/' + newRow.id, route => {
      return route.fulfill({ json:{ invoice:route.request().url().endsWith(String(oldRow.id)) ? oldRow : newRow, evidence:{} } });
    });
    await page.goto(hub + '/invoices');
    const panel = page.getByRole('region', { name:'Invoice register' });
    const more = panel.getByRole('button', { name:'Load earlier invoices' });
    await more.press('Enter');
    await started[0].promise;
    const search = page.getByRole('searchbox', { name:'Search Payment Hub' });
    await search.fill('current');
    await panel.getByRole('button', { name:/INV-FIXTURE-1101/ }).waitFor();
    replies[0].resolve();
    await page.locator('html[data-fixture-page-settled="hold-0"]').waitFor({ state:'attached' });
    assert.equal(await panel.getByRole('button', { name:/INV-FIXTURE-1102/ }).count(), 0);
    assert.equal(await panel.locator('[data-invoice-count]').innerText(), '1 of 2');
    assert.equal(await search.evaluate(node => document.activeElement === node), true);
    await more.press('Enter');
    await started[1].promise;
    await page.getByRole('navigation', { name:'Payment Hub views' }).getByRole('link', { name:'Payments', exact:true }).click();
    await page.getByRole('heading', { name:'Payments', exact:true }).waitFor();
    replies[1].resolve();
    await page.locator('html[data-fixture-page-settled="hold-1"]').waitFor({ state:'attached' });
    assert.equal(await panel.count(), 0);
    assert.equal(await page.getByRole('button', { name:/INV-FIXTURE-1102/ }).count(), 0);
  } finally {
    for (const reply of replies) reply.resolve();
    await context.close();
  }
});
