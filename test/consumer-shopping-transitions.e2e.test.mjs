import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { products } from '../public/consumer-preview/assets/products.js';
import { startServer } from './harness.mjs';

const host = 'preview.staffstrangerscoffee.com';
const cartKey = 'strangers-coffee-proposal.cart.v1';
let server, browser;
before(async () => {
  server = await startServer({ host, vars: { LEGACY_PREVIEW_HOST: host } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await server?.stop(); });

test('retail sign-in masks revealed passwords and takes a fresh email link in the same tab', async t => {
  const page = await browser.newPage({ viewport:{ width:320, height:740 }, reducedMotion:'reduce' });
  t.after(() => page.close());
  const first = 'A'.repeat(43), next = 'B'.repeat(42) + 'A';
  const submissions = [];
  await page.route('**/consumer-auth/reset', route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ status:503, json:{ message:'Try saving again.' } });
  });
  await page.goto(server.base + '/account/?mode=reset#token=' + first);
  const password = page.getByLabel('New password', { exact:true });
  await password.fill('first-test-password');
  await page.getByRole('button', { name:'Show password' }).click();
  assert.equal(await password.getAttribute('type'), 'text');
  assert.equal(await password.evaluate(input => input.spellcheck), false);
  await page.evaluate(() => dispatchEvent(new Event('blur')));
  assert.equal(await password.getAttribute('type'), 'password');
  assert.equal(await page.getByRole('button', { name:'Show password' }).getAttribute('aria-pressed'), 'false');
  assert.equal(await password.inputValue(), 'first-test-password');
  await Promise.all([
    page.waitForEvent('load'),
    page.evaluate(token => { location.hash = 'token=' + token; }, next)
  ]);
  await password.waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await password.inputValue(), '');
  await password.fill('second-test-password');
  await page.getByRole('button', { name:'Save password' }).click();
  await page.getByText('Try saving again.').waitFor();
  assert.deepEqual(submissions, [{ token:next, password:'second-test-password' }]);
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide', { persisted:true })));
  assert.equal(await password.inputValue(), '');
});

for (const width of [320, 1360]) {
  test(`a restored quick view reflects updated options and protects the cart at ${width}px`, { timeout:60000 }, async t => {
    const page = await browser.newPage({ viewport:{ width, height:800 }, isMobile:width < 500, hasTouch:width < 500, reducedMotion:'reduce' });
    t.after(() => page.close());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let catalogue = products;
    let offline = false;
    await page.route('**/api/retail/products', route => offline ? route.abort() : route.fulfill({ json:{ products:catalogue } }));
    const refresh = async changes => {
      catalogue = catalogue.map(product => product.id === 'rocko' ? { ...product, ...changes } : product);
      await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted:true })));
    };
    const fits = async name => {
      assert.ok(await page.locator('#dialog').evaluate(node => node.scrollWidth <= node.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth));
      if (process.env.SHOP_SCREENSHOT_DIR) await page.screenshot({ animations:'disabled', path:process.env.SHOP_SCREENSHOT_DIR+'/'+name+'-'+width+'.png' });
    };
    await page.goto(server.base + '/coffee/');
    const open = page.getByRole('button', { name:/Quick view Ethiopia Rocko Mountain/ });
    await open.click();
    const dialog = page.locator('#dialog');
    const grind = dialog.getByLabel('Grind', { exact:true });
    await dialog.getByRole('radio', { name:'500 g', exact:true }).check();
    await grind.selectOption('Espresso / Fine');
    await dialog.getByRole('button', { name:/Increase quantity/ }).click();
    offline = true;
    await refresh({});
    await dialog.getByText('We couldn’t check coffee availability.').waitFor();
    assert.equal(await dialog.getByRole('button', { name:/^Add to cart/ }).count(), 0);
    offline = false;
    await dialog.getByRole('button', { name:'Try again' }).click();
    await dialog.getByRole('button', { name:/^Add to cart/ }).waitFor();
    assert.equal(await grind.inputValue(), 'Espresso / Fine');
    assert.equal(await page.evaluate(key => localStorage.getItem(key), cartKey), null);
    await grind.focus();
    await refresh({ prices:{ '250g':1200, '500g':2500 } });
    await dialog.getByText(/options or price changed/).waitFor();
    await dialog.getByRole('button', { name:'Add to cart · £50.00' }).waitFor();
    assert.equal(await grind.inputValue(), 'Espresso / Fine');
    assert.ok(await grind.evaluate(node => node === document.activeElement));
    await fits('quick-view');
    await refresh({ grinds:['Whole bean'] });
    await dialog.getByText(/size or grind is no longer available/).waitFor();
    assert.equal(await dialog.locator('#add-to-bag').count(), 0);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), cartKey), null);
    await dialog.getByRole('button', { name:'Choose new options' }).click();
    assert.equal(await grind.inputValue(), 'Whole bean');
    await dialog.getByRole('button', { name:/^Add to cart/ }).click();
    await dialog.getByRole('link', { name:'Checkout', exact:true }).waitFor();
    await refresh({ available:false });
    await dialog.getByText(/Remove unavailable items/).waitFor();
    assert.equal(await dialog.getByText(/added to your cart/).count(), 0);
    assert.ok(await dialog.getByRole('button', { name:'Checkout', exact:true }).isDisabled());
    assert.ok(await dialog.getByRole('button', { name:/Increase quantity/ }).isDisabled());
    await fits('cart-unavailable');
    await dialog.getByRole('button', { name:/Remove Ethiopia Rocko Mountain/ }).click();
    await dialog.getByText('Your cart is empty.').waitFor();
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), cartKey), []);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name:/Quick view House Blend/ }).click();
    await dialog.getByRole('button', { name:/^Add to cart/ }).click();
    await dialog.getByRole('link', { name:'Checkout', exact:true }).click();
    await page.getByRole('button', { name:'Fill sample details' }).click();
    await page.getByRole('button', { name:'Review order' }).click();
    await page.getByRole('heading', { name:'Review your order' }).waitFor();
    await page.getByRole('button', { name:/^Cart,/ }).click();
    await dialog.getByRole('button', { name:/Increase quantity/ }).click();
    await dialog.getByRole('button', { name:'Resume checkout' }).click();
    await page.getByText('Your cart changed. Review your order again.').waitFor();
    assert.equal(await page.getByLabel('Full name').inputValue(), 'Jamie Reed');
    assert.equal(await page.getByRole('button', { name:'Place test order' }).count(), 0);
    await page.getByRole('button', { name:'Review order' }).click();
    await page.getByRole('heading', { name:'Review your order' }).waitFor();
    assert.equal(await page.locator('.retail-checkout-action-total strong').textContent(), '£24.50');
    assert.deepEqual(errors, []);
  });
}
