import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const hub = admin + '/#payment-hub';
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const company = { name:'Example QuickBooks company', realmId:'1234567890', environment:'production', status:'connected', currency:'GBP' };
const sync = { pending:true, stale:true, activity:'queued', historyComplete:false, historyTotal:10998, historyVerified:8575 };
const baseReceipt = { effect:'cash', status:'review', needsReview:true, currency:'GBP', transactionDate:'2026-12-09',
  totalPence:24600, reservedPence:0, availablePence:0, observedAt:Date.parse('2026-12-08'), version:1, reservations:[] };
const refreshReceipt = { ...baseReceipt, paymentId:'59378', reference:'Payment 59378', reviewKind:'refresh', accountId:'rosebery-fixture',
  accountName:'Rosebery', customerName:'Rosebery', customerId:'1234', totalPence:11350, unappliedPence:0,
  reason:'The last QuickBooks evidence needs another check.',
  allocations:[{ id:'4401', invoiceId:42, invoiceNumber:'INV-DEMO-4401', type:'Invoice', amountPence:11350 }] };
const decisionReceipt = { ...baseReceipt, paymentId:'58901', reference:'BANK-MATCH-58901', reviewKind:'decision', customerId:'4321',
  customerName:'Riverside Wholesale', unappliedPence:24600, reason:'Verify which wholesale business owns this QuickBooks customer.' };
const firstPage = [refreshReceipt, ...Array.from({ length:49 }, (_, index) => ({ ...refreshReceipt, paymentId:String(59200 - index),
  reference:`Payment ${59200 - index}`, totalPence:9500 + index * 150, accountName:`Example Wholesale ${index + 1}`, customerName:`Example Wholesale ${index + 1}`, allocations:[] }))];
const evidence = new Map([...firstPage, decisionReceipt].map(receipt => [receipt.paymentId, receipt]));
const captureDirectory = process.env.PAYMENT_REVIEW_SCREENSHOTS;

async function openFixture(t) {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  if (captureDirectory) await mkdir(captureDirectory, { recursive:true });
  return (width, height) => openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch:width < 500 });
}

async function routeReceipts(context, { legacy, request = () => {}, decisionRows = [decisionReceipt] } = {}) {
  const decisionsById = new Map(decisionRows.map(receipt => [receipt.paymentId, receipt]));
  await context.route(url => url.pathname === receiptPath, async route => {
    const { searchParams:params } = new URL(route.request().url());
    const status = params.get('status') || 'all';
    await request(params);
    if (typeof legacy === 'number' && ['decision', 'refresh'].includes(status)) {
      return route.fulfill({ status:legacy, json:{ message:'Choose a receipt status.' } });
    }
    const query = params.get('q')?.toLowerCase();
    const matches = receipt => !query || [receipt.accountName, receipt.reference, receipt.customerName].some(value => value?.toLowerCase().includes(query));
    const decisions = decisionRows.filter(matches), awaiting = firstPage.filter(matches);
    const awaitingRefreshCount = query ? awaiting.length : 8597 - decisionRows.length;
    const needsDecisionCount = decisions.length;
    const filter = legacy ? 'review' : status;
    const rows = filter === 'decision' ? decisions : filter === 'refresh' ? awaiting : [...awaiting, ...decisions];
    const offset = Number(params.get('cursor')) || 0;
    const receipts = rows.slice(offset, offset + 50);
    const count = filter === 'decision' ? needsDecisionCount : filter === 'refresh' ? awaitingRefreshCount : awaitingRefreshCount + needsDecisionCount;
    const summary = { reviewCount:count, receivedPence:0, reservedPence:0, availablePence:0,
      ...(legacy ? {} : { awaitingRefreshCount, needsDecisionCount }) };
    await route.fulfill({ json:{ company, sync, summary, count, receipts:legacy ? receipts.map(({ reviewKind, ...receipt }) => receipt) : receipts,
      nextCursor:count > offset + 50 ? String(offset + 50) : null } });
  });
  await context.route(url => url.pathname === receiptPath + '/sync', route => route.fulfill({ json:{ company, sync } }));
  await context.route(url => url.pathname.startsWith(receiptPath + '/') &&
    (evidence.has(url.pathname.split('/').at(-1)) || decisionsById.has(url.pathname.split('/').at(-1))), route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    const receipt = decisionsById.get(id) || evidence.get(id);
    return route.fulfill({ json:{ company, sync, receipt:legacy ? { ...receipt, reviewKind:undefined } : receipt } });
  });
}

async function capture(page, name, control) {
  if (!captureDirectory) return;
  if (control) await control.evaluate(node => node.scrollIntoView({ block:'center' }));
  await page.screenshot({ path:join(captureDirectory, name), animations:'disabled' });
}

