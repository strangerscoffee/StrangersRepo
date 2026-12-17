import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const editorModule = /\/diary\/(?:plan-editor|inspection-editor|onboarding-editor|plan-format)\.js(?:\?|$)/;
const plans = /\/diary\/plan-editor\.js(?:\?|$)/;
const inspections = /\/diary\/inspection-editor\.js(?:\?|$)/;

async function fixture(t, desktop = false) {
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
  const context = await browser.newContext(desktop ? { viewport: { width: 1280, height: 900 } } : { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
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

for (const desktop of [false, true]) {
  const viewport = desktop ? 'desktop' : 'phone';
  const scenarios = [
    ['new edits in the current inspection', false, false],
    ['a reopened inspection draft', true, false],
    ['a reopened inspection draft edited before the next poll', true, true],
  ];
  for (const [draft, reopen, editAfterAcknowledgment] of scenarios) {
    test(`Diary keeps ${draft} after a previous save finishes on ${viewport}`, { timeout: 60000 }, async t => {
      const { server, cookie, context } = await fixture(t, desktop);
      const page = await context.newPage();
      const inspectionPath = 'inspections/editor-review';
      const legacyIssues = [{ issue: 'Check the scales' }, { issue: 'Clean the packing bench' }];
      const seeded = await fetch(server.base + '/api/db/set', {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ path: inspectionPath, data: {
          inspectionDate: '2026-12-01', issues: legacyIssues, history: [], updatedAt: 1,
        } }),
      });
      assert.equal(seeded.status, 200);
      await page.goto(server.base + '/?site=roastery#eho');
      await page.getByRole('button', { name: 'Edit inspection', exact: true }).click();
      const summary = page.getByRole('textbox', { name: 'Summary', exact: true });
      const notes = page.getByRole('textbox', { name: 'Notes', exact: true });
      const authority = page.getByRole('textbox', { name: 'Local authority', exact: true });
      await summary.fill('Submitted summary');
      if (reopen) await authority.fill('First authority');
      const save = page.locator('#ehoSaveBtn');
      const back = page.locator('#ehoBack');
      const sets = response => new URL(response.url()).pathname === '/api/db/set';
      const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const refusal = message => ({ status: 403, json: { code: 'permission_denied', message } });

      // A refusal keeps the originating draft retryable.
      const retryMessage = 'The inspection write was refused';
      await page.route('**/api/db/set', route => route.fulfill(refusal(retryMessage)), { times: 1 });
      await save.click();
      await page.getByText(retryMessage, { exact: true }).waitFor();
      assert.equal(await summary.inputValue(), 'Submitted summary');
      assert.ok(await save.isEnabled());

      const started = Promise.withResolvers(), send = Promise.withResolvers();
      const release = Promise.withResolvers(), stored = Promise.withResolvers(), releasePoll = Promise.withResolvers();
      await page.route('**/api/db/set', async route => {
        started.resolve();
        await send.promise;
        const response = await route.fetch();
        stored.resolve(response.status());
        await release.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      try {
        await save.click();
        await started.promise;
        if (!reopen) send.resolve();
        if (reopen) {
          await back.click();
          await page.getByRole('button', { name: 'Discard unsaved changes?' }).click();
          await page.getByRole('button', { name: 'Edit inspection', exact: true }).click();
        }
        // A confirmed edit must be visible even when the next snapshot is delayed.
        await page.route('**/api/db/poll', async route => { await releasePoll.promise; await route.continue(); });
        const field = reopen ? notes : summary;
        if (!editAfterAcknowledgment) {
          if (reopen) await authority.fill('Later authority');
          await field.fill('New text still being written');
          await field.evaluate(input => input.setSelectionRange(3, 7));
        } else {
          await field.focus();
        }
        assert.ok(await save.isDisabled(), 'The pending write serializes saves of this inspection');
        send.resolve();
        assert.equal(await stored.promise, 200);
        const arrived = page.waitForResponse(sets);
        release.resolve();
        await (await arrived).finished();
        await settled();
        assert.equal(await summary.isVisible(), true, 'the inspection draft remains open');
        assert.ok(await field.evaluate(input => input === document.activeElement));
        if (editAfterAcknowledgment) {
          assert.equal(await summary.inputValue(), 'Submitted summary');
          await authority.fill('Later authority');
          await field.fill('New text still being written');
        } else {
          assert.deepEqual(await field.evaluate(input => [input.selectionStart, input.selectionEnd]), [3, 7]);
        }
        assert.equal(await field.inputValue(), 'New text still being written');
        assert.ok(await field.evaluate(input => input === document.activeElement));
        assert.equal(await page.locator('#ehoSaveState').textContent(), 'Unsaved changes');
        assert.ok(await save.isEnabled());
        const saved = page.waitForResponse(sets);
        await save.click();
        assert.equal((await saved).status(), 200);
        if (editAfterAcknowledgment) {
          await page.locator('#ehoEditView').waitFor({ state: 'hidden' });
          await page.getByRole('button', { name: 'Edit inspection', exact: true }).click();
          assert.equal(await summary.inputValue(), 'Submitted summary');
          assert.equal(await notes.inputValue(), 'New text still being written');
          await page.getByRole('textbox', { name: 'Inspector', exact: true }).fill('Third accepted change');
          const thirdSave = page.waitForResponse(sets);
          await save.click();
          assert.equal((await thirdSave).status(), 200);
        }
        await page.getByText('New text still being written', { exact: true }).waitFor({ timeout: 5000 });
        releasePoll.resolve();
        await page.reload();
        await page.getByText('New text still being written', { exact: true }).waitFor();
      } finally { send.resolve(); release.resolve(); releasePoll.resolve(); }

      const storedRecord = await fetch(server.base + '/api/db/get', {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ path: inspectionPath }),
      });
      assert.equal(storedRecord.status, 200);
      const { data } = await storedRecord.json();
      if (reopen) {
        assert.equal(data.summary, 'Submitted summary', 'the reopened save preserves the earlier independent change');
        assert.equal(data.notes, 'New text still being written');
        assert.equal(data.authority, 'Later authority', 'the later intentional edit wins when both drafts changed a field');
      }
      assert.deepEqual(data.issues, legacyIssues, 'Legacy rows with missing IDs remain separate');
      if (editAfterAcknowledgment) assert.equal(data.inspector, 'Third accepted change');
      assert.equal(data.history.filter(entry => entry.what === 'Edited').length, editAfterAcknowledgment ? 3 : 2,
        'Only accepted writes enter the history');

      if (!reopen || editAfterAcknowledgment) return;
      await page.getByRole('button', { name: 'Edit inspection', exact: true }).click();
      await summary.fill('Discarded submission');
      const refused = Promise.withResolvers(), releaseRefusal = Promise.withResolvers();
      const staleMessage = 'The discarded inspection write was refused';
      await page.route('**/api/db/set', async route => {
        refused.resolve();
        await releaseRefusal.promise;
        await route.fulfill(refusal(staleMessage));
      }, { times: 1 });
      try {
        await save.click();
        await refused.promise;
        await back.click();
        await page.getByRole('button', { name: 'Discard unsaved changes?' }).click();
        await page.getByRole('button', { name: 'Edit inspection', exact: true }).click();
        assert.equal(await summary.inputValue(), 'Submitted summary');
        await notes.fill('Replacement draft after rejection');
        const arrived = page.waitForResponse(sets);
        releaseRefusal.resolve();
        await (await arrived).finished();
        await settled();
        assert.equal(await summary.inputValue(), 'Submitted summary', 'a refused discarded draft does not repopulate the reopened inspection');
        assert.equal(await notes.inputValue(), 'Replacement draft after rejection');
        assert.equal(await page.getByText(staleMessage, { exact: true }).isVisible(), false);
        assert.ok(await save.isEnabled());
      } finally { releaseRefusal.resolve(); }
    });
  }
}
