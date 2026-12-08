import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const staff = 'staffstrangerscoffee.com';
const trade = 'strangerscoffee.trade';
const preview = 'preview.staffstrangerscoffee.com';
const history = '/api/admin/wholesale/quickbooks/history/progress?environment=production';
const commitSha = /^[0-9a-f]{40}$/;
const rolloutBudget = 110000;
const retryInterval = 5000;

class ReadError extends Error {}

async function read(action, url) {
  try {
    return await action();
  } catch (cause) {
    throw new ReadError('Read failed on ' + url.href + ': ' + (cause?.message ?? String(cause)), { cause });
  }
}

async function settleChecks(checks) {
  const results = await Promise.allSettled(checks);
  const invalid = results.find(result => result.status === 'rejected' && !(result.reason instanceof ReadError));
  if (invalid) throw invalid.reason;
  return results;
}

function attribute(tag, name) {
  const pattern = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const match = tag.match(pattern);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

function pageRelease(html) {
  const assets = new Map();
  const markers = [];
  let templateDepth = 0;
  let inHead = true;
  let explicitHead = false;
  // Markers and assets must come from active tags, including when checking a stale page.
  const tags = /<!--[\s\S]*?(?:-->|$)|<[!?][^>]*(?:>|$)|<plaintext[\s/>][\s\S]*$|<(script|noscript|textarea|title|style|xmp|iframe|noembed|noframes)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*?>[\s\S]*?(?:<\/\1\s*>|$)|<\/?[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi;
  for (const [token] of html.matchAll(tags)) {
    if (/^<template[\s/>]/i.test(token)) { templateDepth++; continue; }
    if (/^<\/template[\s/>]/i.test(token)) { templateDepth = Math.max(0, templateDepth - 1); continue; }
    if (templateDepth) continue;
    if (/^<head[\s/>]/i.test(token)) explicitHead = inHead;
    if (/^<(?:\/head|body)[\s/>]/i.test(token)) inHead = false;
    if (/^<meta[\s/>]/i.test(token) && attribute(token, 'name').toLowerCase() === 'sc-release') {
      markers.push({ sha: token.match(/^<meta name="sc-release" content="([a-f0-9]{40})">$/)?.[1], inHead, explicitHead: inHead && explicitHead });
      continue;
    }
    if (!/^<(?:script|link)[\s>]/i.test(token)) continue;
    const tag = token.slice(0, token.indexOf('>') + 1);
    const script = /^<script\b/i.test(tag);
    if (script) {
      if (!/<\/script\s*>$/i.test(token)) continue;
      const type = attribute(tag, 'type');
      if ((type && !/^(?:module|(?:application|text)\/(?:java|ecma)script)$/i.test(type)) || /\snomodule(?:[\s=>])/i.test(tag)) continue;
    }
    if (!script && (attribute(tag, 'rel').toLowerCase() !== 'stylesheet' || /\sdisabled(?:[\s=>])/i.test(tag))) continue;
    const value = attribute(tag, script ? 'src' : 'href');
    const path = value.match(/^\/_releases\/[a-f0-9]{20}(\/[-\w/]+\.(?:js|css))$/)?.[1];
    if (path && (script ? path.endsWith('.js') : path.endsWith('.css'))) assets.set(path, value);
  }
  return { markers, assets };
}

export async function checkRoute(url, expected, sha, request = fetch, { predecessor, deadline = Infinity } = {}) {
  const timeout = Math.ceil(Math.min(10000, deadline - performance.now()));
  if (timeout <= 0) throw new ReadError('Production verification timed out before checking ' + url.href);
  const options = { redirect: 'manual', signal: AbortSignal.timeout(timeout) };
  if (expected.assets) options.cache = 'no-store';
  const response = await read(() => request(url, options), url);
  try {
    assert.equal(response.status, expected.status, url.href);
    if (expected.type) assert.match(response.headers.get('content-type') || '', expected.type, url.href);
    if (expected.location) {
      const location = response.headers.get('location');
      assert.ok(location, 'Missing redirect destination on ' + url.href);
      assert.equal(new URL(location, url).href, new URL(expected.location, url).href, 'Redirect destination on ' + url.href);
    }
    if (expected.assets) {
      const html = await read(() => response.text(), url);
      const { markers, assets } = pageRelease(html);
      const marker = markers.length === 1 ? markers[0] : undefined;
      const current = marker?.inHead && marker.sha && marker.sha === sha;
      const stale = marker?.explicitHead && marker.sha && marker.sha === predecessor;
      if (!current && !stale) {
        let observed = 'no active marker';
        if (markers.length > 1) observed = 'multiple active markers';
        if (marker) observed = marker.sha ? marker.sha + (marker.inHead ? '' : ' outside the head') : 'a malformed marker';
        assert.fail('Release marker on ' + url.href + ' expected ' + sha + ' but found ' + observed);
      }

      const assetURLs = expected.assets.map(path => {
        const versioned = assets.get(path);
        assert.ok(versioned, 'Missing versioned ' + path + ' on ' + url.href);
        return new URL(versioned, url);
      });
      const results = await settleChecks(assetURLs.map(asset => checkRoute(asset, {
        status: 200,
        type: asset.pathname.endsWith('.css') ? /text\/css/ : /javascript/,
      }, sha, request, { deadline })));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      if (stale) return true;
    }
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

function publicRoutes() {
  const check = (host, path, status, extra) => ({ url: new URL(path, 'https://' + host), expected: { status, ...extra } });
  const page = (...assets) => ({ type: /text\/html/, assets });
  const staffSignin = host => 'https://' + staff + '/signin?next=' + encodeURIComponent('https://' + host + '/');
  return [
    check(staff, '/signin', 200, page('/signin.js', '/theme.css')),
    check('admin.' + staff, '/signin', 302, { location: staffSignin('admin.' + staff) }),
    check('admin.' + staff, '/admin/bike-courier.js', 200, { type: /javascript/ }),
    check('admin.' + staff, '/admin/bike-courier.css', 200, { type: /text\/css/ }),
    check('admin.' + staff, '/api/admin/wholesale/bike-courier', 401),
    check('admin.' + staff, '/api/admin/wholesale/bike-courier/notifications', 401),
    check('admin.' + staff, history, 401),
    check('rota.' + staff, '/signin', 302, { location: staffSignin('rota.' + staff) }),
    check(trade, '/signin', 200, page('/wholesale/signin.js', '/wholesale/wholesale.css')),
    check(trade, '/api/wholesale/catalogue', 401),
    check(preview, '/', 200, page('/consumer-preview/assets/app.js', '/consumer-preview/assets/style.css')),
    check(preview, '/account/', 200, page('/consumer-preview/assets/account-page.js', '/consumer-preview/assets/account-head.js', '/consumer-preview/assets/account.css')),
    check(preview, '/signin', 302, { location: '/account/' }),
    check(preview, '/shop/', 308, { location: '/' }),
    check(preview, '/shop/checkout?legacy=1', 308, { location: '/checkout/?legacy=1' }),
    check(preview, '/wholesale/', 404),
    check(preview, '/api/wholesale/catalogue', 404),
    check(preview, '/api/admin/consumer', 404),
    check(preview, history, 404),
    check(preview, '/api/account', 401),
    check(trade, '/shop/', 404),
  ];
}

function checkRoutes(routes, sha, request, options) {
  return settleChecks(routes.map(({ url, expected }) => checkRoute(url, expected, sha, request, options)));
}

export async function verifyPublicRoutes(sha, request = fetch) {
  const results = await checkRoutes(publicRoutes(), sha, request);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

async function rolloutRequest(url, options) {
  const response = await fetch(url, options);
  if ([502, 503, 504].includes(response.status)) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Upstream returned ' + response.status);
  }
  return response;
}

async function verifyRollout(sha, predecessor) {
  const deadline = performance.now() + rolloutBudget;
  const routes = publicRoutes();
  let pending = routes;
  let readRetries = 0;
  let failure;
  while (performance.now() < deadline) {
    const results = await checkRoutes(pending, sha, rolloutRequest, { predecessor, deadline });
    const failedRead = results.find(result => result.status === 'rejected');
    if (failedRead && readRetries++ >= 5) throw failedRead.reason;
    const stale = pending.filter((_, index) => results[index].status === 'fulfilled' && results[index].value);
    const retry = pending.filter((_, index) => results[index].status === 'rejected' || results[index].value);
    if (stale.length) {
      failure = new Error('Release marker on ' + stale.map(({ url }) => url.href).join(', ') +
        ' still reports predecessor ' + predecessor + ' while waiting for ' + sha);
    }
    if (failedRead) failure = failedRead.reason;
    if (!retry.length) {
      failure = undefined;
      if (pending === routes && performance.now() < deadline) return;
      // Recheck every boundary after waiting for individual routes to catch up.
      pending = routes;
      continue;
    }
    pending = retry;
    const timeLeft = deadline - performance.now();
    if (timeLeft > 0) await pause(Math.min(retryInterval, timeLeft));
  }
  throw failure ?? new Error('Production verification timed out for ' + sha);
}

async function main() {
  const sha = process.env.GITHUB_SHA;
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  assert.match(sha || '', commitSha);
  assert.equal(repository, 'strangerscoffee/StrangersRepo');
  assert.ok(token, 'Missing GitHub check access');

  async function github(path) {
    const result = await fetch(api + '/repos/' + repository + path, {
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!result.ok) throw new Error('GitHub returned ' + result.status);
    return result.json();
  }

  async function currentCommit() {
    const main = await github('/commits/main');
    if (main.sha === sha) return main;
    console.log('A newer main commit has its own production smoke check.');
  }

  let built = false;
  let predecessor;
  for (let attempt = 0; attempt < 60; attempt++) {
    const main = await currentCommit();
    if (!main) return;
    const checks = await github('/commits/' + sha + '/check-runs');
    const build = checks.check_runs.find(check => check.name === 'Workers Builds: strangersrepo');
    if (build?.status === 'completed') {
      assert.equal(build.conclusion, 'success', 'Cloudflare Workers build');
      const parent = main.parents?.length === 1 ? main.parents[0]?.sha : undefined;
      if (typeof parent === 'string' && commitSha.test(parent) && parent !== sha) predecessor = parent;
      built = true;
      break;
    }
    await pause(10000);
  }
  assert.ok(built, 'Cloudflare Workers build did not report success');
  await verifyRollout(sha, predecessor);
  if (!await currentCommit()) return;
  console.log('Production sign-in, retail and wholesale boundaries passed for ' + sha.slice(0, 12));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
