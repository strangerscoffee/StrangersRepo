import assert from 'node:assert/strict';
import { test } from 'node:test';
import { products } from '../src/wholesale/catalogue.js';
import { admin, wholesale, startEditorFixture } from './editor-integration-fixture.mjs';

const business = 'b670775e-38a5-4f09-aeb1-91292810df65';
const otherBusiness = '0efb12e5-cae9-4204-9df7-ccf4b36e97b6';
const branch = 'd1abb592-07ad-4821-84d9-4d13799fe0ec';
const otherBranch = '05938840-493e-48f0-b5a1-2cf82f3f218d';
const route = '/api/admin/crm/customers/' + encodeURIComponent('wholesale:' + business) + '/account/coffee';
const london = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'});
const dayMs = 86_400_000;
const midday = n => Date.parse(london.format(Date.now()) + 'T12:00:00Z') + n * dayMs;
const ref = index => 'WS-' + index.toString(16).toUpperCase().padStart(32,'0');

function bought(productId, title, pack, grams, quantity) {
  return {productId,title,pack,packLabel:grams+' g',grams,quantity,price:1800,grind:'beans',grindLabel:'Beans'};
}
const brazil = bought('brazil','House espresso','kilo',1000,2);
const filter = bought('filter','House filter','half',500,1);
const order = (at, details = {}) => ({customerId:business,business:'North Quay Coffee',status:'Dispatched',preview:false,
  locationId:branch,createdAt:at,date:london.format(at),lines:[brazil,filter],grams:2500,packs:3,pence:5400,...details});

