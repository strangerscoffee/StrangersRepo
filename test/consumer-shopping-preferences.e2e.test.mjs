import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { products } from '../public/consumer-preview/assets/products.js';
import { startServer } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const host = 'preview.staffstrangerscoffee.com';
const preferencesKey = 'strangers-coffee-retail.coffee-preferences.v1';
const cartKey = 'strangers-coffee-proposal.cart.v1';
const product = id => products.find(item => item.id === id);
const active = locator => locator.evaluate(node => document.activeElement === node);
const local = (page, key) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const evidence = process.env.SHOP_REVIEW_EVIDENCE;
let server, browser;

before(async () => {
  server = await startServer({ host, vars: { LEGACY_PREVIEW_HOST: host } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await server?.stop(); });

for (const viewport of [{ width: 393, height: 852 }, { width: 1440, height: 900 }]) {
  test(`a two-coffee comparison survives filtering and shows current stock at ${viewport.width}px`, async () => {
    const phone = viewport.width < 500;
    const context = await browser.newContext({
      viewport, colorScheme: phone ? 'dark' : 'light', reducedMotion: 'reduce', isMobile: phone, hasTouch: phone,
    });
    try {
      const catalogue = products.map(item => item.id === 'rocko' ? { ...item, available: false } : item);
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products: catalogue } }));
      const page = await context.newPage();
      await page.goto(server.base + '/coffee/');
      const compare = page.getByRole('button', { name: 'Compare coffees', exact: true });
      const toggle = id => page.getByRole('button', { name: 'Compare ' + product(id).name, exact: true });
      const activate = locator => phone ? locator.tap() : locator.click();
      const quickView = page.getByRole('button', { name: 'Quick view House Blend' });
      await activate(quickView);
      await page.getByRole('dialog', { name: 'House Blend' }).waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await active(quickView), true);
      await activate(toggle('house-blend'));
      assert.equal(await toggle('house-blend').getAttribute('aria-pressed'), 'true');
      assert.equal(await compare.isDisabled(), true);
      await activate(toggle('rocko'));
      await toggle('cherry-bomb').press('Enter');
      assert.equal(await toggle('cherry-bomb').getAttribute('aria-pressed'), 'false');
      await page.getByText(/Clear or deselect a coffee/).waitFor();

      await page.getByRole('searchbox', { name: 'Search coffees' }).fill('House Blend');
      assert.equal(await toggle('rocko').count(), 0);
      await compare.press('Enter');
      const panel = page.getByRole('dialog', { name: 'Compare coffees' });
      const table = panel.getByRole('table', { name: 'Selected coffees' });
      await table.waitFor();
      assert.equal(await table.getByRole('columnheader').count(), 2);
      assert.match(await table.getByRole('columnheader').nth(0).textContent(), /House Blend/);
      assert.match(await table.getByRole('columnheader').nth(1).textContent(), /Unavailable/);
      await table.getByText('Currently unavailable', { exact: true }).waitFor();
      await table.getByText('250 g · £10.50', { exact: true }).waitFor();
      if (evidence) await page.screenshot({ path: `${evidence}/comparison-${viewport.width}.png` });
      assert.equal(await table.evaluate(node => {
        const drawerBody = node.closest('.panel-body');
        const bounds = node.getBoundingClientRect();
        return bounds.width <= drawerBody.clientWidth && bounds.right <= drawerBody.getBoundingClientRect().right
          && node.scrollWidth <= node.offsetWidth;
      }), true);

      const details = table.getByRole('link', { name: 'View coffee · House Blend', exact: true });
      const url = new URL(await details.getAttribute('href'), server.base);
      await details.press('Enter');
      await page.waitForURL(url.href);
      await page.goBack();
      await table.waitFor();
      assert.equal(await active(details), true);
      await page.keyboard.press('Escape');
      assert.equal(await active(compare), true);
      await page.getByRole('button', { name: 'Clear comparison' }).press('Enter');
      assert.equal(await compare.isDisabled(), true);
      assert.equal(await toggle('house-blend').getAttribute('aria-pressed'), 'false');
      assert.equal(await active(toggle('house-blend')), true);

      const card = page.locator('.product[data-catalogue-id="house-blend"]');
      const cardHref = await card.getByRole('link', { name: 'View coffee · House Blend' }).getAttribute('href');
      const photo = card.locator('.product-image');
      await photo.scrollIntoViewIfNeeded();
      const area = await photo.boundingBox();
      const x = area.x + area.width / 2;
      const y = area.y + area.height / 2;
      if (phone) await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
      await page.waitForURL(new URL(cardHref, server.base).href);
    } finally { await context.close(); }
  });
}

