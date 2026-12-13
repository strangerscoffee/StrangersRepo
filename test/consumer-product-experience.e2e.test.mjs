import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { admin, editorPath, openLocalBrowser, retail, startEditorFixture } from './editor-integration-fixture.mjs';
import { emptyDocument } from '../public/consumer-preview/assets/editor-model.js';
import { productPageView } from '../public/consumer-preview/assets/product-page.js';
import { products } from '../public/consumer-preview/assets/products.js';

const cherry = '/coffee/p/ethiopia-cherry-bomb/';
let fixture, browser;

before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

for (const width of [390, 1440]) {
  test(`tasting, origin, bag preview and recipe remain usable when stock refreshes at ${width}px`, async () => {
    const context = await openLocalBrowser(fixture, browser, { width, height: 880 });
    try {
      const page = await context.newPage();
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: width === 390 ? 'dark' : 'light' });
      await page.goto(retail + cherry);
      const size = page.getByRole('radio', { name: /1 kg/ });
      await size.waitFor();
      await size.check();
      const bag = page.locator('[data-pack-weight]');
      assert.equal(await bag.textContent(), '1 kg');
      assert.equal(await bag.evaluate(node => node.getAnimations().length), 0);
      const photo = page.getByRole('button', { name: /Rows of raised drying beds/ });
      await photo.press('Enter');
      assert.equal(await bag.isVisible(), false);
      assert.match(await page.locator('[data-origin-photo]').getAttribute('src'), /ethiopia-cherry-bomb-3\.webp$/);

      const note = page.getByRole('button', { name: 'White Peach', exact: true });
      await note.press('Enter');
      assert.equal(await note.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-taste-title]').textContent(), 'White Peach');

      const method = page.getByRole('button', { name: 'AeroPress', exact: true });
      await method.press('Enter');
      assert.deepEqual(await page.locator('[data-brew-stats] dd').allTextContents(), ['12 g', '200 g', 'Medium', '2:30']);
      const guide = page.locator('[data-brew-guide]');
      assert.equal(await guide.getAttribute('href'), '/brewguides/#aeropress');

      const priorForm = await page.locator('#retail-product-options').elementHandle();
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      await priorForm.waitForElementState('hidden');
      await priorForm.dispose();
      assert.equal(await note.getAttribute('aria-pressed'), 'true');
      assert.equal(await size.isChecked(), true);
      assert.equal(await photo.getAttribute('aria-pressed'), 'true');
      assert.equal(await method.getAttribute('aria-pressed'), 'true');
      assert.equal(await method.evaluate(node => node === document.activeElement), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await guide.press('Enter');
      await page.waitForURL(retail + '/brewguides/#aeropress');
      assert.equal(await page.locator('#aeropress h2').textContent(), 'Aeropress');
    } finally { await context.close(); }
  });
}

test('custom catalogue products use merchant copy and a compatible recipe', () => {
  const standalone = {
    id: 'new-coffee', name: 'New coffee', image: '/consumer-preview/assets/roastery.webp',
    shortCopy: 'New copy', notes: ['Mulberry', '<Stone fruit>'], story: 'The new producer story.',
    grinds: ['Espresso / Fine'], prices: { '500g': 1600 }, profile: 'Fruity',
  };
  const view = productPageView(standalone.id, '', true, [standalone]);
  assert.match(view.markup, /&lt;Stone fruit&gt;/);
  assert.match(view.markup, /The new producer story\./);
  assert.match(view.markup, /data-brew-method="espresso" data-brew-recommended/);
  assert.doesNotMatch(view.markup, /data-origin-photo/);
  const changedOrigin = { ...products.find(product => product.id === 'cherry-bomb'), country: 'Rwanda', region: 'New region', story: 'The new lot.' };
  const changed = productPageView(changedOrigin.id, '', true, [changedOrigin]);
  assert.match(changed.markup, /The new lot\./);
  assert.doesNotMatch(changed.markup, /Megadu|data-origin-photo/);
  const accessory = { ...standalone, category: 'accessory' };
  const gift = productPageView(accessory.id, '', true, [accessory]);
  assert.doesNotMatch(gift.markup, /id="(coffee-origin|coffee-recipe|tasting-profile)"/);
});

