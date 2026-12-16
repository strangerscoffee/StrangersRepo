import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkPreviewHosts, diagnoseBuild, liveWorkerForStaff, previewStorage, readDeployment, reviewOrigin, verifyReviewOrigin } from '../scripts/worker-branch-preview.mjs';
import { ROOT, SETUP_CODE, startServer } from './harness.mjs';

const live = [{ type: 'd1', id: 'live-db' }, { type: 'kv_namespace', namespace_id: 'live-files' }];
const base = { DB: { type: 'd1', database_id: 'test-db' }, FILES: { type: 'kv_namespace', namespace_id: 'test-files' } };

test('build diagnostics only read the selected log and never print private log contents', async () => {
  const id = randomUUID();
  const env = { CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32), CLOUDFLARE_BUILDS_READ_TOKEN: 'fixture' };
  const logs = [
    { lines: [[1, 'Private build details']], cursor: '/next', truncated: true },
    { lines: [[2, 'private text: Set the Workers Builds Preview command to npm run preview:worker.']] },
  ];
  const urls = [];
  const hint = await diagnoseBuild(id, env, async (url, options) => {
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer fixture');
    urls.push(url);
    return Response.json({ success: true, result: logs.shift() });
  });
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/builds/builds/${id}/logs`;
  assert.deepEqual(urls, [endpoint, endpoint + '?cursor=%2Fnext']);
  assert.match(hint, /npm run preview:worker/);
  assert.doesNotMatch(hint, /private|fixture/i);
  await assert.rejects(diagnoseBuild('../wrong', env), /build UUID/);
  await assert.rejects(diagnoseBuild(id, {}), /user-owned/);
  await assert.rejects(diagnoseBuild(id, env, async () => new Response('private', { status: 403 })), /HTTP 403/);
  await assert.rejects(diagnoseBuild(id, env, async () => { throw new Error('private'); }), /^Error: Could not contact Cloudflare for the build logs\.$/);
});

test('an unconfigured branch build cannot publish a version with live bindings or claim a working preview', () => {
  const result = spawnSync(process.execPath, ['scripts/build-assets.mjs', '--workers-ci'], {
    env: { ...process.env, WORKERS_CI: '1', WORKERS_CI_BRANCH: 'review/example' }, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Set the Workers Builds Preview command to npm run preview:worker/);
});

test('a Workers Builds deploy with no branch identity stops before packaging assets', () => {
  const result = spawnSync(process.execPath, ['scripts/build-assets.mjs', '--workers-ci'], {
    cwd: ROOT, env: { ...process.env, WORKERS_CI: '1', WORKERS_CI_BRANCH: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not provide WORKERS_CI_BRANCH/);
});

function runPreflight(responses, { args = ['--check'], vars = {} } = {}) {
  const account = '0'.repeat(32);
  const prefix = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/`;
  const fixture = new URL('data:text/javascript,' + encodeURIComponent(`
    import assert from 'node:assert/strict';
    const responses = ${JSON.stringify(responses)};
    globalThis.fetch = async (url, options) => {
      assert.ok(url.startsWith(${JSON.stringify(prefix)}));
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      const path = url.slice(${prefix.length});
      assert.ok(Object.hasOwn(responses, path), 'Unexpected Cloudflare request: ' + path);
      const { status = 200, result, errors } = Array.isArray(responses[path]) ? responses[path].shift() : responses[path];
      return Response.json({ success: status === 200, result, errors }, { status });
    };
  `));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  return spawnSync(process.execPath, ['--import', fixture.href, 'scripts/worker-branch-preview.mjs', ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 15_000, env: {
      ...process.env, WORKERS_CI: '1', WORKERS_CI_BRANCH: 'review/example', WORKERS_CI_COMMIT_SHA: sha,
      CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: 'fixture-token', WRANGLER_CI_OVERRIDE_NAME: 'review-worker',
      STRANGERS_PREVIEW_FIXTURE_USERNAME: '', STRANGERS_PREVIEW_FIXTURE_PASSWORD: '',
      STRANGERS_PREVIEW_ACCESS_CLIENT_ID: '', STRANGERS_PREVIEW_ACCESS_CLIENT_SECRET: '', ...vars,
    },
  });
}

const reviewSettings = {
  'workers/review-worker': { result: { previews_base_config: { env: base } } },
  'workers/review-worker/previews/review%2Fexample/deployments/latest': { status: 404, errors: [{ code: 10222 }] },
  'domains?previews_enabled=true&service=review-worker': { result: [] },
  'scripts/review-worker/subdomain': { result: { enabled: false, previews_enabled: true } },
  'domains?enabled=true&hostname=staffstrangerscoffee.com': { result: [{ enabled: true, hostname: 'staffstrangerscoffee.com', service: 'live-worker' }] },
  'scripts/live-worker/settings': { result: { bindings: live } },
};

