import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';
import { seal } from '../src/quickbooks/crypto.ts';

const { chromium } = createRequire(import.meta.url)('playwright');
const quickbooksRoot = '/api/admin/wholesale/quickbooks';
const receiptPath = quickbooksRoot + '/receipts';
const linkPath = quickbooksRoot + '/history/customer-link';
const customersPath = '/api/admin/wholesale/customers';
const realm = '1234567890';
const generation = 'fixture-live';
const remoteId = '329';
const paymentId = '50199';
const receiptReference = 'FIXTURE-50199';
const remoteName = 'Warwick Street Kitchen – Bakery';
const business = 'Limehouse Bread Co';
const accountId = 'fixture-limehouse';
const storedName = 'Canal Bakery Wholesale';
const postcode = 'EX1 2AB';
const branch = {id:'00000000-0000-4000-8000-000000000001',name:'Market branch',address:'1 Market Street',postcode:'EX1 2AB'};
const orderId = 'WS-00000000000000000000000000000111';
const tokenKey = Buffer.alloc(32, 7).toString('base64');
const screenshots = process.env.PAYMENT_CUSTOMER_SCREENSHOTS;

const localProvider = {
  config: {
    name:'customer-link-quickbooks-fixture', compatibilityDate:'2026-10-01',
    manifest:{ mainModule:'provider.mjs', modules:{ 'provider.mjs':{ type:'esm', contents:`
      export default {
        fetch(request) {
          if (request.method !== 'GET' ||
              request.url !== 'https://quickbooks.api.intuit.com/v3/company/${realm}/customer/${remoteId}?minorversion=75' ||
              request.headers.get('authorization') !== 'Bearer customer-fixture') return new Response(null, { status:404 });
          return Response.json({ Customer:{
            Id:${JSON.stringify(remoteId)}, Active:true, DisplayName:${JSON.stringify(remoteName)}, CurrencyRef:{ value:'GBP' }
          } });
        }
      };
    ` } } },
  },
};
const text = value => ({ type:'text', value });

async function seed(fixture) {
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  const day = new Intl.DateTimeFormat('en-CA', { year:'numeric', month:'2-digit', day:'2-digit', timeZone:'Europe/London' }).format(new Date(now));
  const tokens = await seal({ access:'customer-fixture', refresh:'unused-fixture-refresh', expiresAt:now + 3600_000,
    refreshExpiresAt:null }, tokenKey, realm, generation, 'production');
  await db.batch([
    db.prepare(`UPDATE quickbooks_connections SET realm_id=?,generation=?,company_name='Fixture Live Company',
      status='connected',country='GB',currency='GBP',token_data=?,token_version=1,version=1 WHERE environment='production'`)
      .bind(realm, generation, tokens),
    db.prepare("UPDATE quickbooks_settings SET active_environment='production' WHERE id=1"),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,
      covered_from,covered_through,last_success_at) VALUES('production',?,?,1,'cdc',?,?,?,?)`).bind(realm, generation, now, day, now, now),
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)")
      .bind(accountId, JSON.stringify({ business, status:'Active', quickbooksName:storedName, postcode,
        accountsEmail:'books@fixture.example.invalid', locations:[branch] }), now),
    db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,connection_generation,connection_version,
      customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,reason,sync_token,
      provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
      VALUES('production',?,?,?,1,?,?,?,?,'GBP',24600,24600,'cash','available','',0,?,?,?,'customer-fixture','fixture')`)
      .bind(realm, paymentId, generation, remoteId, remoteName, receiptReference, day, now, now, now),
  ]);
  return db;
}

async function capture(page, name) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive:true });
  await page.screenshot({ path:join(screenshots, name + '.png'), animations:'disabled' });
}

