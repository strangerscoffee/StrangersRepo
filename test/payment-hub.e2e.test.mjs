import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const realm = '1234567890';
const customer = '9e743597-a14b-4999-825a-f24fbc4e5601';
const orderOne = 'WS-' + '1'.repeat(32);
const orderTwo = 'WS-' + '2'.repeat(32);
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const hub = admin + '/#payment-hub';
const today = new Intl.DateTimeFormat('en-CA', { year:'numeric', month:'2-digit', day:'2-digit', timeZone:'Europe/London' }).format(new Date());

async function seedLedger(fixture) {
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  const save = (kind, id, data) => db.prepare('INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)')
    .bind(kind, id, JSON.stringify(data), now);
  const order = (id, reference, totalPence) => save('order', id, {
    customerId: customer, business: 'Maple & Rye', preview: false, status: 'Dispatched', reference,
    createdAt: now - 90_000, dispatchedAt: now - 60_000, totalPence,
  });
  const receipt = (id, owner, name, reference, pence) => db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,
    connection_generation,connection_version,customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,
    reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES('production',?,?,'live-fixture',1,?,?,?,?,'GBP',?,?,'cash','available','',0,?,?,?,?,'fixture')`)
    .bind(realm, id, owner, name, reference, today, pence, pence, now, now, now, `evidence-${id}`);
  const reservation = (id, orderId, pence) => db.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,
    local_customer_id,customer_id,currency,amount_pence,requested_pence,status,created_at,updated_at,updated_by,allocation_baseline)
    VALUES(?,'production',?,'72',?,?,'23','GBP',?,?,'reserved',?,?,'Fixture','[]')`).bind(id, realm, orderId, customer, pence, pence, now, now);
  await db.batch([
    db.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation='live-fixture',company_name='Fixture QuickBooks Live',status='connected',
      country='GB',currency='GBP',version=1 WHERE environment='production'`).bind(realm),
    db.prepare("UPDATE quickbooks_settings SET active_environment='production'"),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,
      covered_from,covered_through,last_success_at) VALUES('production',?,'live-fixture',1,'cdc',?,?,?,?)`).bind(realm, now, today, now, now),
    save('customer', customer, { business:'Maple & Rye', status:'Active', email:'accounts@example.invalid' }),
    order(orderOne, 'WS-1042', 13200), order(orderTwo, 'WS-1043', 2400),
    db.prepare(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('production',?,?,1,?)`)
      .bind(realm, JSON.stringify({ customerLinks:{ [customer]:'23' } }), now),
    receipt('72', '23', 'Maple Rye QB', 'BANK-72', 18000),
    receipt('73', '90', 'Unknown Coffee', 'BANK-73', 6500),
    reservation('11111111-1111-4111-8111-111111111111', orderOne, 13200),
    reservation('22222222-2222-4222-8222-222222222222', orderTwo, 2400),
  ]);
  return db;
}

async function waitForView(page, view) {
  await page.getByRole('heading', { name:'Payment Hub', exact:true }).first().waitFor();
  await page.locator('#main').getByRole('heading', { name:view, exact:true }).waitFor();
}

async function holdSearchTimer(page) {
  await page.evaluate(() => {
    const schedule = window.setTimeout, cancel = window.clearTimeout, held = -1;
    let pending;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 220) return schedule(callback, delay, ...args);
      pending = () => callback(...args);
      return held;
    };
    window.clearTimeout = id => { if (id === held) pending = undefined; else cancel(id); };
    window.finishHeldSearch = () => {
      window.setTimeout = schedule;
      window.clearTimeout = cancel;
      if (!pending) return false;
      pending();
      return true;
    };
  });
}

async function capture(page, file) {
  const directory = process.env.PAYMENT_HUB_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive:true });
  await page.screenshot({ path:`${directory}/${file}.png` });
}

async function confirmNoOverflow(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
}

test('desktop Payment Hub shows persisted receipt evidence, releases the selected order and guards company links', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  await page.goto(hub);
  await waitForView(page, 'Today');
  await page.getByRole('heading', { name:'Ready to invoice', exact:true }).waitFor();
  await page.getByRole('button', { name:/Maple & Rye.*WS-1042/ }).waitFor();
  await capture(page, 'desktop-today');
  await page.locator('.iw-tabs').getByRole('link', { name:'Payments', exact:true }).click();
  await waitForView(page, 'Payments');
  await page.getByRole('button', { name:/BANK-72/ }).click();
  const detail = page.locator('.ph-receipt-detail');
  const heading = page.getByRole('region', { name:'BANK-72', exact:true }).getByRole('heading', { name:'Maple & Rye', exact:true });
  await heading.waitFor();
  assert.equal(await heading.getAttribute('aria-describedby'), 'phReceiptAccessibleHeading');
  await detail.getByText('£156.00', { exact:true }).waitFor();
  await detail.getByText('£24.00', { exact:true }).first().waitFor();
  const reservation = detail.locator('.ph-related-line').filter({ hasText:"WS-1043" });
  await reservation.getByRole('button', { name:'Release reservation' }).click();
  const sheet = page.locator('#phReceiptReview');
  await sheet.getByText('WS-1043', { exact:true }).waitFor();
  const released = page.waitForResponse(response => response.url().includes(`${receiptPath}/72/release`) && response.request().method() === 'POST');
  await sheet.getByRole('button', { name:'Release reservation' }).click();
  assert.equal((await released).status(), 200);
  await detail.getByText('£48.00', { exact:true }).waitFor();
  const reservations = await db.prepare('SELECT order_id,status,amount_pence FROM qb_payment_reservations ORDER BY order_id').all();
  assert.deepEqual(reservations.results, [{ order_id:orderOne, status:'reserved', amount_pence:13200 }, { order_id:orderTwo, status:'released', amount_pence:0 }]);
  await page.locator('[data-act="wh-privacy"]').first().click();
  assert.equal(await detail.getByText('BANK-72', { exact:true }).isVisible(), false);
  assert.equal(await detail.getByText('£48.00', { exact:true }).isVisible(), false);
  await page.locator('[data-act="wh-privacy"]').first().click();
  await detail.getByText('£48.00', { exact:true }).waitFor();
  await capture(page, 'desktop-payments');
  await page.getByRole('button', { name:'Export receipts' }).click();
  await page.getByLabel('From', { exact:true }).fill(today);
  await page.getByLabel('To', { exact:true }).fill(today);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name:'Download CSV' }).click();
  const csv = await readFile(await (await download).path(), 'utf8');
  assert.match(csv, /BANK-72/);
  assert.match(csv, /BANK-73/);
  await page.goto(hub + '/payments?payment=72&env=production&realmId=999');
  await page.getByText('The QuickBooks company changed.', { exact:false }).waitFor({ timeout:7000 }).catch(async error => {
    throw new Error(`${page.url()} opened with ${await page.locator('#main').innerText()}`, { cause:error });
  });
  assert.equal(await page.getByRole('region', { name:'BANK-72', exact:true }).count(), 0);
  await page.getByRole('link', { name:'Open current company' }).click();
  await waitForView(page, 'Payments');
  await page.getByRole('button', { name:'In review', exact:true }).click();
  await page.getByRole('button', { name:/BANK-73/ }).waitFor();
  await page.getByRole('region', { name:'BANK-73', exact:true }).getByRole('heading', { name:'Unknown Coffee', exact:true }).waitFor();
  await detail.getByRole('button', { name:'Review match' }).click();
  await sheet.getByText('Unknown Coffee', { exact:true }).waitFor();
  await sheet.getByRole('button', { name:'Confirm customer match' }).click();
  const match = page.locator('#qbHistoryCustomerLink');
  await match.getByText('QuickBooks customer #90').waitFor();
  assert.equal(await match.getByRole('button', { name:'Choose a Live QuickBooks customer' }).count(), 0);
  await match.getByRole('button', { name:'Choose a wholesale business' }).click();
  await page.getByRole('button', { name:/Maple & Rye/ }).last().click();
  await match.getByRole('checkbox', { name:'I confirm these records belong to the same business.' }).waitFor();
  await match.getByRole('button', { name:'Back to receipt' }).click();
  await sheet.getByRole('button', { name:'Back', exact:true }).click();
  await page.getByRole('searchbox', { name:'Search Payment Hub' }).fill('no-existing-receipt');
  await page.getByText('No matching receipts.', { exact:true }).waitFor();
  await page.getByRole('button', { name:'Receipt controls', exact:true }).click();
  await page.getByRole('link', { name:'View Sandbox receipts' }).click();
  await page.locator('#phPaymentSyncToggle').click();
  await page.locator('.ph-coverage').getByText('QuickBooks Online · Sandbox', { exact:true }).waitFor();
  assert.equal(await db.prepare('SELECT active_environment FROM quickbooks_settings WHERE id=1').first('active_environment'), 'production');
  await confirmNoOverflow(page);
  assert.deepEqual(failures, []);
});

test('Payment Hub keeps own-shop receipts searchable with their QuickBooks evidence', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture), now = Date.now();
  const shopOrder = 'WS-' + '3'.repeat(32);
  const incident = 'The applied amount does not agree with the linked transactions.';
  const receipt = (id, customerId, customerName, reference, total, unapplied, effect, status, reason = '') =>
    db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      SELECT environment,realm_id,?,connection_generation,connection_version,?,?,?,txn_date,currency,?,?,?,?,?,sync_token,
      provider_updated_at,read_started_at,observed_at,?,write_key FROM qb_payment_receipts WHERE payment_id='72'`)
      .bind(id, customerId, customerName, reference, total, unapplied, effect, status, reason, `evidence-${id}`);
  await db.batch([
    db.prepare(`INSERT INTO qb_internal_shop_customers(environment,realm_id,customer_id,source_payment_id,confirmed_at)
      VALUES('production',?,'91','20',?)`).bind(realm, now),
    receipt('74', '91', 'Strangers Roastery', 'SHOP-74', 12345, 2345, 'cash', 'available'),
    receipt('75', '91', 'Strangers Roastery', 'SHOP-75', 250, 50, 'unknown', 'review', incident),
    receipt('76', '91', 'Strangers Roastery', 'SHOP-76', 0, 0, 'reversal', 'void'),
    receipt('77', '92', 'Strangers Roastery Supplies', 'BANK-77', 100, 100, 'cash', 'available'),
    db.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
      VALUES('production',?,'74',0,0,'Invoice','6400',10000)`).bind(realm),
    db.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,remote_customer_id,
      doc_number,txn_date,total_pence,order_total_pence,actor,created_at) VALUES(?,'shop','production',?,'6400','91',
      'SHOP-6400',?,10000,10000,'Fixture',?)`).bind(shopOrder, realm, today, now),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  const detail = page.locator('.ph-receipt-detail');
  const search = page.getByRole('searchbox', { name:'Search Payment Hub' });
  const shop = page.getByRole('button', { name:/SHOP-74/ });
  const needsCheck = page.getByRole('button', { name:/SHOP-75/ });
  const voided = page.getByRole('button', { name:/SHOP-76/ });
  const external = page.getByRole('button', { name:/BANK-77/ });

  await page.goto(hub + '/payments');
  await waitForView(page, 'Payments');
  await search.fill('Strangers Roastery');
  await page.getByRole('button', { name:/BANK-72/ }).waitFor({ state:'detached' });
  await shop.getByText('Internal shop', { exact:true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'wiSearch');
  await external.click();
  await detail.getByRole('button', { name:'Review match' }).waitFor();
  assert.equal(await detail.getByText('Internal shop', { exact:true }).count(), 0);

  await page.getByRole('button', { name:'Filters', exact:true }).click();
  await page.getByLabel('Receipt type').selectOption('internal');
  await external.waitFor({ state:'detached' });
  await needsCheck.getByText('Needs your decision', { exact:true }).waitFor();
  await voided.getByText('Voided', { exact:true }).waitFor();
  await search.fill('SHOP-74');
  await needsCheck.waitFor({ state:'detached' });
  await shop.click();
  await page.getByRole('region', { name:'SHOP-74', exact:true }).getByRole('heading', { name:'Strangers Roastery', exact:true }).waitFor();
  await detail.getByText('Internal shop', { exact:true }).waitFor();
  await detail.getByText('£123.45', { exact:true }).waitFor();
  const unapplied = detail.locator('.ph-balances > div').filter({ hasText:'Unapplied in QuickBooks' });
  assert.equal(await unapplied.locator('dd').innerText(), '£23.45');
  assert.equal(await detail.getByText('Available credit', { exact:true }).count(), 0);
  assert.equal(await detail.getByRole('button', { name:/Reserve for order|Review match|Apply payment/ }).count(), 0);
  await detail.getByText(/Invoice SHOP-6400/).click();
  await detail.getByText('£100.00', { exact:true }).waitFor();
  assert.match(await detail.getByRole('link', { name:shopOrder, exact:true }).getAttribute('href'), new RegExp(`order=${shopOrder}`));

  // Hold the debounced search until the filter has already loaded the cleared query.
  await holdSearchTimer(page);
  await search.fill('');
  await page.getByRole('button', { name:'Internal shop', exact:true }).click();
  await page.getByRole('button', { name:'In review', exact:true }).click();
  await external.waitFor();

  // If a duplicate read starts, let the newer selection finish before its response arrives.
  const {promise: duplicateRead, resolve: started} = Promise.withResolvers();
  const {promise: finishRead, resolve: releaseRead} = Promise.withResolvers();
  await page.route(url => url.pathname === receiptPath && url.searchParams.get('status') === 'review', async route => {
    started();
    await finishRead;
    return route.fallback();
  });
  try {
    if (await page.evaluate(() => window.finishHeldSearch())) await duplicateRead;
    await needsCheck.click();
    await detail.getByText(incident, { exact:true }).waitFor();
  } finally { releaseRead(); }
  await page.locator('#main[aria-busy=false]').waitFor();
  const selectedTitle = detail.locator('#phDetailTitle');
  assert.equal(await selectedTitle.innerText(), 'Strangers Roastery');
  assert.equal(await detail.locator('#phReceiptAccessibleHeading .ph-private-value').innerText(), 'SHOP-75');
  assert.equal(await selectedTitle.evaluate(node => node === document.activeElement), true);
  await detail.getByText('Internal shop', { exact:true }).waitFor();
  await detail.getByRole('button', { name:'Check QuickBooks', exact:true }).waitFor();
  assert.equal(await shop.count(), 0);
  assert.equal(await detail.getByRole('button', { name:'Review match', exact:true }).count(), 0);
  await confirmNoOverflow(page);
});

test('opening a receipt takes precedence over a pending search and keeps the results for Back', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedLedger(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());

  for (const inFlight of [false, true]) {
    const context = await openLocalBrowser(fixture,browser,{width:390,height:844},true,{hasTouch:true});
    const {promise: searchStarted, resolve: started} = Promise.withResolvers();
    const {promise: releaseSearch, resolve: release} = Promise.withResolvers();
    try {
      const page = await context.newPage();
      const search = page.getByRole('searchbox',{name:'Search Payment Hub'});
      const receipt = page.getByRole('button',{name:/BANK-72/});
      const match = page.getByRole('button',{name:/BANK-73/});
      await page.goto(hub + '/payments?q=');
      await receipt.waitFor();
      if (!inFlight) await holdSearchTimer(page);
      else {
        let first = true;
        await page.route(url => url.pathname === receiptPath && url.searchParams.get('q') === 'BANK-73', async route => {
          if (first) {
            first = false;
            started();
            await releaseSearch;
          }
          return route.fallback();
        });
      }
      await search.fill('BANK-73');
      if (inFlight) await searchStarted;
      await receipt.click();
      const title = page.getByRole('region',{name:'BANK-72',exact:true}).getByRole('heading',{name:'Maple & Rye',exact:true});
      await title.waitFor();
      if (!inFlight) await page.evaluate(() => window.finishHeldSearch());
      release();
      await page.locator('#main[aria-busy=false]').waitFor();
      assert.equal(await title.evaluate(node => node === document.activeElement),true);
      assert.equal(await receipt.isVisible(),false);

      await page.getByRole('button',{name:'Back to payments'}).click();
      await match.waitFor();
      assert.equal(await search.inputValue(),'BANK-73');
      assert.equal(await receipt.count(),0);
      assert.equal(await page.getByRole('heading',{name:'Payments',exact:true}).evaluate(node => node === document.activeElement),true);
    } finally {
      release();
      await context.close();
    }
  }
});

