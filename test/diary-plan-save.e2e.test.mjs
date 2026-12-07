import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('a pending plan save leaves newer edits ready to save', { timeout: 90000 }, async t => {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  const setup = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Plan Tester', username: 'plans.tester', password: 'test-plan-password', code: SETUP_CODE }),
  });
  assert.equal(setup.status, 200);
  const [name, value] = setup.headers.getSetCookie().find(v => /^sfbb_session=[\w-]/.test(v)).split(';')[0].split('=');
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

  for (const [label, options] of [
    ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
    ['desktop', { viewport: { width: 1280, height: 900 } }],
  ]) {
    await t.test(label, async () => {
      const context = await browser.newContext(options);
      try {
        await context.addCookies([{ name, value, url: server.base }]);
        const page = await context.newPage();
        await page.goto(server.base + '/?site=roastery#plans');
        await page.locator('[data-panel="plans"][aria-busy="false"]').waitFor();
        await page.locator('#addBtn').click();
        await page.getByRole('menuitem', { name: 'New HACCP plan' }).click();
        const title = page.getByRole('textbox', { name: 'Title', exact: true });
        await title.waitFor();
        const save = page.locator('#plSaveBtn'), state = page.locator('#plSaveState');
        const writes = [];
        const stored = Promise.withResolvers(), release = Promise.withResolvers();
        const intercepted = Promise.withResolvers(), send = Promise.withResolvers();
        const cleanIntercepted = Promise.withResolvers(), cleanSend = Promise.withResolvers();
        const poll = Promise.withResolvers();
        const captured = Promise.withResolvers(), releaseStale = Promise.withResolvers(), releaseFresh = Promise.withResolvers();
        let planPath, capturedPoll = false;
        let refuseCafe = true;
        const request = '**/api/db/set';
        await page.route(request, async route => {
          const body = route.request().postDataJSON();
          if (refuseCafe && body.path.startsWith('sites/cafe/plans/')) {
            refuseCafe = false;
            return route.fulfill({ status: 403, json: { code: 'fixture_refused', message: 'Cafe save refused.' } });
          }
          if (!body.path.startsWith('plans/')) return route.continue();
          planPath = body.path;
          writes.push(body.data);
          if (writes.length === 1) {
            const response = await route.fetch();
            stored.resolve(response.status());
            await release.promise;
            return route.fulfill({ response });
          }
          if (body.data.title === label + ' refused plan') {
            return route.fulfill({ status: 422, json: { code: 'fixture_refused', message: 'Plan save refused. Try again.' } });
          }
          if (body.data.title === label + ' pending across reopen') {
            intercepted.resolve();
            await send.promise;
          }
          if (body.data.title === label + ' clean reopen pending') {
            cleanIntercepted.resolve();
            await cleanSend.promise;
          }
          return route.continue();
        });
        try {
          await title.fill(label + ' submitted plan');
          await save.click();
          assert.equal(await stored.promise, 200);
          const reply = page.waitForResponse(response => response.url().endsWith('/api/db/set'));
          await title.fill(label + ' newer plan');
          assert.equal(await state.textContent(), 'Saving…');
          assert.ok(await save.isDisabled(), 'the pending save disables a second click');
          await save.dispatchEvent('click');
          release.resolve();
          await (await reply).finished();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await state.textContent(), 'Unsaved changes');
          assert.deepEqual(writes.map(body => body.title), [label + ' submitted plan']);
          assert.ok(await title.evaluate(input => input === document.activeElement));
          assert.ok(await save.isEnabled());

          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();

          await title.fill(label + ' refused plan');
          await save.click();
          await page.getByText('Plan save refused. Try again.', { exact: true }).waitFor();
          assert.equal(await state.textContent(), 'Unsaved changes');
          assert.ok(await save.isEnabled());
          await title.fill(label + ' retried plan');
          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();
          assert.deepEqual(writes.map(body => body.title), [
            label + ' submitted plan', label + ' newer plan', label + ' refused plan', label + ' retried plan',
          ]);

          await page.reload();
          await page.locator('#plList').getByText(label + ' retried plan', { exact: true }).click();
          assert.equal(await title.inputValue(), label + ' retried plan');
          assert.equal(await page.getByText(/· Edited ·/).count(), 3, 'only accepted saves add history');

          // Hold the next write before it reaches the Worker.
          const notes = page.getByRole('textbox', { name: 'Notes', exact: true });
          await page.route('**/api/db/poll', async route => {
            await poll.promise;
            await route.continue();
          });
          await title.fill(label + ' pending across reopen');
          await save.click();
          await intercepted.promise;
          await page.locator('#plBack').click();
          await page.locator('#plBack').click();
          await page.locator('#plList').getByText(label + ' retried plan', { exact: true }).click();
          await notes.fill(label + ' notes while pending');
          assert.ok(await save.isDisabled(), 'the reopened editor cannot send a write ahead of the earlier request');
          const priorReply = page.waitForResponse(response => response.url().endsWith('/api/db/set') &&
            response.request().postDataJSON().data.title === label + ' pending across reopen');
          send.resolve();
          await (await priorReply).finished();
          await state.filter({ hasText: 'Unsaved changes' }).waitFor();
          assert.ok(await notes.evaluate(input => input === document.activeElement));
          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();
          assert.equal(writes.at(-1).title, label + ' pending across reopen', 'the second write retains the first title');
          assert.equal(writes.at(-1).notes, label + ' notes while pending');
          poll.resolve();
          await page.reload();
          await page.locator('#plList').getByText(label + ' pending across reopen', { exact: true }).click();
          assert.equal(await notes.inputValue(), label + ' notes while pending');
          assert.equal(await page.getByText(/· Edited ·/).count(), 5, 'both accepted saves remain in history after reopening');

          await title.fill(label + ' clean reopen pending');
          await save.click();
          await cleanIntercepted.promise;
          await page.locator('#plBack').click();
          await page.locator('#plBack').click();
          await page.locator('#plList').getByText(label + ' pending across reopen', { exact: true }).click();
          await notes.focus();
          cleanSend.resolve();
          await state.filter({ hasText: /^Saved / }).waitFor();
          assert.ok(await notes.evaluate(input => input === document.activeElement), 'the earlier acknowledgement preserves focus');
          await notes.fill(label + ' notes after acknowledgement');
          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();
          await page.reload();
          await page.locator('#plList').getByText(label + ' clean reopen pending', { exact: true }).click();
          assert.equal(await notes.inputValue(), label + ' notes after acknowledgement');

          // Deliver a genuine pre-save list response after the local write has been acknowledged.
          const originalResponse = await context.request.post(server.base + '/api/db/get', { data: { path: planPath } });
          assert.ok(originalResponse.ok());
          const original = (await originalResponse.json()).data;
          const triggerTitle = label + ' stale poll trigger';
          await page.route('**/api/db/poll', async route => {
            const body = route.request().postDataJSON();
            const plans = body.queries.find(query => query.path === 'plans');
            if (!plans) return route.continue();
            if (capturedPoll) {
              await releaseFresh.promise;
              return route.continue();
            }
            capturedPoll = true;
            delete plans.ver;
            delete plans.delta;
            const response = await route.fetch({ postData: body });
            const payload = await response.json();
            captured.resolve(payload.results[plans.key].docs.find(doc => 'plans/' + doc.id === planPath).data);
            await releaseStale.promise;
            await route.fulfill({ response });
          });
          const postPlan = (path, data) => context.request.post(server.base + '/api/db/set', { data: { path, data } });
          assert.ok((await postPlan(planPath + '-trigger', { ...original, title: triggerTitle })).ok());
          assert.equal((await captured.promise).title, label + ' clean reopen pending');
          const acceptedTitle = label + ' saved before fresh poll';
          await title.fill(acceptedTitle);
          await notes.fill(label + ' saved notes');
          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();
          const list = page.locator('#plList');
          if (label === 'phone') {
            await page.locator('#plBack').click();
            await list.getByText(acceptedTitle, { exact: true }).click();
          }
          await notes.focus();
          releaseStale.resolve();
          await list.getByText(triggerTitle, { exact: true }).waitFor({ state: 'attached' });
          assert.equal(await title.inputValue(), acceptedTitle);
          assert.equal(await notes.inputValue(), label + ' saved notes');
          assert.ok(await notes.evaluate(input => input === document.activeElement), 'the older poll preserves focus');

          const externalTitle = label + ' latest server version';
          assert.ok((await postPlan(planPath, { ...original, title: externalTitle })).ok());
          releaseFresh.resolve();
          await page.waitForFunction(title => document.querySelector('#pl_title').value === title, externalTitle);

          await page.locator('#pl_sites_cafe').check();
          await save.click();
          await page.getByText("Couldn't save to Cafe; check the connection and save again.", { exact: true }).waitFor();
          assert.equal(await state.textContent(), 'Unsaved changes');
          assert.ok(await save.isEnabled(), 'a partial save can be retried without changing the draft');
          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();
          assert.equal(writes.at(-1).linkId, writes.at(-2).linkId);
          await page.goto(server.base + '/?site=cafe#plans');
          await page.locator('#plList').getByText(externalTitle, { exact: true }).waitFor();
        } finally {
          release.resolve(); send.resolve(); cleanSend.resolve(); poll.resolve();
          releaseStale.resolve(); releaseFresh.resolve();
        }
      } finally { await context.close(); }
    });
  }
});
