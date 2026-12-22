import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { admin, editorPath, retail, startEditorFixture } from './editor-integration-fixture.mjs';

const workerName = 'retail-publication-source';
const productsPath = '/api/retail/products';
const operations = '/api/admin/consumer/publication/';
const adminProducts = '/api/admin/consumer/products';
const currentCatalogue = 'retail-publication/v1/catalogue/fixture-generation/current.json';
const item = '/coffee/p/fixture-roast/';
const secret = 'fixture-private-provider-note';
const sourceCode = `
const initialProducts = [
  {id:'fixture-roast', name:'Fixture roast', available:true, prices:{'250g':1250}, grinds:['Whole bean'], administrativeNote:${JSON.stringify(secret)}},
  {id:'sold-out', name:'Sold out coffee', available:false, prices:{'250g':1000}, grinds:['Whole bean']},
  {id:'retired', name:'Retired coffee', available:true, archived:true, prices:{'250g':1050}, grinds:['Whole bean']},
];
const defaultDocument = {schema:1, theme:'heritage', pages:{
  'custom:release-check':{title:'Published editorial page'},
  checkout:{meta:{title:'Private checkout title'}},
  privacy:{fields:{'text-527ab65ba50f':'Saved before places had names', 'text-ffffffffffff':'An edit with no place'}},
}};
export class PublicationSource {
  state = {editor:200, catalogue:200, productWrite:200, productWriteDelay:0};
  calls = [];
  products = initialProducts;
  revision = 1;
  async fetch(req) {
    const url = new URL(req.url);
    if (url.origin === 'https://fixture.local') {
      if (req.method === 'PUT') {
        Object.assign(this.state, await req.json());
        this.calls = [];
      }
      return Response.json(this.calls);
    }
    this.calls.push(url.pathname);
    if (url.origin === 'https://consumer-editor.internal') {
      if (url.pathname === '/public') return Response.json({revision:this.revision, document:defaultDocument}, {status:this.state.editor});
      if (url.pathname === '/admin/publish' && req.method === 'POST') return Response.json({publishedRevision:++this.revision});
      return new Response(null,{status:404});
    }
    if (!req.headers.has('x-strangers-service-signature') || req.headers.has('cookie')) return new Response(null,{status:403});
    if (url.pathname === '/consumer-bridge/catalogue') {
      return Response.json({products:this.products}, {status:this.state.catalogue});
    }
    if (url.pathname === '/api/control/consumer/products/fixture-roast' && req.method === 'DELETE') {
      if (this.state.productWriteDelay) await scheduler.wait(this.state.productWriteDelay);
      if (this.state.productWrite === 200) this.products = this.products.filter(item => item.id !== 'fixture-roast');
      return Response.json({archived:true}, {status:this.state.productWrite});
    }
    if (url.pathname.startsWith('/consumer-orders-service/orders')) return Response.json({message:'Synthetic owner unavailable'}, {status:503});
    return new Response(null,{status:404});
  }
}
export default {fetch(req, env) { return env.SOURCE.get(env.SOURCE.idFromName('consumer-storefront')).fetch(req); }};
`;
let fixture, source, state;

before(async () => {
  fixture = await startEditorFixture({
    bindings: {
      RETAIL_PUBLICATION: {type:'r2', name:'retail-publication-fixture'},
      RETAIL_CATALOGUE_SNAPSHOT: {type:'text', value:'fixture-generation'},
      CONSUMER_EDITOR: {type:'durable-object', worker:workerName, exportName:'PublicationSource'},
    },
    retailWorker: {config: {
      name:workerName, compatibilityDate:'2026-10-01',
      manifest:{mainModule:'source.mjs', modules:{'source.mjs':{type:'esm', contents:sourceCode}}},
      exports:{PublicationSource:{type:'durable-object', storage:'sqlite'}},
      env:{SOURCE:{type:'durable-object', worker:workerName, exportName:'PublicationSource'}},
    }},
  });
  source = await fixture.runtime.getWorker(workerName);
  state = await fixture.runtime.getR2Bucket('RETAIL_PUBLICATION', 'consumer-editor-integration');
});
after(() => fixture?.stop());

