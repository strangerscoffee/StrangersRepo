import assert from 'node:assert/strict';
import { products } from '../public/consumer-preview/assets/products.js';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { startServer } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const host = 'preview.staffstrangerscoffee.com';
const cartKey = 'strangers-coffee-proposal.cart.v1';
let server, browser;
before(async () => {
  server = await startServer({ host, vars: { LEGACY_PREVIEW_HOST: host } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await server?.stop(); });

async function observeStorefrontNavigation(context) {
  await context.addInitScript(() => {
    // A document restored by Browser Back can keep the earlier observation.
    window.addEventListener('pagehide', () => { delete window.storefrontNavigation; });
    window.addEventListener('pagereveal', ({ viewTransition }) => {
      const { motion, scheme } = document.documentElement.dataset;
      window.storefrontNavigation = viewTransition
        ? viewTransition.ready.then(async () => {
          const types = [...viewTransition.types];
          const snapshots = document.getAnimations()
            .map(animation => animation.effect?.pseudoElement)
            .filter(pseudo => pseudo?.startsWith('::view-transition-'));
          await viewTransition.finished;
          return { motion, scheme, types, snapshots };
        }, error => ({ motion, scheme, skipped: error.message }))
        : Promise.resolve({ motion, scheme });
    });
  });
}

async function storefrontNavigation(page) {
  if (!await page.evaluate(() => 'onpagereveal' in window)) return null;
  await page.waitForFunction(() => !!window.storefrontNavigation);
  return page.evaluate(() => window.storefrontNavigation);
}

test('storefront links and Browser Back animate across documents and keep keyboard search focus', async () => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 880 }, reducedMotion: 'no-preference' });
  try {
    // Back can request a fresh document. Buffer the public pages and let the
    // browser wait for the existing dialog near the end of each document.
    const publicPages = new Set(['/about/', '/location/', '/coffee/']);
    await context.route(url => url.origin === server.base && publicPages.has(url.pathname), async route => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      const body = (await response.text()).replace('<head>', '<head>\n<link rel="expect" blocking="render" href="#dialog">');
      return route.fulfill({ response, body });
    });
    await context.route(url => url.origin === server.base && url.pathname === '/api/retail/products',
      route => route.fulfill({ json: { products } }));
    await observeStorefrontNavigation(context);
    const page = await context.newPage();
    await page.goto(server.base + '/about/');
    await page.getByRole('link', { name: 'Our locations', exact: true }).press('Enter');
    await page.waitForURL(server.base + '/location/');
    await page.getByRole('heading', { name: 'Strangers Coffee Shop Locations' }).waitFor();
    const forward = await storefrontNavigation(page);
    if (forward) {
      assert.equal(forward.motion, 'running');
      for (const snapshot of [
        '::view-transition-new(root)',
        '::view-transition-group(storefront-header)',
        '::view-transition-group(storefront-brand)',
      ]) {
        assert.ok(forward.snapshots?.includes(snapshot), `Missing ${snapshot} in ${JSON.stringify(forward)}`);
      }
      assert.ok(forward.types?.includes('forward'), JSON.stringify(forward));
      assert.ok(forward.types?.includes('lateral'), JSON.stringify(forward));
    }

    await page.goBack();
    await page.waitForURL(server.base + '/about/');
    const back = await storefrontNavigation(page);
    if (back) {
      assert.ok(back.snapshots?.includes('::view-transition-new(root)'), JSON.stringify(back));
      assert.ok(back.types?.includes('backward'), JSON.stringify(back));
    }

    await page.getByRole('link', { name: 'Search for coffee' }).press('Enter');
    await page.waitForURL(server.base + '/coffee/#search');
    const search = page.getByRole('searchbox', { name: 'Search coffees' });
    await search.waitFor();
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    const targeted = await storefrontNavigation(page);
    if (targeted) assert.ok(targeted.types?.includes('fragment'), JSON.stringify(targeted));

    await page.getByRole('link', { name: 'My account', exact: true }).press('Enter');
    await page.waitForURL(server.base + '/account/');
    const account = await storefrontNavigation(page);
    if (account) assert.equal(account.snapshots, undefined, 'Account does not join a document transition');
    await page.goBack();
    await page.waitForURL(server.base + '/coffee/#search');
    const fromAccount = await storefrontNavigation(page);
    if (fromAccount) assert.equal(fromAccount.snapshots, undefined, 'Account is not captured when leaving it');
  } finally { await context.close(); }
});

test('a phone can follow another link during the menu-to-page transition', async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, reducedMotion: 'no-preference' });
  try {
    await observeStorefrontNavigation(context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.base + '/about/');
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name: 'Visit us' }).click({ noWaitAfter: true });
    await page.waitForURL(server.base + '/location/', { waitUntil: 'commit' });
    await page.getByRole('link', { name: 'Search for coffee' }).press('Enter', { noWaitAfter: true });
    await page.waitForURL(server.base + '/coffee/#search');
    const search = page.getByRole('searchbox', { name: 'Search coffees' });
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.equal(await page.getByRole('button', { name: 'Menu' }).getAttribute('aria-expanded'), 'false');
    const navigation = await storefrontNavigation(page);
    if (navigation && !navigation.skipped) assert.ok(navigation.types?.includes('fragment'), JSON.stringify(navigation));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('a reveal before the new header is ready falls back without a page error', async () => {
  const context = await browser.newContext({ reducedMotion: 'no-preference' });
  try {
    await context.addInitScript(() => {
      window.addEventListener('pagereveal', ({ viewTransition }) => {
        if (location.pathname !== '/location/' || !viewTransition) return;
        const skip = viewTransition.skipTransition.bind(viewTransition);
        viewTransition.skipTransition = () => {
          window.storefrontSkippedTransition = true;
          skip();
        };
        // Model a streamed response whose header has not arrived at snapshot time.
        const header = document.querySelector('.storefront-header');
        if (header) header.hidden = true;
      });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.base + '/about/');
    await page.getByRole('link', { name: 'Our locations', exact: true }).press('Enter');
    await page.waitForURL(server.base + '/location/');
    await page.getByRole('heading', { name: 'Strangers Coffee Shop Locations' }).waitFor();
    await page.waitForFunction(() => window.storefrontSkippedTransition === true);
    await page.locator('.storefront-header').evaluate(header => { header.hidden = false; });
    await page.getByRole('link', { name: 'Search for coffee' }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('pausing motion before transition readiness keeps the storefront usable without a page error', async () => {
  const context = await browser.newContext({ reducedMotion: 'no-preference' });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.base + '/about/');
    await page.getByRole('switch', { name: 'Dark mode' }).waitFor();
    await page.evaluate(() => {
      // Exercise the real Chromium promise while holding snapshot readiness
      // until the storefront receives the same transition as an arriving page.
      const commit = Promise.withResolvers();
      const viewTransition = document.startViewTransition(() => commit.promise);
      const reveal = new Event('pagereveal');
      Object.defineProperty(reveal, 'viewTransition', { value: viewTransition });
      window.dispatchEvent(reveal);
      window.heldTransition = { commit, viewTransition };
    });
    // The device asks for less motion while the transition is still waiting.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => document.documentElement.dataset.motion === 'paused');
    await page.evaluate(async () => {
      window.heldTransition.commit.resolve();
      await window.heldTransition.viewTransition.finished.catch(() => {});
    });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('pausing motion after the browser abandons a slow transition is not a page error', async () => {
  const context = await browser.newContext({ reducedMotion: 'no-preference' });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.base + '/about/');
    await page.getByRole('switch', { name: 'Dark mode' }).waitFor();
    // Chromium gives up by itself after four seconds, as it can on a slow device. Nothing
    // here handles the transition's promises: that would hide an error the page should prevent.
    await page.evaluate(() => {
      const viewTransition = document.startViewTransition(() => new Promise(() => {}));
      const reveal = new Event('pagereveal');
      Object.defineProperty(reveal, 'viewTransition', { value: viewTransition });
      window.dispatchEvent(reveal);
      return new Promise(resolve => setTimeout(resolve, 4500));
    });
    assert.deepEqual(errors, []);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => document.documentElement.dataset.motion === 'paused');
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve)));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('the mobile announcement fills the top safe area while the menu stays clear of the bottom inset', async () => {
  const context = await browser.newContext({
    viewport: { width: 393, height: 400 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce', colorScheme: 'light',
  });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: 59, topMax: 59, bottom: 34, bottomMax: 34, left: 0, right: 0 },
    });
    await page.goto(server.base + '/about/');
    assert.match(await page.locator('meta[name="viewport"]').getAttribute('content'), /viewport-fit=cover/);
    assert.equal(await page.locator('meta[name="theme-color"][media="(pointer: coarse)"]').getAttribute('content'), '#dcecf5');
    const notice = page.locator('.notice');
    const banner = await notice.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const text = node.querySelector('a').getBoundingClientRect();
      return {
        top: bounds.top,
        bottom: bounds.bottom,
        textTop: text.top,
        textBottom: text.bottom,
        color: getComputedStyle(node).backgroundColor,
        position: getComputedStyle(node).position,
      };
    });
    assert.equal(banner.top, 0);
    assert.ok(banner.textTop >= 59, 'the announcement text clears the safe-area inset');
    assert.ok(Math.abs((banner.textTop - 59) - (banner.bottom - banner.textBottom)) < 1,
      'the announcement is centered beneath the top inset');
    assert.equal(banner.color, 'rgb(220, 236, 245)');
    assert.equal(banner.position, 'sticky');

    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    const menu = page.getByRole('navigation', { name: 'Mobile navigation' });
    await menu.getByRole('link', { name: 'My account' }).scrollIntoViewIfNeeded();
    assert.ok(await menu.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight - 34));
    await page.keyboard.press('Escape');
    await page.evaluate(() => scrollTo(0, 400));
    assert.ok(await notice.evaluate(node => node.getBoundingClientRect().bottom <= 0));
    // Safari fills the notch with the colour of a sticky or fixed box covering this point.
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-storefront-scrolled'));
    const floating = await page.evaluate(() => ({
      top: document.querySelector('.site-header').getBoundingClientRect().top,
      covering: [...document.querySelectorAll('body *')].filter(node => {
        const box = node.getBoundingClientRect();
        return /sticky|fixed/.test(getComputedStyle(node).position) && box.height > 0 && box.top <= 4 && box.bottom >= 4;
      }).map(node => node.className),
    }));
    assert.deepEqual(floating, { top: 59 + 8, covering: [] });

    await page.setViewportSize({ width: 844, height: 390 });
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: 0, bottom: 21, left: 59, right: 59 },
    });
    await page.evaluate(() => scrollTo(0, 0));
    assert.ok(await page.locator('.site-header .brand').evaluate(node => node.getBoundingClientRect().left >= 59));
    await page.getByRole('button', { name: /^Cart\b/ }).click();
    const close = page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true });
    await close.waitFor();
    assert.ok(await close.evaluate(node => node.getBoundingClientRect().right <= innerWidth - 59));
  } finally { await context.close(); }
});

for (const [layout, options] of [
  ['phone', { viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true }],
  ['desktop', { viewport: { width: 1360, height: 880 } }],
]) {
  test(`storefront scheme and motion preferences persist across pages on ${layout}`, async () => {
    const context = await browser.newContext({ ...options, colorScheme: 'light', reducedMotion: 'no-preference' });
    try {
      await observeStorefrontNavigation(context);
      const page = await context.newPage();
      await page.goto(server.base + '/about/');
      const theme = page.getByRole('switch', { name: 'Dark mode' });
      await theme.waitFor();
      const root = page.locator('html');
      assert.equal(await root.getAttribute('data-scheme'), 'light');
      assert.equal(await theme.getAttribute('aria-checked'), 'false');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.dataset.scheme === 'dark');
      assert.equal(await theme.getAttribute('aria-checked'), 'true');
      // The footer has no wordmark, display buttons or small print (the owner's request, 21 Dec 2026).
      assert.equal(await page.locator('.norwich-footer-word, .norwich-footer-bottom, [data-motion-toggle], [data-scheme-reset]').count(), 0);

      await theme.click();
      await page.getByRole('link', { name: /Free UK delivery on orders/ }).press('Enter');
      await page.waitForURL(server.base + '/shipping/');
      await theme.waitFor();
      assert.equal(await root.getAttribute('data-scheme'), 'light', 'the chosen appearance carries to the next page');
      assert.equal(await theme.getAttribute('aria-checked'), 'false');
      assert.equal(await root.getAttribute('data-motion'), 'running');

      await theme.click();
      assert.equal(await root.getAttribute('data-scheme'), 'dark');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.waitForFunction(() => document.documentElement.dataset.motion === 'paused');
      assert.equal(await root.evaluate(html => getComputedStyle(html).scrollBehavior), 'auto');
      await page.getByRole('contentinfo').getByRole('link', { name: 'About', exact: true }).press('Enter');
      await page.waitForURL(server.base + '/about/');
      const reduced = await storefrontNavigation(page);
      if (reduced) {
        assert.equal(reduced.motion, 'paused');
        assert.equal(reduced.scheme, 'dark');
        assert.equal(reduced.snapshots, undefined, 'the device preference suppresses the navigation animation');
      }
    } finally { await context.close(); }
  });

}

test('the mobile menu puts shopping first and keeps the finder and page links accessible', async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 330 }, hasTouch: true, reducedMotion: 'reduce' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const page = await context.newPage();
    await page.goto(server.base + '/');
    const toggle = page.getByRole('button', { name: 'Menu', exact: true });
    const menu = page.getByRole('navigation', { name: 'Mobile navigation' });
    for (const control of [
      page.getByRole('link', { name: 'Skip to content' }),
      page.getByRole('link', { name: /Free (UK delivery|shipping) on orders/ }),
      toggle,
      page.getByRole('link', { name: 'Search for coffee' }),
      page.getByRole('banner').getByRole('link', { name: 'Strangers Coffee Company home' }),
      page.getByRole('switch', { name: 'Dark mode' }),
      page.getByRole('button', { name: /^Cart\b/ }),
    ]) {
      await page.keyboard.press('Tab');
      assert.equal(await control.evaluate(node => node === document.activeElement), true);
    }
    await toggle.press('Enter');
    assert.deepEqual(await menu.locator('a, button').allTextContents(), [
      'Shop coffee', 'Find my coffee', 'Brew guides', 'Our story', 'Visit us', 'My account',
    ]);
    await page.keyboard.press('Tab');
    assert.equal(await menu.getByRole('link', { name: 'Shop coffee', exact: true }).evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Tab');
    const finder = menu.getByRole('button', { name: 'Find my coffee' });
    assert.equal(await finder.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Find my coffee' });
    await dialog.waitFor();
    await menu.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await toggle.evaluate(node => node === document.activeElement), true);

    await toggle.click();
    const account = menu.getByRole('link', { name: 'My account' });
    await account.scrollIntoViewIfNeeded();
    assert.ok(await account.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
    await menu.getByRole('link', { name: 'Brew guides' }).click();
    await page.waitForURL('**/brewguides/');
    await toggle.click();
    assert.equal(await menu.getByRole('link', { name: 'Brew guides' }).getAttribute('aria-current'), 'page');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  } finally { await context.close(); }
});

test('the homepage reserves the illustration space and shows its photo if artwork fails', { timeout: 15000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const artworkRequested = Promise.withResolvers();
  const failArtwork = Promise.withResolvers();
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.route('**/norwich-city.js*', async route => {
      artworkRequested.resolve();
      await failArtwork.promise;
      await route.abort();
    });
    const page = await context.newPage();
    await page.goto(server.base + '/', { waitUntil: 'commit' });
    await artworkRequested.promise;
    const hero = page.locator('.home-hero-image');
    const photo = hero.getByAltText('A Strangers flat white in the Norwich sunshine');
    await hero.waitFor();
    const pending = await hero.boundingBox();
    assert.ok(pending?.height > 0);
    assert.equal(await photo.isVisible(), false, 'the photo does not flash while the illustration loads');

    failArtwork.resolve();
    await photo.waitFor();
    await photo.evaluate(node => node.decode());
  } finally {
    failArtwork.resolve();
    await context.close();
  }
});

test('data saving keeps the homepage photo and skips speculative navigation', async () => {
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, reducedMotion: 'no-preference',
  });
  try {
    await context.addInitScript(() => {
      const connection = Object.assign(new EventTarget(), { saveData: true, effectiveType: '4g' });
      Object.defineProperty(navigator, 'connection', { value: connection });
    });
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const page = await context.newPage();
    const requested = [];
    page.on('request', request => requested.push(new URL(request.url()).pathname));
    await page.goto(server.base + '/');
    await page.locator('.home-hero-shop').focus();
    await page.locator('.home-hero-image img').evaluate(image => image.decode());
    assert.equal(await page.locator('html').getAttribute('data-motion'), 'paused');
    assert.equal(await page.locator('script[type="speculationrules"]').count(), 0);
    assert.ok(!requested.some(path => /(?:norwich-city\.js|cup[-.])/.test(path)));
  } finally { await context.close(); }
});

test('cart shipping at £45 and the chosen collection method carry through to checkout', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 740 }, hasTouch: true, reducedMotion: 'reduce' });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.addInitScript(key => {
      localStorage.setItem(key, JSON.stringify(['bom-jesus', 'rocko'].map(id => ({ id, size: '250g', grind: 'Whole bean', qty: 2 }))));
    }, cartKey);
    const page = await context.newPage();
    await page.goto(server.base + '/coffee/');
    await page.getByRole('button', { name: /^Cart\b/ }).click();
    const cart = page.getByRole('dialog', { name: 'Your cart' });
    await cart.waitFor();
    assert.equal(await cart.locator('.grand-total dd').textContent(), '£48.50');
    assert.match(await cart.locator('.shipping-progress').textContent(), /£0\.01 to free UK delivery/);

    await cart.locator('[name="cart-method"][value="collection"]').check();
    assert.equal(await cart.locator('.grand-total dd').textContent(), '£45.00');
    assert.equal(await cart.locator('.shipping-progress').count(), 0);
    await cart.getByRole('link', { name: 'Checkout', exact: true }).click();
    const checkout = page.locator('#retail-checkout');
    const collection = checkout.locator('[name="method"][value="collection"]');
    await collection.waitFor();
    assert.equal(await collection.isChecked(), true);
    assert.equal(await checkout.getByLabel('Street address').isVisible(), false);

    await checkout.locator('[name="method"][value="delivery"]').check();
    assert.equal(await checkout.locator('[data-fulfilment-rate="delivery"]').textContent(), '£3.50');
    assert.match(await checkout.locator('.fulfilment-estimate').textContent(), /2–3 working days from dispatch/);
    assert.equal(await checkout.locator('.grand-total dd').textContent(), '£48.50');
    assert.equal(await checkout.getByLabel('Street address').isVisible(), true);
  } finally { await context.close(); }
});