test('explicit device preferences remember the finder and exact bag options and clear together', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  try {
    let catalogue = products;
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products: catalogue } }));
    const page = await context.newPage();
    await page.goto(server.base + '/coffee/');
    const open = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Find my coffee' });
    await open.press('Enter');
    const finder = page.getByRole('dialog', { name: 'Find my coffee' });
    const remember = panel => panel.getByRole('checkbox', { name: 'Remember my coffee choices on this device' });
    assert.equal(await remember(finder).isChecked(), false);
    assert.equal(await local(page, preferencesKey), null);
    await remember(finder).check();
    const espresso = finder.getByRole('radio', { name: /^Espresso/ });
    await espresso.press('Space');
    await finder.getByRole('button', { name: 'Continue to taste' }).press('Enter');
    await finder.getByRole('radio', { name: /^Chocolate & nuts/ }).press('Space');
    const match = finder.getByRole('button', { name: 'Find my match' });
    await match.press('Enter');
    await finder.getByRole('heading', { name: 'Roasters Blend' }).waitFor();
    assert.deepEqual(await local(page, preferencesKey), { enabled: true,
      finder: { brew: 'Espresso / Fine', taste: 'Chocolatey', caffeine: 'regular' } });

    await finder.getByRole('button', { name: 'Compare top two' }).press('Enter');
    const comparison = page.getByRole('dialog', { name: 'Compare coffees' });
    await comparison.getByRole('columnheader', { name: 'Roasters Blend', exact: true }).waitFor();
    await comparison.getByRole('button', { name: 'Back to my match' }).press('Enter');
    await finder.getByRole('heading', { name: 'Your coffee match' }).waitFor();
    if (evidence) await page.screenshot({ path: `${evidence}/finder-match.png` });
    await finder.locator('.finder-best').getByRole('button', { name: /^Add 250 g/ }).press('Enter');
    await page.getByRole('dialog', { name: 'Your cart' }).waitFor();
    assert.deepEqual((await local(page, preferencesKey)).selections, [
      { id: 'roasters-blend', size: '250g', grind: 'Espresso / Fine' },
    ]);

    await page.keyboard.press('Escape');
    const quick = page.getByRole('button', { name: 'Quick view Roasters Blend', exact: true });
    await quick.press('Enter');
    const details = page.getByRole('dialog', { name: 'Roasters Blend' });
    await details.getByRole('radio', { name: '500 g' }).press('Space');
    await details.getByLabel('Grind', { exact: true }).selectOption('Filter / Medium');
    await details.getByRole('button', { name: /^Add to cart/ }).press('Enter');
    await page.getByRole('dialog', { name: 'Your cart' }).waitFor();
    const selected = { id: 'roasters-blend', size: '500g', grind: 'Filter / Medium' };
    assert.deepEqual((await local(page, preferencesKey)).selections, [selected]);

    await page.reload();
    await quick.press('Enter');
    assert.equal(await details.getByRole('radio', { name: '500 g' }).isChecked(), true);
    assert.equal(await details.getByLabel('Grind', { exact: true }).inputValue(), 'Filter / Medium');
    await page.keyboard.press('Escape');

    await open.press('Enter');
    assert.equal(await espresso.isChecked(), true);
    await finder.getByRole('button', { name: 'Continue to taste' }).press('Enter');
    assert.equal(await finder.getByRole('radio', { name: /^Chocolate & nuts/ }).isChecked(), true);
    await match.press('Enter');
    assert.match(await finder.locator('.finder-best').textContent(), /Suggested grind\s*Espresso/);
    await finder.locator('.finder-best').getByRole('button', { name: /^Add 500 g/ }).waitFor();

    catalogue = products.map(item => item.id === selected.id ? { ...item, prices: { '250g': 1050 } } : item);
    await page.reload();
    await quick.press('Enter');
    await details.getByText(/A saved option is unavailable/).waitFor();
    assert.equal(await details.getByRole('radio', { name: '250 g' }).isChecked(), true);
    await remember(details).uncheck();
    assert.equal(await local(page, preferencesKey), null);

    await page.keyboard.press('Escape');
    await open.press('Enter');
    assert.equal(await espresso.isChecked(), false);
  } finally { await context.close(); }
});

