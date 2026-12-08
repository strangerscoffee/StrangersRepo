import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const core = fileURLToPath(new URL('../public/shared/core.js', import.meta.url));
let browser;
before(async () => { browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}); });
after(async () => { await browser?.close(); });

async function fixture(t, { scope = 'staff', busy = '' } = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('http://session.test/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Private workspace</main>' }));
  await page.goto('http://session.test/');
  const time = Date.UTC(2026, 11, 4);
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 1000);
  await page.evaluate(({ scope, busy }) => {
    window.staffFixture = { busy, user: { id: 'first', role: scope === 'staff' ? 'admin' : 'wholesale' } };
    window.fetch = async (input, options = {}) => {
      const path = typeof input === 'string' ? input : new URL(input.url).pathname;
      const proof = new Headers(options.headers).has('x-sc-session-check');
      const kind = path === '/api/auth/me' || path === '/api/wholesale/session' ? (proof ? 'proof' : 'bootstrap') : path;
      // Retain the call list across the normal account-change reload.
      const calls = JSON.parse(sessionStorage.calls || '[]');
      sessionStorage.calls = JSON.stringify([...calls, kind]);
      if (kind === staffFixture.busy) return Response.json({}, { status: 503, headers: { 'Retry-After': '45' } });
      if (kind === '/api/admin/conflict') return staffFixture.conflict();
      return Response.json({ user: staffFixture.user });
    };
  }, { scope, busy });
  await page.addScriptTag({ path: core });
  await page.evaluate(scope => {
    SC.recheckOnPageshow();
    window.bootstrap = SC.startSession({ scope, clear: () => { sessionStorage.cleared = 'yes'; } });
  }, scope);
  return page;
}

const calls = page => page.evaluate(() => JSON.parse(sessionStorage.calls));
const resume = () => {
  dispatchEvent(new Event('online'));
  dispatchEvent(new Event('focus'));
  dispatchEvent(new StorageEvent('storage', { key: 'sc.session.event' }));
};

test('busy sign-in bootstrap respects the server delay across foreground signals and resumes with fresh proof', async t => {
  const page = await fixture(t, { busy: 'bootstrap' });
  await page.getByText(/Retrying automatically/).waitFor();
  assert.equal(await page.getByText('Private workspace').isVisible(), false);
  await page.evaluate(() => { staffFixture.busy = ''; });
  await page.evaluate(resume);
  assert.equal(await page.evaluate(() => fetch('/api/auth/me').catch(e => e.code)), 'session_unverified');
  await page.clock.runFor(44_999);
  assert.deepEqual(await calls(page), ['bootstrap']);
  await page.clock.runFor(2);
  assert.equal(await page.evaluate(async () => (await bootstrap).user.id), 'first');
  assert.deepEqual(await calls(page), ['bootstrap', 'bootstrap', 'proof']);
  assert.equal(await page.getByText('Private workspace').isVisible(), true);
});

test('a wholesale session under backoff conceals the old business and rejects protected calls until a new identity check', async t => {
  const page = await fixture(t, { scope: 'wholesale' });
  await page.evaluate(() => bootstrap);
  const verified = await page.evaluate(() => { staffFixture.busy = 'proof'; return SC.ensureSession({ force: true }); });
  assert.equal(verified, false);
  assert.equal(await page.getByText('Private workspace').isVisible(), false);
  await page.evaluate(() => { staffFixture.busy = ''; staffFixture.user.id = 'second'; });
  await page.evaluate(resume);
  const blocked = await page.evaluate(() => Promise.all([
    SC.ensureSession({ force: true, afterPending: true }),
    fetch('/api/wholesale/orders', { method: 'POST' }).catch(e => e.code),
    fetch('/api/wholesale/session').catch(e => e.code),
  ]));
  assert.deepEqual(blocked, [false, 'session_unverified', 'session_unverified']);
  await page.clock.runFor(44_999);
  assert.deepEqual(await calls(page), ['bootstrap', 'proof', 'proof']);
  const reload = page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() });
  await page.clock.runFor(2);
  await reload;
  assert.equal(await page.evaluate(() => sessionStorage.cleared), 'yes');
  assert.deepEqual(await calls(page), ['bootstrap', 'proof', 'proof', 'proof']);
});

test('explicit staff sign-out completes during a sign-in proof cooldown', async t => {
  const page = await fixture(t);
  await page.evaluate(() => bootstrap);
  await page.evaluate(() => { staffFixture.busy = 'proof'; return SC.ensureSession({ force: true }); });
  await page.evaluate(() => { void SC.signOut(); });
  await page.waitForURL('**/signin');
  assert.deepEqual(await calls(page), ['bootstrap', 'proof', 'proof', '/api/auth/logout']);
  assert.equal(await page.evaluate(() => sessionStorage.cleared), 'yes');
});

test('an aborted Request cannot invalidate the session while its 409 body is pending', async t => {
  const page = await fixture(t);
  await page.evaluate(() => bootstrap);
  const workspace = 'http://session.test/';
  const keepPage = route => route.abort('aborted');
  await page.route(workspace, keepPage);
  const canceled = await page.evaluate(async () => {
    const reading = Promise.withResolvers(), release = Promise.withResolvers();
    const response = new Response(new ReadableStream({
      async start(stream) {
        await release.promise;
        stream.enqueue(new TextEncoder().encode('{"code":"session_changed"}'));
        stream.close();
      },
    }), { status: 409 });
    const clone = response.clone.bind(response);
    response.clone = () => { reading.resolve(); return clone(); };
    staffFixture.conflict = () => response;
    const controller = new AbortController();
    staffFixture.request = new Request(location.origin + '/api/admin/conflict', { signal: controller.signal });
    const result = fetch(staffFixture.request).then(reply => reply.status, error => error.name);
    await reading.promise;
    controller.abort();
    release.resolve();
    return { result: await result, cleared: sessionStorage.cleared ?? null };
  });
  assert.deepEqual(canceled, { result: 'AbortError', cleared: null });
  assert.equal(await page.getByText('Private workspace').isVisible(), true);

  await page.unroute(workspace, keepPage);
  const reload = page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() });
  await page.evaluate(() => {
    staffFixture.conflict = () => Response.json({ code: 'session_changed' }, { status: 409 });
    // An explicit RequestInit signal must override the aborted Request signal.
    void fetch(staffFixture.request, { signal: null }).catch(() => {});
  });
  await reload;
  assert.equal(await page.evaluate(() => sessionStorage.cleared), 'yes');
});