test('the empty cart opens the finder and Escape returns to the cart button', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 740 }, hasTouch: true, reducedMotion: 'reduce' });
  try {
    let requests = 0;
    await context.route('**/api/retail/products', route => {
      requests++;
      return route.fulfill({ json: { products } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/about/');
    const openCart = page.getByRole('button', { name: /^Cart\b/ });
    await openCart.press('Enter');
    const cart = page.getByRole('dialog', { name: 'Your cart' });
    await cart.getByRole('heading', { name: 'Your cart is empty.' }).waitFor();
    assert.equal(requests, 0, 'opening an empty cart needs no stock request');
    await cart.getByRole('button', { name: 'Find my coffee' }).press('Enter', { timeout: 4000 });
    const finder = page.getByRole('dialog', { name: 'Find my coffee' });
    await finder.waitFor();
    assert.equal(requests, 1);
    await page.keyboard.press('Escape');
    await finder.waitFor({ state: 'hidden' });
    assert.equal(await openCart.evaluate(node => node === document.activeElement), true);
  } finally { await context.close(); }
});

test('mobile checkout keeps the collection date, order summary and review inside the safe area', async () => {
  const context = await browser.newContext({
    viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
  });
  try {
    const today = '2026-12-01';
    const collectionDate = '2026-12-02';
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.route('**/api/retail/collection*', route => route.fulfill({ json: {
      today, date: new URL(route.request().url()).searchParams.get('date') || today,
      cafes: [{ id: 'dove-street', status: 'open', opens: '09:00', closes: '16:00', version: 1 }],
    } }));
    await context.addInitScript(key => {
      localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }]));
    }, cartKey);

    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: 59, topMax: 59, bottom: 34, bottomMax: 34, left: 0, right: 0 },
    });
    await page.goto(server.base + '/checkout/?fulfilment=collection');
    const date = page.getByLabel('Collection date');
    await date.waitFor();
    assert.equal(await date.getAttribute('type'), 'date');
    assert.equal(await date.evaluate(node => {
      const control = node.getBoundingClientRect();
      const card = node.closest('fieldset').getBoundingClientRect();
      return control.left > card.left && control.right < card.right && getComputedStyle(node).appearance === 'none';
    }), true);
    await date.fill(collectionDate);
    await page.getByText(/^Wednesday, 2 December 2026/).waitFor();

    const summary = page.getByRole('button', { name: /^Order summary/ });
    assert.equal(await summary.locator('svg').getAttribute('aria-hidden'), 'true');
    assert.equal(await summary.evaluate(node => {
      const price = document.createRange();
      price.selectNode(node.querySelector('strong').firstChild);
      const amount = price.getBoundingClientRect();
      const arrow = node.querySelector('svg').getBoundingClientRect();
      return Math.abs(amount.top + amount.height / 2 - arrow.top - arrow.height / 2) < 1;
    }), true);
    await summary.click();
    assert.equal(await summary.getAttribute('aria-expanded'), 'true');
    await page.locator('#retail-checkout-summary-body').waitFor();
    const summaryRegion = page.getByRole('region', { name: 'Order summary', exact: true });
    assert.equal(await summaryRegion.getByText('House Blend', { exact: true }).isVisible(), true);

    await page.getByRole('button', { name: 'Fill sample details' }).click();
    assert.equal(await page.getByLabel('Full name').evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return node === document.activeElement && bounds.top >= 0 && bounds.bottom <= innerHeight;
    }), true);
    const partiallyScrolled = () => page.evaluate(() => scrollTo({ top: 90, behavior: 'instant' }));
    await partiallyScrolled();
    assert.equal(await page.evaluate(() => scrollY), 90);
    await page.getByRole('button', { name: 'Review order' }).evaluate(button => button.click());
    const review = page.getByRole('heading', { name: 'Review your order' });
    await review.waitFor();
    assert.equal(await review.evaluate(node => node === document.activeElement && scrollY === 0), true);
    assert.ok(await page.locator('.notice a').evaluate(node => node.getBoundingClientRect().top >= 59));
    assert.equal(await summary.getAttribute('aria-expanded'), 'true');
    await page.getByText(/^Wednesday, 2 December 2026/).waitFor();

    await partiallyScrolled();
    await page.getByRole('button', { name: 'Edit details' }).evaluate(button => button.click());
    const details = page.getByRole('heading', { name: 'Delivery and contact' });
    await details.waitFor();
    assert.equal(await details.evaluate(node => node === document.activeElement && scrollY === 0), true);
    assert.equal(await date.inputValue(), collectionDate);

    await context.route('**/api/retail/orders', route => route.fulfill({ json: {
      order: { ...checkoutOrder, method: 'collection', cafe: 'dove-street', collectionDate },
    } }));
    await page.getByRole('button', { name: 'Review order' }).click();
    await partiallyScrolled();
    await page.getByRole('button', { name: 'Place test order' }).evaluate(button => button.click());
    const confirmation = page.locator('[data-order-confirmed]');
    await confirmation.waitFor();
    assert.equal(await confirmation.evaluate(node => node === document.activeElement && scrollY === 0), true);
  } finally { await context.close(); }
});

test('checkout re-reviews basket and stock changes but places an unchanged reviewed basket once', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    const line = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
    let available = true;
    await context.route('**/api/retail/products', route => route.fulfill({ json: {
      products: products.map(item => item.id === line.id ? { ...item, available } : item),
    } }));
    const submitted = [];
    await context.route('**/api/retail/orders', route => {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({ json: { order: checkoutOrder } });
    });
    await context.addInitScript(({ key, line }) => localStorage.setItem(key, JSON.stringify([line])), { key: cartKey, line });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    const review = page.getByRole('button', { name: 'Review order' });
    const place = page.getByRole('button', { name: 'Place test order' });
    await review.click();
    await page.evaluate(({ key, line }) => localStorage.setItem(key, JSON.stringify([{ ...line, qty: 2 }])), { key: cartKey, line });
    await place.click();
    await page.getByText('Your cart changed. Review your order again.').waitFor();
    assert.equal(submitted.length, 0);
    const refreshAfterRestore = () => page.evaluate(() => new Promise(resolve => {
      document.addEventListener('retail-catalogue-updated', resolve, { once: true });
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    }));
    await review.click();
    available = false;
    await refreshAfterRestore();
    await place.click();
    await page.getByText('A coffee in your cart is unavailable. Remove it before continuing.').waitFor();
    assert.equal(submitted.length, 0);
    assert.equal(await review.isDisabled(), true);
    available = true;
    await refreshAfterRestore();
    await review.click();
    await place.click();
    await page.locator('[data-order-confirmed]').waitFor();
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].lines, [{ ...line, qty: 2, expectedUnitPrice: products.find(item => item.id === line.id).prices[line.size] }]);
  } finally { await context.close(); }
});

for (const { name, method, nextWeight, shipping, nextShipping } of [
  { name: 're-reviews a changed delivery total', method: 'delivery', nextWeight: 500, shipping: 300, nextShipping: 350 },
  { name: 'accepts an unchanged delivery total', method: 'delivery', nextWeight: 300, shipping: 300, nextShipping: 300 },
  { name: 'accepts an unchanged collection total', method: 'collection', nextWeight: 500, shipping: 0, nextShipping: 0 },
]) test(`checkout ${name} after a catalogue weight change`, { timeout: 30000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    const line = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
    let weight = 250, submitted = 0;
    await context.route('**/api/retail/products', route => route.fulfill({ json: {
      products: products.map(item => item.id === line.id ? { ...item, shippingWeightGrams: weight } : item),
    } }));
    if (method === 'collection') {
      await context.route('**/api/retail/collection*', route => route.fulfill({ json: {
        today: '2026-12-01', date: new URL(route.request().url()).searchParams.get('date') || '2026-12-01',
        cafes: [{ id: 'dove-street', status: 'open', opens: '09:00', closes: '16:00', version: 1 }],
      } }));
    }
    await context.route('**/api/retail/orders', route => {
      ++submitted;
      return route.fulfill({ json: { order: checkoutOrder } });
    });
    await context.addInitScript(({ key, line }) => localStorage.setItem(key, JSON.stringify([line])), { key: cartKey, line });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/?fulfilment=' + method);
    await page.getByRole('button', { name: 'Fill sample details' }).click();
    const review = page.getByRole('button', { name: 'Review order' });
    const place = page.getByRole('button', { name: 'Place test order' });
    const total = page.locator('#retail-checkout .grand-total dd');
    const subtotal = products.find(item => item.id === line.id).prices[line.size];
    const totalWithShipping = shipping => '£' + ((subtotal + shipping) / 100).toFixed(2);
    await review.click();
    assert.equal(await total.textContent(), totalWithShipping(shipping));
    weight = nextWeight;
    await page.evaluate(() => new Promise(resolve => {
      document.addEventListener('retail-catalogue-updated', resolve, { once: true });
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    }));
    await place.click();
    if (shipping !== nextShipping) {
      await page.getByText('Delivery costs changed. Review your order again.').or(page.locator('[data-order-confirmed]')).waitFor();
      assert.equal(submitted, 0, 'the earlier delivery total must not be submitted');
      assert.equal(await total.textContent(), totalWithShipping(nextShipping));
      await review.click();
      assert.equal(await total.textContent(), totalWithShipping(nextShipping));
      await place.click();
    }
    await page.locator('[data-order-confirmed]').waitFor();
    assert.equal(submitted, 1);
  } finally { await context.close(); }
});

test('retail stock loads only when needed and cart edits preserve changes from a stale view', { timeout: 60000 }, async () => {
  const context = await browser.newContext();
  try {
    let stockRequests = 0;
    await context.route('**/api/retail/products', route => {
      stockRequests++;
      return route.fulfill(stockRequests === 1 ? { status: 503, json: {} } : { json: { products: products.map(item => ({ ...item, available: item.id !== 'christmas-blend' })) } });
    });
    const page = await context.newPage(), other = await context.newPage();
    const accountRequests = [];
    page.on('request', request => {
      if (/\/assets\/account(?:-page)?\.js$/.test(new URL(request.url()).pathname)) accountRequests.push(request.url());
    });
    await page.goto(server.base + '/about/');
    assert.equal(stockRequests, 0);
    await page.goto(server.base + '/coffee/');
    await page.getByRole('button', { name: 'Try again', exact: true }).waitFor();
    assert.equal(await page.locator('[data-product="christmas-blend"]').count(), 0);
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await page.locator('.product', { has: page.getByRole('heading', { name: 'Christmas Blend', exact: true }) })
      .getByText('Unavailable', { exact: true }).waitFor();
    assert.equal(stockRequests, 2);
    assert.deepEqual(accountRequests, [], 'public information and shopping pages do not load account management');
    await other.goto(server.base + '/about/');

    const line = (id, qty) => ({ id, size: '250g', grind: 'Whole bean', qty });
    const house = line('house-blend', 1), roasters = line('roasters-blend', 1), rocko = line('rocko', 1);
    const write = (tab, lines) => tab.evaluate(([key, basket]) => localStorage.setItem(key, JSON.stringify(basket)), [cartKey, lines]);
    const read = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey);
    await write(other, [house]);
    await page.waitForFunction(() => document.querySelector('#bag-count').textContent === '1');
    await page.locator('[data-bag]').first().click();
    await write(page, [roasters, { ...house, qty: 3 }]);
    await page.getByRole('button', { name: /Increase quantity for House Blend/ }).click();
    assert.deepEqual(await read(), [roasters, { ...house, qty: 4 }]);

    await write(page, [rocko, roasters, { ...house, qty: 4 }]);
    await page.getByRole('button', { name: /Remove House Blend/ }).click();
    assert.deepEqual(await read(), [rocko, roasters]);
    await write(other, [house, roasters]);
    await page.getByRole('button', { name: /Remove House Blend/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Remove .*Rocko/ }).count(), 0);
  } finally {
    await context.close();
  }
});

for (const [layout, viewport] of [['phone', { width: 393, height: 760 }], ['desktop', { width: 1440, height: 900 }]]) {
  test(`retail cart edits stay immediate while stock retries keep keyboard focus on ${layout}`, { timeout: 30000 }, async () => {
    const context = await browser.newContext({ viewport, hasTouch: layout === 'phone', reducedMotion: 'reduce' });
    const firstCheck = Promise.withResolvers();
    try {
      let requests = 0;
      await context.route('**/api/retail/products', async route => {
        if (++requests === 1) await firstCheck.promise;
        await route.fulfill(requests < 3 ? { status: 503, json: {} } : { json: { products } });
      });
      await context.addInitScript(key => localStorage.setItem(key, JSON.stringify([
        { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 },
      ])), cartKey);
      const page = await context.newPage();
      await page.goto(server.base + '/about/');
      const opener = page.getByRole('button', { name: /^Cart\b/ });
      await opener.press('Enter');
      const stock = page.getByRole('dialog', { name: 'Your cart' });
      const increase = stock.getByRole('button', { name: /Increase quantity for House Blend/ });
      await increase.press('Enter');
      assert.equal(await stock.locator('.qty output').textContent(), '2', 'quantity changes before stock answers');
      assert.equal(await stock.getByRole('link', { name: 'Checkout' }).count(), 0);
      firstCheck.resolve();
      const retry = stock.getByRole('button', { name: 'Try again', exact: true });
      await retry.waitFor();
      await retry.focus();
      assert.equal(await retry.evaluate(node => node === document.activeElement), true);
      const refused = page.waitForResponse(response => response.url().endsWith('/api/retail/products') && response.status() === 503);
      await page.keyboard.press('Enter');
      await refused;
      await stock.getByText('We couldn’t check coffee availability.', { exact: true }).waitFor();
      await retry.waitFor();
      if (process.env.RETAIL_STOCK_RETRY_EVIDENCE) {
        await page.screenshot({ path: `${process.env.RETAIL_STOCK_RETRY_EVIDENCE}/${layout}.png`, animations: 'disabled' });
      }
      assert.equal(await retry.evaluate(node => node === document.activeElement), true, 'focus stays on Try again after refusal');
      assert.ok(await retry.evaluate(node => {
        const box = node.getBoundingClientRect(), bounds = node.closest('.panel-body').getBoundingClientRect();
        const style = getComputedStyle(node);
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        return node.matches(':focus-visible') && style.outlineStyle !== 'none' && ring > 0 &&
          box.left - ring >= bounds.left && box.right + ring <= bounds.right &&
          box.top - ring >= bounds.top && box.bottom + ring <= bounds.bottom;
      }), 'the retry focus ring stays inside the drawer');
      await page.keyboard.press('Enter');
      await stock.getByRole('link', { name: 'Checkout', exact: true }).waitFor();
      assert.equal(await stock.locator('.qty output').textContent(), '2');
      assert.equal(requests, 3);
      await page.keyboard.press('Escape');
      await stock.waitFor({ state: 'hidden' });
      assert.equal(await opener.evaluate(node => node === document.activeElement), true);
    } finally { firstCheck.resolve(); await context.close(); }
  });
}

for (const [layout, viewport] of [['phone', { width: 393, height: 760 }], ['desktop', { width: 1440, height: 900 }]]) {
  test(`retail finder keeps caffeine selected before a taste when going back on ${layout}`, { timeout: 30000 }, async () => {
    const phone = layout === 'phone';
    const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce' });
    try {
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
      const page = await context.newPage();
      await page.goto(server.base + '/about/');
      const menu = page.getByRole('button', { name: 'Menu', exact: true });
      if (phone) await menu.press('Enter');
      const navigation = page.getByRole('navigation', { name: phone ? 'Mobile navigation' : 'Main navigation' });
      const opener = navigation.getByRole('button', { name: 'Find my coffee', exact: true });
      await opener.press('Enter');

      const finder = page.getByRole('dialog', { name: 'Find my coffee' });
      const brew = finder.getByRole('heading', { name: 'How do you brew?' });
      const taste = finder.getByRole('heading', { name: 'What flavours do you enjoy?' });
      const filter = finder.getByRole('radio', { name: 'Filter Pour-over or drip' });
      const next = finder.getByRole('button', { name: 'Continue to taste' });
      const submit = finder.getByRole('button', { name: 'Find my match' });
      const decaf = finder.getByRole('radio', { name: 'Decaf', exact: true });
      const chocolate = finder.getByRole('radio', { name: 'Chocolate & nuts Rounded and familiar' });
      const focused = locator => locator.evaluate(node => node === document.activeElement);

      assert.equal(await focused(brew), true);
      await filter.press('Space');
      await next.press('Enter');
      assert.equal(await focused(taste), true);
      await decaf.press('Space');
      assert.ok(await decaf.isChecked());
      assert.ok(await submit.isDisabled());
      await finder.getByRole('button', { name: 'Back', exact: true }).press('Enter');
      assert.equal(await focused(brew), true);
      assert.ok(await filter.isChecked());
      await next.press('Enter');
      assert.equal(await focused(taste), true);
      assert.ok(await submit.isDisabled(), 'caffeine alone cannot submit the taste step');
      assert.ok(await decaf.isChecked(), 'caffeine selection survives the return to Brew');

      await chocolate.press('Space');
      await submit.press('Enter');
      const match = finder.getByRole('heading', { name: 'Your coffee match' });
      assert.equal(await focused(match), true);
      assert.equal(await finder.locator('[data-finder-answer="caffeine"]').textContent(), 'Decaf');
      const add = finder.getByRole('button', { name: /^Add 250 g/ });
      await add.press('Enter');
      const cart = page.getByRole('dialog', { name: 'Your cart' });
      await cart.getByText(/added to your cart/).waitFor();
      await page.keyboard.press('Escape');
      await cart.waitFor({ state: 'hidden' });
      assert.equal(await focused(phone ? menu : opener), true);
    } finally { await context.close(); }
  });
}

for (const scenario of ['price change', 'sold out', 'background price change']) {
  test(`retail finder reviews restored stock after ${scenario}`, { timeout: 30000 }, async () => {
    const viewport = scenario === 'sold out' ? { width: 393, height: 760 } : { width: 1440, height: 900 };
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
    let release;
    const refresh = new Promise(resolve => { release = resolve; });
    try {
      const coffee = products.find(product => product.id === 'decaf');
      const initial = { ...coffee, prices: { '250g': 1500 }, available: true };
      const revised = { ...initial, prices: { '250g': 1800 }, available: scenario !== 'sold out' };
      let requests = 0;
      await context.route('**/api/retail/products', async route => {
        if (++requests === 1) return route.fulfill({ json: { products: [initial] } });
        await refresh;
        return route.fulfill({ json: { products: [revised] } }).catch(() => {});
      });

      const page = await context.newPage();
      await page.goto(server.base + '/about/');
      if (viewport.width < 960) await page.getByRole('button', { name: 'Menu', exact: true }).press('Enter');
      await page.getByRole('navigation', { name: viewport.width < 960 ? 'Mobile navigation' : 'Main navigation' })
        .getByRole('button', { name: 'Find my coffee', exact: true }).press('Enter');
      const finder = page.getByRole('dialog', { name: 'Find my coffee' });
      await finder.getByRole('radio', { name: /^Filter/ }).press('Space');
      await finder.getByRole('button', { name: 'Continue to taste' }).press('Enter');
      await finder.getByRole('radio', { name: /^Chocolate & nuts/ }).press('Space');
      await finder.getByRole('radio', { name: 'Decaf', exact: true }).press('Space');
      await finder.getByRole('button', { name: 'Find my match' }).press('Enter');

      const readCart = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '[]'), cartKey);
      const oldAdd = finder.getByRole('button', { name: 'Add 250 g · £15.00', exact: true });
      const newAdd = finder.getByRole('button', { name: 'Add 250 g · £18.00', exact: true });
      await oldAdd.focus();
      const started = page.waitForRequest(request => request.url().endsWith('/api/retail/products'));
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await started;
      if (scenario !== 'background price change') {
        await oldAdd.press('Enter');
        assert.deepEqual(await readCart(), [], 'an unchecked result cannot add a cart line');
        const checking = page.getByRole('dialog', { name: 'Coffee availability' });
        await checking.getByRole('status').getByText('Checking coffee availability…').waitFor();
      }
      release();
      const focusTarget = scenario === 'background price change' ? newAdd : finder.getByRole('heading', { name: 'Your coffee match' });
      await focusTarget.waitFor();
      assert.equal(await focusTarget.evaluate(node => node === document.activeElement), true);
      assert.deepEqual(await readCart(), [], 'refresh does not automatically add at the new price');
      assert.equal(await oldAdd.count(), 0);

      if (scenario === 'sold out') {
        await finder.getByText(/There isn’t an available coffee/).waitFor();
      } else {
        await newAdd.press('Enter');
        await page.getByRole('dialog', { name: 'Your cart' }).getByText(/added to your cart/).waitFor();
        assert.deepEqual(await readCart(), [{ id: 'decaf', size: '250g', grind: 'Filter / Medium', qty: 1 }]);
      }
      assert.equal(requests, 2);
    } finally {
      release();
      await context.close();
    }
  });
}

