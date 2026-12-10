import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE, reviewedWeekWrite } from './harness.mjs';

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
  const day = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  async function seed(method, path, body) {
    const result = await fetch(server.base + path, {
      method, headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await result.json();
    assert.ok(result.ok, JSON.stringify(data));
    return data;
  }
  await seed('POST', '/api/rota/shifts', { day, site: 'office', start: '08:00', end: '12:00', breakMins: 0 });
  await reviewedWeekWrite(seed, '/api/rota/week/publish', { week: day });
  const context = await browser.newContext({ viewport: { width: 393, height: 852 } });
  const [name, value] = cookie.split('=');
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage(), requests = [];
  page.on('request', r => requests.push(new URL(r.url()).pathname));
  const ready = section => page.locator('body[data-page="' + section + '"] #page[aria-busy="false"]').waitFor();
  const open = hash => page.evaluate(hash => { location.hash = hash; }, hash);

  const openRequested = Promise.withResolvers(), resumeOpen = Promise.withResolvers();
  await page.route('**/api/rota/open', async route => {
    const response = await route.fetch();
    openRequested.resolve(response.status());
    await resumeOpen.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.goto(server.base + '/rota/#mine', { waitUntil: 'domcontentloaded' });
    assert.equal(await openRequested.promise, 200);
    await ready('mine');
    await page.locator('.sick-link').waitFor();
    await page.getByText('Checking open shifts…').waitFor();
    resumeOpen.resolve();
    await page.getByText('Open shift you could take').waitFor();
    await page.getByRole('button', { name: 'Take it' }).waitFor();
    assert.equal(await page.getByText('Checking open shifts…').count(), 0);
  } finally { resumeOpen.resolve(); }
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
  const plannerRequested = Promise.withResolvers(), resumePlanner = Promise.withResolvers();
  await page.route(/\/rota\/planner\.js(?:\?|$)/, async route => {
    plannerRequested.resolve();
    await resumePlanner.promise;
    await route.continue();
  }, { times: 1 });
  try {
    const week = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/week');
    await page.goto(server.base + '/rota/#week/2026-11-27', { waitUntil: 'domcontentloaded' });
    await plannerRequested.promise;
    const result = await week;
    assert.equal(result.status(), 200);
    assert.equal(new URL(result.url()).searchParams.get('start'), '2026-11-23');
    assert.equal(await page.locator('#page').getAttribute('aria-busy'), 'true');
    resumePlanner.resolve();
    await ready('week');
    assert.match(await page.locator('#pageTitle').textContent(), /Week of 23 November/);
  } finally { resumePlanner.resolve(); }
  assert.ok(!requests.includes('/api/rota/me'));
  assert.equal(requests.filter(path => path === '/api/rota/week').length, 1);
  assert.ok(requests.some(path => path.endsWith('/rota/planner.js')));
  assert.ok(requests.some(path => path.endsWith('/rota/planner.css')));
  assert.ok(!requests.some(path => /\/rota\/(leave|sickness)\.(js|css)$/.test(path)));
  assert.equal(await page.locator('#page [role=alert]').count(), 0);
});
