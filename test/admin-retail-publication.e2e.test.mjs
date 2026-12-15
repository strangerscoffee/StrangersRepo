import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';
import { ROOT } from './harness.mjs';

const api = '/api/admin/consumer/publication';
const productPath = '/api/admin/consumer/products';
const currentCatalogue = 'retail-publication/v1/catalogue/fixture-generation/current.json';
const sourceCode = `
const products = [{id:'fixture-roast', name:'Fixture roast', available:true, prices:{'250g':1250}, grinds:['Whole bean'], notes:[]}];
export default {fetch(req) {
  const path = new URL(req.url).pathname;
  if (req.method === 'GET' && req.headers.has('x-strangers-service-signature') &&
      ['/api/control/consumer/products','/consumer-bridge/catalogue'].includes(path)) return Response.json({products});
  return new Response(null, {status:503});
}};
`;
let fixture, browser, assets;

before(async () => {
  assets = await mkdtemp(join(tmpdir(), 'admin-retail-publication-'));
  await cp(join(ROOT, 'public'), assets, {recursive:true,
    filter: path => !['_releases','._releases-build'].includes(basename(path))});
  fixture = await startEditorFixture({assetsDirectory:assets, bindings:{
    RETAIL_PUBLICATION:{type:'r2', name:'admin-retail-publication'},
    RETAIL_CATALOGUE_SNAPSHOT:{type:'text', value:'fixture-generation'},
  }, retailWorker:{config:{
    name:'publication-source', compatibilityDate:'2026-10-01',
    manifest:{mainModule:'source.mjs', modules:{'source.mjs':{type:'esm', contents:sourceCode}}},
  }}});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});

after(async () => {
  await browser?.close();
  await fixture?.stop();
  if (assets) await rm(assets, {recursive:true, force:true});
});

async function productsPage(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(admin + '/#consumer/products');
  return page;
}

test('Admin publishes and withdraws the display-only fallback with keyboard confirmation on a phone', async () => {
  const context = await openLocalBrowser(fixture, browser, {width:390, height:844}, true, {hasTouch:true});
  let allowPublish;
  const gate = new Promise(resolve => { allowPublish = resolve; });
  let publishRequests = 0;
  try {
    await context.route(admin + api + '/catalogue', async route => {
      if (route.request().method() === 'POST') {
        publishRequests++;
        await gate;
      }
      await route.fallback();
    });
    const page = await productsPage(context);
    const summary = page.locator('summary').filter({hasText:'Retail editions'});
    const openEditions = async () => {
      // The panel displays its previous status while checking the edition again.
      // Keyboard events sent during that read cannot activate its disabled buttons.
      await summary.waitFor();
      await Promise.all([
        page.waitForResponse(response => response.url() === admin + api &&
          response.request().method() === 'GET' && response.ok()),
        summary.press('Enter'),
      ]);
      await page.getByRole('button', {name:'Refresh edition status', exact:true, disabled:false}).waitFor();
    };
    await page.getByRole('button', {name:'Edit Fixture roast', exact:true}).waitFor();
    await openEditions();
    await page.getByRole('region', {name:'Published design', exact:true}).getByText('Unpublished', {exact:true}).waitFor();
    const catalogue = page.getByRole('region', {name:'Catalogue fallback', exact:true});
    const publish = catalogue.getByRole('button', {name:'Publish catalogue fallback', exact:true});
    const withdraw = catalogue.getByRole('button', {name:'Withdraw catalogue fallback', exact:true});
    await catalogue.getByText('Unpublished', {exact:true}).waitFor();
    assert.ok(await catalogue.getByText('Display only', {exact:false}).isVisible());
    assert.ok(await withdraw.isDisabled());
    await publish.press('Enter');
    const sheet = page.locator('#sheet');
    await sheet.getByRole('button', {name:'Cancel', exact:true}).press('Enter');
    assert.equal(publishRequests, 0);
    await publish.press('Enter');
    await sheet.getByRole('button', {name:'Publish catalogue fallback', exact:true}).press('Enter');
    await page.getByText('Publishing edition…', {exact:true}).waitFor();
    assert.ok(await publish.isDisabled());
    assert.ok(await withdraw.isDisabled());
    allowPublish();
    await catalogue.getByText('Active', {exact:true}).waitFor();
    assert.equal(publishRequests, 1);
    assert.equal(await catalogue.locator('time').count(), 2);
    assert.ok(await catalogue.getByText('Last verified', {exact:false}).isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    // The management panel can withdraw an existing edition during a live product outage.
    await context.route(admin + productPath, route => route.fulfill({status:503, json:{message:'Fixture product outage'}}));
    await page.reload();
    await openEditions();
    await page.getByRole('heading', {name:'Products unavailable', exact:true}).waitFor();
    await catalogue.getByText('Active', {exact:true}).waitFor();
    assert.ok(await publish.isDisabled());
    await withdraw.press('Enter');
    await sheet.getByRole('button', {name:'Withdraw catalogue fallback', exact:true}).press('Enter');
    await catalogue.getByText('Withdrawn', {exact:true}).waitFor();
    assert.ok(await catalogue.getByText('Last verified', {exact:false}).isVisible());
    assert.ok(await withdraw.isDisabled());

    const bucket = await fixture.runtime.getR2Bucket('RETAIL_PUBLICATION', 'consumer-editor-integration');
    const previous = await bucket.get(currentCatalogue).then(value => value.json());
    await bucket.put(currentCatalogue, JSON.stringify({...previous, state:'writing', id:'fixture-pending-change'}));
    await page.getByRole('button', {name:'Refresh edition status', exact:true}).press('Enter');
    await catalogue.getByText('Change pending', {exact:true}).waitFor();
    assert.ok(await catalogue.getByText('fixture-pending-change', {exact:true}).isVisible());
    assert.ok(await publish.isDisabled());
    assert.ok(await withdraw.isDisabled());
  } finally {
    allowPublish();
    await context.close();
  }
});

test('with no configured edition the product workspace hides the controls', async () => {
  const context = await openLocalBrowser(fixture, browser, {width:1100, height:850}, true);
  try {
    await context.route(admin + api, route => route.fulfill({json:{editions:{}}}));
    const page = await productsPage(context);
    await page.getByRole('button', {name:'Edit Fixture roast', exact:true}).click();
    await page.getByRole('button', {name:'Back to products', exact:true}).click();
    await page.getByRole('button', {name:'Edit Fixture roast', exact:true}).waitFor();
    assert.equal(await page.locator('summary').filter({hasText:'Retail editions'}).isVisible(), false);
  } finally {
    await context.close();
  }
});
