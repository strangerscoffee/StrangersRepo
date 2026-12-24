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

test('Payment Hub can open Admin search at narrow widths without replacing an invoice draft', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, {width:320,height:844});
  await context.route(url => url.pathname === receiptPath, route => route.fulfill({
    json:{ company:{...company,status:'disconnected'}, receipts:[], count:0, nextCursor:null },
  }));
  const page = await context.newPage();
  await page.goto(hub + '/payments');
  const mast = page.locator('.ph-mast');
  await mast.waitFor();
  const search = page.getByRole('dialog',{name:'Search Admin',exact:true});
  const query = search.getByRole('searchbox',{name:'Search Admin',exact:true});
  for (const width of [320,390,1180,1440]) {
    await page.setViewportSize({width,height:844});
    const trigger = page.getByRole('button',{name:'Search Admin',exact:true});
    assert.equal(await trigger.count(),1);
    assert.ok(await trigger.evaluate(button => !!button.closest('.topbar,.workspace-context')),
      'the shared Admin header stays available on the Payment Hub');
    const filters = page.getByRole('group', { name:'Receipt queues' }).getByRole('button');
    await filters.first().waitFor();
    const geometry = await filters.evaluateAll(buttons => buttons.map(button => {
      const range = document.createRange();
      range.selectNodeContents(button);
      return { lines:range.getClientRects().length, height:button.offsetHeight, clipped:button.scrollWidth > button.clientWidth + 1 };
    }));
    assert.equal(geometry.length, 4);
    assert.ok(geometry.every(button => button.lines === 1 && button.height >= 44 && !button.clipped),
      `Receipt queue controls at ${width}px: ${JSON.stringify(geometry)}`);
    const boxes = await mast.locator('h1, button:visible').evaluateAll(controls => controls.map(node => {
      const {left,right} = node.getBoundingClientRect();
      return [left,right,node.scrollWidth,node.clientWidth];
    }));
    assert.ok(boxes.length >= 3 && boxes.every(([left,right,scroll,client]) => left >= 0 && right <= width && scroll <= client + 1),
      `Payment Hub mast at ${width}px: ${JSON.stringify(boxes)}`);
    await trigger.click();
    await query.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'adminPageQuery');
    await page.keyboard.press('Escape');
    assert.ok(await trigger.evaluate(node => node === document.activeElement));
  }

  await page.setViewportSize({width:390,height:844});
  await page.goto(hub + '/invoices?tool=settings&section=supplier');
  await page.getByRole('button',{name:'Edit supplier details',exact:true}).click();
  const draft = page.locator('#wiLegalName');
  await draft.fill('Unsaved supplier name');
  await page.keyboard.press('Control+k');
  assert.equal(await search.count(),0);
  assert.equal(await draft.inputValue(),'Unsaved supplier name');
});

test('Sales view and import controls align with the report heading on a phone', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, {width:390,height:844});
  const page = await context.newPage();
  await page.goto(hub + '/reconciliation?tool=sales');
  const heading = page.getByRole('heading', {name:'Sales reports',exact:true});
  const bar = page.locator('.ins-viewbar');
  const importer = page.getByRole('button', {name:'Import QuickBooks history',exact:true});
  await bar.waitFor();
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    const [title, box, button] = await Promise.all([heading.boundingBox(),bar.locator('select').first().boundingBox(),importer.boundingBox()]);
    assert.ok(title.x > 0 && Math.abs(box.x - title.x) <= 2);
    assert.ok(button.x + button.width <= width - title.x + 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.getByRole('button', {name:'Hide figures',exact:true}).click();
  const notice = page.getByText('Report figures and account names are hidden on this screen.');
  await notice.waitFor();
  assert.ok(Math.abs((await notice.boundingBox()).x - (await heading.boundingBox()).x) <= 1);
});