for (const [layout, viewport] of [['phone', { width: 393, height: 760 }], ['desktop', { width: 1440, height: 900 }]]) {
  test(`Browser Back restores a finder match with current prices and product focus on ${layout}`, { timeout: 30000 }, async () => {
    const phone = layout === 'phone';
    const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce' });
    try {
      const coffee = products.find(product => product.id === 'decaf');
      let price = 1500;
      let refuse = false;
      await context.route('**/api/retail/products', route => route.fulfill(refuse
        ? { status: 503, json: {} }
        : { json: { products: [{ ...coffee, prices: { '250g': price }, available: true }] } }));
      const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
      await context.route('**/coffee/p/**', route => route.fulfill({ contentType: 'text/html', body: template }));

      const page = await context.newPage();
      await page.goto(server.base + '/about/');
      const menu = page.getByRole('button', { name: 'Menu', exact: true });
      if (phone) await menu.press('Enter');
      const opener = page.getByRole('navigation', { name: phone ? 'Mobile navigation' : 'Main navigation' })
        .getByRole('button', { name: 'Find my coffee', exact: true });
      await opener.press('Enter');
      const finder = page.getByRole('dialog', { name: 'Find my coffee' });
      await finder.getByRole('radio', { name: /^Filter/ }).press('Space');
      await finder.getByRole('button', { name: 'Continue to taste' }).press('Enter');
      await finder.getByRole('radio', { name: /^Chocolate & nuts/ }).press('Space');
      await finder.getByRole('radio', { name: 'Decaf', exact: true }).press('Space');
      await finder.getByRole('button', { name: 'Find my match' }).press('Enter');

      const details = finder.getByRole('link', { name: 'Coffee details', exact: true });
      const productUrl = new URL(await details.getAttribute('href'), server.base);
      const visitProduct = async () => {
        await details.press('Enter');
        await page.waitForURL(productUrl.href);
        const grind = page.locator('#retail-product-options [name=grind]');
        await grind.waitFor();
        assert.equal(await grind.inputValue(), 'Filter / Medium');
      };
      await visitProduct();
      price = 1800;
      refuse = true;
      await page.goBack();
      assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation')[0].type), 'back_forward');
      const stock = page.getByRole('dialog', { name: 'Coffee availability' });
      await stock.getByText('We couldn’t check coffee availability.').waitFor();
      assert.equal(await finder.count(), 0);

      refuse = false;
      await stock.getByRole('button', { name: 'Try again', exact: true }).press('Enter');
      await finder.getByRole('button', { name: 'Add 250 g · £18.00', exact: true }).waitFor();
      assert.equal(await details.evaluate(node => node === document.activeElement), true);
      assert.equal(await finder.locator('[data-finder-answer="brew"]').textContent(), 'Filter');
      assert.equal(await finder.locator('[data-finder-answer="taste"]').textContent(), 'Chocolate & nuts');
      assert.equal(await finder.locator('[data-finder-answer="caffeine"]').textContent(), 'Decaf');
      assert.equal(await page.evaluate(key => localStorage.getItem(key), cartKey), null);

      await visitProduct();
      price = 2100;
      await page.goBack();
      await finder.getByRole('button', { name: 'Add 250 g · £21.00', exact: true }).waitFor();
      assert.equal(await details.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Escape');
      assert.equal(await finder.count(), 0);
      assert.equal(await (phone ? menu : opener).evaluate(node => node === document.activeElement), true);
      await page.goForward();
      await page.goBack();
      assert.equal(await finder.count(), 0, 'dismissal leaves the originating history entry closed');
      await page.reload();
      assert.equal(await finder.count(), 0, 'ordinary reload leaves the finder closed');
      await page.goto(productUrl.href);
      await page.goto(server.base + '/about/');
      assert.equal(await finder.count(), 0, 'a manual revisit leaves the finder closed');
    } finally { await context.close(); }
  });
}

test('a failed finder Back refresh cannot reuse the restored document’s older stock seed', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  try {
    const coffee = { ...products.find(product => product.id === 'decaf'), available: true };
    let refuse = false;
    await context.route('**/api/retail/products', route => route.fulfill(refuse
      ? { status: 503, json: {} } : { json: { products: [coffee] } }));
    // Use the same JSON seed as a server-rendered storefront document for the
    // page loaded by Back, where a forced refresh must supersede this data.
    await context.route('**/about/', async route => {
      if (!refuse) return route.continue();
      const response = await route.fetch();
      const body = (await response.text()).replace('</head>', `<script id="retail-catalogue" type="application/json">${JSON.stringify({ products: [coffee] })}</script></head>`);
      return route.fulfill({ response, body });
    });
    const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
    await context.route('**/coffee/p/**', route => route.fulfill({ contentType: 'text/html', body: template }));

    const page = await context.newPage();
    await page.goto(server.base + '/about/');
    const opener = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Find my coffee', exact: true });
    await opener.press('Enter');
    const finder = page.getByRole('dialog', { name: 'Find my coffee' });
    await finder.getByRole('radio', { name: /^Filter/ }).press('Space');
    await finder.getByRole('button', { name: 'Continue to taste' }).press('Enter');
    await finder.getByRole('radio', { name: /^Chocolate & nuts/ }).press('Space');
    await finder.getByRole('radio', { name: 'Decaf', exact: true }).press('Space');
    await finder.getByRole('button', { name: 'Find my match' }).press('Enter');
    await finder.getByRole('link', { name: 'Coffee details', exact: true }).press('Enter');
    await page.locator('#retail-product-options').waitFor();
    refuse = true;
    await page.goBack();
    const stock = page.getByRole('dialog', { name: 'Coffee availability' });
    await stock.getByText('We couldn’t check coffee availability.').waitFor();
    await page.keyboard.press('Escape');
    await opener.press('Enter');
    const retry = stock.getByRole('button', { name: 'Try again', exact: true });
    await retry.or(finder.getByRole('heading', { name: 'How do you brew?' })).waitFor();
    assert.equal(await finder.count(), 0, 'the old seed cannot reopen the finder after a failed live check');
    assert.equal(await retry.isVisible(), true);
  } finally { await context.close(); }
});

test('retail finder stock retry stays cancellable and ignores duplicate activation while waiting', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  let settle;
  const delayed = new Promise(resolve => { settle = resolve; });
  try {
    let requests = 0;
    await context.route('**/api/retail/products', async route => {
      if (++requests === 1) return route.fulfill({ status: 503, json: {} });
      await delayed;
      return route.fulfill({ json: { products } }).catch(() => {});
    });
    await context.addInitScript(key => localStorage.setItem(key, JSON.stringify([
      { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 },
    ])), cartKey);
    const page = await context.newPage();
    await page.goto(server.base + '/about/');
    const opener = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Find my coffee', exact: true });
    await opener.press('Enter');
    const stock = page.getByRole('dialog', { name: 'Coffee availability' });
    const retry = stock.getByRole('button', { name: 'Try again', exact: true });
    await retry.waitFor();
    await page.keyboard.press('Tab');
    const started = page.waitForRequest(request => request.url().endsWith('/api/retail/products'));
    await page.keyboard.press('Enter');
    await started;
    assert.equal(await retry.getAttribute('aria-disabled', { timeout: 2000 }), 'true');
    assert.equal(await retry.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    assert.equal(requests, 2);
    await page.keyboard.press('Escape');
    await stock.waitFor({ state: 'hidden' });
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);
    const cart = page.getByRole('button', { name: /^Cart\b/ });
    await cart.press('Enter');
    const current = page.getByRole('dialog', { name: 'Your cart' });
    const checkout = current.getByRole('link', { name: 'Checkout', exact: true });
    await current.getByText('Checking current prices and availability…', { exact: true }).waitFor();
    assert.equal(await checkout.count(), 0);
    assert.equal(await stock.count(), 0);
    const finished = page.waitForResponse(response => response.url().endsWith('/api/retail/products') && response.ok());
    settle();
    await finished;
    await checkout.waitFor();
    assert.equal(await current.getByRole('button', { name: 'Close' }).evaluate(node => node === document.activeElement), true);
    assert.equal(await page.getByRole('dialog', { name: 'Find my coffee' }).count(), 0);
    assert.equal(requests, 2);
  } finally { settle(); await context.close(); }
});

test('the mobile coffee catalogue sorts by the cheapest bag and restores filters after viewing coffee', { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, hasTouch: true, reducedMotion: 'no-preference' });
  const releaseProductModule = Promise.withResolvers();
  try {
    await observeStorefrontNavigation(context);
    const coffee = id => products.find(product => product.id === id);
    const rows = [
      { ...coffee('rocko'), notes: ['Café', 'Blueberry'], prices: { '250g': 1600, '500g': 1100, '1kg': 3000 }, available: true },
      { ...coffee('anserma'), available: false },
      { ...coffee('bom-jesus'), available: true },
    ];
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products: rows } }));
    // In this browser fixture the catalogue is stubbed, so serve the same document
    // the Worker normally resolves after its server-side catalogue check.
    const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
    await context.route('**/coffee/p/ethiopia-rocko-mountain-natural/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: template,
    }));
    await context.route(/\/product-page\.js(?:\?.*)?$/, async route => {
      await releaseProductModule.promise;
      await route.continue();
    });
    const page = await context.newPage();
    await page.goto(server.base + '/coffee/');
    const shelf = page.locator('#coffee');
    const status = shelf.locator('#shelf-status');
    const search = shelf.getByRole('searchbox', { name: 'Search coffees' });
    const stock = shelf.getByRole('checkbox', { name: 'In stock only' });
    const sort = shelf.getByRole('combobox', { name: 'Sort products' });
    const fruity = shelf.getByRole('button', { name: 'Fruity', exact: true });
    const rocko = shelf.locator('[data-catalogue-id="rocko"]');
    await status.getByText('3 coffees').waitFor();
    assert.match(await rocko.locator('.product-from').textContent(), /From £11\.00 · 500 g/);

    await sort.selectOption('price-asc');
    assert.deepEqual(await shelf.locator('[data-catalogue-id]').evaluateAll(cards => cards.map(card => card.dataset.catalogueId)),
      ['bom-jesus', 'rocko', 'anserma']);

    await fruity.click();
    assert.equal(await status.textContent(), '2 coffees');
    await shelf.getByText('Unavailable', { exact: true }).waitFor();
    await stock.check();
    await search.fill('blueberry cafe');
    assert.equal(await status.textContent(), '1 coffee');
    await shelf.getByRole('button', { name: 'Clear search', exact: true }).press('Enter', { timeout: 4000 });
    assert.equal(await search.inputValue(), '');
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.equal(await fruity.getAttribute('aria-pressed'), 'true');
    assert.equal(await stock.isChecked(), true);
    assert.equal(await sort.inputValue(), 'price-asc');
    await search.fill('blueberry, café');
    assert.equal(await status.textContent(), '1 coffee');
    await rocko.getByRole('link').click();
    await page.waitForURL(/\/coffee\/p\/ethiopia-rocko-mountain-natural\//);
    const product = page.locator('[data-retail-product]');
    const form = product.locator('#retail-product-options');
    const forward = await storefrontNavigation(page);
    if (forward) {
      assert.ok(forward.snapshots?.includes('::view-transition-new(root)'), JSON.stringify(forward));
      assert.ok(forward.types?.includes('detail'), JSON.stringify(forward));
      assert.equal(await form.count(), 0, 'A delayed gallery and form do not hold the native transition');
    }
    releaseProductModule.resolve();
    await form.waitFor();
    if (forward) await product.locator('.retail-product-intro[data-storefront-hydrated]').waitFor();
    await form.locator('input[name="size"][value="500g"]').check();
    await form.getByLabel('Grind').selectOption('Filter / Medium');
    assert.equal(await form.locator('[data-product-total]').textContent(), '£11.00');
    assert.equal(await form.locator('[data-product-selection]').textContent(), '500 g · Filter / Medium');
    const quantity = form.getByRole('spinbutton', { name: 'Quantity' });
    const increase = form.getByRole('button', { name: 'Increase item count' });
    const decrease = form.getByRole('button', { name: 'Decrease item count' });
    assert.equal(await decrease.isDisabled(), true);
    await increase.press('Enter', { timeout: 4000 });
    assert.equal(await quantity.inputValue(), '2');
    assert.equal(await form.locator('[data-product-total]').textContent(), '£22.00');
    await quantity.fill('98');
    await increase.press('Enter');
    assert.equal(await quantity.inputValue(), '99');
    assert.equal(await increase.isDisabled(), true);
    assert.equal(await increase.evaluate(node => node === document.activeElement), true);
    await quantity.fill('2');
    await decrease.press('Enter');
    assert.equal(await quantity.inputValue(), '1');
    assert.equal(await decrease.isDisabled(), true);
    await form.getByRole('button', { name: 'Add to cart' }).click();
    const cart = page.getByRole('dialog', { name: 'Your cart' });
    await cart.getByText('500 g · Filter / Medium', { exact: true }).waitFor();
    await cart.getByRole('button', { name: 'Close', exact: true }).click();

    await product.getByRole('link', { name: 'Back to results' }).click();
    await rocko.waitFor();
    const back = await storefrontNavigation(page);
    if (back && !back.skipped) {
      assert.ok(back.types?.includes('backward'), JSON.stringify(back));
      assert.ok(back.types?.includes('detail'), JSON.stringify(back));
      assert.ok(back.snapshots?.includes('::view-transition-new(storefront-header)'), JSON.stringify(back));
    }
    assert.equal(await search.inputValue(), 'blueberry, café');
    assert.equal(await sort.inputValue(), 'price-asc');
    assert.equal(await fruity.getAttribute('aria-pressed'), 'true');
    assert.equal(await stock.isChecked(), true);
    assert.equal(await status.textContent(), '1 coffee');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await search.fill('this coffee is outside the range');
    await shelf.getByRole('heading', { name: 'No matching coffees' }).waitFor();
    await shelf.getByRole('button', { name: 'Clear filters' }).click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await stock.isChecked(), false);
    assert.equal(await status.textContent(), '3 coffees');
  } finally { releaseProductModule.resolve(); await context.close(); }
});

async function stubStoredRetailProfile(context, { beforeWrite, loseResponseFor } = {}) {
  const identity = { name: 'Alice', email: 'alice@example.test' };
  const account = {
    identity,
    profileSession: 'a'.repeat(64),
    profile: {
      ...identity, phone: '07700900001', address: '1 Old Road', town: 'Norwich', postcode: 'NR1 1AA',
      method: 'delivery', cafe: 'pottergate',
    },
    orders: [],
  };
  const writes = [];
  let unavailablePage;
  await context.route('**/api/account', async route => {
    const request = route.request();
    if (request.method() === 'GET') {
      if (request.frame().page() === unavailablePage) {
        return route.fulfill({ status: 503, json: { message: 'Your account is temporarily unavailable. Try again.' } });
      }
      return route.fulfill({ json: account });
    }
    if (request.method() !== 'PUT') return route.fulfill({ status: 405, json: { error: 'method_not_allowed' } });
    if (request.headers()['x-retail-profile-session'] !== account.profileSession) {
      return route.fulfill({ status: 409, json: { error: 'account_changed' } });
    }
    const submitted = request.postDataJSON();
    writes.push(submitted);
    const writeNumber = writes.length;
    await beforeWrite?.(writeNumber);
    // The account service replaces the saved profile and supplies defaults for omitted fields.
    const { name = '', phone = '', address = '', town = '', postcode = '', method = 'delivery', cafe = 'dove-street' } = submitted;
    account.profile = { name, email: identity.email, phone, address, town, postcode, method, cafe };
    if (writeNumber === loseResponseFor) return route.abort();
    return route.fulfill({ json: { profile: account.profile } });
  });
  return { account, writes, setUnavailablePage: page => { unavailablePage = page; } };
}