test('Payments removes the previous receipt actions while the next selection loads', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedLedger(fixture);
  const evidenceResponse = await fixture.request(admin, receiptPath + '/72?env=production&realmId=' + realm, 'GET', undefined, fixture.cookie);
  assert.equal(evidenceResponse.status, 200);
  const original = await evidenceResponse.json();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());

  for (const width of [1280, 1440, 1120]) {
    const context = await openLocalBrowser(fixture, browser, { width, height:920 }, true);
    const { promise:reading, resolve:started } = Promise.withResolvers();
    const { promise:held, resolve:release } = Promise.withResolvers();
    const { promise:retryReading, resolve:retryStarted } = Promise.withResolvers();
    const { promise:retryHeld, resolve:releaseRetry } = Promise.withResolvers();
    try {
      const page = await context.newPage();
      const queue = page.locator('.ph-register-queue');
      const current = queue.getByRole('button', { name:/BANK-72/ });
      const other = queue.getByRole('button', { name:/BANK-73/ });
      const detail = page.locator('.ph-register-detail');
      const title = detail.locator('#phDetailTitle');
      const reserve = detail.getByRole('button', { name:'Reserve for order', exact:true });
      const apply = detail.getByRole('button', { name:'Apply payment', exact:true });
      let eligible = true, originalReads = 0;
      await page.route(url => url.pathname === receiptPath + '/72', route => {
        originalReads++;
        const { receipt } = original;
        const reservations = receipt.reservations.map((reservation, index) => ({ ...reservation, canApply:eligible && index === 0 }));
        return route.fulfill({ json:{ ...original, sync:{ ...original.sync, stale:!eligible }, receipt:{ ...receipt, reservations } } });
      });
      await page.goto(hub + '/payments?payment=72&env=production&realmId=' + realm);
      await reserve.waitFor();
      await apply.waitFor();
      assert.equal(await current.getAttribute('aria-current'), 'true');
      let selectionReads = 0;
      await page.route(url => url.pathname === receiptPath + '/73', async route => {
        selectionReads++;
        if (selectionReads === 1) {
          started();
          await held;
        }
        if (selectionReads === 2) return route.fulfill({ status:503, json:{ message:'Fixture receipt read failed' } });
        if (selectionReads === 3) {
          retryStarted();
          await retryHeld;
        }
        return route.fallback();
      });
      await other.press('Enter');
      await reading;
      assert.equal(await reserve.count(), 0);
      assert.equal(await apply.count(), 0);
      assert.equal(await title.innerText(), 'Loading receipt…');
      assert.equal(await detail.getAttribute('aria-busy'), 'true');
      assert.equal(await other.getAttribute('aria-current'), 'true');
      assert.equal(await current.getAttribute('aria-current'), null);
      assert.equal(await title.evaluate(node => node === document.activeElement), true);
      await capture(page, 'desktop-pending-receipt-' + width);

      // Reopening the previous receipt reads its current permissions before exposing its actions.
      eligible = false;
      await current.press('Enter');
      await reserve.waitFor();
      assert.equal(originalReads, 2);
      assert.equal(await apply.count(), 0);
      assert.equal(await detail.getAttribute('aria-busy'), null);
      assert.equal(await current.getAttribute('aria-current'), 'true');
      const finished = page.waitForResponse(response => new URL(response.url()).pathname === receiptPath + '/73');
      release();
      await (await finished).finished();
      assert.equal(await title.innerText(), 'Maple & Rye');
      assert.equal(await other.getAttribute('aria-current'), null);

      await other.press('Enter');
      await detail.getByText('Fixture receipt read failed', { exact:true }).waitFor();
      assert.equal(await detail.getAttribute('aria-busy'), null);
      assert.equal(await reserve.count(), 0);
      assert.equal(await other.getAttribute('aria-current'), 'true');
      const privacy = page.getByRole('button', { name:'Hide figures', exact:true });
      await privacy.click();
      assert.doesNotMatch(await page.locator('#main').ariaSnapshot(), /BANK-72|BANK-73|£180\.00/);
      assert.equal(await title.innerText(), 'Receipt unavailable');
      await detail.getByRole('button', { name:'Try again', exact:true }).press('Enter');
      await retryReading;
      const filters = page.getByRole('button', { name:'Filters', exact:true });
      await filters.focus();
      releaseRetry();
      await detail.getByRole('button', { name:'Review match', exact:true }).waitFor();
      assert.equal(await detail.getAttribute('aria-busy'), null);
      assert.equal(await title.locator('.ph-private-mask [aria-hidden=true]').innerText(), '••••');
      assert.equal(await filters.evaluate(node => node === document.activeElement), true);
      await page.getByRole('button', { name:'Figures hidden', exact:true }).click();
      assert.equal(await title.innerText(), 'Unknown Coffee');
      assert.equal(await other.getAttribute('aria-current'), 'true');
      assert.equal(await current.getAttribute('aria-current'), null);
      await confirmNoOverflow(page);
      await capture(page, 'desktop-selected-receipt-' + width);
    } finally {
      release();
      releaseRetry();
      await context.close();
    }
  }
});

