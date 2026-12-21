import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { products } from '../public/consumer-preview/assets/products.js';
import { restockKey } from '../public/consumer-preview/assets/restock-plan.js';
import { openLocalBrowser, retail, startEditorFixture } from './editor-integration-fixture.mjs';

const engine = process.env.RETAIL_BROWSER || 'chromium';
const playwright = createRequire(import.meta.url)('playwright');
const cartKey = 'strangers-coffee-proposal.cart.v1';
const preferencesKey = 'strangers-coffee-retail.coffee-preferences.v1';
const diagnosticsKey = 'strangers-coffee-retail.checkout-diagnostics.v1';
const house = products.find(product => product.id === 'house-blend');
let fixture, browser;

before(async () => {
  fixture = await startEditorFixture();
  browser = await playwright[engine].launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function screenshot(page, name, locator) {
  if (!process.env.RETAIL_EVIDENCE) return;
  await (locator ?? page).screenshot({ path: `${process.env.RETAIL_EVIDENCE}/${engine}-${name}.png`, animations: 'disabled' });
}

for (const layout of ['phone', 'desktop']) {
  test(`${layout} recommendations follow opted-in taste and current stock`, async () => {
    const phone = layout === 'phone';
    const context = await openLocalBrowser(fixture, browser, phone ? { width: 390, height: 844 } : { width: 1360, height: 900 }, false, { hasTouch: phone });
    try {
      context.setDefaultTimeout(10000);
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date('2026-12-14T16:00:00Z'));
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.emulateMedia({ colorScheme: phone ? 'dark' : 'light', reducedMotion: 'reduce' });
      const loadAt = Date.now();
      await page.goto(retail + '/coffee/');
      const recommendations = page.getByRole('region', { name: 'What to brew next' });
      await recommendations.getByRole('link', { name: 'Christmas Blend', exact: true }).waitFor();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), preferencesKey), null);
      await recommendations.getByRole('button', { name: 'Get a personal match' }).press('Enter');
      const finder = page.getByRole('dialog');
      await finder.getByRole('radio', { name: /^Filter/ }).check();
      await finder.getByRole('checkbox', { name: 'Remember my coffee choices on this device' }).check();
      await finder.getByRole('button', { name: 'Continue to taste' }).click();
      await finder.getByRole('radio', { name: /^Chocolate/ }).check();
      await finder.getByRole('radio', { name: 'Decaf', exact: true }).check();
      await finder.getByRole('button', { name: 'Find my match' }).click();
      await finder.getByRole('button', { name: 'Close', exact: true }).click();
      await recommendations.getByText('Your Finder match').waitFor();
      assert.match(await recommendations.getByRole('link', { name: /Decaf/ }).getAttribute('href'), /grind=Filter/);
      await screenshot(page, `recommendations-${layout}`, recommendations);
      await recommendations.getByRole('button', { name: 'Retake Coffee Finder' }).click();
      await finder.getByRole('checkbox', { name: 'Remember my coffee choices on this device' }).uncheck();
      await finder.getByRole('button', { name: 'Close', exact: true }).click();
      await recommendations.getByRole('button', { name: 'Get a personal match' }).waitFor();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), preferencesKey), null);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ engine, layout, journey: 'recommendations and Finder', elapsedMs: Date.now() - loadAt }));
    } finally { await context.close(); }
  });
}

