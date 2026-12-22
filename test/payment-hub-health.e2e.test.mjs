import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const base = admin + '/#payment-hub/reconciliation';
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const company = { environment:'production', realmId:'1234567890', name:'Private company name', status:'connected', currency:'GBP' };
const now = Date.now();
const sync = { coveredFrom:'2024-01-01', coveredThrough:new Date(now).toISOString(), lastSuccessAt:now,
  pending:false, stale:false, lastError:'', historyComplete:true };
const clean = { count:0, firstId:null };
const summary = { receivedPence:0, reservedPence:0, availablePence:0, heldPence:0, reviewCount:0 };

test('Reconcile health links to scoped evidence and rechecks without losing privacy or focus', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  await context.route(url => url.pathname === receiptPath, route => route.fulfill({ json:{ company, sync, summary, receipts:[] } }));
  let recovery = false, failure = false, dailyFailure = false, cashSample = 19, refreshed = 0;
  await context.route(url => url.pathname === receiptPath + '/health', route => {
    assert.equal(route.request().method(), 'GET');
    const params = new URL(route.request().url()).searchParams;
    if (params.size) {
      refreshed++;
      assert.deepEqual(Object.fromEntries(params), { env:'production', realmId:company.realmId });
    }
    if (failure) return route.fulfill({ status:503, json:{ message:'Temporary failure' } });
    const health = {
      checkedAt:now, sampleLimit:100, receiptSample:24, receiptVerified:cashSample, invoiceSample:41,
      allocation:recovery ? clean : cashSample ? { count:3, firstId:'720' } : { count:1, firstId:'1492' },
      duplicate:{ count:2, firstId:'721' }, ownership:{ count:1, firstId:'722' },
      difference:{ count:1, firstId:87 },
      oldestPayment:{ id:'723', at:now - 86_400_000, state:'queued', receiptSaved:1 },
      invoiceSync:{ checkedAt:now, stale:false, retrying:false, oldest:null, unconfirmed:clean },
    };
    const daily = dailyFailure ? null : {
      today:'2026-12-14', since:'2026-11-14', invoiceSince:'2026-08-16', dueThrough:'2026-12-28', invoiceLimit:200,
      unbilled:[{id:'WS-00000000000000000000000000000111',reference:'ORDER-A',business:'Fixture Café',location:'Market',dispatchedAt:now}],
      exceptions:[{id:87,number:'INVOICE-B',issue:'receipt-check',paymentId:'723',accountId:'cafe',business:'Fixture Café'}],
      due:[{id:88,number:'INVOICE-C',accountId:'cafe',business:'Fixture Café',location:'Market',due:'2026-12-22',observedAt:now,
        balancePence:48959,estimatedReceipt:{day:'2026-12-20',count:5}}],
      overdue:[], late:[], receiptCoverage:true,
    };
    return route.fulfill({ json:{ company, sync, health, daily } });
  });
  const page = await context.newPage();
  await page.goto(base);
  const panel = page.getByRole('region', { name:'Financial health' });
  const issue = panel.locator('.ph-health-checks > div').filter({ hasText:'Allocation integrity' });
  const refresh = panel.getByRole('button', { name:'Refresh checks' });
  await issue.getByText('3 to review').waitFor();
  assert.equal(await panel.getByRole('link',{name:'Allocation integrity'}).getAttribute('href'),
    '#payment-hub/payments?payment=720&env=production&realmId=1234567890');
  assert.equal(await panel.getByRole('link',{name:'Invoice balance differences'}).getAttribute('href'),
    '#payment-hub/invoices?invoice=87');
  assert.equal(await panel.getByRole('link',{name:'Receipt processing'}).getAttribute('href'),
    '#payment-hub/payments?tool=receipt-sync&env=production&realmId=1234567890');
  assert.equal(await panel.getByRole('link',{name:'Oldest pending payment check'}).getAttribute('href'),
    '#payment-hub/payments?payment=723&env=production&realmId=1234567890');
  const daily = panel.getByRole('region',{name:'Daily reconciliation'});
  await daily.getByText('Dispatched order awaiting an invoice').waitFor();
  assert.equal(await daily.getByRole('link',{name:'ORDER-A'}).getAttribute('href'),'#wholesale/orders?order=WS-00000000000000000000000000000111');
  assert.equal(await daily.getByRole('link',{name:'Check receipt sync for 723'}).getAttribute('href'),
    '#payment-hub/payments?env=production&realmId=1234567890&tool=receipt-sync');
  await daily.getByText('Payments due through', {exact:false}).click();
  await daily.getByText('Estimated receipt 20 Dec 2026', {exact:false}).waitFor();
  assert.equal(await daily.getByText('£489.59').isVisible(),true);
  const artifacts = process.env.PAYMENT_HEALTH_ARTIFACTS;
  if (artifacts) { await mkdir(artifacts, { recursive:true }); await panel.screenshot({ path:artifacts + '/desktop.png' }); await daily.screenshot({ path:artifacts + '/daily-desktop.png' }); }
  await page.getByRole('button', {name:'Hide figures',exact:true}).click();
  assert.doesNotMatch(await panel.ariaSnapshot(), /\b(?:100|24|19)\b (?:recent|receipts|of)/);
  assert.equal(await issue.locator('.ph-private-value').isVisible(), false);
  assert.equal(await daily.getByText('£489.59').isVisible(),false);
  assert.equal(await daily.getByText('Dispatched order awaiting an invoice',{exact:true}).evaluate(node => getComputedStyle(node).filter),'none');
  assert.equal(await daily.getByText(/^Source: Strangers dispatch/).evaluate(node => getComputedStyle(node).filter),'none');
  // Checked times are today's ("22 Dec 2026, 07:32") and aren't private: only a due or estimated day is.
  const hidden = (await daily.ariaSnapshot()).replace(/\d{1,2} \w{3,4} \d{4}, \d{2}:\d{2}/g, 'checked time');
  assert.doesNotMatch(hidden, /20 Dec 2026|22 Dec 2026/);
  assert.equal(await daily.getByRole('link',{name:'Fixture Café'}).count(),0);
  assert.equal(await issue.getByText('Review needed').isVisible(), true);
  for (const element of await issue.locator('dt a,dd,.ph-private-mask').all()) {
    assert.equal(await element.evaluate(node => getComputedStyle(node).filter), 'none');
  }
  for (const width of [390,320]) {
    await page.setViewportSize({ width,height:844 });
    const box = await panel.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `panel fits at ${width}px`);
    assert.equal(await panel.locator('.ph-health-checks').evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length), 2);
    assert.equal(await panel.evaluate(node => node.scrollWidth > node.clientWidth), false);
    if (artifacts && width === 390) { await panel.screenshot({ path:artifacts + '/mobile-masked.png' }); await daily.screenshot({ path:artifacts + '/daily-mobile-masked.png' }); }
  }
  // A reservation can need attention on a zero receipt even without a verified cash sample.
  cashSample = 0;
  await refresh.click();
  await issue.locator('a[href*="payment=1492"]').waitFor();
  await issue.getByText('Review needed', {exact:true}).waitFor();
  cashSample = 19;
  recovery = true;
  await refresh.click();
  await issue.getByText('None found in sample').waitFor();
  assert.equal(await refresh.evaluate(node => node === document.activeElement), true);
  assert.equal(await issue.getByRole('link').count(), 0);
  assert.equal(await panel.getByRole('link',{name:'Possible duplicate payments'}).count(), 1);
  assert.match(page.url(), /reconciliation$/);
  if (artifacts) await panel.screenshot({ path:artifacts + '/mobile-recovered.png' });
  dailyFailure = true;
  await refresh.click();
  await daily.getByText('Daily checks are unavailable.',{exact:false}).waitFor();
  await issue.getByText('None found in sample').waitFor();
  failure = true;
  await refresh.click();
  await panel.getByText('Financial health is unavailable.', { exact:false }).waitFor();
  assert.equal(await panel.getByText('None found in sample').count(), 0);
  assert.equal(refreshed, 4);
});