test('Invoice evidence warns only for exact references on a verified incoming Live receipt', { timeout:30_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture), now = Date.now();
  const number = 'STR-12', remote = '701';
  const address = { name:'Maple & Rye', address:'10 Fixture Lane', postcode:'NR1 1AA', vatNumber:'' };
  const invoice = { orderId:orderOne, customerId:customer, orderReference:'WS-1042', invoiceDate:today, supplyDate:today, dueDate:today,
    billTo:address, seller:{ ...address, legalName:'Strangers Coffee' }, paymentTerms:{ id:'net-30', label:'30 days', note:'' },
    totals:{ grossPence:3000, netPence:3000, vatPence:0 }, lines:[], vatBreakdown:[], priceBasis:'inclusive' };
  const id = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES(?,?,?,?,?,?,'Fixture') RETURNING seq`).bind(number,orderOne,customer,number,JSON.stringify(invoice),now).first('seq');
  const exported = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,
    request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES('production',?,'Fixture Live','',?,?,'fixture',?,'fixture','fixture','fixture','{}','[]','live-fixture',1,'linked',?,?,?) RETURNING id`)
    .bind(realm,id,number,JSON.stringify({ CustomerRef:{ value:'23' } }),remote,now,now).first('id');
  const receipt = (id, owner, reference, generation = 'live-fixture', company = realm) => db.prepare(`INSERT INTO qb_payment_receipts(
    environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,reference,txn_date,currency,
    total_pence,unapplied_pence,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES('production',?,?,?,1,?,'Fixture',?,?,'GBP',3000,3000,'cash','available','',0,?,?,?,?,'fixture')`)
    .bind(company,id,generation,owner,reference,today,now,now,now,'evidence-'+id);
  await db.batch([
    db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at)
      VALUES(?,'part-paid',2000,1000,?,?)`).bind(exported,now,now),
    receipt('44','90',number + ' / STR-18'),
    receipt('45','23',number + ' / STR-18','previous-generation'),
    receipt('46','23',number + ' / STR-18','live-fixture','previous-company'),
    receipt('47','23','STR-123 / STR-18'),
  ]);
  const request = path => fixture.request(admin, '/api/admin/wholesale/' + path, 'GET', undefined, fixture.cookie);
  const current = async () => {
    const response = await request('invoices/' + id);
    assert.equal(response.status,200);
    return response.json();
  };
  assert.equal((await current()).evidence.incomingReceipt,undefined);
  await db.batch([
    receipt('42','23','Invoice #STR-12 / #STR-18'),
    db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<101)
      INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,
        reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      SELECT 'production',?,(1000+x),'live-fixture',1,'23','Fixture','STR-123 / STR-18',?,'GBP',3000,3000,'cash','available','',0,?,?,?,
        'decoy-'||x,'fixture' FROM n`).bind(realm,'2999-01-01',now,now,now),
  ]);
  const pending = { paymentId:'42', realmId:realm };
  const loaded = await current();
  assert.deepEqual(loaded.evidence.incomingReceipt,pending);
  assert.equal(loaded.invoice.payment.outstandingPence,2000);
  const reminders = await (await request('invoices/' + id + '/reminders')).json();
  assert.deepEqual(reminders.incomingReceipt,pending);
  const statement = await (await request('invoicing/accounts/' + customer + '/statement')).json();
  assert.deepEqual(statement.incomingReceipt,pending);
  assert.equal(statement.balancePence,2000);
  const draft = await fixture.request(admin, '/api/admin/wholesale/invoices/' + id + '/reminders/preview', 'POST', {}, fixture.cookie);
  assert.equal(draft.status,409);
  assert.match(await draft.text(),/Review the incoming receipt/);
  const byAmount = await (await request('invoices?' + new URLSearchParams({q:'£20.00'}))).json();
  assert.deepEqual(byAmount.invoices.map(item => item.id),[id]);
  assert.deepEqual([byAmount.summary.issuedPence,byAmount.summary.appliedPence,byAmount.summary.soonPence],[3000,1000,2000]);
  await db.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
    VALUES('production',?,'42',0,0,'Invoice',?,1000)`).bind(realm,remote).run();
  assert.equal((await current()).evidence.incomingReceipt,undefined);
  await db.batch([
    db.prepare(`DELETE FROM qb_payment_allocations WHERE payment_id='42'`),
    db.prepare(`UPDATE quickbooks_observations SET status='paid',outstanding_pence=0,paid_pence=3000 WHERE export_id=?`).bind(exported),
  ]);
  assert.equal((await current()).evidence.incomingReceipt,undefined);
});

test('Sandbox receipt allocations open the saved balance for their company and return to the same receipt', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture), now = Date.now();
  const oldRealm = '9876543210', sandboxNumber = 'FIX-SBX-10234', liveNumber = 'FIX-LIVE-10235';
  const address = { name:'Maple & Rye', address:'10 Fixture Lane', postcode:'NR1 1AA', vatNumber:'' };
  async function addExport(environment, companyRealm, number, orderId, grossPence, status, outstandingPence) {
    const invoice = { orderId, customerId:customer, orderReference:'WS-1042', invoiceDate:today, supplyDate:today, dueDate:today,
      billTo:address, seller:{ ...address, legalName:'Strangers Coffee' }, paymentTerms:{ id:'net-30', label:'30 days', note:'' },
      paymentInstructions:'', totals:{ grossPence, netPence:grossPence, vatPence:0 }, lines:[], vatBreakdown:[], priceBasis:'inclusive' };
    const invoiceId = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,?,?,?,?,'Fixture Admin') RETURNING seq`).bind(number,orderId,customer,number,JSON.stringify(invoice),now).first('seq');
    const exportId = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,
      request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES(?,?,?,'',?,?,'fixture','{}','fixture','fixture','fixture',?,'[]',?,1,'linked','6400',?,?) RETURNING id`)
      .bind(environment,companyRealm,`Fixture ${companyRealm === oldRealm ? 'Previous Sandbox' : environment === 'sandbox' ? 'Sandbox' : 'Live'}`,
        invoiceId,number,JSON.stringify({ candidate:{ ...invoice, number, customerRef:'23' } }),`${environment}-fixture`,now,now).first('id');
    await db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at)
      VALUES(?,?,?,?,?,?)`).bind(exportId,status,outstandingPence,grossPence-outstandingPence,now,now).run();
    return { invoiceId, exportId };
  }
  const sandbox = await addExport('sandbox', realm, sandboxNumber, orderOne, 2544, 'paid', 0);
  const live = await addExport('production', realm, liveNumber, orderTwo, 3000, 'part-paid', 2000);
  const previous = await addExport('sandbox', oldRealm, 'FIX-OLD-10236', 'WS-' + '3'.repeat(32), 1500, 'unpaid', 1500);
  const receipt = (environment, id, ref, pence) => db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,
    connection_generation,connection_version,customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,
    reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES(?,?,?,?,1,'23','Maple & Rye',?,?,'GBP',?,0,'cash','applied','',0,?,?,?,?,'fixture')`)
    .bind(environment,realm,id,environment === 'sandbox' ? 'sandbox-fixture' : 'live-fixture',ref,today,pence,now,now,now,`allocation-${id}`);
  const allocation = (environment, paymentId, remoteId, pence) => db.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,
    payment_id,line_number,link_number,txn_type,txn_id,amount_pence) VALUES(?,?,?,0,0,'Invoice',?,?)`)
    .bind(environment,realm,paymentId,remoteId,pence);
  await db.batch([
    db.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation='sandbox-fixture',company_name='Fixture Sandbox',status='connected',
      country='GB',currency='GBP',version=1 WHERE environment='sandbox'`).bind(realm),
    db.prepare(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('sandbox',?,?,1,?)`)
      .bind(realm, JSON.stringify({ customerLinks:{ [customer]:'23' } }),now),
    receipt('sandbox','72','SBX-72',1000), allocation('sandbox','72','6400',1000),
    receipt('sandbox','73','SBX-73',1544), allocation('sandbox','73','6400',1544),
    receipt('sandbox','74','SBX-74',100), allocation('sandbox','74','6500',100),
    receipt('production','78','LIVE-78',1000), allocation('production','78','6400',1000),
  ]);

  const get = path => fixture.request(admin, '/api/admin/wholesale' + path, 'GET', undefined, fixture.cookie);
  const reviewPath = (id, environment, companyRealm, remoteId) => `/quickbooks/exports/${id}/review?` +
    new URLSearchParams({ environment, realmId:companyRealm, remoteId });
  assert.equal((await get(reviewPath(sandbox.exportId, 'sandbox', realm, '6400'))).status, 200);
  assert.equal((await get(reviewPath(sandbox.exportId, 'sandbox', realm, '6401'))).status, 404);
  assert.equal((await get(reviewPath(previous.exportId, 'sandbox', realm, '6400'))).status, 404);
  assert.equal((await get(reviewPath(live.exportId, 'sandbox', realm, '6400'))).status, 404);
  const { invoice, evidence } = await (await get(`/invoices/${sandbox.invoiceId}?environment=sandbox&realmId=${realm}`)).json();
  assert.equal(invoice.payment.status, 'unpaid');
  assert.equal(invoice.payment.outstandingPence, 2544);
  assert.equal(evidence.posting, null);
  assert.deepEqual(evidence.providerReceipts, []);

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:390, height:844 }, true, { hasTouch:true });
  const page = await context.newPage();
  const accountingWrites = [];
  page.on('request', request => {
    if (request.url().includes('/quickbooks/') && request.method() !== 'GET') accountingWrites.push(request.url());
  });
  const detail = page.locator('.ph-record-detail'), exportDetail = page.locator('#qbExportDetail');
  const receiptUrl = (payment, environment = 'sandbox', companyRealm = realm) =>
    `${hub}/payments?` + new URLSearchParams({ q:environment === 'sandbox' ? 'SBX' : 'LIVE', queue:'applied', payment, env:environment, realmId:companyRealm });
  for (const [payment, amount] of [['72','£10.00'],['73','£15.44']]) {
    await page.goto(receiptUrl(payment));
    await page.getByRole('region', { name:`SBX-${payment}`, exact:true }).getByRole('heading', { name:'Maple & Rye', exact:true }).waitFor();
    await detail.getByRole('heading', { name:'QuickBooks allocations' }).waitFor();
    await detail.locator('.ph-related-line').getByText(amount, { exact:true }).waitFor();
    const sandboxProof = detail.locator('.ph-sandbox-evidence');
    await sandboxProof.getByText(/2 payments linked/).waitFor();
    for (const value of ['Payment 72', 'Payment 73', '£0.00']) await sandboxProof.getByText(value, { exact:true }).waitFor();
    assert.equal(await sandboxProof.getByRole('link', { name:'Review Live approval' }).getAttribute('href'),
      '#payment-hub/payments?env=production&tool=receipt-approval');
    const link = detail.getByRole('link', { name:`${sandboxNumber} · QuickBooks Sandbox`, exact:true });
    assert.equal(await link.getAttribute('href'), new URL(receiptUrl(payment)).hash + `&exportId=${sandbox.exportId}&remoteId=6400`);
    await link.click();
    await exportDetail.getByRole('heading', { name:`${sandboxNumber} · QuickBooks Sandbox`, exact:true }).waitFor();
    await exportDetail.getByText(`Fixture Sandbox · Company #${realm}`, { exact:true }).waitFor();
    await exportDetail.getByText('Paid', { exact:true }).waitFor();
    await exportDetail.getByText(/£0\.00 outstanding/).waitFor();
    assert.equal(await exportDetail.locator('button:not([data-sheet="wi-back"])').count(), 0);
    await exportDetail.getByRole('button', { name:'Back to receipt', exact:true }).click();
    await page.waitForURL(receiptUrl(payment));
    await page.getByRole('region', { name:`SBX-${payment}`, exact:true }).getByRole('heading', { name:'Maple & Rye', exact:true }).waitFor();
    assert.equal(await page.locator('#wiSearch').inputValue(), 'SBX');
    assert.equal(await page.locator('[data-act="wh-invoice-payment-filter"][data-id="applied"]').getAttribute('aria-pressed'), 'true');
    await confirmNoOverflow(page);
  }

  await detail.getByRole('link', { name:'Review Live approval' }).click();
  const approval = page.locator('#phReceiptApproval');
  await approval.getByText('Live application is off').waitFor();
  await approval.getByRole('button', { name:'Back to payments', exact:true }).click();
  await page.waitForURL(hub + '/payments?env=production');
  await page.reload();
  await waitForView(page, 'Payments');
  assert.equal(await approval.isVisible(), false);

  await page.goto(receiptUrl('74'));
  await page.getByRole('region', { name:'SBX-74', exact:true }).getByRole('heading', { name:'Maple & Rye', exact:true }).waitFor();
  await detail.locator('.ph-related-record summary').getByText('6500', { exact:true }).waitFor();
  assert.equal(await detail.getByRole('link', { name:/6500|QuickBooks Sandbox/ }).count(), 0);
  for (const [companyRealm, id] of [[realm,previous.exportId],[oldRealm,previous.exportId]]) {
    await page.goto(receiptUrl('72', 'sandbox', companyRealm) + `&exportId=${id}&remoteId=6400`);
    await page.getByRole('heading', { name:'Sandbox invoice unavailable', exact:true }).waitFor();
    assert.equal(await exportDetail.count(), 0);
    await page.getByRole('button', { name:'Back to receipt', exact:true }).click();
    await page.waitForURL(receiptUrl('72', 'sandbox', companyRealm));
  }
  await page.goto(receiptUrl('78', 'production'));
  const liveLink = detail.getByRole('link', { name:liveNumber, exact:true });
  assert.equal(await liveLink.getAttribute('href'), `#payment-hub/invoices?invoice=${live.invoiceId}`);
  await liveLink.click();
  await detail.getByText('Posted', { exact:true }).waitFor();
  assert.equal(await detail.locator('.ph-invoice-due .num').innerText(), '£20.00');
  assert.equal(await db.prepare('SELECT active_environment FROM quickbooks_settings WHERE id=1').first('active_environment'), 'production');
  assert.deepEqual(accountingWrites, []);
});

