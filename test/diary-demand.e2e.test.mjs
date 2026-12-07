import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, serverTimeIs, SETUP_CODE } from './harness.mjs';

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
  async function openPage(userCookie = cookie, width = 390) {
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const [name, value] = userCookie.split('=');
    await context.addCookies([{ name, value, url: server.base }]);
    return context.newPage();
  }
  return { server, post, seed, openPage };
}

for (const changed of [false, true]) test(changed
  ? 'repeated training retries preserve a concurrent change at the unconfirmed site'
  : 'training keeps an unconfirmed site copy for retry after its save response is lost', {timeout:60000}, async t => {
  const {server, post, openPage} = await fixture(t);
  const page = await openPage();
  const writes = {roastery: [], cafe: []};
  await page.route('**/api/db/set', async route => {
    const body = route.request().postDataJSON();
    const site = body.path.startsWith('sites/cafe/staff/') ? 'cafe' : body.path.startsWith('staff/') ? 'roastery' : null;
    if (!site) return route.continue();
    writes[site].push(body);
    if (site === 'cafe' && writes.cafe.length === 1) {
      const committed = await route.fetch();
      assert.equal(committed.status(), 200);
      return route.fulfill({status:503, json:{message:'Connection interrupted after saving'}});
    }
    return route.continue();
  });
  await page.goto(server.base + '/#staff');
  await page.locator('[data-panel="staff"][aria-busy="false"]').waitFor();
  await page.click('#addBtn');
  await page.fill('#tName', 'Training review');
  await page.locator('#tSites label', {hasText:'Cafe'}).click();
  await page.click('#tSave');
  await page.locator('#tMsg', {hasText:"Saved to Roastery. Couldn't confirm the save at Cafe."}).waitFor();
  assert.equal(await page.inputValue('#tName'), 'Training review');
  assert.ok(await page.locator('#ts_cafe').isChecked());
  if (changed) await post('/api/db/update', {path:writes.cafe[0].path, patch:{notes:'Cafe supervisor correction'}});
  await page.click('#tSave');
  if (changed) {
    const conflict = page.locator('#tMsg', {hasText:'The record changed at Cafe.'});
    await conflict.waitFor();
    await page.click('#tSave');
    assert.ok(await conflict.isVisible(), 'an ordinary retry still requires review at the affected site');
  } else {
    await page.locator('#toast', {hasText:'Saved Training review to Roastery, Cafe'}).waitFor();
  }
  assert.equal(writes.roastery.length, 1, 'retry leaves the confirmed site alone');
  assert.equal(writes.cafe.length, 2);
  assert.deepEqual(writes.cafe[1], writes.cafe[0], 'retry uses the same target, contents and creation guard');
  const list = async path => (await (await post('/api/db/query', {path})).json()).docs;
  const first = await list('staff'), second = await list('sites/cafe/staff');
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.deepEqual(second[0].data, changed?{...first[0].data,notes:'Cafe supervisor correction'}:first[0].data);
  assert.equal(second[0].data.ownerUserId, null);
  assert.equal((await list('sites/asg/staff')).length, 0);
});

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

