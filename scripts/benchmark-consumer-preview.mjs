// Run from the checkout being measured with CHROMIUM_PATH set when needed.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { startEditorFixture, retail } from '../test/editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const iterations = Number(process.env.RETAIL_BENCH_RUNS ?? 5);
const fixture = await startEditorFixture();
const requests = [];
const local = createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  try {
    const headers = { ...req.headers };
    delete headers.host;
    const upstream = await fixture.runtime.dispatchFetch(retail + req.url, { method: req.method, headers });
    const responseHeaders = Object.fromEntries(upstream.headers);
    delete responseHeaders['transfer-encoding'];
    delete responseHeaders['content-encoding'];
    let body = Buffer.from(await upstream.arrayBuffer());
    if (body.length && /^(text\/|application\/(json|javascript))/.test(responseHeaders['content-type'] ?? '')) {
      body = gzipSync(body);
      responseHeaders['content-encoding'] = 'gzip';
    }
    responseHeaders['content-length'] = body.length;
    requests.push({ path: req.url, status: upstream.status, bytes: body.length, purpose: req.headers['sec-purpose'] ?? null });
    res.writeHead(upstream.status, responseHeaders);
    res.end(body);
  } catch {
    res.writeHead(502).end();
  }
});
await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${local.address().port}`;
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const profile = { latencyMs: 150, downloadKbps: 1600, uploadKbps: 750, cpuSlowdown: 4, viewport: [393, 852] };
const paths = ['/', '/coffee/', '/coffee/p/house-blend/'];
const results = {};

async function mobilePage() {
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: profile.latencyMs, downloadThroughput: profile.downloadKbps * 125,
    uploadThroughput: profile.uploadKbps * 125, connectionType: 'cellular4g',
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuSlowdown });
  await page.addInitScript(() => {
    window.retailVitals = {};
    new PerformanceObserver(list => { window.retailVitals.lcp = list.getEntries().at(-1)?.startTime; })
      .observe({ type: 'largest-contentful-paint', buffered: true });
  });
  return { page, context };
}

const navigation = [];
try {
  for (const path of paths) {
    results[path] = [];
    for (let attempt = 0; attempt < iterations; attempt++) {
      const { page, context } = await mobilePage();
      const from = requests.length;
      const initial = await page.goto(origin + path);
      if (initial.status() !== 200) throw new Error(`Benchmark route ${path} returned ${initial.status()}`);
      const ready = path === '/' ? '.norwich-home .norwich' : path === '/coffee/' ? '#products .product' : '#retail-product-options';
      await page.locator(ready).first().waitFor();
      const readyMs = Math.round(await page.evaluate(() => performance.now()));
      // Hold a stationary viewport through the lazy-load and optional prefetch requests.
      await page.waitForFunction(minimum => performance.now() >= minimum, Math.max(7500, readyMs + 800), { timeout: 15000 });
      const paint = await page.evaluate(() => ({
        fcpMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime),
        lcpMs: Math.round(window.retailVitals.lcp),
      }));
      const traffic = requests.slice(from);
      results[path].push({
        ...paint, readyMs, requests: traffic.length, bodyBytes: traffic.reduce((total, request) => total + request.bytes, 0),
        responses: Object.fromEntries(traffic.map(({ path, status, bytes, purpose }) => [path, { status, bytes, purpose }])),
      });
      await context.close();
    }
  }
  for (let attempt = 0; attempt < iterations; attempt++) {
    const { page, context } = await mobilePage();
    const from = requests.length;
    await page.goto(origin + '/');
    await page.waitForFunction(() => performance.now() >= 7500);
    const beforeClick = requests.length;
    await page.locator('.home-hero-shop').tap();
    await page.waitForURL(origin + '/coffee/');
    await page.locator('#products .product').first().waitFor();
    const timing = await page.evaluate(() => {
      const entry = performance.getEntriesByType('navigation')[0];
      return { documentResponseMs: Math.round(entry.responseStart), deliveryType: entry.deliveryType };
    });
    const before = requests.slice(from, beforeClick).filter(request => request.path === '/coffee/');
    const after = requests.slice(beforeClick).filter(request => request.path === '/coffee/');
    navigation.push({ ...timing, prefetchRequests: before, navigationRequests: after });
    await context.close();
  }
  console.log(JSON.stringify({ profile, iterations, results, navigation }, null, 2));
} finally {
  await browser.close();
  await new Promise(resolve => local.close(resolve));
  await fixture.stop();
}
