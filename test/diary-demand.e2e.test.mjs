import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

async function fixture(t) {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  const session = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Diary Owner', username: 'diary.owner', password: 'local-test-password', code: SETUP_CODE }),
  });
  assert.equal(session.status, 200);
  const cookie = session.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(';')[0];
  async function post(path, data, authenticated = true) {
    const result = await fetch(server.base + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(authenticated ? { cookie } : {}) },
      body: JSON.stringify(data),
    });
    assert.equal(result.status, 200, path);
    return result;
  }
  const seed = (path, data) => post('/api/db/set', { path, data });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  async function openPage(userCookie = cookie) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const [name, value] = userCookie.split('=');
    await context.addCookies([{ name, value, url: server.base }]);
    return context.newPage();
  }
  return { server, post, seed, openPage };
}

test('Today reads its working set and ignores a deferred contact response after a site switch', { timeout: 60000 }, async t => {
  const { server, seed, openPage } = await fixture(t);
  const contact = name => ({ name, type: 'Coffee machine technician', visibility: 'shared-business', phone: '07000 000000', at: 1 });
  await seed('settings/main', { opening: [{ id: 'o1', t: 'Check work surfaces' }], weekly: [], closedDays: [] });
  await seed('cleaning/overdue', {
    name: 'Roastery overdue clean', freq: 'weekly', how: '', who: '', createdAt: 1,
    lastAt: Date.now() - 21 * 86400000, log: [],
  });
  await seed('contacts/technician', contact('Roastery technician'));
  await seed('sites/cafe/contacts/technician', contact('Cafe technician'));
  await seed('sites/cafe/suppliers/flour', { name: 'Cafe flour supplier', at: 1 });
  await seed('sites/cafe/suppliers/milk', { name: 'Cafe milk supplier', at: 2 });

  const page = await openPage(), queries = [], errors = [], sections = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/db/poll') queries.push(...request.postDataJSON().queries);
    const feature = pathname.match(/\/diary\/(week|logs|management)\.js$/);
    if (feature) sections.push(feature[1]);
  });
  await page.goto(server.base + '/#day');
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  const paths = new Set(queries.map(query => query.path));
  assert.ok(queries.some(query => query.kind === 'summary'), 'the site switcher and alerts still have their summary');
  for (const path of ['days', 'settings/main', 'reviews', 'extras', 'cleaning', 'fire', 'maintenance', 'handover']) assert.ok(paths.has(path), path);
  for (const path of ['config/shared', 'weeks', 'proveit', 'deliveries', 'contacts', 'onboarding', 'accidents', 'allergens', 'allergenDocs', 'suppliers', 'staff', 'plans', 'inspections']) assert.ok(!paths.has(path), path + ' should wait for its screen');
  assert.equal(paths.size, 9, 'one cross-site summary and eight site-specific data sources (with Shop notes & handover)');
  assert.equal(await page.locator('#weekDays > *').count(), 0, 'the hidden week grid stays unrendered');
  assert.deepEqual(sections, [], 'Today leaves Week, secondary logs and management code for the first visit');
  await page.locator('#dayAlerts').getByText('Roastery overdue clean', { exact: false }).first().waitFor();
  await page.locator('#snav [data-diary-nav="cleaning"] .pill', { hasText: '1' }).waitFor({ state: 'attached' });

  // Keep the Roastery result in flight while staff switch to the Cafe on the same contacts screen.
  const release = Promise.withResolvers(), moduleStarted = Promise.withResolvers();
  let held = false;
  await page.route('**/diary/management.js*', async route => {
    moduleStarted.resolve();
    await release.promise;
    await route.continue();
  });
  await page.route('**/api/db/poll', async route => {
    if (!held && route.request().postDataJSON().queries.some(query => query.path === 'contacts')) {
      held = true;
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    } else await route.continue();
  });
  try {
    const request = page.waitForRequest(r => new URL(r.url()).pathname === '/api/db/poll' && r.postDataJSON().queries.some(q => q.path === 'contacts'));
    await page.evaluate(() => { location.hash = 'contacts'; });
    await Promise.all([request, moduleStarted.promise]);
    await page.locator('[data-panel="contacts"][aria-busy="true"]').waitFor({ state: 'attached' });
    await page.locator('[data-sitebtn]:visible').click();
    await page.locator('#siteList [data-site="cafe"]').click();
    await page.locator('[data-sitebtn]:visible', { hasText: 'Cafe' }).waitFor();
    await page.evaluate(() => {
      window.roasteryContactRendered = false;
      const list = document.querySelector('#cList');
      new MutationObserver(records => {
        if (records.some(r => Array.from(r.addedNodes).some(node => node.textContent.includes('Roastery technician')))) window.roasteryContactRendered = true;
      }).observe(list, { childList: true, subtree: true });
    });
  } finally { release.resolve(); }
  await page.locator('#cList').getByText('Cafe technician', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.roasteryContactRendered), false);
  assert.ok(queries.some(query => query.path === 'sites/cafe/contacts'));

  await page.locator('#tabbar [data-diary-nav="more"]').click();
  const suppliers = page.locator('#moreHub [data-diary-nav="suppliers"]');
  await suppliers.getByText('2 suppliers', { exact: true }).waitFor();
  await suppliers.click();
  await page.getByText('Cafe flour supplier', { exact: true }).waitFor();
  await page.getByText('Cafe milk supplier', { exact: true }).waitFor();
  await page.locator('#tabbar [data-diary-nav="week"]').click();
  await page.locator('#weekDays > *').first().waitFor();
  assert.deepEqual(sections, ['management', 'week'], 'each activated group is fetched once');
  await page.locator('#weekDays button:not([disabled])').last().click();
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  await page.context().setOffline(true);
  await page.locator('#tabbar [data-diary-nav="more"]').click();
  await page.locator('#moreHub [data-diary-nav="history"]').click();
  await page.locator('[data-panel="history"][aria-busy="false"] #strip button').first().waitFor();
  await page.locator('#tabbar [data-diary-nav="records"]').click();
  await page.locator('#recordsHub [data-diary-nav="cleaning"]').click();
  await page.locator('[data-panel="cleaning"][aria-busy="false"]').waitFor();
  await page.locator('#addBtn').click();
  await page.locator('#kForm input').first().fill('Keep this cleaning draft');
  await page.locator('#tabbar [data-diary-nav="day"]').click();
  await page.locator('#tabbar [data-diary-nav="records"]').click();
  await page.locator('#recordsHub [data-diary-nav="cleaning"]').click();
  assert.equal(await page.locator('#kForm input').first().inputValue(), 'Keep this cleaning draft');
  assert.deepEqual(sections, ['management', 'week'], 'History and Cleaning open offline with the verified Today data');
  await page.context().setOffline(false);
  await page.locator('#tabbar [data-diary-nav="records"]').click();
  await page.locator('#recordsHub [data-diary-nav="prove"]').click();
  await page.locator('[data-panel="prove"][aria-busy="false"]').waitFor();
  assert.deepEqual(sections, ['management', 'week', 'logs']);
  assert.equal(await page.locator('#snav [data-diary-nav="cleaning"] .pill').count(), 0, 'the other site has no overdue clean');
  assert.deepEqual(errors, []);
});