test('More and History count the same days for explicit and automatic diary starts', {timeout:60000}, async t => {
  const {server, seed, openPage} = await fixture(t);
  const settings = {startDate:'2026-12-04', opening:[], closing:[], units:[], closedDays:[0]};
  const signed = {signed:{at:1, by:'Diary Owner'}};
  for (const {prefix, explicit} of [{prefix:'', explicit:true}, {prefix:'sites/cafe/', explicit:false}]) {
    await seed(prefix + 'settings/main', {...settings, startSet:explicit});
    await seed(prefix + 'days/2026-11-09', signed);
    await seed(prefix + 'days/2026-12-03', signed);
    await seed(prefix + 'days/2026-12-05', {...signed, closed:{reason:'Private event'}});
    await seed(prefix + 'days/2026-12-07', signed);
    if (!explicit) await seed(prefix + 'days/2026-12-06', signed);
  }
  for (const width of [390, 1180]) {
    const page = await openPage(undefined, width);
    const now = Date.parse('2026-12-07T12:00:00Z');
    await page.clock.setFixedTime(now);
    await serverTimeIs(page, now);
    await page.goto(server.base + '/#day');
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    for (const {site, complete, trading} of [{site:'roastery', complete:1, trading:2}, {site:'cafe', complete:3, trading:4}]) {
      if (site === 'cafe') {
        await page.locator('[data-sitebtn]:visible').click();
        await page.locator('#siteList [data-site="cafe"]').click();
        await page.locator('[data-sitebtn]:visible', {hasText:'Cafe'}).waitFor();
        await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
      }
      if (width === 390) await page.locator('#tabbar [data-diary-nav="more"]').click();
      else await page.evaluate(() => { history.replaceState(null, '', '#day'); location.hash = 'more'; });
      const history = page.locator('#moreHub [data-diary-nav="history"]');
      await history.waitFor();
      const summary = await history.locator('.s').textContent();
      if (width === 390) await history.click();
      else await page.locator('#snav [data-diary-nav="history"]').click();
      await page.locator('[data-panel="history"][aria-busy="false"] #strip button').first().waitFor();
      assert.equal(await page.locator('#histStats .stat b').first().textContent(), `${complete}/${trading}`);
      assert.equal(summary, `${complete} of ${trading} days complete`, `${site} at ${width}px`);
      const navigation = width === 390 ? '#tabbar' : '#snav';
      await page.locator(navigation + ' [data-diary-nav="day"]').click();
      await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    }
    await page.context().close();
  }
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

test('Diary radio groups have one tab stop and keep keyboard focus when choices are redrawn', {timeout: 60000}, async t => {
  const {server,seed,openPage} = await fixture(t);
  await seed('suppliers/milk', {name:'Milk supplier',at:1});
  const page=await openPage();
  const current=group=>group.getByRole('radio',{checked:true});
  async function focusIsSelected(group) {
    assert.equal(await group.locator('[role=radio]').evaluateAll(nodes=>nodes.filter(n=>n.tabIndex===0).length),1);
    assert.ok(await current(group).evaluate(node=>node===document.activeElement));
  }
  await page.goto(server.base+'/#templog');
  const period=page.getByRole('radiogroup',{name:'Period'});
  await current(period).press('ArrowRight');
  assert.equal(await current(period).innerText(),'Last 3 months');
  await focusIsSelected(period);
  await page.keyboard.press('Home');
  assert.equal(await current(period).innerText(),'Last 7 days');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await current(period).innerText(),'Last 12 months');
  await page.keyboard.press('Tab');
  assert.equal(await period.evaluate(group=>group.contains(document.activeElement)),false);

  await page.goto(server.base+'/#prove');
  const methods=page.getByRole('radiogroup',{name:'What are you proving?'});
  await current(methods).press('ArrowDown');
  assert.match(await current(methods).innerText(),/Reheating/);
  await focusIsSelected(methods);
  await methods.getByRole('radio',{name:'Hot holding'}).press('Space');
  assert.equal(await current(methods).innerText(),'Hot holding');
  await focusIsSelected(methods);

  await page.goto(server.base+'/#deliveries');
  const suppliers=page.getByRole('radiogroup',{name:'Supplier'});
  const milk=suppliers.getByRole('radio',{name:'Milk supplier'});
  await milk.focus();
  assert.equal(await milk.getAttribute('aria-checked'),'false');
  assert.equal(await milk.evaluate(node=>node.tabIndex),0,'first option can be reached before a supplier is selected');
  await milk.press('End');
  assert.equal(await current(suppliers).innerText(),'Other supplier');
  await focusIsSelected(suppliers);
  await page.keyboard.press('Tab');
  assert.ok(await page.locator('#dvOther').evaluate(node=>node===document.activeElement));
});

test('Inspection pauses a failed report read and recovers the same period without repeated queries', {timeout: 60000}, async t => {
  const {server, seed, openPage} = await fixture(t);
  await seed('suppliers/local', {name: 'Report test supplier', at: 1});
  const page = await openPage();
  let attempts = 0, failNext = true;
  await page.route('**/api/db/query', async route => {
    const query = route.request().postDataJSON();
    if (query.path === 'days' && query.inspectionPeriod) {
      attempts++;
      if (failNext) {
        failNext = false;
        return route.fulfill({status: 503, json: {message: 'Report records temporarily unavailable'}});
      }
    }
    return route.continue();
  });
  const firstRead = page.waitForRequest(request => request.url().endsWith('/api/db/query') &&
    request.postDataJSON().path === 'days' && !!request.postDataJSON().inspectionPeriod);
  await page.goto(server.base + '/#inspect');
  await firstRead;
  const retry = page.getByRole('button', {name: 'Retry report'});
  await retry.waitFor();
  await page.evaluate(() => { renderDiaryFeature(); renderDiaryFeature(); });
  assert.equal(attempts, 1);
  assert.equal(await page.locator('#inPdf').isDisabled(), true);

  await retry.press('Enter');
  await page.locator('#inReport').getByText('Report test supplier', {exact: true}).waitFor();
  assert.equal(attempts, 2);
  assert.equal(await page.locator('#inPdf').isEnabled(), true);

  failNext = true;
  await page.evaluate(() => diaryFeatures.inspect.markStale());
  await retry.waitFor();
  assert.equal(attempts, 3);
  assert.equal(await page.locator('#inPdf').isDisabled(), true);
  await page.locator('#inReport').getByText('Report test supplier', {exact: true}).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !document.getElementById('inPdf').disabled);
  assert.equal(attempts, 4);
});

