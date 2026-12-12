import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { ROOT } from './harness.mjs';

test('a temporary manifest failure recovers and fallback fingerprints belong to their own asset binding', async t => {
  const worker = await build({ stdin: { resolveDir: ROOT, contents: `
    import { withFingerprints } from "./src/siteAssets";
    const history = [];
    let first = true;
    function binding(name) {
      return { fetch(req) {
        const path = new URL(req.url).pathname;
        history.push([name, req.method, path]);
        if (path === "/_releases/manifest.json") {
          if (name === "local") return new Response(null, {status: 404});
          if (first) { first = false; return new Response(null, {status: 503}); }
          return Response.json({source: "a".repeat(40),
            version: name === "invalid" ? '2026.12.12.0004"><script>' : "2026.12.12.0004", current: "b".repeat(20), files: ["/errors.js"],
            byContent: {"/errors.js": "c".repeat(20)}});
        }
        return new Response(null, {headers: {etag: name}});
      }};
    }
    const live = binding("live"), local = binding("local"), invalid = binding("invalid");
    export default { fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/requests") return Response.json(history);
      const html = new Response('<head><script src="/errors.js"></script></head>', {headers: {"content-type":"text/html"}});
      const ASSETS = url.pathname === "/local" ? local : url.pathname === "/invalid" ? invalid : live;
      return withFingerprints(html, {ASSETS}, url, undefined, {includeVersion: url.pathname !== "/retail"});
    }};
  ` }, bundle: true, write: false, format: 'esm' });
  const runtime = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, telemetry: {enabled: false}, workers: [{ config: {
    name: 'release-assets', compatibilityDate: '2026-10-01',
    manifest: { modulesRoot: ROOT, mainModule: 'index.js', modules: {'index.js': {type: 'esm', contents: worker.outputFiles[0].text}} },
  } }] });
  t.after(() => runtime.dispose());
  const get = path => runtime.dispatchFetch('https://assets.test/' + path);
  const fallback = await (await get('')).text();
  assert.match(fallback, /errors\.js\?v=live/);
  assert.doesNotMatch(fallback, /name="sc-version"/);
  assert.match(await (await get('local')).text(), /errors\.js\?v=local/);
  for (let i = 0; i < 2; i++) {
    const page = await (await get('')).text();
    assert.ok(page.includes('name="sc-release"'));
    assert.ok(page.includes('name="sc-version" content="2026.12.12.0004"'));
    assert.ok(page.includes('/errors.js?v=' + 'c'.repeat(20)));
  }
  for (const path of ['retail', 'invalid']) {
    const page = await (await get(path)).text();
    assert.match(page, /name="sc-release"/);
    assert.doesNotMatch(page, /name="sc-version"/);
  }
  assert.deepEqual(await (await get('requests')).json(), [
    ['live', 'GET', '/_releases/manifest.json'], ['live', 'HEAD', '/errors.js'],
    ['local', 'GET', '/_releases/manifest.json'], ['local', 'HEAD', '/errors.js'],
    ['live', 'GET', '/_releases/manifest.json'], ['invalid', 'GET', '/_releases/manifest.json'],
  ]);
});