test('phone returns from a selected receipt to the same filter and scroll position', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedLedger(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  for (const width of [360, 390]) {
    const context = await openLocalBrowser(fixture, browser, { width, height:844 }, true, { hasTouch:true });
    const page = await context.newPage();
    try {
      await page.goto(hub + '/payments?queue=reserved');
      await waitForView(page, 'Payments');
      const row = page.getByRole('button', { name:/BANK-72/ });
      await row.scrollIntoViewIfNeeded();
      const previousScroll = await page.evaluate(() => window.scrollY);
      await row.click();
      const title = page.getByRole('region', { name:'BANK-72', exact:true }).getByRole('heading', { name:'Maple & Rye', exact:true });
      await title.waitFor();
      assert.equal(await row.isVisible(), false);
      const detail = page.locator('.ph-receipt-detail');
      const amount = detail.locator('.ph-receipt-head-amount').getByText('£180.00', { exact:true });
      await amount.waitFor();
      const privacy = page.locator('[data-act="wh-privacy"]').first();
      await privacy.click();
      assert.equal(await privacy.getAttribute('aria-pressed'), 'true');
      assert.equal(await detail.getByText('BANK-72', { exact:true }).isVisible(), false);
      assert.equal(await amount.isVisible(), false);
      const mask = detail.locator('.ph-receipt-head-amount .ph-private-mask [aria-hidden=true]').first();
      await mask.waitFor();
      assert.equal(await mask.innerText(), '••••');
      assert.doesNotMatch(await detail.ariaSnapshot(), /BANK-72|£180\.00/);
      await privacy.click();
      await title.waitFor();
      await amount.waitFor();
      await capture(page, `phone-${width}-payment-detail`);
      await page.getByRole('button', { name:'Back to payments' }).click();
      assert.equal(await page.getByRole('button', { name:'Reserved', exact:true }).getAttribute('aria-pressed'), 'true');
      assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - previousScroll) < 32);
      assert.equal(await row.evaluate(node => node === document.activeElement), true);
      const reconcile = page.getByRole('navigation', { name:'Payment Hub views' }).getByRole('link', { name:'Reconcile', exact:true });
      await reconcile.click();
      await waitForView(page, 'Reconciliation');
      assert.equal(await reconcile.getAttribute('aria-current'), 'page');
      await page.getByRole('button', { name:'Export CSV', exact:true }).click();
      await page.getByRole('link', { name:'Export invoice register' }).waitFor();
      await page.getByRole('link', { name:'Export receipts for month' }).waitFor();
      await confirmNoOverflow(page);
      await capture(page, `phone-${width}-reconciliation`);
    } finally { await context.close(); }
  }
});