for (const width of [320, 390, 425, 1440]) test(`Inspection includes corrective actions resolved in the period from older inspections (${width}px)`, { timeout: 60000 }, async t => {
  const {server, seed, openPage} = await fixture(t);
  const from = '2025-01-08', to = '2025-01-10';
  const at = day => Date.parse(day + 'T12:00:00Z');
  const priorIssue = 'Storage rack repaired', latestIssue = 'Service hatch secured';
  await seed('inspections/earlier', { inspectionDate: '2024-12-03', inspector: 'Previous test inspector', issues: [
    { id: 'rack', issue: priorIssue, done: true, doneAt: new Date(at(from)).toISOString(), doneBy: 'web:Jo', fixNote: 'Rack anchor replaced' },
    { id: 'before-period', issue: 'Earlier period only', done: true, doneAt: at('2025-01-07') },
    { id: 'after-period', issue: 'Later period only', done: true, doneAt: at('2025-01-11') },
    { id: 'unchecked', issue: 'Unresolved issue', done: false, doneAt: at(from) },
    { id: 'undated', issue: 'Undated action', done: true },
    { id: 'malformed', issue: 'Invalid completion date', done: true, doneAt: 'not a date' },
    { id: 'no-zone', issue: 'Unknown completion zone', done: true, doneAt: from + 'T12:00:00' },
  ] });
  await seed('inspections/latest', { inspectionDate: '2025-01-09', inspector: 'Latest test inspector', issues: [
    { id: 'hatch', issue: latestIssue, done: true, doneAt: at(to), doneBy: 'web:Jo', fixNote: 'Latch fitted' },
  ] });
  await seed('sites/cafe/inspections/another-site', { inspectionDate: '2025-01-10', issues: [
    { id: 'other-site', issue: 'Other site issue', done: true, doneAt: at(to) },
  ] });
  const page = await openPage(undefined, width);
  const errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/\/api\/db\/(?:set|update|add|delete)$/.test(new URL(request.url()).pathname)) writes.push(request.url());
  });
  await page.goto(server.base + '/#inspect');
  await page.getByRole('radio', {name: 'Choose dates'}).click();
  await page.locator('#inFrom').fill(from);
  await page.locator('#inTo').fill(to);
  await page.locator('#inTo').dispatchEvent('change');
  await page.locator('#inPdf:enabled').waitFor();
  const actions = page.locator('#in-actions tbody tr');
  const report = page.locator('#in-inspection');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#inPdf').click()]);
  const pdf = await readFile(await download.path(), 'latin1');
  const pdfText = [...pdf.matchAll(/<([0-9a-f]+)>\s*Tj/g)].map(match => Buffer.from(match[1], 'hex').toString('latin1')).join(' ');
  if (process.env.INSPECTION_ACTION_HD) {
    await mkdir(process.env.INSPECTION_ACTION_HD, {recursive: true});
    await page.locator('#in-actions h2').evaluate(heading => {
      heading.scrollIntoView({block: 'start', behavior: 'instant'});
      // Show the heading below the sticky report section picker in both layouts.
      window.scrollBy({top: -60, behavior: 'instant'});
    });
    await page.screenshot({path: process.env.INSPECTION_ACTION_HD + `/corrective-actions-${width}.png`, animations: 'disabled'});
  }
  const table = page.getByRole('table').filter({has: page.getByRole('columnheader', {name: 'What happened', exact: true})});
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['Date', 'Area', 'What happened', 'What was done', 'By']);
  const layout = await actions.first().evaluate(row => {
    const rects = cell => {
      const range = document.createRange();
      range.selectNodeContents(cell.querySelector('.in-action-value') || cell);
      return Array.from(range.getClientRects(), ({left, right, top}) => ({left, right, top}));
    };
    const cells = Array.from(row.cells);
    const {left, right} = row.closest('.scroll').getBoundingClientRect();
    return {
      dateLines: new Set(rects(cells[0]).map(r => r.top)).size,
      allValuesVisible: cells.every(cell => rects(cell).every(r => r.left >= left - 1 && r.right <= right + 1)),
      scrolledWidth: row.closest('.scroll').scrollWidth - row.closest('.scroll').clientWidth,
    };
  });
  assert.equal(layout.dateLines, 1, 'the full date stays on a single line');
  assert.equal(layout.scrolledWidth, 0, 'the report needs no horizontal scroll to show who completed an action');
  assert.equal(layout.allValuesVisible, true, 'all five values fit in the report');
  assert.deepEqual(await actions.locator('td:nth-child(3) .in-action-value').allTextContents(), [latestIssue, priorIssue]);
  assert.deepEqual(await actions.locator('td:nth-child(4) .in-action-value').allTextContents(), ['Latch fitted', 'Rack anchor replaced']);
  assert.deepEqual(await actions.locator('td:nth-child(5) .in-action-value').allTextContents(), ['Jo', 'Jo']);
  const label = actions.first().locator('td:nth-child(5) .in-action-label');
  assert.equal(await label.isVisible(), width < 640);
  assert.equal(await label.getAttribute('aria-hidden'), 'true');
  assert.ok((await report.innerText()).includes('Latest test inspector'));
  assert.ok(!(await report.innerText()).includes(priorIssue), 'Last inspection remains the latest visit only');
  assert.match(pdfText, /Storage rack repaired/);
  assert.match(pdfText, /Rack anchor replaced/);
  assert.match(pdfText, /Service hatch secured/);
  assert.doesNotMatch(pdfText, /Earlier period only|Later period only|Unresolved issue|Undated action|Invalid completion date|Unknown completion zone|Other site issue/);
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
});