test('restock estimates, skip, pause and editable cadence survive reload, then use current pricing after explicit review', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 }, false, { hasTouch: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    const writes = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
    await page.clock.setFixedTime(new Date('2026-12-14T16:00:00Z'));
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.goto(retail + '/coffee/p/house-blend/');
    const form = page.locator('#retail-product-options');
    await form.getByRole('radio', { name: /^500 g/ }).check();
    await form.locator('[name="grind"]').selectOption('Filter / Medium');
    await form.getByRole('spinbutton', { name: 'Quantity' }).fill('2');
    await form.getByRole('link', { name: 'Set a restock reminder' }).click();
    const plan = page.getByRole('region', { name: 'Keep your coffee stocked' });
    await plan.getByRole('button', { name: 'Save restock plan' }).waitFor();
    assert.equal(await plan.getByLabel('Bag size').inputValue(), '500g');
    assert.equal(await plan.getByLabel('Grind').inputValue(), 'Filter / Medium');
    assert.equal(await plan.getByLabel('Bags', { exact: true }).inputValue(), '2');
    await plan.getByLabel('Started on').fill('2026-12-01');
    await plan.getByLabel('Cups per day').fill('2');
    await plan.getByLabel('Grams per cup').fill('20');
    await plan.getByRole('button', { name: 'Save restock plan' }).click();
    await plan.getByText('Estimated run-out 26 December 2026.', { exact: true }).waitFor();
    await plan.getByText('Next reminder 23 December 2026', { exact: true }).waitFor();
    await plan.getByRole('button', { name: 'Skip this reminder' }).click();
    await plan.getByText('Next reminder 14 January 2027', { exact: true }).waitFor();
    await plan.getByRole('button', { name: 'Pause reminders' }).click();
    await plan.getByText('Reminders paused', { exact: true }).waitFor();
    assert.equal(await plan.getByRole('button', { name: 'Download calendar reminder' }).isVisible(), false);
    await page.reload();
    await plan.getByText('Reminders paused', { exact: true }).waitFor();
    await plan.getByRole('button', { name: 'Resume reminders' }).click();
    await plan.getByText('Next reminder 14 January 2027', { exact: true }).waitFor();
    await plan.locator('summary').press('Enter');
    await plan.getByLabel('Reminder schedule').selectOption('interval');
    await plan.getByLabel('Days between reminders').fill('21');
    await plan.getByLabel('Choose a different next reminder date').fill('2027-01-01');
    await plan.getByRole('button', { name: 'Save restock plan' }).click();
    await plan.getByText('Every 21 days.', { exact: true }).waitFor();
    await screenshot(page, 'restock-phone', plan);
    const download = page.waitForEvent('download');
    await plan.getByRole('button', { name: 'Download repeating calendar reminder' }).click();
    const file = await download;
    const calendar = await readFile(await file.path(), 'utf8');
    assert.match(calendar, /DTSTART:20270101T090000\r\n/);
    assert.match(calendar, /RRULE:FREQ=DAILY;INTERVAL=21\r\n/);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), cartKey), null);
    assert.deepEqual(writes, []);

    let available = true;
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products: products.map(item => item.id === house.id
      ? { ...item, available, prices: { ...item.prices, '500g': 2500 } } : item) } }));
    await plan.getByRole('button', { name: /^Add to cart/ }).click();
    await plan.getByText('The price changed. Review the updated total before adding it.').waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), cartKey), null);
    await plan.getByRole('button', { name: 'Add to cart · £50.00' }).click();
    const cart = page.getByRole('dialog', { name: 'Your cart' });
    const item = cart.getByRole('list', { name: 'Cart items' }).getByRole('listitem');
    await item.getByRole('heading', { name: 'House Blend', level: 3, exact: true }).waitFor();
    const artwork = item.locator('.norwich-pack');
    await artwork.locator('.norwich-label-print[data-label=house-blend]').waitFor();
    assert.equal(await artwork.getAttribute('aria-hidden'), 'true');
    const accessibleTitle = /^\s*- (?:heading "House Blend" \[level=3\]|text: "?House Blend"?)$/gm;
    assert.equal((await item.ariaSnapshot()).match(accessibleTitle)?.length, 1);
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey), [
      { id: house.id, size: '500g', grind: 'Filter / Medium', qty: 2 },
    ]);
    await cart.getByRole('button', { name: 'Close', exact: true }).click();
    available = false;
    await plan.getByRole('button', { name: 'Add to cart · £50.00' }).click();
    await plan.getByText('This bag or grind is currently unavailable.', { exact: false }).waitFor();
    assert.equal(await plan.getByRole('button', { name: /^Add to cart/ }).isDisabled(), true);
    assert.deepEqual(writes, []);
    await plan.getByRole('button', { name: 'Remove plan' }).click();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), restockKey), null);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('checkout sharing is opt-in, sends only anonymous stage timings, and can be cleared', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 });
  try {
    const data = [];
    let orders = 0;
    await context.addInitScript(key => localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }])), cartKey);
    await context.route('**/api/retail/checkout-diagnostics', route => {
      const request = route.request();
      if (request.method() === 'GET') return route.fulfill({ json: { enabled: true } });
      data.push(request.postDataJSON());
      return route.fulfill({ status: 204 });
    });
    await context.route('**/api/retail/orders', route => {
      orders += 1;
      return route.fulfill({ json: { order: {
        reference: 'SC-AABBCCDD', status: 'placed', method: 'delivery', createdAt: '2026-12-14T14:00:00Z',
        lines: [{ id: house.id, name: house.name, size: '250g', grind: 'Whole bean', qty: 1, unitPrice: 1000 }],
        pricing: { subtotal: 1000, shipping: 300, total: 1300 },
      } } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(retail + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).waitFor();
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), diagnosticsKey), null);
    assert.deepEqual(data, []);
    await page.getByText('Optional checkout diagnostics', { exact: true }).click();
    await page.getByRole('checkbox', { name: 'Inspect checkout activity in this tab' }).check();
    await page.getByText('Checkout opened · 1', { exact: true }).waitFor();
    assert.deepEqual(data, []);
    await page.getByRole('checkbox', { name: /Share anonymous checkout/ }).check();
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('heading', { name: 'Review your order' }).waitFor();
    assert.equal(orders, 0);
    await page.getByRole('button', { name: 'Place test order' }).click();
    await page.locator('[data-order-confirmed]').waitFor();
    await page.getByText(/^Test order confirmed · 1 · /).waitFor();
    await screenshot(page, 'checkout-diagnostics-phone', page.locator('#checkout-diagnostics'));
    assert.equal(orders, 1);
    assert.deepEqual(data.map(row => row.stage), ['details', 'review', 'submit', 'complete']);
    assert.equal(new Set(data.map(row => row.attempt)).size, 1);
    for (const row of data) {
      assert.deepEqual(Object.keys(row).sort(), ['attempt', 'optIn', 'stage', 'timing']);
      assert.equal(row.optIn, true);
      assert.match(row.attempt, /^[a-f0-9-]{36}$/);
    }
    console.log(JSON.stringify({ engine, journey: 'checkout responsive timing', buckets: data.map(({ stage, timing }) => ({ stage, timing })) }));
    await page.getByRole('checkbox', { name: 'Inspect checkout activity in this tab' }).uncheck();
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), diagnosticsKey), null);
    // Simulate a frozen checkout document returning after another document in the tab cleared its consent.
    const localConsent = page.getByRole('checkbox', { name: 'Inspect checkout activity in this tab' });
    await localConsent.check();
    await page.evaluate(key => {
      sessionStorage.removeItem(key);
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    }, diagnosticsKey);
    assert.equal(await localConsent.isChecked(), false);
  } finally { await context.close(); }
});

