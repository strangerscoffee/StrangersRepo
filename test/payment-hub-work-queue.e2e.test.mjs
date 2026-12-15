import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const hub = admin + '/#payment-hub';
const realm = '1234567890';
const customer = '9e743597-a14b-4999-825a-f24fbc4e5601';
const paidNumber = 'DEMO-10234';
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const day = new Intl.DateTimeFormat('en-CA', { dateStyle:'short', timeZone:'Europe/London' }).format(new Date());

function invoice(db, number, orderId, dueDate, paid, now) {
  const address = { name:'Maple & Rye', address:'10 Fixture Lane', postcode:'NR1 1AA', vatNumber:'' };
  const data = { orderId, customerId:customer, orderReference:number, invoiceDate:day, supplyDate:day, dueDate,
    billTo:address, seller:{ ...address, legalName:'Strangers Coffee' }, paymentTerms:{ id:'net-30', label:'30 days', note:'' },
    paymentInstructions:'', totals:{ grossPence:2544, netPence:2544, vatPence:0 }, lines:[], vatBreakdown:[], priceBasis:'inclusive' };
  return db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid)
    VALUES(?,?,?,?,?,?,'Fixture Admin',?)`).bind(number,orderId,customer,number,JSON.stringify(data),now,paid);
}

async function seedQueue(fixture) {
  const db = await fixture.runtime.getD1Database('DB'), now = Date.now();
  await db.batch([
    db.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation='fixture-live',company_name='Example UK Company',status='connected',
      country='GB',currency='GBP',version=1 WHERE environment='production'`).bind(realm),
    db.prepare("UPDATE quickbooks_settings SET active_environment='production'"),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,
      covered_from,covered_through,last_success_at,next_at) VALUES('production',?,'fixture-live',1,'cdc',?,?,?,?,?)`)
      .bind(realm,now,day,now,now,now+600_000),
    db.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)`)
      .bind(customer,JSON.stringify({ business:'Maple & Rye', status:'Active' }),now),
    invoice(db,paidNumber,'WS-' + '1'.repeat(32),day,1,now),
  ]);
  return db;
}