test('Old inspection records are complete across pages, site-scoped and safe to export', {timeout:90000}, async t => {
  const {server,seed,openPage}=await fixture(t);
  const day='2025-01-08', later='2025-01-10';
  await seed('settings/main',{startDate:day,startSet:true,weekly:[{id:'clean',t:'Clean the grinder'}],closedDays:[]});
  await seed('weeks/2025-01-06',{items:{clean:true},notes:{text:'Week spanning the selected Wednesday'}});
  await seed('sites/cafe/proveit/private-site',{date:day,food:'Other cafe batch',method:'cook',pass:true});
  server.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5202)
    INSERT INTO docs(path,collection,doc_id,data,source,updated_at)
    SELECT 'proveit/check-'||i,'proveit','check-'||i,
      json_object('date',CASE WHEN i<=201 THEN '${day}' ELSE '${later}' END,'at',i,
        'method','cook','food','Checked batch '||i,'pass',json('true')),'web',i FROM n`);
  const page=await openPage();
  await page.goto(server.base+'/#inspect');
  await page.getByRole('radio',{name:'Choose dates'}).click();
  async function choose(date) {
    await page.evaluate(date=>{
      document.getElementById('inFrom').value=date;
      const until=document.getElementById('inTo');
      until.value=date;until.dispatchEvent(new Event('change'));
    },date);
  }
  await choose(day);
  await page.locator('#in-prove').getByText('Checked batch 201',{exact:true}).waitFor();
  assert.equal(await page.locator('#in-prove tbody tr').count(),201);
  assert.equal(await page.getByText('Other cafe batch',{exact:true}).count(),0);
  await page.locator('#in-weekly').getByText('Week spanning the selected Wednesday').waitFor();
  await page.locator('#inPdf:enabled').waitFor();
  const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#inPdf').click()]);
  const pdf=await readFile(await download.path(),'latin1');
  assert.ok(pdf.includes(Buffer.from('Checked batch 201','latin1').toString('hex')));
  const read=(path,inspectionPeriod)=>page.request.post(server.base+'/api/db/query',{data:{path,inspectionPeriod}});
  for (const path of ['staff','accidents','sites/cafe/contacts','config']) {
    assert.equal((await read(path,{from:day,to:day})).status(),400,path);
  }
  const period={from:day,to:day};
  const first=await (await read('proveit',period)).json();
  assert.equal(first.docs.length,200);
  assert.ok(first.next);
  const last=await (await read('proveit',{...period,after:first.next})).json();
  assert.equal(last.docs.length,1);
  assert.equal(last.next,null);
  const largeDay='2025-01-09';
  server.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10)
    INSERT INTO docs(path,collection,doc_id,data,source,updated_at)
    SELECT 'proveit/large-'||i,'proveit','large-'||i,
      json_object('date','${largeDay}','food',hex(zeroblob(100000))),'web',i FROM n`);
  const largePeriod={from:largeDay,to:largeDay};
  const largeFirst=await (await read('proveit',largePeriod)).json();
  assert.equal(largeFirst.docs.length,5,'the byte limit cuts a page before the row limit');
  assert.ok(largeFirst.bytes<=1024*1024);
  const largeLast=await (await read('proveit',{...largePeriod,after:largeFirst.next})).json();
  assert.equal(largeLast.docs.length,5);
  assert.equal(largeLast.next,null);
  assert.equal(new Set([...largeFirst.docs,...largeLast.docs].map(item=>item.id)).size,10);
  await seed('proveit/new-check',{date:day,at:1,method:'cook',food:'New check',pass:true});
  assert.equal((await read('proveit',{...period,after:first.next})).status(),409,'changing the collection invalidates the continuation');
  await choose(later);
  await page.locator('#inMsg').getByText(/choose a shorter period/i).waitFor();
  assert.equal(await page.locator('#inPdf').isDisabled(),true);
  assert.equal(await page.locator('#in-prove tbody tr').count(),0,'an incomplete period cannot be mistaken for a complete report');
  await choose('2099-01-01');
  await page.getByText('Choose a start and end date up to today.').waitFor();
  assert.equal(await page.locator('#inPdf').isDisabled(),true);
  server.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2001)
    INSERT INTO docs(path,collection,doc_id,data,source,updated_at)
    SELECT 'suppliers/site-'||i,'suppliers','site-'||i,json_object('name','Supplier '||i),'web',i FROM n`);
  await page.reload();
  await page.locator('#inMsg').getByText(/site list for suppliers reached 2,000/).waitFor();
  assert.equal(await page.locator('#inPdf').isDisabled(),true);
  assert.equal(await page.locator('#in-suppliers').count(),0,'a capped supplementary list is not passed off as complete');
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
  await page.locator('#inPdf:enabled').waitFor();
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

for(const width of [390,1440]) test(`Delivery saves accept or reject only once while a write is pending (${width}px)`, {timeout:60000}, async t => {
  const {server, seed, openPage, post} = await fixture(t);
  await seed("suppliers/dairy", {name:"Fixture Dairy"});
  const page = await openPage();
  await page.setViewportSize({width,height:900});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const writes = [];
  await page.route("**/api/db/set", async route => {
    const body=route.request().postDataJSON();
    if(!/^deliveries\//.test(body.path)) return route.continue();
    writes.push(body);
    if(writes.length===1){entered.resolve(); await release.promise}
    return route.continue();
  });
  try {
    await page.goto(server.base+"/?site=roastery#deliveries");
    await page.getByRole("radio",{name:"Fixture Dairy",exact:true}).click();
    await page.locator("#dv_chilled").fill("4");
    await page.locator("#dvPack").getByRole("button",{name:"No",exact:true}).click();
    await page.locator("#dvOrder").getByRole("button",{name:"Yes",exact:true}).click();
    await page.locator("#dvNote").fill("Fixture note");
    const accept=page.locator("#dvAccept"),reject=page.locator("#dvReject");
    await accept.click();
    await entered.promise;
    await accept.evaluate(button=>button.click());
    await reject.evaluate(button=>button.click());
    if(process.env.DELIVERY_SHOTS){
      await mkdir(process.env.DELIVERY_SHOTS,{recursive:true});
      await page.locator("#dvFormPanel").screenshot({path:`${process.env.DELIVERY_SHOTS}/${width}.png`});
    }
    assert.equal(await accept.isDisabled(),true);
    assert.equal(await reject.isDisabled(),true);
    await page.getByText("Saving delivery…",{exact:true}).waitFor();
    release.resolve();
    await t.waitFor(async()=>{assert.equal((await(await post("/api/db/query",{path:"deliveries"})).json()).docs.length,1)}, {timeout:10000});
    assert.deepEqual(writes.map(x=>x.data.outcome),["accepted"]);
    await page.getByText("1 recorded",{exact:true}).waitFor();
    await t.waitFor(async()=>assert.ok(await reject.isEnabled()));
  } finally {release.resolve();}
});

async function fillDelivering(page, supplier){
  await page.getByRole("radio",{name:supplier,exact:true}).click();
  await page.locator("#dv_chilled").fill("4");
  await page.locator("#dvPack").getByRole("button",{name:"No",exact:true}).click();
  await page.locator("#dvOrder").getByRole("button",{name:"Yes",exact:true}).click();
  await page.locator("#dvNote").fill("Fixture note");
}

test("Pending delivery fields cannot edit the submitted draft; refusal restores its controls", {timeout:60000}, async t => {
  const {server, seed, openPage, post} = await fixture(t);
  await seed("suppliers/dairy", {name:"Fixture Dairy"});
  const page = await openPage();
  const writes=[],held=Promise.withResolvers(),reply=Promise.withResolvers();
  await page.route("**/api/db/set", async route=>{
    const body=route.request().postDataJSON();
    if(!/^deliveries\//.test(body.path))return route.continue();
    writes.push(body);
    if(writes.length===1){
      held.resolve();await reply.promise;
      return route.fulfill({status:409,json:{code:"conflict",message:"Fixture delivery not accepted"}});
    }
    return route.continue();
  });
  try{
    await page.goto(server.base+"/?site=roastery#deliveries");
    await fillDelivering(page,"Fixture Dairy");
    await page.locator("#dvNoTemp").check();
    const note=page.locator("#dvNote"),reject=page.locator("#dvReject");
    await reject.press("Enter");
    await held.promise;
    await note.scrollIntoViewIfNeeded();
    const bounds=await note.boundingBox();
    assert.ok(bounds);
    await page.mouse.click(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
    await page.keyboard.type("Not part of the delivery");
    assert.equal(await note.inputValue(),"Fixture note","real pointer/keyboard cannot edit a pending draft");
    await page.evaluate(()=>document.querySelector("#dvNote").focus());
    assert.equal(await note.evaluate(node=>node===document.activeElement),false);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(()=>document.querySelector("#dvFormPanel").contains(document.activeElement)),false,
      "Tab skips the pending draft and its disabled actions");
    reply.resolve();
    await page.getByText("Couldn't save the delivery. Try again.",{exact:true}).waitFor();
    assert.equal(await note.inputValue(),"Fixture note");
    assert.equal(await page.locator("#dv_chilled").isDisabled(),true,"No chilled or frozen remains selected");
    assert.equal(await page.locator("#dvNoTemp").isChecked(),true);
    assert.equal(await page.locator("#dvAccept").isEnabled(),true);
    assert.equal(await reject.isEnabled(),true);
    assert.equal((await(await post("/api/db/query",{path:"deliveries"})).json()).docs.length,0);
    await note.fill("Corrected fixture note");
    await reject.click();
    await page.getByText("1 recorded · 1 rejected",{exact:true}).waitFor();
    assert.equal((await(await post("/api/db/query",{path:"deliveries"})).json()).docs.length,1);
    assert.deepEqual(writes.map(w=>[w.data.outcome,w.data.note]),[["rejected","Fixture note"],["rejected","Corrected fixture note"]]);
  }finally{reply.resolve()}
});

test("An old site's delivery acknowledgement cannot reset or unlock a newer site", {timeout:60000}, async t => {
  const {server, seed, openPage} = await fixture(t);
  await seed("suppliers/dairy", {name:"Fixture Dairy"});
  await seed("sites/cafe/suppliers/bakery", {name:"Fixture Bakery"});
  const page = await openPage();
  const roastery={entered:Promise.withResolvers(), release:Promise.withResolvers()};
  const cafe={entered:Promise.withResolvers(), release:Promise.withResolvers()};
  await page.route("**/api/db/set", async route=>{
    const {path}=route.request().postDataJSON();
    const fixture=/^deliveries\//.test(path)?roastery:/^sites\/cafe\/deliveries\//.test(path)?cafe:null;
    if(fixture){fixture.entered.resolve();await fixture.release.promise}
    return route.continue();
  });
  try{
    await page.goto(server.base+"/?site=roastery#deliveries");
    await fillDelivering(page,"Fixture Dairy");
    await page.locator("#dvAccept").click();
    await roastery.entered.promise;
    await page.locator("[data-sitebtn]:visible").click();
    await page.locator('#siteList [data-site="cafe"]').click();
    await fillDelivering(page,"Fixture Bakery");
    await page.locator("#dv_chilled").fill("5");
    await page.locator("#dvReject").click();
    await cafe.entered.promise;
    const acknowledged=page.waitForResponse(response=>response.url().endsWith("/api/db/set")&&/^deliveries\//.test(response.request().postDataJSON().path));
    roastery.release.resolve();
    await (await acknowledged).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await page.locator("#dv_chilled").inputValue(),"5");
    assert.equal(await page.locator("#dvAccept").isDisabled(),true);
    assert.equal(await page.locator("#dvReject").isDisabled(),true);
    assert.equal(await page.locator("#dvMsg").innerText(),"Saving delivery…");
    assert.equal(await page.locator("#toast",{hasText:"Fixture Dairy"}).isVisible(),false);
    cafe.release.resolve();
    await page.getByText("1 recorded · 1 rejected",{exact:true}).waitFor();
  }finally{roastery.release.resolve();cafe.release.resolve()}
});

for (const log of [
  {tab:'prove', collection:'proveit', list:'#pList', pill:'#pPill', title:'food', item:'Soup batch', more:'Show earlier checks', width:390},
  {tab:'deliveries', collection:'deliveries', list:'#dvList', pill:'#dvPill', title:'supplier', item:'North Mill Dairy delivery', more:'Show earlier deliveries', width:1280},
]) test(`the ${log.tab} log keeps older loaded records within reach`, {timeout:60000}, async t => {
  const {server, openPage, seed} = await fixture(t);
  const details = log.tab === 'prove' ? "'method','cook','pass',json('true'),'action','Probe verified'" : "'outcome','accepted','packaging','ok','order','ok','note','Probe verified'";
  server.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<215)
    INSERT INTO docs(path,collection,doc_id,data,source,updated_at)
    SELECT '${log.collection}/record-'||i,'${log.collection}','record-'||i,
      json_object('date','2026-10-20','at',i,'${log.title}','${log.item} '||i,${details}),'web',i FROM n`);
  const page = await openPage(undefined,log.width);
  await page.goto(server.base+'/#'+log.tab);
  await page.locator(log.pill,{hasText:'215'}).waitFor();
  const list=page.locator(log.list), rows=list.locator('.xrow');
  const more=list.getByRole('button',{name:log.more});
  const initial=await rows.count();
  assert.ok(initial<215);
  assert.ok(await more.isVisible(),`only ${initial} of the 215 loaded records are accessible`);
  assert.equal(await list.locator('.xmore .facts').count(),0,'collapsed records need only summaries');
  await more.focus();
  await more.press('Enter');
  const firstNew=rows.nth(initial).locator('.xmain');
  assert.equal(await firstNew.evaluate(element=>element===document.activeElement),true);
  const title=await firstNew.locator('b').innerText();
  await firstNew.press('Enter');
  await list.getByText('Probe verified',{exact:true}).waitFor();
  await seed(log.collection+'/newest',{date:'2026-10-20',at:300,[log.title]:'Newly added',method:'cook',pass:true,outcome:'accepted'});
  await page.locator(log.pill,{hasText:'216'}).waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.querySelector('b')?.textContent),title);
  assert.equal(await list.getByRole('button',{name:title,exact:false}).first().getAttribute('aria-expanded'),'true');
  while (await more.isVisible()) await more.click();
  assert.equal(await rows.count(),216);
  const oldest=rows.last();
  assert.equal(await oldest.locator('.xmain b').innerText(),log.item+' 1');
  await oldest.locator('.xmain').click();
  assert.equal(await oldest.getByText('Probe verified',{exact:true}).isVisible(),true);
  if(log.tab==='deliveries') assert.equal(await list.locator('.label').count(),1,'one date heading across all pages');
  await page.locator('[data-sitebtn]:visible').click();
  await page.locator('#siteList [data-site="cafe"]').click();
  await list.locator('.empty').waitFor();
  assert.equal(await rows.count(),0);
  assert.equal(await more.isVisible(),false);
});

