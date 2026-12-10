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

async function routeReconciliation(context, reviewCount) {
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
    return route.fulfill({ json:{ company, sync:confirmedSync, summary:{ ...zero, reviewCount:search === 'no-match' ? 0 : reviewCount } } });
  });
}

test('Reconciliation masks the panels and snapshot labels while naming the CSV filter scope', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, { width:390, height:860 });
  await routeReconciliation(context, 1);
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

test('Reconciliation keeps actions and reporting links in bounds and links to a filtered CSV', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());

  for (const width of [390, 320, 1440]) {
    const context = await openLocalBrowser(fixture, browser, { width, height:900 }, true, { hasTouch:width < 600 });
    try {
      await routeReconciliation(context, 1585);
      await context.route(url => url.pathname === '/api/admin/wholesale/insights/accounting/status', route =>
        route.fulfill({ json:{ available:true } }));
      const page = await context.newPage();
      await page.goto(hub);
      await page.getByRole('heading', { name:'Today', exact:true }).waitFor();
      if (width < 600) {
        await page.getByRole('combobox', { name:'Payment Hub view' }).selectOption('reconciliation');
      } else {
        await page.getByRole('navigation', { name:'Payment Hub views' }).getByRole('link', { name:'Reconciliation' }).click();
      }
      const heading = page.getByRole('heading', { name:'Reconciliation', exact:true });
      await heading.waitFor();
      const register = page.getByRole('link', { name:'Export invoice register' });
      const save = page.getByRole('button', { name:'Save snapshot' });
      const differences = page.locator('section').filter({ has:page.getByRole('heading', { name:'Unresolved differences' }) }).last();
      const note = differences.getByText('No invoice differences in this review.');
      const review = differences.getByRole('link', { name:'1585 receipts in review across sync coverage' });
      const overdue = page.locator('section').filter({ has:page.getByRole('heading', { name:'Overdue by account' }) }).last();
      const reporting = page.locator('section').filter({ has:page.getByRole('heading', { name:'Reporting and payroll' }) }).last();
      const reportingLinks = reporting.getByRole('link');

      assert.deepEqual(await reportingLinks.allTextContents(),
        ['QuickBooks activity', 'QuickBooks accounting', 'Sales reports', 'Payroll review and CSV']);
      assert.match(await review.getAttribute('href'), /#payment-hub\/payments\?queue=review&env=production&realmId=1234567890$/);

      const [title, csv, snapshot, panel, empty, reviewAction, prior, report] = await Promise.all(
        [heading.locator('..').locator('..'), register, save, differences, note, review, overdue, reporting].map(item => item.boundingBox()));
      assert.ok(csv.height >= 36 && snapshot.height >= 36, 'Both heading actions have usable hit areas');
      if (width < 600) {
        assert.ok(Math.abs(csv.x - title.x) <= 2, 'Heading actions start at the left edge on phone');
        assert.ok(Math.max(csv.x + csv.width, snapshot.x + snapshot.width) >= title.x + title.width - 2,
          'Heading actions use the available phone width');
        assert.ok(snapshot.y - csv.y >= csv.height + 6 || snapshot.x - csv.x >= csv.width + 6,
          'Heading actions have a visible gap');
      } else {
        assert.ok(Math.abs(csv.y - snapshot.y) <= 2, 'Desktop heading actions share a row');
        assert.ok(snapshot.x - csv.x >= csv.width + 6, 'Desktop heading actions have a visible gap');
      }
      assert.ok(empty.x - panel.x >= 10, 'The empty message is inset from the card edge');
      assert.ok(reviewAction.x - panel.x >= 10 && panel.x + panel.width - reviewAction.x - reviewAction.width >= 10,
        'The long receipt review action fits inside the card');
      assert.ok(reviewAction.y - empty.y >= empty.height + 6, 'The receipt action is spaced from the empty message');
      assert.ok(report.y - prior.y >= prior.height + 10, 'Reporting is separated from the preceding cards');
      for (const link of await reportingLinks.all()) {
        const box = await link.boundingBox();
        assert.ok(box.x - report.x >= 10 && report.x + report.width - box.x - box.width >= 10,
          'Reporting links are inset horizontally');
        assert.ok(report.y + report.height - box.y - box.height >= 10, 'Reporting links are inset at the bottom');
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

      if (width === 390) {
        const period = await page.locator('#iwClosePeriod').inputValue();
        const db = await fixture.runtime.getD1Database('DB');
        for (const [number, invoiceDate] of [['INV-FILTER-MATCH', period + '-03'], ['INV-OTHER', period + '-04'], ['INV-FILTER-OLDER', '2020-01-04']]) {
          const data = { billTo:{ name:'Fixture Buyer' }, invoiceDate, dueDate:invoiceDate, totals:{ grossPence:3000 } };
          await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
            VALUES(?,?,?,?,?,?,'Fixture Admin')`).bind(number, number, 'fixture-account', number, JSON.stringify(data), now).run();
        }
        await page.getByRole('searchbox', { name:'Filter CSV exports and receipts in review' }).fill('INV-FILTER');
        await differences.getByRole('link', { name:/1585 matching receipts/ }).waitFor();
        const csvUrl = new URL(await register.getAttribute('href'), admin);
        assert.equal(csvUrl.searchParams.get('q'), 'INV-FILTER');
        assert.equal(csvUrl.searchParams.get('period'), period);
        assert.equal(await register.getAttribute('download'), '');
        const csv = await register.evaluate(async link => {
          const response = await fetch(link.href);
          return { status:response.status, type:response.headers.get('content-type'),
            disposition:response.headers.get('content-disposition'), body:await response.text() };
        });
        assert.equal(csv.status, 200, csv.body);
        assert.equal(csv.type, 'text/csv; charset=utf-8');
        assert.equal(csv.disposition, `attachment; filename="invoice-register-${period}.csv"`);
        assert.match(csv.body, /INV-FILTER-MATCH/);
        assert.doesNotMatch(csv.body, /INV-OTHER|INV-FILTER-OLDER/);
      }
    } finally {
      await context.close();
    }
  }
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
