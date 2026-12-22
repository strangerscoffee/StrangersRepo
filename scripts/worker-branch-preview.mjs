import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const staffDomain = 'staffstrangerscoffee.com';
const tradeDomain = 'strangerscoffee.trade';

function checked(condition, message) {
  if (!condition) throw new Error(message);
}

export function storageId(binding, type) {
  if (binding?.type !== type) return undefined;
  const id = type === 'd1' ? (binding.database_id ?? binding.id) : binding.namespace_id;
  return typeof id === 'string' && id ? id.toLowerCase() : undefined;
}

// Compare against all live bindings. IDs are compared before any preview is uploaded.
export function previewStorage(live, base) {
  checked(Array.isArray(live), 'Cloudflare did not return the live Worker bindings.');
  const database = storageId(base?.DB, 'd1');
  const files = storageId(base?.FILES, 'kv_namespace');
  checked(database && files, 'Bind a separate D1 database as DB and KV namespace as FILES in the Worker Preview base configuration.');
  for (const [type, id] of [['d1', database], ['kv_namespace', files]]) {
    const liveIds = live.filter(binding => binding.type === type).map(binding => storageId(binding, type));
    checked(liveIds.length && liveIds.every(Boolean), 'Cloudflare did not return the live storage IDs needed to verify preview isolation.');
    checked(!liveIds.includes(id), 'The Preview base configuration references live storage. Select dedicated review resources.');
  }
  for (const [name, binding] of Object.entries(base)) {
    checked(name === 'DB' || name === 'FILES' || (name === 'SETUP_CODE' && binding.type === 'secret_text'),
      'Only review DB, FILES and a separate optional SETUP_CODE belong in this Worker Preview base configuration.');
  }
  return { d1_databases: [{ binding: 'DB', database_id: database }], kv_namespaces: [{ binding: 'FILES', id: files }] };
}

function verifyPreviouslySetSecrets(previous) {
  // Wrangler retains existing secrets when creating a new deployment of a named Preview.
  for (const [name, binding] of Object.entries(previous?.env ?? {})) {
    checked(binding.type !== 'secret_text' || name === 'SETUP_CODE', 'This Preview already holds an unexpected secret. Remove it from the Preview before deploying.');
  }
}

export function liveWorkerForStaff(domains) {
  const active = domains?.filter(domain => domain.enabled === true && domain.hostname === staffDomain && domain.service);
  checked(active?.length === 1, 'Could not identify the deployed production Worker from its staff custom domain.');
  return active[0].service;
}

export function reviewOrigin(value, customSuffix) {
  const url = new URL(value);
  const host = url.hostname;
  checked(url.protocol === 'https:' && !url.username && !url.password && !url.port && url.pathname === '/' && !url.search && !url.hash, 'Invalid Worker Preview URL.');
  checked(host !== tradeDomain && host !== 'www.' + tradeDomain && host !== staffDomain && !host.endsWith('.' + staffDomain), 'Worker Preview URLs must be outside the live staff sign-in domain and live trade hosts.');
  checked(host.endsWith('.workers.dev') || (customSuffix && host.endsWith('.' + customSuffix)), 'Use a workers.dev Preview URL or set STRANGERS_PREVIEW_HOST_SUFFIX to the dedicated review domain.');
  return url.origin;
}

export function checkPreviewHosts(domains, subdomain, suffix) {
  checked(Array.isArray(domains), 'Cloudflare did not return the Worker Preview domains.');
  for (const domain of domains) {
    checked(domain.previews_enabled === true && domain.enabled === false && domain.hostname === suffix,
      'Use a dedicated preview-only custom hostname, outside the staff cookie domain, and set STRANGERS_PREVIEW_HOST_SUFFIX to that hostname.');
    reviewOrigin('https://branch.' + domain.hostname, suffix);
  }
  checked(domains.length || subdomain?.previews_enabled === true, 'No Worker Preview host is enabled. Configure a dedicated Review host before deploying.');
}

function accessChallenge(response) {
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) return false;
  const target = new URL(location, response.url || undefined);
  return target.protocol === 'https:' && target.hostname.endsWith('.cloudflareaccess.com') && target.pathname.startsWith('/cdn-cgi/access/login/');
}

