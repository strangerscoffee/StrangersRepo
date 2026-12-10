import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const hub = admin + '/#payment-hub';
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const company = { environment:'production', realmId:'1234567890', name:'Fixture QuickBooks', status:'connected', currency:'GBP' };
const now = Date.now();
const confirmedSync = { coveredFrom:'2026-01-01', coveredThrough:new Date(now).toISOString(), lastSuccessAt:now,
  pending:false, stale:false, lastError:'', activity:'idle' };
const zero = { receivedPence:0, reservedPence:0, availablePence:0, heldPence:0, reviewCount:0 };

async function browserFixture(t, viewport = { width:1440, height:920 }) {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  return openLocalBrowser(fixture, browser, viewport, true);
}

const amounts = page => page.locator('.iw-stats .stat .ph-private-value');
const names = page => page.locator('.iw-stats .stat .k');

test('Payments distinguishes stale zero totals from checked money and review holds', { timeout:60_000 }, async t => {
  const context = await browserFixture(t);
  const staleSync = { ...confirmedSync, coveredThrough:'2026-01-14T00:00:00Z', lastSuccessAt:Date.parse('2026-01-14'),
    stale:true, lastError:'Fixture sync failed', activity:'attention' };
  let sync = staleSync;
  let summary = { ...zero, heldPence:15600, reviewCount:54 };
  await context.route(url => url.pathname === receiptPath, route => route.fulfill({ json:{ company, sync, summary, count:0, receipts:[] } }));
  await context.route(url => url.pathname === receiptPath + '/sync', route => route.fulfill({ json:{ company, sync } }));
  const page = await context.newPage();
  await page.goto(hub + '/payments');
  await page.getByText('QuickBooks receipt sync needs attention.', { exact:false }).waitFor();
  await page.getByText('Receipt coverage is unconfirmed. Check for receipts.').waitFor();
  assert.deepEqual(await names(page).allTextContents(), ['Confirmed external receipts', 'Reserved', 'Available credit', 'Held for review']);
  assert.deepEqual(await amounts(page).allTextContents(), ['Unconfirmed', 'Unconfirmed', 'Unconfirmed', '£156.00']);

  summary = { ...summary, receivedPence:18000, reservedPence:10000, availablePence:3200 };
  await page.reload();
  await page.locator('.iw-stats').getByText('£32.00', { exact:true }).waitFor();
  assert.deepEqual(await amounts(page).allTextContents(), ['£180.00', '£100.00', '£32.00', '£156.00']);
  assert.equal(await page.locator('.iw-stats').getByText('Checked receipts only', { exact:true }).count(), 3);

  sync = confirmedSync;
  summary = zero;
  await page.reload();
  await page.getByText('No receipts in the confirmed sync period.').waitFor();
  assert.deepEqual(await amounts(page).allTextContents(), ['£0.00', '£0.00', '£0.00']);

  sync = staleSync;
  await page.getByRole('button', { name:'Check for receipts' }).click();
  await page.getByText('QuickBooks receipt sync needs attention.', { exact:false }).waitFor();
  assert.deepEqual(await amounts(page).allTextContents(), ['Unconfirmed', 'Unconfirmed', 'Unconfirmed']);
});