async function openRetailAccountDetails(page, mobile) {
  await page.goto(server.base + '/');
  if (mobile) {
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name: 'My account' }).click();
  } else {
    await page.getByRole('link', { name: 'My account', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Account details' }).click();
  await page.getByLabel('Street address').waitFor();
}

for (const [device, options] of [
  ['phone', { viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true }],
  ['desktop', { viewport: { width: 1440, height: 900 } }],
]) {
  test(`retail account keeps a second tab's details draft and the first tab's saved address on ${device}`, { timeout: 30000 }, async () => {
    const context = await browser.newContext(options);
    try {
      const { account, writes, setUnavailablePage } = await stubStoredRetailProfile(context);
      const first = await context.newPage();
      await openRetailAccountDetails(first, options.isMobile);
      const second = await context.newPage();
      await openRetailAccountDetails(second, options.isMobile);
      let dispatchFocusEvents = false;
      if (!options.isMobile) {
        for (const page of [first, second]) {
          const cdp = await context.newCDPSession(page);
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
        }
        await second.bringToFront();
      }

      const draft = { name: 'Alicia', phone: '07700900002', method: 'collection', cafe: 'all-saints-green' };
      const name = second.getByLabel('Full name');
      const phone = second.getByLabel('Phone number');
      const method = second.getByLabel('Preferred method');
      const cafe = second.getByLabel('Preferred café');
      const address = second.getByLabel('Street address');
      await name.fill(draft.name);
      await phone.fill(draft.phone);
      await method.selectOption(draft.method);
      await cafe.selectOption(draft.cafe);
      if (!options.isMobile) {
        await phone.focus();
        await first.bringToFront();
        assert.equal(await first.evaluate(() => document.hasFocus()), true);
        // Headless Shell keeps both documents focused after bringing the first tab forward.
        dispatchFocusEvents = await second.evaluate(() => document.hasFocus());
        if (dispatchFocusEvents) await second.evaluate(() => window.dispatchEvent(new Event('blur')));
        await address.waitFor({ state: 'hidden' });
      }

      const delivery = { address: '2 Saved Lane', town: 'London', postcode: 'SW1A 1AA' };
      await first.getByLabel('Street address').fill(delivery.address);
      await first.getByLabel('Town or city').fill(delivery.town);
      await first.getByLabel('UK postcode').fill(delivery.postcode);
      await first.getByRole('button', { name: 'Save details' }).click();
      await first.getByText('Account details saved.', { exact: true }).waitFor();
      assert.equal(account.profile.address, delivery.address);

      if (options.isMobile) {
        await second.getByRole('button', { name: 'Orders', exact: true }).click();
        setUnavailablePage(second);
      }
      const verification = second.waitForResponse(response => response.url().endsWith('/api/account') && response.request().method() === 'GET');
      if (options.isMobile) {
        await second.goBack();
      } else {
        await second.bringToFront();
        if (dispatchFocusEvents) await second.evaluate(() => window.dispatchEvent(new Event('focus')));
      }
      assert.equal((await verification).status(), options.isMobile ? 503 : 200);
      if (options.isMobile) {
        const retry = second.getByRole('button', { name: 'Try again', exact: true });
        await retry.waitFor();
        assert.equal(await address.isVisible(), false);
        setUnavailablePage();
        await retry.click();
      }

      await address.waitFor();
      const returnedAddress = await address.inputValue();
      assert.equal(await name.inputValue(), draft.name);
      assert.equal(await phone.inputValue(), draft.phone);
      assert.equal(await method.inputValue(), draft.method);
      assert.equal(await cafe.inputValue(), draft.cafe);
      const phoneFocused = await phone.evaluate(node => node === document.activeElement);
      await second.getByRole('button', { name: 'Save details' }).press('Enter');
      await second.getByText('Account details saved.', { exact: true }).waitFor();
      assert.equal(writes.length, 2);
      assert.deepEqual(account.profile, { ...draft, ...delivery, email: account.identity.email });
      assert.equal(returnedAddress, delivery.address);
      if (!options.isMobile) assert.equal(phoneFocused, true);

      await second.reload();
      await address.waitFor();
      assert.equal(await address.inputValue(), delivery.address);
      assert.equal(await phone.inputValue(), draft.phone);
      assert.equal(await cafe.inputValue(), draft.cafe);
    } finally { await context.close(); }
  });

  const conflictChoice = options.isMobile ? 'keeps the draft' : 'uses the saved address';
  test(`retail account ${conflictChoice} after reviewing overlapping delivery changes on ${device}`, { timeout: 30000 }, async () => {
    const context = await browser.newContext(options);
    try {
      const { account, writes } = await stubStoredRetailProfile(context);
      const original = { ...account.profile };
      const first = await context.newPage();
      await openRetailAccountDetails(first, options.isMobile);
      const second = await context.newPage();
      await openRetailAccountDetails(second, options.isMobile);

      const name = second.getByLabel('Full name');
      const street = second.getByLabel('Street address');
      const town = second.getByLabel('Town or city');
      const postcode = second.getByLabel('UK postcode');
      const draftPostcode = 'NR2 2BB';
      const updatedPostcode = 'NR2 3BB';
      await name.fill('Alicia');
      await postcode.fill(draftPostcode);
      await first.getByLabel('Street address').fill('2 Saved Lane');
      await first.getByLabel('Town or city').fill('London');
      await first.getByLabel('UK postcode').fill('SW1A 1AA');
      await first.getByRole('button', { name: 'Save details' }).click();
      await first.getByText('Account details saved.', { exact: true }).waitFor();

      const confirm = second.getByRole('button', { name: 'Save my changes', exact: true });
      const saved = second.getByText('Account details saved.', { exact: true });
      await second.getByRole('button', { name: 'Save details', exact: true }).press('Enter');
      await confirm.or(saved).waitFor();
      assert.equal(writes.length, 1, 'the save pauses for conflict review');
      assert.equal(await street.inputValue(), original.address);
      assert.equal(await town.inputValue(), original.town);
      assert.equal(await postcode.inputValue(), draftPostcode);
      assert.equal(await name.inputValue(), 'Alicia');
      await second.getByRole('status').filter({ hasText: 'Some details changed in another tab or device.' }).waitFor();
      const useSaved = second.getByRole('button', { name: 'Use saved delivery address', exact: true });
      const comparison = second.getByRole('listitem').filter({ has: useSaved });
      const draftAddress = comparison.getByText('Your changes', { exact: true }).locator('xpath=following-sibling::dd');
      const savedAddress = comparison.getByText('Saved value', { exact: true }).locator('xpath=following-sibling::dd');
      await draftAddress.waitFor();
      await savedAddress.waitFor();
      assert.equal(await draftAddress.textContent(), `${original.address}, ${original.town}, ${draftPostcode}`);
      assert.equal(await savedAddress.textContent(), '2 Saved Lane, London, SW1A 1AA');

      if (options.isMobile) {
        await postcode.fill(updatedPostcode);
        assert.equal(await draftAddress.textContent(), `${original.address}, ${original.town}, ${updatedPostcode}`);
        assert.equal(await savedAddress.textContent(), '2 Saved Lane, London, SW1A 1AA');
        await confirm.press('Enter');
      } else {
        await useSaved.press('Enter');
        assert.equal(await comparison.isVisible(), false);
        assert.equal(await street.inputValue(), '2 Saved Lane');
        assert.equal(await town.inputValue(), 'London');
        assert.equal(await postcode.inputValue(), 'SW1A 1AA');
        assert.equal(await name.inputValue(), 'Alicia');
        assert.equal(await street.evaluate(node => node === document.activeElement), true);
        await second.getByRole('button', { name: 'Save details', exact: true }).press('Enter');
      }
      await saved.waitFor();
      assert.equal(writes.length, 2);
      assert.equal(account.profile.address, options.isMobile ? original.address : '2 Saved Lane');
      assert.equal(account.profile.town, options.isMobile ? original.town : 'London');
      assert.equal(account.profile.postcode, options.isMobile ? updatedPostcode : 'SW1A 1AA');
      assert.equal(account.profile.name, 'Alicia');
    } finally { await context.close(); }
  });

  test(`retail account keeps an unsaved details draft through a failed account check on ${device}`, async () => {
    const context = await browser.newContext(options);
    const saveHeld = Promise.withResolvers();
    const saveArrived = Promise.withResolvers();
    try {
      const account = {
        identity: { email: 'alice@example.test' },
        profileSession: 'a'.repeat(64),
        profile: { name: 'Alice', address: '1 Alice Street' },
        orders: [],
      };
      let failRead = false;
      await context.route('**/api/account', async route => {
        if (route.request().method() === 'PUT') {
          saveArrived.resolve(route.request());
          await saveHeld.promise;
          return route.fulfill({ json: { profile: route.request().postDataJSON() } });
        }
        if (failRead) return route.fulfill({ status: 503, json: { message: 'Your account is temporarily unavailable. Try again.' } });
        return route.fulfill({ json: account });
      });
      const page = await context.newPage();
      await openRetailAccountDetails(page, options.isMobile);

      const address = page.getByLabel('Street address');
      const save = page.getByRole('button', { name: 'Save details' });
      const draft = '3 New Street';
      await address.fill(draft);
      await page.getByRole('button', { name: 'Orders', exact: true }).click();
      failRead = true;
      await page.goBack();
      const retry = page.getByRole('button', { name: 'Try again', exact: true });
      await retry.waitFor();
      assert.equal(await page.getByRole('heading', { name: 'Welcome back, Alice.' }).isVisible(), false);
      assert.equal(await address.isVisible(), false);

      await retry.focus();
      const failedRetry = page.waitForResponse(response => response.url().endsWith('/api/account') && response.status() === 503);
      await page.keyboard.press('Enter');
      await failedRetry;
      await page.getByText('Your account is temporarily unavailable. Try again.').waitFor();
      assert.equal(await retry.evaluate(node => node === document.activeElement), true);

      failRead = false;
      await page.keyboard.press('Enter');
      await save.waitFor();
      assert.equal(await page.getByRole('heading', { name: 'Saved details' }).evaluate(node => node === document.activeElement), true);
      assert.equal(await address.inputValue(), draft);
      await save.click();
      const request = await saveArrived.promise;
      assert.equal(request.headers()['x-retail-profile-session'], account.profileSession);
      assert.equal(request.postDataJSON().address, draft);
      assert.equal(await address.isDisabled(), true);
      assert.equal(await save.isDisabled(), true);
      saveHeld.resolve();
      await page.getByText('Account details saved.').waitFor();
      assert.equal(await address.inputValue(), draft);
      assert.equal(await address.isEnabled(), true);
    } finally {
      saveHeld.resolve();
      await context.close();
    }
  });

  test(`retail account keeps Save details ready for keyboard retry on ${device}`, async () => {
    const context = await browser.newContext(options);
    const firstSave = Promise.withResolvers();
    const firstResponse = Promise.withResolvers();
    const secondSave = Promise.withResolvers();
    const secondResponse = Promise.withResolvers();
    try {
      const account = {
        identity: { email: 'alice@example.test' },
        profileSession: 'a'.repeat(64),
        profile: { name: 'Alice' },
        orders: [],
      };
      const requests = [];
      await context.route('**/api/account', async route => {
        if (route.request().method() !== 'PUT') return route.fulfill({ json: account });
        const profile = route.request().postDataJSON();
        requests.push(profile);
        if (requests.length === 1) {
          firstSave.resolve();
          await firstResponse.promise;
          return route.fulfill({ status: 503, json: { message: 'Couldn’t save details. Try again.' } });
        }
        secondSave.resolve();
        await secondResponse.promise;
        return route.fulfill({ json: { profile } });
      });
      const page = await context.newPage();
      await page.goto(server.base + '/account/');
      const details = page.getByRole('button', { name: 'Account details' });
      await details.click();
      await page.getByLabel('Full name').fill('Alicia');
      const save = page.getByRole('button', { name: 'Save details' });
      await save.focus();
      await page.keyboard.press('Enter');
      await firstSave.promise;
      assert.equal(await save.isDisabled(), true);
      assert.equal(await save.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Enter');
      firstResponse.resolve();

      await page.getByText('Couldn’t save details. Try again.').waitFor();
      assert.equal(await save.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Enter');
      await secondSave.promise;
      await details.focus();
      secondResponse.resolve();
      await page.getByText('Account details saved.').waitFor();
      assert.equal(await details.evaluate(node => node === document.activeElement), true);
      assert.deepEqual(requests.map(profile => profile.name), ['Alicia', 'Alicia']);
    } finally {
      firstResponse.resolve();
      secondResponse.resolve();
      await context.close();
    }
  });
}

test('retail account serializes two tabs saving different details at once', { timeout: 30000 }, async () => {
  const context = await browser.newContext();
  const firstWriteArrived = Promise.withResolvers();
  const resumeFirstWrite = Promise.withResolvers();
  try {
    const { account, writes } = await stubStoredRetailProfile(context, {
      async beforeWrite(number) {
        if (number === 1) {
          firstWriteArrived.resolve();
          await resumeFirstWrite.promise;
        }
      },
    });
    const first = await context.newPage();
    await openRetailAccountDetails(first, false);
    const second = await context.newPage();
    await openRetailAccountDetails(second, false);
    await first.getByLabel('Street address').fill('2 Saved Lane');
    await second.getByLabel('Phone number').fill('07700900002');

    const save = page => page.getByRole('button', { name: 'Save details', exact: true });
    await save(first).click();
    await firstWriteArrived.promise;
    const secondWrite = second.waitForRequest(request => request.url().endsWith('/api/account') && request.method() === 'PUT');
    await save(second).click();
    const waitingToSave = second.waitForFunction(async () => {
      const { held, pending } = await navigator.locks.query();
      return pending.some(waiting => held.some(active => active.name === waiting.name));
    });
    const outcome = await Promise.race([secondWrite.then(() => 'wrote'), waitingToSave.then(() => 'queued')]);
    assert.equal(outcome, 'queued', 'the second save waits while the first write is in flight');
    assert.equal(writes.length, 1);
    resumeFirstWrite.resolve();

    const saved = page => page.getByText('Account details saved.', { exact: true });
    await saved(first).waitFor();
    await saved(second).waitFor();
    assert.equal(writes.length, 2);
    assert.equal(account.profile.address, '2 Saved Lane');
    assert.equal(account.profile.phone, '07700900002');
  } finally {
    resumeFirstWrite.resolve();
    await context.close();
  }
});

test('retail account checks newer details on Save and recovers a lost response without browser locks', { timeout: 30000 }, async () => {
  const context = await browser.newContext();
  try {
    await context.addInitScript(() => { Object.defineProperty(navigator, 'locks', { value: undefined }); });
    const { account, writes } = await stubStoredRetailProfile(context, { loseResponseFor: 2 });
    const first = await context.newPage();
    await openRetailAccountDetails(first, false);
    const second = await context.newPage();
    await openRetailAccountDetails(second, false);
    const street = second.getByLabel('Street address');
    const phone = second.getByLabel('Phone number');
    const save = second.getByRole('button', { name: 'Save details', exact: true });
    await phone.fill('07700900002');
    await first.getByLabel('Street address').fill('2 Saved Lane');
    await first.getByRole('button', { name: 'Save details', exact: true }).click();
    await first.getByText('Account details saved.', { exact: true }).waitFor();
    assert.equal(await street.inputValue(), '1 Old Road', 'the second tab has yet to load the current address');

    await save.press('Enter');
    await second.getByText('We couldn’t reach your account. Try again.', { exact: true }).waitFor();
    assert.equal(account.profile.address, '2 Saved Lane');
    assert.equal(account.profile.phone, '07700900002');
    assert.equal(await save.evaluate(node => node === document.activeElement), true);

    await save.press('Enter');
    await second.getByText('Account details saved.', { exact: true }).waitFor();
    assert.equal(writes.length, 2, 'the retry recognizes that the previous write committed');
    assert.equal(await street.inputValue(), '2 Saved Lane');
    assert.equal(await phone.inputValue(), '07700900002');
  } finally { await context.close(); }
});

test('retail account keeps the saved name when an older account check finishes after the save', async () => {
  const context = await browser.newContext();
  const saveHeld = Promise.withResolvers();
  const saveArrived = Promise.withResolvers();
  const readHeld = Promise.withResolvers();
  const readArrived = Promise.withResolvers();
  try {
    const account = {
      identity: { email: 'alice@example.test' },
      profileSession: 'a'.repeat(64),
      profile: { name: 'Alice' },
      orders: [],
    };
    let holdRead = false;
    await context.route('**/api/account', async route => {
      if (route.request().method() === 'PUT') {
        saveArrived.resolve();
        await saveHeld.promise;
        return route.fulfill({ json: { profile: route.request().postDataJSON() } });
      }
      if (holdRead) {
        readArrived.resolve();
        await readHeld.promise;
      }
      return route.fulfill({ json: account });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/');
    await page.getByRole('link', { name: 'My account', exact: true }).click();
    await page.getByRole('button', { name: 'Account details' }).click();
    const name = page.getByLabel('Full name');
    await name.fill('Alicia');
    await page.getByRole('button', { name: 'Save details' }).click();
    await saveArrived.promise;
    await page.getByRole('button', { name: 'Orders', exact: true }).click();
    holdRead = true;
    await page.goBack();
    await readArrived.promise;

    const saved = page.waitForResponse(response => response.url().endsWith('/api/account') && response.request().method() === 'PUT');
    saveHeld.resolve();
    await saved;
    const status = page.locator('#account-save-status');
    await page.waitForFunction(node => node.textContent === 'Account details saved.', await status.elementHandle());
    readHeld.resolve();
    await name.waitFor();
    assert.equal(await name.inputValue(), 'Alicia');
    assert.equal(await page.locator('#account-title').textContent(), 'Welcome back, Alicia.');
    assert.equal(await status.isVisible(), true);
  } finally {
    saveHeld.resolve();
    readHeld.resolve();
    await context.close();
  }
});

test('retail sign-out clears the old profile and never signs out a replacement session automatically', async () => {
  const context = await browser.newContext();
  try {
    const first = { identity: { email: 'alice@example.test' }, profileSession: 'a'.repeat(64), profile: { name: 'Alice' }, orders: [] };
    const second = { identity: { email: 'bob@example.test' }, profileSession: 'b'.repeat(64), profile: { name: 'Bob' }, orders: [] };
    let current = first;
    const bindings = [];
    await context.route('**/api/account', route => route.fulfill(current ? { json: current } : { status: 401, json: {} }));
    await context.route('**/consumer-auth/logout', route => {
      bindings.push(route.request().headers()['x-retail-profile-session']);
      if (bindings.length === 1) {
        current = second;
        return route.fulfill({ status: 409, json: { error: 'account_changed', message: 'The signed-in account changed.' } });
      }
      current = null;
      return route.fulfill({ json: { signedIn: false } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/account/#details');
    const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
    await page.waitForFunction(() => document.querySelector('#account-profile [name="name"]').value === 'Alice');
    await signOut.click();
    await page.getByText('The signed-in account changed.').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.equal(await page.locator('#account-dashboard').isVisible(), false);
    assert.equal(await page.locator('#account-profile [name="name"]').inputValue(), '');
    assert.equal(await page.locator('#account-profile [name="email"]').inputValue(), '');
    assert.deepEqual(bindings, [first.profileSession]);
    await page.locator('#account-retry').click();
    await page.waitForFunction(() => document.querySelector('#account-profile [name="name"]').value === 'Bob');
    await signOut.click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    assert.deepEqual(bindings, [first.profileSession, second.profileSession]);
  } finally { await context.close(); }
});

test('retail account restores sign-in after retrying a failed signed-out check', async () => {
  const context = await browser.newContext();
  try {
    let failRead = false;
    await context.route('**/api/account', route => route.fulfill({
      status: failRead ? 503 : 401,
      json: { message: 'Your account is temporarily unavailable. Try again.' },
    }));
    const page = await context.newPage();
    await page.goto(server.base + '/account/');
    const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
    await signIn.waitFor();

    failRead = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    await retry.waitFor();
    failRead = false;
    await retry.focus();
    await page.keyboard.press('Enter');
    await signIn.waitFor();
    assert.equal(await page.locator('#account-access-title').evaluate(node => node === document.activeElement), true);
  } finally { await context.close(); }
});

test('retail account conceals private details while verifying a restored page and clears the old draft on an auth change', { timeout: 60000 }, async () => {
  const context = await browser.newContext();
  let release;
  try {
    const alice = { identity: { email: 'alice@example.test' }, profileSession: 'a'.repeat(64), profile: { name: 'Alice', address: '1 Alice Street' }, orders: [] };
    const bob = { identity: { email: 'bob@example.test' }, profileSession: 'b'.repeat(64), profile: { name: 'Bob', address: '2 Bob Street' }, orders: [] };
    let active = alice, hold, requested, profileWrite, submittedProfile;
    const held = new Promise(resolve => { release = resolve; });
    const arrived = new Promise(resolve => { requested = resolve; });
    await context.route('**/api/account', async route => {
      if (route.request().method() === 'PUT') {
        profileWrite = route.request().headers()['x-retail-profile-session'];
        submittedProfile = route.request().postDataJSON();
        return route.fulfill({ json: { profile: submittedProfile } });
      }
      if (hold) { requested(); await held; }
      return route.fulfill({ json: active });
    });
    const page = await context.newPage(), other = await context.newPage();
    await other.goto(server.base + '/about/');
    await page.goto(server.base + '/account/#details');
    const dashboard = page.locator('#account-dashboard'), title = page.locator('#account-title');
    const address = page.locator('#account-profile input[name="address"]');
    await dashboard.waitFor();
    assert.match(await title.textContent(), /Alice/);
    await address.fill('Alice’s unsaved address');

    hold = true;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await arrived;
    assert.equal(await dashboard.isVisible(), false);
    assert.equal(await title.textContent(), 'My account');
    assert.equal(await page.getByRole('status').filter({ hasText: 'Checking your account…' }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Sign in', exact: true }).isVisible(), false);

    active = bob;
    await other.evaluate(() => localStorage.setItem('strangers-retail.account-changed', 'fixture'));
    hold = false;
    release();
    await page.waitForFunction(() => document.querySelector('#account-title').textContent.includes('Bob'));
    assert.equal(await address.inputValue(), bob.profile.address);
    assert.equal(await page.getByText('1 Alice Street', { exact: true }).count(), 0);
    await page.getByLabel('Phone number').fill('07700900002');
    await page.locator('#account-profile button[type="submit"]').click();
    await page.getByText('Account details saved.').waitFor();
    assert.equal(profileWrite, bob.profileSession);
    assert.equal(submittedProfile.address, bob.profile.address);
    assert.equal(submittedProfile.phone, '07700900002');
  } finally {
    release?.();
    await context.close();
  }
});

for (const [name, afterCheck] of [['sign-out', null], ['account switch', {
  identity: { email: 'bob@example.test' }, profileSession: 'b'.repeat(64),
  profile: { name: 'Bob', address: '2 Bob Street', town: 'Norwich', postcode: 'NR1 1AA' },
}]]) test(`checkout requires a new review after ${name}`, { timeout: 60000 }, async () => {
  const context = await browser.newContext();
  let release;
  try {
    await context.route('**/checkout/', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace('<body', '<body data-retail-signed-in') });
    });
    await context.addInitScript(({ key }) => {
      localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }]));
    }, { key: cartKey });
    let account = {
      identity: { email: 'alice@example.test' }, profileSession: 'a'.repeat(64),
      profile: { name: 'Alice', address: '1 Alice Street', town: 'Norwich', postcode: 'NR1 1AA' },
    };
    let hold = false, started;
    const held = new Promise(resolve => { release = resolve; });
    const arrived = new Promise(resolve => { started = resolve; });
    const requests = [];
    await context.route('**/api/account', async route => {
      if (hold) { started(); await held; }
      return route.fulfill(account ? { json: account } : { status: 401, json: {} });
    });
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.route('**/api/retail/orders', route => {
      requests.push({ binding: route.request().headers()['x-retail-profile-session'], body: route.request().postDataJSON() });
      return route.fulfill({ status: 409, json: { error: 'checkout_session_changed' } });
    });

    const page = await context.newPage();
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByText('alice@example.test', { exact: false }).waitFor();
    account = afterCheck;
    hold = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await arrived;
    assert.equal(await page.getByText('alice@example.test', { exact: false }).isVisible(), false);
    hold = false;
    release();
    await page.getByRole('button', { name: 'Place test order' }).waitFor({ state: 'hidden' });

    if (afterCheck) {
      await page.waitForFunction(() => document.querySelector('#retail-checkout-form input[name="email"]')?.value === 'bob@example.test');
    } else {
      await page.getByRole('button', { name: 'Continue as a guest' }).click();
      assert.equal(await page.locator('#retail-checkout-form input[name="address"]').inputValue(), '');
      await page.getByRole('button', { name: 'Fill sample details' }).click();
    }
    assert.equal(requests.length, 0, 'changing the session never starts an order');
    await page.getByRole('button', { name: 'Review order' }).click();
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/retail/orders')),
      page.getByRole('button', { name: 'Place test order' }).click(),
    ]);
    assert.equal(requests[0].binding, afterCheck?.profileSession ?? 'guest');
    assert.equal(requests[0].body.contact.email, afterCheck?.identity.email ?? 'jamie@example.com');
  } finally {
    release?.();
    await context.close();
  }
});

const aliceCheckout = {
  identity: { email: 'alice@example.test' }, profileSession: 'a'.repeat(64),
  profile: { name: 'Alice', address: '1 Alice Street', town: 'Norwich', postcode: 'NR1 1AA' },
};
const checkoutOrder = {
  reference: 'SC-0123ABCD', method: 'delivery', status: 'placed',
  contact: { ...aliceCheckout.profile, email: aliceCheckout.identity.email },
  lines: [],
  pricing: { subtotal: 1050, shipping: 300, total: 1350 },
};

test('order history keeps status badges and prices on one line on narrow phones', async () => {
  const context = await browser.newContext({
    viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
  });
  try {
    const baseOrder = { ...checkoutOrder, createdAt: '2026-11-28T13:00:00Z', paymentMode: 'test',
      pricing: { subtotal: 5000, shipping: 0, total: 5000 } };
    const orders = [baseOrder,
      { ...baseOrder, reference: 'SC-00000001', status: 'cancelled' },
      { ...baseOrder, reference: 'SC-00000002', status: 'dispatched', tracking: { carrier: 'royal-mail', number: 'AB123456789GB' } },
      { ...baseOrder, reference: 'SC-00000003', status: 'ready', method: 'collection' },
    ];
    await context.route('**/api/account', route => route.fulfill({ json: { ...aliceCheckout, orders } }));
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const page = await context.newPage();
    await page.goto(server.base + '/account/');
    const history = page.getByRole('region', { name: 'Order history' });
    await history.waitFor();
    await page.evaluate(() => document.fonts.ready);

    for (const width of [320, 393]) {
      await page.setViewportSize({ width, height: 740 });
      for (const label of ['Cancelled', 'On its way', 'Ready to collect']) {
        const badge = history.getByText(label, { exact: true });
        assert.deepEqual(await badge.evaluate(node => {
          const row = node.closest('summary');
          const copy = row.querySelector('.account-order-copy').getBoundingClientRect();
          const chevron = row.querySelector('.account-order-chevron').getBoundingClientRect();
          const badge = node.getBoundingClientRect();
          const lines = document.createRange();
          lines.selectNodeContents(node);
          return {
            lineCount: lines.getClientRects().length,
            textWrap: getComputedStyle(node).whiteSpace,
            fits: copy.right <= badge.left && badge.right <= chevron.left && document.documentElement.scrollWidth <= innerWidth,
          };
        }), { lineCount: 1, textWrap: 'nowrap', fits: true });
      }
    }

    const dispatched = history.locator('[data-order-reference="SC-00000002"]');
    const summary = dispatched.locator('summary').first();
    assert.match(await summary.textContent(), /28 Nov 2026 · UK delivery · Test order/);
    assert.match(await summary.textContent(), /£50\.00/);
    await summary.press('Enter');
    const tracking = dispatched.getByRole('link', { name: /^Track parcel/ });
    await tracking.waitFor();
    assert.equal(await tracking.getAttribute('href'), 'https://www.royalmail.com/track-your-item#/tracking-results/AB123456789GB');
  } finally { await context.close(); }
});

test('espresso sign-in tracks the real request and restores the form after refusal', { timeout: 45000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 785 }, reducedMotion: 'no-preference' });
  const refused = Promise.withResolvers(), accept = Promise.withResolvers();
  const phases = [];
  let requests = 0;
  try {
    await context.route('**/consumer-auth/login', async route => {
      if (++requests === 1) {
        await refused.promise;
        return route.fulfill({ status: 401, json: { message: 'That email and password did not match.' } });
      }
      await accept.promise;
      return route.fulfill({ json: { signedIn: true } });
    });
    const page = await context.newPage();
    await page.exposeFunction('recordLoginPhase', phase => phases.push(phase));
    await page.addInitScript(() => new MutationObserver(records => {
      for (const { target } of records) if (target.id === 'account-auth-form') window.recordLoginPhase(target.dataset.loginPhase);
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-login-phase'] }));
    const returnPath = '/coffee/';
    await page.goto(server.base + '/account/?' + new URLSearchParams({ mode: 'login', return_to: returnPath }));
    const form = page.locator('#account-auth-form');
    const art = form.locator('.account-login-animation');
    const status = form.getByRole('status');
    const password = form.getByLabel('Password', { exact: true });
    const submit = form.getByRole('button', { name: 'Sign in', exact: true });
    await form.getByLabel('Email address', { exact: true }).fill('alice@example.test');
    await password.fill('sample-password');
    const height = await form.evaluate(node => node.offsetHeight);
    await submit.click();
    await art.waitFor();
    assert.equal(await art.getAttribute('aria-hidden'), 'true');
    assert.equal(await form.getAttribute('data-login-phase'), 'brew');
    assert.equal(await status.textContent(), 'Signing in…');
    assert.equal(await form.evaluate(node => node.offsetHeight), height);
    assert.equal(await page.locator('#account-dashboard').isHidden(), true);
    assert.match(await art.locator('.espresso-flow').evaluate(node => getComputedStyle(node).animationName), /espresso-pour/);
    for (const width of [320, 393, 1440]) {
      await page.setViewportSize({ width, height: 785 });
      assert.equal(await art.evaluate(node => {
        const plate = node.firstElementChild.getBoundingClientRect();
        const form = node.closest('form').getBoundingClientRect();
        return plate.width > 100 && plate.left >= form.left - 1 && plate.right <= form.right + 1 &&
          plate.top >= form.top - 1 && plate.bottom <= form.bottom + 1 && document.documentElement.scrollWidth <= innerWidth;
      }), true, `${width}px espresso stage fits its form`);
    }
    refused.resolve();
    await art.waitFor({ state: 'hidden' });
    assert.equal(await status.textContent(), 'That email and password did not match.');
    assert.equal(await password.inputValue(), 'sample-password');
    assert.equal(await submit.isEnabled(), true);
    assert.equal(phases.includes('success'), false);

    await submit.click();
    await art.waitFor();
    const returned = page.waitForURL(server.base + returnPath);
    accept.resolve();
    await returned;
    assert.equal(requests, 2);
    assert.deepEqual(phases.filter(Boolean), ['brew', 'brew', 'success']);
  } finally {
    refused.resolve();
    accept.resolve();
    await context.close();
  }
});

test('reduced-motion sign-in keeps a text status and returns to checkout', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 785 }, reducedMotion: 'reduce' });
  const release = Promise.withResolvers();
  let refused = false;
  try {
    await context.route('**/consumer-auth/login', async route => {
      if (!refused) {
        refused = true;
        return route.fulfill({ status: 401, json: { message: 'Check your email and password.' } });
      }
      await release.promise;
      return route.fulfill({ json: { signedIn: true } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/account/?mode=login&return_to=%2Fcheckout%2F');
    const form = page.locator('#account-auth-form');
    await form.getByLabel('Email address', { exact: true }).fill('alice@example.test');
    await form.getByLabel('Password', { exact: true }).fill('sample-password');
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await form.getByText('Check your email and password.', { exact: true }).waitFor();
    assert.ok(await form.getByLabel('Password', { exact: true }).evaluate(input => input === document.activeElement));
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await form.getByText('Signing in…', { exact: true }).waitFor();
    assert.equal(await form.locator('.account-login-animation').isHidden(), true);
    assert.equal(await form.getAttribute('data-login-phase'), null);
    const returned = page.waitForURL(server.base + '/checkout/');
    release.resolve();
    await returned;
  } finally {
    release.resolve();
    await context.close();
  }
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  const mobile = viewport.width < 500;
  for (const { mode, entryLabel, submitLabel } of [
    { mode: 'forgot', entryLabel: 'Forgot password?', submitLabel: 'Send reset link' },
    { mode: 'register', entryLabel: 'Create an account', submitLabel: 'Send setup link' },
  ]) {
    test(`${submitLabel} retries from the same keyboard position (${viewport.width}px)`, async () => {
      const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
      const failed = Promise.withResolvers();
      const attempts = [];
      try {
        await context.route('**/api/account', route => route.fulfill({ status: 401, json: {} }));
        await context.route('**/consumer-auth/' + mode, async route => {
          attempts.push(route.request().postDataJSON());
          if (attempts.length === 1) {
            await failed.promise;
            return route.fulfill({ status: 503, json: { message: 'Could not send your link. Try again.' } });
          }
          return route.fulfill({ json: { accepted: true } });
        });
        const page = await context.newPage();
        await page.goto(server.base + '/');
        if (mobile) {
          await page.getByRole('button', { name: 'Menu', exact: true }).click();
          await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name: 'My account' }).click();
        } else {
          await page.getByRole('link', { name: 'My account', exact: true }).click();
        }
        await page.getByRole('link', { name: entryLabel }).click();
        const email = page.locator('#account-auth-form').getByLabel('Email address', { exact: true });
        const submit = page.getByRole('button', { name: submitLabel });
        await email.fill('alice@example.test');
        await page.keyboard.press('Tab');
        assert.ok(await submit.evaluate(node => node === document.activeElement), 'Tab reaches the submit button');
        await page.keyboard.press('Enter');
        await page.getByText('Sending your link…', { exact: true }).waitFor();
        assert.ok(await submit.evaluate(node => node === document.activeElement), 'The pending request keeps the submit button focused');
        assert.equal(await submit.getAttribute('aria-disabled'), 'true');
        await page.keyboard.press('Enter');
        failed.resolve();
        await page.getByText('Could not send your link. Try again.', { exact: true }).waitFor();
        assert.deepEqual(attempts, [{ email: 'alice@example.test' }]);
        assert.equal(await email.inputValue(), 'alice@example.test');
        assert.ok(await submit.evaluate(node => node === document.activeElement), 'A failed request keeps the submit button focused');
        await page.keyboard.press('Enter');
        const confirmation = page.getByRole('heading', { name: 'Check your email' });
        await confirmation.waitFor();
        assert.equal(attempts.length, 2);
        assert.ok(await confirmation.evaluate(node => node === document.activeElement));
        assert.equal(await page.locator('#account-access-status').textContent(), '');
        await page.keyboard.press('Tab');
        assert.ok(await page.getByRole('link', { name: 'Back to sign in' }).evaluate(node => node === document.activeElement));
      } finally {
        failed.resolve();
        await context.close();
      }
    });
  }

  for (const focusTarget of ['Back to sign in', 'Strangers Coffee Company home']) {
    test(`reset email confirmation keeps ${focusTarget} focused (${viewport.width}px)`, async () => {
      const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
      const release = Promise.withResolvers();
      try {
        await context.route('**/consumer-auth/forgot', async route => {
          await release.promise;
          return route.fulfill({ json: { accepted: true } });
        });
        const page = await context.newPage();
        const signInUrl = server.base + '/account/?mode=login&return_to=%2Fcheckout%2F';
        await page.goto(signInUrl);
        await page.getByRole('link', { name: 'Forgot password?' }).click();
        const email = page.locator('#account-auth-form').getByLabel('Email address', { exact: true });
        await email.fill('alice@example.test');
        await page.keyboard.press('Enter');
        await page.getByText('Sending your link…', { exact: true }).waitFor();
        const scope = focusTarget === 'Back to sign in' ? page : page.getByRole('banner');
        const link = scope.getByRole('link', { name: focusTarget, exact: true });
        await link.focus();
        const originalLink = await link.elementHandle();
        release.resolve();
        await page.getByRole('heading', { name: 'Check your email' }).waitFor();
        assert.ok(await originalLink.evaluate(node => node === document.activeElement));
        const announcement = page.getByRole('status').filter({ hasText: 'Check your email' });
        await announcement.waitFor();
        assert.match(await announcement.textContent(), /If there’s an account for this address, we’ll send a reset link/);
        assert.ok(await announcement.evaluate(node => node.classList.contains('sr-only')));
        await page.keyboard.press('Enter');
        await page.waitForURL(focusTarget === 'Back to sign in' ? signInUrl : server.base + '/');
      } finally {
        release.resolve();
        await context.close();
      }
    });
  }

  test(`saving a new password retries in place and returns to checkout (${viewport.width}px)`, async () => {
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    const failed = Promise.withResolvers();
    const attempts = [];
    try {
      const token = 'A'.repeat(43);
      const password = 'sample-password';
      await context.route('**/consumer-auth/reset', async route => {
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 1) {
          await failed.promise;
          return route.fulfill({ status: 503, json: { message: 'Could not save your password. Try again.' } });
        }
        return route.fulfill({ json: { signedIn: true } });
      });
      const page = await context.newPage();
      await page.goto(server.base + '/account/?mode=reset&return_to=%2Fcheckout%2F#token=' + token);
      const field = page.getByLabel('New password', { exact: true });
      const submit = page.getByRole('button', { name: 'Save password' });
      await field.fill(password);
      await submit.focus();
      await page.keyboard.press('Enter');
      await page.getByText('Please wait…', { exact: true }).waitFor();
      await page.keyboard.press('Enter');
      failed.resolve();
      await page.getByText('Could not save your password. Try again.', { exact: true }).waitFor();
      assert.equal(await field.inputValue(), password);
      assert.ok(await submit.evaluate(node => node === document.activeElement));
      assert.deepEqual(attempts, [{ password, token }]);
      await page.keyboard.press('Enter');
      await page.waitForURL(server.base + '/checkout/');
      assert.deepEqual(attempts, [{ password, token }, { password, token }]);
    } finally {
      failed.resolve();
      await context.close();
    }
  });
}

test('a hosted receipt opens from account history and restores the receipt link after sign-in', { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 785 } });
  try {
    const order = { ...checkoutOrder, createdAt: '2026-11-28T13:00:00Z' };
    const receiptPath = '/account/receipts/' + order.reference + '/';
    await context.route('**/api/account', route => route.fulfill({ json: { ...aliceCheckout, orders: [order] } }));
    await context.route('**/consumer-auth/login', route => route.fulfill({ json: { signedIn: true } }));
    const page = await context.newPage();
    await page.goto(server.base + '/account/');
    await page.getByText('Order details', { exact: true }).click();
    const receipt = page.getByRole('link', { name: 'View receipt ' + order.reference });
    assert.equal(await receipt.getAttribute('href'), receiptPath);
    await receipt.click();
    await page.getByRole('heading', { name: 'Sign in to view your receipt' }).waitFor();
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    const form = page.locator('#account-auth-form');
    await form.getByLabel('Email address', { exact: true }).fill('alice@example.test');
    await form.getByLabel('Password', { exact: true }).fill('sample-password');
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(server.base + receiptPath);

    const externalReturn = new URLSearchParams({ mode: 'login', return_to: 'https://outside.example/' + receiptPath });
    await page.goto(server.base + '/account/?' + externalReturn);
    await form.getByLabel('Email address', { exact: true }).fill('alice@example.test');
    await form.getByLabel('Password', { exact: true }).fill('sample-password');
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(server.base + '/account/');
  } finally {
    await context.close();
  }
});

