import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {test} from 'node:test';
import {chromium} from 'playwright';
import {admin, openLocalBrowser, startEditorFixture} from './editor-integration-fixture.mjs';

const business = 'account-history-billing';
const other = 'account-history-unrelated';
const branch = '20ea401b-2450-4a31-92d8-1ce833b203ad';
const run = 'published-customer-history';
const realm = '8125023';
const generation = 'live-history-fixture';
const accountPath = id => '/api/admin/crm/customers/' + encodeURIComponent(id) + '/account/ledger';
const ledger = accountPath('wholesale:' + business);
const history = ledger + '/history';

test('QuickBooks account history stays scoped and separate from the current ledger', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const call = (path, method = 'GET', body, cookie = fixture.cookie) => fixture.request(admin, path, method, body, cookie);
  const read = async response => {
    const payload = await response.json();
    assert.ok(response.ok, JSON.stringify(payload));
    return payload;
  };
  const feature = async (id, enabled = true) => read(await call('/api/admin/crm/features/' + id, 'PUT', {enabled}));
  const now = Date.now();
  const capturedAt = Date.UTC(2026,10,26,12);
  const reviewedAt = Date.UTC(2026,11,1,12);
  const profile = { business: 'Cedar Accounting Fixture', contact: 'Rory', email: 'cedar-orders@example.test', status: 'Active',
    address: '18 Fixture Lane', postcode: 'NR1 1AA', locations: [{id:branch,name:'Market café',address:'Test road',postcode:'NR2 1AA'}] };
  const save = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)");
  const confirm = db.prepare('INSERT INTO qb_history_links(realm,generation,local_id,remote_id,confirmed_at) VALUES(?,?,?,?,?)');
  await db.batch([
    save.bind(business,JSON.stringify(profile),now),save.bind(other,JSON.stringify({...profile,business:'Unrelated wholesale fixture'}),now),
    db.prepare("UPDATE crm_sources SET active_generation=1,generation=1,last_sync_at=?").bind(now),
    ...[['wholesale',business,profile.business],['wholesale',other,'Unrelated wholesale fixture'],['consumer','consumer-history','Consumer fixture']]
      .map(([source,id,name])=>db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json)
        VALUES(?,1,?,? ,?,'Active',0,'[]')`).bind(source,id,name,name.toLowerCase())),
    db.prepare("UPDATE quickbooks_connections SET status='connected',country='GB',currency='GBP',version=3,generation=?,realm_id=? WHERE environment='production'").bind(generation,realm),
    db.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('production',?,'{}',7,?)").bind(realm,now),
    confirm.bind(realm,generation,business,'812',capturedAt-1000),confirm.bind(realm,generation,other,'817',capturedAt-1000),
    db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,checked,published_at)
      VALUES(?,?,?,3,7,'2022-01-01','2025-12-31',?,'published',1,?)`).bind(run,realm,generation,capturedAt,reviewedAt),
    db.prepare('UPDATE qb_history_settings SET active_run=?,insights=1,customers=0 WHERE id=1').bind(run),
    db.prepare(`INSERT INTO quickbooks_product_items(environment,realm_id,product_key,item_id,name,created_at)
      VALUES('production',?,'cedar-fixture:kilo','63','Cedar Espresso 1 kg',?)`).bind(realm,now),
  ]);
  const issued = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES('NEW-OWNED-INVOICE','WS-01234567890ABCDE01234567890ABCDE',?,'website-current',?,?, 'Reviewer') RETURNING seq`)
    .bind(business,JSON.stringify({invoiceDate:'2026-12-01',dueDate:'2026-12-30',totals:{grossPence:6543}}),now).first('seq');
  await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,
    payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES('production',?,'Fixture','',?,'existing-link','hash','{}','hash','hash','fixture','{}','[]',?,7,'linked','501',?,?)`)
    .bind(realm,issued,generation,now,now).run();
  await db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date)
    SELECT id,'part-paid',1234,5309,?,?,'2026-12-30' FROM quickbooks_exports WHERE request_id='existing-link'`).bind(now,now).run();

  const doc = (kind, id, day, number, net, gross, balance, options = {}) => db.prepare(`INSERT INTO qb_history_docs
    (run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(run,kind,id,day,options.remote || '812',number,net,gross,balance,options.issue || '',
    JSON.stringify(options.lines || []),options.owner ?? business);
  await db.batch([
    doc('Invoice','101','2025-12-18','HIST-OWNED',6000,7200,3400,{lines:[{item:'63',qty:2,net:6000}]}),
    doc('Invoice','102','2025-12-17','HIST-BALANCE-MISSING',500,600,null),
    doc('SalesReceipt','103','2025-12-16','HIST-RECEIPT',500,600,null),
    doc('CreditMemo','104','2025-12-15','HIST-CREDIT',-1000,-1200,null),
    doc('RefundReceipt','105','2025-12-14','HIST-REFUND',-100,-120,null),
    doc('Invoice','501','2025-12-19','DUPLICATE-OF-WEBSITE',6543,6543,1234),
    doc('Invoice','910','2025-12-20','OTHER-CUSTOMER-PRIVATE',800,960,512,{remote:'817',owner:other}),
    doc('Invoice','911','2025-12-21','WRONG-APPROVED-OWNER',800,960,512,{remote:'812',owner:other}),
    doc('Invoice','912','2025-12-22','UNKNOWN-REFERENCE',800,960,512,{remote:'999',owner:''}),
    doc('Invoice','913','2025-12-23','NEEDS-REVIEW',800,960,512,{issue:'Currency is not confirmed as GBP'}),
    doc('Invoice','914','2026-01-02','OUTSIDE-REVIEWED-DATES',800,960,512),
    ...Array.from({length:25},(_,ix)=>doc('SalesReceipt',String(200+ix),'2024-04-12','HIST-PAGE-'+ix,10,12,null)),
  ]);

  for (const key of ['workspace','customers','sources.consumer','sources.wholesale','account.billing']) await feature(key);
  assert.equal((await call(history)).status,409);
  await feature('account.ledger');
  assert.deepEqual(await read(await call(history)),{history:null},'Insights publishing cannot enable Customer history');
  await db.prepare('UPDATE qb_history_settings SET customers=1 WHERE id=1').run();
  assert.equal((await call(history,'GET',undefined,'')).status,401);
  assert.equal((await call(history+'?branch='+branch)).status,404);
  assert.equal((await call(history+'?branch=another-business')).status,400);
  assert.equal((await call(accountPath('consumer:consumer-history')+'/history')).status,404);
  assert.equal((await call(history+'?before=%2f')).status,400);
  assert.equal((await call(history+'?account='+other)).status,400);

  const originalLedger = await read(await call(ledger));
  assert.equal(originalLedger.balance.balancePence,1234);
  assert.deepEqual(originalLedger.invoices.map(row=>row.number),['NEW-OWNED-INVOICE']);
  const {history: first} = await read(await call(history));
  assert.deepEqual([first.from,first.to,first.capturedAt,first.reviewedAt],['2022-01-01','2025-12-31',capturedAt,reviewedAt]);
  assert.deepEqual(first.summary,{salesCount:28,creditCount:2,invoiceCount:2,knownBalanceCount:1,
    salesNet:7250,salesGross:8700,creditsNet:-1100,creditsGross:-1320,recordedBalance:3400});
  assert.deepEqual(first.items,[{name:'Cedar Espresso 1 kg',documents:1}]);
  assert.equal(first.documents.length,25);
  assert.ok(first.next);
  const {history: tail} = await read(await call(history+'?before='+encodeURIComponent(first.next)));
  assert.equal(tail.documents.length,5);
  assert.equal(tail.next,null);
  const all = [...first.documents,...tail.documents];
  const numbers = all.map(row=>row.number);
  assert.equal(new Set(numbers).size,30);
  assert.deepEqual(numbers.slice(0,5),['HIST-OWNED','HIST-BALANCE-MISSING','HIST-RECEIPT','HIST-CREDIT','HIST-REFUND']);
  assert.ok(numbers.slice(5).every(number=>number.startsWith('HIST-PAGE-')));
  assert.equal(all[1].balance,null);
  assert.equal(all[3].gross,-1200);
  assert.ok(all.every(row=>!Object.hasOwn(row,'ref')));
  assert.deepEqual((await read(await call(accountPath('wholesale:'+other)+'/history'))).history.documents.map(row=>row.number),['OTHER-CUSTOMER-PRIVATE']);
  assert.deepEqual(await read(await call(ledger)),originalLedger,'history has no effect on the issued ledger');

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  const context = await openLocalBrowser(fixture,browser,{width:390,height:844},true,{hasTouch:true});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(admin+'/#crm/customers/'+encodeURIComponent('wholesale:'+business)+'?tab=billing');
  await page.getByRole('link',{name:'Open billing in Payment Hub'}).click();
  await page.waitForURL(url=>url.hash.startsWith('#payment-hub/invoices?tool=account&'));
  const panel = page.locator('.ac-quickbooks-history');
  await panel.getByRole('heading',{name:'QuickBooks history'}).waitFor();
  assert.match(await panel.innerText(),/1 of 2 invoices have a recorded balance/);
  assert.match(await panel.innerText(),/Balances as at 26 Nov 2026/);
  assert.match(await panel.innerText(),/Snapshot reviewed 1 Dec 2026/);
  assert.match(await panel.innerText(),/£34\.00/);
  assert.match(await panel.innerText(),/Cedar Espresso 1 kg/);
  await panel.locator('summary').click();
  await panel.getByText('Credit note HIST-CREDIT',{exact:true}).waitFor();
  await panel.getByRole('button',{name:'Load earlier documents'}).click();
  await panel.getByText('Sales receipt HIST-PAGE-0',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.getByLabel('Location',{exact:true}).selectOption(branch);
  await page.getByRole('heading',{name:'Billing ledger',exact:true}).waitFor();
  assert.equal(await panel.count(),0);
  await context.close();

  await db.prepare("UPDATE quickbooks_connections SET version=version+1 WHERE environment='production'").run();
  assert.deepEqual(await read(await call(history)),{history:null},'a connection change makes a published snapshot unavailable');
  await db.prepare("UPDATE quickbooks_connections SET version=3 WHERE environment='production'").run();
  await db.prepare('UPDATE qb_history_settings SET customers=0 WHERE id=1').run();
  assert.deepEqual(await read(await call(history+'?before='+encodeURIComponent(first.next))),{history:null});
});

