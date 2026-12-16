import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startServer, SETUP_CODE, reviewedWeekWrite } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('an in-flight My Shifts reply cannot render after another employee signs in', { timeout: 60000 }, async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const request = async (method, path, body, cookie = '') => {
    const response = await fetch(server.base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    if (!response.ok) assert.fail(path + ' status ' + response.status + ': ' + await response.text());
    return response;
  };
  const post = (path, body, cookie) => request('POST', path, body, cookie);
  const cookieOf = response => response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(';')[0];
  const admin = cookieOf(await post('/api/auth/setup', { code: SETUP_CODE, name: 'Rota Owner', username: 'rota.owner', password: 'owner-test-password' }));
  async function employee(name, username) {
    const response = await post('/api/admin/users', { name, username, role: 'staff', password: 'temporary-test-password' }, admin);
    const { user } = await response.json();
    const password = username + '-personal-password';
    const signedIn = await post('/api/auth/change', { username, password: 'temporary-test-password', newPassword: password });
    return { id: user.id, username, password, cookie: cookieOf(signedIn) };
  }
  const first = await employee('First Employee', 'rota.first'), second = await employee('Second Employee', 'rota.second');
  const profile = await fetch(server.base + '/api/rota/me', { headers: { cookie: first.cookie } });
  assert.ok(profile.ok);
  const date = new Date((await profile.json()).today + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + 1);
  const day = date.toISOString().slice(0, 10);
  const firstNote = 'First private handover', secondNote = 'Second private handover';
  for (const [employee, note] of [[first, firstNote], [second, secondNote]]) {
    await post('/api/rota/shifts', { day, site: 'office', start: '08:00', end: '16:00', breakMins: 30, job: '', userId: employee.id, note }, admin);
  }
  await reviewedWeekWrite(request, '/api/rota/week/publish', { week: day }, admin);

  const context = await browser.newContext();
  await context.addCookies([{ name: 'sfbb_session', value: first.cookie.split('=')[1], url: server.base }]);
  const page = await context.newPage();
  const oldResult = Promise.withResolvers(), releaseOld = Promise.withResolvers();
  const proof = Promise.withResolvers(), releaseProof = Promise.withResolvers();
  const initialProof = Promise.withResolvers(), releaseInitialProof = Promise.withResolvers();
  const initialProfile = Promise.withResolvers(), releaseInitialProfile = Promise.withResolvers();
  const allReads = [], leaks = [];
  page.on('request', request => allReads.push(new URL(request.url()).pathname));
  let starting = true, profileGate = { result: initialProfile, release: releaseInitialProfile };
  await page.exposeFunction('recordPrivateShift', () => leaks.push(true));
  let holdingOld = true;
  await page.exposeFunction('holdIdentityTestResponse', async (path, data, focusProof) => {
    if (path === '/api/auth/me' && starting) {
      starting = false;
      initialProof.resolve();
      await releaseInitialProof.promise;
    } else if (path === '/api/rota/me' && profileGate) {
      const gate = profileGate;
      profileGate = undefined;
      gate.result.resolve();
      await gate.release.promise;
    } else if (path === '/api/rota/mine' && holdingOld) {
      holdingOld = false;
      oldResult.resolve(data);
      await releaseOld.promise;
    } else if (path === '/api/auth/me' && focusProof) {
      proof.resolve(data.user.id);
      await releaseProof.promise;
    }
  });
  // Hold the real response at the browser boundary, before it reaches the application.
  await page.addInitScript(() => {
    const fetchFromWorker = window.fetch.bind(window);
    window.fetch = async (...args) => {
      // A navigation refresh can return the previous account's full /me after login.
      // Identify the compact proof when it starts, before awaiting any reply.
      const focusProof = window.holdFocusProof && new Headers(args[1]?.headers ?? args[0]?.headers).get('x-sc-session-check') === '1';
      if (focusProof) window.holdFocusProof = false;
      const response = await fetchFromWorker(...args);
      const path = new URL(response.url).pathname;
      if (response.ok && ['/api/rota/mine', '/api/rota/me', '/api/auth/me'].includes(path)) {
        await window.holdIdentityTestResponse(path, await response.clone().json(), focusProof);
        if (path === '/api/rota/mine') window.mineResponseReleased = true;
      }
      return response;
    };
  });
  try {
    await page.goto(server.base + '/rota/');
    await initialProof.promise;
    assert.deepEqual(allReads.filter(path => path.startsWith('/api/rota/')), [], 'private reads wait for identity proof');
    const opportunities = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/open');
    releaseInitialProof.resolve();
    await initialProfile.promise;
    assert.equal((await opportunities).status(), 200);
    assert.deepEqual((await oldResult.promise).shifts.map(s => s.note), [firstNote], 'the staff default starts both reads while the profile is pending');
    releaseInitialProfile.resolve();
    await page.evaluate(marker => {
      const panel = document.querySelector('#page');
      new MutationObserver(records => {
        if (records.some(record => [...record.addedNodes].some(node => node.textContent.includes(marker)))) window.recordPrivateShift();
      }).observe(panel, { childList: true, subtree: true });
    }, firstNote);

    // The second login updates the shared cookie as a sign-in in another tab would.
    const login = await context.request.post(server.base + '/api/auth/login', { data: { username: second.username, password: second.password } });
    assert.ok(login.ok());
    await page.evaluate(() => {
      window.holdFocusProof = true;
      dispatchEvent(new Event('focus'));
    });
    assert.equal(await proof.promise, second.id);
    await page.locator('html[data-sc-session-locked]').waitFor();
    releaseOld.resolve();
    await page.waitForFunction(() => window.mineResponseReleased);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(!(await page.locator('#page').textContent()).includes(firstNote));

    releaseProof.resolve();
    await page.locator('#page .nextshift').getByText(secondNote).waitFor();
    assert.ok(!(await page.locator('#page').textContent()).includes(firstNote));
    assert.deepEqual(leaks, []);
    for (const path of ['/api/rota/me', '/api/rota/mine', '/api/rota/open']) {
      assert.equal(allReads.filter(item => item === path).length, 2, 'one ' + path + ' per verified startup');
    }

    // A restored My Shifts visit can change to another route before the profile returns.
    const laterProfile = Promise.withResolvers(), releaseLater = Promise.withResolvers();
    profileGate = { result: laterProfile, release: releaseLater };
    try {
      const restored = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/mine');
      await page.goto(server.base + '/rota/');
      await laterProfile.promise;
      assert.equal((await restored).status(), 200);
      await page.evaluate(() => { location.hash = 'profile'; });
      releaseLater.resolve();
      await page.locator('body[data-page="profile"] #page[aria-busy=false]').waitFor();
      assert.ok(!(await page.locator('#page').textContent()).includes(secondNote));
    } finally { releaseLater.resolve(); }
    const readsBeforeRestoringProfile = allReads.length;
    await page.goto(server.base + '/rota/');
    await page.locator('body[data-page="profile"] #page[aria-busy=false]').waitFor();
    assert.ok(!allReads.slice(readsBeforeRestoringProfile).some(path => ['/api/rota/me', '/api/rota/open', '/api/rota/mine'].includes(path)));
  } finally {
    releaseInitialProof.resolve();
    releaseInitialProfile.resolve();
    releaseOld.resolve();
    releaseProof.resolve();
    await context.close();
  }
});