test('Today shows a padded empty queue, prioritises matches and retains work and coverage states', { timeout:90_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedQueue(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());

  for (const [width, scheme] of [[320,'dark'],[390,'light'],[1440,'dark']]) {
    const context = await openLocalBrowser(fixture,browser,{ width, height:844 },true,{ hasTouch:width < 500 });
    try {
      const page = await context.newPage();
      await page.emulateMedia({ colorScheme:scheme });
      const queue = page.getByRole('region', { name:'Work queue' });
      const statuses = queue.getByRole('status');
      await page.goto(hub);
      await statuses.getByText('Nothing needs attention today.', { exact:true }).waitFor();
      assert.equal(await statuses.count(), 1);
      assert.equal(await queue.getByRole('heading', { level:4 }).count(), 0);
      assert.equal(await page.getByRole('heading', { name:'Selected record' }).count(), 0);
      await page.getByText('Queue totals', { exact:true }).click();
      assert.equal(await page.locator('#iwToday .stat').filter({ hasText:'Needs review' }).locator('.v .ph-private-value').innerText(), '0');
      await queue.getByText('Find work', { exact:true }).click();
      const dimensions = await queue.evaluate(panel => {
        const message = panel.querySelector('[role="status"]');
        const filters = [...panel.querySelectorAll('.ph-filters button')];
        return {
          inset:parseFloat(getComputedStyle(message).paddingInlineStart),
          rowCount:new Set(filters.map(button => button.offsetTop)).size,
          minHeight:Math.min(...filters.map(button => button.offsetHeight)),
          fits:document.documentElement.scrollWidth <= window.innerWidth,
        };
      });
      assert.ok(dimensions.inset >= 12);
      assert.equal(dimensions.rowCount, width < 500 ? 2 : 1);
      assert.ok(dimensions.minHeight >= (width < 500 ? 44 : 40));
      assert.equal(dimensions.fits, true);

      if (width === 320) {
        for (const [label, message] of [['Exceptions','No billing or payment exceptions in this queue.'],
          ['Overdue','No overdue invoices in this queue.'],['Ready to invoice','No eligible dispatches this month.']]) {
          const filter = queue.getByRole('button', { name:label, exact:true });
          await filter.press('Enter');
          await statuses.getByText(message, { exact:true }).waitFor();
          assert.equal(await filter.getAttribute('aria-pressed'), 'true');
          assert.equal(await filter.evaluate(button => button === document.activeElement), true);
        }
        await queue.getByRole('button', { name:'All', exact:true }).press('Enter');
        await statuses.getByText('Nothing needs attention today.', { exact:true }).waitFor();
      }

      await page.goto(hub + `?q=${paidNumber}`);
      await queue.getByRole('button', { name:new RegExp(paidNumber) }).waitFor();
      assert.deepEqual(await queue.getByRole('heading', { level:4 }).allTextContents(), ['Matching invoices']);
      if (width === 1440) await page.getByRole('heading', { name:'Selected record' }).waitFor();
      await page.goto(hub + '?q=none-found');
      await statuses.getByText('No matches in this work queue.', { exact:true }).waitFor();
      assert.equal(await queue.getByRole('heading', { level:4 }).count(), 0);
      assert.equal(await page.getByRole('heading', { name:'Selected record' }).count(), 0);
    } finally { await context.close(); }
  }

  const now = Date.now(), overdueNumber = 'DEMO-OVERDUE', readyReference = 'DEMO-DISPATCH';
  const readyOrder = { customerId:customer, business:'Maple & Rye', status:'Dispatched', preview:false, reference:readyReference,
    createdAt:now-90_000, dispatchedAt:now, totalPence:2544 };
  await db.batch([
    invoice(db,overdueNumber,'WS-' + '2'.repeat(32),'2000-01-01',0,now),
    db.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)`)
      .bind('WS-'+'3'.repeat(32),JSON.stringify(readyOrder),now),
  ]);
  const context = await openLocalBrowser(fixture,browser,{ width:390,height:844 },true,{ hasTouch:true });
  const page = await context.newPage();
  const queue = page.getByRole('region', { name:'Work queue' });
  await page.goto(hub);
  await queue.getByRole('button', { name:new RegExp(readyReference) }).waitFor();
  await queue.getByRole('button', { name:new RegExp(overdueNumber) }).waitFor();
  assert.deepEqual(await queue.getByRole('heading', { level:4 }).allTextContents(), ['Overdue','Ready to invoice']);

  await db.prepare("UPDATE qb_payment_sync SET phase='snapshot' WHERE environment='production'").run();
  await page.reload();
  await queue.getByText('QuickBooks receipt coverage needs another check.', { exact:true }).waitFor();
  await queue.getByRole('button', { name:new RegExp(readyReference) }).waitFor();
  const reviewStat = page.locator('#iwToday .stat').filter({ hasText:'Needs review' });
  await page.getByText('Queue totals', { exact:true }).click();
  assert.equal(await reviewStat.locator('.v [aria-hidden="true"]').innerText(), '—');
  assert.equal(await reviewStat.locator('.v .sc-sr-only').textContent(), 'Unconfirmed');
  await db.prepare("UPDATE qb_payment_sync SET phase='cdc' WHERE environment='production'").run();

  await page.route(`**${receiptPath}?**`, route => route.fulfill({ status:503, json:{ message:'Fixture receipt read unavailable' } }));
  await page.goto(hub + `?q=${paidNumber}`);
  await queue.getByRole('button', { name:new RegExp(paidNumber) }).waitFor();
  await queue.getByText('The QuickBooks receipt queue is unavailable.', { exact:true }).waitFor();
  await page.getByText('Queue totals', { exact:true }).click();
  assert.deepEqual(await queue.getByRole('heading', { level:4 }).allTextContents(), ['Matching invoices']);
  await page.goto(hub + '?q=none-found');
  await queue.getByText('No matches in the available records.', { exact:true }).waitFor();
  await queue.getByText('The QuickBooks receipt queue is unavailable.', { exact:true }).waitFor();
  await page.getByText('Queue totals', { exact:true }).click();
  assert.equal(await reviewStat.locator('.v [aria-hidden="true"]').innerText(), '—');
});

test('Today switches safely between a receipt and an invoice with the same record ID', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedQueue(fixture), now = Date.now();
  await db.batch([
    invoice(db, 'DEMO-OVERDUE', 'WS-' + '6'.repeat(32), '2000-01-01', 0, now),
    db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      VALUES('production',?,'2','fixture-live',1,'90','Fixture Coffee','BANK-2',?,'GBP',9000,9000,'cash','available','',0,?,?,?,'today-selection','fixture')`)
      .bind(realm, day, now, now, now),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  const queue = page.getByRole('region', { name:'Work queue' });
  const receipt = queue.getByRole('button', { name:/BANK-2/ });
  const overdue = queue.getByRole('button', { name:/DEMO-OVERDUE/ });
  const pane = page.locator('.ph-today-selection');
  const title = pane.locator('#phDetailTitle');
  const review = pane.getByRole('button', { name:'Review match', exact:true });
  await page.goto(hub);
  await review.waitFor();
  assert.equal(await receipt.getAttribute('aria-current'), 'true');
  const { promise:reading, resolve:started } = Promise.withResolvers();
  const { promise:held, resolve:release } = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/admin/wholesale/invoices/2', async route => {
    started();
    await held;
    return route.fulfill({ status:503, json:{ message:'Fixture invoice read failed' } });
  });
  try {
    await overdue.press('Enter');
    await reading;
    assert.equal(await review.count(), 0);
    assert.equal(await title.innerText(), 'Loading record…');
    assert.equal(await pane.getAttribute('aria-busy'), 'true');
    assert.equal(await receipt.getAttribute('aria-current'), null);
    assert.equal(await overdue.getAttribute('aria-current'), 'true');
    await queue.getByText('Find work', { exact:true }).click();
    const search = page.getByRole('searchbox', { name:'Search Payment Hub' });
    await search.focus();
    release();
    await pane.getByText('Fixture invoice read failed', { exact:true }).waitFor();
    assert.equal(await title.innerText(), 'Record unavailable');
    assert.equal(await pane.getAttribute('aria-busy'), null);
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    assert.equal(await review.count(), 0);

    await receipt.press('Enter');
    await review.waitFor();
    await pane.getByRole('region', { name:'BANK-2', exact:true }).getByRole('heading', { name:'Fixture Coffee', exact:true }).waitFor();
    assert.equal(await receipt.getAttribute('aria-current'), 'true');
    assert.equal(await overdue.getAttribute('aria-current'), null);
  } finally {
    release();
  }
});