function configuration(settings) {
  return source.fetch('https://fixture.local/', {method:'PUT', body:JSON.stringify(settings)}).then(response => response.json());
}
function recordedCalls() {
  return source.fetch('https://fixture.local/').then(response => response.json());
}
function shop(path, options = {}) {
  return fixture.request(retail, path, options.method, options.body, options.cookie, options.headers);
}
function manage(path, method = 'GET', body) {
  return fixture.request(admin, path, method, body, fixture.cookie, {origin:admin});
}
async function expect(response, status) {
  const result = await response;
  assert.equal(result.status, status, await result.clone().text());
  return result;
}

test('anonymous published design skips an unavailable editor and switches with editor publication', async () => {
  assert.equal((await fixture.request(admin, operations.slice(0, -1))).status, 401);
  const initialOverview = await expect(manage(operations.slice(0, -1)), 200).then(r => r.json());
  assert.deepEqual(initialOverview.editions, {design:{state:'unpublished'}, catalogue:{state:'unpublished'}});
  assert.equal((await fixture.request(admin, operations + 'design')).status, 401);
  assert.equal((await fixture.request(admin, operations + 'design', 'POST', undefined, fixture.cookie, {origin:retail})).status, 403);
  assert.equal((await fixture.request(retail, operations + 'design', 'GET', undefined, fixture.cookie)).status, 404);
  const publication = await expect(manage(operations + 'design', 'POST'), 201).then(r => r.json());
  assert.equal(publication.expiresAt, null);
  const edition = await state.get('retail-publication/v1/design/editions/' + publication.id + '.json').then(o => o.json());
  assert.equal(edition.data.document.pages.checkout, undefined);
  assert.deepEqual(edition.data.document.pages.privacy, {fields:{'text-527ab65ba50f':'Saved before places had names'}},
    'an edition keeps the filing every version of the site can read, without edits that have no place');
  await configuration({editor:503});
  const page = await expect(shop('/pages/release-check/'), 200);
  assert.match(await page.text(), /Published editorial page/);
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  assert.match(await (await expect(shop('/privacy-policy/'), 200)).text(), /data-edit="privacy\.policy-text">Saved before places had names</);
  assert.deepEqual(await recordedCalls(), []);
  await expect(shop('/pages/release-check/', {cookie:'__Host-strangers_consumer_session=' + 'A'.repeat(43)}), 503);
  const checkout = await expect(shop('/checkout/'), 200);
  assert.doesNotMatch(await checkout.text(), /data-retail-catalogue-display/);
  assert.deepEqual(await recordedCalls(), ['/public','/public']);
  await configuration({editor:200});
  await expect(manage(editorPath + '/publish', 'POST', {revision:1}), 200);
  const next = await expect(manage(operations + 'design'), 200).then(r => r.json());
  assert.equal(next.sourceRevision, 2);
  assert.notEqual(next.id, publication.id);
  assert.ok(await state.head('retail-publication/v1/design/editions/' + publication.id + '.json'));
});

test('both informational gift card routes stay accessible independently of the catalogue edition', async () => {
  await configuration({catalogue:200});
  await expect(manage(operations + 'catalogue', 'POST'), 201);
  for (const status of [200, 503]) {
    await configuration({catalogue:status});
    for (const [id, title] of [['online-gift-card', 'Online Gift Card'], ['in-store-gift-card', 'In-store Gift Card']]) {
      for (const cookie of [undefined, '__Host-strangers_consumer_session=' + 'A'.repeat(43)]) {
        const page = await expect(shop('/coffee/p/' + id + '/', {cookie}), 200);
        const html = await page.text();
        assert.ok(html.includes('<title>' + title));
        assert.doesNotMatch(html, /data-retail-catalogue-display/);
      }
    }
    assert.ok(!(await recordedCalls()).includes('/consumer-bridge/catalogue'));
  }
  await configuration({catalogue:200});
});