test('cold Week discards prefetched team data when the admin role changes during asset loading', { timeout: 60000 }, async t => {
  const server = await startServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  const post = (path, body, cookie) => request('POST', path, body, cookie);
  const cookieOf = response => response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(';')[0];
  async function write(method, path, body, cookie = '') {
    const response = await fetch(server.base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    if (!response.ok) assert.fail(path + ' status ' + response.status + ': ' + await response.text());
    return response;
  }
  const marker = 'Private Planner Colleague';
  const owner = cookieOf(await write('POST', '/api/auth/setup', { code: SETUP_CODE, name: marker, username: 'rota.owner', password: 'owner-test-password' }));
  const account = await write('POST', '/api/admin/users', { name: 'Rota Admin', username: 'rota.admin', role: 'admin', password: 'temporary-test-password' }, owner);
  const { user } = await account.json();
  const cookie = cookieOf(await write('POST', '/api/auth/change', { username: 'rota.admin', password: 'temporary-test-password', newPassword: 'second-admin-password' }));

  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const context = await browser.newContext();
  await context.addCookies([{ name: 'sfbb_session', value: cookie.split('=')[1], url: server.base }]);
  const page = await context.newPage();
  const moduleStarted = Promise.withResolvers(), release = Promise.withResolvers(), leaks = [];
  // The new proof must detect the update even when the live socket never delivers a notification.
  const rotaSocket = Promise.withResolvers();
  await page.routeWebSocket(url => url.pathname === '/api/live', socket => {
    rotaSocket.resolve(new URL(socket.url()).searchParams.get('workspace'));
    socket.onMessage(() => {});
  });
  await page.route(/\/rota\/planner\.js(?:\?|$)/, async route => {
    moduleStarted.resolve();
    await release.promise;
    await route.continue();
  });
  await page.exposeFunction('recordTeamMarker', () => leaks.push(true));
  try {
    const week = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/week');
    await page.goto(server.base + '/rota/#week', { waitUntil: 'domcontentloaded' });
    await moduleStarted.promise;
    const result = await week;
    assert.equal(result.status(), 200);
    assert.ok((await result.json()).people.some(person => person.name === marker));
    await page.evaluate(marker => {
      new MutationObserver(records => {
        if (records.some(record => [...record.addedNodes].some(node => node.textContent.includes(marker)))) window.recordTeamMarker();
      }).observe(document.querySelector('#page'), { childList: true, subtree: true });
    }, marker);
    assert.equal(await rotaSocket.promise, 'rota', 'the Rota socket must be intercepted before changing roles');
    await write('PATCH', '/api/admin/users/' + user.id, { role: 'staff' }, owner);
    const proof = Promise.withResolvers();
    await page.route('**/api/auth/me', async route => {
      const response = await route.fetch();
      proof.resolve({ data: await response.json(), compact: route.request().headers()['x-sc-session-check'] });
      await route.fulfill({ response });
    }, { times: 1 });
    release.resolve();
    const verified = await proof.promise;
    assert.equal(verified.compact, '1');
    assert.equal(verified.data.user.role, 'staff');
    await page.locator('body[data-page="mine"] #page[aria-busy="false"]').waitFor();
    assert.ok(!(await page.locator('#page').textContent()).includes(marker));
    assert.deepEqual(leaks, []);
  } finally { release.resolve(); await context.close(); }
});
