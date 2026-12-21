import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { admin, editorPath, openLocalBrowser, retail, startEditorFixture } from './editor-integration-fixture.mjs';
import { emptyDocument } from '../public/consumer-preview/assets/editor-model.js';
import { productPageView } from '../public/consumer-preview/assets/product-page.js';
import { products } from '../public/consumer-preview/assets/products.js';
import { hasBagScene } from '../public/consumer-preview/assets/bag-scenes.js';
import { noteDrawing } from '../public/consumer-preview/assets/note-drawings.js';

const cherry = '/coffee/p/ethiopia-cherry-bomb/';
let fixture, browser;

before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function artworkMotion(page, selector, running) {
  await page.waitForFunction(({ selector, running }) => {
    const artwork = document.querySelector(selector);
    return artwork && artwork.getAnimations({ subtree: true }).some(animation => animation.playState === 'running') === running;
  }, { selector, running }, { timeout: 5000 });
}

test('About artwork stops offscreen and respects the motion control and device preference', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 1360, height: 880 });
  try {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(retail + '/about/');
    const roastery = '[data-editorial-scene="roastery"]';
    const scene = page.locator(roastery);
    const visibleScene = page.locator(`${roastery}[data-editorial-visible]`);
    const heat = `${roastery} .editorial-heat`;
    await scene.scrollIntoViewIfNeeded({ timeout: 5000 });
    await artworkMotion(page, heat, true);

    await page.locator('.site-footer').scrollIntoViewIfNeeded();
    assert.ok(await scene.evaluate(node => node.getBoundingClientRect().bottom <= 0));
    await artworkMotion(page, heat, false);
    await scene.scrollIntoViewIfNeeded();
    await artworkMotion(page, heat, true);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await scene.scrollIntoViewIfNeeded();
    await visibleScene.waitFor({ timeout: 5000 });
    await artworkMotion(page, heat, false);
    assert.ok(await scene.locator('img').isVisible(), 'the photograph stays visible with motion disabled');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await artworkMotion(page, heat, true);
  } finally { await context.close(); }
});

test('new skyline, shop and brew artwork animate when brought into view on a phone', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 393, height: 852 }, false, { hasTouch: true });
  try {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const [path, scenes] of [
      ['/', [
        ['.home-hero-image', '.norwich .castle-pennant'],
        ['.norwich-finder-print', '.norwich-print-coffee-sheen'],
      ]],
      ['/coffee/', [['.norwich-shop-art', '.norwich-shop-art .norwich-shop-leaf']]],
      [cherry, [['.retail-product-figure', '.retail-product-figure .scene-spark']]],
      ['/brewguides/#aeropress', [['#aeropress .recipe-image', '#aeropress .brew-bloom']]],
    ]) {
      await page.goto(retail + path);
      for (const [stage, artwork] of scenes) {
        await page.locator(stage).scrollIntoViewIfNeeded({ timeout: 5000 });
        await artworkMotion(page, artwork, true);
      }
    }
  } finally { await context.close(); }
});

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

test('reference packaging uses each coffee’s print and the selected net weight', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 1200, height: 880 });
  try {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const artwork = page.locator('.retail-product-figure .norwich-pack');
    const printedWeights = stage => stage.locator('.norwich-pouch-weight').evaluateAll(weights =>
      weights.map(weight => getComputedStyle(weight, '::before').content));
    await page.goto(retail + '/coffee/p/brazil-fazenda-bom-jesus-natural/');
    await artwork.waitFor();
    assert.equal(await artwork.getAttribute('aria-hidden'), 'true');
    assert.match(await artwork.locator('.norwich-label-name').textContent(), /BrazilBom Jesus/);
    assert.equal(await artwork.locator('.norwich-label-notes').textContent(), 'Hazelnut, Milk Chocolate, Praline');
    assert.deepEqual(await artwork.locator('.norwich-label-facts > span').allTextContents(),
      ['ProcessNatural', 'Altitude1000 MASL', 'VarietyMundo Nuovo', 'LocationCristais Paulistas, Alta Mogiana']);
    assert.notEqual(await artwork.locator('.norwich-pouch-face').evaluate(face => getComputedStyle(face).clipPath), 'none');
    assert.deepEqual(await printedWeights(artwork), ['"250g NET"']);
    await page.getByRole('radio', { name: /1 kg/ }).check();
    assert.deepEqual(await printedWeights(artwork), ['"1kg NET"']);
    const coverPhoto = page.getByRole('img', { name: 'Brazil Fazenda Bom Jesus Natural', exact: true });
    assert.ok(await coverPhoto.isVisible());

    await page.getByRole('button', { name: /coffee label/i }).click();
    await artwork.waitFor({ state: 'detached' });
    assert.match(await page.locator('[data-gallery-main]').getAttribute('src'), /-detail\.webp$/);

    await page.goto(retail + '/coffee/p/roasters-tasting-flight/');
    await artwork.locator('.norwich-pouch').last().waitFor();
    assert.deepEqual(await artwork.locator('.norwich-label-name').allTextContents(), ['BrazilBom Jesus', 'EthiopiaRocko Mountain', 'ColombiaAnserma']);
    assert.deepEqual(await printedWeights(artwork), ['"100g NET"', '"100g NET"', '"100g NET"']);
    await page.getByRole('button', { name: 'Brazil Fazenda Bom Jesus Natural', exact: true }).click();
    await artwork.locator('.norwich-pouch').waitFor();
    assert.deepEqual(await printedWeights(artwork), ['"100g NET"']);

    await page.goto(retail + '/coffee/');
    await page.getByRole('button', { name: 'Quick view Brazil Fazenda Bom Jesus Natural' }).click();
    const drawer = page.getByRole('dialog');
    const quickPack = drawer.locator('.detail-media .norwich-pack');
    await quickPack.waitFor();
    await drawer.getByRole('radio', { name: /500 g/ }).check();
    assert.deepEqual(await printedWeights(quickPack), ['"500g NET"']);
    await drawer.getByRole('button', { name: /Add to cart/ }).click();
    const cartPack = drawer.locator('.cart-line .norwich-pack');
    await cartPack.locator('.norwich-pouch').waitFor();
    assert.deepEqual(await printedWeights(cartPack), ['"500g NET"']);
  } finally { await context.close(); }
});