test('only anonymous display receives the age-bounded public catalogue during an outage', async () => {
  const edition = await expect(manage(operations + 'catalogue', 'POST'), 201).then(r => r.json());
  assert.equal(edition.expiresAt - edition.publishedAt, 900_000);
  const healthy = await expect(shop(productsPath + '?display=1'), 200).then(r => r.json());
  assert.equal(healthy.display, undefined);
  assert.equal(healthy.products[0].available, true);
  await configuration({catalogue:503});
  const display = await expect(shop(productsPath + '?display=1'), 200);
  assert.equal(display.headers.get('cache-control'), 'no-store');
  const result = await display.json();
  assert.equal(result.display.revision, edition.id);
  assert.deepEqual(result.products.map(product => [product.id, product.available]), [['fixture-roast', false]]);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
  await expect(shop(productsPath), 503);
  await expect(shop(productsPath + '?display=1', {cookie:'unrelated=1'}), 503);
  await expect(shop(productsPath + '?display=1', {headers:{authorization:'Bearer private'}}), 503);
  assert.match(await expect(shop(item), 200).then(r => r.text()), /Fixture roast/);
  await expect(shop(item, {cookie:'__Host-strangers_consumer_session=' + 'A'.repeat(43)}), 503);
  await expect(shop('/api/retail/orders', {method:'POST', body:{fixture:'attempt'}, headers:{'x-retail-profile-session':'guest'}}), 503);
  assert.ok((await recordedCalls()).includes('/consumer-orders-service/orders'));
  const stored = await state.get(currentCatalogue).then(o => o.json());
  await state.put(currentCatalogue, JSON.stringify({...stored, publishedAt:Date.now() - 901_000}));
  assert.equal(await expect(manage(operations + 'catalogue'), 200).then(r => r.json()).then(data => data.state), 'expired');
  await expect(shop(productsPath + '?display=1'), 503);
  await expect(shop(item), 503);
});

test('product changes invalidate before forwarding and block publication through an ambiguous result', async () => {
  await configuration({catalogue:200, productWrite:503, productWriteDelay:600});
  await expect(manage(operations + 'catalogue', 'POST'), 201);
  await configuration({catalogue:503});
  const mutation = manage(adminProducts + '/fixture-roast', 'DELETE', {ifVersion:1});
  let active;
  for (let attempt = 0; attempt < 20; attempt++) {
    active = await expect(manage(operations + 'catalogue'), 200).then(r => r.json());
    if (active.state === 'writing') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(active.state, 'writing');
  assert.ok(Number.isFinite(active.lastVerifiedAt));
  const overview = await expect(manage(operations.slice(0, -1)), 200).then(r => r.json());
  assert.deepEqual(overview.editions.catalogue, active);
  await expect(shop(productsPath + '?display=1'), 503);
  await expect(manage(operations + 'catalogue', 'POST'), 409);
  await expect(mutation, 503);
  await expect(manage(operations + 'catalogue/reconcile', 'POST', {id:'different'}), 409);
  await expect(manage(operations + 'catalogue/reconcile', 'POST', {id:active.id}), 200);
  await configuration({catalogue:200, productWrite:200, productWriteDelay:0});
  await expect(manage(operations + 'catalogue', 'POST'), 201);
  await expect(manage(adminProducts + '/fixture-roast', 'DELETE', {ifVersion:1}), 200);
  await configuration({catalogue:503});
  await expect(shop(productsPath + '?display=1'), 503);
  await expect(shop(item), 503);
  await configuration({catalogue:200});
  await expect(manage(operations + 'catalogue', 'POST'), 201);
  await configuration({catalogue:503});
  const display = await expect(shop(productsPath + '?display=1'), 200).then(r => r.json());
  assert.deepEqual(display.products, []);
  await expect(shop(item), 404);
  await expect(manage(operations + 'catalogue', 'DELETE'), 200);
  await expect(shop(productsPath + '?display=1'), 503);
});