test('closing a bookmarked receipt keeps the register scope and restores keyboard focus', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedLedger(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:390, height:844 }, true, { hasTouch:true });
  const page = await context.newPage();
  for (const q of ['BANK-72', 'no-matching-receipt']) {
    const scope = new URLSearchParams({env:'production',realmId:realm,queue:'reserved',accountId:customer,from:today,to:today,q});
    const register = `${hub}/payments?${scope}`;
    await page.goto(register + '&payment=72');
    const back = page.getByRole('button', { name:'Back to payments', exact:true });
    await back.waitFor();
    await back.press('Enter');
    await page.waitForURL(register);
    const focus = q === 'BANK-72' ? page.getByRole('button', { name:/BANK-72/ }) : page.getByRole('heading', { name:'Payments', exact:true });
    await focus.waitFor();
    assert.equal(await focus.evaluate(node => node === document.activeElement), true);
    assert.equal(await page.getByRole('button', { name:'Reserved', exact:true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('searchbox', { name:'Search Payment Hub' }).inputValue(), q);
    await page.reload();
    await focus.waitFor();
    assert.equal(await back.isVisible(), false);
  }
});

test('receipt pages append one cursor at a time and preserve the desktop and phone register', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture);
  await db.prepare(`WITH RECURSIVE sequence(n) AS (VALUES(100) UNION ALL SELECT n+1 FROM sequence WHERE n<209)
    INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,customer_id,
      customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    SELECT environment,realm_id,sequence.n,connection_generation,connection_version,customer_id,customer_name,
      'PAGE-'||sequence.n,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,'fixture-'||sequence.n,write_key
    FROM qb_payment_receipts CROSS JOIN sequence WHERE payment_id='72'`).run();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  for (const hasTouch of [false, true]) {
    const context = await openLocalBrowser(fixture, browser, hasTouch ? { width:390, height:844 } : { width:1440, height:920 }, true, { hasTouch });
    const page = await context.newPage();
    const cursors = [];
    const calls = [];
    let failOnce = !hasTouch;
    const firstActivation = Promise.withResolvers();
    let heldPage;
    await page.route(url => url.pathname.startsWith(receiptPath), async route => {
      const url = new URL(route.request().url());
      calls.push(url.pathname);
      if (url.pathname === receiptPath) {
        const cursor = url.searchParams.get('cursor');
        cursors.push(cursor);
        if (cursor) for (const [key,value] of params) assert.equal(url.searchParams.get(key),value);
      }
      if (heldPage && url.searchParams.get('cursor')) {
        const result = await fixture.request(admin, url.pathname + url.search, 'GET', undefined, fixture.cookie);
        const json = await result.json();
        heldPage.started.resolve();
        await heldPage.release.promise;
        return route.fulfill({status:result.status,json});
      }
      if (failOnce && url.searchParams.get('cursor')) {
        failOnce = false;
        // Focus prefetch can otherwise finish before Enter, causing a successful retry on activation.
        await firstActivation.promise;
        return route.fulfill({status:503,json:{message:'Could not load receipts. Try again.'}});
      }
      return route.fallback();
    });
    const params = new URLSearchParams({env:'production',realmId:realm,accountId:customer,from:today,to:today});
    await page.goto(`${hub}/payments?${params}`);
    const more = page.getByRole('button', { name:'Load more receipts', exact:true });
    await more.waitFor();
    const rows = page.locator('[data-receipt-list] [data-ph-row]');
    const before = await rows.evaluateAll(nodes => nodes.map(node => node.dataset.id));
    const firstRow = await rows.first().elementHandle();
    assert.equal(before.length,50);
    assert.deepEqual(cursors,[null]);
    calls.length = 0;
    const activate = () => hasTouch ? more.tap() : more.press('Enter');

    if (!hasTouch) {
      try { await activate(); }
      finally { firstActivation.resolve(); }
      await page.getByText('Could not load receipts. Try again.', {exact:true}).waitFor();
      assert.equal(await rows.count(),50);
      assert.equal(await more.evaluate(node => document.activeElement === node),true);
      assert.equal(calls.length,1);
      calls.length = 0;
    }

    await more.scrollIntoViewIfNeeded();
    const scroll = await page.evaluate(() => window.scrollY);
    await activate();
    await rows.nth(99).waitFor();
    const secondPage = cursors.at(-1);
    assert.ok(secondPage);
    if (!hasTouch) assert.equal(cursors[1],secondPage);
    assert.deepEqual(calls,[receiptPath]);
    assert.equal(await rows.first().evaluate((node, first) => node === first, firstRow),true);
    assert.deepEqual((await rows.evaluateAll(nodes => nodes.map(node => node.dataset.id))).slice(0,50),before);
    assert.equal(await page.evaluate(() => window.scrollY),scroll);
    assert.equal(await page.locator('[data-receipt-count] .pill').getAttribute('aria-label'),'111 receipts');
    if (!hasTouch) assert.equal(await rows.nth(50).evaluate(node => document.activeElement === node),true);
    await capture(page, hasTouch ? 'phone-receipts-more' : 'desktop-receipts-more');
    await db.prepare("UPDATE qb_payment_receipts SET customer_id='23' WHERE payment_id='73'").run();
    calls.length = 0;
    await activate();
    await more.waitFor({state:'detached'});
    assert.equal(await rows.count(),111);
    assert.equal(await page.locator('[data-receipt-count] .pill').getAttribute('aria-label'),'112 receipts');
    await db.prepare("UPDATE qb_payment_receipts SET customer_id='90' WHERE payment_id='73'").run();
    assert.notEqual(cursors.at(-1),secondPage);
    assert.deepEqual(calls,[receiptPath]);
    if (!hasTouch) assert.equal(await rows.nth(100).evaluate(node => document.activeElement === node),true);
    await confirmNoOverflow(page);
    if (hasTouch) {
      await page.reload();
      await more.waitFor();
      heldPage = { started:Promise.withResolvers(), release:Promise.withResolvers() };
      try {
        await activate();
        await heldPage.started.promise;
        assert.equal(await more.getAttribute('aria-disabled'),'true');
        const beforeSecondTap = cursors.length;
        await more.evaluate(button => button.click());
        assert.equal(cursors.length,beforeSecondTap);
        await page.getByRole('searchbox', {name:'Search Payment Hub'}).fill('BANK-72');
        await rows.nth(1).waitFor({state:'detached'});
        await rows.first().getByText('BANK-72', {exact:true}).waitFor();
        assert.equal(await rows.count(),1);
        assert.equal(await more.count(),0);
      } finally { heldPage.release.resolve(); }
      assert.equal(await rows.count(),1);
    }
    await context.close();
  }
});