for (const width of [390, 1440]) for (const guest of [true, false]) {
  test(`${guest ? 'guest' : 'signed'} order status refresh keeps the reader’s place at ${width}px`, { timeout: 30000 }, async () => {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 740 : 900 }, isMobile: width === 390, hasTouch: width === 390,
    });
    const authStarted = Promise.withResolvers(), authReply = Promise.withResolvers();
    const started = Promise.withResolvers(), reply = Promise.withResolvers();
    const secondStarted = Promise.withResolvers(), secondReply = Promise.withResolvers();
    try {
      const claim = 'c'.repeat(42) + 'A';
      const product = products.find(item => item.id === 'house-blend');
      const order = { ...checkoutOrder, contact: guest ? null : checkoutOrder.contact,
        lines: [{ id: product.id, size: '250g', grind: 'Whole bean', qty: 1, unitPrice: 1050, product }] };
      let checkAccount = false, reads = 0;
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
      await context.route('**/api/account', async route => {
        if (checkAccount) {
          authStarted.resolve();
          await authReply.promise;
        }
        return route.fulfill({ json: aliceCheckout });
      });
      await context.route('**/api/retail/orders/*', async route => {
        assert.equal(route.request().headers()['x-retail-profile-session'], guest ? 'guest' : aliceCheckout.profileSession);
        const read = ++reads;
        if (read === 2) {
          started.resolve();
          await reply.promise;
        }
        if (read === 3) {
          secondStarted.resolve();
          await secondReply.promise;
        }
        return route.fulfill({ json: { order: { ...order, status: ['placed', 'preparing', 'ready'][read - 1] } } });
      });
      const page = await context.newPage();
      await page.goto(server.base + '/checkout/?order=' + order.reference + (guest ? '#' + claim : ''));
      const refresh = page.getByRole('button', { name: 'Refresh order status' });
      await page.evaluate(() => document.fonts.ready);
      await refresh.evaluate(node => {
        node.scrollIntoView({ block: 'center', behavior: 'instant' });
        node.focus({ preventScroll: true });
      });
      const focusOn = locator => locator.evaluate(node => node === document.activeElement);
      const scroll = () => page.evaluate(() => scrollY);
      const before = await scroll();
      const status = page.getByRole('status').filter({ hasText: 'Refreshing order status…' });
      checkAccount = true;
      await page.keyboard.press('Enter');
      if (!guest) await authStarted.promise;
      await status.waitFor();
      assert.ok(Math.abs(await scroll() - before) <= 2);
      assert.equal(await focusOn(status), true);
      assert.equal(await page.getByText('1 Alice Street', { exact: true }).count(), 0);
      assert.equal(await page.locator('.retail-confirmation').count(), 0);
      authReply.resolve();
      await started.promise;
      assert.ok(Math.abs(await scroll() - before) <= 2);
      assert.equal(await focusOn(status), true);
      reply.resolve();
      await page.getByText('Preparing your coffee').waitFor();
      await page.getByText('Order status refreshed.').waitFor();
      assert.equal(await focusOn(refresh), true);

      await page.keyboard.press('Enter');
      await secondStarted.promise;
      const shop = page.locator('.retail-checkout-shop');
      await shop.evaluate(link => link.focus({ preventScroll: true }));
      secondReply.resolve();
      await page.getByText('Packed at the roastery').waitFor();
      assert.equal(await focusOn(shop), true);
      assert.equal(reads, 3);
    } finally {
      authReply.resolve();
      reply.resolve();
      secondReply.resolve();
      await context.close();
    }
  });
}