test('published editor note, origin image and brew link overrides remain in use during interaction', async () => {
  const state = await fixture.request(admin, editorPath, 'GET', undefined, fixture.cookie).then(response => response.json());
  const document = emptyDocument();
  document.pages['product:cherry-bomb'] = { fields: {
    'note-1': 'Cherry jam',
    'gallery-1': 'asset:roastery.webp',
    'gallery-1-alt': 'Inside the roastery',
    'brew-image': 'asset:extraction.webp',
    'brew-image-alt': 'Espresso poured at the roastery',
    'brew-link': '/about/',
  } };
  const save = await fixture.request(admin, editorPath, 'PUT', { revision: state.revision, document }, fixture.cookie);
  assert.equal(save.status, 200);
  const { revision } = await save.json();
  const publish = await fixture.request(admin, editorPath + '/publish', 'POST', { revision }, fixture.cookie);
  assert.equal(publish.status, 200);

  const context = await openLocalBrowser(fixture, browser, { width: 1280, height: 880 });
  try {
    const page = await context.newPage();
    await page.goto(retail + cherry);
    await page.getByRole('button', { name: 'Cherry jam', exact: true }).waitFor();
    assert.equal(await page.locator('[data-taste-title]').textContent(), 'Cherry jam');
    const origin = page.locator('[data-origin-photo]');
    assert.match(await origin.getAttribute('src'), /roastery\.webp$/);
    assert.equal(await origin.getAttribute('alt'), 'Inside the roastery');
    await page.getByRole('button', { name: 'AeroPress', exact: true }).click();
    assert.equal(await page.locator('[data-brew-title]').textContent(), 'AeroPress');
    const brewImage = page.locator('[data-brew-photo]');
    assert.match(await brewImage.getAttribute('src'), /extraction\.webp$/);
    assert.equal(await brewImage.getAttribute('alt'), 'Espresso poured at the roastery');
    assert.equal(await page.locator('[data-brew-guide]').getAttribute('href'), '/about/');
  } finally { await context.close(); }
});

test('remembered coffee options follow explicit links and require confirmation if retired', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 900, height: 880 });
  try {
    const page = await context.newPage();
    const remember = page.getByRole('checkbox', { name: 'Remember my coffee choices on this device' });
    const large = page.getByRole('radio', { name: /1 kg/ });
    const small = page.getByRole('radio', { name: /250 g/ });
    const grind = page.getByLabel('Grind', { exact: true });
    await page.goto(retail + cherry);
    assert.equal(await remember.isChecked(), false);
    await remember.check();
    await large.check();
    await grind.selectOption('Filter / Medium');
    await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
    await page.getByRole('dialog', { name: 'Your cart' }).waitFor();

    await page.goto(retail + cherry + '?size=250g');
    await remember.waitFor();
    assert.equal(await small.isChecked(), true);
    assert.equal(await grind.inputValue(), 'Filter / Medium');
    await page.goto(retail + cherry + '?grind=Whole+bean');
    await remember.waitFor();
    assert.equal(await large.isChecked(), true);
    assert.equal(await grind.inputValue(), 'Whole bean');

    const current = products.map(product => product.id === 'cherry-bomb'
      ? { ...product, available: true, prices: { '250g': 1800 } } : { ...product, available: true });
    await page.route('**/api/retail/products', route => route.fulfill({ json: { products: current } }));
    await page.goto(retail + cherry);
    await remember.waitFor();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await page.getByText('Your previous option is unavailable.', { exact: false }).waitFor();
    assert.equal(await small.isChecked(), true);
    assert.equal(await grind.inputValue(), 'Filter / Medium');
    await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
    assert.equal(await page.getByRole('dialog', { name: 'Your cart' }).count(), 0);
    await remember.uncheck();
    await page.reload();
    await remember.waitFor();
    assert.equal(await remember.isChecked(), false);
    assert.equal(await grind.inputValue(), 'Whole bean');
    assert.equal(await page.getByRole('checkbox', { name: /instead/ }).count(), 0);
  } finally { await context.close(); }
});
