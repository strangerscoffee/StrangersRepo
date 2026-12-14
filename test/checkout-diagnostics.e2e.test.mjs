import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { products } from '../public/consumer-preview/assets/products.js';
import { admin, openLocalBrowser, retail, startEditorFixture } from './editor-integration-fixture.mjs';

const publicPath = '/api/retail/checkout-diagnostics';
const reportPath = '/api/admin/consumer/checkout-diagnostics';
const cartKey = 'strangers-coffee-proposal.cart.v1';
let fixture, browser, db;

before(async () => {
  fixture = await startEditorFixture({ assetsDirectory: process.env.CHECKOUT_DIAGNOSTICS_TEST_ASSETS });
  db = await fixture.runtime.getD1Database('DB');
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function capture(page, name) {
  const directory = process.env.CHECKOUT_DIAGNOSTICS_ARTIFACTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: directory + '/' + name + '.png', animations: 'disabled', fullPage: true });
}

async function count() {
  return db.prepare('SELECT COUNT(*) AS total FROM retail_checkout_diagnostics').first('total');
}

function syntheticOrder(body) {
  const lines = body.lines.map(line => ({
    ...line, unitPrice: line.expectedUnitPrice, product: products.find(product => product.id === line.id),
  }));
  const subtotal = lines.reduce((sum, line) => sum + line.unitPrice * line.qty, 0);
  return { order: {
    reference: 'SC-0123ABCD', createdAt: '2026-12-14T12:00:00Z', status: 'placed', paymentMode: 'test',
    method: body.method, contact: body.contact, lines, pricing: { subtotal, shipping: 300, total: subtotal + 300 },
  }, claimToken: 'c'.repeat(64) };
}

test('unchecked diagnostics stays local, then a shared browser checkout appears in Admin', { timeout: 90000 }, async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 393, height: 852 }, false, { hasTouch: true });
  try {
    const page = await context.newPage();
    const errors = [], stages = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (new URL(request.url()).pathname === publicPath && request.method() === 'POST') stages.push(request.postDataJSON());
    });
    await page.route('**/api/retail/orders', route => route.fulfill({ json: syntheticOrder(route.request().postDataJSON()) }));
    await page.goto(retail + '/about/');
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }])), cartKey);
    await page.goto(retail + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByText('Optional checkout diagnostics', { exact: true }).click();
    const local = page.getByRole('checkbox', { name: 'Inspect checkout activity in this tab' });
    const share = page.getByRole('checkbox', { name: 'Share anonymous checkout statistics with Strangers' });
    await share.waitFor();
    assert.equal(await local.isChecked(), false);
    assert.equal(await share.isChecked(), false);
    assert.equal(await count(), 0);
    await local.check();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('heading', { name: 'Review your order' }).waitFor();
    await page.getByText(/Review opened · 1/).waitFor();
    assert.equal(await share.isChecked(), false);
    assert.equal(await count(), 0);
    assert.deepEqual(stages, []);
    await page.getByRole('button', { name: 'Edit details' }).click();
    const posted = page.waitForResponse(response => new URL(response.url()).pathname === publicPath && response.request().method() === 'POST');
    await share.check();
    assert.equal((await posted).status(), 204);
    assert.equal(await count(), 1);
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('heading', { name: 'Review your order' }).waitFor();
    const complete = page.waitForResponse(response => new URL(response.url()).pathname === publicPath && response.request().postDataJSON()?.stage === 'complete');
    await page.getByRole('button', { name: 'Place test order' }).click();
    assert.equal((await complete).status(), 204);
    await page.locator('[data-order-confirmed]').waitFor();
    assert.deepEqual(stages.map(event => event.stage).sort(), ['complete', 'details', 'review', 'submit']);
    assert.ok(stages.every(event => event.attempt === stages[0].attempt && event.optIn === true));
    assert.equal(stages[0].timing, null);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }

  const rawReport = await fixture.request(admin, reportPath, 'GET', undefined, fixture.cookie).then(response => response.json());
  assert.equal(rawReport.attempts, 1);
  assert.equal(rawReport.stages.find(stage => stage.stage === 'complete').observed, 1);
  assert.equal(rawReport.stages.find(stage => stage.stage === 'complete').timed, 1);
  assert.equal(rawReport.stages.find(stage => stage.stage === 'complete').durations.length, 0);
  const agedAt = Date.now() - 25 * 60 * 60 * 1000;
  for (const [layout, viewport] of [['desktop', { width: 1440, height: 1000 }], ['phone', { width: 320, height: 852 }]]) {
    const staff = await openLocalBrowser(fixture, browser, viewport, true, { hasTouch: layout === 'phone' });
    try {
      const page = await staff.newPage();
      await page.goto(admin + '/#consumer/diagnostics');
      await page.getByRole('heading', { name: 'Checkout diagnostics', exact: true }).waitFor();
      await page.getByText('Test order confirmed', { exact: true }).waitFor();
      if (layout === 'desktop') {
        await page.getByText('No attempts have reached the end of the observation window with consecutive stages.').waitFor();
        await db.batch(Array.from({ length: 12 }, (_, index) => db.prepare(`INSERT INTO retail_checkout_diagnostics
          (attempt, first_seen, details, review, submit, complete) VALUES (?, ?, ?, ?, ?, ?)`)
          .bind('synthetic-fixture-' + index, agedAt, index % 7, index < 10 ? 2 : null, index < 8 ? 3 : null, index < 4 ? 4 : null)));
        await page.getByRole('button', { name: 'Refresh consumer preview data' }).click();
      }
      await page.getByText('12 eligible attempts with consecutive stages. 0 older attempts with missing stages were excluded.').waitFor();
      const abandonment = page.getByRole('region', { name: 'Checkout abandonment' });
      assert.match(await abandonment.textContent(), /2 of 12 · 16\.7%/);
      const timing = page.locator('#consumerPanel details').filter({ hasText: 'Navigation to visible checkout' });
      await timing.locator('summary').click();
      assert.equal(await timing.getByText('10 s or more', { exact: true }).isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      await capture(page, 'admin-' + layout);
      await page.route('**' + reportPath, route => route.fulfill({ status: 503, json: { message: 'Report unavailable' } }));
      const refresh = page.getByRole('button', { name: 'Refresh consumer preview data' });
      await refresh.click();
      await page.getByText('Checkout diagnostics could not be refreshed. The previous report is still shown.').waitFor();
      assert.equal(await page.getByText('Test order confirmed', { exact: true }).isVisible(), true);
      await page.reload();
      await page.getByText('Checkout diagnostics are temporarily unavailable. Use Refresh to try again.').waitFor();
      await page.unroute('**' + reportPath);
      await refresh.click();
      await page.getByText('Test order confirmed', { exact: true }).waitFor();
    } finally { await staff.close(); }
  }
});
