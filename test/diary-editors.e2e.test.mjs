import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const editorModule = /\/diary\/(?:plan-editor|inspection-editor|onboarding-editor|plan-format)\.js(?:\?|$)/;
const plans = /\/diary\/plan-editor\.js(?:\?|$)/;
const inspections = /\/diary\/inspection-editor\.js(?:\?|$)/;

async function fixture(t) {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  const response = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Management Tester', username: 'diary.management', password: 'test-management-password', code: SETUP_CODE }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.getSetCookie().find(v => /^sfbb_session=[\w-]/.test(v)).split(';')[0];
  const [name, value] = cookie.split('=');
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await context.addCookies([{ name, value, url: server.base }]);
  return { server, cookie, context };
}

test('Diary starts without secondary forms, loads only the selected editor and recovers a failed direct visit', { timeout: 90000 }, async t => {
  const { server, cookie, context } = await fixture(t);
  async function seed(path, data) {
    const result = await fetch(server.base + '/api/db/set', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ path, data }),
    });
    assert.ok(result.ok, await result.text());
  }
  await seed('plans/pack', { type: 'haccp', title: 'Packing safety', scope: 'Packing', steps: [{ step: 'Packing', hazardType: 'Physical' }], notes: '', history: [], updatedAt: 1 });
  await seed('onboarding/pack', {
    category: 'Induction', title: 'Packing induction', visibility: 'shared-business', ownerUserId: null,
    sections: [{ heading: 'Equipment', body: 'Check the scales' }], history: [], updatedAt: 1,
  });

  const page = await context.newPage(), modules = [], errors = [];
  page.on('request', request => { if (editorModule.test(request.url())) modules.push(new URL(request.url()).pathname.split('/').pop()); });
  page.on('pageerror', error => errors.push(error.message));
  const ready = tab => page.locator('[data-panel="' + tab + '"][aria-busy="false"]').waitFor();
  const open = tab => page.evaluate(tab => { location.hash = tab; }, tab);

  await page.goto(server.base + '/#day');
  await ready('day');
  assert.deepEqual(modules, []);
  assert.equal(await page.locator('#sForm input, #tTopics input, #tSites input').count(), 0, 'unused forms have no generated controls');
  // The accident inputs are static. Its save handler is attached on the first visit.
  const cdp = await context.newCDPSession(page);
  async function accidentSaveListeners() {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("#aSave")' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    await cdp.send('Runtime.releaseObject', { objectId: result.objectId });
    return listeners.filter(listener => listener.type === 'click').length;
  }
  assert.equal(await accidentSaveListeners(), 0);

  const release = Promise.withResolvers();
  await page.route(plans, async route => { await release.promise; await route.continue(); }, { times: 1 });
  try {
    const started = page.waitForRequest(request => plans.test(request.url()));
    await open('plans');
    await started;
    await page.locator('[data-panel="plans"][aria-busy="true"]').waitFor({ state: 'attached' });
    await open('day');
    await ready('day');
  } finally { release.resolve(); }
  await page.waitForFunction(() => performance.getEntriesByType('resource').some(r => /\/diary\/plan-editor\.js(?:\?|$)/.test(r.name)));
  assert.equal(await page.locator('#pageTitle').textContent(), 'Today');
  await open('plans');
  await page.locator('#plList').getByText('Packing safety', { exact: true }).click();
  const table = page.getByRole('region', { name: 'Hazards and controls' });
  await table.focus();
  assert.ok(await table.evaluate(region => region.scrollWidth > region.clientWidth && region === document.activeElement));
  assert.ok(await table.locator('.plan-check').evaluate(label => label.getBoundingClientRect().height >= 44));
  await table.getByRole('button', { name: 'Add a row below row 1' }).click();
  assert.ok(await table.locator('tbody tr:nth-child(2) textarea').first().evaluate(input => input === document.activeElement));
  await table.getByRole('button', { name: 'Delete row 2', exact: true }).click();
  await table.getByRole('button', { name: 'Confirm delete row 2' }).click();
  assert.ok(await table.locator('tbody tr textarea').first().evaluate(input => input === document.activeElement));
  await page.locator('#pl_title').fill('Updated packing safety');
  await page.locator('#plSaveBtn').click();
  await page.locator('#plSaveState', { hasText: 'Saved' }).waitFor();
  assert.ok(!modules.includes('onboarding-editor.js') && !modules.includes('inspection-editor.js'), 'Plans loads only its own editor');
  await open('onboarding');
  await page.locator('#obList').getByText('Packing induction', { exact: true }).click();
  await page.locator('#obEditView').waitFor();
  assert.equal(modules.filter(name => name === 'plan-editor.js').length, 1, 'returning to Plans reuses its code');
  assert.equal(modules.filter(name => name === 'onboarding-editor.js').length, 1);
  assert.ok(!modules.includes('inspection-editor.js'));
  await page.goto(server.base + '/#plans');
  await page.reload();
  await page.locator('#plList').getByText('Updated packing safety', { exact: true }).waitFor();

  await open('suppliers');
  await ready('suppliers');
  await page.locator('#addBtn').click();
  await page.locator('#s_name').waitFor();
  await open('accidents');
  await ready('accidents');
  await page.locator('#addBtn').click();
  await page.locator('#aPlace').waitFor();
  assert.equal(await accidentSaveListeners(), 1);
  await open('staff');
  await ready('staff');
  await page.locator('#addBtn').click();
  assert.ok(await page.locator('#tTopics input').count());
  await open('accidents');
  await ready('accidents');
  assert.equal(await accidentSaveListeners(), 1, 'returning to the form does not attach duplicate save actions');

  // A fresh page must recover when its first request for editor code fails.
  const direct = await context.newPage();
  direct.on('pageerror', error => errors.push(error.message));
  await direct.route(inspections, route => route.abort('failed'));
  await direct.goto(server.base + '/#eho');
  await direct.locator('#diaryLoading').getByRole('button', { name: 'Reload diary' }).waitFor();
  assert.ok(await direct.locator('[data-panel="eho"]').evaluate(panel => panel.inert));
  await direct.unroute(inspections);
  await direct.locator('#diaryLoading').getByRole('button', { name: 'Reload diary' }).click();
  await direct.locator('[data-panel="eho"][aria-busy="false"]').waitFor();
  await direct.getByText(/No inspection recorded for the Roastery yet/).waitFor();
  assert.deepEqual(errors, []);
});

