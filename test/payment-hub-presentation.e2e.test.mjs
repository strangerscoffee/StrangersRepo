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

test('Receipt controls distinguish unavailable settings from disabled controls', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, {width:390,height:844});
  let enabled = true, unavailable = false;
  await context.route(url => url.pathname === receiptPath, route => {
    const environment = new URL(route.request().url()).searchParams.get('env') || 'production';
    return route.fulfill({json:{company:{...company,environment},sync:confirmedSync,summary:zero,count:0,receipts:[]}});
  });
  await context.route(url => ['/application-readiness','/capabilities'].some(path => url.pathname === receiptPath + path), route => {
    assert.equal(route.request().method(), 'GET');
    return unavailable ? route.fulfill({status:503,json:{message:'Fixture settings unavailable'}})
      : route.fulfill({json:{enabled,sandboxApply:enabled,autoReserve:false}});
  });
  const page = await context.newPage(), summary = page.locator('.ph-receipt-settings summary');
  for (const [environment, setting] of [['production','Live application'],['sandbox','Sandbox pilot']]) {
    enabled = true;
    await page.goto(hub + '/payments?env=' + environment);
    await summary.getByText(new RegExp(`${setting} on`)).waitFor();
    unavailable = true;
    await page.reload();
    await summary.getByText(new RegExp(`${setting} status unavailable`)).waitFor();
    assert.equal(await summary.getByText(new RegExp(`${setting} off`)).count(), 0);
    unavailable = false;
    await page.reload();
    await summary.getByText(new RegExp(`${setting} on`)).waitFor();
    enabled = false;
    await page.reload();
    await summary.getByText(new RegExp(`${setting} off`)).waitFor();
  }
});

