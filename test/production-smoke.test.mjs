import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkRoute } from '../scripts/production-smoke.mjs';

const sha = 'a'.repeat(40);
const url = new URL('https://example.test/signin');
const release = '/_releases/' + 'b'.repeat(20);
const meta = '<meta name="sc-release" content="' + sha + '">';
const style = '<link rel="stylesheet" href="' + release + '/theme.css">';
const script = '<script defer src="' + release + '/signin.js"></script>';
const page = { status: 200, type: /text\/html/, assets: ['/theme.css', '/signin.js'] };

function routes(html, scriptType = 'application/javascript') {
  return (target, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(target.origin, url.origin);
    if (target.pathname === '/signin') return new Response(html, { headers: { 'content-type': 'text/html' } });
    if (target.pathname === release + '/theme.css') return new Response('body {}', { headers: { 'content-type': 'text/css' } });
    if (target.pathname === release + '/signin.js') return new Response('void 0', { headers: { 'content-type': scriptType } });
    assert.fail('Unexpected request to ' + target.pathname);
  };
}

test('production smoke verifies the destination of a public sign-in redirect without following it', async () => {
  const expected = { status: 302, location: '/account/' };
  await checkRoute(url, expected, sha, () => new Response(null, { status: 302, headers: { location: 'https://example.test/account/' } }));
  for (const location of ['/', '/account/?unexpected=1', 'https://elsewhere.test/account/']) {
    await assert.rejects(checkRoute(url, expected, sha, () => new Response(null, { status: 302, headers: { location } })), /Redirect destination/);
  }
  await assert.rejects(checkRoute(url, expected, sha, () => new Response(null, { status: 302 })), /Missing redirect/);
});

test('a branded page must link and serve its actual stylesheet and executable entry point for the deployed revision', async () => {
  await checkRoute(url, page, sha, routes(meta + style + script));
  for (const absent of [
    '', '<img src="' + release + '/signin.js">', '<a href="' + release + '/signin.js">Download</a>',
    '<!--' + script + '-->', '<template><template></template>' + script + '</template>',
    '<noscript>' + script + '</noscript>', script.replace('defer', 'nomodule'),
    script.replace('defer', 'type="text/plain"'), script.replace('defer', 'type=text/plain'),
    '<script>const sample = ' + JSON.stringify(script.replace('</script>', '')) + ';</script>',
  ]) {
    await assert.rejects(checkRoute(url, page, sha, routes(meta + style + absent)), /Missing versioned \/signin\.js/);
  }
  await assert.rejects(checkRoute(url, page, sha, routes(meta + style + script, 'text/html')), /signin\.js/);
  await assert.rejects(checkRoute(url, page, sha, routes(style + script)), /Release marker/);
  await assert.rejects(checkRoute(url, page, sha, routes(meta.replace(sha, 'b'.repeat(40)) + style + script)), /Release marker/);
});

const run = promisify(execFile);
const smokeScript = fileURLToPath(new URL('../scripts/production-smoke.mjs', import.meta.url));
const smokeFixture = fileURLToPath(new URL('fixtures/production-smoke.mjs', import.meta.url));
const priorSha = 'b'.repeat(40);
const previewHome = 'preview.staffstrangerscoffee.com/';
const previewApp = '/consumer-preview/assets/app.js';
const adminBoundary = 'admin.staffstrangerscoffee.com/api/admin/wholesale/bike-courier';

async function runSmoke(scenario) {
  const result = await run(process.execPath, ['--import', smokeFixture, smokeScript], {
    timeout: 5000,
    env: {
      GITHUB_SHA: sha,
      GITHUB_REPOSITORY: 'strangerscoffee/StrangersRepo',
      GH_TOKEN: 'fixture-token',
      GITHUB_API_URL: 'https://api.example.test',
      SMOKE_PREVIOUS_SHA: priorSha,
      SMOKE_SCENARIO: scenario,
    },
  }).catch(error => error);
  const lines = result.stdout.trimEnd().split('\n');
  const { elapsed, requests } = JSON.parse(lines.pop());
  return { status: result.code ?? 0, stdout: lines.join('\n'), stderr: result.stderr, elapsed, requests };
}