test('QuickBooks activity shows dated evidence and scoped review links without exposing hidden figures', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, {width:390,height:844});
  const qb = '/api/admin/wholesale/quickbooks';
  let changed = false;
  await context.route(url => url.pathname === qb + '/status', route => {
    assert.equal(new URL(route.request().url()).searchParams.get('environment'), 'production');
    return route.fulfill({json:{environment:'production',connection:company,health:{exports:{review:1},events:{pending:1}}}});
  });
  await context.route(url => url.pathname === qb + '/exports', route => {
    const scope = new URL(route.request().url()).searchParams;
    assert.deepEqual(Object.fromEntries(scope), {environment:'production',realmId:company.realmId});
    const held = {id:21,invoiceId:31,number:'PRIVATE-QB-31',environment:'production',realmId:company.realmId,state:'review',updatedAt:now-1000};
    return route.fulfill({json:{exports:[held,{...held,id:22,invoiceId:32,state:'linked',number:'PRIVATE-QB-32',updatedAt:now-3000},
      {...held,id:23,number:'OTHER-COMPANY',realmId:'6876543210'},{...held,id:24,number:'SANDBOX-ONLY',environment:'sandbox'}]}});
  });
  await context.route(url => url.pathname === receiptPath, route => {
    const scope = new URL(route.request().url()).searchParams, pending = scope.get('status') === 'review';
    assert.equal(scope.get('env'), 'production');
    assert.equal(scope.get('realmId'), company.realmId);
    if (changed && pending) return route.fulfill({status:409,json:{code:'quickbooks_changed'}});
    const receipt = {accountName:'Private Café',currency:'GBP',totalPence:12000};
    return route.fulfill({json:{company,sync:confirmedSync,receipts:pending
      ? [{...receipt,paymentId:'79',status:'review',reviewKind:'refresh',observedAt:now-2100},
        {...receipt,paymentId:'81',status:'review',reviewKind:'decision',suggestedSplit:true,observedAt:now-2200}]
      : [{...receipt,paymentId:'80',status:'applied',observedAt:now-2000}]}});
  });
  const page = await context.newPage();
  const activity = hub + '/reconciliation?tool=quickbooks';
  await page.goto(activity);
  const timeline = page.getByRole('list', {name:'Recent Live QuickBooks activity'});
  await timeline.waitFor();
  assert.deepEqual(await timeline.locator('strong').allTextContents(), ['Receipt scan completed','Posting check','Applied receipt','Receipt check','Review receipt allocation','Invoice linked']);
  assert.equal(await timeline.locator('time[datetime]').count(), 6);
  assert.doesNotMatch(await timeline.innerText(), /OTHER-COMPANY|SANDBOX-ONLY/);
  assert.equal(await timeline.getByRole('link',{name:/Posting check/}).getAttribute('href'), '#payment-hub/invoices?invoice=31');
  assert.equal(await timeline.getByRole('link',{name:/Receipt check/}).getAttribute('href'), '#payment-hub/payments?payment=79&env=production&realmId=' + company.realmId);
  assert.match(await timeline.getByRole('link',{name:/Review receipt allocation/}).innerText(), /Decision/);
  await page.getByRole('button',{name:'Hide figures',exact:true}).click();
  assert.doesNotMatch(await timeline.ariaSnapshot(), /PRIVATE-QB|Private Café|£120/);
  assert.equal(await timeline.getByRole('link',{name:/Receipt check/}).count(), 1);
  changed = true;
  await page.reload();
  await page.getByText('The QuickBooks company changed. Reopen the activity log.').waitFor();
  assert.equal(await timeline.count(), 0);
});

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
  await page.locator('#phPaymentSyncToggle').click();
  await page.getByText('QuickBooks receipt sync needs attention.', { exact:false }).waitFor();
  await page.getByText('Receipt coverage is unconfirmed. Check for receipts.').waitFor();
  await page.getByRole('button', { name:'Totals', exact:true }).click();
  assert.deepEqual(await names(page).allTextContents(), ['Confirmed external receipts', 'Reserved', 'Available credit', 'Held for review']);
  assert.deepEqual(await amounts(page).allTextContents(), ['Unconfirmed', 'Unconfirmed', 'Unconfirmed', '£156.00']);

  summary = { ...summary, receivedPence:18000, reservedPence:10000, availablePence:3200 };
  await page.reload();
  await page.getByRole('button', { name:'Totals', exact:true }).click();
  await page.locator('.iw-stats').getByText('£32.00', { exact:true }).waitFor();
  assert.deepEqual(await amounts(page).allTextContents(), ['£180.00', '£100.00', '£32.00', '£156.00']);
  assert.equal(await page.locator('.iw-stats').getByText('Checked receipts only', { exact:true }).count(), 3);

  sync = confirmedSync;
  summary = zero;
  await page.reload();
  await page.getByText('No receipts in the confirmed sync period.').waitFor();
  assert.deepEqual(await amounts(page).allTextContents(), ['£0.00', '£0.00', '£0.00']);

  sync = staleSync;
  await page.locator('#phPaymentSyncToggle').click();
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
  const page = await context.newPage(), summary = page.locator('#phReceiptControls');
  for (const [environment, setting] of [['production','Live application'],['sandbox','Sandbox pilot']]) {
    enabled = true;
    await page.goto(hub + '/payments?tool=receipt-controls&env=' + environment);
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

async function routeReconciliation(context, reviewCount, { beforeRead = async () => {}, beforeReceiptReview = async () => {}, issues = [], receipts = [] } = {}) {
  const monthReview = url => url.pathname === '/api/admin/wholesale/invoicing/reconciliation';
  const readMonth = async route => {
    const period = new URL(route.request().url()).searchParams.get('period');
    if (await beforeRead(period) === false) return route.fulfill({ status:503, json:{ message:'Fixture billing timeout' } });
    const balances = { overduePence:10023, overdue:1, outstandingPence:21112, age30:10023, age60:0, ageOlder:0 };
    const totals = { issuedPence:25134, issued:2, postedPence:25134, posted:2, appliedPence:5034, unconfirmed:1, awaiting:0, adjustments:0 };
    const orders = { unbilled:0, tabs:0, monthly:0 };
    return route.fulfill({ json:{ period, asOf:period + '-28', closed:true, totals, balances, orders, revision:'presentation-fixture', issues,
      accounts:[{ id:'fixture-account', business:'Fixture Overdue Account', amountPence:10023, invoices:1 }],
      snapshots:[{ id:'snapshot-fixture', at:now, by:'Fixture Snapshot Owner', note:'Fixture confidential note', checked:[], orders, totals, balances }] } });
  };
  await context.route(monthReview, readMonth);
  await context.route(url => url.pathname === receiptPath, async route => {
    const search = new URL(route.request().url()).searchParams.get('q');
    await beforeReceiptReview(search);
    return route.fulfill({ json:{ company, sync:confirmedSync, summary:{ ...zero, reviewCount:search === 'no-match' ? 0 : reviewCount }, receipts } });
  });
  return () => context.unroute(monthReview, readMonth);
}

test('Reconciliation shows a receipt awaiting check only when linked to the invoice in the same company', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, { width:390, height:860 });
  const receipt = (paymentId, reference) => ({ paymentId, reference, status:'review' });
  await routeReconciliation(context, 3, {
    issues:[{ id:21, number:'INV-FIXTURE-21', business:'Fixture Buyer', reason:'Check the payment' }],
    receipts:[receipt('81', 'BANK-LINKED'), receipt('82', 'BANK-OTHER-COMPANY'), receipt('83', 'BANK-UNRELATED')],
  });
  await context.route(url => url.pathname === '/api/admin/wholesale/invoices/21', route => route.fulfill({ json:{
    invoice:{id:21}, evidence:{providerReceipts:[{paymentId:'81', realmId:company.realmId}, {paymentId:'82', realmId:'999'}]},
  } }));
  const page = await context.newPage();
  await page.goto(hub + '/reconciliation');
  await page.getByRole('button', { name:/Billing and balances/ }).click();
  await page.getByRole('button', { name:/INV-FIXTURE-21/ }).click();
  const detail = page.getByRole('region', { name:'Unresolved difference', exact:true });
  const linked = detail.getByRole('link', { name:'BANK-LINKED' });
  await linked.waitFor();
  await detail.getByText('Receipt awaiting check', { exact:true }).waitFor();
  assert.equal(await linked.getAttribute('href'), '#payment-hub/payments?payment=81&env=production&realmId=' + company.realmId);
  assert.equal(await detail.getByRole('link', { name:/BANK-OTHER-COMPANY|BANK-UNRELATED/ }).count(), 0);
  assert.equal(await detail.getByRole('link', { name:'Open invoice' }).getAttribute('href'), '#payment-hub/invoices?invoice=21');
});