async function routeReconciliation(context, reviewCount, { beforeRead = async () => {}, beforeReceiptReview = async () => {} } = {}) {
  const monthReview = '/api/admin/wholesale/invoicing/reconciliation';
  await context.route(url => url.pathname === monthReview, async route => {
    const period = new URL(route.request().url()).searchParams.get('period');
    if (await beforeRead(period) === false) return route.fulfill({ status:503, json:{ message:'Fixture billing timeout' } });
    const balances = { overduePence:10023, overdue:1, outstandingPence:21112, age30:10023, age60:0, ageOlder:0 };
    const totals = { issuedPence:25134, issued:2, postedPence:25134, posted:2, appliedPence:5034, unconfirmed:1, awaiting:0, adjustments:0 };
    const orders = { unbilled:0, tabs:0, monthly:0 };
    return route.fulfill({ json:{ period, asOf:period + '-28', closed:true, totals, balances, orders, revision:'presentation-fixture', issues:[],
      accounts:[{ id:'fixture-account', business:'Fixture Overdue Account', amountPence:10023, invoices:1 }],
      snapshots:[{ id:'snapshot-fixture', at:now, by:'Fixture Snapshot Owner', note:'Fixture confidential note', checked:[], orders, totals, balances }] } });
  });
  await context.route(url => url.pathname === receiptPath, async route => {
    const search = new URL(route.request().url()).searchParams.get('q');
    await beforeReceiptReview(search);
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
  const ready = page.getByRole('button', { name:'Save invoice snapshot' });
  await ready.click();
  const save = page.locator('#iwCloseReview');
  await save.getByRole('heading', { name:'Save invoice snapshot' }).waitFor();
  await save.getByText('Receipt sync coverage and exceptions are reviewed separately.', { exact:false }).waitFor();
  const overdueCheck = save.getByRole('checkbox', { name:/Overdue follow-up/ });
  await overdueCheck.waitFor();
  assert.match(await overdueCheck.ariaSnapshot(), /Overdue follow-up.*Hidden across 1 invoice/);
  assert.doesNotMatch(await save.ariaSnapshot(), sensitive);
  await save.getByRole('button', { name:'Back', exact:true }).click();

  await page.getByRole('button', { name:'View invoice snapshot' }).click();
  const sheet = page.locator('#sheet');
  await sheet.getByRole('heading', { name:'Invoice reconciliation snapshot' }).waitFor();
  await sheet.getByText('Receipt sync coverage and exceptions are reviewed separately.', { exact:false }).waitFor();
  assert.doesNotMatch(await sheet.ariaSnapshot(), /Fixture Snapshot Owner|Fixture confidential note|£251\.34|£100\.23/);
  await sheet.getByRole('button', { name:'Back', exact:true }).click();
  await page.evaluate(() => {
    const key = 'sc.admin.hideFigures';
    localStorage.removeItem(key);
    for (const method of ['setItem', 'removeItem']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (name, ...args) {
        if (name === key) throw new DOMException('Storage unavailable', 'SecurityError');
        return original.call(this, name, ...args);
      };
    }
  });
  await filter.fill('different-search');
  await main.getByRole('link', { name:'1 matching receipt in review across sync coverage' }).waitFor();
  assert.equal(await privacy.getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(await main.ariaSnapshot(), sensitive);
  await privacy.click();
  assert.equal(await privacy.getAttribute('aria-pressed'), 'false');
  await overdue.getByText('Fixture Overdue Account').waitFor();
  assert.match(await main.ariaSnapshot(), sensitive);
});

test('Reconciliation keeps actions and reporting links in bounds and exports both filtered CSVs', { timeout:60_000 }, async t => {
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
      const save = page.getByRole('button', { name:'Save invoice snapshot' });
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
        await db.batch([
          db.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation='report-fixture',company_name=?,status='connected',
            country='GB',currency='GBP',version=1 WHERE environment='production'`).bind(company.realmId, company.name),
          ...[['81', 'INV-FILTER-MONTHLY-RECEIPT', period + '-02'], ['82', 'BANK-OTHER', period + '-03'],
            ['83', 'INV-FILTER-OLD-RECEIPT', '2020-01-04']].map(([id, reference, date]) =>
            db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
              customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
              provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
              VALUES('production',?,?,'report-fixture',1,'23','Fixture Buyer',?,?,'GBP',3000,3000,'cash','available','',0,?,?,?,?,'fixture')`)
              .bind(company.realmId, id, reference, date, now, now, now, 'report-evidence-' + id)),
        ]);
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

        const receiptCsv = page.getByRole('link', { name:'Export receipts for month' });
        const receiptUrl = new URL(await receiptCsv.getAttribute('href'), admin);
        const [year, month] = period.split('-').map(Number);
        assert.equal(receiptUrl.searchParams.get('from'), period + '-01');
        assert.equal(receiptUrl.searchParams.get('to'), new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10));
        assert.equal(receiptUrl.searchParams.get('realmId'), company.realmId);
        assert.equal(receiptUrl.searchParams.get('env'), company.environment);
        assert.equal(receiptUrl.searchParams.get('q'), 'INV-FILTER');
        const receiptDownload = await receiptCsv.evaluate(async link => {
          const response = await fetch(link.href);
          return { status:response.status, disposition:response.headers.get('content-disposition'), body:await response.text() };
        });
        assert.equal(receiptDownload.status, 200, receiptDownload.body);
        assert.equal(receiptDownload.disposition, 'attachment; filename="payment-receipts.csv"');
        assert.match(receiptDownload.body, /INV-FILTER-MONTHLY-RECEIPT/);
        assert.doesNotMatch(receiptDownload.body, /BANK-OTHER|INV-FILTER-OLD-RECEIPT/);

        const exportId = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,
          request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,
          remote_id,created_at,updated_at)
          SELECT 'production',?,?,'',seq,'report-export','fixture','{}','fixture','fixture','fixture','{}','[]','report-fixture',1,
            'linked','9400',?,? FROM wholesale_invoices WHERE invoice_number='INV-OTHER' RETURNING id`)
          .bind(company.realmId, company.name, now, now).first('id');
        await db.batch([
          db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at)
            VALUES(?,'paid',0,3000,?,?)`).bind(exportId, now, now),
          db.prepare("UPDATE wholesale_invoices SET paid=1 WHERE invoice_number='INV-FILTER-OLDER'"),
        ]);
        const reviewUrl = '/api/admin/wholesale/invoicing/reconciliation?period=' + period;
        const readClose = async () => {
          const response = await fixture.request(admin, reviewUrl, 'GET', undefined, fixture.cookie);
          assert.equal(response.status, 200, await response.clone().text());
          return response.json();
        };
        const initialClose = await readClose();
        assert.equal(initialClose.balances.outstandingPence, 3000, 'Only the unpaid local invoice is outstanding');
        assert.equal(initialClose.totals.appliedPence, 3000, 'The linked invoice uses the observed QuickBooks payment');
        const saved = await fixture.request(admin, reviewUrl, 'POST',
          { revision:initialClose.revision, checked:['posting'], note:'Fixture invoice review' }, fixture.cookie);
        assert.equal(saved.status, 201, await saved.clone().text());
        const snapshot = await saved.json();
        await db.batch([
          db.prepare("UPDATE wholesale_invoices SET paid=1 WHERE invoice_number='INV-FILTER-MATCH'"),
          db.prepare("UPDATE quickbooks_observations SET status='part-paid',outstanding_pence=500,paid_pence=2500 WHERE export_id=?")
            .bind(exportId),
        ]);
        const updatedClose = await readClose();
        assert.equal(updatedClose.balances.outstandingPence, 500, 'Current review uses the changed QuickBooks balance');
        assert.equal(updatedClose.snapshots[0].id, snapshot.id);
        assert.equal(updatedClose.snapshots[0].balances.outstandingPence, 3000);
        assert.equal(updatedClose.snapshots[0].totals.appliedPence, 3000);

      }
    } finally {
      await context.close();
    }
  }
});