test('an older signed order refresh cannot restore details after a session change', { timeout: 30000 }, async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true,
  });
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  try {
    let account = aliceCheckout, reads = 0;
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.route('**/api/account', route => route.fulfill({ json: account }));
    await context.route('**/api/retail/orders/*', async route => {
      if (++reads === 2) {
        started.resolve();
        await reply.promise;
      }
      return route.fulfill({ json: { order: checkoutOrder } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/?order=' + checkoutOrder.reference);
    await page.getByText('1 Alice Street').waitFor();
    await page.getByRole('button', { name: 'Refresh order status' }).press('Enter');
    await started.promise;
    assert.equal(await page.getByText('1 Alice Street').count(), 0);
    account = { identity: { email: 'bob@example.test' }, profileSession: 'b'.repeat(64), profile: { name: 'Bob' } };
    await page.evaluate(() => dispatchEvent(new Event('focus')));
    const failure = page.getByRole('heading', { name: 'Order unavailable' });
    await failure.waitFor();
    assert.equal(await failure.evaluate(node => node === document.activeElement), true);
    const oldRead = page.waitForResponse(response => response.url().endsWith('/api/retail/orders/' + checkoutOrder.reference));
    reply.resolve();
    await (await oldRead).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText('1 Alice Street').count(), 0);
    assert.equal(await failure.isVisible(), true);
    assert.equal(reads, 2);

    account = aliceCheckout;
    await page.getByRole('button', { name: 'Try again', exact: true }).press('Enter');
    await page.getByText('1 Alice Street').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Refresh order status' }).evaluate(node => node === document.activeElement), true);
  } finally {
    reply.resolve();
    await context.close();
  }
});

test('signed receipt conceals private information on lifecycle restore and removes it when access is lost', { timeout: 60000 }, async () => {
  const context = await browser.newContext();
  let release;
  try {
    let authorized = true, guestAuthorized = true, hold = false, started;
    const held = new Promise(resolve => { release = resolve; });
    const arrived = new Promise(resolve => { started = resolve; });
    const claim = 'c'.repeat(42) + 'A', tracking = [];
    const pdfRequests = [];
    await context.route('**/api/account', async route => {
      if (hold) { started(); await held; }
      return route.fulfill({ json: aliceCheckout });
    });
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.route('**/api/retail/orders/*', route => {
      const binding = route.request().headers()['x-retail-profile-session'];
      const { token } = route.request().postDataJSON();
      tracking.push({ binding, token });
      if (guestAuthorized && binding === 'guest' && token === claim) return route.fulfill({ json: { order: { ...checkoutOrder, contact: null } } });
      if (binding === aliceCheckout.profileSession && authorized) return route.fulfill({ json: { order: checkoutOrder } });
      return route.fulfill({ status: 404, json: {} });
    });
    await context.route('**/api/retail/orders/*/pdf', route => {
      pdfRequests.push({
        url: route.request().url(),
        method: route.request().method(),
        body: route.request().postDataJSON(),
      });
      return route.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4\n%%EOF\n' });
    });
    const page = await context.newPage();
    const url = server.base + '/checkout/?order=' + checkoutOrder.reference;
    await page.goto(url);
    await page.getByText('1 Alice Street').waitFor();
    assert.equal(await page.getByRole('link', { name: 'View receipt', exact: true }).getAttribute('href'),
      '/account/receipts/' + checkoutOrder.reference + '/');
    assert.equal(await page.getByRole('link', { name: 'Get order help', exact: true }).getAttribute('href'),
      '/contact/?order=' + checkoutOrder.reference);
    hold = true;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await arrived;
    assert.equal(await page.getByText('1 Alice Street').isVisible(), false);
    hold = false;
    release();
    await page.getByText('1 Alice Street').waitFor();
    authorized = false;
    await page.getByRole('button', { name: 'Refresh order status' }).click();
    await page.getByRole('heading', { name: 'Order unavailable' }).waitFor();
    assert.equal(await page.getByText('1 Alice Street').count(), 0);

    const guestPage = await context.newPage();
    await guestPage.goto(url + '#' + claim);
    await guestPage.getByRole('heading', { name: 'Order ' + checkoutOrder.reference }).waitFor();
    assert.deepEqual(tracking.at(-1), { binding: 'guest', token: claim });
    assert.equal(await guestPage.getByText('1 Alice Street').count(), 0);
    await guestPage.getByRole('link', { name: 'View receipt', exact: true }).click();
    await guestPage.getByRole('heading', { name: 'Order receipt', exact: true }).waitFor();
    assert.equal(new URL(guestPage.url()).searchParams.get('receipt'), '1');
    assert.equal(new URL(guestPage.url()).hash, '#' + claim);
    assert.deepEqual(tracking.at(-1), { binding: 'guest', token: claim });
    assert.equal(await guestPage.getByText('1 Alice Street').count(), 0);
    const [download] = await Promise.all([
      guestPage.waitForEvent('download'),
      guestPage.getByRole('button', { name: 'Download PDF' }).click(),
    ]);
    assert.equal(download.suggestedFilename(), 'strangers-receipt-' + checkoutOrder.reference + '.pdf');
    assert.deepEqual(pdfRequests, [{
      url: server.base + '/api/retail/orders/' + checkoutOrder.reference + '/pdf',
      method: 'POST', body: { token: claim },
    }]);
    guestAuthorized = false;
    await guestPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    assert.equal(await guestPage.locator('.retail-guest-receipt').count(), 0);
    await guestPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await guestPage.getByText('This private order link is invalid or has expired.').waitFor();
    guestAuthorized = true;
    await guestPage.getByRole('button', { name: 'Try again', exact: true }).click();
    await guestPage.getByRole('heading', { name: 'Order receipt', exact: true }).waitFor();
    await guestPage.getByRole('link', { name: 'Back to order', exact: true }).click();
    await guestPage.getByRole('heading', { name: 'Order ' + checkoutOrder.reference }).waitFor();
    await guestPage.getByRole('link', { name: 'Get order help', exact: true }).click();
    await guestPage.locator('#contact-form fieldset:not(:disabled)').waitFor();
    assert.equal(await guestPage.getByLabel('Subject', { exact: true }).inputValue(), 'Help with order ' + checkoutOrder.reference);
    assert.equal(new URL(guestPage.url()).hash, '');
    const invalidPage = await context.newPage();
    await invalidPage.goto(url + '#' + 'd'.repeat(43));
    await invalidPage.getByRole('heading', { name: 'Order unavailable' }).waitFor();
  } finally {
    release?.();
    await context.close();
  }
});

test('sending order support leaves the linked order visible for a follow-up', { timeout: 30000 }, async () => {
  const context = await browser.newContext();
  try {
    const reference = 'SC-1234ABCD';
    const payloads = [];
    await context.route('**/api/retail/support', route => {
      payloads.push(route.request().postDataJSON());
      return route.fulfill({ json: { reference: 'HELP-1234ABCD' } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/contact/?order=' + reference);
    await page.getByLabel('First Name').fill('Jamie');
    await page.getByLabel('Last Name').fill('Reed');
    await page.getByLabel('Email', { exact: true }).fill('jamie@example.test');
    const subject = page.getByLabel('Subject', { exact: true });
    assert.equal(await subject.inputValue(), 'Help with order ' + reference);
    await subject.fill('Where is my delivery?');
    const message = page.getByLabel('Message', { exact: true });
    await message.fill('Can I check when this order is due?');
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.getByText(/Keep reference HELP-1234ABCD/).waitFor();
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].subject, 'Where is my delivery?');
    assert.equal(payloads[0].orderReference, reference);
    assert.equal(await message.inputValue(), '');
    assert.equal(await subject.inputValue(), 'Help with order ' + reference);

    await page.goto(server.base + '/contact/');
    await page.locator('#contact-form fieldset:not(:disabled)').waitFor();
    assert.equal(await subject.inputValue(), '');
  } finally { await context.close(); }
});

for (const viewport of [{ width: 393, height: 760 }, { width: 1440, height: 900 }]) {
  test(`the contact form keeps the draft and keyboard position through a retry at ${viewport.width}px`, { timeout: 30000 }, async () => {
    const mobile = viewport.width < 400;
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    try {
      const attempts = [];
      const recorded = new Map();
      const uncertainSend = Promise.withResolvers();
      const failedSend = Promise.withResolvers();
      await context.route('**/api/retail/support', async route => {
        const payload = route.request().postDataJSON();
        attempts.push(payload);
        if (attempts.length === 3) {
          await failedSend.promise;
          return route.fulfill({ status: 503, json: { message: 'Try sending again shortly.' } });
        }
        const key = payload.idempotencyKey;
        if (!recorded.has(key)) recorded.set(key, 'HELP-' + String(recorded.size + 1).padStart(8, '0'));
        if (attempts.length === 1) {
          await uncertainSend.promise;
          return route.abort('failed');
        }
        return route.fulfill({ json: { reference: recorded.get(key) } });
      });
      const page = await context.newPage();
      await page.goto(server.base + '/about/');
      await page.getByRole('link', { name: 'Contact', exact: true }).click();
      const draft = {
        'First Name': 'Jamie', 'Last Name': 'Reed', Email: 'jamie@example.test',
        Subject: 'Grinding advice', Message: 'How should I grind for AeroPress?',
      };
      const byLabel = label => page.getByLabel(label, { exact: true });
      const fillDraft = async () => {
        for (const [label, value] of Object.entries(draft)) await byLabel(label).fill(value);
      };
      const checkDraft = async () => {
        for (const [label, value] of Object.entries(draft)) assert.equal(await byLabel(label).inputValue(), value);
      };
      const send = page.getByRole('button', { name: 'Send message' });
      const status = page.getByRole('status');
      const onSubmit = () => page.waitForRequest(request => request.url().endsWith('/api/retail/support'));

      await fillDraft();
      await send.focus();
      await Promise.all([onSubmit(), page.keyboard.press('Enter')]);
      await status.getByText('Sending your message…').waitFor();
      assert.equal(await send.isDisabled(), true);
      assert.equal(await send.evaluate(node => node === document.activeElement), true);
      assert.equal(await send.evaluate(node => getComputedStyle(node).opacity), '0.5');
      assert.equal(await byLabel('Message').evaluate(node => node.readOnly), true);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
      uncertainSend.resolve();
      await status.getByText(/couldn’t confirm/).waitFor();
      await checkDraft();
      assert.equal(attempts.length, 1);
      assert.equal(await send.evaluate(node => node === document.activeElement), true);
      assert.equal(await send.isEnabled(), true);
      await page.keyboard.press('Enter');
      await status.getByText(/Keep reference HELP-00000001/).waitFor();
      assert.deepEqual(attempts[1], attempts[0]);
      assert.equal(recorded.size, 1);
      for (const label of Object.keys(draft)) assert.equal(await byLabel(label).inputValue(), '');

      await fillDraft();
      const email = byLabel('Email');
      await email.focus();
      await Promise.all([onSubmit(), page.keyboard.press('Enter')]);
      assert.equal(await email.evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Tab');
      const subject = byLabel('Subject');
      assert.equal(await subject.evaluate(node => node === document.activeElement), true);
      failedSend.resolve();
      await status.getByText('Try sending again shortly.').waitFor();
      assert.equal(await subject.evaluate(node => node === document.activeElement), true);
      await checkDraft();
      await byLabel('Message').fill('Could you suggest an espresso grind?');
      await send.click();
      await status.getByText(/Keep reference HELP-00000002/).waitFor();
      assert.equal(attempts.length, 4);
      assert.notEqual(attempts[2].idempotencyKey, attempts[0].idempotencyKey);
      assert.notEqual(attempts[3].idempotencyKey, attempts[2].idempotencyKey);
      assert.equal(attempts[3].message, 'Could you suggest an espresso grind?');
    } finally { await context.close(); }
  });
}

for (const [layout, viewport] of [['phone', { width: 393, height: 760 }], ['desktop', { width: 1440, height: 900 }]]) {
  test(`checkout recovers shopper details after a saved order retry is rejected on ${layout}`, { timeout: 30000 }, async () => {
    const mobile = layout === 'phone';
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce' });
    try {
      const house = products.find(product => product.id === 'house-blend');
      const updatedPrice = house.prices['250g'] + 200;
      const today = '2026-12-08', collectionDate = '2026-12-10';
      const method = mobile ? 'collection' : 'delivery';
      const failure = mobile ? 'A price has changed. Refresh your cart to review the current price before ordering.'
        : 'A product in your cart is unavailable. Update your cart and try again.';
      const attempts = [];
      let catalogue = products;
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products: catalogue } }));
      if (mobile) {
        await context.route('**/api/retail/collection*', route => route.fulfill({ json: {
          today, date: new URL(route.request().url()).searchParams.get('date') || today,
          cafes: ['dove-street', 'pottergate'].map(id => ({ id, status: 'open', opens: '09:00', closes: '16:00', version: 1 })),
        } }));
      } else {
        await context.route('**/checkout/?fulfilment=delivery', async route => {
          const response = await route.fetch();
          await route.fulfill({ response, body: (await response.text()).replace('<body', '<body data-retail-signed-in') });
        });
        await context.route('**/api/account', route => route.fulfill({ json: {
          ...aliceCheckout, profile: { ...aliceCheckout.profile, phone: '07700 900111' },
        } }));
      }
      await context.route('**/api/retail/orders', route => {
        const body = route.request().postDataJSON();
        attempts.push({ body, session: route.request().headers()['x-retail-profile-session'] });
        if (attempts.length === 1) return route.abort('failed');
        if (attempts.length === 2) {
          const changedHouse = mobile
            ? { ...house, prices: { ...house.prices, '250g': updatedPrice } }
            : { ...house, available: false };
          catalogue = products.map(product => product.id === house.id ? changedHouse : product);
          return route.fulfill({ status: 409, json: { error: mobile ? 'price_changed' : 'coffee_unavailable', message: failure } });
        }
        return route.fulfill({ json: { order: { ...checkoutOrder, method, contact: body.contact } } });
      });

      const page = await context.newPage();
      await page.goto(server.base + '/coffee/');
      const cart = page.getByRole('dialog', { name: 'Your cart' });
      const addCoffee = async name => {
        await page.getByRole('button', { name: 'Quick view ' + name }).click();
        await page.getByRole('button', { name: /^Add to cart/ }).click();
        await cart.waitFor();
      };
      await addCoffee('House Blend');
      if (!mobile) {
        await cart.getByRole('button', { name: 'Close', exact: true }).click();
        await addCoffee('Fine City Blend');
      }
      await cart.getByRole('link', { name: 'Checkout', exact: true }).click();
      const checkout = page.locator('#retail-checkout');
      const field = label => checkout.getByLabel(label, { exact: true });
      const delivery = { 'Street address': '42 Test Lane', 'Town or city': 'Norwich', 'UK postcode': 'NR2 1AB' };
      const fields = {
        'Full name': 'Jamie Reed', 'Email address': mobile ? 'jamie@example.test' : aliceCheckout.identity.email,
        'Phone Optional': mobile ? '07700 900323' : '', ...(mobile ? {} : delivery),
      };
      const fulfilment = checkout.getByRole('radio', { name: mobile ? /^Collect in Norwich/ : /^UK delivery/ });
      const cafe = checkout.getByRole('radio', { name: /^Strangers Coffee House/ });
      if (mobile) {
        await fulfilment.check();
        await cafe.check();
        await field('Collection date').fill(collectionDate);
      } else {
        await checkout.getByText('Your saved details are filled in.', { exact: false }).waitFor();
      }
      for (const [label, value] of Object.entries(fields)) await field(label).fill(value);

      const review = checkout.getByRole('button', { name: 'Review order' });
      const place = checkout.getByRole('button', { name: 'Place test order' });
      const confirm = checkout.getByRole('button', { name: 'Confirm order' });
      await review.click();
      await place.click();
      await checkout.getByText(/We couldn’t confirm your order/).waitFor();
      await page.reload();
      await confirm.waitFor();
      assert.equal(attempts.length, 1, 'reopening checkout must not submit an order');
      await confirm.click();
      await checkout.getByRole('alert').getByText(failure).waitFor();
      assert.deepEqual(attempts[1], attempts[0], 'retry must use the same key, payload and shopper session');
      assert.equal(attempts[0].session, mobile ? 'guest' : aliceCheckout.profileSession);

      for (const [label, value] of Object.entries(fields)) assert.equal(await field(label).inputValue(), value, label);
      assert.equal(await fulfilment.isChecked(), true);
      if (mobile) {
        assert.equal(await field('Collection date').inputValue(), collectionDate);
        await checkout.getByText(/^Thursday, 10 December 2026/).waitFor();
        assert.equal(await cafe.isChecked(), true);
      } else {
        assert.equal(await review.isDisabled(), true);
        await checkout.getByRole('button', { name: 'Back to cart' }).click();
        await cart.getByRole('button', { name: /^Remove House Blend/ }).click();
        await cart.getByRole('button', { name: 'Resume checkout' }).click();
      }
      assert.equal(await place.count(), 0);
      await review.click();
      await checkout.getByRole('heading', { name: 'Review your order' }).waitFor();
      if (mobile) await checkout.getByRole('button', { name: /Order summary.*£12\.50/ }).waitFor();
      assert.equal(attempts.length, 2, 'correcting and reviewing the order must not place it');
      await place.click();
      await checkout.locator('[data-order-confirmed]').waitFor();
      assert.equal(attempts.length, 3);
      const { body: original } = attempts[0], { body: corrected } = attempts[2];
      assert.notEqual(corrected.idempotencyKey, original.idempotencyKey);
      assert.deepEqual(corrected.contact, original.contact);
      assert.equal(corrected.method, method);
      if (mobile) {
        assert.equal(corrected.cafe, 'pottergate');
        assert.equal(corrected.collectionDate, collectionDate);
        assert.deepEqual(corrected.lines.map(line => [line.id, line.expectedUnitPrice]), [[house.id, updatedPrice]]);
      } else {
        assert.deepEqual(corrected.lines.map(line => line.id), ['fine-city-blend']);
      }
    } finally { await context.close(); }
  });
}

test('a placement response from the former account cannot fill the current checkout', { timeout: 60000 }, async () => {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  let release;
  try {
    await context.route('**/checkout/', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace('<body', '<body data-retail-signed-in') });
    });
    const house = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
    await context.addInitScript(({ key, house }) => localStorage.setItem(key, JSON.stringify([house])), { key: cartKey, house });
    let account = aliceCheckout;
    const bob = { identity: { email: 'bob@example.test' }, profileSession: 'b'.repeat(64), profile: { name: 'Bob' } };
    await context.route('**/api/account', route => route.fulfill({ json: account }));
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    let started;
    const held = new Promise(resolve => { release = resolve; });
    const arrived = new Promise(resolve => { started = resolve; });
    await context.route('**/api/retail/orders', async route => {
      assert.equal(route.request().headers()['x-retail-profile-session'], aliceCheckout.profileSession);
      started();
      await held;
      return route.fulfill({ json: { order: checkoutOrder } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/');
    await page.getByRole('button', { name: 'Review order' }).click();
    await page.getByRole('button', { name: 'Place test order' }).click();
    await arrived;
    account = bob;
    await page.evaluate(({ key, house }) => localStorage.setItem(key, JSON.stringify([{ ...house, qty: 2 }])), { key: cartKey, house });
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/account')),
      page.evaluate(() => window.dispatchEvent(new Event('focus'))),
    ]);
    await page.locator('#retail-checkout').waitFor();
    release();
    await page.getByText('Your account changed.', { exact: false }).waitFor();
    assert.equal(await page.getByText('1 Alice Street').count(), 0);
    assert.equal(await page.locator('#retail-checkout-form input[name="address"]').inputValue(), '');
    assert.equal(await page.locator('#retail-checkout-form input[name="email"]').inputValue(), '');
    assert.equal(new URL(page.url()).searchParams.has('order'), false);
  } finally {
    release?.();
    await context.close();
  }
});

test('an older saved attempt can be checked in history or explicitly dismissed without submitting it', { timeout: 60000 }, async () => {
  const context = await browser.newContext();
  try {
    await context.addInitScript(key => {
      localStorage.setItem(key, JSON.stringify([{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }]));
      sessionStorage.setItem('strangers-coffee-retail.order-attempt.v2', JSON.stringify({
        createdAt: Date.now(), key: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', identity: 'account',
        payload: { contact: { name: 'Previous shopper' }, lines: [{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }] },
      }));
    }, cartKey);
    await context.route('**/api/account', route => route.fulfill({ json: aliceCheckout }));
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    let placements = 0;
    await context.route('**/api/retail/orders', route => { placements++; return route.abort(); });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/');
    await page.locator('#retail-checkout a[href="/account/#orders"]').getByText('My account').waitFor();
    await page.getByRole('button', { name: 'Start a new checkout' }).click();
    await page.waitForFunction(() => document.querySelector('#retail-checkout-form input[name="email"]')?.value === 'alice@example.test');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('strangers-coffee-retail.order-attempt.v2')), null);
    assert.equal(placements, 0);
  } finally {
    await context.close();
  }
});

test('a renewed session for the same checkout account retries the same order key and payload', { timeout: 60000 }, async () => {
  const context = await browser.newContext();
  try {
    const payload = { contact: checkoutOrder.contact, lines: [{ id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 }] };
    const key = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await context.addInitScript(({ key, payload, email }) => {
      sessionStorage.setItem('strangers-coffee-retail.order-attempt.v2', JSON.stringify({
        createdAt: Date.now(), key, identity: { email, session: 'd'.repeat(64) }, payload,
      }));
    }, { key, payload, email: aliceCheckout.identity.email });
    await context.route('**/api/account', route => route.fulfill({ json: aliceCheckout }));
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    let placement;
    await context.route('**/api/retail/orders', route => {
      placement = { binding: route.request().headers()['x-retail-profile-session'], body: route.request().postDataJSON() };
      return route.fulfill({ status: 503, json: {} });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/');
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/retail/orders')),
      page.getByRole('button', { name: 'Confirm order' }).click(),
    ]);
    assert.deepEqual(placement, { binding: aliceCheckout.profileSession, body: { ...payload, idempotencyKey: key } });
  } finally {
    await context.close();
  }
});