// Retry only idempotent reads. A build must never repeat an upload, login or
// logout, or follow an Access challenge with credentials attached.
async function readPreview(request, url, options, { newlyPublished = false, timeout = 15000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let wait = 500 * 2 ** attempt;
    let response;
    try {
      response = await request(url, { ...options, signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      if (attempt >= 2 || !(error.name === 'TimeoutError' ||
        ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(error.cause?.code))) throw error;
    }
    if (response) {
      const transient = [429, 502, 503, 504].includes(response.status) || (newlyPublished && response.status === 404);
      if (!transient || attempt >= 2) return response;
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) {
        wait = Math.max(wait, /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now());
        if (!Number.isFinite(wait) || wait > 5000) return response;
      }
      await response.body?.cancel();
    }
    console.warn(`Preview read temporarily unavailable. Retrying in ${wait} ms (${attempt + 1}/2).`);
    await delay(wait);
  }
}

export async function verifyReviewOrigin(origin, { fixture, access, canSetUp = false } = {}, request = fetch) {
  const headers = access ? { 'CF-Access-Client-Id': access.id, 'CF-Access-Client-Secret': access.secret } : {};
  const options = { headers, redirect: 'manual' };
  const get = (path, credentials = headers, newlyPublished = false) => readPreview(request, new URL(path, origin),
    { ...options, headers: credentials }, { newlyPublished, timeout: 20000 });
  const me = await get('/api/auth/me', headers, true);
  if (accessChallenge(me)) {
    await me.body?.cancel();
    checked(!fixture && !access, 'The fixture check requires a service token allowed by this Preview’s Cloudflare Access policy.');
    return 'Cloudflare Access requires sign-in';
  }
  checked(me.status === 200, 'The preview identity endpoint returned HTTP ' + me.status + '.');
  const identity = await me.json();
  checked(identity.user === null && typeof identity.setupNeeded === 'boolean' && !identity.cookieDomain, 'The preview did not return a host-local signed-out identity.');
  checked(!identity.setupNeeded || canSetUp, 'The review database has no staff accounts. Add a preview-only SETUP_CODE to the Preview and rerun the build.');
  const admin = await get('/api/admin/wholesale/quickbooks/history/progress?environment=production');
  await admin.body?.cancel();
  checked(admin.status === 401, 'The private Admin history endpoint returned HTTP ' + admin.status + ' to an anonymous request.');
  if (fixture) {
    const login = await request(new URL('/api/auth/login', origin), {
      ...options, signal: AbortSignal.timeout(20000), method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json' }, body: JSON.stringify(fixture),
    });
    checked(login.status === 200, 'The review fixture could not sign in (HTTP ' + login.status + ').');
    const signed = await login.json();
    const session = login.headers.getSetCookie().find(value => /^sfbb_session=[^;]/.test(value) && !/;\s*domain=/i.test(value));
    checked(signed.user?.role === 'admin' && signed.user.username === fixture.username && session, 'The review fixture did not receive its own host-local Admin session.');
    const authenticated = { ...headers, cookie: session.split(';', 1)[0] };
    try {
      const identity = await get('/api/auth/me', authenticated);
      checked(identity.status === 200 && (await identity.json()).user?.id === signed.user.id, 'The review session did not resolve to the signed-in fixture.');
      for (const path of ['/admin', '/rota/']) {
        const page = await get(path, authenticated);
        await page.body?.cancel();
        checked(page.status === 200 && page.headers.get('content-type')?.includes('text/html'), 'The authenticated review fixture could not open ' + path + '.');
      }
    } finally {
      const logout = await request(new URL('/api/auth/logout', origin), { ...options, signal: AbortSignal.timeout(20000), method: 'POST', headers: { ...authenticated, origin } });
      await logout.body?.cancel();
      checked(logout.ok, 'The fixture session could not be signed out.');
    }
    return 'Review fixture signed in, opened Admin and Rota, and signed out';
  }
  return identity.setupNeeded ? 'First Admin setup is available at /signin; Admin history requires authentication' : 'Isolated sign-in responds and Admin history requires authentication';
}

function wranglerJson(args) {
  return JSON.parse(execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args, '--json'], {
    stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8',
  }));
}

function buildIdentity() {
  const { WORKERS_CI: ci, WORKERS_CI_BRANCH: ciBranch, WORKERS_CI_COMMIT_SHA: ciSha } = process.env;
  checked(!ci || (ciBranch && ciSha), 'Workers Builds did not provide the branch and commit SHA. Check the connected Git repository and its branch settings.');
  const branch = ciBranch || execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const sha = ciSha || head;
  checked(branch && branch !== 'main' && /^[0-9a-f]{40}$/.test(sha), 'Worker Previews require a feature branch and its full commit SHA.');
  checked(sha === head, 'The Worker Preview commit does not match the checked-out Git revision. Check the Workers Builds checkout.');
  return { branch, sha };
}

/** Which account to use, and how: from the build's own settings, or whoever is signed in to Wrangler. */
export function cloudflareAccount(configured) {
  const token = process.env.CLOUDFLARE_API_TOKEN || wranglerJson(['auth', 'token']).token;
  let account = process.env.CLOUDFLARE_ACCOUNT_ID || configured;
  if (!account) {
    const { accounts } = wranglerJson(['whoami']);
    if (accounts?.length === 1) account = accounts[0].id;
  }
  return { account, token };
}