test('a branch order shows only its own Live reservation when Sandbox is selected', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture);
  const branch = { id:'market', name:'Market', address:'10 Fixture Lane', postcode:'NR1 1AA' };
  await db.batch([
    db.prepare("UPDATE quickbooks_settings SET active_environment='sandbox'"),
    db.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.locations',json(?)) WHERE kind='customer' AND id=?`)
      .bind(JSON.stringify([branch]), customer),
    db.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.locationId',?) WHERE kind='order' AND id=?`).bind(branch.id, orderOne),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  const route = scope => hub + '/invoices?' + new URLSearchParams({ customer, branch:scope, order:orderOne });
  const detail = page.locator('.ph-record-detail');
  await page.goto(route(branch.id));
  await detail.getByText('Payment reserved', { exact:true }).waitFor();
  const reservation = detail.locator('.ph-balances > div').filter({hasText:'Reserved for this order'});
  assert.equal(await reservation.locator('dd').innerText(), '£132.00');
  assert.equal(await detail.getByText('Account still due', { exact:true }).count(), 0);
  assert.equal(await detail.getByText('Available credit', { exact:true }).count(), 0);
  const href = await detail.getByRole('link', { name:'BANK-72' }).getAttribute('href');
  assert.match(href, /env=production/);
  assert.match(href, new RegExp(`realmId=${realm}`));
  await page.goto(route('all'));
  await detail.getByText('Available credit', { exact:true }).waitFor();
  assert.equal(await detail.locator('.ph-balances > div').filter({hasText:'Available credit'}).locator('dd').innerText(), '£24.00');
  assert.equal(await detail.getByText('Account still due', { exact:true }).count(), 1);
  await db.prepare("UPDATE qb_payment_sync SET phase='snapshot' WHERE environment='production'").run();
  await page.reload();
  const available = detail.locator('.ph-balances > div').filter({hasText:'Available credit'}).locator('dd');
  await available.getByText('£24.00', { exact:true }).waitFor();
  await db.prepare("UPDATE quickbooks_environment_mappings SET data='{}' WHERE environment='production'").run();
  await page.reload();
  await available.getByText('Unconfirmed', { exact:true }).waitFor();
  assert.equal(await reservation.locator('dd').innerText(), 'Unconfirmed');
});