test('one account activation adds purchasable exact variants at current prices and opens a reviewable cart', async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, reducedMotion: 'reduce', colorScheme: 'dark' });
  const check = Promise.withResolvers(), finish = Promise.withResolvers();
  const retry = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    const line = (id, size, grind, qty) => ({ id, size, grind, qty, unitPrice: product(id).prices[size], product: product(id) });
    const current = line('house-blend', '500g', 'Filter / Medium', 2);
    const retired = line('roasters-blend', '1kg', 'Cafetiere / Coarse', 1);
    const order = {
      reference: 'SC-0123ABCD', status: 'completed', createdAt: '2026-11-28T13:00:00Z',
      method: 'delivery', pricing: { total: 7900 }, lines: [current, retired],
    };
    const older = { ...order, reference: 'SC-0123ABCE', lines: [current] };
    const cancelled = { ...order, reference: 'SC-0123ABCF', status: 'cancelled' };
    let signedIn = true;
    await context.route('**/api/account', route => route.fulfill(signedIn ? { json: {
      identity: { email: 'alice@example.test' }, profileSession: 'a'.repeat(64), profile: { name: 'Alice' },
      orders: [order, older, cancelled],
    } } : { status: 401, json: {} }));
    let reads = 0;
    await context.route('**/api/retail/products', async route => {
      if (++reads === 1) return route.fulfill({ json: { products } });
      if (reads === 2) {
        check.resolve();
        await finish.promise;
      } else {
        retry.resolve();
        await release.promise;
      }
      const catalogue = products.map(item => item.id === current.id ? { ...item, prices: { ...item.prices, '500g': 2490 } }
        : item.id === retired.id ? { ...item, prices: { '250g': 1050 } } : item);
      return route.fulfill({ json: { products: catalogue } });
    });
    let writes = 0;
    await context.route('**/api/retail/orders', route => {
      writes++;
      return route.fulfill({ status: 503, json: {} });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/account/');
    const latest = page.getByRole('region', { name: 'Latest order' });
    const history = page.getByRole('region', { name: 'Order history' });
    const reorder = latest.getByRole('button', { name: 'Order again from SC-0123ABCD' });
    await reorder.waitFor();
    await history.getByRole('button', { name: 'Order again from SC-0123ABCE' }).waitFor();
    assert.equal(await history.getByRole('button', { name: /SC-0123ABCF/ }).count(), 0);
    if (evidence) await page.screenshot({ path: `${evidence}/quick-reorder.png` });
    const initial = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
    await page.evaluate(([key, line]) => localStorage.setItem(key, JSON.stringify([line])), [cartKey, initial]);

    await reorder.press('Enter');
    await check.promise;
    assert.deepEqual(await local(page, cartKey), [initial]);
    finish.resolve();
    const cart = page.getByRole('dialog', { name: 'Your cart' });
    await cart.getByText('2 items added from your order at current prices. Some options were unavailable or exceeded the cart limit.').waitFor();
    await cart.getByText('£49.80', { exact: true }).waitFor();
    assert.equal(await cart.getByRole('heading', { name: product(retired.id).name }).count(), 0);
    const expected = [initial, { id: current.id, size: current.size, grind: current.grind, qty: current.qty }];
    await page.waitForFunction(([key, expected]) => localStorage.getItem(key) === JSON.stringify(expected), [cartKey, expected]);
    assert.equal(await local(page, preferencesKey), null);
    assert.equal(writes, 0);
    if (evidence) await page.screenshot({ path: `${evidence}/reorder-cart.png` });
    await page.keyboard.press('Escape');
    assert.equal(await active(latest.getByRole('button', { name: 'Reorder available items from SC-0123ABCD' })), true);

    await history.getByRole('button', { name: 'Order again from SC-0123ABCE' }).press('Enter');
    await retry.promise;
    signedIn = false;
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'strangers-retail.account-changed' })));
    await history.waitFor({ state: 'hidden' });
    release.resolve();
    await page.getByRole('dialog', { name: 'Coffee availability' }).waitFor({ state: 'hidden' });
    assert.deepEqual(await local(page, cartKey), expected);
    assert.equal(writes, 0);
  } finally {
    finish.resolve();
    release.resolve();
    await context.close();
  }
});
