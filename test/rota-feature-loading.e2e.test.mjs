import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('My shifts defers rota features, retries failed assets and ignores late navigation', { timeout: 90000 }, async t => {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const response = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Rota test', username: 'rota-test', password: 'login-pass-1', code: SETUP_CODE }),
  });
  assert.ok(response.ok);
  const cookie = response.headers.getSetCookie().find(line => /^sfbb_session=[\w-]/.test(line)).split(';')[0];
  const context = await browser.newContext({ viewport: { width: 393, height: 852 } });
  const [name, value] = cookie.split('=');
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage(), requests = [];
  page.on('request', r => requests.push(new URL(r.url()).pathname));
  const ready = section => page.locator('body[data-page="' + section + '"] #page[aria-busy="false"]').waitFor();
  const open = hash => page.evaluate(hash => { location.hash = hash; }, hash);

  await page.goto(server.base + '/rota/#mine');
  await ready('mine');
  await page.locator('.sick-link').waitFor();
  assert.equal(requests.filter(path => path === '/api/rota/me').length, 1);
  assert.deepEqual(requests.filter(path => /\/rota\/(leave|sickness|planner)\.(js|css)$/.test(path)), []);

  await page.route(/\/rota\/leave\.js(?:\?|$)/, route => route.abort(), { times: 1 });
  await open('leave');
  await page.getByRole('button', { name: 'Try again' }).click();
  await ready('leave');
  assert.equal(requests.filter(path => path.endsWith('/rota/leave.js')).length, 2);
  assert.ok(requests.includes('/api/rota/leave/dashboard'));
  assert.equal(await page.locator('#page [role=alert]').count(), 0);
  assert.ok(!requests.some(path => path.endsWith('/rota/sickness.js') || path.endsWith('/rota/planner.js')));

  const requested = Promise.withResolvers(), resume = Promise.withResolvers();
  await page.route(/\/rota\/sickness\.js(?:\?|$)/, async route => {
    requested.resolve();
    await resume.promise;
    await route.continue();
  });
  try {
    await open('sick');
    await requested.promise;
    await open('mine');
    await ready('mine');
    const finished = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/rota/sickness.js'));
    resume.resolve();
    await finished;
    await page.locator('.sick-link').click();
    await ready('sick');
    await page.locator('.sick-form').waitFor();
    assert.equal(requests.filter(path => path.startsWith('/api/rota/week')).length, 1);
    assert.equal(requests.filter(path => path.endsWith('/rota/sickness.js')).length, 1);
  } finally { resume.resolve(); }

  // Open monthly payroll directly, before any planning assets have loaded in this document.
  await page.goto('about:blank');
  requests.length = 0;
  await page.route('**/api/rota/hours?month=*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, toCome: 1, draftWeeks: [data.month + '-01'] } });
  });
  await page.goto(server.base + '/rota/#hours');
  await ready('hours');
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  for (const tone of ['warn', 'info']) {
    const note = page.locator('.alert.rp.' + tone).first();
    await note.waitFor();
    assert.equal(await note.evaluate(el => getComputedStyle(el).flexWrap), 'wrap');
    assert.equal(await note.locator('.t').evaluate(el => getComputedStyle(el).flexBasis), '220px');
  }
  assert.ok(!requests.some(path => path.endsWith('/rota/planner.css') || path.endsWith('/rota/planner.js')));

  await page.goto('about:blank');
  requests.length = 0;
  await page.goto(server.base + '/rota/#week');
  await ready('week');
  assert.ok(requests.some(path => path.endsWith('/rota/planner.js')));
  assert.ok(requests.some(path => path.endsWith('/rota/planner.css')));
  assert.ok(!requests.some(path => /\/rota\/(leave|sickness)\.(js|css)$/.test(path)));
  assert.equal(await page.locator('#page [role=alert]').count(), 0);
});