export function accountReader(account, token, area = 'workers/') {
  checked(/^[0-9a-f]{32}$/i.test(account ?? '') && token, 'Select the Cloudflare account with CLOUDFLARE_ACCOUNT_ID and authenticate Wrangler with access to the build Worker.');
  return async (path, description, optional = false) => {
    let response;
    try {
      response = await readPreview(fetch, 'https://api.cloudflare.com/client/v4/accounts/' + account + '/' + area + path,
        { headers: { authorization: 'Bearer ' + token }, redirect: 'error' });
    } catch (error) {
      throw new Error(`Could not contact Cloudflare to read ${description}.`, { cause: error });
    }
    const data = await response.json().catch(() => null);
    const codes = Array.isArray(data?.errors) ? data.errors.map(error => error?.code).filter(Number.isInteger) : [];
    if (optional && data?.success === false && (response.status === 404 ||
      (response.status === 400 && codes.some(code => [10025, 10222].includes(code))))) return null;
    const detail = 'HTTP ' + response.status + (codes.length ? ', API codes ' + codes.join(', ') : '');
    checked(response.ok && data?.success === true, `Cloudflare could not read ${description} (${detail}). Check the build Worker name, account and token permissions.`);
    checked(!Array.isArray(data.result) || !(data.result_info?.total_count > data.result.length), `Cloudflare returned a partial result for ${description}.`);
    return data.result;
  };
}

export async function readDeployment(api, preview, previous, sha, pause = delay) {
  // The read API can briefly return the previous deployment after a successful
  // upload. Never verify a different commit, even if two pushes overlap.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await pause(1000 * attempt);
    const [reported, deployment] = await Promise.all([
      api(preview, 'the branch Preview URL', true), api(preview + '/deployments/latest', 'the uploaded branch deployment', true),
    ]);
    checked(!reported?.tail_consumers?.length, 'The reported Worker Preview has unexpected tail consumers.');
    if (!deployment || (previous?.id && deployment.id === previous.id && deployment.annotations?.['workers/tag'] !== sha)) continue;
    checked(deployment.annotations?.['workers/tag'] === sha, 'The reported Worker Preview does not match this branch commit.');
    if (reported?.urls?.length && deployment.urls?.length) return { reported, deployment };
  }
  throw new Error('Cloudflare did not report this commit and its active Preview URLs. Check the branch deployment and dedicated review hostname in Worker Domains.');
}