for (const shopper of ['guest', 'signed-in']) {
  test(`a rejected saved order leaves the new ${shopper} checkout intact after catalogue refresh`, { timeout: 30000 }, async () => {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const refreshing = Promise.withResolvers();
    const finishRefresh = Promise.withResolvers();
    try {
      const line = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 };
      const contact = { ...checkoutOrder.contact, name: 'Previous signed-in shopper' };
      await context.addInitScript(({ cartKey, line, contact }) => {
        localStorage.setItem(cartKey, JSON.stringify([line]));
        sessionStorage.setItem('strangers-coffee-retail.order-attempt.v2', JSON.stringify({
          createdAt: Date.now(), key: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', identity: { email: contact.email },
          payload: { method: 'delivery', contact, lines: [line] },
        }));
      }, { cartKey, line, contact });
      let account = aliceCheckout;
      await context.route('**/api/account', route => route.fulfill(account ? { json: account } : { status: 401, json: {} }));
      let rejected = false;
      const updatedProducts = products.map(product => product.id === line.id
        ? { ...product, prices: { ...product.prices, '250g': 2000 } } : product);
      await context.route('**/api/retail/products', async route => {
        if (!rejected) return route.fulfill({ json: { products } });
        refreshing.resolve();
        await finishRefresh.promise;
        return route.fulfill({ json: { products: updatedProducts } });
      });
      const failure = 'A price has changed. Review your order again.';
      await context.route('**/api/retail/orders', route => {
        rejected = true;
        return route.fulfill({ status: 409, json: { error: 'price_changed', message: failure } });
      });
      const page = await context.newPage();
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/retail/products')),
        page.goto(server.base + '/checkout/'),
      ]);
      const checkout = page.locator('#retail-checkout');
      await checkout.getByRole('button', { name: 'Confirm order' }).click();
      await refreshing.promise;
      account = null;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await checkout.getByRole('heading', { name: 'Check your checkout session' }).waitFor();
      if (shopper === 'guest') {
        await checkout.getByRole('button', { name: 'Continue as a guest' }).click();
      } else {
        account = { identity: { email: 'bob@example.test' }, profileSession: 'b'.repeat(64), profile: { name: 'Bob', address: '2 Bob Lane' } };
        await checkout.getByRole('button', { name: 'Check again' }).click();
        await checkout.getByText('Your saved details are filled in.', { exact: false }).waitFor();
      }
      const name = checkout.getByLabel('Full name');
      await name.fill('New shopper draft');
      finishRefresh.resolve();

      await checkout.locator('.grand-total dd').getByText('£23.00').waitFor();
      assert.equal(await name.inputValue(), 'New shopper draft');
      assert.equal(await name.evaluate(node => document.activeElement === node), true, 'the new shopper should keep typing in the current field');
      assert.equal(await checkout.getByLabel('Street address').inputValue(), account?.profile.address ?? '');
      assert.equal(await checkout.getByText(failure).count(), 0);
    } finally {
      finishRefresh.resolve();
      await context.close();
    }
  });
}

test('edited copy, accessory sizes and coffees without a 250 g bag use the current catalogue', async () => {
  const { productPageView } = await import('../public/consumer-preview/assets/product-page.js');
  const { finderVariant } = await import('../public/consumer-preview/assets/finder.js');
  const { shelfProducts } = await import('../public/consumer-preview/assets/storefront-views.js');
  const old = [...products];
  try {
    const original = old.find(item => item.id === 'bom-jesus');
    const edited = { ...original, shortCopy: 'Fresh crop <new>', story: 'An amended producer story.',
      prices: { '500g': 1795 }, region: 'New Region', available: true };
    const accessory = { id: 'coffee-caddy', category: 'accessory', name: 'Coffee caddy', notes: [],
      image: original.image, shortCopy: 'For beans', grinds: ['N/A'], prices: { '250g': 900, '500g': 1100 } };
    products.splice(0, products.length, edited, accessory);
    const {markup} = productPageView('bom-jesus', '', true);
    assert.match(markup, /Fresh crop &lt;new&gt;/);
    assert.match(markup, /An amended producer story/);
    assert.match(markup, /New Region/);
    assert.deepEqual(finderVariant(edited, 'Whole bean'), {size:'500g', grind:'Whole bean', price:1795});
    assert.match(shelfProducts([edited], true), /From £17\.95/);
    const choices = productPageView(accessory.id, '', true).markup;
    assert.match(choices, /type="radio" name="size" value="250g"/);
    assert.match(choices, /type="radio" name="size" value="500g"/);
  } finally {
    products.splice(0, products.length, ...old);
  }
});

for (const { width, height } of [{ width: 393, height: 844 }, { width: 1440, height: 900 }]) {
  test(`cart refresh from another tab keeps keyboard focus on the current action at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce' });
    try {
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
      const page = await context.newPage(), other = await context.newPage();
      await page.goto(server.base + '/about/');
      await other.goto(server.base + '/about/');
      const house = { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 2 };
      const update = lines => other.evaluate(([key, basket]) => localStorage.setItem(key, JSON.stringify(basket)), [cartKey, lines]);
      await update([house]);
      await page.locator('[data-bag]').first().press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Your cart' });
      const checkout = dialog.getByRole('link', { name: 'Checkout', exact: true });
      const keepShopping = dialog.getByRole('button', { name: 'Keep shopping', exact: true });
      const active = locator => locator.evaluate(node => node === document.activeElement);
      await checkout.focus();
      await page.keyboard.press('Tab');
      assert.equal(await active(keepShopping), true);
      await update([{ ...house, qty: 3 }]);
      await page.waitForFunction(() => document.querySelector('#bag-count')?.textContent === '3');
      if (process.env.CART_FOCUS_SCREENSHOTS) {
        await page.screenshot({ path: process.env.CART_FOCUS_SCREENSHOTS + `/cart-${width}.png` });
      }
      assert.equal(await active(keepShopping), true, 'an unrelated basket change must not switch Keep shopping to Checkout');

      const decrease = dialog.getByRole('button', { name: /Decrease quantity for House Blend/ });
      const increase = dialog.getByRole('button', { name: /Increase quantity for House Blend/ });
      await decrease.focus();
      await update([{ ...house, qty: 1 }]);
      await page.waitForFunction(() => document.querySelector('#bag-count')?.textContent === '1');
      assert.equal(await decrease.isDisabled(), true);
      assert.equal(await active(increase), true, 'use the other quantity action for the same coffee when the focused one becomes disabled');

      await update([{ ...house, id: 'roasters-blend', qty: 2 }]);
      await dialog.getByRole('heading', { name: 'Roasters Blend', exact: true }).waitFor();
      assert.equal(await active(dialog.getByRole('button', { name: 'Close', exact: true })), true, 'when the focused row disappears, use a neutral action');
    } finally {
      await context.close();
    }
  });
}

for (const width of [393, 1440]) {
  test(`order history keeps the receipt link focused when stock arrives (${width}px)`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 850 }, isMobile: width < 500, hasTouch: width < 500, reducedMotion: 'reduce',
    });
    const requested = Promise.withResolvers(), release = Promise.withResolvers();
    try {
      const product = products.find(product => product.id === 'house-blend');
      const order = {
        ...checkoutOrder, createdAt: '2026-11-28T13:00:00Z', paymentMode: 'test',
        lines: [{ id: product.id, size: '250g', grind: 'Whole bean', qty: 1, unitPrice: 1050, product }],
      };
      await context.route('**/api/account', route => route.fulfill({ json: { ...aliceCheckout, orders: [order] } }));
      await context.route('**/api/retail/products', async route => {
        requested.resolve();
        await release.promise;
        return route.fulfill({ json: { products: products.map(p => p.id === product.id ? { ...p, available: false } : p) } });
      });
      const page = await context.newPage();
      await page.goto(server.base + '/account/');
      const disclosure = page.locator('[data-order-reference="SC-0123ABCD"]');
      await disclosure.locator('summary').first().press('Enter');
      await requested.promise;
      const receipt = disclosure.getByRole('link', { name: 'View receipt SC-0123ABCD' });
      await receipt.focus();
      assert.equal(await receipt.evaluate(node => node === document.activeElement), true);
      release.resolve();
      await disclosure.getByText('Some items are unavailable').waitFor();
      assert.equal(await disclosure.getByRole('button', { name: /^Order again/ }).count(), 0);
      assert.equal(await disclosure.evaluate(node => node.open), true);
      await receipt.scrollIntoViewIfNeeded();
      if (process.env.RETAIL_ACCOUNT_STOCK_EVIDENCE) await page.screenshot({
        path: process.env.RETAIL_ACCOUNT_STOCK_EVIDENCE + '/' + width + '.png',
      });
      assert.equal(await receipt.evaluate(node => node === document.activeElement), true, 'stock refresh must not replace the focused receipt link');
      await page.keyboard.press('Tab');
      const help = disclosure.getByRole('link', { name: 'Get order help for SC-0123ABCD' });
      assert.equal(await help.evaluate(node => node === document.activeElement), true);
    } finally {
      release.resolve();
      await context.close();
    }
  });
}

test('the storefront menu dismisses when leaving it by keyboard, pointer or desktop resize', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  try {
    await page.goto(server.base + '/about/');
    const toggle = page.getByRole('button', { name: 'Menu', exact: true });
    const menu = page.getByRole('navigation', { name: 'Mobile navigation' });
    await toggle.click();
    await menu.getByRole('link', { name: 'My account' }).focus();
    await page.keyboard.press('Tab');
    await menu.waitFor({ state: 'hidden' });
    const search = page.getByRole('link', { name: 'Search for coffee' });
    assert.equal(await search.evaluate(node => node === document.activeElement), true);

    await toggle.click();
    // Hit non-focusable page content outside the dropdown.
    const bounds = await menu.boundingBox();
    await page.mouse.click(4, Math.ceil(bounds.y + bounds.height) + 6);
    await menu.waitFor({ state: 'hidden' });

    await toggle.press('Enter');
    await page.keyboard.press('Tab');
    const mobileShop = menu.getByRole('link', { name: 'Shop coffee', exact: true });
    assert.equal(await mobileShop.evaluate(node => node === document.activeElement), true);
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.waitForFunction(() => document.querySelector('#menu-button').getAttribute('aria-expanded') === 'false');
    const desktopShop = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Shop coffee', exact: true });
    assert.equal(await desktopShop.evaluate(node => node === document.activeElement), true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.activeElement === document.querySelector('#menu-button'), null, { timeout: 4000 });
    assert.equal(await menu.isVisible(), false);
  } finally { await page.close(); }
});

for (const width of [390, 1280]) {
  test(`checkout keeps the current action focused when another tab changes the cart at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 840 }, reducedMotion: 'reduce' });
    try {
      await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
      const page = await context.newPage(), other = await context.newPage();
      await other.goto(server.base + '/about/');
      const quantity = qty => other.evaluate(([key, qty]) => localStorage.setItem(key, JSON.stringify([
        { id: 'house-blend', size: '250g', grind: 'Whole bean', qty },
      ])), [cartKey, qty]);
      await quantity(1);
      await page.goto(server.base + '/checkout/');
      const review = page.getByRole('button', { name: 'Review order' });
      await page.locator('[form="retail-checkout-form"]:enabled').waitFor();
      const toggle = page.getByRole('button', { name: /Order summary/ });
      if (width < 500) await toggle.click();
      const controls = width < 500 ? [toggle, review] : [review];
      let qty = 1;
      for (const control of controls) {
        await control.focus();
        await quantity(++qty);
        await page.locator('.retail-checkout-lines small').filter({ hasText: 'Qty ' + qty }).waitFor();
        assert.equal(await control.evaluate(node => node === document.activeElement), true);
      }
    } finally { await context.close(); }
  });
}

test('an emptied basket keeps the checkout draft when items are added back in another tab', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    const page = await context.newPage(), other = await context.newPage();
    await other.goto(server.base + '/about/');
    const updateCart = qty => other.evaluate(([key, qty]) => localStorage.setItem(key, JSON.stringify(qty ? [
      { id: 'house-blend', size: '250g', grind: 'Whole bean', qty },
    ] : [])), [cartKey, qty]);
    await updateCart(1);
    await page.goto(server.base + '/checkout/');
    const name = page.getByLabel('Full name');
    await name.fill('Morgan Example');
    const address = page.getByLabel('Street address');
    await address.fill('14 Example Street');
    await updateCart(0);
    const emptyHeading = page.getByRole('heading', { name: 'Your cart is empty' });
    await emptyHeading.waitFor();
    assert.equal(await emptyHeading.evaluate(node => node === document.activeElement), true);
    await updateCart(2);
    await address.waitFor();
    assert.equal(await address.inputValue(), '14 Example Street');
    assert.equal(await name.inputValue(), 'Morgan Example');
    assert.equal(await page.locator('[data-checkout-focus]').evaluate(node => node === document.activeElement), true);
  } finally { await context.close(); }
});

test('stalled collection hours offer a retry and a successful check re-enables review', { timeout: 45000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 740 }, hasTouch: true });
  try {
    await context.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await context.addInitScript(key => localStorage.setItem(key, JSON.stringify([
      { id: 'house-blend', size: '250g', grind: 'Whole bean', qty: 1 },
    ])), cartKey);
    let requests = 0;
    await context.route('**/api/retail/collection*', route => {
      if (++requests === 1) return; // Hold the request open until the application times it out.
      return route.fulfill({ json: { today: '2026-12-06', date: '2026-12-06', cafes: [
        { id: 'dove-street', status: 'open', opens: '09:00', closes: '16:00', version: 1 },
      ] } });
    });
    const page = await context.newPage();
    await page.goto(server.base + '/checkout/?fulfilment=collection', { waitUntil: 'domcontentloaded' });
    const review = page.getByRole('button', { name: 'Review order' });
    const retry = page.locator('[data-retry-collection]');
    await page.getByText('Checking café opening hours…').waitFor();
    assert.equal(await review.isDisabled(), true);
    await retry.waitFor({ timeout: 13000 });
    await retry.click();
    await page.locator('[data-collection-preview]:visible').waitFor();
    assert.equal(requests, 2);
    assert.equal(await review.isEnabled(), true);
    assert.equal(await page.getByLabel('Collection date').evaluate(node => node === document.activeElement), true);
  } finally { await context.close(); }
});

test('a refreshed tasting flight distinguishes coffees that share the same image', async () => {
  const ctx = await browser.newContext();
  try {
    let catalogue = products.map(item => ['rocko', 'bom-jesus'].includes(item.id)
      ? { ...item, image: '/consumer-preview/assets/mark.svg' } : item);
    await ctx.route('**/api/retail/products', route => route.fulfill({ json: { products: catalogue } }));
    const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
    await ctx.route('**/coffee/p/roasters-tasting-flight/', route => route.fulfill({ contentType: 'text/html', body: template }));
    const page = await ctx.newPage();
    await page.goto(server.base + '/coffee/p/roasters-tasting-flight/');
    const form = page.locator('#retail-product-options');
    await form.waitFor();
    const rocko = page.getByRole('button', { name: /Ethiopia Rocko Mountain/ });
    const brazil = page.getByRole('button', { name: /Brazil Fazenda Bom Jesus/ });
    await rocko.press('Enter');
    await brazil.focus();
    for (const items of [catalogue, [...catalogue].reverse(), catalogue.filter(item => item.id !== 'bom-jesus')]) {
      catalogue = items;
      await recheckProductStock(page);
      assert.equal(await rocko.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-gallery-caption]').textContent(), await rocko.getAttribute('aria-label'));
      const expectedFocus = catalogue.some(item => item.id === 'bom-jesus') ? brazil : rocko;
      assert.equal(await expectedFocus.evaluate(node => node === document.activeElement), true);
    }
  } finally { await ctx.close(); }
});

async function recheckProductStock(page) {
  const originalForm = await page.locator('#retail-product-options').elementHandle();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await originalForm.waitForElementState('hidden');
  await originalForm.dispose();
}

for (const width of [390, 1440]) {
  test(`a stock refresh keeps the viewed photograph and keyboard position at ${width}px`, async () => {
    const ctx = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    try {
      let catalogue = products;
      await ctx.route('**/api/retail/products', route => route.fulfill({ json: { products: catalogue } }));
      const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
      await ctx.route('**/coffee/p/ethiopia-rocko-mountain-natural/', route => route.fulfill({ contentType: 'text/html', body: template }));
      const page = await ctx.newPage();
      await page.goto(server.base + '/coffee/p/ethiopia-rocko-mountain-natural/');
      const form = page.locator('#retail-product-options');
      await form.waitFor();
      const choices = page.locator('[data-gallery-index]');
      const main = page.locator('[data-gallery-main]');
      await choices.nth(1).press('Enter');
      const photo = await main.getAttribute('src');
      const caption = await page.locator('[data-gallery-caption]').textContent();
      await choices.nth(2).focus();
      await recheckProductStock(page);
      assert.equal(await main.getAttribute('src'), photo);
      assert.equal(await choices.nth(1).getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-gallery-caption]').textContent(), caption);
      assert.equal(await choices.nth(2).evaluate(node => node === document.activeElement), true);

      const story = page.getByText('Read the producer story', { exact: true });
      await story.press('Enter');
      await recheckProductStock(page);
      assert.equal(await story.evaluate(node => node.parentElement.open), true);
      assert.equal(await story.evaluate(node => node === document.activeElement), true);
      const shipping = page.getByRole('link', { name: 'UK delivery and returns' });
      await shipping.focus();
      await recheckProductStock(page);
      assert.equal(await shipping.evaluate(node => node === document.activeElement), true);
      assert.equal(await story.evaluate(node => node.parentElement.open), true);

      const cart = page.getByRole('button', { name: /^Cart\b/ });
      await cart.focus();
      await recheckProductStock(page);
      assert.equal(await main.getAttribute('src'), photo);
      assert.equal(await cart.evaluate(node => node === document.activeElement), true);

      await choices.nth(1).focus();
      catalogue = products.filter(item => item.id !== 'rocko');
      await recheckProductStock(page);
      const currentCoffees = page.getByRole('link', { name: 'Shop our current coffees' });
      await currentCoffees.waitFor();
      assert.equal(await currentCoffees.evaluate(node => node === document.activeElement), true);
    } finally { await ctx.close(); }
  });

  test(`returning to a product rechecks stock and keeps the selected purchase options at ${width}px`, { timeout: 45000 }, async () => {
    const ctx = await browser.newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    let releaseStock;
    const holdStock = new Promise(resolve => { releaseStock = resolve; });
    let releaseRetry;
    const holdRetry = new Promise(resolve => { releaseRetry = resolve; });
    try {
      let checks = 0;
      const product = products.find(item => item.id === 'rocko');
      const original = { ...product, available: true, prices: { '250g': 900, '500g': 1375 } };
      const updated = { ...original, prices: { '250g': 950, '500g': 1500 } };
      await ctx.route('**/api/retail/products', async route => {
        checks++;
        if (checks === 2) await holdStock;
        if (checks === 3 || checks === 4) return route.fulfill({ status: 503, json: {} });
        if (checks === 5) await holdRetry;
        const result = checks === 1 ? original : checks === 5 ? { ...updated, prices: { '250g': 950 } } : updated;
        return route.fulfill({ json: { products: [result] } });
      });
      const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
      await ctx.route('**/coffee/p/ethiopia-rocko-mountain-natural/', route => route.fulfill({ contentType: 'text/html', body: template }));
      const page = await ctx.newPage();
      await page.goto(server.base + '/coffee/p/ethiopia-rocko-mountain-natural/');
      const form = page.locator('#retail-product-options'), total = form.locator('[data-product-total]');
      const quantity = form.getByLabel('Quantity'), grind = form.getByLabel('Grind');
      await form.locator('[name=size][value="500g"]').check();
      await grind.selectOption('Filter / Medium');
      await quantity.fill('3');
      assert.equal(await total.textContent(), '£41.25');
      const lookup = page.waitForRequest(request => request.url().endsWith('/api/retail/products'));
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await lookup;
      await quantity.press('Enter');
      assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '[]'), cartKey), [],
        'a restored product must wait for current stock before accepting a purchase');
      releaseStock();
      await page.getByText('Checking coffee availability…').waitFor({ state: 'hidden' });
      assert.deepEqual(await form.evaluate(node => [node.elements.size.value, node.elements.grind.value, node.elements.quantity.value]),
        ['500g', 'Filter / Medium', '3'], 'a background stock check retains the buyer’s selection');
      assert.equal(await total.textContent(), '£45.00', 'price uses the new catalogue and selected quantity');
      assert.equal(await quantity.evaluate(node => node === document.activeElement), true, 'typing can continue in the same field');
      await form.getByRole('button', { name: 'Add to cart' }).click();
      await page.getByRole('dialog', { name: 'Your cart' }).waitFor();
      assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey),
        [{ id: 'rocko', size: '500g', grind: 'Filter / Medium', qty: 3 }]);

      await page.keyboard.press('Escape');
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      const retry = page.getByRole('button', { name: 'Try again', exact: true });
      await retry.waitFor();
      assert.equal(await form.count(), 0);
      assert.equal(await retry.evaluate(node => node === document.activeElement), true, 'failed verification moves focus from the removed form to retry');
      const refused = page.waitForResponse(response => response.url().endsWith('/api/retail/products') && response.status() === 503);
      await retry.press('Enter');
      await refused;
      await page.getByText('We couldn’t check coffee availability.').waitFor();
      assert.equal(await retry.evaluate(node => node === document.activeElement), true, 'a further refusal keeps the retry focused');
      const retried = page.waitForRequest(request => request.url().endsWith('/api/retail/products'));
      await retry.press('Enter');
      await retried;
      await retry.press('Enter');
      const other = page.getByRole('button', { name: /^Cart,/ }).first();
      if (width === 1440) await other.focus();
      releaseRetry();
      await form.getByRole('alert').filter({ hasText: 'Your previous option is unavailable' }).waitFor();
      assert.deepEqual(await form.evaluate(node => [node.elements.size.value, node.elements.grind.value, node.elements.quantity.value]),
        ['250g', 'Filter / Medium', '3'], 'a withdrawn option is identified and other choices survive the retry');
      assert.equal(await total.textContent(), '£28.50');
      assert.equal(checks, 5);
      if (width === 1440) assert.equal(await other.evaluate(node => node === document.activeElement), true);
      else assert.equal(await form.evaluate(node => node.contains(document.activeElement)), true);
    } finally { releaseStock(); releaseRetry(); await ctx.close(); }
  });
}

