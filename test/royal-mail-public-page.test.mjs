import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: [new URL('../src/royalMailPublicPage.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'esm', platform: 'browser' });
const { observeRoyalMailPublicPage } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const number = 'ZZ123456789GB';
const url = 'https://www.royalmail.com/track-your-item#/tracking-results/' + number;
const node = (props = {}) => ({ text: '', attributes: [], width: 68, height: 18, top: 0, left: 0, ...props });
function observe({ numberOnPage = number, status = "We've got it", edit = () => {}, meta = {}, ref = number, verify = [], frames = [] } = {}) {
  return observeRoyalMailPublicPage({
    async quickAction(action, opts) {
      assert.equal(action, 'scrape');
      assert.equal(opts.url, 'https://www.royalmail.com/track-your-item#/tracking-results/' + ref);
      assert.equal(opts.cacheTTL, 0);
      assert.deepEqual(Object.keys(opts).sort(), ['bestAttempt', 'cacheTTL', 'elements', 'gotoOptions', 'url', 'viewport', 'waitForSelector']);
      const [identifier, current, challenge, frame] = opts.elements;
      assert.match(identifier.selector, /\.tracking-information .*\.tracking-number-label \+ :is\(span, div, p\)$/);
      assert.match(current.selector, /\.tracking-information \.status-icon img\.status-icon-img$/);
      const result = [
        { ...identifier, results: [node({ text: numberOnPage })] },
        { ...current, results: [node({ attributes: [{ name: 'alt', value: status }] })] },
        { ...challenge, results: verify },
        { ...frame, results: frames },
      ];
      edit(result);
      return Response.json({ success: true, result, meta: { status: 200, title: 'Track your Item | Royal Mail', finalUrl: opts.url, ...meta } });
    },
  }, ref);
}

test('records only the category displayed for the exact parcel using the ordinary uncached public page', async () => {
  for (const [status, expected] of [["We're expecting it", 'awaiting'], ["We've got it", 'in-transit'],
    ['Ready for Delivery', 'out-for-delivery'], ['Delivered', 'delivered'], ['Delivery Attempted', 'exception']]) {
    assert.deepEqual(await observe({ status }), { kind: 'observed', status: expected });
  }
  assert.deepEqual(await observe({ ref: 'AB123456789', numberOnPage: 'AB123456789' }), { kind: 'observed', status: 'in-transit' });
});

test('refuses wrong, hidden, ambiguous, or missing parcel evidence and unfamiliar categories', async () => {
  for (const setup of [
    { numberOnPage: 'ZZ123456788GB' },
    { numberOnPage: 'Find ZZ123456789GB' },
    { status: 'Not delivered' },
    { status: 'New carrier status' },
    { edit: r => { r[0].results.push(node({ text: number })); } },
    { edit: r => { r[1].results[0].width = 0; } },
    { edit: r => { r[1].results[0] = node({ text: 'Delivered' }); } },
    { edit: r => { r[1].selector = '.timeline .status-icon'; } },
    { meta: { finalUrl: 'https://other.invalid' } },
    { meta: { finalUrl: url.slice(0, -1) + 'X' } },
  ]) assert.deepEqual(await observe(setup), { kind: 'unavailable' });
});

test('respects both service and origin throttling, denied access, and verification pages', async () => {
  assert.deepEqual(await observe({ meta: { status: 429, headers: { 'retry-after': '600' } } }), { kind: 'rate-limited', retryAfterMs: 600000 });
  assert.deepEqual(await observe({ meta: { status: 403 } }), { kind: 'blocked' });
  assert.deepEqual(await observe({ meta: { title: 'Access Denied' } }), { kind: 'blocked' });
  assert.deepEqual(await observe({ verify: [node()] }), { kind: 'blocked' });
  assert.deepEqual(await observe({ frames: [node({ width: 300, height: 80 })] }), { kind: 'blocked' });
  assert.deepEqual(await observe({ frames: [node({ width: 256, height: 60 }), node({ width: 420, height: 580, top: -10000 })] }),
    { kind: 'observed', status: 'in-transit' });
  const browser = { quickAction: () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '90' } }) };
  assert.deepEqual(await observeRoyalMailPublicPage(browser, number), { kind: 'rate-limited', retryAfterMs: 90000 });
});

test('rejects arbitrary URLs before navigation and discards malformed responses without leaking content', async () => {
  let calls = 0;
  const browser = { quickAction() { calls++; return new Response('private carrier response'); } };
  assert.deepEqual(await observeRoyalMailPublicPage(browser, 'https://other.invalid/'), { kind: 'unavailable' });
  assert.deepEqual(await observeRoyalMailPublicPage(browser, '../tracking?customer=foo'), { kind: 'unavailable' });
  assert.equal(calls, 0);
  assert.deepEqual(await observeRoyalMailPublicPage(browser, number), { kind: 'unavailable' });
  assert.equal(calls, 1);
});
