import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { deliveryWindow } from '../public/consumer-preview/assets/checkout.js';
import { products } from '../public/consumer-preview/assets/products.js';
import { startServer } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const host = 'preview.staffstrangerscoffee.com';
const cartKey = 'strangers-coffee-proposal.cart.v1';
const attemptKey = 'strangers-coffee-retail.order-attempt.v2';
const house = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
const fineCity = { id: 'fine-city-blend', size: '250g', grind: 'Whole bean', qty: 1 };
const account = {
  identity: { email: 'alex@example.test' },
  profileSession: 'b'.repeat(64),
  profile: { name: 'Alex Reed', address: '12 Fixture Lane', town: 'Norwich', postcode: 'NR1 1AA' },
};
let server, browser;
before(async () => {
  server = await startServer({ host, vars: { LEGACY_PREVIEW_HOST: host } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await server?.stop(); });

async function seedCart(page, lines = [house]) {
  await page.goto(server.base + '/about/');
  await page.evaluate(([key, lines]) => localStorage.setItem(key, JSON.stringify(lines)), [cartKey, lines]);
}

async function shot(page, name) {
  if (!process.env.CHECKOUT_ARTIFACTS) return;
  await mkdir(process.env.CHECKOUT_ARTIFACTS, { recursive: true });
  await page.screenshot({ path: join(process.env.CHECKOUT_ARTIFACTS, name + '.png'), animations: 'disabled' });
}

function result(body) {
  const lines = body.lines.map(line => ({
    ...line, unitPrice: line.expectedUnitPrice, product: products.find(item => item.id === line.id),
  }));
  const subtotal = lines.reduce((sum, line) => sum + line.unitPrice * line.qty, 0);
  return {
    order: {
      reference: 'SC-0123ABCD', createdAt: '2026-12-24T05:59:00Z', status: 'placed', paymentMode: 'test',
      method: body.method, contact: body.contact, lines, pricing: { subtotal, shipping: 300, total: subtotal + 300 },
    },
    claimToken: 'c'.repeat(64),
  };
}

test('delivery dates respect 06:00 GMT, Saturday delivery, bank holidays and the calendar boundary', () => {
  const dates = value => {
    const window = deliveryWindow(new Date(value));
    return window && Object.values(window).map(date => date.toISOString().slice(0, 10));
  };
  assert.deepEqual(dates('2026-07-17T05:59:59Z'), ['2026-07-17', '2026-07-20', '2026-07-21']);
  assert.deepEqual(dates('2026-07-17T06:00:00Z'), ['2026-07-20', '2026-07-22', '2026-07-23']);
  assert.deepEqual(dates('2026-07-16T05:00:00Z'), ['2026-07-16', '2026-07-18', '2026-07-20']);
  assert.deepEqual(dates('2026-12-24T05:59:00Z'), ['2026-12-24', '2026-12-29', '2026-12-30']);
  assert.deepEqual(dates('2026-12-24T06:00:00Z'), ['2026-12-29', '2026-12-31', '2027-01-02']);
  assert.deepEqual(dates('2026-12-27T05:00:00Z'), ['2026-12-29', '2026-12-31', '2027-01-02']);
  assert.equal(dates('2029-12-31T05:00:00Z'), null);
  assert.equal(dates('2030-01-01T05:00:00Z'), null);
  assert.equal(dates('invalid date'), null);
});

for (const [layout, viewport] of [['phone', { width: 393, height: 852 }], ['desktop', { width: 1440, height: 1000 }]]) {
  test(`signed-in express review and saved address autocomplete on ${layout}`, { timeout: 30000 }, async () => {
    const mobile = layout === 'phone';
    const context = await browser.newContext({
      viewport, isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? 'dark' : 'light', reducedMotion: 'reduce',
    });
    try {
      await context.route('**/checkout/', async route => {
        const response = await route.fetch();
        return route.fulfill({ response, body: (await response.text()).replace('<body', '<body data-retail-signed-in') });
      });
      await context.route('**/api/account', route => route.fulfill({ json: account }));
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
      const placements = [];
      await context.route('**/api/retail/orders', route => {
        const body = route.request().postDataJSON();
        placements.push(body);
        assert.equal(route.request().headers()['x-retail-profile-session'], account.profileSession);
        return route.fulfill({ json: result(body) });
      });
      const page = await context.newPage();
      await page.clock.setFixedTime(new Date('2026-12-24T05:59Z'));
      await seedCart(page);
      await page.goto(server.base + '/checkout/');
      const express = page.getByRole('button', { name: 'Express review' });
      const address = page.getByLabel('Street address');
      const town = page.getByLabel('Town or city');
      const postcode = page.getByLabel('UK postcode');
      await express.waitFor();
      assert.equal(await address.inputValue(), account.profile.address);
      assert.equal(await address.getAttribute('autocomplete'), 'shipping address-line1');
      assert.equal(await town.getAttribute('autocomplete'), 'shipping address-level2');
      assert.equal(await postcode.getAttribute('autocomplete'), 'shipping postal-code');
      const window = page.locator('.retail-checkout-delivery-dates time');
      assert.deepEqual(await window.evaluateAll(dates => dates.map(date => date.dateTime)), ['2026-12-24', '2026-12-29', '2026-12-30']);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      await shot(page, layout + '-express');

      const suggestion = page.getByRole('button', { name: /Use saved address/ });
      assert.equal(await suggestion.isVisible(), false, 'a filled address needs no suggestion');
      await address.fill('other street');
      assert.equal(await suggestion.isVisible(), false, 'unrelated text must not suggest a different address');
      await address.fill('12 Fix');
      await town.fill('');
      await postcode.fill('');
      await suggestion.waitFor();
      await shot(page, layout + '-address-suggestion');
      await suggestion.press('Enter');
      assert.equal(await address.evaluate(input => input === document.activeElement), true);
      assert.deepEqual(await Promise.all([address.inputValue(), town.inputValue(), postcode.inputValue()]),
        ['12 Fixture Lane', 'Norwich', 'NR1 1AA']);

      // Returning loses only the review step. Account-bound edits still need to be reviewed.
      await address.fill('34 Test Lane');
      await page.goto(server.base + '/about/');
      await page.goto(server.base + '/checkout/');
      await express.waitFor();
      assert.equal(await address.inputValue(), '34 Test Lane');
      await express.click();
      await page.getByRole('heading', { name: 'Review your order' }).waitFor();
      assert.match(await page.locator('.retail-review-card address').textContent(), /34 Test Lane/);
      assert.deepEqual(await window.evaluateAll(dates => dates.map(date => date.dateTime)), ['2026-12-24', '2026-12-29', '2026-12-30']);
      assert.equal(placements.length, 0, 'express review must not place any order');
      await shot(page, layout + '-review');
      await page.getByRole('button', { name: 'Place test order' }).click();
      await page.locator('[data-order-confirmed]').waitFor();
      assert.equal(placements.length, 1);
      assert.equal(placements[0].contact.address, '34 Test Lane');
      assert.equal(await page.evaluate(key => localStorage.getItem(key), cartKey), '[]');
    } finally { await context.close(); }
  });
}

test('an explicit collection choice takes precedence over a saved delivery draft', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.route('**/api/retail/collection*', route => route.fulfill({ json: {
      date: '2026-12-13', today: '2026-12-13',
      cafes: [{ id: 'dove-street', status: 'open', opens: '09:00', closes: '16:00', version: 1 }],
    } }));
    const page = await context.newPage();
    await seedCart(page);
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.goto(server.base + '/about/');
    await page.goto(server.base + '/checkout/?fulfilment=collection');
    const collection = page.getByRole('radio', { name: /^Collect in Norwich/ });
    await collection.waitFor();
    assert.equal(await collection.isChecked(), true);
    assert.equal(await page.getByLabel('Full name').inputValue(), 'Jamie Reed');
    assert.equal(await page.getByLabel('Street address').isVisible(), false);
  } finally { await context.close(); }
});