// Workers Builds publishes a build UUID on the GitHub check, but its logs require
// a separate user token. Only return fixed messages, never untrusted log lines.
export async function diagnoseBuild(build, { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_BUILDS_READ_TOKEN: token }, request = fetch) {
  checked(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(build), 'Pass the build UUID from the Workers Builds check.');
  checked(/^[\da-f]{32}$/i.test(account) && token, 'Set CLOUDFLARE_ACCOUNT_ID and a user-owned CLOUDFLARE_BUILDS_READ_TOKEN with access to build logs.');
  const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${account}/builds/builds/${build}/logs`);
  const hints = [
    [/Set the Workers Builds Preview command|wrangler versions upload/, 'Select npm run preview:worker as the Preview command in Settings → Builds.'],
    [/did not provide WORKERS_CI_BRANCH|did not provide the branch|does not match the checked-out Git revision/, 'Check the repository connection, build branch and checked-out commit.'],
    [/No Worker Preview host|dedicated preview-only|no active branch|dedicated review hostname/, 'Check the dedicated Preview hostname, Preview URL switch and STRANGERS_PREVIEW_HOST_SUFFIX.'],
    [/Bind a separate D1|references live storage|Only review DB|unexpected secret/, 'Check the Preview base configuration for isolated DB and FILES bindings and review-only secrets.'],
    [/Cloudflare could not read|Authentication error|Invalid access token/i, 'Check the selected Worker, Cloudflare account and build token permissions.'],
    [/preview-only SETUP_CODE|fixture could not sign|service token allowed/, 'Check the review database setup, fixture credentials and review-only Access policy.'],
    [/does not match this branch commit|did not report this commit/, 'Check for a newer push and compare the branch commit with the deployment tag.'],
  ];
  for (let page = 0; page < 20; page++) {
    const response = await readPreview(request, url.href, { headers: { authorization: 'Bearer ' + token }, redirect: 'error' })
      .catch(() => { throw new Error('Could not contact Cloudflare for the build logs.'); });
    const data = await response.json().catch(() => null);
    checked(response.ok && data?.success === true && Array.isArray(data.result?.lines),
      `Could not read build logs (HTTP ${response.status}). Verify the build ID, account and user token.`);
    for (const line of data.result.lines) {
      if (!Array.isArray(line)) continue;
      const hint = hints.find(([pattern]) => line.some(part => typeof part === 'string' && pattern.test(part)));
      if (hint) return hint[1];
    }
    if (!data.result.truncated) break;
    if (!data.result.cursor || data.result.cursor === url.searchParams.get('cursor')) break;
    url.searchParams.set('cursor', data.result.cursor);
  }
  return 'No recognised Preview error. Open the build in Cloudflare and inspect the first failing step.';
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags[0] === '--diagnose') {
    checked(flags.length === 2, 'Use npm run preview:diagnose -- BUILD_UUID.');
    console.log(await diagnoseBuild(flags[1], process.env));
    return;
  }
  checked(flags.length === 0 || (flags.length === 1 && flags[0] === '--check'), 'Use npm run preview:worker or npm run preview:worker -- --check.');
  const { branch, sha } = buildIdentity();
  if (process.env.WORKERS_CI) {
    // Staging's own branch updates staging instead of making a review copy (docs/staging.md).
    const { deployBranch, STAGING_BRANCH } = await import('./deploy-staging.mjs');
    if (branch === STAGING_BRANCH) return deployBranch(sha, flags.length > 0);
  }
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', readFileSync('wrangler.jsonc', 'utf8'));
  checked(!error, 'Could not read the Worker configuration.');
  const username = process.env.STRANGERS_PREVIEW_FIXTURE_USERNAME;
  const password = process.env.STRANGERS_PREVIEW_FIXTURE_PASSWORD;
  const id = process.env.STRANGERS_PREVIEW_ACCESS_CLIENT_ID;
  const secret = process.env.STRANGERS_PREVIEW_ACCESS_CLIENT_SECRET;
  checked(!!username === !!password && !!id === !!secret, 'Configure both values for each selected Preview test credential.');
  const workerName = process.env.WRANGLER_CI_OVERRIDE_NAME || process.env.STRANGERS_PREVIEW_WORKER_NAME || config.name;
  console.log(`Checking isolated Preview settings for ${workerName} at ${sha.slice(0, 12)}.`);
  const name = encodeURIComponent(workerName);
  const { account, token } = cloudflareAccount(config.account_id);
  const api = accountReader(account, token);
  const worker = 'workers/' + name;
  const preview = worker + '/previews/' + encodeURIComponent(branch);
  const [settings, previous, domains, subdomain, staffDomains] = await Promise.all([
    api(worker, 'the Preview base configuration for ' + workerName),
    api(preview + '/deployments/latest', 'the previous branch deployment', true),
    api('domains?previews_enabled=true&service=' + name, 'the custom Preview domains for ' + workerName),
    api('scripts/' + name + '/subdomain', 'the workers.dev settings for ' + workerName, true),
    api('domains?enabled=true&hostname=' + staffDomain, 'the live staff custom domain'),
  ]);
  const suffix = process.env.STRANGERS_PREVIEW_HOST_SUFFIX;
  checkPreviewHosts(domains, subdomain, suffix);
  checked(!settings.previews_base_config?.tail_consumers?.length, 'Remove tail consumers from the review base configuration.');
  verifyPreviouslySetSecrets(previous);
  const live = await api('scripts/' + encodeURIComponent(liveWorkerForStaff(staffDomains)) + '/settings', 'the live Worker storage bindings');
  Object.assign(config.previews, previewStorage(live.bindings, settings.previews_base_config?.env));
  if (flags[0] === '--check') {
    console.log(`Cloudflare confirms separate review storage and an enabled review host for ${workerName}.`);
    return;
  }
  config.account_id = account;
  config.previews.define.STRANGERS_BRANCH_PREVIEW_VERIFIED = 'true';
  delete config.build;
  console.log('Preview storage and host verified. Building review assets.');
  execFileSync(process.execPath, ['scripts/build-assets.mjs'], { stdio: 'inherit' });
  const file = '.wrangler.branch-preview-' + process.pid + '.json';
  writeFileSync(file, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
  try {
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'preview', '--worker-name', workerName, '--name', branch, '--tag', sha, '--config', file], { stdio: 'inherit' });
  } finally {
    rmSync(file, { force: true });
  }
  console.log('Preview uploaded. Verifying the branch commit and protected endpoints.');
  const { reported, deployment } = await readDeployment(api, preview, previous, sha);
  const branchOrigins = reported.urls.map(url => reviewOrigin(url, suffix));
  const origins = deployment.urls.map(url => reviewOrigin(url, suffix));
  const access = id && { id, secret };
  const canSetUp = deployment.env?.SETUP_CODE?.type === 'secret_text';
  if (branchOrigins[0] !== origins[0]) await verifyReviewOrigin(branchOrigins[0], { access, canSetUp });
  const result = await verifyReviewOrigin(origins[0], { fixture: username && { username, password }, access, canSetUp });
  console.log(result + '. Admin preview: ' + branchOrigins[0] + '/admin');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