for (const width of [390, 1280]) test(`a delayed task save leaves a different cleaning draft intact at ${width}px`, { timeout: 60000 }, async t => {
  const { server, seed, openPage } = await fixture(t);
  const page = await openPage(undefined, width);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await seed('cleaning/oven', { name: 'Oven clean', freq: 'weekly' });
  await seed('cleaning/sinks', { name: 'Clean sinks', freq: 'weekly' });
  const release = Promise.withResolvers(), started = Promise.withResolvers();
  await page.route('**/api/db/update', async route => {
    if (route.request().postDataJSON().path !== 'cleaning/oven') return route.continue();
    started.resolve();
    await release.promise;
    return route.continue();
  });
  await page.goto(server.base + '/#day');
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  if (width === 390) {
    await page.locator('#tabbar [data-diary-nav="records"]').click();
    await page.locator('#recordsHub [data-diary-nav="cleaning"]').click();
  } else {
    await page.locator('#snav [data-diary-nav="cleaning"]').click();
  }
  const edit = async name => {
    const row = page.locator('#kList .xrow').filter({ hasText: name });
    await row.locator('.xmain').click();
    await row.getByRole('button', { name: 'Edit cleaning task' }).click();
  };
  const save = page.locator('#kForm').getByRole('button', { name: 'Save', exact: true });
  const method = page.locator('#cleaning_f_how');
  try {
    await edit('Oven clean');
    await page.locator('#cleaning_f_name').fill('Clean oven nightly');
    await save.click();
    await started.promise;
    assert.equal(await save.isDisabled(), true);
    await edit('Clean sinks');
    await method.fill('Use food-safe sanitiser');
    assert.equal(await save.isEnabled(), true);
  } finally {
    release.resolve();
  }
  await page.locator('#toast', { hasText: 'Saved Clean oven nightly' }).waitFor();
  assert.equal(await page.locator('#kFormPanel').isVisible(), true);
  assert.equal(await method.inputValue(), 'Use food-safe sanitiser');
  assert.equal(await method.evaluate(input => document.activeElement === input), true);
  await save.click();
  await page.locator('#toast', { hasText: 'Saved Clean sinks' }).waitFor();
  await page.locator('#kFormPanel').waitFor({ state: 'hidden' });
});

