import assert from 'node:assert/strict';
import test from 'node:test';
import { CART_KEY, createStore } from '../public/consumer-preview/assets/store.js';

function storage() {
  const values = new Map();
  let readable = true;
  let writable = true;
  return {
    getItem(key) {
      if (!readable) throw new Error('Read blocked');
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      if (!writable) throw new Error('Write blocked');
      values.set(key, value);
    },
    removeItem(key) { values.delete(key); },
    block(reads, writes) {
      readable = !reads;
      writable = !writes;
    },
  };
}

const variant = (id, qty = 1) => ({ id, size: '250g', grind: 'Whole bean', qty });
const product = (id, price = 1000) => ({ id, prices: { '250g': price }, grinds: ['Whole bean'] });
const products = [product('house'), product('decaf')];

test('cart edits preserve unrecognised selections until the live catalogue confirms them', () => {
  const device = storage();
  device.setItem(CART_KEY, JSON.stringify([variant('house'), variant('new-season', 2)]));
  const catalogue = [...products];
  const first = createStore(catalogue, device, null);
  assert.equal(first.selectionCount(), 3);
  assert.equal(first.cart().length, 1);
  first.adjustQty(first.cart()[0].key, 1);
  assert.equal(createStore(catalogue, device, null).selectionCount(), 4);
  catalogue.push(product('new-season', 1250));
  first.refresh(true);
  assert.equal(first.totals().subtotal, 4500);
  catalogue.pop();
  first.refresh(true);
  assert.deepEqual(JSON.parse(device.getItem(CART_KEY)), [variant('house', 2)]);
  assert.match(first.notice, /no longer sold/);
});

test('failed durable edits recover across page loads and replay over concurrent changes', () => {
  const device = storage();
  const tab = storage();
  const first = createStore(products, device, tab);
  assert.deepEqual(first.addMany([variant('house'), variant('decaf', 3), variant('missing')]), { added: 4, skipped: true });
  device.block(false, true);
  first.adjustQty(first.cart()[0].key, 1);
  first.remove(first.cart()[1].key);
  assert.equal(first.selectionCount(), 2);
  assert.equal(first.savedAcrossVisits, false);
  const reopened = createStore(products, device, tab);
  assert.equal(reopened.selectionCount(), 2);
  assert.equal(reopened.savedAcrossVisits, false);

  device.block(false, false);
  const other = createStore(products, device, null);
  other.add('house', '250g', 'Whole bean', 2);
  reopened.refresh();
  assert.equal(reopened.savedAcrossVisits, true);
  assert.deepEqual(JSON.parse(device.getItem(CART_KEY)), [variant('house', 4)]);
  assert.deepEqual(createStore(products, device, tab).cart().map(line => line.qty), [4], 'the recovered edit is applied once');
});

test('recovery of a stale quantity edit cannot restore a removed or purchased item', () => {
  const device = storage();
  const tab = storage();
  const first = createStore(products, device, tab);
  first.addMany([variant('house'), variant('decaf')]);
  device.block(true, true);
  for (const line of first.cart()) first.adjustQty(line.key, 1);
  assert.equal(createStore(products, device, tab).selectionCount(), 4);
  device.block(false, false);

  const other = createStore(products, device, null);
  other.consume([variant('house')]);
  other.remove(other.cart()[0].key);
  first.refresh();
  assert.equal(first.selectionCount(), 0);
  assert.deepEqual(JSON.parse(device.getItem(CART_KEY)), []);
});