test('a late create response saves the original site record and leaves the new site editor closed', { timeout: 60000 }, async t => {
  const { server, cookie, context } = await fixture(t);
  const errors = [];

  async function savedDoc(path) {
    const result = await fetch(server.base + '/api/db/get', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ path }),
    });
    assert.equal(result.status, 200);
    return result.json();
  }
  for (const [tab, collection, editor] of [['plans', 'plans', '#planEditView'], ['eho', 'inspections', '#ehoEditView']]) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.base + '/?site=roastery#' + tab);
    await page.locator('[data-panel="' + tab + '"][aria-busy="false"]').waitFor();
    const created = Promise.withResolvers(), release = Promise.withResolvers();
    let path;
    await page.route('**/api/db/set', async route => {
      path = route.request().postDataJSON().path;
      const response = await route.fetch();
      created.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    }, {times: 1});
    try {
      if (tab === 'plans') {
        await page.locator('#addBtn').click();
        await page.getByRole('menuitem', { name: 'New HACCP plan' }).click();
      } else await page.locator('#ehoManual').click();
      assert.equal(await created.promise, 200);
      assert.ok(path.startsWith(collection + '/'));
      await page.locator('[data-sitebtn]:visible').click();
      await page.locator('#siteList [data-site="cafe"]').click();
      await page.locator('[data-sitebtn]:visible', { hasText: 'Cafe' }).waitFor();
      await page.locator('[data-panel="' + tab + '"][aria-busy="false"]').waitFor();
      const arrived = page.waitForResponse(r => new URL(r.url()).pathname === '/api/db/set');
      release.resolve();
      await (await arrived).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator(editor).isHidden(), true, tab);
      assert.equal(await page.evaluate(tab => tab === 'plans' ? S.plan : S.insp, tab), null, tab);
      assert.ok((await savedDoc(path)).exists, 'the original Roastery record was saved');
      assert.equal((await savedDoc('sites/cafe/' + path)).exists, false, 'no crossed-site write');
    } finally { release.resolve(); await page.close(); }
  }
  assert.deepEqual(errors, []);
});
