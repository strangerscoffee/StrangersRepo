import assert from 'node:assert/strict';
import {test} from 'node:test';
import {receiptMarkup, guestReceiptMarkup} from '../public/consumer-preview/assets/order-confirmation.js';
import {productPath, productFromPath} from '../public/consumer-preview/assets/product-paths.js';
import {retail, startEditorFixture} from './editor-integration-fixture.mjs';

test('both storefront renderers agree on old and replacement product links', () => {
  const original = { id:'rocko', name:'Original Rocko' };
  const replacement = { id:'ethiopia-rocko-mountain-natural', name:'Replacement Rocko' };
  assert.notEqual(productPath(original), productPath(replacement));
  assert.equal(productFromPath(productPath(original), [replacement,original]), original);
  assert.equal(productFromPath(productPath(original), [replacement]), replacement);
  assert.equal(productFromPath(productPath(replacement), [replacement,original]), replacement);
});

test('historical retail tracking and receipts show the recorded service and dispatch time', () => {
  const order = {
    reference:'SC-ABCDEF12', createdAt:'2026-11-25T08:00:00Z', status:'dispatched',
    method:'delivery', deliveryService:'royal-mail-tracked-24', lines:[],
    pricing:{subtotal:2000,shipping:300,total:2300},
    timeline:[{status:'placed',at:'2026-11-25T08:00:00Z'}],
    tracking:{carrier:'royal-mail',number:'AB123456789GB',shippedAt:'2026-11-27T16:00:00Z'},
  };
  const tracking = receiptMarkup(order,{guest:true});
  assert.match(tracking, /<span>Dispatched<\/span><small[^>]*>27 Nov 2026<\/small>/);
  for (const view of [tracking,guestReceiptMarkup(order,'/checkout/')]) {
    assert.match(view,/Royal Mail Tracked 24/);
    assert.doesNotMatch(view,/Royal Mail Tracked 48/);
  }
  assert.doesNotMatch(receiptMarkup({...order,deliveryService:''},{guest:true}),/Royal Mail Tracked (?:24|48)/);
});

test('legacy retail documents retain their destination while other apps remain isolated', async t => {
  const fixture = await startEditorFixture();
  t.after(()=>fixture.stop());
  for (const [path,target] of [
    ['/shop/coffee/p/ethiopia-rocko-mountain-natural?grind=Filter','/coffee/p/ethiopia-rocko-mountain-natural/?grind=Filter'],
    ['/shop/shipping/','/shipping/'], ['/shop/locations','/location/'], ['/shop/checkout?from=basket','/checkout/?from=basket'],
  ]) {
    const result = await fixture.request(retail,path);
    assert.equal(result.status,308);
    assert.equal(result.headers.get('location'),target);
  }
  for (const path of ['/shop/photos/roastery.webp','/shop/about/missing/','/wholesale/','/api/wholesale/catalogue']) {
    assert.equal((await fixture.request(retail,path)).status,404);
  }
});
