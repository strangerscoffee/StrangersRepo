import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: [new URL('../src/royalMailPublicPage.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'esm', platform: 'browser' });
const { observeRoyalMailPublicPage } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const number = 'ZZ123456789GB';
const url = 'https://www.royalmail.com/track-your-item#/tracking-results/' + number;
const node = (props = {}) => ({ text: '', attributes: [], width: 68, height: 18, top: 0, left: 0, ...props });
function observe({ numberOnPage = number, status = "We've got it", heading = null, edit = () => {}, meta = {}, ref = number, verify = [], frames = [] } = {}) {
  return observeRoyalMailPublicPage({
    async quickAction(action, opts) {
      assert.equal(action, 'scrape');
      assert.equal(opts.url, 'https://www.royalmail.com/track-your-item#/tracking-results/' + ref);
      assert.equal(opts.cacheTTL, 0);
      assert.deepEqual(Object.keys(opts).sort(), ['actionTimeout', 'bestAttempt', 'cacheTTL', 'elements', 'gotoOptions', 'url', 'viewport', 'waitForSelector']);
      assert.equal(opts.actionTimeout, 10000);
      assert.equal(opts.gotoOptions.waitUntil, 'domcontentloaded');
      assert.ok(opts.waitForSelector.visible);
      assert.ok(opts.waitForSelector.timeout >= 8000);
      assert.match(opts.waitForSelector.selector, /:has\(.+tracking-number-label.+:not\(:empty\)\).*status-icon-img\[alt\]/);
      assert.match(opts.waitForSelector.selector, /h2\.status-description/);
      const [identifier, current, challenge, frame, currentHeading] = opts.elements;
      assert.match(identifier.selector, /\.tracking-information .*\.tracking-number-label \+ :is\(span, div, p\)$/);
      assert.ok(current.selector.includes('.tracking-information:has(.tracking-details .tracking-detail > .tracking-number-label + :is(span, div, p))'));
      assert.ok(current.selector.endsWith(' .status-icon img.status-icon-img'));
      assert.match(currentHeading.selector, /^#rml_track_and_trace \.tracking-information:has\(.+tracking-number-label.+\).*h2\.status-description/);
      const result = [
        { ...identifier, results: [node({ text: numberOnPage })] },
        { ...current, results: status === null ? [] : [node({ attributes: [{ name: 'alt', value: status }] })] },
        { ...challenge, results: verify },
        { ...frame, results: frames },
        { ...currentHeading, results: heading === null ? [] : [node({ text: heading })] },
      ];
      edit(result);
      return Response.json({ success: true, result, meta: { status: 200, title: 'Track your Item | Royal Mail', finalUrl: opts.url, ...meta } });
    },
  }, ref);
}

test('records only the category displayed for the exact parcel using the ordinary uncached public page', async () => {
  for (const [status, expected] of [["We're expecting it", 'awaiting'], [' We’RE expecting  it ', 'awaiting'],
    ['In Transit', 'in-transit'], ['Left Origin Country', 'in-transit'], ['Delivery Attempted', 'exception']]) {
    assert.deepEqual(await observe({ status }), { kind: 'observed', status: expected });
  }
  assert.deepEqual(await observe({ ref: 'AB123456789', numberOnPage: 'AB123456789', status: 'In Transit' }),
    { kind: 'observed', status: 'in-transit' });
});

test('flags only a matched current delivery or ready-for-delivery state for a possible missed acceptance', async () => {
  for (const [status, expected] of [['Ready for Delivery', 'out-for-delivery'], [' READY\u00a0for  DELIVERY ', 'out-for-delivery'],
    ['Delivered', 'delivered'], [' DELIVERED ', 'delivered']]) {
    assert.deepEqual(await observe({ status }), { kind: 'observed', status: expected, laterCustody: true });
  }
  for (const status of ['Not delivered', 'Will be delivered', 'Getting ready for delivery']) {
    assert.deepEqual(await observe({ status }), { kind: 'unavailable', source: 'parcel', reason: 'status-unreadable' });
  }
});

test('confirms carrier possession only for the exact current “We’ve got it” status', async () => {
  for (const status of ["We've got it", 'We’ve got it', "  WE’VE   GOT\u00a0IT\n"]) {
    assert.deepEqual(await observe({ status }), { kind: 'observed', status: 'in-transit', royalMailHasParcel: true });
  }
  for (const status of ["We've not got it", "When we've got it", "We've got it — example", 'got it']) {
    assert.deepEqual(await observe({ status }), { kind: 'unavailable', source: 'parcel', reason: 'status-unreadable' });
  }
});

test('reads the matching Parcelforce result heading when the carrier omits its status icon', async () => {
  const ref = 'PK000000001GB';
  const page = { ref, numberOnPage: ref, status: null };
  assert.deepEqual(await observe({ ...page, heading: 'We’ve got it' }),
    { kind: 'observed', status: 'in-transit', royalMailHasParcel: true });
  assert.deepEqual(await observe({ ...page, status: '', heading: 'Delivered' }),
    { kind: 'observed', status: 'delivered', laterCustody: true });
  assert.deepEqual(await observe({ ...page, status: "We've got it", heading: 'We’ve got it' }),
    { kind: 'observed', status: 'in-transit', royalMailHasParcel: true });
  assert.deepEqual(await observe({ ...page, numberOnPage: 'PK000000002GB', heading: 'Delivered' }),
    { kind: 'unavailable', reason: 'reference-mismatch' });
  assert.deepEqual(await observe({ ...page, heading: 'Delivered', meta: { status: 429 } }),
    { kind: 'rate-limited', source: 'carrier' });
  for (const status of ['In Transit', 'Delivered', 'Tracking status pending']) {
    assert.equal((await observe({ ...page, status, heading: 'We’ve got it' })).kind, 'unavailable');
  }
  assert.equal((await observe({ ...page, status: 'Delivered', heading: 'Returned to sender' })).kind, 'unavailable');
  for (const edit of [r => { r[4].results[0].width = 0; }, r => { r[4].results.push(node({ text: 'Delivered' })); },
    r => { r[4].selector = '.tracking-history h2'; }]) {
    assert.equal((await observe({ ...page, heading: 'We’ve got it', edit })).kind, 'unavailable');
  }
  assert.equal((await observe({ ...page, heading: 'Not delivered' })).kind, 'unavailable');
});

test('refuses wrong, hidden, ambiguous, or missing parcel evidence and unfamiliar categories', async () => {
  for (const setup of [
    { numberOnPage: 'ZZ123456788GB' },
    { numberOnPage: 'Find ZZ123456789GB' },
    { edit: r => { r[0].results.push(node({ text: number })); } },
    { edit: r => { r[0].results.push(node({ text: 'ZZ123456788GB', width: 0 })); } },
  ]) assert.deepEqual(await observe(setup), { kind: 'unavailable', reason: 'reference-mismatch' });
  for (const setup of [
    { status: '  ' },
    { edit: r => { r[0].results = []; } },
    { edit: r => { r[0].results[0].height = 0; } },
    { edit: r => { r[1].results[0].width = 0; } },
    { edit: r => { r[1].results[0] = node({ text: 'Delivered' }); } },
    { edit: r => { r[1].selector = '.timeline .status-icon'; } },
  ]) assert.deepEqual(await observe(setup), { kind: 'unavailable', reason: 'status-unreadable' });
  for (const setup of [
    { meta: { finalUrl: 'https://other.invalid' } },
    { meta: { finalUrl: url.slice(0, -1) + 'X' } },
  ]) assert.deepEqual(await observe(setup), { kind: 'unavailable', reason: 'different-page' });
  assert.deepEqual(await observe({ meta: { finalUrl: new URL(url).href.split('#')[0] + '#/' }, numberOnPage: 'ZZ123456788GB' }),
    { kind: 'unavailable', reason: 'reference-mismatch' });
});

test('diagnoses an empty tracking form and ignores unrelated multiline response headers', async () => {
  const meta = { finalUrl: 'https://www.royalmail.com/track-your-item#/', headers: { 'set-cookie': 'a=1\nb=2' } };
  assert.deepEqual(await observe({ meta, edit: rows => { rows[0].results = []; } }),
    { kind: 'unavailable', reason: 'different-page' });
  assert.deepEqual(await observe({ meta: { headers: meta.headers } }),
    { kind: 'observed', status: 'in-transit', royalMailHasParcel: true });
});

test('respects both service and origin throttling, denied access, and verification pages', async () => {
  assert.deepEqual(await observe({ meta: { status: 429, headers: { 'retry-after': '600' } } }), { kind: 'rate-limited', source: 'carrier', retryAfterMs: 600000 });
  assert.deepEqual(await observe({ meta: { status: 403 } }), { kind: 'blocked', source: 'carrier' });
  assert.deepEqual(await observe({ meta: { status: 503, headers: { 'CF-Mitigated': 'challenge' } } }), { kind: 'blocked', source: 'carrier' });
  assert.deepEqual(await observe({ meta: { status: 503 } }), { kind: 'unavailable', reason: 'page-unavailable' });
  assert.deepEqual(await observe({ meta: { title: 'Access Denied' } }), { kind: 'blocked', source: 'carrier' });
  assert.deepEqual(await observe({ verify: [node()] }), { kind: 'unavailable', source: 'parcel', reason: 'status-unreadable' });
  assert.deepEqual(await observe({ frames: [node({ width: 300, height: 80 })] }), { kind: 'blocked', source: 'carrier' });
  assert.deepEqual(await observe({ frames: [node({ width: 256, height: 60 }), node({ width: 420, height: 580, top: -10000 })] }),
    { kind: 'observed', status: 'in-transit', royalMailHasParcel: true });
  const browser = { quickAction: () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '90' } }) };
  assert.deepEqual(await observeRoyalMailPublicPage(browser, number), { kind: 'rate-limited', source: 'browser', retryAfterMs: 90000 });
});