test('invoice actions fit together on phone and scroll independently of a long desktop register', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture), now = Date.now();
  const address = {name:'Maple & Rye',address:'10 Fixture Lane',postcode:'NR1 1AA',vatNumber:''};
  const orderId = 'WS-' + 'A1'.repeat(16);
  const base = {orderId,customerId:customer,invoiceDate:today,supplyDate:today,dueDate:today,billTo:address,
    seller:{...address,legalName:'Strangers Coffee'},paymentTerms:{id:'net-30',label:'30 days',note:''},
    totals:{grossPence:1700,netPence:1700,vatPence:0},vatBreakdown:[],priceBasis:'inclusive',lines:[]};
  const addInvoice = (number, data) => db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES(?,?,?,?,?,?,'Fixture Admin') RETURNING seq`).bind(number,data.orderId,customer,number,JSON.stringify(data),now).first('seq');
  const short = await addInvoice('INV-LAYOUT-SHORT', base);
  const tall = await addInvoice('INV-LAYOUT-TALL', {...base,orderId:orderTwo,orderReference:'WS-1043'});
  const exportId = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,
    request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES('production',?,'Fixture Live','',?,'fixture-layout','fixture','{}','fixture','fixture','fixture',?,'[]','live-fixture',1,'linked','6400',?,?) RETURNING id`)
    .bind(realm,tall,JSON.stringify({candidate:{...base,orderId:orderTwo,number:'INV-LAYOUT-TALL',customerRef:'23'}}),now,now).first('id');
  await db.batch([
    db.prepare(`UPDATE qb_payment_reservations SET status='released',amount_pence=0,version=version+1 WHERE order_id=?`).bind(orderTwo),
    db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date)
      VALUES(?,'paid',0,1700,?,?,?)`).bind(exportId,now,now,today),
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<34)
      INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      SELECT 'LAYOUT-FILLER-'||i,printf('WS-%032d',i+10),?,'fixture-invoice-'||i,
        json_set(?,'$.orderId',printf('WS-%032d',i+10)),?,'Fixture Admin' FROM seq`).bind(customer,JSON.stringify(base),now-1000),
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 100 UNION ALL SELECT i+1 FROM seq WHERE i<116)
      INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,
        reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      SELECT 'production',?,CAST(i AS TEXT),'live-fixture',1,'23','Maple & Rye','LAYOUT-RECEIPT-'||i,?,'GBP',100,0,'cash','applied','',0,?,?,?,
        'layout-payment-'||i,'fixture' FROM seq`).bind(realm,today,now,now,now),
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 100 UNION ALL SELECT i+1 FROM seq WHERE i<116)
      INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
      SELECT 'production',?,CAST(i AS TEXT),0,0,'Invoice','6400',100 FROM seq`).bind(realm),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const targetBoxIsClear = control => control.evaluate(node => {
    const {top,bottom,left,width,height} = node.getBoundingClientRect();
    const bar = document.getElementById('tabBar');
    return top>=0 && bottom<=(bar.getClientRects().length ? bar.getBoundingClientRect().top : innerHeight)
      && node.contains(document.elementFromPoint(left+width/2,top+height/2));
  });

  const phone = await openLocalBrowser(fixture,browser,{width:390,height:844},true,{hasTouch:true});
  const mobile = await phone.newPage();
  await mobile.goto(hub + '/invoices?invoice=' + short);
  const mobileDetail = mobile.locator('.ph-record-detail');
  const reference = mobileDetail.getByRole('link',{name:orderId,exact:true});
  await reference.waitFor();
  assert.equal(await reference.getAttribute('href'), '#payment-hub?order=' + orderId);
  const selection = await reference.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return {reference:range.toString(),lines:Array.from(range.getClientRects()).filter(rect => rect.width).length};
  });
  assert.deepEqual(selection,{reference:orderId,lines:1});
  const geometry = await mobileDetail.locator('.ph-record-actions>.btn').evaluateAll(buttons => buttons.map(node => {
    const {height,top,width} = node.getBoundingClientRect();
    return [Math.round(top),Math.round(width),Math.round(height)];
  }));
  assert.equal(geometry.length,2);
  assert.ok(geometry[0][2]>=40);
  assert.deepEqual(geometry[1],geometry[0]);
  await mobileDetail.getByRole('link', {name:'Billing account',exact:true}).waitFor();

  const accountTools = mobile.getByRole('navigation',{name:'Invoice account tools'});
  await mobileDetail.getByRole('button', { name:'Back to invoices' }).click();
  const toolsButton = accountTools.getByText('More', { exact:true });
  await toolsButton.scrollIntoViewIfNeeded();
  const initialHeight = (await accountTools.boundingBox()).height;
  await toolsButton.click();
  await accountTools.getByRole('link',{name:'Customer tabs'}).waitFor();
  assert.equal((await accountTools.boundingBox()).height, initialHeight);
  const billing = accountTools.getByRole('link',{name:'Billing accounts',exact:true});
  const billingImport = accountTools.getByRole('link',{name:'Import account emails',exact:true});
  assert.equal(await billingImport.getAttribute('href'), '#payment-hub/invoices?tool=account-emails');
  assert.ok(await billingImport.evaluate(node => node.getBoundingClientRect().height>=40));
  await billing.focus();
  assert.equal(await targetBoxIsClear(billing),true);
  assert.equal(await billingImport.isVisible(),false, 'moving focus out of a menu closes it');
  await toolsButton.click();
  await billingImport.focus();
  assert.equal(await targetBoxIsClear(billingImport),true, JSON.stringify(await billingImport.boundingBox()));
  await confirmNoOverflow(mobile);
  await mobile.keyboard.press('Escape');
  assert.equal(await billingImport.isVisible(),false);
  assert.equal(await toolsButton.evaluate(node => document.activeElement === node),true);
  await mobile.locator('[data-act="wh-invoice-open"][data-selected="true"]').click();
  await mobile.getByRole('button',{name:'Hide figures',exact:true}).click();
  assert.equal(await reference.count(),0);
  assert.equal(await mobileDetail.locator(`a[href="#payment-hub?order=${orderId}"]`).isVisible(),false);
  await phone.close();

  const desktop = await openLocalBrowser(fixture,browser,{width:1440,height:920},true);
  const page = await desktop.newPage();
  await page.goto(hub + '/invoices?invoice=' + tall);
  const pane = page.locator('.ph-register-detail');
  await pane.getByRole('link',{name:'WS-1043',exact:true}).waitFor();
  await pane.getByRole('heading',{name:'Related receipts'}).waitFor();
  await page.locator('.ph-register').evaluate(node => node.scrollIntoView({block:'start'}));
  const geometryBefore = await pane.evaluate(node => ({
    innerHeight:node.clientHeight,innerContent:node.scrollHeight,pageY:window.scrollY,pageHeight:document.documentElement.scrollHeight,
  }));
  assert.ok(geometryBefore.innerContent>geometryBefore.innerHeight+100);
  assert.ok(geometryBefore.pageHeight-geometryBefore.pageY>2*920);
  assert.equal(await targetBoxIsClear(pane.getByRole('link',{name:'Billing account',exact:true})),true);
  await pane.evaluate(node => { node.scrollTop=node.scrollHeight; });
  for (const control of [pane.getByRole('button',{name:'Open invoice'}),pane.getByRole('link',{name:'PDF'})]) {
    assert.equal(await targetBoxIsClear(control),true);
  }
  assert.equal(await page.evaluate(() => window.scrollY),geometryBefore.pageY);
  await page.locator('.ph-register-queue').getByRole('button',{name:/INV-LAYOUT-TALL/}).click();
  await pane.getByRole('heading',{name:'Related receipts'}).waitFor();
  assert.equal(await pane.evaluate(node => node.scrollTop),0);
  await confirmNoOverflow(page);
});

test('invoice search, detail and CSV agree on the selected customer branch', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture);
  const branch = { id:'market', name:'Market', address:'10 Fixture Lane', postcode:'NR1 1AA' };
  const address = { name:'Maple & Rye', address:branch.address, postcode:branch.postcode, vatNumber:'' };
  const invoiceOrder = async (orderId, reference, locationId, number, amount) => {
    const now = Date.now();
    await db.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.locationId',?),version=version+1 WHERE kind='order' AND id=?`)
      .bind(locationId, orderId).run();
    const invoice = { orderId, customerId:customer, orderReference:reference, invoiceDate:today, supplyDate:today, dueDate:today,
      billTo:address, seller:{ ...address, legalName:'Strangers Coffee' }, paymentTerms:{ id:'net-30', label:'30 days', note:'' },
      paymentInstructions:'', deliveryLocation:{ id:locationId, name:locationId === branch.id ? branch.name : 'Primary' },
      totals:{ grossPence:amount, netPence:amount, vatPence:0 }, vatBreakdown:[],
      lines:[{ kind:'coffee', description:'House coffee', quantity:1, rateId:'zero', rateLabel:'Zero rated', ratePence:0,
        unitPricePence:amount, grossPence:amount, netPence:amount, vatPence:0 }], priceBasis:'inclusive' };
    return db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,?,?,?,?,'Fixture Admin') RETURNING seq`).bind(number, orderId, customer, number, JSON.stringify(invoice), now).first('seq');
  };
  await db.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.locations',json(?)) WHERE kind='customer' AND id=?`)
    .bind(JSON.stringify([branch]), customer).run();
  const matching = await invoiceOrder(orderOne, 'WS-1042', branch.id, 'INV-1042', 13200);
  const unrelated = await invoiceOrder(orderTwo, 'WS-1043', 'primary', 'INV-1043', 2400);
  const scope = `customer=${customer}&branch=${branch.id}`;
  const get = path => fixture.request(admin, `/api/admin/wholesale/invoices${path}`, 'GET', undefined, fixture.cookie);
  const list = await get(`?${scope}&q=WS-1042&queue=open`);
  assert.equal(list.status, 200);
  const contents = await list.json();
  assert.deepEqual(contents.invoices.map(invoice => invoice.id), [matching]);
  assert.equal(contents.summary.outstandingPence, 13200);
  const detail = await get(`/${matching}?${scope}`);
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.evidence.receiptReservations[0].paymentId, '72');
  assert.equal(Object.hasOwn(detailBody.invoice, 'receiptReservations'), false);
  assert.equal((await get(`/${unrelated}?${scope}`)).status, 404);
  const csv = await get(`/register.csv?period=${today.slice(0,7)}&${scope}`);
  assert.equal(csv.status, 200);
  const body = await csv.text();
  assert.match(body, /INV-1042/);
  assert.doesNotMatch(body, /INV-1043/);
});