for (const example of [
  { name: 'Finder grind', id: 'rocko', slug: 'ethiopia-rocko-mountain-natural', query: '?grind=Filter%20%2F%20Medium',
    initial: { prices: { '250g': 900 }, grinds: ['Whole bean', 'Filter / Medium'] }, change: { grinds: ['Whole bean'] },
    expected: { size: '250g', grind: 'Whole bean' }, label: 'Use 250 g · Beans instead' },
  { name: 'default accessory size', id: 'strangers-coffee-tea-towel', slug: 'strangers-coffee-tea-towel', query: '',
    initial: { prices: { Small: 900, Large: 1200 }, grinds: ['N/A'] }, change: { prices: { Large: 1200 } },
    expected: { size: 'Large', grind: 'N/A' }, label: 'Use Large instead' },
]) {
  test(`a withdrawn ${example.name} needs confirmation before adding the replacement`, async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, reducedMotion: 'reduce' });
    try {
      const original = { ...products.find(item => item.id === example.id), ...example.initial, available: true };
      let current = original;
      await ctx.route('**/api/retail/products', route => route.fulfill({ json: { products: [current] } }));
      const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
      await ctx.route('**/coffee/p/**', route => route.fulfill({ contentType: 'text/html', body: template }));
      const page = await ctx.newPage();
      await page.goto(server.base + '/coffee/p/' + example.slug + '/' + example.query);
      const form = page.locator('#retail-product-options');
      const add = form.getByRole('button', { name: 'Add to cart' });
      await add.focus();
      assert.equal(await form.locator('[name=replacement]').isVisible(), false);
      const preferences = form.getByRole('checkbox', { name: 'Remember my coffee choices on this device' });
      if (original.category === 'accessory') assert.equal(await preferences.count(), 0);
      else assert.equal(await preferences.isChecked(), false);
      current = { ...original, ...example.change };
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      const confirm = form.getByRole('checkbox', { name: example.label });
      await confirm.waitFor();
      await page.keyboard.press('Enter');
      const basket = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '[]'), cartKey);
      assert.deepEqual(await basket(), [], 'the previously focused Add button cannot silently add a replacement');
      await form.getByLabel('Quantity').fill('2');
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await page.waitForFunction(() => !document.querySelector('.checkout-note [role=status]'));
      await form.getByLabel('Quantity').press('Enter');
      assert.deepEqual(await basket(), [], 'changing quantity and loading fresh stock do not accept the replacement');
      await confirm.check();
      await add.click();
      await page.getByRole('dialog', { name: 'Your cart' }).waitFor();
      assert.deepEqual(await basket(), [{ id: example.id, ...example.expected, qty: 2 }]);
    } finally { await ctx.close(); }
  });
}

for (const width of [393, 1440]) {
  test(`closing the refreshed tasting flight cart restores the purchase action at ${width}px`, async () => {
    const mobile = width === 393;
    const ctx = await browser.newContext({ viewport: { width, height: 800 }, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce' });
    try {
      const id = 'roasters-tasting-flight';
      const flight = products.find(item => item.id === id);
      let catalogue = products;
      let available = true;
      await ctx.route('**/api/retail/products', route => available
        ? route.fulfill({ json: { products: catalogue } })
        : route.fulfill({ status: 503, json: {} }));
      const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
      await ctx.route('**/coffee/p/roasters-tasting-flight/', route => route.fulfill({ contentType: 'text/html', body: template }));
      const page = await ctx.newPage();
      await page.goto(server.base + '/coffee/');
      const productLink = page.getByRole('link', { name: 'View details · Roaster’s Tasting Flight' });
      if (mobile) await productLink.tap();
      else await productLink.press('Enter');
      const form = page.locator('#retail-product-options');
      const quantity = form.getByLabel('Quantity');
      const add = form.getByRole('button', { name: 'Add to cart' });
      const cart = page.getByRole('dialog', { name: 'Your cart' });
      const close = cart.getByRole('button', { name: 'Close', exact: true });
      const openCart = async () => {
        await quantity.fill('2');
        if (mobile) await add.tap();
        else await quantity.press('Enter');
        await cart.waitFor();
      };
      const dismissCart = async () => {
        if (mobile) await close.tap();
        else await page.keyboard.press('Escape');
        await cart.waitFor({ state: 'hidden' });
      };
      await openCart();
      catalogue = products.map(item => item.id === id ? { ...flight, prices: { '300g': 1800 } } : item);
      await recheckProductStock(page);
      assert.equal(await cart.locator('.cart-line .line-price').textContent(), '£36.00');
      await dismissCart();
      assert.equal(await add.evaluate(node => node === document.activeElement), true);
      assert.equal(await quantity.inputValue(), '2');
      assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey),
        [{ id, size: '300g', grind: 'Whole bean', qty: 2 }]);

      await openCart();
      available = false;
      await recheckProductStock(page);
      const retry = page.getByRole('button', { name: 'Try again', exact: true });
      await dismissCart();
      assert.equal(await retry.evaluate(node => node === document.activeElement), true);
      available = true;
      if (mobile) await retry.tap();
      else await page.keyboard.press('Enter');
      await add.waitFor();
      assert.equal(await quantity.inputValue(), '2');

      await openCart();
      catalogue = mobile ? products.map(item => item.id === id ? { ...flight, available: false } : item)
        : products.filter(item => item.id !== id);
      await recheckProductStock(page);
      await dismissCart();
      const browse = page.getByRole('link', { name: mobile ? 'Browse in-stock coffees' : 'Shop our current coffees' });
      assert.equal(await browse.evaluate(node => node === document.activeElement), true);
    } finally { await ctx.close(); }
  });
}

for (const [journey, viewport] of [
  ['filtered shelf on desktop', { width: 1440, height: 800 }],
  ['finder quick view on mobile', { width: 393, height: 800 }],
]) {
  test(`View the coffee carries the current quick-view choices from the ${journey}`, async () => {
    const mobile = viewport.width === 393;
    const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce' });
    try {
      const coffee = { ...products.find(item => item.id === 'rocko'), available: true,
        prices: { '250g': 900, '500g': 1500 }, grinds: ['Whole bean', 'Filter / Medium', 'Espresso / Fine'] };
      let current = coffee;
      await ctx.route('**/api/retail/products', route => route.fulfill({ json: { products: [current] } }));
      const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
      await ctx.route('**/coffee/p/**', route => route.fulfill({ contentType: 'text/html', body: template }));
      const page = await ctx.newPage();
      await page.goto(server.base + '/coffee/?taste=Fruity&inStock=1&sort=price-desc');
      const quickView = page.getByRole('button', { name: /Quick view Ethiopia Rocko Mountain/ });
      await quickView.waitFor();

      if (mobile) {
        await page.getByRole('button', { name: 'Menu', exact: true }).tap();
        await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('button', { name: 'Find my coffee' }).tap();
        const finder = page.getByRole('dialog', { name: 'Find my coffee' });
        await finder.getByRole('radio', { name: /^Filter/ }).tap();
        await finder.getByRole('button', { name: 'Continue to taste' }).tap();
        await finder.getByRole('radio', { name: /^Bright & fruity/ }).tap();
        await finder.getByRole('button', { name: 'Find my match' }).tap();
        // Finder currently offers direct links. Exercise the quick-view trigger the app still supports.
        const match = finder.getByRole('link', { name: 'Coffee details' });
        await match.evaluate(link => {
          const button = document.createElement('button');
          button.dataset.match = link.dataset.finderProduct;
          button.textContent = 'Open match quick view';
          link.replaceWith(button);
        });
        await finder.getByRole('button', { name: 'Open match quick view' }).tap();
      } else {
        // Open immediately after a search edit, before the debounced URL sync.
        await page.getByRole('searchbox', { name: 'Search coffees' }).fill('rocko');
        await quickView.press('Enter');
      }

      const drawer = page.getByRole('dialog', { name: coffee.name });
      const smallBag = drawer.getByRole('radio', { name: '250 g', exact: true });
      const largeBag = drawer.getByRole('radio', { name: '500 g', exact: true });
      assert.equal(await smallBag.getAttribute('aria-describedby'), 'quick-view-price-0');
      assert.equal(await largeBag.getAttribute('aria-describedby'), 'quick-view-price-1');
      assert.equal(await drawer.locator('#quick-view-price-0').textContent(), '£9.00');
      assert.equal(await drawer.locator('#quick-view-price-1').textContent(), '£15.00');
      await largeBag.check();
      await drawer.getByLabel('Grind').selectOption('Espresso / Fine');
      const increase = drawer.getByRole('button', { name: /^Increase quantity/ });
      await increase.click();
      await increase.click();
      await drawer.getByRole('button', { name: 'Add to cart · £45.00' }).waitFor();
      current = { ...coffee, prices: { ...coffee.prices, '500g': 1600 } };
      await drawer.getByRole('link', { name: 'View the coffee' }).click();

      const form = page.locator('#retail-product-options');
      await form.waitFor();
      assert.deepEqual(await form.evaluate(node => [node.elements.size.value, node.elements.grind.value, node.elements.quantity.value]),
        ['500g', 'Espresso / Fine', '3']);
      const total = form.locator('[data-product-total]');
      const summary = form.locator('[data-product-selection]');
      assert.equal(await total.textContent(), '£48.00');
      assert.equal(await summary.textContent(), '3 × 500 g · Espresso / Fine');
      assert.equal(await form.locator('[name=replacement]').isVisible(), false);
      assert.equal(await form.getByRole('checkbox', { name: 'Remember my coffee choices on this device' }).isChecked(), false);
      if (mobile) {
        const quantity = form.getByLabel('Quantity');
        await quantity.fill('1');
        assert.equal(await summary.textContent(), '500 g · Espresso / Fine');
        assert.equal(await total.textContent(), '£16.00');
        await quantity.fill('100');
        assert.equal(await summary.textContent(), '500 g · Espresso / Fine');
        assert.equal(await total.textContent(), '—');
        await quantity.fill('2');
        assert.equal(await summary.textContent(), '2 × 500 g · Espresso / Fine');
        assert.equal(await total.textContent(), '£32.00');
      }
      if (!mobile) {
        await form.getByRole('button', { name: 'Add to cart' }).click();
        const cart = page.getByRole('dialog', { name: 'Your cart' });
        await cart.waitFor();
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey),
          [{ id: coffee.id, size: '500g', grind: 'Espresso / Fine', qty: 3 }]);
        await page.keyboard.press('Escape');
        await cart.waitFor({ state: 'hidden' });
        const back = page.getByRole('link', { name: 'Back to results' });
        await page.waitForFunction(() => document.querySelector('.retail-product-crumb a')?.href.includes('sort=price-desc'));
        const target = new URL(await back.getAttribute('href'), server.base);
        assert.deepEqual(Object.fromEntries(target.searchParams), { taste: 'Fruity', q: 'rocko', inStock: '1', sort: 'price-desc' });
        await back.press('Enter');
        await quickView.waitFor();
        const section = page.locator('#coffee');
        assert.equal(await section.evaluate(node => node === document.activeElement), true);
        await page.keyboard.press('Tab');
        const search = page.getByRole('searchbox', { name: 'Search coffees' });
        assert.equal(await search.evaluate(node => node === document.activeElement), true);
        assert.equal(await search.inputValue(), 'rocko');
        assert.equal(await page.getByRole('combobox', { name: 'Sort products' }).inputValue(), 'price-desc');
      }
    } finally { await ctx.close(); }
  });
}

test('quick-view links recheck withdrawn selections and reject invalid or reassigned choices', async () => {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  try {
    const coffee = { ...products.find(item => item.id === 'rocko'), available: true,
      prices: { '250g': 900, '500g': 1500 }, grinds: ['Whole bean', 'Filter / Medium'] };
    let current = coffee;
    await ctx.route('**/api/retail/products', route => route.fulfill({ json: { products: [current] } }));
    const template = await readFile(new URL('../public/consumer-preview/product/index.html', import.meta.url), 'utf8');
    await ctx.route('**/coffee/p/**', route => route.fulfill({ contentType: 'text/html', body: template }));
    const page = await ctx.newPage();
    await page.goto(server.base + '/coffee/');
    await page.getByRole('button', { name: /Quick view Ethiopia Rocko Mountain/ }).tap();
    const drawer = page.getByRole('dialog', { name: coffee.name });
    await drawer.getByRole('radio', { name: '500 g' }).check();
    await drawer.getByLabel('Grind').selectOption('Filter / Medium');
    await drawer.getByRole('button', { name: /^Increase quantity/ }).tap();
    const details = drawer.getByRole('link', { name: 'View the coffee' });
    const link = new URL(await details.getAttribute('href'), server.base);
    current = { ...coffee, prices: { '250g': 900 } };
    await details.tap();

    const form = page.locator('#retail-product-options');
    const options = () => form.evaluate(node => [node.elements.size.value, node.elements.grind.value, node.elements.quantity.value]);
    const basket = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '[]'), cartKey);
    const add = form.getByRole('button', { name: 'Add to cart' });
    await form.getByRole('alert').filter({ hasText: 'Your previous option is unavailable' }).waitFor();
    assert.deepEqual(await options(), ['250g', 'Filter / Medium', '2']);
    assert.equal(await form.locator('[data-product-total]').textContent(), '£18.00');
    await add.tap();
    assert.deepEqual(await basket(), []);

    current = { ...coffee, available: false };
    await page.goto(link.href);
    await page.getByText('Currently unavailable').waitFor();
    assert.equal(await form.count(), 0);

    const invalidLink = new URL(link.href);
    invalidLink.searchParams.set('size', '__proto__');
    invalidLink.searchParams.set('grind', 'Unknown');
    invalidLink.searchParams.set('qty', '1e2');
    current = coffee;
    await page.goto(invalidLink.href);
    await form.getByRole('alert').filter({ hasText: 'Your previous option is unavailable' }).waitFor();
    assert.deepEqual(await options(), ['250g', 'Whole bean', '1']);
    await add.tap();
    assert.deepEqual(await basket(), []);

    current = { ...coffee, id: 'ethiopia-rocko-mountain-natural', name: 'Replacement coffee' };
    await page.goto(link.href);
    await page.getByRole('heading', { name: 'Replacement coffee' }).waitFor();
    const confirm = form.getByRole('checkbox', { name: 'Use 250 g · Beans instead' });
    await confirm.waitFor();
    assert.deepEqual(await options(), ['250g', 'Whole bean', '1']);
    await add.tap();
    assert.deepEqual(await basket(), []);
    await confirm.check();
    await add.tap();
    await page.getByRole('dialog', { name: 'Your cart' }).waitFor();
    assert.deepEqual(await basket(), [{ id: current.id, size: '250g', grind: 'Whole bean', qty: 1 }]);
  } finally { await ctx.close(); }
});

test('closing the refreshed quick-view cart returns to the same coffee on the shelf', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 800 }, reducedMotion: 'reduce' });
  try {
    let catalogue = products;
    await ctx.route('**/api/retail/products', route => route.fulfill({ json: { products: catalogue } }));
    const page = await ctx.newPage();
    await page.goto(server.base + '/coffee/');
    const quickView = page.getByRole('button', { name: /Quick view Ethiopia Rocko Mountain/ });
    for (const soldOut of [false, true]) {
      await quickView.press('Enter');
      await page.getByRole('button', { name: /^Add to cart/ }).press('Enter');
      const cart = page.getByRole('dialog', { name: 'Your cart' });
      await cart.waitFor();
      catalogue = [...catalogue].reverse().map(product => soldOut && product.id === 'rocko'
        ? { ...product, available: false } : product);
      const original = await quickView.elementHandle();
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await original.waitForElementState('hidden');
      await original.dispose();
      await page.keyboard.press('Escape');
      await cart.waitFor({ state: 'hidden' });
      const target = soldOut ? page.getByRole('link', { name: /^View coffee · Ethiopia Rocko Mountain/ }) : quickView;
      assert.equal(await target.evaluate(node => node === document.activeElement), true);
    }
  } finally { await ctx.close(); }
});

test('a mobile shipping contents link closes the index and focuses the clause', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 740 }, reducedMotion: 'reduce' });
  try {
    await page.goto(server.base + '/shipping/');
    const contents = page.locator('.support-index-small');
    await contents.locator('summary').press('Enter', { timeout: 4000 });
    await contents.getByRole('link', { name: 'Lost or Missing Parcels' }).press('Enter');
    await page.waitForURL('**/shipping/#lost-or-missing-parcels');
    assert.equal(await contents.evaluate(node => node.open), false);
    const clause = page.getByRole('heading', { name: /^Lost or Missing Parcels/ });
    assert.equal(await clause.evaluate(node => node === document.activeElement), true);
    assert.ok(await clause.evaluate(node =>
      node.getBoundingClientRect().top >= document.querySelector('.site-header').getBoundingClientRect().bottom));
  } finally { await page.close(); }
});

test('brew timer resumes after a persisted page restore and stays paused if paused before leaving', { timeout: 30000 }, async () => {
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
    await page.goto(server.base + '/brewguides/');
    const timer = page.locator('#espresso .recipe-timer');
    const remaining = timer.getByRole('timer');
    const transition = type => page.evaluate(eventType => {
      window.dispatchEvent(new PageTransitionEvent(eventType, { persisted: true }));
    }, type);

    await timer.getByRole('button', { name: 'Start timer' }).press('Enter');
    await page.clock.runFor(5000);
    assert.equal(await remaining.textContent(), '0:25');
    await transition('pagehide');
    await page.clock.fastForward(10000);
    assert.equal(await remaining.textContent(), '0:25');
    await transition('pageshow');
    assert.equal(await remaining.textContent(), '0:15');
    await page.clock.runFor(5000);
    assert.equal(await remaining.textContent(), '0:10');
    await page.clock.runFor(10000);
    assert.equal(await remaining.textContent(), '0:00');
    assert.equal(await timer.getByRole('status').textContent(), 'Brew complete.');

    await timer.getByRole('button', { name: 'Brew again' }).press('Enter');
    await page.clock.runFor(5000);
    await timer.getByRole('button', { name: 'Pause' }).press('Enter');
    await transition('pagehide');
    await page.clock.fastForward(30000);
    await transition('pageshow');
    await page.clock.runFor(5000);
    assert.equal(await remaining.textContent(), '0:25');
    assert.equal(await timer.getByRole('button', { name: 'Resume' }).isVisible(), true);
  } finally { await ctx.close(); }
});
