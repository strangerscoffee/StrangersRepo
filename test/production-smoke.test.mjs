import assert from 'node:assert/strict';
import { test } from 'node:test';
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
});