test('rejects arbitrary URLs before navigation and discards malformed responses without leaking content', async () => {
  let calls = 0;
  const browser = { quickAction() { calls++; return new Response('private carrier response'); } };
  assert.deepEqual(await observeRoyalMailPublicPage(browser, 'https://other.invalid/'), { kind: 'unavailable', reason: 'reference-mismatch' });
  assert.deepEqual(await observeRoyalMailPublicPage(browser, '../tracking?customer=foo'), { kind: 'unavailable', reason: 'reference-mismatch' });
  assert.equal(calls, 0);
  assert.deepEqual(await observeRoyalMailPublicPage(browser, number), { kind: 'unavailable', source: 'browser', reason: 'page-unavailable' });
  assert.equal(calls, 1);
});

test('long waits, dated retry windows and browser billing come from the corresponding response headers', async () => {
  const retryAt = Date.now() + 48 * 3600_000;
  const dated = await observe({ meta: { status: 503, headers: { 'Retry-After': new Date(retryAt).toUTCString() } } });
  assert.equal(dated.kind, 'rate-limited');
  assert.equal(dated.source, 'carrier');
  assert.ok(dated.retryAfterMs >= 47 * 3600_000 && dated.retryAfterMs <= 48 * 3600_000);
  assert.deepEqual(await observe({ meta: { status: 403, headers: { 'Retry-After': '172800' } } }),
    { kind: 'blocked', source: 'carrier', retryAfterMs: 172800000 });
  const browser = { quickAction: () => new Response(null, { status: 429, headers: {
    'Retry-After': '999999999999999999999', 'X-Browser-Ms-Used': '2500',
  } }) };
  assert.deepEqual(await observeRoyalMailPublicPage(browser, number),
    { kind: 'rate-limited', source: 'browser', retryAfterMs: Number.MAX_SAFE_INTEGER, browserMs: 2500 });
});


test('a matched return carries destination evidence, and new vocabulary retries just that parcel', async () => {
  for (const status of ['Returned to sender', 'Delivered to the sender', 'Your item has been returned to sender.']) {
    assert.deepEqual(await observe({ status }), {kind:'observed',status:'exception',returnedToSender:true});
  }
  assert.deepEqual(await observe({status:'Delivery attempted'}), {kind:'observed',status:'exception'});
  assert.deepEqual(await observe({status:'New status'}), {kind:'unavailable',source:'parcel',reason:'status-unreadable'});
});
