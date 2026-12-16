import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const realm = '1234567890';
const account = '9e743597-a14b-4999-825a-f24fbc4e5601';
const scope = `env=production&realmId=${realm}`;
const endpoint = '/api/admin/wholesale/quickbooks/receipts';
const route = `${admin}/#payment-hub/payments`;

async function seed(db) {
  const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
  const receipt = (id, customer, reference, pence) => db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,
    connection_generation,connection_version,customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,
    reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES('production',?,?,'fixture',1,?,'Maple & Rye',?,?,'GBP',?,?,'cash','available','',1,?,?,?,?,'fixture')`)
    .bind(realm, id, customer, reference, day, pence, pence, now, now, now, `payment-${id}`);
  await db.batch([
    db.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation='fixture',company_name='Fixture Live',status='connected',
      country='GB',currency='GBP',version=1 WHERE environment='production'`).bind(realm),
    db.prepare("UPDATE quickbooks_settings SET active_environment='production'"),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,
      covered_from,covered_through,last_success_at) VALUES('production',?,'fixture',1,'cdc',?,?,?,?)`).bind(realm, now, day, now, now),
    db.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)`)
      .bind(account, JSON.stringify({ business:'Maple & Rye', status:'Active' }), now),
    db.prepare(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
      VALUES('production',?,?,1,?)`).bind(realm, JSON.stringify({ customerLinks:{ [account]:'23' } }), now),
    receipt('72','23','',42300),
    receipt('73','23','10418',5000),
    receipt('74','23','10418 / 10421 / 10422',42300),
    receipt('75','23','10418',12000),
    receipt('76','90','10418',10800),
    receipt('77','23','10421',15144),
    receipt('78','23','',10000),
    receipt('79','23','10500',10000),
  ]);
  const invoice = async (number, pence, remoteId) => {
    const orderId = `WS-${remoteId.padStart(32, '0')}`;
    const invoiceId = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,?,?,?,?,'Fixture') RETURNING seq`).bind(number, orderId, account, remoteId, '{}', now).first('seq');
    const exportId = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,
      fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES('production',?,'Fixture','',?,?,'fixture',?,'fixture','fixture','fixture','{}','[]','fixture',1,'linked',?,?,?) RETURNING id`)
      .bind(realm, invoiceId, remoteId, JSON.stringify({ DocNumber:number, CustomerRef:{ value:'23' } }), remoteId, now, now).first('id');
    await db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date,sync_token)
      VALUES(?,'unpaid',?,0,?,?,?,'1')`).bind(exportId, pence, now, now, day).run();
    return { invoiceId, exportId };
  };
  const first = await invoice('10418',10800,'801');
  await invoice('10421',15144,'802');
  await invoice('10422',16356,'803');
  await db.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
    amount_pence,requested_pence,status,allocation_baseline,created_at,updated_at,updated_by)
    VALUES('hold','production',?,'77',? ,?,'23','GBP',1000,1000,'reserved','[]',?,?,'Fixture')`)
    .bind(realm, 'WS-00000000000000000000000000000099', account, now, now).run();
  return { first, invoice, now };
}

test('receipt detail reviews allocations on phone and desktop without writing', {timeout:60_000}, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const { first, invoice, now } = await seed(db);
  async function get(id) {
    const response = await fixture.request(admin, `${endpoint}/${id}?${scope}`, 'GET', undefined, fixture.cookie);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).receipt;
  }

  const amount = (await get('72')).allocationSuggestion;
  assert.equal(amount.method, 'amount');
  assert.deepEqual(amount.lines.map(line => [line.number,line.applyPence]), [['10418',10800],['10421',15144],['10422',16356]]);
  const partial = (await get('73')).allocationSuggestion;
  assert.deepEqual([partial.method,partial.lines[0].applyPence,partial.lines[0].outstandingPence,partial.remainingPence],
    ['reference',5000,10800,0]);
  const split = await get('74');
  assert.equal(split.allocationSuggestion.method, 'reference');
  assert.equal(split.splitCandidates.length, 3);
  assert.equal((await get('75')).allocationSuggestion.remainingPence, 1200);
  assert.equal((await get('76')).allocationSuggestion, undefined);
  const held = await get('77');
  assert.equal(held.reservedPence, 1000);
  assert.equal(held.allocationSuggestion.lines[0].applyPence, 14144);

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  for (const [name, viewport] of Object.entries({ phone:{width:390,height:844}, desktop:{width:1440,height:960} })) {
    const context = await openLocalBrowser(fixture, browser, viewport, true, {hasTouch:name === 'phone'});
    t.after(() => context.close());
    const page = await context.newPage();
    const writes = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (request.method() !== 'GET' && request.url().includes(endpoint)) writes.push(request.url());
    });
    await page.goto(`${route}?payment=72&${scope}`);
    const suggestion = page.getByRole('region', {name:'Allocation suggestion'});
    await suggestion.getByText('No invoice reference.', {exact:false}).waitFor();
    await suggestion.getByText('This could be a prepayment', {exact:false}).waitFor();
    assert.equal(await suggestion.getByRole('link').count(), 3);
    assert.equal(await suggestion.getByRole('button', {name:/apply/i}).count(), 0);
    assert.match(await suggestion.getByRole('link', {name:'Invoice 10418'}).getAttribute('href'), new RegExp(`invoice=${first.invoiceId}`));
    await suggestion.getByText('£151.44', {exact:true}).first().waitFor();
    if (process.env.ALLOCATION_ARTIFACTS) {
      await suggestion.screenshot({path:join(process.env.ALLOCATION_ARTIFACTS,`shadow-${name}.png`)});
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-hide-figures',''));
    assert.equal(await suggestion.getByText('£151.44', {exact:true}).first().isVisible(), false);
    await page.evaluate(() => document.documentElement.removeAttribute('data-hide-figures'));

    await page.goto(`${route}?payment=74&${scope}`);
    await suggestion.getByText('Exact invoice references for the verified QuickBooks customer.', {exact:false}).waitFor();
    const splitButton = page.getByRole('button', {name:'Preview split'});
    await splitButton.waitFor();
    await page.getByText('Check a remittance').click();
    assert.equal(await splitButton.isVisible(), false);
    await page.getByText('Check a remittance').click();
    await splitButton.waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
  }

  await invoice('10424',42300,'804');
  assert.deepEqual((await get('72')).allocationSuggestion, {status:'review',reason:'multiple-matches'});
  await db.prepare('UPDATE quickbooks_observations SET observed_at=? WHERE export_id=?')
    .bind(now - 2 * 86400000, first.exportId).run();
  assert.deepEqual((await get('73')).allocationSuggestion, {status:'review',reason:'balance-unverified'});
  await db.prepare(`INSERT INTO qb_payment_evidence_holds(environment,realm_id,payment_id,customer_id,active,version,changed_at,changed_by)
    VALUES('production',?,'75','23',1,1,?,'Fixture')`).bind(realm, now).run();
  assert.equal((await get('75')).allocationSuggestion, undefined);
  await db.prepare("DELETE FROM qb_payment_reservation_audit WHERE reservation_id='hold'").run();
  assert.equal((await get('77')).allocationSuggestion, undefined);

  await db.prepare('UPDATE quickbooks_observations SET observed_at=? WHERE export_id=?').bind(now, first.exportId).run();
  await invoice('10500',10000,'805');
  assert.equal((await get('78')).allocationSuggestion.method,'amount');
  const placeholderOrder = 'WS-00000000000000000000000000000098';
  await db.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
    txn_date,total_pence,order_total_pence,actor,created_at) VALUES(?,?,'production',?,?,'No invoice required','2026-12-11',0,0,'Fixture',?)`)
    .bind(placeholderOrder,account,realm,`none:${placeholderOrder}`,now).run();
  assert.equal((await get('78')).allocationSuggestion.method,'amount');
  await db.prepare("UPDATE wholesale_invoiced_elsewhere SET remote_id='806',doc_number='10501',total_pence=10000 WHERE order_id=?")
    .bind(placeholderOrder).run();
  assert.deepEqual((await get('78')).allocationSuggestion,{status:'review',reason:'balance-unverified'});
  await db.prepare('DELETE FROM wholesale_invoiced_elsewhere WHERE order_id=?').bind(placeholderOrder).run();
  await db.batch([
    db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,published_at)
      VALUES('fixture-history',?,'fixture',1,1,'2024-01-01','2026-12-12',?,'published',?)`).bind(realm, now, now),
    db.prepare("UPDATE qb_history_settings SET active_run='fixture-history'"),
    db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,gross,balance,issue,lines,approved_owner)
      VALUES('fixture-history','Invoice','805','2026-12-11','23','10500',10000,10000,'','[]',?)`).bind(account),
  ]);
  assert.equal((await get('78')).allocationSuggestion.method,'amount');
  assert.equal((await get('79')).allocationSuggestion.method,'reference');
  await db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,gross,balance,issue,lines,approved_owner)
    VALUES('fixture-history','Invoice','555','2026-12-11','23','10500',10000,10000,'','[]',?)`).bind(account).run();
  assert.deepEqual((await get('78')).allocationSuggestion,{status:'review',reason:'multiple-matches'});
  assert.deepEqual((await get('79')).allocationSuggestion,{status:'review',reason:'duplicate-reference'});
  await db.prepare("UPDATE qb_history_docs SET balance=0 WHERE run_id='fixture-history' AND remote_id='555'").run();
  assert.equal((await get('78')).allocationSuggestion.method,'amount');
  assert.deepEqual((await get('79')).allocationSuggestion,{status:'review',reason:'duplicate-reference'});
});

test('remittance preview checks the current receipt and fresh invoice evidence without applying or uploading files', {timeout:60_000}, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const { first, now } = await seed(db);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:360, height:800 }, true, {hasTouch:true});
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const requests = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes(endpoint)) requests.push(request);
  });
  await page.goto(`${route}?payment=72&${scope}`);
  await page.getByText('Check a remittance').click();
  const panel = page.locator('[data-remittance]');
  const editor = panel.locator('textarea');
  const button = panel.getByRole('button', {name:'Check amounts'});
  const result = panel.locator('[data-remittance-result]');
  for (const malformed of ['10418, £10.001', '10418, -50', '10418, €50', '10418, £10.00\n10418, £5.00', '10418,20,001', '10418, £20\nnoise']) {
    await editor.fill(malformed);
    await button.click();
    await result.getByText(/Line [12]/).waitFor();
  }
  assert.equal(requests.length, 0);
  await editor.fill('Invoice #10418 £10.01\n10421\tGBP 35.50');
  await button.click();
  await result.getByText('Remittance draft').waitFor();
  assert.match(await result.innerText(), /£97.99 still due/);
  assert.match(await result.innerText(), /£377.49/);
  assert.equal(await result.getByRole('button').count(), 0);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(new URL(request.url()).pathname, `${endpoint}/72/remittance-preview`);
  const body = request.postDataJSON();
  assert.deepEqual(body, {version:body.version, accountId:account, availablePence:42300,
    lines:[{number:'10418',applyPence:1001},{number:'10421',applyPence:3550}]});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => document.documentElement.setAttribute('data-hide-figures', ''));
  assert.equal(await panel.isVisible(), false);
  await page.evaluate(() => document.documentElement.removeAttribute('data-hide-figures'));
  await editor.fill('10418,50.00');
  assert.equal(await result.innerText(), '');
  await panel.locator('[data-remittance-file]').setInputFiles({
    name:'test.csv', mimeType:'text/csv', buffer:Buffer.from('Invoice,Amount\r\n"10418","100.02"\r\n10421,40.05'),
  });
  await page.waitForFunction(() => document.querySelector('[data-remittance-lines]').value.includes('40.05'));
  await button.click();
  await result.getByText('£140.07').waitFor();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].postDataJSON().lines[1].applyPence, 4005);
  assert.deepEqual(errors, []);

  const preview = (changes = {}, payment = 72) => fixture.request(admin, `${endpoint}/${payment}/remittance-preview?${scope}`, 'POST', {...body, ...changes}, fixture.cookie);
  assert.equal((await preview({lines:[]})).status, 400);
  assert.equal((await preview({version:body.version + 1})).status, 409);
  assert.equal((await preview({accountId:'someone-else'})).status, 409);
  assert.equal((await preview({availablePence:50000})).status, 409);
  assert.equal((await preview({availablePence:10800}, 76)).status, 409);
  const held = await preview({availablePence:14144,lines:[{number:'10421',applyPence:15144}]}, 77);
  assert.deepEqual(await held.json(), {status:'review',reason:'remittance-over-funds'});
  await db.prepare('UPDATE quickbooks_observations SET observed_at=? WHERE export_id=?').bind(now - 2 * 86400000, first.exportId).run();
  assert.deepEqual(await (await preview()).json(), {status:'review',reason:'balance-unverified'});
  await db.prepare('UPDATE qb_payment_sync SET covered_through=?').bind(now - 5 * 86400000).run();
  assert.equal((await preview()).status, 409);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM qb_payment_allocations').first('n'), 0);
});
