import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const realm = '1234567890';
const account = '9e743597-a14b-4999-825a-f24fbc4e5601';
const reference = '10418 / 10421';
const scope = `env=production&realmId=${realm}`;
const receiptPath = '/api/admin/wholesale/quickbooks/receipts';
const payments = `${admin}/#payment-hub/payments`;

async function seed(fixture) {
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
  const receipt = (id, customerId, business, note, pence) => db.prepare(`INSERT INTO qb_payment_receipts(environment,realm_id,payment_id,
    connection_generation,connection_version,customer_id,customer_name,reference,txn_date,currency,total_pence,unapplied_pence,effect,status,
    reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES('production',?,?,'fixture',1,?,?,?,?,'GBP',?,?,'cash','available','',1,?,?,?,?,'fixture')`)
    .bind(realm, id, customerId, business, note, day, pence, pence, now, now, now, `payment-${id}`);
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
    receipt('72', '23', 'Maple & Rye', reference, 34250),
    receipt('73', '90', 'Unknown Coffee', 'BANK-73', 6500),
  ]);
  const invoices = [];
  for (const [number, pence, remoteId] of [['10418',21600,'801'], ['10421',12650,'802'], ['104210',3200,'803']]) {
    const orderId = `WS-${number.padStart(32, '0')}`;
    const invoiceId = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,?,?,?,?,'Fixture') RETURNING seq`).bind(number, orderId, account, number, '{}', now).first('seq');
    const exportId = await db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,
      fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES('production',?,'Fixture','',?,?,'fixture',?,'fixture','fixture','fixture','{}','[]','fixture',1,'linked',?,?,?) RETURNING id`)
      .bind(realm, invoiceId, number, JSON.stringify({ DocNumber:number, CustomerRef:{ value:'23' } }), remoteId, now, now).first('id');
    await db.prepare(`INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,paid_pence,read_started_at,observed_at,due_date)
      VALUES(?,'unpaid',?,0,?,?,?)`).bind(exportId, pence, now, now, day).run();
    invoices.push({ invoiceId, exportId, remoteId, number, outstandingPence:pence, dueDate:day });
  }
  return { db, invoices };
}

test('phone receipt review keeps split selection and evidence holds through confirmation', { timeout:60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const { db, invoices:[first, second] } = await seed(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:390, height:844 }, true);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  let splitEnabled = false, submissions = 0;
  const releaseSubmit = Promise.withResolvers();
  await context.route(new RegExp(`${receiptPath}/72\\?`), async route => {
    const { pathname, search } = new URL(route.request().url());
    const result = await fixture.request(admin, pathname + search, 'GET', undefined, fixture.cookie);
    assert.equal(result.status, 200);
    await route.fulfill({ status:200, json:{ ...await result.json(), splitEnabled } });
  });
  await context.route(new RegExp(`${receiptPath}/72/split-preview\\?`), async route => {
    assert.deepEqual(route.request().postDataJSON(), { version:1, invoiceIds:[first.invoiceId] });
    await route.fulfill({ status:200, json:{ fingerprint:'synthetic-plan', selectedPence:21600, unappliedPence:12650, invoices:[first] } });
  });
  await context.route(new RegExp(`${receiptPath}/72/split-confirm\\?`), async route => {
    submissions++;
    assert.deepEqual(route.request().postDataJSON(), {
      version:1, invoiceIds:[first.invoiceId], fingerprint:'synthetic-plan', confirmed:true,
    });
    await releaseSubmit.promise;
    await db.batch([
      db.prepare(`UPDATE qb_payment_receipts SET version=2,unapplied_pence=12650 WHERE payment_id='72'`),
      db.prepare(`UPDATE quickbooks_observations SET status='paid',outstanding_pence=0,paid_pence=21600 WHERE export_id=?`).bind(first.exportId),
      db.prepare(`INSERT INTO qb_payment_allocations(environment,realm_id,payment_id,line_number,link_number,txn_type,txn_id,amount_pence)
        VALUES('production',?,'72',0,0,'Invoice',?,21600)`).bind(realm, first.remoteId),
    ]);
    await route.fulfill({ status:200, json:{ status:'confirmed' } });
  });

  const open = id => page.goto(`${payments}?payment=${id}&${scope}`);
  const preview = page.locator('#phSplitConfirm');
  const choice = page.getByRole('checkbox', { name:new RegExp(`Invoice ${second.number}`) });
  const previewButton = page.getByRole('button', { name:'Preview split' });
  await open(72);
  await previewButton.waitFor();
  assert.equal(await page.locator('[data-receipt-split] input').count(), 2);
  await choice.uncheck();
  assert.equal(await page.locator('[data-remaining] .ph-private-value').innerText(), '£126.50');
  await previewButton.click();
  await preview.getByRole('heading', { name:'Confirm split' }).waitFor();
  assert.equal(await preview.getByRole('button', { name:'Apply payment' }).count(), 0);
  await preview.getByText('Direct splits are off for this QuickBooks company.').waitFor();
  await preview.getByRole('button', { name:'Edit split' }).click();
  assert.equal(await choice.isChecked(), false);
  assert.equal(await previewButton.evaluate(button => button === document.activeElement), true);

  splitEnabled = true;
  await page.reload();
  await choice.uncheck();
  await previewButton.click();
  const amount = preview.getByText('£216.00 → £0.00 due', { exact:true });
  await amount.waitFor();
  const privacy = page.locator('[data-act="wh-privacy"]').first();
  await privacy.click();
  assert.equal(await amount.isVisible(), false);
  const apply = preview.getByRole('button', { name:'Apply payment' });
  assert.equal(await apply.isDisabled(), true);
  await privacy.click();
  await amount.waitFor();
  assert.equal(await apply.isEnabled(), true);
  const request = page.waitForRequest(req => req.url().includes('/split-confirm?'));
  try {
    await preview.evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
    await request;
    assert.equal(await apply.isDisabled(), true);
  } finally {
    releaseSubmit.resolve();
  }
  await preview.waitFor({ state:'detached' });
  assert.equal(submissions, 1);
  await page.getByRole('link', { name:first.number, exact:true }).waitFor();

  await open(73);
  await page.getByRole('button', { name:'Hold for evidence' }).click();
  await page.getByRole('heading', { name:'Waiting for customer evidence' }).waitFor();
  await page.getByRole('button', { name:'Return to review' }).click();
  await page.getByRole('button', { name:'Hold for evidence' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);
});