for (const partial of [false, true]) test(
  `a ${partial ? 'partially saved' : 'saved'} new task keeps newer edits and retains its original task ID`, { timeout: 60000 }, async t => {
  const { server, post, openPage } = await fixture(t);
  const page = await openPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const localCreates = [];
  let refused = false;
  await page.route('**/api/db/set', async route => {
    const { path } = route.request().postDataJSON();
    if (path.startsWith('cleaning/')) localCreates.push(path);
    if (partial && path.startsWith('sites/cafe/cleaning/') && !refused) {
      refused = true;
      return route.fulfill({ status: 403, json: { code: 'permission_denied', message: 'Cafe copy refused' } });
    }
    if (path.startsWith('cleaning/') && localCreates.length === 1) {
      started.resolve();
      await release.promise;
    }
    return route.continue();
  });
  await page.goto(server.base + '/#cleaning');
  await page.locator('[data-panel="cleaning"][aria-busy="false"]').waitFor();
  await page.locator('#addBtn').click();
  await page.locator('#cleaning_f_name').fill('Wipe prep counter');
  await page.locator('#kForm label[for="cleaning_sites_cafe"]').click();
  const save = page.locator('#kForm').getByRole('button', { name: 'Save', exact: true });
  const method = page.locator('#cleaning_f_how');
  try {
    await save.click();
    await started.promise;
    await method.fill('Rinse after sanitising');
  } finally {
    release.resolve();
  }
  await page.locator('#toast', { hasText: partial ? "Couldn't save to Cafe" : 'Saved Wipe prep counter to Roastery, Cafe' }).waitFor();
  assert.equal(await method.inputValue(), 'Rinse after sanitising');
  assert.equal(await method.evaluate(input => document.activeElement === input), true);
  assert.equal(await page.locator('#cleaning_sites_cafe').isChecked(), true);
  await save.click();
  await page.locator('#kFormPanel').waitFor({ state: 'hidden' });
  await page.locator('#toast', { hasText: 'Saved Wipe prep counter to Roastery, Cafe' }).waitFor();
  assert.equal(localCreates.length, 1);
  for (const path of ['cleaning', 'sites/cafe/cleaning']) {
    const { docs } = await (await post('/api/db/query', { path })).json();
    assert.equal(docs.length, 1);
    assert.equal(docs[0].data.how, 'Rinse after sanitising');
  }
});