test('whole account keeps earlier invoices due and reserved receipts separate from available credit', {timeout:60_000}, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture);
  const address = {name:'Maple & Rye',address:'10 Fixture Lane',postcode:'NR1 1AA',vatNumber:''};
  const invoice = {
    orderId:orderTwo, customerId:customer, orderReference:'WS-1043', invoiceDate:today, supplyDate:today, dueDate:today,
    billTo:address, seller:{...address,legalName:'Strangers Coffee'}, paymentTerms:{id:'net-30',label:'30 days',note:''},
    totals:{grossPence:10000,netPence:10000,vatPence:0}, vatBreakdown:[], priceBasis:'inclusive', lines:[],
  };
  await db.batch([
    db.prepare("UPDATE qb_payment_receipts SET total_pence=13200,unapplied_pence=13200 WHERE payment_id='72'"),
    db.prepare("UPDATE qb_payment_reservations SET status='released',amount_pence=0,version=version+1 WHERE order_id=?").bind(orderTwo),
    db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES('INV-1038',?,?,?, ?,?,'Fixture Admin')`).bind(orderTwo,customer,'earlier-invoice',JSON.stringify(invoice),Date.now()),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture,browser,{width:1440,height:920},true);
  const page = await context.newPage();
  const account = hub + '/invoices?customer=' + customer;
  await page.goto(account + '&branch=all');
  await page.locator('section').filter({has:page.getByRole('heading',{name:'Ledger totals',exact:true})})
    .getByText('£100.00',{exact:true}).first().waitFor();
  const position = page.getByRole('region',{name:'Financial position'});
  const amount = label => position.locator('dt').filter({hasText:new RegExp('^' + label + '$')}).locator('xpath=following-sibling::dd');
  await amount('Tracked outstanding').getByText('£100.00',{exact:true}).waitFor();
  await amount('Confirmed unapplied receipts').getByText('£132.00',{exact:true}).waitFor();
  await amount('Reserved for orders').getByText('£132.00',{exact:true}).waitFor();
  await amount('Available credit').getByText('£0.00',{exact:true}).waitFor();
  await position.getByRole('link',{name:'View account payments'}).click();
  await page.waitForURL(url => url.hash === '#payment-hub/payments?env=production&realmId=' + realm + '&accountId=' + customer);
  await page.getByRole('button',{name:/BANK-72/}).waitFor();
  assert.equal(await page.getByText('BANK-73',{exact:true}).count(),0);
  await page.goto(account + '&branch=primary');
  await page.getByRole('link',{name:'Whole account',exact:true}).waitFor();
  assert.equal(await page.getByRole('region',{name:'Financial position'}).count(),0);
});

test('receipt sync shows live activity, respects reduced motion and settles without taking focus', {timeout:60_000}, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await seedLedger(fixture);
  await db.prepare("DELETE FROM qb_payment_sync WHERE environment='production'").run();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:390,height:844}, true, {hasTouch:true});
  const page = await context.newPage();
  const {promise: postStarted, resolve: started} = Promise.withResolvers();
  const {promise: releasePost, resolve: release} = Promise.withResolvers();
  t.after(() => release());
  let posts = 0, unavailable = false;
  await page.route(`**${receiptPath}/sync?*`, async route => {
    if (route.request().method() !== 'POST') {
      return unavailable ? route.fulfill({status:503,json:{message:'Fixture status unavailable'}}) : route.fallback();
    }
    posts++;
    started();
    await releasePost;
    await route.fulfill({status:202,json:{queued:true}});
  });
  await page.goto(hub + '/payments?queue=reserved');
  await waitForView(page, 'Payments');
  await page.locator('#phPaymentSyncToggle').click();
  const card = page.locator('.ph-coverage');
  const status = card.getByRole('status');
  const check = card.getByRole('button', {name:'Check for receipts'});
  const progress = card.getByRole('progressbar', {name:'Full receipt history check'});
  const animation = () => status.locator('svg').evaluate(icon => getComputedStyle(icon).animationName);
  const poll = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await status.getByText('Waiting for the first receipt check.').waitFor();
  assert.equal(await progress.count(), 0);
  assert.equal(await animation(), 'none');
  await check.click();
  await postStarted;
  await status.getByText('Requesting receipt sync…').waitFor();
  assert.equal(await check.getAttribute('aria-disabled'), 'true');
  await check.press('Enter');
  assert.equal(posts, 1);
  const now = Date.now();
  await db.batch([
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,lease_owner,lease_until,snapshot_count,position)
      VALUES('production',?,'live-fixture',1,'snapshot',?,'fixture',?,10998,8576)`).bind(realm,now,now+60_000),
    db.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at,state)
      VALUES('unrelated','production',?,'Payment','39','check',?,?,'paused')`).bind(realm,now,now),
    db.prepare(`INSERT INTO qb_payment_sync_recent(environment,realm_id,connection_generation,connection_version,from_day,
      scan_started_at,snapshot_count,position,complete) VALUES('production',?,'live-fixture',1,?,?,454,455,1)`).bind(realm,today,now),
  ]);
  release();
  await status.getByText('Receipt sync is in progress.').waitFor();
  await card.getByText('8,575 of 10,998 receipts checked', {exact:true}).waitFor();
  await card.getByText('454 receipts checked', {exact:true}).waitFor();
  assert.equal(await progress.getAttribute('value'), '8575');
  assert.equal(await progress.getAttribute('max'), '10998');
  assert.equal(await progress.getAttribute('aria-valuetext'), '8,575 of 10,998 receipts checked');
  assert.equal(await card.getByText(/No successful receipt sync/).count(), 0);
  assert.notEqual(await animation(), 'none');
  await capture(page, 'phone-receipt-sync-running');
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await animation(), 'none');
  await status.getByText('Receipt sync is in progress.').waitFor();
  await page.emulateMedia({reducedMotion:'no-preference'});
  unavailable = true;
  await poll();
  await status.getByText('Receipt sync status is temporarily unavailable.').waitFor();
  assert.equal(await progress.isVisible(), true);
  assert.equal(await card.getByText(/Last successful sync/).count(), 0);
  unavailable = false;
  await db.prepare("UPDATE qb_payment_sync SET lease_owner=NULL,lease_until=0,next_at=?,position=10999 WHERE environment='production'")
    .bind(now+60_000).run();
  await poll();
  await status.getByText('Receipt sync is waiting for the next batch.').waitFor();
  await card.getByText('All 10,998 receipts checked', {exact:true}).waitFor();
  await card.getByText('Full coverage is still unconfirmed.', {exact:true}).waitFor();
  assert.equal(await progress.count(), 0);
  assert.notEqual(await animation(), 'none');
  const menu = page.getByRole('navigation', { name:'Payment Hub views' }).getByRole('link', { name:'Payments', exact:true });
  await menu.focus();
  const finished = Date.now();
  await db.batch([
    db.prepare(`UPDATE qb_payment_sync SET phase='cdc',covered_from=?,covered_through=?,last_success_at=? WHERE environment='production'`)
      .bind(today,finished,finished),
    db.prepare("UPDATE qb_payment_receipts SET reference='BANK-72-UPDATED' WHERE payment_id='72'"),
  ]);
  const syncResponse = page.waitForResponse(response => new URL(response.url()).pathname === receiptPath + '/sync' && response.request().method() === 'GET');
  await poll();
  const finalStatus = await (await syncResponse).json();
  assert.equal(finalStatus.sync.historyComplete, true);
  assert.equal(finalStatus.sync.activity, 'idle');
  await status.getByText('Receipt sync is up to date.').waitFor();
  assert.equal(await animation(), 'none');
  assert.equal(await check.getAttribute('aria-disabled'), 'false');
  assert.equal(await menu.evaluate(element => element === document.activeElement), true);
  await card.getByText(/Last successful sync/).waitFor();
  assert.equal(await page.locator('.ph-receipts-header [aria-label="Reserved"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByRole('button', {name:/BANK-72-UPDATED/}).count(), 0);
  await card.getByRole('button', {name:'Show updated receipts'}).click();
  await page.getByRole('button', {name:/BANK-72-UPDATED/}).waitFor();
  assert.equal(await card.getByRole('button', {name:'Show updated receipts'}).count(), 0);
  await page.locator('#phPaymentSyncToggle').click();
  const history = card.locator('[data-sync-history]');
  const lastSuccessfulSync = await history.innerText();
  unavailable = true;
  await poll();
  await status.getByText('Receipt sync status is temporarily unavailable.').waitFor();
  assert.equal(await history.innerText(), lastSuccessfulSync);
  await confirmNoOverflow(page);
});
