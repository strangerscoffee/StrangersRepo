import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { admin, retail, startEditorFixture, wholesale } from './editor-integration-fixture.mjs';

const publicPath = '/api/retail/checkout-diagnostics';
const adminPath = '/api/admin/consumer/checkout-diagnostics';
const table = 'retail_checkout_diagnostics';
const day = 24 * 60 * 60 * 1000;
const digest = attempt => createHash('sha256').update(attempt).digest('hex');
let fixture, db;
before(async () => {
  fixture = await startEditorFixture();
  db = await fixture.runtime.getD1Database('DB');
});
after(async () => { await fixture?.stop(); });

const event = (attempt, stage, timing = null) => ({ attempt, stage, timing, optIn: true });
const send = (body, headers) => fixture.request(retail, publicPath, 'POST', body, undefined, headers);
async function add(attempt, ...stages) {
  for (const stage of stages) assert.equal((await send(event(attempt, stage))).status, 204);
}
async function report() {
  const response = await fixture.request(admin, adminPath, 'GET', undefined, fixture.cookie);
  assert.equal(response.status, 200);
  return response.json();
}
async function count() {
  return db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first('total');
}

test('public diagnostics require explicit opt-in and cannot read or submit named information', async () => {
  const attempt = randomUUID();
  const body = event(attempt, 'details');
  assert.deepEqual(await fixture.request(retail, publicPath).then(r => r.json()), { enabled: true });
  for (const headers of [{ 'sec-gpc': '1' }, { dnt: '1' }, { dnt: 'yes' }, { cookie: 'unrelated=1' }, { authorization: 'Bearer ignored' }]) {
    assert.deepEqual(await fixture.request(retail, publicPath, 'GET', undefined, undefined, headers).then(r => r.json()), { enabled: false });
    assert.equal((await send(body, headers)).status, 403);
  }
  for (const headers of [{ origin: wholesale }, { 'sec-fetch-site': 'cross-site' }]) assert.equal((await send(body, headers)).status, 403);
  for (const bad of [
    { attempt, stage: 'details', timing: null }, { ...body, optIn: false }, { ...body, optIn: 'true' },
    { ...body, account: 'ignored@example.test' }, { ...body, attempt: 'SC-AAAAAAAA' },
    { ...body, stage: 'unrecognised' }, { ...body, timing: 42 }, { ...body, timing: '17s' },
  ]) assert.equal((await send(bad)).status, 400);
  assert.equal((await send({ ...body, address: 'x'.repeat(512) })).status, 413);
  assert.equal((await send(body, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fixture.request(wholesale, publicPath, 'POST', body)).status, 404);
  assert.equal((await fixture.request(retail, adminPath, 'GET', undefined, fixture.cookie)).status, 404);
  assert.equal((await fixture.request(admin, adminPath)).status, 401);
  const staff = { username: 'diagnostic.staff', password: 'temporary-test-password', role: 'staff', name: 'Diagnostics Staff' };
  assert.equal((await fixture.request(admin, '/api/admin/users', 'POST', staff, fixture.cookie)).status, 200);
  const login = await fixture.request('https://staffstrangerscoffee.com', '/api/auth/change', 'POST', {
    username: staff.username, password: staff.password, newPassword: 'updated-fixture-password',
  });
  const staffCookie = login.headers.getSetCookie().find(value => value.startsWith('sfbb_session='))?.split(';')[0];
  assert.ok(staffCookie);
  assert.ok([401, 403].includes((await fixture.request(admin, adminPath, 'GET', undefined, staffCookie)).status));
  assert.equal(await count(), 0);
});

test('events deduplicate despite concurrent retries and out-of-order arrival, and aged gaps stay out of abandonment', async () => {
  const completed = randomUUID(), detailsDrop = randomUUID(), reviewDrop = randomUUID(), submitDrop = randomUUID(), gap = randomUUID(), orphan = randomUUID();
  assert.equal((await send(event(completed, 'complete', '100-249ms'))).status, 204);
  await add(completed, 'recover', 'submit', 'review', 'details');
  const retries = await Promise.all(Array.from({ length: 8 }, () => send(event(completed, 'complete', '10s-or-more'))));
  assert.equal(retries.every(reply => reply.status === 204), true);
  assert.deepEqual(await db.prepare(`SELECT attempt, complete, details FROM ${table}`).first(), {
    attempt: digest(completed), complete: 1, details: -1,
  });
  await add(detailsDrop, 'details');
  await add(reviewDrop, 'review', 'details');
  await add(submitDrop, 'details', 'review', 'recover', 'submit');
  await add(gap, 'details', 'submit');
  await add(orphan, 'complete');
  let analytics = await report();
  assert.equal(analytics.attempts, 6);
  assert.equal(analytics.started, 5);
  assert.equal(analytics.observing, 4);
  assert.deepEqual(analytics.aged, { confirmed: 0, incomplete: 0, unconfirmed: { details: 0, review: 0, submit: 0 } });
  assert.deepEqual(analytics.stages.find(row => row.stage === 'complete'), { stage: 'complete', observed: 1, timed: 1, durations: [] });
  await db.prepare(`UPDATE ${table} SET first_seen = ?`).bind(Date.now() - day - 60000).run();
  // The cohort has closed. A late event does not change its classification.
  await add(detailsDrop, 'complete');
  analytics = await report();
  assert.equal(analytics.observing, 0);
  assert.deepEqual(analytics.aged, { confirmed: 1, incomplete: 2, unconfirmed: { details: 1, review: 1, submit: 1 } });
  assert.equal(JSON.stringify(analytics).includes(digest(completed)), false);
  await db.prepare(`UPDATE ${table} SET first_seen = ?`).bind(Date.now() - 8 * day).run();
  assert.equal((await report()).attempts, 0);
});

test('each hour has bounded admissions while an existing attempt can still submit its next stage', async () => {
  const now = Date.now();
  for (let start = 0; start < 120; start += 40) {
    await db.batch(Array.from({ length: 40 }, (_, index) => db.prepare(`INSERT INTO ${table}(attempt,first_seen,details) VALUES(?,?,?)`)
      .bind(digest(String(start + index)), now, 6)));
  }
  // A separate record with a valid public UUID can still be updated at capacity.
  const active = randomUUID();
  await db.batch([
    db.prepare(`UPDATE ${table} SET attempt = ? WHERE attempt = ?`).bind(digest(active), digest('0')),
    db.prepare(`UPDATE ${table} SET first_seen = unixepoch('now') * 1000 WHERE first_seen = ?`).bind(now),
  ]);
  assert.equal((await send(event(randomUUID(), 'details'))).status, 429);
  await add(active, 'review');
  const analytics = await report();
  assert.equal(analytics.attempts, 120);
  assert.equal(analytics.capacityReached, true);
  const details = analytics.stages.find(row => row.stage === 'details');
  assert.equal(details.timed, 120);
  assert.deepEqual(details.durations.at(-1), { band: '10s-or-more', count: 120 });
});

test('scheduled checkout cleanup removes expired digests from storage', async () => {
  const expired = digest(randomUUID()), current = digest(randomUUID());
  const insert = `INSERT INTO ${table}(attempt, first_seen, details) VALUES(?, ?, -1)`;
  const now = Date.now();
  await db.batch([db.prepare(insert).bind(expired, now - 8 * day), db.prepare(insert).bind(current, now)]);
  const worker = await fixture.runtime.getWorker('consumer-editor-integration');
  const result = await worker.scheduled({ cron: '0,2,15,17,30,32,45,47 * * * *', scheduledTime: Math.floor(now / 900000) * 900000 });
  assert.equal(result.outcome, 'ok');
  const find = attempt => db.prepare(`SELECT attempt FROM ${table} WHERE attempt = ?`).bind(attempt).first('attempt');
  assert.equal(await find(expired), null);
  assert.equal(await find(current), current);
});
