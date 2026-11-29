import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('Today opens independently of reports and Setup, and late modules never change the selected section', { timeout: 60000 }, async t => {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const session = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Diary Manager', username: 'diary.manager', password: 'test-diary-password', code: SETUP_CODE }),
  });
  assert.equal(session.status, 200);
  const context = await browser.newContext();
  const cookie = session.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value));
  await context.addCookies([{ name: 'sfbb_session', value: cookie.split(';')[0].slice('sfbb_session='.length), url: server.base }]);
  const page = await context.newPage(), files = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => files.push(new URL(request.url()).pathname));
  const feature = /\/(?:pdf|diary\/(?:setup|allergens|allergen-report|reports|maintenance-workspace))\.js$/;

  await page.goto(server.base + '/#day');
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  assert.deepEqual(files.filter(path => feature.test(path)), []);

  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  await page.route('**/diary/setup.js*', async route => {
    started.resolve();
    await resume.promise;
    await route.continue();
  });
  try {
    await page.evaluate(() => { location.hash = 'setup'; });
    await started.promise;
    await page.locator('[data-panel="setup"][aria-busy="true"]').waitFor({state:'attached'});
    await page.evaluate(() => { location.hash = 'day'; });
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  } finally { resume.resolve(); }

  await page.waitForFunction(() => !!diaryFeatures.setup);
  assert.equal(await page.locator('#pageTitle').textContent(), 'Today');
  await page.evaluate(() => { location.hash = 'setup'; });
  await page.locator('[data-panel="setup"][aria-busy="false"]').waitFor();
  assert.match(await page.locator('#setupTitle').textContent(), /details/);
  assert.equal(files.filter(path => path.endsWith('/diary/setup.js')).length, 1);
  assert.equal(files.filter(path => /\/(?:reports|pdf)\.js$/.test(path)).length, 0);
  await page.evaluate(() => { location.hash = 'maintenance'; });
  await page.locator('[data-panel="maintenance"][aria-busy="false"]').waitFor();
  assert.match(await page.locator('#mList').textContent(), /Nothing reported/);
  assert.equal(files.filter(path => path.endsWith('/diary/maintenance-workspace.js')).length, 1);
  await page.evaluate(() => { location.hash = 'allergens'; });
  await page.locator('[data-panel="allergens"][aria-busy="false"]').waitFor();
  assert.equal(files.filter(path => path.endsWith('/diary/reports.js')).length, 0);
  assert.equal(files.filter(path => path.endsWith('/diary/allergen-report.js')).length, 1);
  await page.route('**/diary/reports.js*', route => route.abort('failed'));
  await page.evaluate(() => show('inspect'));
  await page.getByRole('alert').filter({hasText:"This section couldn’t load"}).waitFor();
  assert.equal(await page.locator('[data-panel="inspect"]').evaluate(node => node.inert), true);
  await page.unroute('**/diary/reports.js*');
  await page.getByRole('button', {name:'Reload diary'}).click();
  await page.locator('[data-panel="inspect"][aria-busy="false"]').waitFor();
  assert.equal(new URL(page.url()).hash, '#inspect');
  await page.goto(server.base + '/?open=direct#setup');
  await page.locator('[data-panel="setup"][aria-busy="false"]').waitFor();
  assert.match(await page.locator('#setupTitle').textContent(), /details/);
  assert.deepEqual(errors, []);
});
