import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { openLocalBrowser, retail, startEditorFixture } from './editor-integration-fixture.mjs';
import { ROOT } from './harness.mjs';

const product = {id:'fixture-roast', name:'Fixture roast', available:false, prices:{'250g':1250}, grinds:['Whole bean'], notes:[]};
let fixture, browser, assets;

before(async () => {
  assets = await mkdtemp(join(tmpdir(), 'retail-publication-assets-'));
  await cp(join(ROOT, 'public/consumer-preview'), join(assets, 'consumer-preview'), {recursive:true});
  fixture = await startEditorFixture({assetsDirectory:assets, setupAdmin:false, bindings:{
    RETAIL_PUBLICATION:{type:'r2', name:'retail-publication-retry'},
    RETAIL_CATALOGUE_SNAPSHOT:{type:'text', value:'fixture-generation'},
  }});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});

after(async () => {
  await browser?.close();
  await fixture?.stop();
  if (assets) await rm(assets, {recursive:true, force:true});
});

const displayUrl = retail + '/api/retail/products?display=1';
for (const outcome of ['recovery', 'withdrawal']) {
  test(`Try again checks the edition after ${outcome} without reloading the shelf`, async () => {
    const context = await openLocalBrowser(fixture, browser, {width:393, height:852});
    try {
      let requests = 0;
      await context.route(url => url.href === displayUrl, route => {
        if (++requests === 1) {
          const now = Date.now();
          return route.fulfill({json:{products:[product], display:{revision:'fixture-edition',
            publishedAt:now, checkedAt:now, expiresAt:now + 60_000}}});
        }
        return outcome === 'recovery'
          ? route.fulfill({json:{products:[{...product, name:'Fresh fixture roast', available:true}]}})
          : route.fulfill({status:503, json:{error:'catalogue_unavailable'}});
      });
      const page = await context.newPage();
      await page.goto(retail + '/coffee/');
      let navigations = 0;
      page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
      const item = page.locator('#products [data-catalogue-id="fixture-roast"]');
      await item.getByRole('heading', {name:'Fixture roast', exact:true}).waitFor({timeout:8000});
      const stale = page.getByText('Showing the recently published range.', {exact:false});
      await stale.waitFor({timeout:8000});
      const response = page.waitForResponse(displayUrl, {timeout:8000});
      await page.getByRole('button', {name:'Try again', exact:true}).click();
      assert.equal((await response).status(), outcome === 'recovery' ? 200 : 503);
      assert.equal(requests, 2);
      if (outcome === 'recovery') {
        await item.getByRole('heading', {name:'Fresh fixture roast', exact:true}).waitFor({timeout:8000});
        await stale.waitFor({state:'hidden', timeout:8000});
      } else {
        await item.waitFor({state:'detached', timeout:8000});
        await page.getByText('We couldn’t check coffee availability.', {exact:true}).waitFor({timeout:8000});
      }
      assert.equal(navigations, 0);
    } finally {
      await context.close();
    }
  });
}
