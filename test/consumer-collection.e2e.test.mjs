import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

let fixture, browser;
before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

for (const [device, width] of [['desktop', 1440], ['phone', 393]]) {
  test(`Café collection ${device}: invalid hours reopen their schedule before saving`, async () => {
    const context = await openLocalBrowser(fixture, browser, { width, height: 852 }, true);
    let cafe = { id: 'roastery', name: 'Roastery', address: 'Dove Street', available: true, version: 1,
      regular: { weekday: { opens: '08:00', closes: '16:00' }, saturday: null, sunday: null }, exceptions: {} };
    let writes = 0;
    await context.route('**/api/admin/consumer/collection**', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { cafes: [cafe] } });
      writes++;
      const { ifVersion, ...changes } = route.request().postDataJSON();
      assert.equal(ifVersion, cafe.version);
      if (!changes.regular.weekday.opens) return route.fulfill({ status: 400, json: { message: 'Invalid opening hours' } });
      cafe = { ...cafe, ...changes, version: cafe.version + 1 };
      return route.fulfill({ json: { cafe } });
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(admin + '/#settings/collection');
      const form = page.locator('#consumerCollectionForm');
      const open = form.getByLabel('Opens', { exact: true });
      const schedule = form.getByRole('combobox', { name: /^Schedule\b/ });
      const save = form.getByRole('button', { name: 'Save settings' });
      await open.waitFor();
      if (process.env.CONSUMER_SCREENSHOT_DIR) await page.screenshot({
        path: `${process.env.CONSUMER_SCREENSHOT_DIR}/consumer-collection-initial-${device}.png`, fullPage: true,
      });
      await open.fill('');
      await form.getByRole('button', { name: 'Holiday dates' }).click();
      await save.click();
      await form.getByRole('alert').filter({ hasText: 'Enter opening and closing times for Monday to Friday.' }).waitFor({ timeout: 2500 });
      assert.equal(writes, 0);
      assert.equal(await open.evaluate(field => field === document.activeElement), true);
      await open.fill('09:00');
      await form.getByRole('button', { name: 'Holiday dates' }).click();
      await schedule.selectOption('closed');
      await save.click();
      await form.getByText('Collection settings saved.').waitFor();
      assert.equal(writes, 1);
      assert.equal(cafe.regular.weekday.opens, '09:00');
      assert.deepEqual(Object.values(cafe.exceptions), [null]);
      assert.equal(await save.evaluate(button => button === document.activeElement), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      if (process.env.CONSUMER_SCREENSHOT_DIR) await page.screenshot({
        path: `${process.env.CONSUMER_SCREENSHOT_DIR}/consumer-collection-${device}.png`, fullPage: true,
      });
      await schedule.selectOption('custom');
      const close = form.getByLabel('Closes', { exact: true });
      await open.fill('15:00');
      await close.fill('11:00');
      await form.getByRole('button', { name: 'Opening hours' }).click();
      await save.click();
      await form.getByRole('alert').filter({ hasText: 'Enter a closing time after the opening time for' }).waitFor();
      assert.equal(writes, 1);
      assert.equal(await close.evaluate(field => field === document.activeElement), true);
    } finally { await context.close(); }
  });
}
