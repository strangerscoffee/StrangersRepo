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
        let refuseCafe = true;
        const request = '**/api/db/set';
        await page.route(request, async route => {
          const body = route.request().postDataJSON();
          if (refuseCafe && body.path.startsWith('sites/cafe/plans/')) {
            refuseCafe = false;
            return route.fulfill({ status: 403, json: { code: 'fixture_refused', message: 'Cafe save refused.' } });
          }
          if (!body.path.startsWith('plans/')) return route.continue();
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

          await page.locator('#pl_sites_cafe').check();
          await save.click();
          await page.getByText("Couldn't save to Cafe; check the connection and save again.", { exact: true }).waitFor();
          assert.equal(await state.textContent(), 'Unsaved changes');
          assert.ok(await save.isEnabled(), 'a partial save can be retried without changing the draft');
          await save.click();
          await state.filter({ hasText: /^Saved / }).waitFor();
          assert.equal(writes.at(-1).linkId, writes.at(-2).linkId);
          await page.goto(server.base + '/?site=cafe#plans');
          await page.locator('#plList').getByText(label + ' clean reopen pending', { exact: true }).waitFor();
        } finally { release.resolve(); send.resolve(); cleanSend.resolve(); poll.resolve(); }
      } finally { await context.close(); }
    });
  }
});