test('reloading during receipt animation keeps one completed order recoverable with the same cart quantities', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'no-preference' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const orders = new Map();
    const attempts = [];
    await context.route('**/api/retail/orders', route => {
      const body = route.request().postDataJSON();
      attempts.push(body);
      if (!orders.has(body.idempotencyKey)) orders.set(body.idempotencyKey, result(body));
      return route.fulfill({ json: orders.get(body.idempotencyKey) });
    });
    const page = await context.newPage();
    await seedCart(page);
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.evaluate(() => {
      const realTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, delay, ...args) => delay === 860 ? 0 : realTimeout(fn, delay, ...args);
      const realFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await realFetch(...args);
        if (args[0] === '/api/retail/orders') {
          const realJson = response.json.bind(response);
          response.json = async () => {
            const body = await realJson();
            realTimeout(() => { window.receiptWasRead = true; }, 0);
            return body;
          };
        }
        return response;
      };
    });
    await page.getByRole('button', { name: 'Place test order' }).click();
    await page.waitForFunction(() => window.receiptWasRead);
    await page.getByRole('heading', { name: 'Preparing your receipt' }).waitFor();
    assert.equal(await page.evaluate(key => Boolean(sessionStorage.getItem(key)), attemptKey), true);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key))[0].qty, cartKey), 1);

    // Add another bag before recovering the original order.
    await page.evaluate(([key, line]) => localStorage.setItem(key, JSON.stringify([{ ...line, qty: 2 }])), [cartKey, house]);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    const retry = page.getByRole('button', { name: 'Confirm order' });
    await retry.waitFor();
    assert.equal(attempts.length, 1, 'opening the recovery screen must not submit');
    assert.match(await page.locator('.retail-checkout-recovery-order').textContent(), /Reviewed total/);
    await shot(page, 'guest-interrupted-order');
    await page.setViewportSize({ width: 393, height: 852 });
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 393);
    await shot(page, 'phone-interrupted-order');
    await retry.evaluate(button => { button.click(); button.click(); });
    await page.locator('[data-order-confirmed]').waitFor();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.equal(orders.size, 1);
    assert.equal(new URL(page.url()).searchParams.get('order'), 'SC-0123ABCD');
    assert.equal(new URL(page.url()).hash, '#' + 'c'.repeat(64));
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), attemptKey), null);
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey), [house]);
  } finally { await context.close(); }
});