test('the production CLI waits for the Preview home to publish and verifies current assets', async () => {
  const result = await runSmoke('rollout');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /boundaries passed/);
  assert.ok(result.elapsed >= 30000);
  const homeReads = result.requests.filter(({ route }) => route === previewHome);
  assert.ok(homeReads.some(({ elapsed }) => elapsed < 30000));
  assert.ok(homeReads.some(({ elapsed }) => elapsed >= 30000));
  assert.ok(homeReads.every(({ cache }) => cache === 'no-store'));
  assert.ok(result.requests.some(({ route, elapsed }) => route.endsWith('/_releases/' + '2'.repeat(20) + previewApp) && elapsed >= 30000));
  const boundaryReads = result.requests.filter(({ route }) => route === adminBoundary);
  assert.ok(boundaryReads.length >= 1 && boundaryReads.length <= 2, 'Healthy boundaries should not be rechecked on each Home retry');
  assert.ok(result.requests.length < 100, 'A lagging page should not trigger six complete route sweeps');
});

test('the production CLI still fails on a broken boundary during a Preview rollout', async () => {
  const result = await runSmoke('boundary');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preview\.staffstrangerscoffee\.com\/api\/account/);
  assert.doesNotMatch(result.stdout, /boundaries passed/);
  assert.equal(result.elapsed, 0);
});

test('the production CLI rechecks boundaries after a delayed Preview rollout', async () => {
  const result = await runSmoke('late-boundary');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preview\.staffstrangerscoffee\.com\/api\/account/);
  assert.doesNotMatch(result.stdout, /boundaries passed/);
  assert.ok(result.elapsed >= 30000);
});

test('the production CLI reports missing, ambiguous, and unexpected release markers', async () => {
  const cases = {
    'missing-marker': 'no active marker',
    'inert-marker': 'no active marker',
    'duplicate-marker': 'multiple active markers',
    'wrong-marker': '3'.repeat(40),
    'merge-parent': priorSha,
    'body-marker': sha + ' outside the head',
  };
  for (const [scenario, observed] of Object.entries(cases)) {
    const result = await runSmoke(scenario);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes('Release marker on https://' + previewHome + ' expected ' + sha + ' but found ' + observed));
    assert.doesNotMatch(result.stderr + result.stdout, /SMOKE_FIXTURE_BODY_SENTINEL/);
    assert.doesNotMatch(result.stdout, /boundaries passed/);
    assert.equal(result.elapsed, 0);
  }
});

test('the production CLI verifies assets even from the immediately previous release', async () => {
  const [prior, current] = await Promise.all([runSmoke('bad-prior-asset'), runSmoke('bad-current-asset')]);
  for (const result of [prior, current]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /consumer-preview\/assets\/app\.js/);
    assert.doesNotMatch(result.stdout, /boundaries passed/);
  }
  assert.equal(prior.elapsed, 0);
  assert.ok(current.elapsed >= 30000);
});

test('the production CLI eventually fails when Preview stays on the previous release', async () => {
  const result = await runSmoke('persistent');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /[Rr]elease marker|previous release/);
  assert.doesNotMatch(result.stdout, /boundaries passed/);
  assert.ok(result.elapsed >= 30000 && result.elapsed <= 120000);
  assert.equal(result.requests.filter(({ route }) => route === adminBoundary).length, 1);
});

test('the production CLI reports a superseded commit without claiming success', async () => {
  const result = await runSmoke('superseded');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /A newer main commit has its own production smoke check/);
  assert.doesNotMatch(result.stdout, /boundaries passed/);
  assert.ok(result.elapsed >= 30000);
});

test('the production CLI retries transient reads and fails persistent reads', async () => {
  const [transient, persistent] = await Promise.all([runSmoke('transient-read'), runSmoke('offline')]);
  assert.equal(transient.status, 0, transient.stderr);
  assert.match(transient.stdout, /boundaries passed/);
  assert.equal(persistent.status, 1);
  assert.match(persistent.stderr, /Fixture network read failed/);
  assert.doesNotMatch(persistent.stdout, /boundaries passed/);
  assert.equal(persistent.requests.filter(({ route }) => route === previewHome).length, 6);
  assert.equal(persistent.requests.filter(({ route }) => route === adminBoundary).length, 1);
});

test('the production CLI retries gateway failures on the affected route only', async () => {
  const [transient, persistent] = await Promise.all([runSmoke('upstream-recovered'), runSmoke('upstream-failed')]);
  assert.equal(transient.status, 0, transient.stderr);
  assert.match(transient.stdout, /boundaries passed/);
  assert.equal(persistent.status, 1);
  assert.match(persistent.stderr, /502/);
  assert.doesNotMatch(persistent.stdout, /boundaries passed/);
  assert.equal(persistent.requests.filter(({ route }) => route === adminBoundary).length, 6);
  assert.equal(persistent.requests.filter(({ route }) => route === previewHome).length, 1);
});