test('opening Contacts while a poll completes requests its first snapshot immediately', async t => {
  const {server, seed, openPage} = await fixture(t);
  await seed('contacts/engineer', {name:'Coffee engineer', visibility:'shared-business', phone:'01603 000000'});
  const page = await openPage();
  await page.setViewportSize({width:1180, height:820});
  await page.goto(server.base + '/#day');
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  await page.locator('#snav [data-diary-nav="contacts"]').waitFor();

  // Switch sections as the existing poll consumes its unchanged response, before any next timer runs.
  await page.evaluate(() => {
    const read = window.fetch;
    window.fetch = async (...args) => {
      const response = await read(...args);
      if (new URL(response.url).pathname === '/api/changes') {
        window.fetch = read;
        const json = response.json.bind(response);
        response.json = async () => {
          const result = await json();
          document.querySelector('#snav [data-diary-nav="contacts"]').click();
          return result;
        };
      }
      return response;
    };
  });
  // An earlier startup poll can still be busy when Today first renders.
  await page.waitForFunction(() => {
    if (document.querySelector('#pageTitle').textContent === 'Contacts') return true;
    document.dispatchEvent(new Event('visibilitychange'));
    return false;
  }, undefined, {polling:100});
  // The usual polling interval is five seconds, or a full minute when live updates are connected.
  await page.getByText('Coffee engineer', {exact:true}).waitFor({timeout:3500});
});