test('a definite stock rejection restores the draft through a reload and requires a new reviewed order', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const refreshStarted = Promise.withResolvers();
  const refreshRelease = Promise.withResolvers();
  try {
    let rejected = false, delayed = false;
    const unavailable = products.map(product => product.id === house.id ? { ...product, available: false } : product);
    await context.route('**/api/retail/products', async route => {
      if (rejected && !delayed) {
        delayed = true;
        refreshStarted.resolve();
        await refreshRelease.promise;
      }
      await route.fulfill({ json: { products: rejected ? unavailable : products } }).catch(() => {});
    });
    const attempts = [];
    await context.route('**/api/retail/orders', route => {
      const body = route.request().postDataJSON();
      attempts.push(body);
      if (attempts.length > 1) return route.fulfill({ json: result(body) });
      rejected = true;
      return route.fulfill({ status: 400, json: { error: 'invalid_cart', message: 'Your cart contains an unavailable coffee.' } });
    });
    const page = await context.newPage();
    await seedCart(page, [house, fineCity]);
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByLabel('Street address').fill('44 Test Lane');
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('button', { name: 'Place test order' }).click();
    await refreshStarted.promise;
    await page.reload();
    refreshRelease.resolve();
    await page.getByRole('alert').getByText('Your cart contains an unavailable coffee.').waitFor();
    assert.equal(await page.getByLabel('Street address').inputValue(), '44 Test Lane');
    assert.equal(await page.getByRole('button', { name: 'Review order' }).isDisabled(), true);
    assert.equal(attempts.length, 1);
    await shot(page, 'guest-stock-rejection');

    await page.getByRole('button', { name: 'Back to cart' }).click();
    const cart = page.getByRole('dialog', { name: 'Your cart' });
    await cart.getByRole('button', { name: /^Remove House Blend/ }).click();
    await cart.getByRole('button', { name: 'Resume checkout' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('heading', { name: 'Review your order' }).waitFor();
    assert.equal(attempts.length, 1);
    await page.getByRole('button', { name: 'Place test order' }).click();
    await page.locator('[data-order-confirmed]').waitFor();
    assert.notEqual(attempts[0].idempotencyKey, attempts[1].idempotencyKey);
    assert.equal(attempts[1].contact.address, attempts[0].contact.address);
    assert.deepEqual(attempts[1].lines.map(line => line.id), [fineCity.id]);
  } finally {
    refreshRelease.resolve();
    await context.close();
  }
});

test('checkout keeps a conflicting order key from being submitted again', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    let submissions = 0;
    await context.route('**/api/retail/orders', route => {
      submissions++;
      return route.fulfill({ status: 409, json: { error: 'idempotency_conflict' } });
    });
    const page = await context.newPage();
    await seedCart(page);
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('button', { name: 'Place test order' }).click();
    const help = page.getByRole('link', { name: 'Get order help' });
    await help.waitFor();
    await page.reload();
    await help.waitFor();
    assert.equal(submissions, 1);
    assert.equal(await page.getByRole('button', { name: 'Confirm order' }).count(), 0);
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey), [house]);
  } finally { await context.close(); }
});