test('Payment Hub account invoice filtering preserves the focus the operator owns when a response arrives', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const data = {business:'Billing focus fixture',status:'Active',contact:'Casey',email:'billing-focus@example.test',
    address:'10 Fixture Road',postcode:'NR1 1AA',locations:[{id:branch,name:'Market café',address:'Test road',postcode:'NR2 1AA'}]};
  await db.batch([
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)").bind(business,JSON.stringify(data),Date.now()),
    db.prepare("UPDATE crm_sources SET active_generation=1,generation=1 WHERE id='wholesale'"),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('wholesale',1,?,?,?,'Active',0,'[]')")
      .bind(business,data.business,data.business.toLowerCase()),
  ]);
  for (const key of ['workspace','customers','sources.wholesale','account.billing','account.ledger']) {
    const res = await fixture.request(admin,'/api/admin/crm/features/'+key,'PUT',{enabled:true},fixture.cookie);
    assert.ok(res.ok,key);
  }
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  for (const width of [390,1440]) await t.test(String(width)+'px',{timeout:15_000},async () => {
    const context = await openLocalBrowser(fixture,browser,{width,height:844},true,{hasTouch:width===390});
    const pending = [];
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      for (const status of ['outstanding','overdue','review']) {
        let reached,unblock;
        const waiting = new Promise(resolve=>{reached=resolve;}), gate = new Promise(resolve=>{unblock=resolve;});
        pending.push({waiting,unblock});
        await page.route(url=>url.pathname.endsWith('/account/ledger') && url.searchParams.get('status')===status,async route=>{
          reached();
          await gate;
          if (status==='review') await route.fulfill({status:503,json:{error:'Fixture billing temporarily unavailable'}});
          else await route.fallback();
        });
      }
      await page.goto(admin+'/#payment-hub/invoices?'+new URLSearchParams({tool:'account',customer:business,branch:'all'}));
      const filter = page.getByLabel('Invoice status',{exact:true});
      const location = page.getByLabel('Location',{exact:true});
      await filter.waitFor();
      const focusResults = [];
      for (const [index,selection,move] of [[0,'outstanding',false],[1,'overdue',true],[2,'review',true]]) {
        await filter.focus();
        const previous = await filter.elementHandle();
        await filter.selectOption(selection);
        await pending[index].waiting;
        if (move) await location.focus();
        pending[index].unblock();
        await page.waitForFunction(el=>!el.isConnected,previous);
        assert.equal(await filter.inputValue(),selection==='review'?'overdue':selection);
        focusResults.push(await (move?location:filter).evaluate(n=>document.activeElement===n));
        if (index === 1 && process.env.CRM_INVOICE_FOCUS_PROOF) {
          const directory = process.env.CRM_INVOICE_FOCUS_PROOF;
          await mkdir(directory,{recursive:true});
          await page.screenshot({path:directory+'/'+width+'.png',animations:'disabled'});
        }
      }
      assert.deepEqual(focusResults,[true,true,true],
        'the filter retains its own focus, never reclaims Location after success or a failed filter');
    } finally {
      for (const held of pending) held.unblock();
      await context.close();
    }
  });
});