test('the branch command checks the named review Worker and the live bindings without uploading', () => {
  const result = runPreflight(reviewSettings);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /separate review storage and an enabled review host for review-worker/);
});

test('only transient account reads retry, and denied access cannot look like an absent deployment', () => {
  const recovered = runPreflight({ ...reviewSettings, 'workers/review-worker': [
    { status: 503 }, reviewSettings['workers/review-worker'],
  ] });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stderr, /Retrying/);
  const denied = runPreflight({ ...reviewSettings, 'workers/review-worker/previews/review%2Fexample/deployments/latest': {
    status: 403, errors: [{ code: 10222 }],
  } });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /previous branch deployment \(HTTP 403/);
  assert.doesNotMatch(denied.stderr, /Retrying/);
});

test('a preview waits for the previous deployment to clear but rejects a competing push', async () => {
  const reported = { urls: ['https://review.example.workers.dev'] };
  const previous = { id: 'a', annotations: { 'workers/tag': 'old' }, ...reported };
  const deployment = { id: 'b', annotations: { 'workers/tag': 'current' }, ...reported };
  const deployments = [null, previous, deployment];
  const waits = [];
  const result = await readDeployment(async path => path === 'preview' ? reported : deployments.shift(),
    'preview', previous, 'current', ms => waits.push(ms));
  assert.deepEqual(result, { reported, deployment });
  assert.deepEqual(waits, [1000, 2000]);
  await assert.rejects(readDeployment(async () => deployment, 'preview', previous, 'other'), /does not match/);
  await assert.rejects(readDeployment(async () => previous, 'preview', previous, 'current', () => {}), /did not report/);
});

test('the branch command reports the failing account check without printing the Cloudflare response', () => {
  const denied = runPreflight({ ...reviewSettings, 'scripts/live-worker/settings': {
    status: 403, errors: [{ code: 10000, message: 'fixture private response' }],
  } });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /could not read the live Worker storage bindings \(HTTP 403, API codes 10000\)/);
  assert.doesNotMatch(denied.stderr, /fixture private response|fixture-token/);
  const disabled = runPreflight({ ...reviewSettings, 'scripts/review-worker/subdomain': { result: { previews_enabled: false } } });
  assert.equal(disabled.status, 1);
  assert.match(disabled.stderr, /No Worker Preview host is enabled/);
  const missing = runPreflight({ ...reviewSettings, 'workers/review-worker': { result: {} } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Bind a separate D1 database as DB and KV namespace as FILES/);
});

test('the branch command rejects checkout mismatches and incomplete credentials before uploading', () => {
  const stale = runPreflight({}, { args: [], vars: { WORKERS_CI_COMMIT_SHA: '0'.repeat(40) } });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /commit does not match the checked-out Git revision/);
  const incomplete = runPreflight({}, { args: [], vars: { STRANGERS_PREVIEW_FIXTURE_USERNAME: 'review-admin' } });
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /Configure both values for each selected Preview test credential/);
});

test('only separate review storage can enter the native Preview configuration', () => {
  const { config } = ts.parseConfigFileTextToJson('wrangler.jsonc', readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(config.previews).sort(), ['define', 'durable_objects', 'tail_consumers']);
  assert.deepEqual(config.previews.define, { STRANGERS_BRANCH_PREVIEW_VERIFIED: 'false' });
  assert.deepEqual(config.previews.tail_consumers, []);
  assert.deepEqual(config.previews.durable_objects.bindings, config.durable_objects.bindings);
  assert.equal(config.preview_urls, false);
  assert.equal(config.workers_dev, false);
  const domains = [{ enabled: true, hostname: 'staffstrangerscoffee.com', service: 'actual-live-worker' }];
  assert.equal(liveWorkerForStaff(domains), 'actual-live-worker');
  assert.throws(() => liveWorkerForStaff([{ ...domains[0], hostname: 'review.example.org' }]), /identify the deployed production Worker/);
  assert.deepEqual(previewStorage(live, { ...base, SETUP_CODE: { type: 'secret_text' } }), {
    d1_databases: [{ binding: 'DB', database_id: 'test-db' }], kv_namespaces: [{ binding: 'FILES', id: 'test-files' }],
  });
  assert.throws(() => previewStorage(live, {}), /separate D1/);
  assert.throws(() => previewStorage([], base), /live storage IDs/);
  assert.throws(() => previewStorage(live, { ...base, DB: { type: 'd1', id: 'live-db' } }), /references live storage/);
  assert.throws(() => previewStorage(live, { ...base, FILES: { type: 'kv_namespace', namespace_id: 'LIVE-FILES' } }), /references live storage/);
  assert.throws(() => previewStorage(live, { ...base, CUSTOM_TOKEN: { type: 'secret_text' } }), /Only review DB/);
  assert.throws(() => previewStorage(live, { ...base, SETUP_CODE: { type: 'plain_text' } }), /separate optional SETUP_CODE/);
});

