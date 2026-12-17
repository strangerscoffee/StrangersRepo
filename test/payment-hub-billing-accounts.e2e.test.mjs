import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const hub = admin + '/#payment-hub';
const shortBusiness = 'Acacia';
const longBusiness = 'Starlight International Coffee and Hospitality Partnership';
const longBusinessId = 'starlight';
const invoiceBusiness = 'Beech Coffee Services <Wholesale> & Sons';
const invoiceNumber = 'INV-FIXTURE-BILLING';

async function seedAccounts(fixture) {
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  await db.batch([
    ['acacia', shortBusiness, 'acacia'],
    ['beech', invoiceBusiness, 'beech'],
    [longBusinessId, longBusiness, 'starlight'],
  ].map(([id, business, contact]) => db.prepare(
    "INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)"
  ).bind(id, JSON.stringify({
    business, status:'Active', address:'10 Fixture Lane', postcode:'NR1 1AA',
    accountsEmail:contact + '@accounts.fixture.invalid',
  }), now)));

  const date = new Date(now).toISOString().slice(0, 10);
  const billTo = { name:invoiceBusiness, address:'10 Fixture Lane', postcode:'NR1 1AA', vatNumber:'' };
  const totals = { grossPence:1700, netPence:1700, vatPence:0 };
  const invoice = {
    orderId:'WS-' + '1'.repeat(32), customerId:'beech', orderReference:'WS-1042',
    invoiceDate:date, supplyDate:date, dueDate:date, billTo,
    seller:{ ...billTo, legalName:'Strangers Coffee' },
    paymentTerms:{ id:'net-30', label:'30 days', note:'' },
    totals, vatBreakdown:[], priceBasis:'inclusive',
    lines:[{ kind:'coffee', description:'House coffee', quantity:1, rateId:'zero', rateLabel:'Zero rated',
      ratePence:0, unitPricePence:1700, ...totals }],
  };
  return db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES(?,?,?,?,?,?,'Fixture Admin') RETURNING seq`)
    .bind(invoiceNumber, invoice.orderId, invoice.customerId, invoiceNumber, JSON.stringify(invoice), now).first('seq');
}

async function capture(page, file) {
  const directory = process.env.PAYMENT_HUB_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive:true });
  await page.screenshot({ animations:'disabled', path:directory + '/' + file + '.png' });
}

const heading = (page, name) => page.getByRole('heading', { name, exact:true });
const searchBox = page => page.getByRole('searchbox', { name:'Search billing accounts' });
const accountRow = (page, name) => page.getByRole('button', { name:new RegExp('^' + name) });

async function enterDirectory(page) {
  await page.goto(hub);
  await page.getByRole('navigation', { name:'Payment Hub views' }).getByRole('link', { name:'Invoices', exact:true }).click();
  await page.getByRole('navigation', { name:'Invoice account tools' })
    .getByRole('link', { name:'Billing accounts', exact:true }).click();
  await heading(page, 'Billing accounts').waitFor();
}

async function openDirectory(page) {
  await enterDirectory(page);
  await accountRow(page, shortBusiness).waitFor();
}

async function checkTouchTarget(control) {
  await control.scrollIntoViewIfNeeded();
  const bounds = await control.evaluate(node => {
    const { left, right, top, bottom, height } = node.getBoundingClientRect();
    const tabBar = document.getElementById('tabBar');
    const visibleBottom = !node.closest('#sheet') && tabBar?.getClientRects().length ? tabBar.getBoundingClientRect().top : innerHeight;
    return { left, right, top, bottom, height, visibleBottom, width:innerWidth,
      hit:node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) };
  });
  assert.ok(bounds.height >= 44, JSON.stringify(bounds));
  assert.ok(bounds.left >= 0 && bounds.right <= bounds.width && bounds.top >= 0 && bounds.bottom <= bounds.visibleBottom,
    JSON.stringify(bounds));
  assert.ok(bounds.hit, JSON.stringify(bounds));
}

async function checkNoOverflow(page) {
  const dimensions = await page.evaluate(() => ({
    documentWidth:document.documentElement.scrollWidth, viewportWidth:innerWidth,
  }));
  assert.ok(dimensions.documentWidth <= dimensions.viewportWidth, JSON.stringify(dimensions));
}

async function checkDirectoryControls(page) {
  const layout = await page.locator('.w-invoicing').evaluate(hub => {
    const mast = hub.querySelector('.ph-mast').getBoundingClientRect();
    const shell = hub.getBoundingClientRect();
    const footer = hub.querySelector('[aria-label="Billing account tools"]');
    const actions = [hub.querySelector('.ph-tool-back'), hub.querySelector('.ph-mast-privacy'), ...footer.querySelectorAll(':scope > .btn')];
    return {
      inset: mast.left - shell.left,
      backLeft: actions[0].getBoundingClientRect().left - shell.left,
      gap: parseFloat(getComputedStyle(footer).columnGap),
      actions: actions.map(control => {
        const { width, height, left, right } = control.getBoundingClientRect();
        return { width, height, left, right, radius: getComputedStyle(control).borderTopLeftRadius, clipped: control.scrollWidth > control.clientWidth + 1 };
      }),
      viewport: innerWidth,
    };
  });
  assert.ok(layout.inset >= 14, JSON.stringify(layout));
  assert.equal(layout.backLeft, layout.inset);
  assert.equal(layout.gap, 8);
  for (const action of layout.actions) {
    assert.equal(action.radius, '10px');
    assert.ok(Math.round(action.width) >= 44 && Math.round(action.height) >= 44, JSON.stringify(action));
    assert.ok(action.left >= 0 && action.right <= layout.viewport && !action.clipped, JSON.stringify(action));
  }
}

async function checkSheetHeader(page) {
  await page.locator('#sheet').evaluate(async node => {
    await Promise.allSettled(node.getAnimations().map(animation => animation.finished));
  });
  const mast = await page.locator('.ph-shell-head').boundingBox();
  const header = await page.locator('#sheet .wi-head').boundingBox();
  assert.ok(header.y >= mast.y + mast.height - 1, JSON.stringify({ mast, header }));
}

test('Billing account paging keeps the selected details, handles retries and opens invoices from the directory', { timeout:45_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedAccounts(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:1440, height:920 }, true);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const accounts = '/api/admin/wholesale/invoicing/accounts';
  const first = { id:'beech', business:invoiceBusiness, balancePence:1700, openCount:1 };
  const second = { id:'acacia', business:shortBusiness, balancePence:0, unconfirmed:1 };
  const reads = [];
  let details = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === accounts + '/beech') details++; });
  await page.route(url => url.pathname === accounts, route => {
    const cursor = new URL(route.request().url()).searchParams.get('after');
    reads.push(cursor);
    if (reads.length === 2) return route.fulfill({ status:503, json:{ message:'Report temporarily unavailable' } });
    return route.fulfill({ json:{ includeDirectory:true, customerDirectory:true, accounts:cursor ? [first, second] : [first], next:cursor ? null : 'first' } });
  });
  await enterDirectory(page);
  const preview = page.locator('[data-iw-account-detail]');
  await heading(preview, invoiceBusiness).waitFor();
  const more = page.getByRole('button', { name:'More accounts' });
  await more.press('Enter');
  await page.getByText('Couldn’t load more billing accounts. Try again.').waitFor();
  await more.press('Enter');
  const next = accountRow(page, shortBusiness);
  await next.waitFor();
  assert.equal(await next.evaluate(node => node === document.activeElement), true);
  assert.match(await next.innerText(), /Unconfirmed/);
  assert.doesNotMatch(await next.innerText(), /£0\.00/);
  assert.equal(await accountRow(page, invoiceBusiness).count(), 1);
  assert.equal(details, 1, 'paging does not request the selected account again');
  assert.deepEqual(reads, [null, 'first', 'first']);
  await preview.getByRole('button', { name:'Open invoice', exact:true }).click();
  await heading(page.locator('#sheet'), invoiceNumber).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name:'Back to Invoices' }).click();
  await page.getByRole('navigation', { name:'Invoice account tools' }).getByRole('link', { name:'Billing accounts', exact:true }).click();
  await more.waitFor();
  assert.deepEqual(reads, [null, 'first', 'first', null], 'reopening the directory refreshes its totals');
  await page.getByRole('link', { name:'Import emails', exact:true }).click();
  const accountLink = page.locator('.iw-account-list a').filter({ hasText:invoiceBusiness });
  assert.equal(await accountLink.getAttribute('href'), '#payment-hub/invoices?tool=account&customer=beech&branch=all');
});

test('Billing accounts uses a single phone pane and preserves the desktop directory', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const invoiceId = await seedAccounts(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());

  const phone = await openLocalBrowser(fixture, browser, { width:390, height:844 }, true, { hasTouch:true });
  const mobile = await phone.newPage();
  await mobile.emulateMedia({ colorScheme:'dark' });
  await openDirectory(mobile);
  await checkDirectoryControls(mobile);
  await capture(mobile, 'billing-accounts-phone-list');
  assert.equal(await heading(mobile, 'Billing details').isVisible(), false);
  const search = searchBox(mobile);
  const chosen = accountRow(mobile, longBusiness);
  await checkTouchTarget(chosen);
  await search.fill('hospitality');
  await accountRow(mobile, shortBusiness).waitFor({ state:'hidden' });
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  await chosen.tap();

  const sheet = mobile.locator('#sheet');
  const details = heading(sheet, 'Billing account');
  await details.waitFor();
  await sheet.getByText(longBusiness, { exact:true }).waitFor();
  await checkSheetHeader(mobile);
  await capture(mobile, 'billing-accounts-phone-detail');
  assert.equal(await heading(mobile.locator('#main'), 'Billing details').isVisible(), false);
  await checkNoOverflow(mobile);
  const back = sheet.getByRole('button', { name:'Back', exact:true });
  const statement = sheet.getByRole('button', { name:'Preview statement' });
  const schedule = sheet.getByRole('button', { name:'Billing schedule' });
  for (const control of [back, statement, schedule]) await checkTouchTarget(control);

  await statement.tap();
  await heading(sheet, 'Account statement').waitFor();
  await checkSheetHeader(mobile);
  await back.tap();
  await details.waitFor();
  await schedule.tap();
  await heading(sheet, 'Billing schedule').waitFor();
  await checkSheetHeader(mobile);
  await back.tap();
  await details.waitFor();

  await back.tap();
  await details.waitFor({ state:'hidden' });
  await chosen.waitFor();
  assert.equal(await search.inputValue(), 'hospitality');
  await chosen.and(mobile.locator(':focus')).waitFor();
  await search.fill('nonexistent example');
  await mobile.getByText('No matching billing accounts.', { exact:true }).waitFor();
  assert.equal(await search.isVisible(), true);
  assert.equal(await details.isVisible(), false);
  await checkNoOverflow(mobile);
  await search.fill('');
  await accountRow(mobile, shortBusiness).waitFor();

  const narrow = await openLocalBrowser(fixture, browser, { width:320, height:700 }, true, { hasTouch:true });
  const narrowPage = await narrow.newPage();
  await narrowPage.goto(hub + '/invoices?tool=accounts');
  await accountRow(narrowPage, shortBusiness).waitFor();
  await checkDirectoryControls(narrowPage);
  await accountRow(narrowPage, shortBusiness).tap();
  const narrowSheet = narrowPage.locator('#sheet');
  const shortTitle = narrowSheet.getByText(shortBusiness, { exact:true });
  await shortTitle.waitFor();
  await checkSheetHeader(narrowPage);
  assert.equal(await shortTitle.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
      .map(rect => Math.round(rect.top)).filter((top, index, rows) => rows.indexOf(top) === index).length;
  }), 1);
  await checkNoOverflow(narrowPage);
  await checkTouchTarget(narrowSheet.getByRole('button', { name:'Preview statement' }));

  await narrowPage.goto(hub + '/invoices?tool=legacy-account&customer=' + longBusinessId);
  const legacyOpener = narrowPage.getByRole('button', { name:'Open account statement and schedule' });
  await checkTouchTarget(legacyOpener);
  await legacyOpener.tap();
  await narrowSheet.getByText(longBusiness, { exact:true }).waitFor();
  await checkNoOverflow(narrowPage);
  await narrowSheet.getByRole('button', { name:'Back', exact:true }).tap();
  await legacyOpener.and(narrowPage.locator(':focus')).waitFor();

  await narrowPage.setViewportSize({ width:700, height:900 });
  await narrowPage.goto(hub + '/invoices?tool=accounts');
  await accountRow(narrowPage, shortBusiness).waitFor();
  assert.equal(await heading(narrowPage, 'Billing details').isVisible(), false);
  await checkNoOverflow(narrowPage);

  const desktop = await openLocalBrowser(fixture, browser, { width:1120, height:920 }, true);
  const page = await desktop.newPage();
  await openDirectory(page);
  await checkDirectoryControls(page);
  await heading(page, shortBusiness).waitFor();
  const desktopSearch = searchBox(page);
  const desktopDetail = heading(page, 'Billing details');
  assert.ok((await desktopSearch.boundingBox()).x < (await desktopDetail.boundingBox()).x);
  await accountRow(page, longBusiness).click();
  await heading(page, longBusiness).waitFor();
  assert.equal(await desktopSearch.isVisible(), true);
  assert.equal(await page.locator('#sheet').isVisible(), false);
  await checkNoOverflow(page);
  await capture(page, 'billing-accounts-desktop');

  await page.setViewportSize({ width:1024, height:920 });
  assert.ok((await desktopSearch.boundingBox()).x < (await desktopDetail.boundingBox()).x);
  await checkNoOverflow(page);
  await desktopSearch.fill('no such account');
  await page.getByText('No matching billing accounts.', { exact:true }).waitFor();
  assert.equal(await desktopDetail.isVisible(), false);
  await checkNoOverflow(page);

  await mobile.goto(hub + '/invoices?invoice=' + invoiceId);
  await mobile.locator('.ph-register-detail').getByRole('button', { name:'Open invoice', exact:true }).tap();
  const invoiceHeading = heading(sheet, invoiceNumber);
  await invoiceHeading.waitFor();
  await sheet.getByRole('button', { name:'Billing account', exact:true }).tap();
  await details.waitFor();
  await sheet.getByText(invoiceBusiness, { exact:true }).waitFor();
  await statement.tap();
  await heading(sheet, 'Account statement').waitFor();
  await back.tap();
  await details.waitFor({ timeout:10_000 });
  await sheet.getByText(invoiceBusiness, { exact:true }).waitFor();
  await back.tap();
  await invoiceHeading.waitFor();
});

test('Hide figures shields the account statement from view and the accessibility tree', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedAccounts(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const sensitive = /Beech Coffee Services|beech@accounts\.fixture\.invalid|10 Fixture Lane|INV-FIXTURE-BILLING|£17\.00/;
  for (const width of [390, 1280]) {
    const context = await openLocalBrowser(fixture, browser, { width, height:844 }, true, { hasTouch:width < 500 });
    try {
      const page = await context.newPage();
      await page.goto(hub + '/invoices?tool=legacy-account&customer=beech');
      await page.getByRole('button', { name:'Hide figures', exact:true }).click();
      await page.getByRole('button', { name:'Open account statement and schedule', exact:true }).click();
      const sheet = page.locator('#sheet');
      await sheet.getByRole('button', { name:'Preview statement', exact:true }).click();
      await heading(sheet, 'Account statement').waitFor();
      assert.doesNotMatch(await sheet.ariaSnapshot(), sensitive);
      assert.doesNotMatch(await sheet.innerText(), sensitive);
      assert.match(await sheet.getByRole('link', { name:'Download PDF', exact:true }).getAttribute('href'), /\/statement\/pdf\?review=/);
      await sheet.getByRole('button', { name:'Reveal figures', exact:true }).click();
      assert.match(await sheet.ariaSnapshot(), /beech@accounts\.fixture\.invalid/);
      assert.match(await sheet.ariaSnapshot(), /INV-FIXTURE-BILLING/);
      await sheet.getByRole('button', { name:'Back', exact:true }).click();
      await heading(sheet, 'Billing account').waitFor();
    } finally { await context.close(); }
  }
});

test('Billing account details can fail, retry or switch without losing the directory', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedAccounts(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const path = '/api/admin/wholesale/invoicing/accounts/';
  for (const width of [390, 1280]) {
    const phone = width === 390;
    const context = await openLocalBrowser(fixture, browser, { width, height:844 }, true, { hasTouch:phone });
    const failing = Promise.withResolvers(), fail = Promise.withResolvers();
    const stale = Promise.withResolvers(), releaseStale = Promise.withResolvers(), staleDelivered = Promise.withResolvers();
    const expected = Promise.withResolvers();
    let acaciaReads = 0, beechReads = 0;
    try {
      await context.route(url => url.pathname === path + 'acacia', async route => {
        if (++acaciaReads > 1) return route.fallback();
        failing.resolve();
        await fail.promise;
        await route.fulfill({ status:503, json:{ message:'Fixture account read failed' } });
      });
      await context.route(url => url.pathname === path + longBusinessId, async route => {
        stale.resolve();
        await releaseStale.promise;
        await route.fulfill({ status:503, json:{ message:'Fixture stale account failure' } });
        staleDelivered.resolve();
      });
      await context.route(url => url.pathname === path + 'beech', route => {
        if (++beechReads === 2) expected.resolve();
        return route.fallback();
      });
      const page = await context.newPage();
      await openDirectory(page);
      const first = accountRow(page, shortBusiness);
      const backToInvoices = page.getByRole('link', { name:'Back to Invoices' });
      const pendingDetails = page.locator(phone ? '[data-iw-account-feedback]' : '[data-iw-account-detail] [role="status"]')
        .filter({ hasText:'Loading billing details…' });
      if (phone) {
        assert.equal(acaciaReads, 0, 'a phone loads details only when an account is opened');
        await first.tap();
      }
      await failing.promise;
      await pendingDetails.waitFor();
      assert.equal(await searchBox(page).isVisible(), true);
      assert.equal(await backToInvoices.isVisible(), true);
      fail.resolve();
      const retry = phone ? first : page.getByRole('button', { name:'Retry billing details', exact:true });
      await page.getByText(phone ? 'Could not load details. Select to try again.' : 'The selected billing account could not be loaded.', { exact:true }).waitFor();
      assert.equal(await searchBox(page).isVisible(), true);
      assert.equal(await backToInvoices.isVisible(), true);
      await capture(page, `billing-after-detail-failure-${width}`);
      await retry.focus();
      await page.keyboard.press('Enter');

      const sheet = page.locator('#sheet');
      const detail = phone ? sheet : page.locator('[data-iw-account-detail]');
      await heading(detail, 'Billing details').waitFor();
      const statement = detail.getByRole('button', { name:'Preview statement' });
      if (phone) {
        await sheet.getByRole('button', { name:'Back', exact:true }).tap();
        await first.and(page.locator(':focus')).waitFor();
      } else await statement.and(page.locator(':focus')).waitFor();

      await accountRow(page, longBusiness).click();
      await stale.promise;
      await pendingDetails.waitFor();
      await accountRow(page, invoiceBusiness).click();
      await detail.getByText(invoiceBusiness, { exact:true }).waitFor();
      releaseStale.resolve();
      await staleDelivered.promise;
      assert.equal(await detail.getByText(invoiceBusiness, { exact:true }).isVisible(), true);
      assert.equal(await page.getByText('Fixture stale account failure', { exact:true }).isVisible(), false);
      assert.equal(await page.getByRole('button', { name:'Retry billing details' }).count(), 0);

      if (phone) {
        await sheet.getByRole('button', { name:'Back', exact:true }).tap();
        await sheet.waitFor({ state:'hidden' });
        await page.setViewportSize({ width:1280, height:844 });
        await expected.promise;
        await heading(page, invoiceBusiness).waitFor();
      }
    } finally {
      fail.resolve();
      releaseStale.resolve();
      await context.close();
    }
  }
});

test('Hide figures also masks the billing directory and details as accounts load', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedAccounts(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const sensitive = /Acacia|Beech Coffee Services|Starlight International|beech@accounts\.fixture\.invalid|10 Fixture Lane|INV-FIXTURE-BILLING|£17\.00/;
  for (const width of [390, 1280]) {
    const phone = width === 390;
    const context = await openLocalBrowser(fixture, browser, { width, height:844 }, true, { hasTouch:phone });
    try {
      const page = await context.newPage();
      await openDirectory(page);
      const main = page.locator('#main');
      const chosen = main.locator('[data-act="wh-invoice-account"][data-id="beech"]');
      await chosen.focus();
      await chosen.press('h');
      await main.getByRole('button', { name:'Figures hidden' }).waitFor();
      assert.doesNotMatch(await main.ariaSnapshot(), sensitive);
      assert.doesNotMatch(await main.innerText(), sensitive);
      await chosen.click();

      const sheet = page.locator('#sheet');
      const detail = phone ? sheet : page.locator('[data-iw-account-detail]');
      await heading(detail, 'Billing details').waitFor();
      assert.doesNotMatch(await detail.ariaSnapshot(), sensitive);
      assert.doesNotMatch(await detail.innerText(), sensitive);
      await capture(page, `billing-after-privacy-${width}`);

      const statement = detail.getByRole('button', { name:'Preview statement', exact:true });
      await statement.click();
      await heading(sheet, 'Account statement').waitFor();
      assert.doesNotMatch(await sheet.ariaSnapshot(), sensitive);
      const back = sheet.getByRole('button', { name:'Back', exact:true });
      await back.click();
      await heading(detail, 'Billing details').waitFor();
      if (phone) await sheet.getByRole('button', { name:'Reveal figures', exact:true }).click();
      else {
        await statement.and(page.locator(':focus')).waitFor();
        await main.getByRole('button', { name:'Figures hidden' }).click();
      }
      await detail.getByText(invoiceBusiness, { exact:true }).waitFor();
      assert.match(await detail.ariaSnapshot(), /beech@accounts\.fixture\.invalid/);
      assert.match(await detail.ariaSnapshot(), /INV-FIXTURE-BILLING/);
      if (phone) {
        await back.click();
        await chosen.and(page.locator(':focus')).waitFor();
      }
      await main.getByRole('link', { name:'Back to Invoices' }).click();
      await heading(main, 'Invoice register').waitFor();
    } finally { await context.close(); }
  }
});

test('Billing account shows the verified financial position and paginates masked activity', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await seedAccounts(fixture);
  const db = await fixture.runtime.getD1Database('DB'), now = Date.now(), realm = '1234567890';
  await db.batch([
    db.prepare("UPDATE quickbooks_connections SET realm_id=?,generation='ledger-fixture',version=1,status='connected',country='GB',currency='GBP',updated_at=? WHERE environment='production'").bind(realm,now - 1000),
    db.prepare("INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) VALUES('production',?,?,1,?)").bind(realm, JSON.stringify({customerLinks:{beech:'23'}}), now),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through,covered_from)
      VALUES('production',?,'ledger-fixture',1,'cdc',?,?,'2024-01-01')`).bind(realm,now - 1000,now),
    db.prepare("UPDATE wholesale_invoices SET data=json_set(data,'$.totals.grossPence',32650) WHERE customer_id='beech'"),
    ...Array.from({length:31}, (_, i) => db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      VALUES('production',?,?,'ledger-fixture',1,'23',?,?,'2024-02-10','GBP',?,?,?,?, '',?,?,?,'fixture','fixture')`)
        .bind(realm,String(900+i),invoiceBusiness,i ? `Earlier reference ${i}` : 'Fixture deposit',i ? 0 : 15000,i ? 0 : 15000,
          i ? 'credit' : 'cash',i ? 'applied' : 'available',now,now,now)),
    db.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
      amount_pence,requested_pence,status,allocation_baseline,created_at,updated_at,updated_by)
      VALUES('ledger-hold','production',?,'900','fixture-order','beech','23','GBP',5000,5000,'reserved','[]',?,?,'Fixture Admin')`).bind(realm,now,now),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const desktop = await openLocalBrowser(fixture, browser, {width:1440,height:1080}, true);
  const page = await desktop.newPage();
  await openDirectory(page);
  const accounts = page.locator('.iw-account-list');
  await accountRow(accounts, 'Beech').click();
  const position = page.locator('section').filter({has:heading(page,'Financial position')}).last();
  const metrics = position.locator('.ph-balances');
  await metrics.getByText('£226.50', {exact:true}).waitFor();
  for (const amount of ['£326.50','£150.00','£50.00','£100.00']) await metrics.getByText(amount, {exact:true}).waitFor();
  await capture(page,'ledger-desktop-position');
  await page.locator('.ph-position-activity summary').click();
  const timeline = page.locator('.ph-position-timeline');
  assert.equal(await timeline.locator('li').count(),30);
  await page.getByRole('button',{name:'Load earlier activity'}).click();
  await page.getByText('All recorded activity is shown.').waitFor();
  await timeline.getByText('Fixture deposit',{exact:true}).waitFor();
  assert.equal(await timeline.locator('li').count(),33);
  const privacy = page.locator('.ph-mast-privacy');
  await privacy.click();
  assert.equal(await metrics.getByText('£226.50',{exact:true}).isVisible(),false);
  assert.equal(await timeline.getByText('Fixture deposit',{exact:true}).isVisible(),false);
  await capture(page,'ledger-desktop-hidden');
  await privacy.click();

  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  await page.route('**/receipts/account-position/acacia', async route => { await deferred; await route.continue().catch(() => {}); });
  await accountRow(accounts, shortBusiness).click();
  await accountRow(accounts, 'Beech').click();
  await metrics.getByText('£226.50',{exact:true}).waitFor();
  release();
  await checkNoOverflow(page);

  const phone = await openLocalBrowser(fixture, browser, {width:360,height:844}, true, {hasTouch:true});
  const mobile = await phone.newPage();
  await mobile.emulateMedia({colorScheme:'dark'});
  await openDirectory(mobile);
  await accountRow(mobile,'Beech').tap();
  const sheet = mobile.locator('#sheet');
  await sheet.getByText('£226.50',{exact:true}).waitFor();
  const singleLine = async amount => {
    const text = sheet.locator('.ph-balances').getByText(amount,{exact:true});
    await text.waitFor();
    assert.equal(await text.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    }),1);
  };
  await singleLine('£226.50');
  await capture(mobile,'ledger-phone-position');
  await sheet.getByRole('button',{name:'Activity',exact:true}).tap();
  await heading(sheet,'Financial activity').waitFor();
  await sheet.getByText('Payment reserved',{exact:true}).scrollIntoViewIfNeeded();
  await capture(mobile,'ledger-phone-activity');
  await checkNoOverflow(mobile);

  await db.prepare("UPDATE qb_payment_receipts SET total_pence=1234567890,unapplied_pence=1234567890 WHERE payment_id='900'").run();
  await mobile.reload();
  await accountRow(mobile,'Beech').tap();
  await singleLine('£12,345,678.90');
  await checkNoOverflow(mobile);
});
