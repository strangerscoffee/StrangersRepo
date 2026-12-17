import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

test('Payment follow-ups work from mobile invoices, the assigned queue and desktop account billing', { timeout: 60000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const customerId = 'collection-fixture';
  const orderId = 'WS-' + '1'.repeat(32);
  const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/London' }).format(new Date());
  const address = { name: 'Ledger Coffee', address: '10 Test Street', postcode: 'NR1 1AA', vatNumber: '' };
  const invoice = { orderId, customerId, invoiceDate: today, supplyDate: today, dueDate: today, billTo: address,
    seller: { ...address, legalName: 'Strangers Coffee' }, paymentTerms: { id: 'net-30', label: '30 days', note: '' },
    totals: { grossPence: 1700, netPence: 1700, vatPence: 0 }, vatBreakdown: [], priceBasis: 'inclusive', lines: [] };
  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)")
    .bind(customerId, JSON.stringify({ business: address.name, status: 'Active', email: 'accounts@example.invalid' }), Date.now()).run();
  const id = await db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
    VALUES('INV-FOLLOW-UP',?,?,'inv-follow-up',?,?,'Fixture Admin') RETURNING seq`)
    .bind(orderId, customerId, JSON.stringify(invoice), Date.now()).first('seq');
  const missed = new Date(Date.parse(today + 'T12:00:00Z') - 3 * 86400000).toISOString().slice(0, 10);
  const markOverdue = () => db.prepare(`UPDATE wholesale_invoice_reminder_holds SET collection_case=json_set(collection_case,
    '$.reviewOn',?) WHERE invoice_id=?`).bind(missed, id).run();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 }, true, { hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const button = name => page.getByRole('button', { name, exact: true });
  const sheet = page.locator('#sheet');
  await page.goto(admin + '/#payment-hub/invoices?invoice=' + id);
  await button('Payment follow-up').click();
  await button('Add payment follow-up').click();
  assert.equal(await sheet.getByLabel('Promised amount (£)').inputValue(), '17.00');
  await sheet.getByLabel('Promised amount (£)').fill('5.25');
  await sheet.getByLabel('Internal note').fill('Balance due after delivery');
  assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button('Save follow-up').click();
  await sheet.getByText('Reminders held', { exact: true }).waitFor();
  assert.match(await sheet.innerText(), /£5\.25/);
  assert.equal(await button('Resume reminders').count(), 0);
  await sheet.getByRole('button', { name: 'Back', exact: true }).click();
  await markOverdue();
  await button('Back to invoices').click();
  await page.getByRole('navigation', { name: 'Invoice account tools' }).getByText('More', { exact: true }).click();
  await button('Payment follow-ups').click();
  await button('Assigned to me').click();
  await sheet.locator('[aria-pressed="true"][data-sheet="mine"]').waitFor();
  await sheet.getByText(/Overdue · Promise to pay/).waitFor();
  await sheet.getByRole('button', { name: /Ledger Coffee/ }).click();
  await button('Edit follow-up').click();
  assert.equal(await sheet.getByLabel('Promised payment date').inputValue(), missed);
  await sheet.getByLabel('Internal note').fill('Check missed promise');
  await button('Save follow-up').click();
  await sheet.getByText('Check missed promise').waitFor();
  await button('Edit follow-up').click();
  await sheet.getByRole('combobox', { name: 'Follow-up' }).selectOption('dispute');
  assert.ok(await sheet.getByLabel('Promised amount (£)').isHidden());
  assert.equal(await sheet.getByLabel('Review date').evaluate(el => el.validity.rangeUnderflow), true);
  await sheet.getByLabel('Review date').fill(today);
  await button('Save follow-up').click();
  await sheet.getByText('Invoice dispute').waitFor();
  await button('Resolve follow-up').click();
  await sheet.getByRole('heading', { name: 'Resolve follow-up' }).waitFor();
  await button('Resolve follow-up').click();
  await sheet.getByText('Follow-up resolved.').waitFor();
  await sheet.getByRole('button', { name: 'Back', exact: true }).click();
  await sheet.getByText('No follow-ups assigned to you.').waitFor();
  await context.close();

  await db.batch([
    db.prepare("UPDATE crm_sources SET active_generation=1,generation=1 WHERE id='wholesale'"),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('wholesale',1,?,?,?,'Active',0,'[]')")
      .bind(customerId, address.name, address.name.toLowerCase()),
  ]);
  for (const key of ['workspace', 'customers', 'sources.wholesale', 'account.billing', 'account.ledger']) {
    const res = await fixture.request(admin, '/api/admin/crm/features/' + key, 'PUT', { enabled: true }, fixture.cookie);
    assert.ok(res.ok, key);
  }
  const desktop = await openLocalBrowser(fixture, browser, { width: 1440, height: 900 }, true);
  const billing = await desktop.newPage();
  billing.setDefaultTimeout(8000);
  await billing.goto(admin + '/#payment-hub/invoices?' + new URLSearchParams({ tool: 'account', customer: customerId, branch: 'all' }));
  await billing.getByRole('button', { name: 'Payment follow-up', exact: true }).click();
  const dialog = billing.getByRole('dialog', { name: 'Payment reminders' });
  await dialog.getByRole('button', { name: 'Add payment follow-up' }).click();
  await dialog.getByLabel('Follow-up', { exact: true }).selectOption('reported');
  await dialog.getByLabel('Internal note').fill('Customer reports bank transfer');
  await dialog.getByRole('button', { name: 'Save follow-up' }).click();
  await dialog.getByText('Follow-up saved. Reminders are on hold.').waitFor();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await markOverdue();
  await billing.getByRole('button', { name: 'Review follow-up' }).click();
  await dialog.getByText('Customer reports bank transfer').waitFor();
  await dialog.getByRole('button', { name: 'Edit follow-up' }).click();
  assert.equal(await dialog.getByLabel('Review date').inputValue(), missed);
  await dialog.getByLabel('Internal note').fill('Check transfer with accounts');
  await dialog.getByRole('button', { name: 'Save follow-up' }).click();
  await dialog.getByText('Check transfer with accounts').waitFor();
  await dialog.getByRole('button', { name: 'Resolve follow-up' }).click();
  await dialog.getByText(/Resolving this follow-up/).waitFor();
  await dialog.getByRole('button', { name: 'Resolve follow-up' }).click();
  await dialog.getByText('Follow-up resolved.').waitFor();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await billing.getByRole('button', { name: 'Review follow-up' }).waitFor({ state: 'detached' });
  await desktop.close();
  assert.equal(await db.prepare('SELECT paid FROM wholesale_invoices WHERE seq=?').bind(id).first('paid'), 0);
});
