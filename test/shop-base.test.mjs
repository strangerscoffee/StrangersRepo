// Staging keeps the shop under /shop on the diary's address, marked by data-shop-base on <html>.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const assets = new URL('../public/consumer-preview/assets/', import.meta.url);
/** What an expression gives in a new process, with the page's <html> attributes as given (none: the Worker). */
const evaluate = (module, expression, dataset) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
  ${dataset ? `globalThis.document = { documentElement: { dataset: ${JSON.stringify(dataset)} } };` : ''}
  const m = await import(${JSON.stringify(new URL(module, assets).href)});
  const tried = action => { try { return action(); } catch (error) { return 'refused: ' + error.message; } };
  console.log(JSON.stringify(${expression}));
`], { encoding: 'utf8' }));

test('the shop base is empty on live and in the Worker, and left out of paths on staging', () => {
  const paths = `[m.shopBase, ...['/', '/coffee/', '/shop/', '/shop/coffee/?q=a#b', '/shopping/', null].map(m.shopPath),
    m.productFromPath('/coffee/p/house-blend/')?.id, m.productFromPath('/shop/coffee/p/house-blend/')?.id, m.productPath({ id: 'house-blend' })]`;
  const live = ['', '/', '/coffee/', '/shop/', '/shop/coffee/?q=a#b', '/shopping/', null, 'house-blend', null, '/coffee/p/house-blend/'];
  const unset = value => value.map(item => item ?? null);
  assert.deepEqual(unset(evaluate('product-paths.js', paths)), live);
  assert.deepEqual(unset(evaluate('product-paths.js', paths, {})), live);
  assert.deepEqual(unset(evaluate('product-paths.js', paths, { shopBase: '/shop' })),
    ['/shop', '/', '/coffee/', '/', '/coffee/?q=a#b', '/shopping/', null, 'house-blend', 'house-blend', '/coffee/p/house-blend/']);
});

test('order links carry the base on staging only', () => {
  const links = `[m.trackingPath('SC-0123ABCD', 'c'.repeat(43)), m.guestReceiptPath('SC-0123ABCD', 'c'.repeat(43))]`;
  const own = ['/checkout/?order=SC-0123ABCD#', '/checkout/?order=SC-0123ABCD&receipt=1#'].map(path => path + 'c'.repeat(43));
  assert.deepEqual(evaluate('beta-orders.js', links, {}), own);
  assert.deepEqual(evaluate('beta-orders.js', links, { shopBase: '/shop' }), own.map(path => '/shop' + path));
});

test('the shop editor saves the same page links whether or not the shop’s address ends in /shop', () => {
  const dev = 'https://dev.staffstrangerscoffee.com';
  const saved = address => `['/coffee/#shelf-title', '${address}/coffee/', '${address}/coffee/p/house-blend/', 'https://example.com/coffee/']
    .map(link => tried(() => m.safeLink(link, {}))).concat(tried(() => m.canonicalPath('${address}/about/')), m.shopOrigin)`;
  const paths = ['/coffee/#shelf-title', '/coffee/', '/coffee/p/house-blend/', 'https://example.com/coffee/', '/about/'];
  const live = 'https://preview.staffstrangerscoffee.com';
  assert.deepEqual(evaluate('editor-model.js', saved(live), {}), [...paths, live]);
  assert.deepEqual(evaluate('editor-model.js', saved(dev), { shopOrigin: dev }), [...paths, dev]);
  assert.deepEqual(evaluate('editor-model.js', saved(dev + '/shop'), { shopOrigin: dev + '/shop' }), [...paths, dev]);
  const refused = ['refused: Choose an existing storefront page.', 'refused: Use a public storefront page path without a query or fragment.'];
  for (const link of [live + '/shop/coffee/', live + '//', live + '//coffee/', live + '//coffee/p/house-blend/']) {
    assert.deepEqual(evaluate('editor-model.js', `[m.safeLink, m.canonicalPath].map(check => tried(() => check('${link}', {})))`, {}), refused, link);
  }
});