test('a refused task save leaves the active draft ready to retry', { timeout: 60000 }, async t => {
  const { server, seed, post, openPage } = await fixture(t);
  const page = await openPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const path = 'cleaning/oven';
  await seed(path, { name: 'Oven clean', freq: 'weekly' });
  const release = Promise.withResolvers(), started = Promise.withResolvers();
  let attempts = 0;
  await page.route('**/api/db/update', async route => {
    if (route.request().postDataJSON().path !== path || ++attempts > 1) return route.continue();
    started.resolve();
    await release.promise;
    return route.fulfill({ status: 403, json: { code: 'permission_denied', message: 'Cleaning save temporarily refused' } });
  });
  await page.goto(server.base + '/#cleaning');
  const row = page.locator('#kList .xrow').filter({ hasText: 'Oven clean' });
  await row.locator('.xmain').click();
  await row.getByRole('button', { name: 'Edit cleaning task' }).click();
  const save = page.locator('#kForm').getByRole('button', { name: 'Save', exact: true });
  const method = page.locator('#cleaning_f_how');
  await page.locator('#cleaning_f_name').fill('Oven clean at close');
  try {
    await save.click();
    await started.promise;
    await method.fill('Wipe the oven after it cools');
  } finally {
    release.resolve();
  }
  await page.locator('#toast', { hasText: 'Cleaning save temporarily refused' }).waitFor();
  assert.equal(await method.inputValue(), 'Wipe the oven after it cools');
  assert.equal(await method.evaluate(input => document.activeElement === input), true);
  await save.click();
  await page.locator('#toast', { hasText: 'Saved Oven clean at close' }).waitFor();
  await page.locator('#kFormPanel').waitFor({ state: 'hidden' });
  const { data } = await (await post('/api/db/get', { path })).json();
  assert.equal(data.name, 'Oven clean at close');
  assert.equal(data.how, 'Wipe the oven after it cools');
});
