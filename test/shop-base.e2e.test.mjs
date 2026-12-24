// The shop under /shop, as on staging. A stand-in for staging's gateway (src/staging.ts) serves every page there with
// data-shop-base on <html> and its own links mapped. A page asked for at the root means a script made the wrong link.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { products } from '../public/consumer-preview/assets/products.js';
import { startServer } from './harness.mjs';

const host = 'preview.staffstrangerscoffee.com';
const cartKey = 'strangers-coffee-proposal.cart.v1';
const house = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
let server, browser, productPage;
before(async () => {
  productPage = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
  server = await startServer({ host, vars: { LEGACY_PREVIEW_HOST: host } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await server?.stop(); });

const underShop = html => html.replace('<head>', '<head>\n<link rel="expect" blocking="render" href="#dialog">').replace('<html', '<html data-shop-base="/shop" data-shop-origin="https://dev.staffstrangerscoffee.com/shop"')
  .replace(/(<a\s[^>]*?href=")(\/(?!\/|consumer-|api\/))/g, '$1/shop$2');

async function openShop(t, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce', ...options });
  const strays = [], errors = [];
  await context.route(url => url.origin === server.base, async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.resourceType() !== 'document') return route.continue();
    if (!url.pathname.startsWith('/shop/')) { strays.push(url.pathname); return route.fulfill({ status: 404, body: 'Not the shop' }); }
    const path = url.pathname.slice('/shop'.length);
    if (path.startsWith('/coffee/p/')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: underShop(productPage) });
    const response = await route.fetch({ url: server.base + path + url.search, maxRedirects: 0 });
    return route.fulfill({ response, body: underShop(await response.text()) });
  });
  await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
  await context.route('**/api/account', route => route.fulfill({ status: 401, json: {} }));
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => context.close());
  return {
    context, page, shop: server.base + '/shop',
    /** Every link to the shop's own pages is under /shop, whoever made it. */
    async check() {
      const links = await page.locator('a[href^="/"]').evaluateAll(all => all.map(link => link.getAttribute('href')));
      assert.ok(links.length > 5);
      assert.deepEqual(links.filter(href => !href.startsWith('/shop/') || href.startsWith('/shop/shop')), []);
      assert.deepEqual(strays, []);
      assert.deepEqual(errors, []);
    },
  };
}

test('browsing: home, filters, a coffee, back, the current page in the header, and search', { timeout: 60000 }, async t => {
  const { context, page, shop, check } = await openShop(t);
  await page.goto(shop + '/');
  await page.locator('.home-coffee-actions a').first().waitFor();
  assert.equal(await page.locator('.norwich-search').getAttribute('href'), '/shop/coffee/#search');
  assert.equal(await page.locator('nav[aria-labelledby="footer-norwich"] a').first().getAttribute('href'), '/shop/location/#pottergate');
  await check();

  const menu = page.getByRole('navigation', { name: 'Main navigation' });
  await menu.getByRole('link', { name: 'Shop coffee' }).click();
  await page.waitForURL(shop + '/coffee/');
  assert.equal(await menu.getByRole('link', { name: 'Shop coffee' }).getAttribute('aria-current'), 'page');
  assert.equal(await menu.locator('[aria-current]').count(), 1);
  const shelf = page.locator('#coffee');
  await shelf.getByRole('button', { name: 'Fruity', exact: true }).click();
  await shelf.getByRole('combobox', { name: 'Sort products' }).selectOption('price-asc');
  await page.waitForURL(shop + '/coffee/?taste=Fruity&sort=price-asc');
  await check();

  const card = shelf.locator('[data-catalogue-id="rocko"]');
  await card.locator('.product-open').click();
  await page.waitForURL(url => url.pathname === '/shop/coffee/p/ethiopia-rocko-mountain-natural/');
  assert.equal(new URL(page.url()).search, '?taste=Fruity&sort=price-asc');
  await page.locator('#retail-product-options').waitFor();
  assert.match(await page.title(), /Rocko Mountain/);
  // The drawing of the coffee's own bag comes from the page's address.
  await page.locator('[data-gallery-main] + [data-norwich-art="rocko"]').waitFor({ state: 'attached' });
  await check();

  // The guide link follows the chosen brew method.
  const brew = page.locator('.retail-product-brew');
  for (const method of ['v60', 'aeropress']) {
    await brew.locator(`[data-brew-method="${method}"]`).click();
    await brew.locator(`a[href="/shop/brewguides/#${method}"]`).waitFor();
  }

  // Newer stock redraws the page and keeps the keyboard where it was.
  const related = page.locator('[data-product-related-section] a').nth(1), kept = await related.getAttribute('href');
  await related.focus();
  await page.evaluate(() => { document.querySelector('[data-product-related-section] a').dataset.before = ''; });
  await context.route('**/api/retail/products', route => route.fulfill({ json: { products: products.map(item => ({ ...item, available: item.id !== 'decaf' })) } }));
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await page.locator('[data-before]').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('href')), kept);

  await page.goBack();
  await page.waitForURL(shop + '/coffee/?taste=Fruity&sort=price-asc');
  await shelf.locator('[data-filter="Fruity"][aria-pressed="true"]').waitFor();
  await page.getByRole('link', { name: 'Search for coffee' }).press('Enter');
  await page.waitForURL(url => url.pathname === '/shop/coffee/' && url.hash === '#search');
  await check();
});