test('invalid tab diagnostics clear without sharing or blocking checkout', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 });
  try {
    const telemetry = [], errors = [];
    let orders = 0;
    await context.addInitScript(key => localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }])), cartKey);
    await context.route('**/api/retail/checkout-diagnostics', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { enabled: true } });
      telemetry.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    await context.route('**/api/retail/orders', route => {
      orders++;
      return route.fulfill({ json: { order: {
        reference: 'SC-AABBCCDD', status: 'placed', method: 'delivery', createdAt: '2026-12-14T14:00:00Z',
        lines: [{ id: house.id, name: house.name, size: '250g', grind: 'Whole bean', qty: 1, unitPrice: 1000 }],
        pricing: { subtotal: 1000, shipping: 300, total: 1300 },
      } } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(retail + '/about/');
    const base = { enabled: true, share: true, counts: {}, timing: {}, active: null };
    const id = 'c19f3324-79b1-48d3-8225-6906e1887310';
    const invalid = [
      '{', { enabled: true }, { ...base, counts: null }, { ...base, counts: { review: '1' } },
      { ...base, timing: [] }, { ...base, share: 'true' }, { ...base, at: '0' },
      { ...base, active: { reached: {}, shared: null } },
      { ...base, active: { reached: ['details'], shared: { id, reached: 'details' } } },
      { ...base, active: { reached: ['details'], shared: { id: 'invalid', reached: ['details'] } } },
    ];
    for (const entry of invalid) {
      await page.evaluate(({ key, entry }) => {
        sessionStorage.setItem(key, typeof entry === 'string' ? entry : JSON.stringify({ at: Date.now(), ...entry }));
      }, { key: diagnosticsKey, entry });
      await page.goto(retail + '/checkout/');
      await page.getByRole('button', { name: 'Fill sample details' }).waitFor();
      assert.equal(await page.evaluate(key => sessionStorage.getItem(key), diagnosticsKey), null, JSON.stringify(entry));
    }
    await page.getByText('Optional checkout diagnostics', { exact: true }).click();
    assert.equal(await page.getByRole('checkbox', { name: 'Inspect checkout activity in this tab' }).isChecked(), false);
    assert.equal(await page.getByRole('checkbox', { name: /Share anonymous checkout/ }).isChecked(), false);
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('button', { name: 'Place test order' }).click();
    await page.locator('[data-order-confirmed]').waitFor();
    assert.equal(orders, 1);
    assert.deepEqual(telemetry, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const [signal, value] of [['globalPrivacyControl', true], ['doNotTrack', '1']]) {
  test(`${signal} prevents shared checkout telemetry and allows local inspection`, async () => {
    const context = await openLocalBrowser(fixture, browser, { width: 1360, height: 900 });
    try {
      let requests = 0;
      await context.addInitScript(({ signal, value, key }) => {
        Object.defineProperty(navigator, signal, { value });
        localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }]));
      }, { signal, value, key: cartKey });
      await context.route('**/api/retail/checkout-diagnostics', route => {
        requests++;
        return route.fulfill({ json: { enabled: true } });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.goto(retail + '/checkout/');
      await page.getByRole('button', { name: 'Fill sample details' }).waitFor();
      await page.getByText('Optional checkout diagnostics', { exact: true }).press('Enter');
      await page.getByRole('checkbox', { name: 'Inspect checkout activity in this tab' }).check();
      await page.getByText('Checkout opened · 1', { exact: true }).waitFor();
      assert.equal(await page.getByRole('checkbox', { name: /Share anonymous checkout/ }).isVisible(), false);
      assert.equal(requests, 0);
    } finally { await context.close(); }
  });
}
