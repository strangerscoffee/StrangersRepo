import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const { GITHUB_SHA: sha, SMOKE_PREVIOUS_SHA: previous, SMOKE_SCENARIO: scenario } = process.env;
const staff = 'staffstrangerscoffee.com';
const admin = 'admin.' + staff;
const rota = 'rota.' + staff;
const trade = 'strangerscoffee.trade';
const preview = 'preview.' + staff;
const history = '/api/admin/wholesale/quickbooks/history/progress?environment=production';
const staffSignin = host => 'https://' + staff + '/signin?next=' + encodeURIComponent('https://' + host + '/');
const pages = new Map([
  [staff + '/signin', ['/signin.js', '/theme.css']],
  [trade + '/signin', ['/wholesale/signin.js', '/wholesale/wholesale.css']],
  [preview + '/', ['/consumer-preview/assets/app.js', '/consumer-preview/assets/style.css']],
  [preview + '/account/', ['/consumer-preview/assets/account-page.js', '/consumer-preview/assets/account-head.js', '/consumer-preview/assets/account.css']],
]);
const redirects = new Map([
  [admin + '/signin', [302, staffSignin(admin)]],
  [rota + '/signin', [302, staffSignin(rota)]],
  [preview + '/signin', [302, '/account/']],
  [preview + '/shop/', [308, '/']],
  [preview + '/shop/checkout?legacy=1', [308, '/checkout/?legacy=1']],
]);
const boundaries = new Map([
  [admin + '/api/admin/wholesale/bike-courier', 401],
  [admin + '/api/admin/wholesale/bike-courier/notifications', 401],
  [admin + history, 401],
  [trade + '/api/wholesale/catalogue', 401],
  [preview + '/wholesale/', 404],
  [preview + '/api/wholesale/catalogue', 404],
  [preview + '/api/admin/consumer', 404],
  [preview + history, 404],
  [preview + '/api/account', 401],
  [trade + '/shop/', 404],
]);
const priorAssets = '/_releases/' + '1'.repeat(20);
const newAssets = '/_releases/' + '2'.repeat(20);
const assets = new Set([...pages.values()].flat());
const requests = [];
const rolloutScenarios = new Set(['rollout', 'boundary', 'late-boundary', 'bad-current-asset', 'bad-prior-asset', 'superseded']);

let elapsed = 0;
const timers = createRequire(import.meta.url)('node:timers/promises');
timers.setTimeout = async milliseconds => { elapsed += milliseconds; };
syncBuiltinESMExports();
Object.defineProperty(performance, 'now', { value: () => elapsed });

function resource(path, type) {
  return new Response(type + ' fixture for ' + path, { headers: { 'content-type': type } });
}

globalThis.fetch = async (target, options) => {
  const url = new URL(target);
  if (url.origin === process.env.GITHUB_API_URL) {
    const path = url.pathname.replace('/repos/' + process.env.GITHUB_REPOSITORY, '');
    if (path === '/commits/main') {
      const mainSha = scenario === 'superseded' && elapsed >= 30000 ? '4'.repeat(40) : sha;
      const parents = [{ sha: previous }];
      if (scenario === 'merge-parent') parents.push({ sha: '5'.repeat(40) });
      return Response.json({ sha: mainSha, parents });
    }
    if (path === '/commits/' + sha + '/check-runs') return Response.json({
      check_runs: [{ name: 'Workers Builds: strangersrepo', status: 'completed', conclusion: 'success' }],
    });
    assert.fail('Unexpected GitHub request ' + url.href);
  }
  assert.equal(options.redirect, 'manual');
  const key = url.host + url.pathname + url.search;
  requests.push({ route: key, elapsed, cache: options.cache });
  if (key === preview + '/' && (scenario === 'offline' || (scenario === 'transient-read' && elapsed === 0))) {
    throw new TypeError('Fixture network read failed');
  }
  if (scenario === 'upstream-recovered' && key === preview + '/' && elapsed === 0) {
    return new Response(null, { status: 503 });
  }
  if (scenario === 'upstream-failed' && key === admin + '/api/admin/wholesale/bike-courier') {
    return new Response(null, { status: 502 });
  }
  if (redirects.has(key)) {
    const [status, location] = redirects.get(key);
    return new Response(null, { status, headers: { location } });
  }
  if (boundaries.has(key)) {
    const exposed = key === preview + '/api/account'
      && (scenario === 'boundary' || (scenario === 'late-boundary' && elapsed >= 30000));
    const status = exposed ? 200 : boundaries.get(key);
    return new Response(null, { status });
  }
  if (pages.has(key)) {
    let marker = sha;
    if (key === preview + '/') {
      if (scenario === 'persistent' || scenario === 'merge-parent'
        || (rolloutScenarios.has(scenario) && elapsed < 30000)) marker = previous;
      if (scenario === 'missing-marker') marker = '';
      if (scenario === 'wrong-marker') marker = '3'.repeat(40);
      if (scenario === 'inert-marker') marker = previous;
    }
    const prefix = marker === previous ? priorAssets : newAssets;
    const tags = pages.get(key).map(path => path.endsWith('.css')
      ? '<link rel="stylesheet" href="' + prefix + path + '">'
      : '<script src="' + prefix + path + '"></script>');
    const tag = marker ? '<meta name="sc-release" content="' + marker + '">' : '';
    let meta = tag;
    let body = '';
    if (key === preview + '/') {
      if (scenario === 'inert-marker') meta = '<template>' + tag + '</template>';
      if (scenario === 'duplicate-marker') meta = tag + tag;
      if (scenario === 'body-marker') {
        meta = '';
        body = tag;
      }
      body += '<p>SMOKE_FIXTURE_BODY_SENTINEL</p>';
    }
    const html = '<!doctype html><html><head>' + meta + tags.join('') + '</head><body>' + body + '</body></html>';
    return new Response(html, { headers: { 'content-type': 'text/html' } });
  }
  const versionedPath = url.pathname.startsWith(priorAssets) ? url.pathname.slice(priorAssets.length)
    : url.pathname.startsWith(newAssets) ? url.pathname.slice(newAssets.length) : null;
  if (assets.has(versionedPath) || key === admin + '/admin/bike-courier.js' || key === admin + '/admin/bike-courier.css') {
    const badAsset = url.host === preview && versionedPath === '/consumer-preview/assets/app.js'
      && ((scenario === 'bad-current-asset' && url.pathname.startsWith(newAssets))
        || (scenario === 'bad-prior-asset' && url.pathname.startsWith(priorAssets)));
    return resource(url.pathname, badAsset ? 'text/html' : url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript');
  }
  assert.fail('Unexpected route request ' + url.href);
};

process.on('exit', () => console.log(JSON.stringify({ elapsed, requests })));