test('Inspection waits for scoped records and a newly opened offline section waits for its first snapshot', { timeout: 60000 }, async t => {
  const {server, post, seed, openPage} = await fixture(t);
  async function staff(name, username) {
    const password = 'initial-testing-password';
    const created = await post('/api/admin/users', { name, username, role: 'staff', password });
    const session = await post('/api/auth/change', { username, password, newPassword: username + '-updated-pass' }, false);
    return {
      name, id: (await created.json()).user.id,
      cookie: session.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(';')[0],
    };
  }
  const owner = await staff('First Shift Tester', 'first.shift'), colleague = await staff('Other Shift Tester', 'other.shift');
  for (const person of [owner, colleague]) {
    await seed('staff/training-' + person.id, {
      name: person.name, ownerUserId: person.id, role: 'Barista', start: '2025-08-15',
      topics: { hygiene: { date: '2025-08-16', by: 'web:Diary Owner' } }, sites: ['roastery'], at: 1,
    });
  }
  await seed('suppliers/tea', { name: 'Inspection tea supplier', at: 1 });
  await seed('contacts/electrician', { name: 'Offline test electrician', type: 'Electrician', visibility: 'shared-business', at: 1 });

  const page = await openPage(owner.cookie), errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/\/api\/db\/(?:set|update|add|delete)$/.test(new URL(request.url()).pathname)) writes.push(request.url());
  });
  await page.goto(server.base + '/#day');
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();

  let holdStaff = true, contactsOffline = false;
  const release = Promise.withResolvers();
  await page.route('**/api/db/poll', async route => {
    const queries = route.request().postDataJSON().queries;
    if (holdStaff && queries.some(q => q.path === 'staff')) {
      holdStaff = false;
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    } else if (contactsOffline && queries.some(q => q.path === 'contacts')) {
      await route.fulfill({ status: 503, json: { code: 'unavailable', message: 'Offline in fixture' } });
    } else await route.continue();
  });
  try {
    const staffRead = page.waitForRequest(r => new URL(r.url()).pathname === '/api/db/poll' && r.postDataJSON().queries.some(q => q.path === 'staff'));
    await page.evaluate(() => { location.hash = 'inspect'; });
    await staffRead;
    await page.waitForFunction(() => !!diaryFeatures.inspect);
    assert.ok(await page.locator('[data-panel="inspect"]').evaluate(panel => panel.inert));
    assert.equal(await page.locator('#inPdf').isDisabled(), true);
    assert.equal(await page.locator('#inReport table').count(), 0);
  } finally { release.resolve(); }
  const report = page.locator('#inReport');
  await report.getByText('Inspection tea supplier', {exact: true}).waitFor();
  await report.getByText(owner.name, {exact: true}).first().waitFor();
  assert.equal(await report.getByText(colleague.name, {exact: true}).count(), 0);
  assert.equal(await page.locator('#inPdf').isEnabled(), true);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#inPdf').click()]);
  const pdf = await readFile(await download.path(), 'latin1');
  const pdfText = [...pdf.matchAll(/<([0-9a-f]+)>\s*Tj/g)].map(match => Buffer.from(match[1], 'hex').toString('latin1')).join(' ');
  assert.match(pdfText, /Inspection tea supplier/);
  assert.ok(pdfText.includes(owner.name));
  assert.ok(!pdfText.includes(colleague.name));

  contactsOffline = true;
  await page.evaluate(() => { location.hash = 'contacts'; });
  await page.locator('#diaryLoading .banner').waitFor();
  const panel = page.locator('[data-panel="contacts"]');
  assert.ok(await panel.evaluate(node => node.inert));
  assert.equal(await panel.getAttribute('aria-busy'), 'true');
  assert.ok(await page.locator('#pageAction').evaluate(node => node.inert));
  assert.deepEqual(writes, []);
  contactsOffline = false;
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.locator('#cList').getByText('Offline test electrician', {exact: true}).waitFor();
  assert.equal(await panel.evaluate(node => node.inert), false);
  assert.deepEqual(errors, []);
});