test('Reconciliation masks the panels and snapshot labels while naming the CSV filter scope', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, { width:390, height:860 });
  const monthReview = '/api/admin/wholesale/invoicing/reconciliation';
  await context.route(url => url.pathname === monthReview, route => {
    const period = new URL(route.request().url()).searchParams.get('period');
    const balances = { overduePence:10023, overdue:1, outstandingPence:21112, age30:10023, age60:0, ageOlder:0 };
    const totals = { issuedPence:25134, issued:2, postedPence:25134, posted:2, appliedPence:5034, unconfirmed:1, awaiting:0, adjustments:0 };
    const orders = { unbilled:0, tabs:0, monthly:0 };
    return route.fulfill({ json:{ period, asOf:period + '-28', closed:true, totals, balances, orders, revision:'presentation-fixture', issues:[],
      accounts:[{ id:'fixture-account', business:'Fixture Overdue Account', amountPence:10023, invoices:1 }],
      snapshots:[{ id:'snapshot-fixture', at:now, by:'Fixture Snapshot Owner', note:'Fixture confidential note', checked:[], orders, totals, balances }] } });
  });
  await context.route(url => url.pathname === receiptPath, route => {
    const search = new URL(route.request().url()).searchParams.get('q');
    return route.fulfill({ json:{ company, sync:confirmedSync, summary:{ ...zero, reviewCount:search === 'no-match' ? 0 : 1 } } });
  });
  const page = await context.newPage();
  await page.goto(hub + '/reconciliation');
  const main = page.locator('#main');
  const overdue = main.locator('.iw-panel').filter({ has:page.getByRole('heading', { name:'Overdue by account' }) });
  await overdue.getByText('Fixture Overdue Account').waitFor();
  const sensitive = /Fixture Overdue Account|Fixture Snapshot Owner|£100\.23|£211\.12|£50\.34/;
  assert.match(await main.ariaSnapshot(), sensitive);

  const filter = page.getByRole('searchbox', { name:'Filter CSV exports and receipts in review' });
  await filter.fill('no-match');
  await main.getByText('No matching receipts in review.').waitFor();
  assert.equal(await overdue.getByText('Fixture Overdue Account').isVisible(), true);
  for (const name of ['Export invoice register', 'Export receipts for month']) {
    const href = await page.getByRole('link', { name }).getAttribute('href');
    assert.equal(new URL(href, admin).searchParams.get('q'), 'no-match');
  }

  const privacy = page.locator('[data-act="wh-privacy"]').first();
  await privacy.click();
  assert.doesNotMatch(await main.ariaSnapshot(), sensitive);
  const ready = page.getByRole('button', { name:'Save snapshot' });
  await ready.click();
  const save = page.locator('#iwCloseReview');
  const overdueCheck = save.getByRole('checkbox', { name:/Overdue follow-up/ });
  await overdueCheck.waitFor();
  assert.match(await overdueCheck.ariaSnapshot(), /Overdue follow-up.*Hidden across 1 invoice/);
  assert.doesNotMatch(await save.ariaSnapshot(), sensitive);
  await save.getByRole('button', { name:'Back', exact:true }).click();

  await page.getByRole('button', { name:'View snapshot' }).click();
  const sheet = page.locator('#sheet');
  await sheet.getByRole('heading', { name:'Reconciliation snapshot' }).waitFor();
  assert.doesNotMatch(await sheet.ariaSnapshot(), /Fixture Snapshot Owner|Fixture confidential note|£251\.34|£100\.23/);
  await sheet.getByRole('button', { name:'Back', exact:true }).click();
  await privacy.click();
  assert.match(await main.ariaSnapshot(), sensitive);
});

test('Reserve for order shields the autofill and Check QuickBooks gives the review reason', { timeout:60_000 }, async t => {
  const context = await browserFixture(t);
  const reservation = { id:'11111111-1111-4111-8111-111111111111', status:'reserved', orderReference:'FIXTURE-ORDER', invoiceId:42,
    version:1, requestedPence:10000, amountPence:10000, appliedPence:0, canReconcile:true };
  const receipt = { paymentId:'72', accountId:'fixture-account', accountName:'Fixture Account', reference:'FIXTURE-REFERENCE',
    effect:'cash', status:'reserved', totalPence:13200, unappliedPence:13200, reservedPence:10000, availablePence:3200,
    version:1, reservations:[reservation] };
  const reason = 'The original QuickBooks allocation was not recorded for this reservation. Review the receipt in QuickBooks and release the hold before reserving it again.';
  let request;
  await context.route(url => url.pathname === receiptPath, route =>
    route.fulfill({ json:{ company, sync:confirmedSync, summary:{ ...zero, receivedPence:13200, reservedPence:10000, availablePence:3200 }, receipts:[receipt] } }));
  await context.route(url => url.pathname === receiptPath + '/72', route =>
    route.fulfill({ json:{ company, sync:confirmedSync, receipt, applyEnabled:false } }));
  await context.route(url => url.pathname === receiptPath + '/72/reconcile', route => {
    request = route.request().postDataJSON();
    return route.fulfill({ json:{ status:'review', reservation:{ ...reservation, status:'review' }, reason } });
  });
  const page = await context.newPage();
  await page.goto(hub + '/payments');
  const detail = page.locator('.ph-record-detail');
  const reserve = detail.getByRole('button', { name:'Reserve for order' });
  const privacy = page.locator('[data-act="wh-privacy"]').first();
  const sheet = page.locator('#phReceiptReview');
  const input = sheet.getByRole('textbox', { name:'Order reference or ID' });
  const open = async () => { await reserve.click(); await input.waitFor(); };
  const back = () => sheet.getByRole('button', { name:'Back', exact:true }).click();

  await open();
  assert.equal(await input.inputValue(), 'FIXTURE-REFERENCE');
  await page.keyboard.press('h');
  await page.waitForFunction(() => document.querySelector('#phReceiptReview input[name="orderId"]').value === '');
  assert.doesNotMatch(await sheet.ariaSnapshot(), /FIXTURE-REFERENCE/);
  await back();
  await open();
  assert.equal(await input.inputValue(), '');
  assert.doesNotMatch(await sheet.ariaSnapshot(), /FIXTURE-REFERENCE/);
  await back();
  await privacy.click();
  await open();
  assert.equal(await input.inputValue(), 'FIXTURE-REFERENCE');
  await back();

  await detail.getByRole('button', { name:'Check QuickBooks' }).click();
  await sheet.getByRole('button', { name:'Check QuickBooks' }).click();
  await page.locator('#toast').getByText(reason, { exact:true }).waitFor();
  assert.deepEqual(request, { version:1, reservationId:reservation.id, reservationVersion:1 });
});
