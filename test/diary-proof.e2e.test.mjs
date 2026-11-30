import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { startServer, SETUP_CODE } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const diaryCore = /\/diary\/core\.js(?:\?|$)/;

test('Diary fetches public code alongside sign-in proof and opens private connections only after verification', { timeout: 60000 }, async t => {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  const signIn = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Diary Owner', username: 'diary.proof', password: 'proof-test-password', code: SETUP_CODE }),
  });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.getSetCookie().find(v => /^sfbb_session=[\w-]/.test(v)).split(';')[0];
  const [name, value] = cookie.split('=');
  const seed = await fetch(server.base + '/api/db/set', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ path: 'settings/main', data: { opening: [{ id: 'o1', t: 'Check the bench' }], closedDays: [], weekly: [] } }),
  });
  assert.ok(seed.ok);
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

  for (const approved of [true, false]) {
    await t.test(approved ? 'valid proof opens Today' : 'rejected proof keeps all data locked', async () => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await context.addCookies([{ name, value, url: server.base }]);
      const page = await context.newPage(), privateReads = [], freshProofs = [], sockets = [];
      const releaseCode = Promise.withResolvers(), releaseProof = Promise.withResolvers();
      const freshProof = req => new URL(req.url()).pathname === '/api/auth/me' && req.headers()['x-sc-session-check'] === '1';
      const signInPicker = req => new URL(req.url()).pathname === '/api/auth/people' &&
        req.method() === 'GET' && new URL(req.frame().url()).pathname === '/signin';
      page.on('request', req => {
        const path = new URL(req.url()).pathname;
        if (freshProof(req)) freshProofs.push(req);
        if (path.startsWith('/api/') && path !== '/api/auth/me' && !signInPicker(req)) privateReads.push(path);
      });
      await context.routeWebSocket('**/api/live', ws => { sockets.push(ws); ws.connectToServer(); });
      await page.route(diaryCore, async route => { await releaseCode.promise; await route.continue(); });
      await page.route('**/api/auth/me', async route => {
        if (!freshProof(route.request())) return route.continue();
        await releaseProof.promise;
        return approved ? route.continue() : route.fulfill({ status: 401, json: { user: null } });
      });
      try {
        // Both requests must start even though neither response is available yet.
        await Promise.all([
          page.waitForRequest(req => diaryCore.test(req.url()), { timeout: 7000 }),
          page.waitForRequest(freshProof, { timeout: 7000 }),
          page.goto(server.base + '/#day', { waitUntil: 'commit' }),
        ]);
        releaseCode.resolve();
        await page.waitForFunction(() => typeof diaryLoading === 'object' && S.tab === 'day');
        await page.waitForLoadState('load');
        assert.equal(await page.locator('html').getAttribute('data-sc-session-locked'), '');
        assert.equal(await page.getByText('Check the bench', { exact: true }).count(), 0);
        assert.deepEqual(privateReads, []);
        assert.equal(sockets.length, 0, 'no live connection while the fresh proof is held');
        if (approved) {
          releaseProof.resolve();
          await page.locator('#openList').getByText('Check the bench', { exact: true }).waitFor();
          await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
          assert.ok(privateReads.includes('/api/db/poll'));
          assert.ok(sockets.length > 0, 'live updates start for the verified person');
        } else {
          await context.clearCookies();
          const picker = page.waitForResponse(response => signInPicker(response.request()));
          releaseProof.resolve();
          await page.waitForURL(/\/signin/);
          assert.deepEqual(await (await picker).json(), { people: [] }, 'an untrusted sign-in device gets no staff list');
          assert.deepEqual(privateReads, []);
          assert.equal(sockets.length, 0);
        }
        assert.equal(freshProofs.length, 1, 'exactly one fresh startup identity proof');
      } finally {
        releaseCode.resolve();
        releaseProof.resolve();
        await context.close();
      }
    });
  }
});