test('Order details show current billing cadence and resolve stale Today rows before offering issue', { timeout:90_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedQueue(fixture), now = Date.now();
  const first = 'WS-' + '4'.repeat(32), second = 'WS-' + '5'.repeat(32), third = 'WS-' + '6'.repeat(32);
  const order = (id, reference) => db.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)`)
    .bind(id, JSON.stringify({ customerId:customer, business:'Maple & Rye', status:'Dispatched', preview:false,
      reference, createdAt:now-90_000, dispatchedAt:now-60_000, totalPence:2544,
      lines:[{ title:'Fixture coffee', packLabel:'1 kg', grindLabel:'Beans', quantity:1, price:2544 }] }), now);
  await db.batch([order(first, 'DEMO-CANCEL-RACE'), order(second, 'DEMO-ISSUE-RACE'), order(third, 'DEMO-REMAINING')]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture,browser,{ width:1280, height:900 },true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(hub);
  const queue = page.getByRole('region', { name:'Work queue' });
  const firstButton = queue.getByRole('button', { name:/DEMO-CANCEL-RACE/ });
  await firstButton.waitFor();
  await db.batch([
    db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.status','Cancelled'), version=version+1 WHERE id=?").bind(first),
    invoice(db, 'DEMO-ISSUED-FIRST', second, day, 0, now),
  ]);
  const selection = page.locator('.ph-today-selection');
  await firstButton.click();
  await selection.getByText('This order was cancelled.', { exact:true }).waitFor();
  assert.equal(await selection.getByRole('button', { name:/Issue .*invoice|Issue invoice/ }).count(), 0);
  await queue.getByRole('button', { name:/DEMO-ISSUE-RACE/ }).click();
  await selection.getByText('DEMO-ISSUED-FIRST', { exact:true }).first().waitFor();
  assert.equal(await selection.getByRole('button', { name:'Issue invoice', exact:true }).count(), 0);

  let release, started;
  const waiting = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  const routePattern = '**/api/admin/wholesale/orders/' + first + '/invoice';
  await page.route(routePattern, async route => {
    const response = await fixture.request(admin, '/api/admin/wholesale/orders/' + first + '/invoice', 'GET', undefined, fixture.cookie);
    const json = await response.json();
    started();
    await waiting;
    await route.fulfill({ status: response.status, json });
  }, { times:1 });
  try {
    await firstButton.click();
    await requested;
    await queue.getByRole('button', { name:/DEMO-REMAINING/ }).click();
    await selection.getByRole('button', { name:'Create invoice', exact:true }).waitFor();
    const read = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === first);
    release();
    await read;
    await selection.getByText(/Order DEMO-REMAINING/).first().waitFor();
    assert.equal(await selection.getByText('This order was cancelled.', { exact:true }).count(), 0);
  } finally { release(); }

  const schedule = await fixture.request(admin, '/api/admin/wholesale/invoicing/accounts/' + customer + '/schedule',
    'PUT', { ifVersion:0, cadence:'monthly' }, fixture.cookie);
  assert.equal(schedule.status, 200, await schedule.text());
  await page.goto(hub + '/invoices?order=' + third);
  const detail = page.locator('#iwRegisterPreview');
  await detail.getByText('Monthly', { exact:true }).waitFor();
  await detail.getByRole('button', { name:'Review monthly batch', exact:true }).waitFor();
  await detail.getByRole('button', { name:'Issue individual invoice', exact:true }).waitFor();
  assert.equal(await detail.getByText('On dispatch', { exact:true }).count(), 0);

  await db.batch([
    db.prepare("DELETE FROM wholesale_preview WHERE kind='customer' AND id=?").bind(customer),
    db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.customerSnapshot.address','Saved Fixture Lane') WHERE id=?").bind(third),
  ]);
  await page.reload();
  await detail.getByRole('button', { name:'Review monthly batch', exact:true }).waitFor();
  await detail.getByRole('button', { name:'Issue individual invoice', exact:true }).waitFor();
  assert.equal(await detail.getByText('Add a billing address to review an invoice for this order.', { exact:true }).count(), 0);

  await db.batch([
    db.prepare("DELETE FROM wholesale_invoice_accounts WHERE customer_id=?").bind(customer),
    db.prepare("UPDATE wholesale_preview SET data=json_remove(data,'$.customerSnapshot') WHERE id=?").bind(third),
  ]);
  const setup = await fixture.request(admin, '/api/admin/wholesale/invoice-settings', 'PUT', {
    ifVersion:0, confirmed:true, seller:{ legalName:'Demo Supplier', address:'1 Fixture Lane', vatNumber:'GB123456789' },
    priceBasis:'inclusive', vatRates:[{ id:'zero', label:'Zero', basisPoints:0 }],
    defaultCoffeeRateId:'zero', deliveryRateId:'zero', invoicePrefix:'FIX-', firstInvoiceNumber:1,
  }, fixture.cookie);
  assert.equal(setup.status, 200, await setup.text());
  await page.reload();
  await detail.getByRole('button', { name:'Review billing details', exact:true }).click();
  const form = page.locator('#wiInvoiceForm');
  await form.getByRole('heading', { name:'Prepare VAT invoice' }).waitFor();
  const address = form.getByRole('textbox', { name:'Billing address', exact:true });
  assert.equal(await address.inputValue(), '');
  await address.fill('Manually reviewed billing address');
  await form.getByRole('button', { name:'Preview invoice', exact:true }).click();
  await page.locator('#wiPreviewForm').getByText('Manually reviewed billing address', { exact:true }).waitFor();
});

test('a taken Live invoice number is one Today task even with no receipts to review', { timeout: 60000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedQueue(fixture), now = Date.now();
  const order = 'WS-' + '2'.repeat(32), source = 'order:' + order, number = '10293';
  const reason = 'Number taken: QuickBooks already has an invoice ' + number +
    ' (Roastery Account, £42.00, 15 Dec). Compare it with the website invoice for Maple & Rye and try again once the number is available.';
  await invoice(db, number, order, day, 0, now).run();
  const id = await db.prepare('SELECT seq FROM wholesale_invoices WHERE order_id=?').bind(order).first('seq');
  await db.batch([
    db.prepare(`INSERT INTO quickbooks_exports
      (environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,source_hash,
       created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at,auto,last_error,number_conflict)
      VALUES ('production',?,'Example UK Company','',?,'fixture','hash','{}','hash','hash','Fixture','{}','[]','fixture-live',1,'review','',?,?,1,?,?)`)
      .bind(realm,id,now,now,reason,JSON.stringify({kind:'Invoice',remoteId:'123',customerRef:'9'})),
    db.prepare(`INSERT INTO wholesale_auto_invoices(source,customer_id,business,invoice_id,state,reason,retry_at,created_at,updated_at)
      VALUES(?,?,'Maple & Rye',?,'held',?,?,?,?)`).bind(source,customer,id,'QuickBooks: ' + reason,now + 600000,now,now),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  for (const width of [390, 1440]) {
    if (width === 1440) {
      await db.prepare("UPDATE wholesale_invoices SET data=json_set(data,'$.dueDate','2020-01-01') WHERE seq=?").bind(id).run();
    }
    const context = await openLocalBrowser(fixture,browser,{width,height:844},true,{hasTouch:width < 500});
    try {
      const page = await context.newPage();
      const writes = [];
      page.on('request', request => {
        if (request.method() === 'POST' && /quickbooks|auto-invoicing/.test(request.url())) writes.push(request.url());
      });
      await page.goto(hub + '/payments?queue=review');
      const toToday = page.getByRole('link', {name:'Check invoice holds in Today'});
      await toToday.waitFor();
      assert.equal(await page.locator('[data-receipt-list] [data-ph-row]').count(), 0);
      await toToday.click();
      const task = page.getByRole('button',{name:/Maple & Rye.*10293.*Number already in use in QuickBooks/});
      await task.waitFor();
      assert.equal(await task.count(),1);
      assert.match(await page.locator('.ph-work-head').first().textContent(), /1 task/);
      assert.equal(await page.getByText('Nothing needs attention today.', {exact:true}).count(), 0);
      await page.getByText('Queue totals', {exact:true}).click();
      assert.match(await page.locator('.ph-work-totals').innerText(), /Needs review\s+1/);
      if (width === 1440) {
        assert.match(await task.textContent(), /Overdue/);
        assert.equal(await page.locator('[data-act="wh-invoice-today-invoice"]').count(), 0);
        assert.match(await page.locator('.ph-work-totals').innerText(), /Overdue\s+£25\.44/);
      }
      await task.click();
      await page.getByRole('button', {name:'Use next available number'}).waitFor();
      const held = page.locator('.wi-auto-item[data-state="held"]');
      assert.match(await held.innerText(), /Maple & Rye[\s\S]+Roastery Account/);
      assert.doesNotMatch(await held.innerText(), /once the number is available/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      if (width === 1440) {
        // A later, uncertain posting must route the same alert to recovery, never renumbering.
        await db.prepare("UPDATE quickbooks_exports SET write_started_at=?,last_error='Posting unconfirmed', number_conflict='' WHERE invoice_id=?")
          .bind(now,id).run();
        await page.reload();
        await page.locator('.ph-today-selection [data-act="wh-invoice-recovery-open"]').waitFor({ timeout: 8000 });
        assert.equal(await page.getByRole('button', {name:'Use next available number'}).count(), 0);
        assert.equal(await page.getByText(/This hold is no longer/).count(), 0);
      }
      assert.deepEqual(writes, []);
    } finally { await context.close(); }
  }
});
