import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, wholesale, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

test('Review a wholesale application from Today, then reset its shared sign-in on mobile', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const app = {address: '1 Test Street, Norwich', postcode: 'NR1 1AA', username: 'canary-coffee', email: 'orders@canary.example', business: 'Canary Coffee', contact: 'Robin', password: 'browser-fixture-password'};
  const registration = await fixture.request(wholesale, '/api/wholesale/auth/register', 'POST', app);
  assert.equal(registration.status, 201);
  for (const id of ['workspace', 'overview', 'customers', 'sources.wholesale', 'followups', 'account.people', 'account.access']) {
    const response = await fixture.request(admin, '/api/admin/crm/features/' + id, 'PUT', {enabled: true}, fixture.cookie);
    assert.ok(response.ok, await response.text());
  }

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width: 320, height: 780}, true, {hasTouch: true});
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const output = process.env.CRM_DIRECTORY_SCREENSHOTS;
  if (output) await mkdir(output, {recursive: true});
  async function fit(name) {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ' fits 320 px');
    if (output) await page.screenshot({path: `${output}/${name}.png`, animations: 'disabled'});
  }

  await page.goto(`${admin}/#crm/customers?source=wholesale&status=pending`);
  const row = page.getByRole('link', {name: /Canary Coffee/});
  await row.waitFor();
  const statusFilter = page.getByLabel('Status', {exact: true});
  assert.equal(await statusFilter.inputValue(), 'pending');
  await statusFilter.selectOption('active');
  await row.waitFor({state: 'hidden'});
  await statusFilter.selectOption('pending');
  await row.waitFor();
  assert.match(await row.getAttribute('href'),/[?&]status=pending(?:&|$)/);
  await row.click();
  const directoryBack = page.locator('.ac-top').getByRole('link',{name:/Directory/});
  assert.equal(await directoryBack.getAttribute('href'),'#crm/customers?source=wholesale&status=pending');
  await directoryBack.click();
  assert.match(new URL(page.url()).hash,/#crm\/customers\?source=wholesale&status=pending$/);
  await row.waitFor();
  assert.equal(await statusFilter.inputValue(),'pending');

  await page.goto(`${admin}/#crm/followups?category=access`);
  const pendingCase = page.getByRole('link',{name:/Canary Coffee.*New wholesale application/});
  await pendingCase.click();
  await page.getByRole('heading',{name:'Wholesale sign-in',exact:true}).waitFor();
  await page.locator('.ac-top').getByRole('link',{name:/Follow-ups/}).click();
  assert.equal(new URL(page.url()).hash,'#crm/followups?category=access');
  assert.equal(await page.getByLabel('Type',{exact:true}).inputValue(),'access');

  await page.goto(`${admin}/#crm`);
  const application = page.getByRole('link', {name: /Canary Coffee.*New wholesale application/});
  await application.waitFor();
  await fit('today-approval');
  await application.click();
  await page.getByRole('heading', {name: 'Wholesale sign-in', exact: true}).waitFor();
  await page.getByText('Pending approval', {exact: true}).waitFor();
  await page.getByText('Application contact', {exact: true}).waitFor();
  await fit('people-access');
  const approve = page.getByRole('button', {name: 'Approve access', exact: true});
  await approve.click();
  const confirm = page.getByRole('dialog', {name: 'Approve access'});
  const decision = Promise.withResolvers(), pending = Promise.withResolvers();
  const interceptDecision = async route => {
    pending.resolve();
    await decision.promise;
    await route.fulfill({status: 503, json: {message: 'Approval is temporarily unavailable.'}});
  };
  const accessUrl = /\/api\/admin\/crm\/[^?]+\/access$/;
  await page.route(accessUrl, interceptDecision);
  const submit = confirm.getByRole('button', {name: 'Approve access'});
  try {
    await submit.click();
    await pending.promise;
    await page.keyboard.press('Escape');
    assert.ok(await confirm.isVisible(), 'a submitted approval is still pending');
    assert.ok(await confirm.getByRole('button', {name: 'Cancel'}).isDisabled());
  } finally {
    decision.resolve();
  }
  await confirm.getByRole('alert').getByText('Approval is temporarily unavailable.').waitFor();
  assert.ok(await confirm.getByRole('button', {name: 'Cancel'}).isEnabled());
  assert.ok(await submit.evaluate(button => button === document.activeElement));
  await page.keyboard.press('Escape');
  await confirm.waitFor({state: 'hidden'});
  assert.ok(await approve.evaluate(button => button === document.activeElement));
  await page.unroute(accessUrl, interceptDecision);
  await approve.press('Enter');
  await submit.press('Enter');
  await confirm.waitFor({state: 'hidden'});
  await page.getByText('Active', {exact: true}).waitFor();
  assert.ok(await page.getByLabel('Account section', {exact: true}).evaluate(node => node === document.activeElement));
  const resetButton = page.getByRole('button', {name: 'Reset shared password', exact: true});
  await resetButton.click();
  const resetDialog = page.getByRole('dialog', {name: 'Reset shared password'});
  await fit('reset-confirm');
  // Let the dialog close before the refreshed account replaces its original action buttons.
  const refresh = Promise.withResolvers();
  await page.route(url => url.pathname.startsWith('/api/admin/crm/') && url.pathname.endsWith('/access'), async route => {
    await refresh.promise;
    await route.fallback();
  });
  await resetDialog.getByRole('button', {name: 'Reset password', exact: true}).click();
  const result = page.getByRole('dialog', {name: 'Temporary password'});
  const password = await result.locator('code').textContent();
  assert.ok(password);
  await result.getByRole('button', {name: 'Done', exact: true}).click();
  await result.waitFor({state: 'hidden'});
  await page.waitForFunction(() => document.activeElement?.matches('[data-reset-password]'));
  refresh.resolve();
  await page.getByText('A password change is required at the next sign-in.', {exact: true}).waitFor();
  assert.equal(await page.getByText(password, {exact: true}).count(), 0, 'secret is removed from the document on close');
  assert.equal(await resetButton.evaluate(button => button === document.activeElement), true);

  await page.getByRole('link', {name: /Today/, exact: false}).filter({hasText: '‹  Today'}).click();
  await page.getByText('No follow-ups need attention.', {exact: true}).waitFor();
  assert.equal(await application.count(), 0);
  assert.deepEqual(errors, []);
});