test('Reconciliation masks the panels and snapshot labels while naming the CSV filter scope', { timeout:60_000 }, async t => {
  const context = await browserFixture(t, { width:390, height:860 });
  await routeReconciliation(context, 1);
  const page = await context.newPage();
  await page.goto(hub + '/reconciliation');
  const main = page.locator('#main');
  const pane = main.locator('.ph-close-pane');
  const back = pane.getByRole('button', { name:'Back', exact:true });
  const choose = id => main.locator(`[data-act="wh-invoice-close-select"][data-id="${id}"]`).first().click();
  const sensitive = /Fixture Overdue Account|Fixture Snapshot Owner|£100\.23|£211\.12|£50\.34/;
  await choose('overdue');
  await pane.getByText('Fixture Overdue Account').waitFor();
  assert.match(await main.ariaSnapshot(), sensitive);
  await back.click();

  await main.getByText('Filter exports', { exact:true }).click();
  const filter = page.getByRole('searchbox', { name:'Filter CSV exports and receipts in review' });
  await filter.fill('no-match');
  await page.getByText('Updating the export filter and receipt review…').waitFor({ state:'hidden' });
  await choose('verification');
  await pane.getByText('No matching receipt decisions in the loaded records.').waitFor();
  await back.click();
  await choose('exports');
  for (const name of ['Export invoice register', 'Export receipts for month', 'Export receipts CSV']) {
    const href = await pane.getByRole('link', { name, exact:true }).getAttribute('href');
    assert.equal(new URL(href, admin).searchParams.get('q'), 'no-match');
  }
  await back.click();

  const privacy = page.locator('[data-act="wh-privacy"]').first();
  await privacy.click();
  await choose('overdue');
  assert.doesNotMatch(await main.ariaSnapshot(), sensitive);
  await back.click();
  await choose('save');
  await pane.getByRole('heading', { name:'Save invoice snapshot' }).waitFor();
  await pane.getByText('Receipt sync coverage and exceptions are reviewed separately.', { exact:false }).waitFor();
  const overdueCheck = pane.getByRole('checkbox', { name:/Overdue follow-up/ });
  await overdueCheck.waitFor();
  assert.match(await overdueCheck.ariaSnapshot(), /Overdue follow-up.*1 invoice/);
  assert.doesNotMatch(await pane.ariaSnapshot(), sensitive);
  await back.click();

  await choose('snapshots');
  await choose('snapshot:snapshot-fixture');
  await pane.getByRole('heading', { name:'Invoice snapshot', exact:true }).waitFor();
  await pane.getByText('Receipt sync coverage and exceptions are reviewed separately.', { exact:false }).waitFor();
  assert.doesNotMatch(await pane.ariaSnapshot(), /Fixture Snapshot Owner|Fixture confidential note|£251\.34|£100\.23/);
  await back.click();
  await page.getByRole('button', { name:'Month-end checklist', exact:true }).click();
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
  await page.getByText('Updating the export filter and receipt review…').waitFor({ state:'hidden' });
  await choose('verification');
  await pane.getByRole('link', { name:'1 matching receipt in review across sync coverage' }).waitFor();
  assert.equal(await privacy.getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(await main.ariaSnapshot(), sensitive);
  await privacy.click();
  assert.equal(await privacy.getAttribute('aria-pressed'), 'false');
  await back.click();
  await choose('overdue');
  await pane.getByText('Fixture Overdue Account').waitFor();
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
      const useSavedReview = await routeReconciliation(context, 1585);
      await context.route(url => url.pathname === '/api/admin/wholesale/insights/accounting/status', route =>
        route.fulfill({ json:{ available:true } }));
      const page = await context.newPage();
      await page.goto(hub);
      await page.getByRole('heading', { name:'Today', exact:true }).waitFor();
      await page.getByRole('navigation', { name:'Payment Hub views' }).getByRole('link', { name:'Reconcile', exact:true }).click();
      const heading = page.getByRole('heading', { name:'Reconciliation', exact:true });
      await heading.waitFor();
      const register = page.getByRole('link', { name:'Export invoice register' });
      const pane = page.locator('.ph-close-pane');
      const back = pane.getByRole('button', { name:'Back', exact:true });
      const close = () => width < 600 ? back.click() : Promise.resolve();
      const save = page.getByRole('button', { name:'Save snapshot', exact:true });
      const exports = page.getByRole('button', { name:'Export CSV', exact:true });
      const bounds = await Promise.all([save.boundingBox(), exports.boundingBox()]);
      assert.ok(bounds.every(box => box.height >= 40 && box.x >= 0 && box.x + box.width <= width), 'Footer actions are usable');
      await page.getByRole('button', { name:/Billing and balances/ }).click();
      const note = pane.getByText('No invoice differences in this review.');
      const review = pane.getByRole('link', { name:'1585 receipts in review across sync coverage' });
      assert.match(await review.getAttribute('href'), /#payment-hub\/payments\?queue=review&env=production&realmId=1234567890$/);
      const [panel, empty, reviewAction] = await Promise.all([pane, note, review].map(item => item.boundingBox()));
      assert.ok(empty.x - panel.x >= 10, 'The empty message is inset from the card edge');
      assert.ok(reviewAction.x - panel.x >= 10 && panel.x + panel.width - reviewAction.x - reviewAction.width >= 10,
        'The long receipt review action fits inside the card');
      assert.ok(reviewAction.y - empty.y >= empty.height + 6, 'The receipt action is spaced from the empty message');
      await close();
      await page.getByRole('link', { name:'Reports', exact:true }).click();
      const reporting = page.getByRole('region', { name:'Reporting and payroll' });
      await reporting.waitFor();
      const report = await reporting.boundingBox();
      for (const name of ['QuickBooks activity', 'QuickBooks accounting', 'Sales reports', 'Payroll review and CSV']) {
        const box = await reporting.getByRole('link', { name, exact:true }).boundingBox();
        assert.ok(box.x >= report.x && box.x + box.width <= report.x + report.width + 1);
        assert.ok(box.y + box.height <= report.y + report.height);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await reporting.getByRole('link', { name:'Month-end checklist' }).click();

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
        await exports.click();
        const exportFilter = pane.getByRole('searchbox', { name:'Business or reference' });
        await exportFilter.fill('INV-FILTER');
        await pane.getByRole('button', { name:'Apply filter' }).click();
        await page.waitForFunction(() => document.querySelector('.ph-close-pane a[download]')?.href.includes('q=INV-FILTER'));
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
        await useSavedReview();
        await page.reload();
        if (await pane.getByRole('button', { name:'Back', exact:true }).isVisible()) await close();
        await save.click();
        await pane.getByRole('checkbox', { name:/QuickBooks posting/ }).check();
        await pane.getByRole('textbox', { name:'Review notes (optional)' }).fill('Fixture invoice review');
        const savedResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/admin/wholesale/invoicing/reconciliation' && response.request().method() === 'POST');
        await pane.getByRole('button', { name:'Save invoice snapshot' }).click();
        const saved = await savedResponse;
        assert.equal(saved.status(), 201, await saved.text());
        const snapshot = await saved.json();
        await pane.getByRole('heading', { name:'Invoice snapshot', exact:true }).waitFor();
        await pane.getByText('Fixture invoice review', { exact:true }).waitFor();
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
  const pane = page.locator('.ph-close-pane');
  const exportButton = page.getByRole('button', { name:'Export CSV', exact:true });
  const register = pane.getByRole('link', { name:'Export invoice register' });
  const save = page.getByRole('button', { name:'Save snapshot', exact:true });
  const month = page.getByLabel('Billing month');
  const filter = page.getByRole('searchbox', { name:'Filter CSV exports and receipts in review' });
  const back = () => pane.getByRole('button', { name:'Back', exact:true }).click();
  const openReports = () => page.getByRole('link', { name:'Reports', exact:true }).click();
  const openSales = async () => { await openReports(); await page.getByRole('link', { name:'Sales reports', exact:true }).click(); };
  await exportButton.click();
  await pane.getByRole('searchbox', { name:'Business or reference' }).fill('close-review');
  await pane.getByRole('button', { name:'Apply filter' }).click();
  await pane.getByText('Updating both exports…').waitFor();
  assert.deepEqual(await pane.locator('a[download]').evaluateAll(links => links.map(link => link.inert)), [true, true, true],
    'Each filtered download is unavailable during debounce');
  await filterRequested;
  releaseFilter();
  await page.waitForFunction(() => document.querySelector('.ph-close-pane a[download]')?.href.includes('q=close-review'));
  assert.equal(await register.evaluate(link => link.inert), false);
  await back();
  await page.getByRole('button', { name:/Billing and balances/ }).click();
  await pane.getByRole('link', { name:'1 matching receipt in review across sync coverage' }).waitFor();
  await back();

  await month.fill('2025-02');
  await requested;
  assert.equal(await month.inputValue(), '2025-02');
  await page.getByText('Loading the selected billing month…').waitFor({ timeout:2_000 });
  for (const control of [exportButton, save]) {
    assert.equal(await control.evaluate(node => {
      node.focus();
      return !!node.closest('[inert]') && document.activeElement !== node;
    }), true, 'The previous month’s controls cannot receive focus while the new month loads');
  }

  await month.fill('2025-03');
  await page.getByText('Loading the selected billing month…').waitFor({ state:'hidden' });
  await exportButton.click();
  const current = new URL(await register.getAttribute('href'), admin);
  assert.equal(current.searchParams.get('period'), '2025-03');
  assert.equal(current.searchParams.get('q'), 'close-review');
  await back();
  assert.equal(await filter.inputValue(), 'close-review');
  release();
  await save.click();
  await pane.getByText('March 2025', { exact:true }).waitFor();
  await back();

  await openSales();
  const sales = page.getByRole('heading', { name:'Sales reports', exact:true });
  await sales.waitFor();
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await exportButton.waitFor();
  assert.equal(await month.inputValue(), '2025-03');
  assert.equal(await filter.inputValue(), 'close-review');

  await month.fill('2025-04');
  await departureRequested;
  await openSales();
  await sales.waitFor();
  releaseDeparture();
  await page.getByText('No sales to show yet', { exact:true }).waitFor();
  assert.equal(await sales.isVisible(), true);
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await month.waitFor();
  assert.equal(await filter.inputValue(), 'close-review');
  await month.fill('');
  assert.equal(await month.inputValue(), '2025-04');
  await exportButton.click();
  assert.equal(new URL(await register.getAttribute('href'), admin).searchParams.get('period'), '2025-04');
  await back();

  await month.fill('2025-05');
  await page.getByRole('alert').getByText('The invoice review for May 2025 could not be loaded.').waitFor();
  assert.equal(await exportButton.count(), 0);
  assert.equal(await save.count(), 0);
  assert.equal(await filter.inputValue(), 'close-review');
  await openReports();
  assert.equal(await page.getByRole('link', { name:'QuickBooks accounting' }).count(), 0);
  await page.getByRole('link', { name:'QuickBooks activity', exact:true }).click();
  await page.getByRole('button', { name:'Open QuickBooks activity', exact:true }).click();
  const activity = page.getByRole('dialog', { name:'QuickBooks Online' });
  await activity.getByRole('heading', { name:'Accounting activity' }).waitFor();
  await activity.getByRole('button', { name:'Done', exact:true }).click();
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  await page.getByRole('button', { name:'Retry invoice review' }).waitFor();
  failReview = false;
  await page.getByRole('button', { name:'Retry invoice review' }).click();
  await exportButton.click();
  assert.equal(new URL(await register.getAttribute('href'), admin).searchParams.get('period'), '2025-05');
  await back();
  await page.evaluate(() => { location.hash = '#payment-hub/reconciliation?tool=accounting'; });
  await page.getByRole('status').getByText('Reviewed QuickBooks accounting is unavailable.').waitFor();
  assert.equal(await page.getByRole('link', { name:'Open QuickBooks activity' }).getAttribute('href'),
    '#payment-hub/reconciliation?tool=quickbooks');
  await page.getByRole('link', { name:'Back to Reconciliation' }).click();
  assert.equal(await filter.inputValue(), 'close-review');
  await filter.fill('');
  await page.getByText('Updating the export filter and receipt review…').waitFor({ state:'hidden' });
  await exportButton.click();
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
  const detail = page.locator('.ph-receipt-detail');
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
