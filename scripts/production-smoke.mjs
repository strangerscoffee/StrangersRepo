import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const staff = 'staffstrangerscoffee.com';
const trade = 'strangerscoffee.trade';
const preview = 'preview.staffstrangerscoffee.com';
const history = '/api/admin/wholesale/quickbooks/history/progress?environment=production';

function attribute(tag, name) {
  const pattern = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const match = tag.match(pattern);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
}

function versionedAssets(html) {
  const assets = new Map();
  let templateDepth = 0;
  // Read active tags in our generated HTML. A code example or a fallback for browsers
  // without JavaScript must not satisfy a release check.
  const tags = /<!--[\s\S]*?(?:-->|$)|<\/?template\b[^>]*>|<(script|noscript|textarea|title|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<link\b[^>]*>/gi;
  for (const [token] of html.matchAll(tags)) {
    if (/^<template\b/i.test(token)) { templateDepth++; continue; }
    if (/^<\/template\b/i.test(token)) { templateDepth = Math.max(0, templateDepth - 1); continue; }
    if (templateDepth || !/^<(?:script|link)\b/i.test(token)) continue;
    const tag = token.slice(0, token.indexOf('>') + 1);
    const script = /^<script\b/i.test(tag);
    if (script) {
      const type = attribute(tag, 'type');
      if ((type && !/^(?:module|(?:application|text)\/(?:java|ecma)script)$/i.test(type)) || /\snomodule(?:[\s=>])/i.test(tag)) continue;
    }
    if (!script && (attribute(tag, 'rel').toLowerCase() !== 'stylesheet' || /\sdisabled(?:[\s=>])/i.test(tag))) continue;
    const value = attribute(tag, script ? 'src' : 'href');
    const path = value.match(/^\/_releases\/[a-f0-9]{20}(\/[-\w/]+\.(?:js|css))$/)?.[1];
    if (path && (script ? path.endsWith('.js') : path.endsWith('.css'))) assets.set(path, value);
  }
  return assets;
}

export async function checkRoute(url, expected, sha, request = fetch) {
  const response = await request(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  try {
    assert.equal(response.status, expected.status, url.href);
    if (expected.type) assert.match(response.headers.get('content-type') || '', expected.type, url.href);
    if (expected.location) {
      const location = response.headers.get('location');
      assert.ok(location, 'Missing redirect destination on ' + url.href);
      assert.equal(new URL(location, url).href, new URL(expected.location, url).href, 'Redirect destination on ' + url.href);
    }
    if (expected.assets) {
      const html = await response.text();
      assert.ok(html.includes(`<meta name="sc-release" content="${sha}">`), 'Release marker on ' + url.href);
      const assets = versionedAssets(html);
      for (const path of expected.assets) {
        const versioned = assets.get(path);
        assert.ok(versioned, 'Missing versioned ' + path + ' on ' + url.href);
        await checkRoute(new URL(versioned, url), { status: 200, type: path.endsWith('.css') ? /text\/css/ : /javascript/ }, sha, request);
      }
    }
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}

export async function verifyPublicRoutes(sha, request = fetch) {
  const check = (host, path, status, extra) => checkRoute(new URL(path, 'https://' + host), { status, ...extra }, sha, request);
  const page = (...assets) => ({ type: /text\/html/, assets });
  const staffSignin = host => 'https://' + staff + '/signin?next=' + encodeURIComponent('https://' + host + '/');
  await Promise.all([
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
  ]);
}

async function main() {
  const sha = process.env.GITHUB_SHA;
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  assert.match(sha || '', /^[0-9a-f]{40}$/);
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

  let built = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if ((await github('/commits/main')).sha !== sha) {
      console.log('A newer main commit has its own production smoke check.');
      return;
    }
    const checks = await github('/commits/' + sha + '/check-runs');
    const build = checks.check_runs.find(check => check.name === 'Workers Builds: strangersrepo');
    if (build?.status === 'completed') {
      assert.equal(build.conclusion, 'success', 'Cloudflare Workers build');
      built = true;
      break;
    }
    await pause(10000);
  }
  assert.ok(built, 'Cloudflare Workers build did not report success');
  for (let attempt = 0; ; attempt++) {
    try {
      await verifyPublicRoutes(sha);
      console.log('Production sign-in, retail and wholesale boundaries passed for ' + sha.slice(0, 12));
      return;
    } catch (error) {
      if (attempt >= 5) throw error;
      await pause(5000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