test('preview URLs require a separate origin and at least one enabled review hostname', () => {
  checkPreviewHosts([], { previews_enabled: true });
  assert.throws(() => checkPreviewHosts([], { previews_enabled: false }), /No Worker Preview host/);
  const custom = { hostname: 'review.example.org', enabled: false, previews_enabled: true };
  checkPreviewHosts([custom], {}, custom.hostname);
  assert.throws(() => checkPreviewHosts([{ ...custom, enabled: true }], {}, custom.hostname), /dedicated preview-only/);
  assert.throws(() => checkPreviewHosts([{ ...custom, hostname: 'review.staffstrangerscoffee.com' }], {}, 'review.staffstrangerscoffee.com'), /live staff/);
  for (const url of ['https://pr.staffstrangerscoffee.com/', 'https://user:pass@name.workers.dev/', 'http://name.workers.dev/', 'https://name.workers.dev/malicious', 'https://strangerscoffee.trade/', 'https://workers.dev.unrelated.org/']) {
    assert.throws(() => reviewOrigin(url));
  }
});

test('a private preview reports its actual Cloudflare Access challenge without following it', async () => {
  const challenge = async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return Response.redirect('https://review.cloudflareaccess.com/cdn-cgi/access/login/example.workers.dev', 302);
  };
  assert.match(await verifyReviewOrigin('https://example.workers.dev', {}, challenge), /Access requires sign-in/);
  await assert.rejects(verifyReviewOrigin('https://example.workers.dev', { fixture: { username: 'test', password: 'fixture-only' } }, challenge), /requires a service token/);
});

test('a new host can warm up, each check has a fresh timeout and a failed login is never repeated', async () => {
  const steps = [404, 200, 401, 503];
  const calls = [], signals = new Set();
  const request = async (url, options) => {
    calls.push(options.method || 'GET');
    signals.add(options.signal);
    assert.equal(options.redirect, 'manual');
    return Response.json({ user: null, setupNeeded: false }, { status: steps.shift() });
  };
  await assert.rejects(verifyReviewOrigin('https://example.workers.dev', {
    fixture: { username: 'preview', password: 'review-only' },
  }, request), /sign in \(HTTP 503\)/);
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'POST']);
  assert.equal(signals.size, 4);
  let attempts = 0;
  await assert.rejects(verifyReviewOrigin('https://example.workers.dev', {}, async () => {
    attempts++;
    return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
  }), /HTTP 429/);
  assert.equal(attempts, 1);
});

test('the real Worker serves protected Admin and Rota to a review-only fixture', async t => {
  const { config } = ts.parseConfigFileTextToJson('wrangler.jsonc', readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  const db = randomUUID();
  const file = fileURLToPath(new URL('../.wrangler.branch-preview-' + db + '.json', import.meta.url));
  // Local workerd runs the same entry, assets, storage and DO bindings as the native Preview.
  const projected = {
    name: 'strangers-local-review', main: config.main, assets: config.assets, migrations: config.migrations,
    compatibility_date: config.compatibility_date, ...config.previews,
    d1_databases: [{ binding: 'DB', database_name: 'strangers-local-review', database_id: db }],
    kv_namespaces: [{ binding: 'FILES', id: randomUUID().replaceAll('-', '') }],
  };
  writeFileSync(file, JSON.stringify(projected), { flag: 'wx' });
  t.after(() => rmSync(file, { force: true }));
  const blocked = await startServer({ config: file, readyPath: '/api/auth/me', readyStatus: 503 });
  try {
    const response = await fetch(blocked.base + '/api/auth/me');
    assert.equal(response.status, 503);
    assert.match(await response.text(), /verified Preview storage/);
  } finally {
    await blocked.stop();
  }
  projected.define.STRANGERS_BRANCH_PREVIEW_VERIFIED = 'true';
  writeFileSync(file, JSON.stringify(projected));
  const server = await startServer({ config: file, readyPath: '/robots.txt', vars: { SETUP_CODE } });
  t.after(() => server.stop());
  await assert.rejects(verifyReviewOrigin(server.base), /no staff accounts/);
  assert.match(await verifyReviewOrigin(server.base, { canSetUp: true }), /First Admin setup/);
  const fixture = { username: 'preview.admin', password: 'preview-only-password' };
  const setup = await fetch(server.base + '/api/auth/setup', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: server.base },
    body: JSON.stringify({ ...fixture, name: 'Preview Admin', code: SETUP_CODE }),
  });
  assert.equal(setup.status, 200);
  assert.match(await verifyReviewOrigin(server.base, { fixture }), /opened Admin and Rota/);
});