test('wholesale Coffee & orders tools scope reads and protect canonical settings and tab changes', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const call = (path = '', method = 'GET', body, origin = admin, cookie = fixture.cookie) => fixture.request(origin,route+path,method,body,cookie);
  const toggle = async (id, enabled = true) => {
    const response = await fixture.request(admin,'/api/admin/crm/features/'+id,'PUT',{enabled},fixture.cookie);
    assert.ok(response.ok,id+' '+await response.text());
  };
  const ok = async (...args) => {
    const response = await call(...args);
    const data = await response.json();
    assert.ok(response.ok,`${response.status}: ${JSON.stringify(data)}`);
    assert.match(response.headers.get('cache-control'),/no-store/);
    return data;
  };
  const store = (kind,id,data) => db.prepare('INSERT INTO wholesale_preview (kind,id,data,version,updated_at) VALUES (?,?,?,1,?)').bind(kind,id,JSON.stringify(data),Date.now());
  const getRecord = async (kind,id) => JSON.parse(await db.prepare('SELECT data FROM wholesale_preview WHERE kind=? AND id=?').bind(kind,id).first('data'));
  const location = {id:branch,name:'Market Hall',contact:'Buyer',address:'1 Example Road',postcode:'NR2 1AA',deliveryNotes:'Use rear door'};
  const customer = {business:'North Quay Coffee',email:'orders@example.test',status:'Active',locations:[location],
    priceAgreements:[{productId:'brazil',pack:'kilo',from:'2023-01-01',pence:1720}],paymentTerms:'net-30'};
  const privateProduct = {...products[0],id:'north-quay-private',name:'House espresso',title:'House espresso',customerOnly:true,
    whiteLabel:[otherBusiness],recipe:[{name:'Coffee A',percent:100}]};
  await db.batch([
    store('customer',business,customer),store('customer',otherBusiness,{business:'Other Business',status:'Active',locations:[{...location,id:otherBranch}]}),
    store('catalogue',privateProduct.id,{product:privateProduct,prices:privateProduct.prices,active:true}),
    store('order',ref(1),order(midday(-5),{locationId:undefined,locationSnapshot:location,reference:'Branch 1',tab:{at:midday(-5)}})),
    store('order',ref(2),order(midday(-12),{reference:'Branch 2',tab:{at:midday(-12)}})),
    store('order',ref(3),order(midday(-19),{reference:'Branch 3'})),
    store('order',ref(4),order(midday(-29),{reference:'Included boundary'})),
    store('order',ref(5),order(midday(-30),{reference:'Excluded boundary'})),
    store('order',ref(6),order(midday(-7),{locationId:'primary',reference:'Main location'})),
    store('order',ref(7),order(midday(-8),{status:'Ready',reference:'Unfulfilled'})),
    store('order',ref(8),order(midday(-9),{preview:true,reference:'Test order'})),
    store('order',ref(9),order(midday(-10),{deletedAt:midday(-9),reference:'Deleted order'})),
    store('order',ref(10),order(midday(-11),{skipped:{at:midday(-11)},reference:'Skipped run'})),
    store('order',ref(11),order(midday(-12),{status:'Cancelled',reference:'Cancelled order'})),
    store('order',ref(12),order(midday(2),{reference:'Future order'})),
    store('order',ref(13),order(midday(-5),{customerId:otherBusiness,locationId:otherBranch,reference:'Other business',tab:{at:midday(-5)}})),
    store('order',ref(16),order(midday(-5),{locationSnapshot:{id:'primary'},reference:'Conflicting location evidence'})),
  ]);
  assert.equal((await call()).status,409);
  for (const flag of ['workspace','customers','sources.wholesale','insights','account.buying']) await toggle(flag);
  await db.prepare('UPDATE crm_sources SET generation=1,active_generation=1 WHERE id=?').bind('wholesale').run();
  await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES('wholesale',1,?,?,?,?, 'active',0,'[]')`).bind(business,customer.business,customer.business.toLowerCase(),customer.email).run();
  assert.equal((await call('','GET',undefined,admin,'')).status,401);
  assert.equal((await call('','GET',undefined,wholesale)).status,404);
  assert.equal((await call('?branch='+otherBranch)).status,400);
  assert.equal((await call('?branch='+branch+'&branch=primary')).status,400);
  assert.equal((await call('/buying?days=31')).status,400);
  assert.equal((await call('/tab','PUT',{revision:1,autoTab:true})).status,409);
  assert.equal((await call('/rules','PUT',{revision:1,noMinimumOrder:true,hidePrices:true})).status,409);
  const initial = await ok('?days=30&branch='+branch);
  assert.equal(initial.rules,null);
  assert.equal(initial.tab,null);
  assert.equal(initial.buying.from,london.format(midday(-29)));
  assert.equal(initial.buying.to,london.format(Date.now()));
  assert.equal(initial.buying.lastOrder,london.format(midday(-5)));
  assert.equal(initial.buying.lastOrderDaysAgo,5);
  assert.equal(initial.buying.weekly,null);
  assert.deepEqual([initial.buying.orders,initial.buying.bags,initial.buying.grams],[4,12,10000]);
  assert.deepEqual(initial.buying.mix.map(({title,grams,share})=>[title,grams,share]),[['House espresso',8000,80],['House filter',2000,20]]);
  assert.equal(initial.buying.typicalDays,7);
  assert.equal(initial.buying.nextOrder,london.format(midday(2)));
  const wider = (await ok('/buying?days=90&branch='+branch)).buying;
  assert.equal(wider.orders,5);
  assert.equal((await ok('/buying?days=30&branch=primary')).buying.orders,1);
  assert.equal((await ok('/buying?days=30')).buying.orders,6);

  // Two fulfilments straddling UTC midnight can still have the same London order date during BST.
  const year = new Date().getUTCFullYear();
  const summer = Math.max(...[year,year-1].flatMap(y => [4,6,8].map(month => Date.UTC(y,month,20,23,15)))
    .filter(at => at < midday(-10)));
  const summerCustomer = [store('order',ref(14),order(summer,{locationId:'primary'})),
    store('order',ref(15),order(summer + 3600000,{locationId:'primary'}))];
  await db.batch(summerCustomer);
  const primary = (await ok('/buying?days=365&branch=primary')).buying;
  assert.equal(primary.orders,3);
  assert.equal(primary.intervals,1,'count order intervals by UK dates rather than UTC date or timestamps');

  const todayAt = Date.now();
  await db.batch([
    store('order',ref(17),order(midday(-56))),
    store('order',ref(18),order(midday(-55))),
    store('order',ref(19),order(midday(-49))),
    store('order',ref(20),order(midday(-48))),
    store('order',ref(21),order(todayAt)),
  ]);
  const trend = (await ok('/buying?branch='+branch)).buying;
  const weekTotals = [5000,2500,0,5000,0,2500,2500,5000];
  assert.equal(trend.days,56);
  assert.equal(trend.lastOrder,london.format(todayAt));
  assert.equal(trend.lastOrderDaysAgo,0);
  assert.deepEqual(trend.weekly, weekTotals.map((grams,index) => ({
    from:london.format(midday(-55 + index * 7)),
    to:london.format(midday(-49 + index * 7)),
    grams,
  })));
  assert.equal(trend.grams,weekTotals.reduce((total,grams) => total + grams,0));
  const accountTrend = (await ok('/buying?days=56')).buying;
  assert.equal(accountTrend.weekly[7].grams,trend.weekly[7].grams + 2500,'whole account includes unresolved location evidence');
  assert.equal(accountTrend.weekly[6].grams,trend.weekly[6].grams + 2500,'whole account includes Primary');

  await toggle('account.rules');
  const {rules} = await ok();
  assert.equal(rules.noMinimumOrder,false);
  assert.equal(rules.hidePrices,false);
  assert.equal(rules.minimumGrams,6000);
  await ok('/rules','PUT',{revision:rules.revision,noMinimumOrder:true,hidePrices:true});
  assert.equal((await call('/rules','PUT',{revision:rules.revision,noMinimumOrder:false,hidePrices:false})).status,409);
  const revised = await getRecord('customer',business);
  assert.equal(revised.noMinimumOrder,true);
  assert.equal(revised.hidePrices,true);
  assert.deepEqual(revised.priceAgreements,customer.priceAgreements);
  assert.deepEqual(revised.locations,customer.locations);
  assert.equal(revised.paymentTerms,customer.paymentTerms);
  assert.equal((await call('/private-label','PUT',{productId:products[0].id,revision:0,assigned:true})).status,404);
  const label = rules.privateLabels.find(p => p.id === privateProduct.id);
  assert.equal(label.assigned,false);
  assert.equal(Object.hasOwn(label,'whiteLabel'),false);
  await ok('/private-label','PUT',{productId:label.id,revision:label.revision,assigned:true});
  const assigned = await getRecord('catalogue',label.id);
  assert.deepEqual(assigned.product.whiteLabel,[otherBusiness,business]);
  assert.deepEqual(assigned.product.recipe,privateProduct.recipe);
  assert.deepEqual(assigned.prices,privateProduct.prices);
  assert.equal((await call('/private-label','PUT',{productId:label.id,revision:label.revision,assigned:false})).status,409);
  await ok('/private-label','PUT',{productId:label.id,revision:label.revision+1,assigned:false});
  assert.deepEqual((await getRecord('catalogue',label.id)).product.whiteLabel,[otherBusiness]);

  await toggle('account.tab');
  const {tab} = await ok('?branch=primary');
  assert.equal(tab.grams,5000);
  assert.deepEqual(tab.items.map(item => [item.title,item.bags,item.grams]),[['House espresso',4,4000],['House filter',2,1000]]);
  assert.equal(tab.lastClear,null);
  assert.deepEqual(tab.orders.map(o=>o.reference),['Branch 2','Branch 1']);
  assert.equal(tab.orders[1].branch,branch);
  const seen = tab.orders.map(o => o.id);
  const seenVersions = Object.fromEntries(tab.orders.map(o => [o.id,o.version]));
  const clear = {seen,seenVersions,orderIds:[ref(1)]};
  assert.equal((await call('/tab-clear','POST',{seen,orderIds:[ref(1)]})).status,400);
  assert.equal((await call('/tab-clear','POST',{...clear,orderIds:[ref(13)]})).status,409);
  await db.prepare("UPDATE wholesale_preview SET version=version+1 WHERE kind='order' AND id=?").bind(ref(2)).run();
  assert.equal((await call('/tab-clear','POST',clear)).status,409,'a changed kept order invalidates the whole review');
  assert.equal(await db.prepare('SELECT count(*) AS n FROM wholesale_tabs').first('n'),0);
  const {tab:reviewed} = await ok();
  await ok('/tab','PUT',{revision:reviewed.revision,autoTab:true});
  await ok('/tab-clear','POST',{...clear,seenVersions:Object.fromEntries(reviewed.orders.map(o => [o.id,o.version]))});
  const settled = await db.prepare('SELECT customer_id,data,id FROM wholesale_tabs').first();
  assert.equal(settled.customer_id,business);
  const settledData = JSON.parse(settled.data);
  assert.deepEqual(settledData.keptIds,[ref(2)]);
  assert.deepEqual(settledData.orderIds,[ref(1)]);
  assert.equal((await getRecord('order',ref(1))).tabClearedId,settled.id);
  assert.equal((await getRecord('order',ref(2))).tabClearedId,undefined);
  assert.equal((await getRecord('order',ref(13))).tabClearedId,undefined);
  const remaining = (await ok()).tab;
  assert.equal(remaining.automatic,true);
  assert.deepEqual(remaining.lastClear,{at:settledData.clearedAt,by:settledData.clearedBy,orders:1,grams:settledData.grams});
  assert.deepEqual(remaining.items.map(item => item.bags),[2,1]);
  await ok('/tab','PUT',{revision:remaining.revision,autoTab:false});
  assert.deepEqual(await getRecord('customer',business),revised,'turning automatic tabs off restores the original account and leaves other fields alone');
  await toggle('account.rules',false);
  assert.equal((await ok()).rules,null);
  assert.equal((await call('/private-label','PUT',{productId:label.id,revision:3,assigned:true})).status,409);
});
