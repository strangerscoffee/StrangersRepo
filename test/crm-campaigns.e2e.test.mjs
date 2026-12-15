import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

test('a campaign can recover from an incomplete queue acknowledgment', async t => {
  const plain = value => ({type:'text',value});
  const fixture = await startEditorFixture({bindings:{
    CRM_CONSUMER_LIVE:plain('1'), CRM_EMAIL_FROM:plain('CRM <crm@staffstrangerscoffee.com>'), RESEND_API_KEY:plain('local-fixture'),
  }});
  t.after(() => fixture.stop());
  const request = async (path, method, body) => {
    const response = await fixture.request(admin, '/api/admin/crm' + path, method, body, fixture.cookie);
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  for (const id of ['workspace','sources.consumer','messages','drafts','segments','campaigns','delivery','channel.email','occasion.general']) {
    await request('/features/' + id, 'PUT', {enabled:true});
  }
  const db = await fixture.runtime.getD1Database('DB');
  const now = Date.now();
  const destination = 'review@crm-fixture.home.arpa';
  await db.prepare("UPDATE crm_sources SET mode='live',generation=1,active_generation=1,last_sync_at=? WHERE id='consumer'").bind(now).run();
  await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,orders_json)
    VALUES('consumer',1,'fixture-buyer','Fixture Buyer','fixture buyer',?,'active',1,?,?)`)
    .bind(destination,now,JSON.stringify([{at:now,reference:'SC-TEST10',status:'completed',test:false,payment:'paid',netPaidPence:1200}])).run();
  const evidence = 'Confirmed this address directly with the customer.';
  const delivery = '/delivery/contacts/consumer%3Afixture-buyer';
  await request(delivery + '/verify', 'POST', {channel:'email',confirmed:true,evidence,destination});
  await request(delivery + '/consent', 'POST', {channel:'email',occasion:'general',confirmed:true,evidence,granted:true});
  const draft = await request('/drafts', 'POST', {subject:'A new roast',body:'Choose a bag for your next brew.',segmentId:'second-order'});
  const path = '/drafts/' + draft.id + '/queue';

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  for (const viewport of [{width:390,height:844},{width:1440,height:900}]) {
    const context = await openLocalBrowser(fixture, browser, viewport, true);
    const page = await context.newPage();
    const attempts = [];
    await page.route('**/api/admin/crm' + path, async route => {
      const payload = route.request().postDataJSON();
      attempts.push(payload);
      const result = await request(path, 'POST', payload);
      await route.fulfill({json:attempts.length === 1 ? {queued:result.queued} : result});
    });
    await page.goto(admin + '/#crm/drafts');
    await page.getByText('A new roast', {exact:true}).click();
    await page.getByText('Review and approve audience', {exact:true}).click();
    await page.getByRole('combobox', {name:'Delivery channel'}).selectOption('email');
    await page.getByRole('button', {name:'Review audience',exact:true}).click();
    await page.getByRole('checkbox', {name:/I approve this draft/}).check();
    await page.getByRole('button', {name:'Queue for 1 customer',exact:true}).click();
    await page.getByText(/queue outcome could not be confirmed/).waitFor();
    assert.equal(await page.getByRole('checkbox', {name:/I approve this draft/}).isChecked(),true);
    await page.getByRole('button', {name:'Retry queueing approved messages',exact:true}).click();
    await page.getByText('0 queued · 1 already queued · 0 held', {exact:true}).waitFor();
    assert.equal(attempts.length,2);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first('n'),1);
    await page.getByRole('button', {name:'Review this page again',exact:true}).click();
    await page.getByText('Already queued', {exact:true}).waitFor();
    assert.equal(await page.getByRole('checkbox', {name:/I approve this draft/}).count(),0);
    await context.close();
    await db.batch([db.prepare('DELETE FROM crm_campaign_recipients'),db.prepare('DELETE FROM crm_delivery_outbox')]);
  }
});