test('Payments keeps the full receipt review count and opens decisions beyond the first page', { timeout:90_000 }, async t => {
  const open = await openFixture(t);
  for (const [width, height, layout] of [[390, 844, 'mobile'], [1440, 960, 'desktop'], [320, 800, 'small']]) {
    const context = await open(width, height);
    try {
      const calls = [];
      await routeReceipts(context, { request:params => calls.push(params) });
      await context.route(url => url.pathname === receiptPath + '/export.csv', route => route.fulfill({
        body:'Payment ID\r\n58901\r\n', headers:{ 'Content-Type':'text/csv', 'Content-Disposition':'attachment; filename="payment-receipts.csv"' },
      }));
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.emulateMedia({ colorScheme:'light' });
      await page.goto(hub + '/payments?queue=review&from=2026-12-01&to=2026-12-31');
      const group = page.getByRole('group', { name:'Receipt review queues' });
      const all = group.getByRole('button', { name:'All in review 8,597' });
      const decisions = group.getByRole('button', { name:'Needs your decision 1' });
      const awaiting = group.getByRole('button', { name:'Awaiting QuickBooks refresh 8,596' });
      const match = page.getByRole('button', { name:/BANK-MATCH-58901/ });
      const rosebery = page.getByRole('button', { name:/Payment 59378/ });
      const detail = page.getByRole('region', { name:'Payment 59378' });
      await all.waitFor();
      assert.equal(await all.getAttribute('aria-pressed'), 'true');
      assert.equal(await match.count(), 0);
      assert.equal(await rosebery.count(), 1);
      assert.match(await rosebery.innerText(), /Awaiting sync/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await page.getByRole('button', { name:'Totals', exact:true }).click();
      await page.locator('#phReceiptTotals').waitFor();
      assert.equal(await page.locator('[data-receipt-summary] .ph-amount-status').evaluateAll(values => values.every(value => {
        const range = document.createRange();
        range.selectNodeContents(value);
        return range.getClientRects().length === 1;
      })), true);
      if (width < 741) await page.locator('#phReceiptTotals').getByRole('button', { name:'Back to payments' }).click();
      await page.getByText('Counts reflect receipts loaded so far.').waitFor();
      if (layout !== 'small') await capture(page, `${layout}-review-queues.png`, layout === 'mobile' ? group : undefined);

      await rosebery.click();
      await detail.getByText(refreshReceipt.reason).waitFor();
      await detail.getByText('The Hub is waiting for updated QuickBooks information.', { exact:false }).waitFor();
      await detail.getByRole('link', { name:'Rosebery' }).waitFor();
      const allocationSection = detail.getByRole('heading', { name:'Last recorded QuickBooks allocations', exact:true }).locator('..');
      const allocation = allocationSection.getByRole('link', { name:'INV-DEMO-4401' });
      await allocation.waitFor();
      await allocationSection.getByText('£113.50', { exact:true }).waitFor();
      const evidence = await detail.innerText();
      assert.ok(evidence.indexOf('INV-DEMO-4401') < evidence.indexOf('Company'));
      assert.doesNotMatch(await detail.getByRole('button', { name:'Check QuickBooks' }).getAttribute('class'), /\bsoft\b/);
      if (layout === 'mobile') {
        await capture(page, 'mobile-awaiting-refresh-detail.png', detail.getByRole('heading', { name:'Rosebery', exact:true }));
        await capture(page, 'mobile-awaiting-refresh-allocation.png', allocation);
      }
      if (width < 500) {
        await detail.getByRole('button', { name:'Back to payments' }).click();
        assert.equal(await rosebery.evaluate(node => node === document.activeElement), true);
      }

      await decisions.press('Enter');
      await match.waitFor();
      assert.equal(await decisions.getAttribute('aria-pressed'), 'true');
      assert.equal(await decisions.evaluate(node => node === document.activeElement), true);
      assert.equal(await awaiting.count(), 1);
      assert.equal(await rosebery.count(), 0);
      assert.deepEqual(calls.map(params => params.get('status')), ['review', 'decision']);
      assert.equal(calls[1].get('from'), '2026-12-01');
      assert.equal(calls[1].get('to'), '2026-12-31');
      await match.click();
      const decisionDetail = page.getByRole('region', { name:'BANK-MATCH-58901' });
      const review = decisionDetail.getByRole('button', { name:'Review match', exact:true });
      await review.waitFor();
      await review.click();
      await page.getByRole('button', { name:'Confirm customer match' }).waitFor();
      await page.locator('#phReceiptReview').getByRole('button', { name:'Back', exact:true }).click();
      if (width < 500) await decisionDetail.getByRole('button', { name:'Back to payments' }).click();

      if (layout === 'small') continue;
      const search = page.getByRole('searchbox', { name:'Search Payment Hub' });
      await search.fill('Rosebery');
      await group.getByRole('button', { name:'Needs your decision 0' }).waitFor();
      await page.getByText('No matching receipts loaded yet.').waitFor();
      await group.getByRole('button', { name:'Awaiting QuickBooks refresh 1' }).click();
      await rosebery.waitFor();
      assert.equal(calls.at(-1).get('q'), 'Rosebery');
      await search.fill('');
      await awaiting.waitFor();
      await decisions.click();
      await match.waitFor();

      const csv = page.waitForRequest(url => new URL(url.url()).pathname === receiptPath + '/export.csv');
      await page.getByRole('button', { name:'Export receipts' }).click();
      await page.getByRole('button', { name:'Download CSV' }).click();
      const exportParams = new URL((await csv).url()).searchParams;
      assert.equal(exportParams.get('status'), 'decision');
      assert.equal(exportParams.get('from'), '2026-12-01');
      assert.equal(exportParams.get('to'), '2026-12-31');
      assert.equal(exportParams.get('realmId'), company.realmId);

      await page.getByRole('button', { name:'Hide figures' }).first().click();
      assert.doesNotMatch(await page.locator('.ph-register').ariaSnapshot(), /BANK-MATCH-58901|£246\.00|Riverside Wholesale/);
      await decisions.waitFor();
    } finally { await context.close(); }
  }
});

test('Today prioritises the decision queue and Reconciliation puts refresh cases by sync coverage', { timeout:60_000 }, async t => {
  const open = await openFixture(t);
  const context = await open(390, 844);
  t.after(() => context.close());
  const calls = [];
  await routeReceipts(context, { request:params => calls.push(params.get('status')) });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(hub);
  const work = page.getByRole('region', { name:'Work queue' });
  await work.getByRole('button', { name:/BANK-MATCH-58901/ }).waitFor();
  const refreshLabel = '8,596 receipts awaiting QuickBooks refresh';
  await work.getByRole('link', { name:refreshLabel }).waitFor();
  assert.equal(await work.getByRole('button', { name:/Payment 59378/ }).count(), 0);
  await work.getByText(/1 task in available queues/).waitFor();
  assert.deepEqual(calls, ['decision']);

  await page.goto(hub + '/reconciliation');
  const pane = page.locator('.ph-close-pane');
  const back = pane.getByRole('button', { name:'Back', exact:true });
  await page.getByRole('button', { name:'Ledger totals', exact:true }).click();
  const coverage = page.getByRole('region', { name:'Receipt coverage' });
  const refreshQueue = coverage.getByRole('link', { name:refreshLabel });
  assert.equal(new URL(await refreshQueue.getAttribute('href'), hub).hash, '#payment-hub/payments?queue=refresh&env=production&realmId=1234567890');
  await back.click();
  await page.getByRole('button', { name:/Billing and balances/ }).click();
  const differences = page.getByRole('region', { name:'Unresolved differences' });
  const decisionQueue = differences.getByRole('link', { name:'1 receipt needs your decision' });
  await decisionQueue.waitFor();
  assert.equal(await differences.getByRole('link', { name:refreshLabel }).count(), 0);
  await back.click();
  await page.getByText('Filter exports', { exact:true }).click();
  await reviewFilter(page).fill('Riverside');
  await page.getByText('Updating the export filter and receipt review…').waitFor({ state:'hidden' });
  await page.getByRole('button', { name:/Billing and balances/ }).click();
  const filtered = differences.getByRole('link', { name:'1 matching receipt needs your decision' });
  await filtered.click();
  await page.getByRole('group', { name:'Receipt review queues' }).getByRole('button', { name:'Needs your decision 1' }).waitFor();
  await page.getByRole('button', { name:/BANK-MATCH-58901/ }).waitFor();
  assert.equal(await page.getByRole('searchbox', { name:'Search Payment Hub' }).inputValue(), 'Riverside');
});

const reviewFilter = page => page.getByRole('searchbox', { name:'Filter CSV exports and receipts in review' });

test('Next opens the next searched review receipt and Back restores its phone row', { timeout:60_000 }, async t => {
  const open = await openFixture(t);
  const context = await open(390, 844);
  const second = { ...decisionReceipt, paymentId:'58902', reference:'BANK-MATCH-58902' };
  const omitted = { ...decisionReceipt, paymentId:'58903', reference:'BANK-MATCH-58903', customerName:'Another business' };
  await routeReceipts(context, { decisionRows:[decisionReceipt, second, omitted] });
  const page = await context.newPage();
  await page.goto(hub + '/payments?queue=decision&q=Riverside');
  const register = page.getByRole('region', { name:'Payment register' });
  await register.getByRole('button', { name:/BANK-MATCH-58901/ }).tap();
  const first = page.getByRole('region', { name:decisionReceipt.reference });
  await first.getByText('Review 1 of 2').waitFor();
  await first.getByRole('button', { name:'Next' }).tap();
  const next = page.getByRole('region', { name:second.reference });
  await next.getByText('Review 2 of 2').waitFor();
  await next.getByRole('button', { name:'Back to payments' }).tap();
  const row = register.getByRole('button', { name:/BANK-MATCH-58902/ });
  assert.equal(await row.evaluate(node => node === document.activeElement), true);
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.equal(await register.getByRole('button', { name:/BANK-MATCH-58903/ }).count(), 0);
  const search = register.getByRole('searchbox');
  assert.equal(await search.inputValue(), 'Riverside');
  await page.getByRole('button', { name:'Hide figures', exact:true }).click();
  assert.equal(await search.isDisabled(), true);
  assert.equal(await search.inputValue(), '');
  assert.doesNotMatch(await register.ariaSnapshot(), /Riverside|BANK-MATCH|246.00/);
  await page.getByRole('button', { name:'Figures hidden', exact:true }).click();
  assert.equal(await search.inputValue(), 'Riverside');
  await context.close();
});

test('a recorded non-cash receipt stays in history while genuine zero-value issues remain in review', { timeout:90_000 }, async t => {
  const open = await openFixture(t);
  const completeSync = { ...sync, pending:false, stale:false, activity:'idle', historyComplete:true,
    coveredFrom:'2019-01-01', coveredThrough:'2026-12-10', lastSuccessAt:Date.parse('2026-12-10') };
  const recorded = { ...baseReceipt, paymentId:'1493', reference:'Payment 1493', customerId:'253', customerName:'Artel',
    transactionDate:'2019-06-30', effect:'noncash', status:'recorded', reviewKind:null, needsReview:false, reason:'',
    totalPence:0, unappliedPence:0, allocations:[{ id:'8412', type:'Invoice', invoiceId:42, invoiceNumber:'INV-FIXTURE-8412', amountPence:0 }] };
  const blocked = { ...recorded, paymentId:'1492', reference:'Payment 1492', transactionDate:'2019-06-29',
    status:'review', reviewKind:'decision', needsReview:true, reason:'The linked transactions need a payment check.',
    reservations:[{ id:'fixture-reservation', orderId:'fixture-order', status:'review', canReconcile:true,
      requestedPence:1200, amountPence:0, reason:'A prior reservation needs reconciliation.' }] };
  const decision = { ...decisionReceipt, transactionDate:'2019-07-01' };
  for (const [width, height, layout] of [[390, 844, 'mobile'], [1440, 960, 'desktop']]) {
    const context = await open(width, height);
    const unlinked = layout === 'mobile';
    const history = [decision, unlinked ? { ...recorded, allocations:[] } : recorded, blocked];
    try {
      await context.route(url => url.pathname === receiptPath, route => {
        const { searchParams } = new URL(route.request().url());
        const status = searchParams.get('status');
        const rows = status === 'review' || status === 'decision' ? [decision, blocked] : status === 'refresh' ? [] : history;
        const reviewCount = status === 'refresh' ? 0 : 2;
        return route.fulfill({ json:{ company, sync:completeSync, summary:{ reviewCount, needsDecisionCount:2,
          awaitingRefreshCount:0 }, count:rows.length, receipts:rows } });
      });
      await context.route(url => url.pathname === receiptPath + '/sync', route => route.fulfill({ json:{ company, sync:completeSync } }));
      await context.route(url => history.some(receipt => url.pathname === receiptPath + '/' + receipt.paymentId), route => {
        const id = new URL(route.request().url()).pathname.split('/').at(-1);
        return route.fulfill({ json:{ company, sync:completeSync, receipt:history.find(receipt => receipt.paymentId === id) } });
      });
      const page = await context.newPage();
      await page.emulateMedia({ colorScheme:unlinked ? 'dark' : 'light' });
      await page.goto(hub + '/payments');
      const register = page.getByRole('region', { name:'Payment register' });
      const informational = register.getByRole('button', { name:/Payment 1493/ });
      await informational.getByText('Recorded', { exact:true }).waitFor();
      await informational.press('Enter');
      const detail = page.getByRole('region', { name:recorded.reference, exact:true });
      await detail.getByText('No action needed', { exact:true }).waitFor();
      await detail.getByText('This entry didn’t move cash or create credit.', { exact:true }).waitFor();
      await detail.getByText('Non-cash allocation', { exact:true }).waitFor();
      const allocation = detail.getByRole('link', { name:'INV-FIXTURE-8412', exact:true });
      if (unlinked) assert.equal(await allocation.count(), 0);
      else await allocation.waitFor();
      assert.match(await detail.innerText(), /30 Jun 2019/);
      assert.doesNotMatch(await detail.ariaSnapshot(), /Available credit|Unconfirmed|Needs your decision|Reserved for orders|Verify for credit|Review evidence|Check QuickBooks/);
      assert.equal(await detail.getByRole('button', { name:'Next' }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await capture(page, layout + '-recorded-noncash.png');
      if (layout === 'mobile') {
        await detail.getByRole('button', { name:'Back to payments' }).press('Enter');
        assert.equal(await informational.evaluate(node => node === document.activeElement), true);
      }
      await register.getByRole('button', { name:new RegExp(decision.reference) }).press('Enter');
      const first = page.getByRole('region', { name:decision.reference, exact:true });
      await first.getByText('Review 1 of 2', { exact:true }).waitFor();
      await first.getByRole('button', { name:'Next' }).press('Enter');
      const next = page.getByRole('region', { name:blocked.reference, exact:true });
      await next.getByText('Review 2 of 2', { exact:true }).waitFor();
      await next.getByText(blocked.reason, { exact:true }).waitFor();
      await next.getByText(blocked.reservations[0].reason, { exact:true }).waitFor();
      await next.getByRole('heading', { name:'Last recorded QuickBooks allocations' }).waitFor();
      await next.getByRole('button', { name:'Check QuickBooks', exact:true }).waitFor();
      if (layout === 'mobile') await next.getByRole('button', { name:'Back to payments' }).press('Enter');
      await register.getByRole('button', { name:'In review', exact:true }).press('Enter');
      const decisions = page.getByRole('group', { name:'Receipt review queues' }).getByRole('button', { name:'Needs your decision 2', exact:true });
      await decisions.press('Enter');
      await page.getByRole('button', { name:'Needs your decision 2', exact:true, pressed:true }).waitFor();
      await register.getByRole('button', { name:/Payment 1492/ }).waitFor();
      assert.equal(await informational.count(), 0);
    } finally { await context.close(); }
  }
});

test('a long phone receipt keeps Back in reach and restores its second-page row', { timeout:60_000 }, async t => {
  const open = await openFixture(t);
  const context = await open(320, 760);
  t.after(() => context.close());
  const decisionRows = Array.from({ length:95 }, (_, index) => ({ ...decisionReceipt, paymentId:String(70000 + index), reference:`Payment ${70000 + index}` }));
  decisionRows.splice(76, 0, decisionReceipt);
  const { promise:filterRead, resolve:startFilterRead } = Promise.withResolvers();
  const { promise:heldFilter, resolve:releaseFilter } = Promise.withResolvers();
  await routeReceipts(context, { decisionRows, async request(params) {
    if (params.get('status') === 'decision' && !params.has('cursor')) {
      startFilterRead();
      await heldFilter;
    }
  } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.emulateMedia({ colorScheme:'dark' });
  await page.goto(hub + '/payments?queue=review');
  const decisions = page.getByRole('button', { name:'Needs your decision 96' });
  const more = page.getByRole('button', { name:'Load more receipts' });
  try {
    await decisions.tap();
    await filterRead;
    assert.equal(await more.isDisabled(), true, 'the previous cursor is unavailable while the filter changes');
  } finally { releaseFilter(); }
  await more.tap();
  const row = page.getByRole('button', { name:/BANK-MATCH-58901/ });
  const detail = page.getByRole('region', { name:'BANK-MATCH-58901' });
  const back = detail.getByRole('button', { name:'Back to payments' });
  const action = detail.getByRole('button', { name:'Review match' });
  await row.evaluate(node => node.scrollIntoView({ block:'center', behavior:'instant' }));
  const registerScroll = await page.evaluate(() => scrollY);
  assert.ok(registerScroll > 5000);
  const verifyReturn = async () => {
    await row.waitFor();
    assert.equal(await row.evaluate(node => node === document.activeElement), true);
    assert.equal(await page.evaluate(() => scrollY), registerScroll);
  };

  await row.tap();
  await action.evaluate(node => node.scrollIntoView({ block:'center', behavior:'instant' }));
  await capture(page, 'phone-review-sticky-back-320.png');
  assert.equal(await back.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return height >= 44 && node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), true, 'Back is a full touch target while reading the receipt actions');
  await back.tap();
  await verifyReturn();

  await row.tap();
  await action.tap();
  await page.getByRole('dialog', { name:'Review payment match' }).waitFor();
  await page.keyboard.press('Escape');
  await action.waitFor();
  assert.equal(await action.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Escape');
  await verifyReturn();

  await row.tap();
  const search = page.getByRole('searchbox', { name:'Search Payment Hub' });
  assert.equal(await search.isVisible(), false, 'the phone receipt occupies the register pane');

  await page.setViewportSize({ width:700, height:360 });
  await back.tap();
  assert.equal(await row.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return node === document.activeElement && node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), true, 'Back brings the originating row into view after rotating to landscape');
});

test('Older receipt responses stay in the aggregate review queue without invented split counts', { timeout:60_000 }, async t => {
  const open = await openFixture(t);
  for (const legacy of [400, 422, 'ignore']) {
    const context = await open(390, 844);
    try {
      const calls = [];
      await routeReceipts(context, { legacy, request:params => calls.push(params.get('status')) });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(hub + '/payments?queue=decision');
      await page.getByText('Showing all receipts in review. This review queue is unavailable.').waitFor();
      const rosebery = page.getByRole('button', { name:/Payment 59378/ });
      await rosebery.waitFor();
      assert.equal(await page.getByRole('group', { name:'Receipt review queues' }).count(), 0);
      assert.match(await rosebery.innerText(), /In review/);
      assert.deepEqual(calls, ['decision', 'review']);

      await page.goto(hub);
      const queue = page.getByRole('region', { name:'Work queue' });
      await queue.getByRole('link', { name:'View receipt reviews' }).waitFor();
      assert.equal(await queue.getByRole('link', { name:/awaiting QuickBooks refresh/ }).count(), 0);
      assert.deepEqual(calls.slice(-2), ['decision', 'review']);
    } finally { await context.close(); }
  }
});

test('Payments shows settled and unapplied name matches in the register before any review', { timeout:60_000 }, async t => {
  const open = await openFixture(t);
  const completeSync = { pending:false, stale:false, activity:'idle', historyComplete:true,
    coveredFrom:'2026-12-01', coveredThrough:'2026-12-10', lastSuccessAt:Date.parse('2026-12-10') };
  const settled = { ...baseReceipt, paymentId:'151', reference:'FIXTURE-SETTLED', customerId:'253', customerName:'Meadow Cycling Events',
    matchedAccountId:'meadow-cycling-fixture', matchedAccountName:'Meadow Cycling Events', totalPence:10800, unappliedPence:0,
    status:'applied', needsReview:false, allocations:[{ id:'55192', invoiceId:42, invoiceNumber:'Invoice 55192', type:'Invoice', amountPence:10800 }] };
  const credit = { ...baseReceipt, paymentId:'152', reference:'FIXTURE-CREDIT', customerId:'254', customerName:'Canal Cycle Club',
    matchedAccountId:'canal-cycle-fixture', matchedAccountName:'Canal Cycle Club',
    status:'unapplied', needsReview:false, reviewKind:null, unappliedPence:24600, availablePence:0 };
  const ambiguous = { ...decisionReceipt, paymentId:'153', reference:'FIXTURE-AMBIGUOUS', customerName:'Common Trading' };
  const blocked = { ...decisionReceipt, paymentId:'154', reference:'FIXTURE-BLOCKED', reason:'The QuickBooks payment change needs another check.' };
  for (const [width, height, layout] of [[390, 844, 'mobile'], [1440, 960, 'desktop']]) {
    const context = await open(width, height);
    try {
      const receipts = [settled, credit, ambiguous, blocked];
      const writes = [];
      const refreshRequested = Promise.withResolvers(), releaseRefresh = Promise.withResolvers();
      let holdRefresh = false;
      await context.route(url => url.pathname === receiptPath, async route => {
        if (holdRefresh) {
          refreshRequested.resolve();
          await releaseRefresh.promise;
        }
        const status = new URL(route.request().url()).searchParams.get('status');
        const rows = ['review', 'decision'].includes(status) ? [ambiguous, blocked] : status === 'unapplied' ? [credit] : receipts;
        const reviewCount = status === 'unapplied' ? 0 : 2;
        return route.fulfill({ json:{ company, sync:completeSync, summary:{ reviewCount, needsDecisionCount:reviewCount,
          awaitingRefreshCount:0, unverifiedCreditCount:1, availablePence:0 }, count:rows.length, receipts:rows } });
      });
      await context.route(url => url.pathname === receiptPath + '/sync', route => route.fulfill({ json:{ company, sync:completeSync } }));
      await context.route(url => receipts.some(receipt => url.pathname === receiptPath + '/' + receipt.paymentId), route => {
        const receipt = receipts.find(receipt => route.request().url().includes('/receipts/' + receipt.paymentId));
        return route.fulfill({ json:{ company, sync:completeSync, receipt } });
      });
      await context.route(url => url.pathname === '/api/admin/wholesale/quickbooks/history', route => route.fulfill({
        json:{ connected:true, realmId:company.realmId, company:company.name, mappingVersion:1, connectionVersion:1, linkVersion:1 },
      }));
      const staleSuggestion = 'The name match changed. Choose the wholesale business again before saving.';
      await context.route(url => url.pathname === '/api/admin/wholesale/quickbooks/history/customer-link', route => {
        const payload = route.request().postDataJSON();
        writes.push(payload);
        if (payload.suggestedByName) return route.fulfill({
          status:409, json:{ code:'quickbooks_receipt_suggestion_changed', message:staleSuggestion },
        });
        return route.fulfill({ json:{} });
      });
      await context.route(url => url.pathname === '/api/admin/wholesale/customers', route => route.fulfill({
        json:{ customers:[{ id:credit.matchedAccountId, business:credit.matchedAccountName },
          { id:'canal-cycle-duplicate', business:credit.matchedAccountName }] },
      }));

      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(hub + '/payments');
      const row = receipt => page.getByRole('button', { name:new RegExp(receipt.reference) });
      const detail = receipt => page.getByRole('region', { name:receipt.reference });
      const returnToList = async receipt => {
        if (width >= 500) return;
        await detail(receipt).getByRole('button', { name:'Back to payments' }).click();
        await row(receipt).and(page.locator(':focus')).waitFor({ state:'visible', timeout:2000 });
      };

      const register = page.locator('.ph-register-queue');
      await row(settled).getByText('Name matched', { exact:true }).waitFor();
      await row(credit).getByText('Name matched', { exact:true }).waitFor();
      assert.match(await row(settled).innerText(), /Meadow Cycling Events[\s\S]*Applied/);
      assert.match(await row(credit).innerText(), /Canal Cycle Club[\s\S]*Unapplied/);
      assert.doesNotMatch(await row(credit).innerText(), /Available|Needs your decision/);
      assert.equal(await register.getByRole('button', { name:/Confirm customer match|Verify for credit/ }).count(), 0);
      assert.deepEqual(writes, []);
      await capture(page, `receipt-name-matches-register-${layout}.png`, row(credit));
      const queues = page.getByRole('group', { name:'Receipt queues' });
      await queues.getByRole('button', { name:'Unapplied', exact:true }).click();
      await row(credit).getByText('Name matched', { exact:true }).waitFor();
      await row(settled).waitFor({ state:'detached' });
      await page.getByRole('button', { name:'Totals', exact:true }).click();
      const available = page.locator('[data-receipt-summary] .stat').filter({ hasText:'Available credit' });
      await available.getByText('Unconfirmed', { exact:true }).waitFor();
      await available.getByText('Unapplied credit needs ownership verification', { exact:true }).waitFor({ state:'attached' });
      if (layout === 'mobile') await page.locator('#phReceiptTotals').getByRole('button', { name:'Back to payments' }).click();
      await queues.getByRole('button', { name:'All', exact:true }).click();

      await row(settled).click();
      const settledDetail = detail(settled);
      await settledDetail.getByText('Applied', { exact:true }).waitFor();
      await settledDetail.getByRole('link', { name:'Invoice 55192' }).waitFor();
      await settledDetail.getByText('Wholesale account (name match)').waitFor();
      const account = settledDetail.getByRole('link', { name:settled.matchedAccountName });
      assert.equal(await account.getAttribute('href'), '#payment-hub/invoices?tool=account&customer=meadow-cycling-fixture&branch=all');
      assert.equal(await settledDetail.getByRole('button', { name:/Review match|Reserve for order|Apply payment/ }).count(), 0);
      assert.match(await settledDetail.innerText(), /QuickBooks customer ID\s+253/);
      await capture(page, `receipt-name-match-${layout}.png`, account);
      const figures = page.getByRole('button', { name:'Hide figures', exact:true });
      await figures.click();
      assert.doesNotMatch(await page.locator('.ph-register').ariaSnapshot(), /FIXTURE-SETTLED|Meadow Cycling Events|108\.00|55192|\b253\b/);
      await page.getByRole('button', { name:'Figures hidden', exact:true }).click();
      await returnToList(settled);

      const openMatch = async receipt => {
        await row(receipt).click();
        await detail(receipt).getByRole('button', { name:'Review match', exact:true }).click();
        await page.getByRole('button', { name:'Confirm customer match' }).click();
        const sheet = page.locator('#qbHistoryCustomerLink');
        await sheet.waitFor();
        return sheet;
      };
      await row(credit).click();
      const creditDetail = detail(credit);
      await creditDetail.getByText('Unapplied in QuickBooks', { exact:true }).waitFor();
      await creditDetail.getByRole('link', { name:credit.matchedAccountName }).waitFor();
      assert.equal(await creditDetail.getByText('Available credit', { exact:true }).count(), 0);
      assert.equal(await creditDetail.getByRole('button', { name:/Review match|Reserve for order|Apply payment/ }).count(), 0);
      await capture(page, `receipt-unapplied-match-${layout}.png`, creditDetail.getByRole('link', { name:credit.matchedAccountName }));
      const verify = creditDetail.getByRole('button', { name:'Verify for credit', exact:true });
      await verify.click();
      const suggested = page.locator('#qbHistoryCustomerLink');
      await suggested.getByRole('heading', { name:'Verify ownership for credit', exact:true }).waitFor();
      const confirmation = suggested.getByRole('checkbox', { name:'I confirm these records belong to the same business.' });
      await suggested.getByText('The wholesale business was suggested by name.', { exact:false }).waitFor();
      const change = suggested.getByRole('button', { name:/Canal Cycle Club/ });
      await change.waitFor();
      assert.equal(await confirmation.isChecked(), false);
      assert.deepEqual(writes, []);
      await capture(page, `receipt-credit-verification-${layout}.png`);
      await page.keyboard.press('h');
      assert.doesNotMatch(await suggested.ariaSnapshot(), /Canal Cycle Club|canal-cycle-fixture|#254/);
      await page.keyboard.press('h');
      const save = suggested.getByRole('button', { name:'Verify ownership', exact:true });
      await confirmation.check();
      await save.click();
      await suggested.getByText(staleSuggestion, { exact:true }).waitFor();
      assert.equal(writes[0]?.suggestedByName, true);
      assert.equal(writes[0]?.localId, credit.matchedAccountId);
      assert.equal(await save.count(), 0);
      await suggested.getByRole('button', { name:'Back to receipt' }).click();
      await verify.click();
      await suggested.getByRole('button', { name:'Choose a wholesale business' }).click();
      await page.getByRole('button', { name:/Strangers ID canal-cycle-fixture/ }).click();
      await change.waitFor();
      assert.equal(await suggested.getByText('The wholesale business was suggested by name.', { exact:false }).count(), 0);
      assert.equal(await confirmation.isChecked(), false);
      await confirmation.check();
      holdRefresh = width < 500;
      await save.click();
      await suggested.waitFor({ state:'hidden' });
      assert.equal(writes.length, 2);
      assert.equal(writes[1]?.localId, credit.matchedAccountId);
      assert.equal(Object.hasOwn(writes[1], 'suggestedByName'), false);
      try {
        if (holdRefresh) await refreshRequested.promise;
        await returnToList(credit);
      } finally {
        holdRefresh = false;
        releaseRefresh.resolve();
      }
      if (width < 500) {
        await page.locator('#main[aria-busy="false"]').waitFor();
        await row(credit).and(page.locator(':focus')).waitFor({ state:'visible', timeout:2000 });
      }

      const manual = await openMatch(ambiguous);
      await manual.getByRole('button', { name:'Choose a wholesale business' }).waitFor();
      assert.equal(await manual.getByRole('button', { name:'Save confirmed link' }).count(), 0);
      await manual.getByRole('button', { name:'Back to receipt' }).click();
      await page.locator('#phReceiptReview').getByRole('button', { name:'Back', exact:true }).click();
      await returnToList(ambiguous);

      await row(blocked).click();
      await detail(blocked).getByRole('button', { name:'Check QuickBooks' }).waitFor();
      assert.equal(await detail(blocked).getByRole('button', { name:'Review match' }).count(), 0);
      assert.equal(writes.length, 2);
    } finally { await context.close(); }
  }
});

test('the receipt register shares a hovered cursor with click and discards it when the filter changes', { timeout:60_000 }, async t => {
  const open = await openFixture(t);
  const context = await open(1440, 900);
  t.after(() => context.close());
  const decisions = Array.from({length:52}, (_, index) => ({...decisionReceipt, paymentId:String(81100+index),
    reference:`Fixture decision ${index+1}`}));
  const {promise:reviewStarted,resolve:reviewStart} = Promise.withResolvers();
  const {promise:reviewHeld,resolve:releaseReview} = Promise.withResolvers();
  const {promise:decisionStarted,resolve:decisionStart} = Promise.withResolvers();
  const {promise:decisionHeld,resolve:releaseDecision} = Promise.withResolvers();
  const cursorReads = [];
  await routeReceipts(context,{decisionRows:decisions, async request(params) {
    if (!params.has('cursor')) return;
    const status = params.get('status');
    cursorReads.push([status,params.get('env'),params.get('realmId'),params.get('cursor')]);
    if (status === 'review') { reviewStart(); await reviewHeld; }
    if (status === 'decision') { decisionStart(); await decisionHeld; }
  }});
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(hub + '/payments?queue=review');
  const more = page.getByRole('button',{name:'Load more receipts'});
  const showDecisions = page.getByRole('button',{name:'Needs your decision 52'});
  try {
    await showDecisions.waitFor();
    assert.deepEqual(cursorReads,[]);
    await more.hover();
    await reviewStarted;
    await showDecisions.click();
    await page.getByRole('button',{name:/Fixture decision 50/}).waitFor();
    releaseReview();
    assert.equal(await page.getByRole('button',{name:/Fixture decision 51/}).count(),0);
    await more.hover();
    await decisionStarted;
    await more.click();
    releaseDecision();
    await page.getByRole('button',{name:/Fixture decision 51/}).waitFor();
    assert.deepEqual(cursorReads,[
      ['review','production',company.realmId,'50'],['decision','production',company.realmId,'50'],
    ]);
  } finally {
    releaseReview();
    releaseDecision();
  }
});

test('a customer ownership group opens affected receipts and returns to the same decision', { timeout:90_000 }, async t => {
  const open = await openFixture(t);
  for (const [width,height,layout] of [[390,844,'mobile'],[1440,960,'desktop']]) {
    const context = await open(width,height);
    try {
      const affected = [decisionReceipt, ...Array.from({ length:99 }, (_,index) => ({
        ...decisionReceipt, paymentId:String(58899-index), reference:'RIDES-'+(index+1), totalPence:7200+index,
      }))];
      const grouped = { ...decisionReceipt, ownershipReceiptCount:100 };
      const other = { ...decisionReceipt, paymentId:'58001', customerId:'2100', customerName:'Riverside Wholesale Limited', reference:'OTHER-58001' };
      const detailReceipts = [...affected,other];
      let confirmed = false;
      const writes = [];
      await context.route(url => url.pathname === receiptPath, route => route.fulfill({ json:{
        company,sync,count:confirmed ? 1 : 101,displayCount:confirmed ? 1 : 2,
        receipts:confirmed ? [other] : [grouped,other],nextCursor:null,
        summary:{ reviewCount:confirmed ? 1 : 101, needsDecisionCount:confirmed ? 1 : 101, awaitingRefreshCount:0 },
      }}));
      await context.route(url => url.pathname === receiptPath+'/sync', route => route.fulfill({ json:{ company,sync } }));
      await context.route(url => detailReceipts.some(receipt => url.pathname === receiptPath+'/'+receipt.paymentId), route => {
        const receipt = detailReceipts.find(entry => route.request().url().includes('/receipts/'+entry.paymentId));
        return route.fulfill({ json:{ company,sync,receipt } });
      });
      await context.route(url => url.pathname === receiptPath+'/'+grouped.paymentId+'/ownership', route => {
        const offset = Number(new URL(route.request().url()).searchParams.get('offset')) || 0;
        return route.fulfill({ json:{ customerId:grouped.customerId,count:100,confirmationId:decisionReceipt.paymentId,
          receipts:affected.slice(offset,offset+30),nextOffset:offset+30 < 100 ? offset+30 : null } });
      });
      // The Live company can take seconds to read: the first read is held so the panel must show while it loads.
      let releaseHistory = null;
      const historyHeld = new Promise(resolve => { releaseHistory = resolve; });
      await context.route(url => url.pathname === '/api/admin/wholesale/quickbooks/history', async route => {
        if (releaseHistory) await historyHeld;
        return route.fulfill({
          json:{ connected:true, realmId:company.realmId, company:company.name, mappingVersion:1, connectionVersion:1, linkVersion:0 },
        });
      });
      await context.route(url => url.pathname === '/api/admin/wholesale/customers', route => route.fulfill({
        json:{ customers:[{ id:'riverside', business:'Riverside Wholesale Limited' }] },
      }));
      await context.route(url => url.pathname === '/api/admin/wholesale/quickbooks/history/customer-link', route => {
        writes.push(route.request().postDataJSON());
        confirmed = true;
        return route.fulfill({ json:{} });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(hub+'/payments?queue=decision');
      const groupRow = page.locator('[data-act="wh-invoice-payment-select"][data-id="58901"]');
      await groupRow.getByText('100 receipts').waitFor();
      await groupRow.click();
      const group = page.getByRole('region',{ name:'Riverside Wholesale',exact:true });
      await group.getByRole('heading',{ name:'100 affected receipts' }).waitFor();
      await group.getByRole('button',{ name:'Confirm customer ownership' }).waitFor();
      await capture(page,`${layout}-ownership-group.png`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),true);
      await page.getByRole('button',{ name:'Hide figures',exact:true }).first().click();
      const subtitle = page.locator('[data-receipt-current] .ph-detail-subtitle');
      assert.equal(await subtitle.getByText('QuickBooks customer #4321 · Example QuickBooks company',{ exact:true }).isVisible(),false);
      await page.getByRole('button',{ name:'Figures hidden',exact:true }).first().click();
      const more = group.getByRole('button',{ name:'Load more affected receipts' });
      const receiptRow = group.getByRole('button',{ name:/RIDES-31\b/ });
      await more.click();
      await receiptRow.click();
      const detail = page.getByRole('region',{ name:'RIDES-31' });
      await detail.getByText('£72.30',{ exact:true }).waitFor();
      await capture(page,`${layout}-ownership-receipt.png`,detail.getByRole('button',{ name:'Back to affected receipts' }));
      await detail.getByRole('button',{ name:'Back to affected receipts' }).click();
      assert.equal(await receiptRow.evaluate(node => node === document.activeElement),true);
      await group.getByRole('button',{ name:'Confirm customer ownership' }).click();
      if (releaseHistory) {
        await page.locator('#qbHistoryLinkLoading').getByText('Loading wholesale businesses…').waitFor();
        const release = releaseHistory; releaseHistory = null; release();
      }
      let sheet = page.locator('#qbHistoryCustomerLink');
      await sheet.getByText(/all 100 affected receipts/).waitFor();
      if (width < 500) await capture(page,'mobile-ownership-confirm.png');
      await sheet.getByRole('button',{ name:'Back to affected receipts' }).click();
      await receiptRow.waitFor();
      assert.equal(writes.length,0);
      await group.getByRole('button',{ name:'Confirm customer ownership' }).click();
      await sheet.getByRole('button',{ name:'Choose a wholesale business' }).click();
      await page.getByRole('button',{ name:/Riverside Wholesale Limited Strangers ID/ }).click();
      await sheet.getByRole('checkbox',{ name:/I confirm/ }).check();
      await sheet.getByRole('button',{ name:'Save confirmed link' }).click();
      await groupRow.waitFor({ state:'detached' });
      assert.equal(writes.length,1);
      assert.equal(writes[0].receiptOwnershipGroup,true);
      assert.equal(writes[0].quickbooksId,grouped.customerId);
      assert.equal(writes[0].receiptId,decisionReceipt.paymentId);
      await page.locator('[data-act="wh-invoice-payment-select"][data-id="58001"]').waitFor();
    } finally { await context.close(); }
  }
});