test('an order with a lost response replays the original key after two hours', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const committed = new Map();
    const attempts = [];
    await context.route('**/api/retail/orders', route => {
      const body = route.request().postDataJSON();
      attempts.push(body);
      if (!committed.has(body.idempotencyKey)) committed.set(body.idempotencyKey, result(body));
      if (attempts.length === 1) return route.abort('failed');
      return route.fulfill({ json: committed.get(body.idempotencyKey) });
    });
    const page = await context.newPage();
    const at = new Date('2026-12-24T13:00Z');
    await page.clock.setFixedTime(at);
    await seedCart(page);
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('button', { name: 'Place test order' }).click();
    await page.getByText(/We couldn’t confirm your order/).waitFor();
    await page.clock.setFixedTime(new Date(at.getTime() + 121 * 60_000));
    await page.reload();
    const retry = page.getByRole('button', { name: 'Confirm order' });
    await retry.waitFor();
    assert.equal(attempts.length, 1);
    await retry.click();
    await page.locator('[data-order-confirmed]').waitFor();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.equal(committed.size, 1);
  } finally { await context.close(); }
});

test('an expired attempt removes private details and requires an explicit restart', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const placements = [];
    await context.route('**/api/retail/orders', route => {
      const body = route.request().postDataJSON();
      placements.push(body);
      return placements.length === 1 ? route.abort('failed') : route.fulfill({ json: result(body) });
    });
    const page = await context.newPage();
    const at = new Date('2026-12-24T13:00Z');
    await page.clock.setFixedTime(at);
    await seedCart(page);
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('button', { name: 'Place test order' }).click();
    const retry = page.getByRole('button', { name: 'Confirm order' });
    await retry.waitFor();
    await page.clock.setFixedTime(new Date(at.getTime() + 24 * 60 * 60_000));
    await retry.click();
    await page.getByRole('heading', { name: 'Check for your test order' }).waitFor();
    assert.equal(placements.length, 1, 'a stale recovery control must not submit after the retention limit');
    await page.reload();
    await page.getByRole('link', { name: 'Get order help' }).waitFor();
    assert.equal(placements.length, 1);
    assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), attemptKey),
      { identity: 'guest', expired: true, blocked: true });
    assert.equal(await page.getByRole('button', { name: 'Review order' }).count(), 0);
    await page.getByRole('button', { name: 'Start a new checkout' }).click();
    assert.equal(await page.getByLabel('Full name').inputValue(), '');
    assert.equal(await page.getByLabel('Street address').inputValue(), '');
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey), [house]);
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    await page.getByRole('button', { name: 'Review order' }).click();
    assert.equal(placements.length, 1);
    await page.getByRole('button', { name: 'Place test order' }).click();
    await page.locator('[data-order-confirmed]').waitFor();
    assert.notEqual(placements[0].idempotencyKey, placements[1].idempotencyKey);
  } finally { await context.close(); }
});