for (const [layout, viewport, hasTouch] of [
  ['desktop', { width:1440, height:960 }, false],
  ['phone', { width:390, height:844 }, true],
]) {
  test(`${layout} receipt customer search keeps credit unconfirmed until an intentional ownership link`, { timeout:60_000 }, async t => {
    const fixture = await startEditorFixture({ retailWorker:localProvider, bindings:{
      QUICKBOOKS_TOKEN_KEY:text(tokenKey),
      QUICKBOOKS_PRODUCTION_CLIENT_ID:text('customer-fixture-client'),
      QUICKBOOKS_PRODUCTION_CLIENT_SECRET:text('customer-fixture-secret'),
    } });
    t.after(() => fixture.stop());
    const db = await seed(fixture);
    const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
    t.after(() => browser.close());
    const context = await openLocalBrowser(fixture, browser, viewport, true, { hasTouch });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.emulateMedia({ colorScheme:'light' });
      const queries = [], writes = [];
      page.on('request', request => {
        const { pathname, searchParams } = new URL(request.url());
        if (request.method() === 'GET' && pathname === customersPath && searchParams.has('paymentLink')) {
          queries.push({ scope:searchParams.get('paymentLink'), q:searchParams.get('q') });
        }
        if (request.method() !== 'GET' && (pathname.startsWith(quickbooksRoot) || pathname === customersPath)) {
          writes.push({ method:request.method(), pathname, body:request.postDataJSON() });
        }
      });
      const scope = `env=production&realmId=${realm}`;
      const payments = admin + '/#payment-hub/payments?';
      const url = payments + `payment=${paymentId}&${scope}`;
      const register = page.getByRole('region', { name:'Payment register', exact:true });
      const ownershipHint = register.getByText('These QuickBooks customers may trade under a different name or have no wholesale account.', { exact:true });
      const ownershipResponse = () => page.waitForResponse(response => {
        const { pathname, searchParams } = new URL(response.url());
        return pathname === receiptPath && searchParams.get('status') === 'ownership';
      });
      const detail = page.getByRole('region', { name:receiptReference, exact:true });
      const picker = page.locator('.qb-history-picker');
      const review = page.locator('#phReceiptReview');
      const link = page.locator('#qbHistoryCustomerLink');
      const search = picker.getByRole('searchbox', { name:'Search by business or contact' });
      const searchButton = picker.getByRole('button', { name:'Search', exact:true });
      const noMatches = picker.getByText('No wholesale businesses found', { exact:true });
      const option = picker.getByRole('button', { name:new RegExp(business) });
      const runSearch = async (button, q) => {
        const previous = await picker.elementHandle();
        await button.click();
        await previous.waitForElementState('hidden');
        assert.deepEqual(queries.at(-1), { scope:'1', q });
      };
      const openPicker = async () => {
        await detail.getByRole('button', { name:'Review match', exact:true }).click();
        await review.getByRole('button', { name:'Confirm customer match', exact:true }).click();
        await link.getByRole('button', { name:'Choose a wholesale business', exact:true }).click();
        await picker.getByRole('heading', { name:'Choose a wholesale business', exact:true }).waitFor();
      };
      const getReceipt = async () => {
        const response = await fixture.request(admin, `${receiptPath}/${paymentId}?${scope}`, 'GET', undefined, fixture.cookie);
        assert.equal(response.status, 200);
        return (await response.json()).receipt;
      };
      const ownership = async () => (await db.prepare('SELECT local_id,remote_id FROM qb_history_links').all()).results;
      const financialWrites = () => db.prepare(`SELECT (SELECT COUNT(*) FROM qb_payment_reservations) AS reservations,
        (SELECT COUNT(*) FROM qb_payment_allocations) AS allocations`).first();

      await page.goto(payments + scope);
      await register.getByRole('button', { name:'Filters', exact:true }).click();
      const pendingOwnership = ownershipResponse();
      await register.getByLabel('Receipt type').selectOption({ label:'Needs customer link' });
      const pending = await pendingOwnership;
      assert.equal(pending.status(), 200);
      assert.deepEqual((await pending.json()).receipts.map(receipt => receipt.paymentId), [paymentId]);
      await ownershipHint.waitFor();
      await register.getByRole('button', { name:new RegExp(remoteName) }).waitFor();

      await page.goto(url);
      await detail.getByRole('heading', { name:remoteName, exact:true }).waitFor();
      await openPicker();
      await picker.getByText(remoteName, { exact:true }).waitFor();
      await picker.getByText('#329', { exact:true }).waitFor();
      await search.fill('Warwick');
      await runSearch(searchButton, 'Warwick');
      await noMatches.waitFor();
      await picker.getByText(/leave the receipt unlinked.*no wholesale credit is released/).waitFor();
      assert.equal(await search.inputValue(), 'Warwick');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await capture(page, `${layout}-no-customer-match`);

      await picker.getByRole('button', { name:'Back to receipt', exact:true }).click();
      await picker.waitFor({ state:'hidden' });
      if (await review.isVisible()) await review.getByRole('button', { name:'Back', exact:true }).click();
      await detail.getByRole('button', { name:'Review match', exact:true }).waitFor();
      assert.equal((await getReceipt()).availablePence, 0);
      assert.deepEqual(await ownership(), []);
      assert.deepEqual(writes, []);

      await openPicker();
      await runSearch(picker.getByRole('button', { name:'Search QuickBooks name', exact:true }), remoteName);
      await noMatches.waitFor();
      await runSearch(picker.getByRole('button', { name:'Search shorter name', exact:true }), 'Warwick Street Kitchen');
      await noMatches.waitFor();
      await runSearch(picker.getByRole('button', { name:'Clear search', exact:true }), '');
      await search.fill(storedName);
      await runSearch(searchButton, storedName);
      await option.waitFor();
      assert.match(await option.innerText(), new RegExp(storedName));
      assert.match(await option.innerText(), new RegExp(postcode));

      await searchButton.focus();
      await page.keyboard.press('h');
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-hide-figures'));
      assert.doesNotMatch(await picker.ariaSnapshot(), /Warwick Street|#329|Limehouse Bread|Canal Bakery|EX1 2AB|fixture-limehouse/);
      await page.keyboard.press('h');
      await page.waitForFunction(() => !document.documentElement.hasAttribute('data-hide-figures'));
      await page.getByText('Figures shown', { exact:true }).waitFor({ state:'hidden' });

      await search.fill('Limehouse Bread');
      await runSearch(searchButton, 'Limehouse Bread');
      await option.waitFor();
      await capture(page, `${layout}-customer-evidence`);
      await option.click();

      const acknowledgement = link.getByRole('checkbox', { name:'I confirm these records belong to the same business.' });
      const save = link.getByRole('button', { name:'Save confirmed link', exact:true });
      await acknowledgement.waitFor();
      assert.equal(await acknowledgement.isChecked(), false);
      await capture(page, `${layout}-customer-confirmation`);
      if (await save.isEnabled()) await save.click();
      assert.deepEqual(await ownership(), []);
      assert.equal((await getReceipt()).availablePence, 0);
      assert.deepEqual(writes, []);

      const linkResponse = page.waitForResponse(response =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === linkPath);
      await acknowledgement.check();
      await save.click();
      const response = await linkResponse;
      assert.equal(response.status(), 200, await response.text());
      await link.waitFor({ state:'hidden' });
      assert.deepEqual(writes.map(({ method, pathname }) => [method, pathname]), [['PUT', linkPath]]);
      assert.equal(writes[0].body.quickbooksId, remoteId);
      assert.equal(writes[0].body.receiptId, paymentId);
      assert.equal(writes[0].body.localId, accountId);
      assert.equal(writes[0].body.confirmed, true);
      assert.equal(writes[0].body.suggestedByName, undefined);
      assert.deepEqual(await ownership(), [{ local_id:accountId, remote_id:remoteId }]);
      assert.deepEqual(await financialWrites(), { reservations:0, allocations:0 });

      await page.goto(url);
      await detail.getByRole('link', { name:business, exact:true }).waitFor();
      const linkedReceipt = await getReceipt();
      assert.equal(linkedReceipt.paymentId, paymentId);
      assert.equal(linkedReceipt.customerId, remoteId);
      assert.equal(linkedReceipt.accountId, accountId);
      assert.equal(await detail.getByRole('button', { name:'Review match', exact:true }).count(), 0);
      await detail.getByRole('region',{name:'Linked account details'}).getByText(storedName,{exact:true}).waitFor();

      await db.batch([
        db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,1)")
          .bind(orderId, JSON.stringify({customerId:accountId,preview:false,locationId:branch.id,locationSnapshot:branch})),
        db.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,
          txn_date,total_pence,order_total_pence,actor,created_at,remote_customer_id)
          VALUES(?,?,'production',?,'74','FIXTURE-74','2026-12-10',1000,1000,'fixture',1,?)`)
          .bind(orderId,accountId,realm,remoteId),
        db.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
          VALUES('production',?,?,0,0,'Invoice','74',1000)`).bind(realm,paymentId),
      ]);
      await page.goto(url);
      const branchLink = detail.getByRole('link',{name:branch.name,exact:true});
      await branchLink.waitFor();
      assert.equal(await branchLink.getAttribute('href'), '#payment-hub/invoices?tool=account&customer=' + accountId + '&branch=' + branch.id);
      await capture(page, layout + "-verified-location");
      await branchLink.click();
      await page.waitForURL(value => value.hash.endsWith('branch=' + branch.id));


      const resolvedOwnership = ownershipResponse();
      await page.goto(payments + `queue=ownership&${scope}`);
      const resolved = await resolvedOwnership;
      assert.equal(resolved.status(), 200);
      assert.deepEqual((await resolved.json()).receipts, []);
    } finally {
      await context.close();
    }
  });
}