test('Reconciliation keeps its report filter and guards invoice actions during a slow month change', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, { width:390, height:860 });
  let start, release, startDeparture, releaseDeparture, noticedFilter, releaseFilter;
  let failReview = true;
  const requested = new Promise(resolve => { start = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  const departureRequested = new Promise(resolve => { startDeparture = resolve; });
  const departureDelayed = new Promise(resolve => { releaseDeparture = resolve; });
  const filterRequested = new Promise(resolve => { noticedFilter = resolve; });
  const filterHeld = new Promise(resolve => { releaseFilter = resolve; });
  t.after(() => { release(); releaseDeparture(); releaseFilter(); });
  await routeReconciliation(context, 1, {
    async beforeRead(period) {
      if (period === '2025-02') {
        start();
        await delayed;
      }
      if (period === '2025-04') {
        startDeparture();
        await departureDelayed;
      }
      if (period === '2025-05' && failReview) return false;
    },
    async beforeReceiptReview(search) {
      if (search !== 'close-review') return;
      noticedFilter();
      await filterHeld;
    },
  });
  await context.route(url => url.pathname === '/api/admin/wholesale/insights/accounting/status', route =>
    route.fulfill({ status:503, json:{ message:'Fixture accounting timeout' } }));
  const page = await context.newPage();
  await page.goto(hub + '/reconciliation');
  const register = page.getByRole('link', { name:'Export invoice register' });
  const save = page.getByRole('button', { name:'Save invoice snapshot', exact:true });
  const month = page.getByLabel('Billing month');
  const filter = page.getByRole('searchbox', { name:'Filter CSV exports and receipts in review' });
  assert.deepEqual(await filter.evaluate(input => {
    input.value = 'close-review';
    input.dispatchEvent(new Event('input', { bubbles:true }));
    return [...document.querySelectorAll('.ph-reconciliation a[download], .ph-reconciliation-differences a')]
      .map(link => link.inert);
  }), [true, true, true], 'All three filtered actions are unavailable during debounce');
  await filterRequested;
  await page.getByText('Updating the export filter and receipt review…').waitFor();
  assert.equal(await register.evaluate(link => link.inert), true);
  releaseFilter();
  await page.getByRole('link', { name:'1 matching receipt in review across sync coverage' }).waitFor();
  assert.equal(await register.evaluate(link => link.inert), false);
  assert.equal(new URL(await register.getAttribute('href'), admin).searchParams.get('q'), 'close-review');
  await month.fill('2025-02');
  await requested;
  assert.equal(await month.inputValue(), '2025-02');
  await page.getByText('Loading the selected billing month…').waitFor({ timeout:2_000 });
  for (const control of [register, save]) {
    assert.equal(await control.evaluate(node => {
      node.focus();
      return !!node.closest('[inert]') && document.activeElement !== node;
    }), true, 'The previous month’s controls cannot receive focus while the new month loads');
  }

  await month.fill('2025-03');
  await page.getByText(/for invoices dated through March 2025/).waitFor();
  const current = new URL(await register.getAttribute('href'), admin);
  assert.equal(current.searchParams.get('period'), '2025-03');
  assert.equal(current.searchParams.get('q'), 'close-review');
  assert.equal(await filter.inputValue(), 'close-review');
  release();
  await save.click();
  await page.locator('#iwCloseReview').getByText('March 2025', { exact:true }).waitFor();
  await page.locator('#iwCloseReview').getByRole('button', { name:'Back', exact:true }).click();

  await page.getByRole('link', { name:'Sales reports' }).click();
  await page.getByRole('heading', { name:'Sales reports', exact:true }).waitFor();
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await register.waitFor();
  assert.equal(await month.inputValue(), '2025-03');
  assert.equal(await filter.inputValue(), 'close-review');

  await month.fill('2025-04');
  await departureRequested;
  await page.getByRole('link', { name:'Sales reports' }).click();
  const sales = page.getByRole('heading', { name:'Sales reports', exact:true });
  await sales.waitFor();
  releaseDeparture();
  await page.getByRole('heading', { name:'No sales to show yet' }).waitFor();
  assert.equal(await sales.isVisible(), true);
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await page.getByText(/for invoices dated through April 2025/).waitFor();
  assert.equal(await filter.inputValue(), 'close-review');
  await month.fill('');
  assert.equal(await month.inputValue(), '2025-04');
  assert.equal(new URL(await register.getAttribute('href'), admin).searchParams.get('period'), '2025-04');

  await month.fill('2025-05');
  await page.getByRole('alert').getByText('The invoice review for May 2025 could not be loaded.').waitFor();
  assert.equal(await register.count(), 0);
  assert.equal(await save.count(), 0);
  assert.equal(await page.getByRole('link', { name:'QuickBooks accounting' }).count(), 0);
  assert.equal(await filter.inputValue(), 'close-review');
  await page.getByRole('link', { name:'QuickBooks activity', exact:true }).click();
  const activity = page.getByRole('dialog', { name:'QuickBooks Online' });
  await activity.getByRole('heading', { name:'Accounting activity' }).waitFor();
  await activity.getByRole('button', { name:'Done', exact:true }).click();
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await page.getByRole('button', { name:'Retry invoice review' }).waitFor();
  failReview = false;
  await page.getByRole('button', { name:'Retry invoice review' }).click();
  await page.getByText(/for invoices dated through May 2025/).waitFor();
  assert.equal(await filter.inputValue(), 'close-review');
  assert.equal(new URL(await register.getAttribute('href'), admin).searchParams.get('period'), '2025-05');
  await page.evaluate(() => { location.hash = '#payment-hub/reconciliation?tool=accounting'; });
  await page.getByRole('status').getByText('Reviewed QuickBooks accounting is unavailable.').waitFor();
  assert.equal(await page.getByRole('link', { name:'Open QuickBooks activity' }).getAttribute('href'),
    '#payment-hub/reconciliation?tool=quickbooks');
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await page.getByText(/for invoices dated through May 2025/).waitFor();
  assert.equal(await filter.inputValue(), 'close-review');
  await filter.fill('');
  await page.getByRole('link', { name:'1 receipt in review across sync coverage' }).waitFor();
  assert.equal(await register.evaluate(link => link.inert), false);
  assert.equal(new URL(await register.getAttribute('href'), admin).searchParams.has('q'), false);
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

test('a failed receipt recheck reloads the selected evidence in Payments', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, { width:390, height:844 });
  context.setDefaultTimeout(10_000);
  const paymentId = '72', reason = 'QuickBooks could not find the original receipt. Check its status in QuickBooks.';
  const receipt = { paymentId, accountId:'fixture-account', accountName:'Fixture Account', reference:'FIXTURE-RECEIPT',
    effect:'cash', status:'review', needsReview:true, totalPence:13200, unappliedPence:13200, reservedPence:0,
    availablePence:0, version:1, reason:'QuickBooks evidence needs another check.', reservations:[] };
  await context.route(url => url.pathname === receiptPath, route =>
    route.fulfill({ json:{ company, sync:confirmedSync, summary:{ ...zero, reviewCount:1 }, receipts:[receipt] } }));
  await context.route(url => url.pathname === receiptPath + '/72', route =>
    route.fulfill({ json:{ company, sync:confirmedSync, receipt, applyEnabled:false } }));
  const versions = [];
  await context.route(url => url.pathname === receiptPath + '/72/refresh', route => {
    versions.push(route.request().postDataJSON().version);
    Object.assign(receipt, { version:2, reason });
    return route.fulfill({ status:409, json:{ code:'payment_review_required', message:reason } });
  });

  const page = await context.newPage();
  await page.goto(hub + '/payments');
  await page.getByRole('button', { name:/FIXTURE-RECEIPT/ }).click();
  const detail = page.locator('.ph-record-detail');
  const sheet = page.locator('#phReceiptReview');
  for (const version of [1, 2]) {
    await detail.getByRole('button', { name:'Check QuickBooks', exact:true }).click();
    await sheet.getByRole('button', { name:'Check QuickBooks', exact:true }).click();
    await sheet.waitFor({ state:'hidden' });
    await detail.getByText(reason, { exact:true }).waitFor();
    assert.equal(versions.at(-1), version);
  }
  await detail.getByText('Unconfirmed', { exact:true }).waitFor();
  assert.equal(await detail.getByRole('button', { name:'Reserve for order' }).count(), 0);
});
