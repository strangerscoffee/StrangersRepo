import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, holdHashChange, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const sourceName = 'consumer-directory-fixture';
const statusUrl = 'https://fixture.invalid/overview-reads';
const previewCustomer = 'Robin Bean';
const otherCustomer = 'Fran Coffee';
const phone = '+44 (0)1603 456 789';
const legacy = '#consumer/customers';
const directory = '#crm/customers?source=consumer';

const source = `
const reads = {overview:0,contacts:0};
const olderProfile = {name:${JSON.stringify(previewCustomer)},phone:${JSON.stringify(phone)},email:'never-in-phone-lookup@fixture.invalid'};
const profiles = [
  {name:${JSON.stringify(otherCustomer)},phone:'01553 654 321'},
  {name:'No Phone Contact',phone:''},
  ...Array.from({length:54},(_,index)=>({name:'Newer customer '+index,phone:'01493 310 '+String(index).padStart(3,'0')})),
  olderProfile,
];
export default { async fetch(request) {
  const url = new URL(request.url);
  if (url.href === ${JSON.stringify(statusUrl)}) return Response.json(reads);
  if (request.method !== 'GET' || !request.headers.has('x-strangers-service-signature') || request.headers.has('cookie') ||
      request.headers.has('authorization')) return new Response(null, {status:401});
  if (url.pathname === '/api/control/consumer/contacts') {
    reads.contacts += 1;
    const q = (url.searchParams.get('q') || '').toLowerCase();
    if (q === 'unavailable') return Response.json({error:'not_found'},{status:404});
    const match = q === '01603456789' ? [olderProfile] : profiles.filter(row=>row.phone && row.name.toLowerCase().includes(q));
    return Response.json({contacts:match.slice(0,20),more:match.length>20});
  }
  if (url.pathname !== '/api/control/consumer') return new Response(null, {status:404});
  reads.overview += 1;
  return Response.json({connected:true,settings:{acceptOrders:true},products:[],orders:[],readiness:[],customers:profiles.slice(0,50)});
} };
`;