test('every coffee has a scene and a drawing for each tasting note', () => {
  for (const { id, notes, country } of products.filter(product => product.country && product.category !== 'flight')) {
    assert.ok(hasBagScene(id), `${id} (${country}) has a scene`);
    for (const note of notes) assert.ok(noteDrawing(note), `${id}: ${note} has a drawing`);
  }
  assert.equal(noteDrawing('A note a merchant typed'), '');
});

test('bag scenes land once, rest offscreen and stay still when motion is off', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 393, height: 852 }, false, { hasTouch: true });
  try {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(retail + '/coffee/');
    const scene = '#products [data-scene=christmas-blend]';
    const snow = `${scene} .scene-snow`;
    const pack = page.locator(scene);
    await page.locator('#products [data-catalogue-id=christmas-blend] .product-image').scrollIntoViewIfNeeded();
    await artworkMotion(page, snow, true);
    assert.equal(await pack.locator('.scene-note').count(), 3);
    const landings = () => pack.evaluate(node => node.getAnimations({ subtree: true })
      .filter(animation => animation.animationName === 'scene-land' && animation.playState === 'running').length);
    await page.waitForFunction(selector => document.querySelector(selector).getAnimations({ subtree: true })
      .every(animation => animation.animationName !== 'scene-land' || animation.playState === 'finished'), scene);
    await page.locator('.site-footer').scrollIntoViewIfNeeded();
    await artworkMotion(page, snow, false);
    await pack.scrollIntoViewIfNeeded();
    await artworkMotion(page, snow, true);
    assert.equal(await landings(), 0, 'coming back does not drop the bag again');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await artworkMotion(page, scene, false);
    assert.equal(await pack.locator('.scene-note').first().evaluate(note => getComputedStyle(note).opacity), '1');
  } finally { await context.close(); }
});

test('bags in related coffees print the whole wordmark, and choosing a note shows its drawing', async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 1200, height: 880 });
  try {
    const page = await context.newPage();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(retail + '/coffee/p/roasters-tasting-flight/');
    const wordmark = page.locator('.retail-related-card .norwich-pouch-brand strong').first();
    await page.locator('.retail-related-card').first().scrollIntoViewIfNeeded();
    await wordmark.waitFor();
    assert.ok(await wordmark.evaluate(node => node.getBoundingClientRect().width < node.closest('.norwich-pouch').getBoundingClientRect().width * .75));

    await page.goto(retail + cherry);
    const drawing = page.locator('.retail-taste-illustration.is-note');
    const before = await drawing.innerHTML();
    await page.getByRole('button', { name: 'Guava', exact: true }).click();
    assert.notEqual(await drawing.innerHTML(), before);
    assert.equal(await page.locator('.retail-taste-illustration').count(), 1);
  } finally { await context.close(); }
});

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
    'product-image': 'asset:all-saints-green.webp',
    'product-image-alt': 'Coffee at All Saints Green',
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
    const cover = page.locator('.retail-product-figure').getByRole('img', { name: 'Coffee at All Saints Green' });
    assert.match(await cover.getAttribute('src'), /all-saints-green\.webp$/);
    assert.equal(await page.locator('.retail-product-figure .norwich-pack').count(), 0);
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