test('Directory shows separate QuickBooks records, with keyboard access and mobile layout', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  for (const id of ['workspace','customers','sources.wholesale','account.billing']) {
    const response = await fixture.request(admin, '/api/admin/crm/features/' + id, 'PUT', {enabled:true}, fixture.cookie);
    assert.ok(response.ok, await response.text());
  }
  const db = await fixture.runtime.getD1Database('DB');
  await db.batch([
    db.prepare("UPDATE quickbooks_connections SET realm_id='101',generation='live',version=2,status='connected',country='GB',currency='GBP' WHERE environment='production'"),
    db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state)
      VALUES ('directory','101','live',2,0,'2026-11-01','2026-11-30',1,'published')`),
    db.prepare("INSERT INTO qb_history_directory(run_id,complete,captured_at) VALUES ('directory',1,?)").bind(Date.now()),
    db.prepare(`INSERT INTO qb_history_identities(run_id,remote_id,display_name,company_name,qualified_name,email,child,eligible)
      VALUES ('directory','329','Warwick Street Kitchen','Bakers Ltd','Warwick Street Kitchen – Bakery','',0,1)`),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:320,height:740}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(admin + '/#crm/customers');
  const search = page.getByRole('searchbox',{name:'Search customers'});
  await search.fill('Bakers');
  const row = page.getByRole('button',{name:/Warwick Street Kitchen/});
  await row.waitFor();
  await search.press('ArrowDown');
  assert.ok(await row.evaluate(el => document.activeElement === el));
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog',{name:'QuickBooks customer #329'});
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /No verified wholesale link/);
  assert.equal(await dialog.getByRole('link').count(),0);
  for (const width of [320,1280]) {
    await page.setViewportSize({width,height:740});
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.ok(await row.evaluate(el => document.activeElement === el));
  await page.getByRole('button',{name:'Wholesale',exact:true}).click();
  await row.waitFor({state:'hidden'});
  await page.getByText(/No matching customers/).waitFor();
  assert.equal(new URL(page.url()).hash.includes('Bakers'),false);
});