test('Consumer Customers opens the matching preview directory and keeps a search-only saved-phone lookup', async t => {
  const fixture = await startEditorFixture({retailWorker: {config: {name: sourceName, compatibilityDate: '2026-10-01',
    manifest: {mainModule: 'source.mjs', modules: {'source.mjs': {type: 'esm', contents: source}}}}}});
  t.after(() => fixture.stop());
  const shop = await fixture.runtime.getWorker(sourceName);
  const reads = async () => (await shop.fetch(statusUrl)).json();
  const request = (path, method, body) => fixture.request(admin, '/api/admin/' + path, method, body, fixture.cookie);
  const set = async (id, enabled) => assert.ok((await request('crm/features/' + id, 'PUT', {enabled})).ok);
  const db = await fixture.runtime.getD1Database('DB');
  const setSource = (mode, generation) => db.prepare("UPDATE crm_sources SET mode=?,generation=?,active_generation=?,last_sync_at=? WHERE id='consumer'")
    .bind(mode, generation, generation, Date.now()).run();
  await db.prepare(`INSERT INTO crm_profiles (source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES ('consumer',1,'robin-bean',?,?,?,'active',0,'[]')`).bind(previewCustomer, previewCustomer.toLowerCase(), 'robin@fixture.invalid').run();

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:1440,height:900}, true);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const oldPanel = page.getByRole('heading', {name:'Customers',exact:true});
  const inDirectory = url => url.hash === directory;
  let visits = 0;
  const legacyPath = async () => {
    await page.goto(admin + '/?visit=' + ++visits + legacy);
    await oldPanel.waitFor();
    await page.locator('.consumer-customer').first().waitFor();
    assert.equal(await page.locator('.consumer-customer').count(),50);
    assert.equal(await page.getByText(phone,{exact:true}).count(),0);
    assert.equal(new URL(page.url()).hash,legacy);
  };

  await setSource('preview', 1);
  await legacyPath();
  for (const key of ['workspace','customers','sources.consumer']) await set(key,true);
  await setSource('preview',0);
  await legacyPath();
  await setSource('live',1);
  await legacyPath();
  await setSource('preview',1);

  // Normal tab navigation and a direct link both keep the consumer filter.
  await page.goto(admin + '/?nav=consumer#consumer');
  await page.locator('#consumerTabs').getByRole('button',{name:'Customers',exact:true}).click();
  await page.waitForURL(inDirectory);
  const customerLink = page.getByRole('link',{name:new RegExp(previewCustomer)});
  await customerLink.waitFor();
  assert.match(await customerLink.innerText(), /Consumer preview/);
  assert.equal(await page.getByText(phone,{exact:true}).count(),0);
  const beforeBookmark = await reads();
  await page.goto(admin + '/' + legacy);
  await page.waitForURL(inDirectory);
  await customerLink.waitFor();
  assert.deepEqual(await reads(),beforeBookmark,'opening a current directory bookmark uses local mode metadata');
  await set('sources.consumer',false);
  await legacyPath();
  await set('sources.consumer',true);

  const beforeLookup = await reads();
  assert.deepEqual(await (await request('consumer/contacts')).json(), {contacts:[],more:false});
  assert.deepEqual(await (await request('consumer/contacts?q=12')).json(), {contacts:[],more:false});
  assert.deepEqual(await reads(),beforeLookup);
  assert.equal((await fixture.request(admin, '/api/admin/consumer/contacts?q=robin')).status,401);
  const lookup = await (await request('consumer/contacts?q=01603456789')).json();
  assert.deepEqual(lookup,{contacts:[{name:previewCustomer,phone}],more:false});
  assert.deepEqual(await reads(),{overview:beforeLookup.overview,contacts:beforeLookup.contacts+1});
  assert.equal((await request('consumer/contacts?q=unavailable')).status,503);
  assert.equal((await reads()).overview,beforeLookup.overview,'the Admin never substitutes the recent overview for a failed lookup');

  const mobile = await openLocalBrowser(fixture,browser,{width:390,height:844},true,{hasTouch:true});
  const phonePage = await mobile.newPage();
  phonePage.setDefaultTimeout(10000);
  phonePage.on('pageerror', error => errors.push(error.message));
  const requests = [];
  phonePage.on('request',request => {
    const {pathname} = new URL(request.url());
    if (pathname.startsWith('/api/')) requests.push(pathname);
  });
  const beforeScreen = await reads();
  await phonePage.goto(admin + '/#consumer/contacts');
  await phonePage.getByRole('heading',{name:'Saved contact lookup',exact:true}).waitFor();
  assert.equal(new URL(phonePage.url()).hash,'#consumer/contacts');
  assert.deepEqual(await reads(),beforeScreen,'opening the lookup performs no storefront contact read. Browser requests: ' + requests.join(', '));
  assert.equal(await phonePage.locator('.consumer-customer').count(),0);
  const input = phonePage.getByRole('searchbox',{name:'Search saved contacts'});
  await input.fill('01603456789');
  await phonePage.getByText(phone,{exact:true}).waitFor();
  assert.equal(await phonePage.getByText(otherCustomer,{exact:true}).count(),0);
  await input.fill('fran');
  await phonePage.getByText(otherCustomer,{exact:true}).waitFor();
  assert.equal(await phonePage.getByText(phone,{exact:true}).count(),0);
  await input.clear();
  await phonePage.getByText('Enter at least two letters of a name or four phone digits.').waitFor();
  assert.equal(await phonePage.locator('.consumer-customer').count(),0);
  const sections = phonePage.getByLabel('Consumer section',{exact:true});
  assert.equal(await sections.inputValue(),'contacts');
  await sections.selectOption('customers');
  await phonePage.waitForURL(inDirectory);
  await phonePage.getByRole('link',{name:new RegExp(previewCustomer)}).waitFor();
  const mobileRow = phonePage.getByRole('link',{name:new RegExp(previewCustomer)});
  assert.equal(await mobileRow.locator('.crm-directory-activity').isVisible(),true);
  await db.batch(Array.from({length:31},(_,index)=>{
    const suffix=String(index).padStart(2,'0');
    const name=previewCustomer+' Branch '+suffix;
    return db.prepare(`INSERT INTO crm_profiles (source,generation,external_id,name,sort_name,status,order_count,orders_json)
      VALUES ('consumer',1,?,?,?,'active',0,'[]')`).bind('robin-branch-'+suffix,name,name.toLowerCase());
  }));
  const customerSearch=phonePage.getByRole('searchbox',{name:'Search customers'});
  await customerSearch.fill('robin bean');
  await phonePage.getByRole('button',{name:'Load more customers',exact:true}).click();
  const lastBranch=phonePage.getByRole('link',{name:/Robin Bean Branch 30/});
  await lastBranch.tap();
  await phonePage.getByRole('heading',{name:'Robin Bean Branch 30',exact:true}).waitFor();
  const releaseHashChange = await holdHashChange(phonePage, directory);
  await phonePage.getByRole('link',{name:/^‹\s+Directory$/}).tap();
  await customerSearch.waitFor();
  assert.equal(await customerSearch.inputValue(),'robin bean');
  await releaseHashChange();
  await lastBranch.waitFor();
  assert.equal(await customerSearch.inputValue(),'robin bean');
  assert.equal(await phonePage.locator('.crm-directory-list > li').count(),32);
  assert.equal(await lastBranch.evaluate(row=>row===document.activeElement),true);
  assert.equal(await phonePage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);

  const beforeDialog = await reads();
  const tools = phonePage.locator('summary').filter({hasText:'Directory tools'});
  await tools.click();
  await phonePage.getByRole('button',{name:'Find a saved consumer phone number'}).click();
  const dialog = phonePage.getByRole('dialog',{name:'Saved contact lookup',exact:true});
  await dialog.waitFor();
  const lookupBox=dialog.getByRole('searchbox',{name:'Search by name or phone'});
  assert.ok(await lookupBox.evaluate(control=>control===document.activeElement));
  await lookupBox.fill('123');
  await dialog.getByText(/Enter at least two/).waitFor();
  assert.deepEqual(await reads(),beforeDialog);
  await lookupBox.fill('01603456789');
  await dialog.getByText(phone,{exact:true}).waitFor();
  await lookupBox.fill('unavailable');
  await dialog.getByRole('button',{name:'Try again'}).waitFor();
  assert.equal(await dialog.getByText(phone,{exact:true}).count(),0);
  await lookupBox.fill('fran');
  await dialog.getByText(otherCustomer,{exact:true}).waitFor();
  assert.equal(new URL(phonePage.url()).hash,directory);
  assert.equal(await phonePage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await dialog.getByRole('button',{name:'Close contact lookup'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(await customerSearch.inputValue(),'robin bean');
  assert.equal(await phonePage.locator('.crm-directory-list > li').count(),32);
  assert.ok(await tools.evaluate(control=>control===document.activeElement));
  await phonePage.goto(admin + '/#consumer/contacts');
  await sections.waitFor();
  await sections.selectOption('overview');
  await phonePage.waitForURL(url => url.hash === '#consumer');
  await phonePage.getByRole('heading',{name:'Beta readiness'}).waitFor();
  assert.deepEqual(errors,[]);
  await mobile.close();
  await context.close();
});