test('buying: quick view, basket, keep shopping and checkout', { timeout: 60000 }, async t => {
  const { context, page, shop, check } = await openShop(t, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await context.route('**/api/retail/orders', route => {
    const body = route.request().postDataJSON(), product = products.find(item => item.id === house.id);
    return route.fulfill({ json: { claimToken: 'c'.repeat(43), order: {
      reference: 'SC-0123ABCD', createdAt: '2026-12-24T05:59:00Z', status: 'placed', paymentMode: 'test', method: body.method, contact: body.contact,
      lines: body.lines.map(line => ({ ...line, unitPrice: line.expectedUnitPrice, product })), pricing: { subtotal: 1050, shipping: 350, total: 1400 },
    } } });
  });
  await page.goto(shop + '/coffee/');
  await page.locator('[data-catalogue-id="house-blend"] .product-quick-view').click();
  const dialog = page.locator('#dialog');
  const details = dialog.locator('[data-product-details]');
  await details.waitFor();
  assert.match(await details.getAttribute('href'), /^\/shop\/coffee\/p\/house-blend\/\?/);
  await dialog.locator('#add-to-bag').click();
  const checkout = dialog.getByRole('link', { name: 'Checkout', exact: true });
  await checkout.waitFor();
  assert.equal(await checkout.getAttribute('href'), '/shop/checkout/?fulfilment=delivery');
  await check();

  // From another page, an empty basket goes to the shelf.
  await page.goto(shop + '/about/');
  await page.evaluate(key => localStorage.removeItem(key), cartKey);
  await page.reload();
  await page.getByRole('button', { name: /^Cart\b/ }).click();
  await dialog.locator('[data-keep-shopping]').click();
  await page.waitForURL(shop + '/coffee/#shelf-title');

  await page.evaluate(([key, line]) => localStorage.setItem(key, JSON.stringify([line])), [cartKey, house]);
  await page.goto(shop + '/checkout/');
  assert.equal(await page.locator('a[href^="/shop/account/?return_to="]').first().getAttribute('href'), '/shop/account/?return_to=%2Fcheckout%2F');
  await page.getByRole('button', { name: 'Fill sample details' }).click();
  await page.getByRole('button', { name: 'Review order' }).click();
  await page.getByRole('button', { name: 'Place test order' }).click();
  await page.locator('[data-order-confirmed]').waitFor();
  assert.equal(page.url(), shop + '/checkout/?order=SC-0123ABCD#' + 'c'.repeat(43));
  assert.ok((await page.content()).includes(shop + '/checkout/?order=SC-0123ABCD#'), 'the tracking link to copy or share');
  await check();
});

test('account: signing in returns to the checkout or account, and links stay under /shop', { timeout: 60000 }, async t => {
  const { context, page, shop, check } = await openShop(t);
  await context.route('**/consumer-auth/login', route => route.fulfill({ json: { signedIn: true } }));
  for (const [query, landing] of [['?mode=login&return_to=%2Fcheckout%2F', '/checkout/'], ['?mode=login', '/account/']]) {
    await page.goto(shop + '/account/' + query);
    const form = page.locator('#account-auth-form');
    await form.getByLabel('Email address', { exact: true }).fill('alice@example.test');
    await form.getByLabel('Password', { exact: true }).fill('sample-password');
    const register = await page.getByRole('link', { name: 'Create an account' }).getAttribute('href');
    assert.ok(register.startsWith('/shop/account/?mode=register'), register);
    await check();
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(shop + landing);
  }
  await page.goto(shop + '/account/?mode=reset#token=' + 'A'.repeat(43));
  await page.getByLabel('New password', { exact: true }).waitFor();
  assert.equal(page.url(), shop + '/account/?mode=reset');
});

test('brew guides: the finder’s guide link closes it there, and page contents still work', { timeout: 60000 }, async t => {
  const { page, shop, check } = await openShop(t);
  await page.goto(shop + '/brewguides/');
  await page.locator('.brew-shortcuts a[href="#v60"]').click();
  await page.waitForURL(shop + '/brewguides/#v60');
  await page.locator('.brew-shortcuts a[href="#v60"][aria-current="location"]').waitFor(); // marked just after the address changes
  await page.locator('[data-find]:visible').first().click();
  const dialog = page.locator('#dialog');
  for (const step of ['brew', 'taste']) { // each is drawn when its coffees are known or the one before is answered
    await dialog.locator(`#finder-form[data-step="${step}"] input[type="radio"]`).first().check({ force: true });
    await dialog.locator(`.finder-actions[data-step="${step}"] [name="finder-next"]`).click();
  }
  await dialog.locator('#finder-result').waitFor();
  const guide = dialog.locator('[data-finder-guide]');
  assert.match(await guide.getAttribute('href'), /^\/shop\/brewguides\/#/);
  await check();
  await guide.click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).pathname, '/shop/brewguides/');
});

test('page transitions know the shop’s pages, and none run for account pages', { timeout: 60000 }, async t => {
  const { context, page, shop } = await openShop(t, { reducedMotion: 'no-preference' });
  await context.addInitScript(() => {
    addEventListener('pagehide', () => { delete window.revealed; });
    addEventListener('pagereveal', ({ viewTransition }) => {
      window.revealed = viewTransition ? viewTransition.ready.then(() => [...viewTransition.types], () => []) : [];
    });
  });
  await page.goto(shop + '/about/');
  // As in consumer-storefront.e2e.test.mjs, a browser may leave a transition out.
  const types = async () => {
    if (!await page.evaluate(() => 'onpagereveal' in window)) return [];
    await page.waitForFunction(() => window.revealed);
    return page.evaluate(() => window.revealed);
  };
  await page.getByRole('link', { name: 'Our locations', exact: true }).press('Enter');
  await page.waitForURL(shop + '/location/');
  const between = await types();
  if (between.length) assert.ok(between.includes('forward') && between.includes('lateral'), String(between));
  await page.getByRole('link', { name: 'My account', exact: true }).press('Enter');
  await page.waitForURL(shop + '/account/');
  assert.deepEqual(await types(), []);
});
