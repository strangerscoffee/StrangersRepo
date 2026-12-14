import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

test('delivery protects an open editor and template previews keep overrides per occasion and channel', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  for (const feature of ['workspace','customers','sources.consumer','messages','delivery','channel.email','occasion.general']) {
    const response = await fixture.request(admin, '/api/admin/crm/features/' + feature, 'PUT', {enabled:true}, fixture.cookie);
    assert.equal(response.status, 200);
  }
  const db = await fixture.runtime.getD1Database('DB');
  await db.prepare("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=? WHERE id='consumer'").bind(Date.now()).run();
  await db.prepare(`INSERT INTO crm_profiles (source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES ('consumer',1,'messaging-test','Messaging Customer','messaging customer','customer@fixture.invalid','active',0,'[]')`).run();

  const channels = [{id:'email',label:'Email',enabled:true,configured:true,occasions:['general','order']},{id:'sms',label:'SMS'}];
  const occasions = [{id:'general',label:'General',channels:['email','sms'],marketing:true},{id:'order',label:'Order',channels:['email','sms']}];
  const snapshot = {
    contact:{mode:'live',current:true,status:'active'},
    destinations:[{channel:'email',destination:'customer@fixture.invalid',verifiedAt:Date.now(),scopes:['general']}],
    outbox:[{id:'00000000-0000-4000-8000-000000000001',subject:'Newest fixture message',state:'queued',channel:'email',occasion:'general',purpose:'marketing'}],
    nextCursor:'earlier',
  };
  const older = {...snapshot.outbox[0],id:'00000000-0000-4000-8000-000000000002',subject:'Earlier fixture message',state:'sent'};
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  for (const viewport of [{width:390,height:844},{width:1440,height:900}]) {
    const context = await openLocalBrowser(fixture,browser,viewport,true);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    let deliveryReads = 0, historyMode = false, historySaved = false;
    const historyRead = Promise.withResolvers();
    const historySave = Promise.withResolvers();
    const writes = [];
    await page.route('**/api/admin/crm/**', async route => {
      const url = new URL(route.request().url());
      const path = url.pathname.slice('/api/admin/crm'.length);
      if (path === '/messages') return route.fulfill({json:{channels,occasions}});
      if (path === '/messages/preview') {
        const draft = route.request().postDataJSON();
        return route.fulfill({json:{text:draft?.body || 'Default fixture preview', subject:draft?.subject}});
      }
      if (path === '/delivery/capabilities') return route.fulfill({json:{channels,enabled:true}});
      if (path.startsWith('/delivery/contacts/')) {
        if (historyMode) {
          if (path.endsWith('/verify') && route.request().method() === 'POST') {
            await historySave.promise;
            historySaved = true;
            return route.fulfill({json:{verified:true}});
          }
          if (route.request().method() === 'GET') {
            deliveryReads++;
            if (historySaved) return route.fulfill({json:{
              ...snapshot, destinations:[{...snapshot.destinations[0],destination:'updated@fixture.invalid'}],
            }});
            await historyRead.promise;
            return route.fulfill({json:snapshot});
          }
        }
        if (route.request().method() !== 'GET') {
          writes.push(route.request().method());
          return route.fulfill({status:400,json:{message:'Unexpected delivery write'}});
        }
        if (url.searchParams.has('cursor')) return route.fulfill({json:{
          ...snapshot, contact:{...snapshot.contact,held:true},
          destinations:[{...snapshot.destinations[0],scopes:[]}], outbox:[older],nextCursor:null,
        }});
        deliveryReads++;
        if (deliveryReads % 2) return route.fulfill({status:503,json:{message:'Fixture delivery unavailable'}});
        return route.fulfill({json:snapshot});
      }
      await route.fallback();
    });
    await page.goto(admin + '/#crm/customers/consumer%3Amessaging-test');
    const refresh = page.getByRole('button',{name:'Refresh delivery'});
    const verify = page.getByRole('button',{name:'Verify a destination'});
    await page.getByText('Fixture delivery unavailable',{exact:true}).waitFor();
    assert.equal(await page.getByText('Message delivery is turned off.',{exact:true}).count(),0);
    assert.equal(await page.getByText('There are no messages in this outbox.',{exact:true}).count(),0);
    await refresh.click();
    await verify.click();
    await page.getByLabel('Verification evidence').fill('Synthetic check in progress');
    assert.equal(await refresh.isDisabled(),true);
    assert.equal(await page.getByRole('button',{name:'Record consent',exact:true}).isDisabled(),true);
    assert.equal(await page.getByRole('button',{name:'Load earlier messages'}).isDisabled(),true);
    assert.equal(deliveryReads,2);
    await page.getByRole('button',{name:'Discard and close'}).click();
    assert.equal(await verify.evaluate(node => node === document.activeElement),true);
    await page.getByRole('button',{name:'Record consent',exact:true}).click();
    await page.getByLabel('Consent evidence').fill('Synthetic consent draft');
    assert.equal(await refresh.isDisabled(),true);
    await page.getByRole('button',{name:'Discard and close'}).click();
    await page.getByRole('button',{name:'Review and queue',exact:true}).click();
    assert.equal(await refresh.isDisabled(),true);
    await page.getByRole('button',{name:'Close',exact:true}).click();
    await refresh.click();
    await page.getByText(/The last loaded information is shown/).waitFor();
    assert.equal(await page.getByText('Newest fixture message',{exact:true}).isVisible(),true);
    assert.equal(await verify.isDisabled(),true);
    await refresh.click();
    const load = page.getByRole('button',{name:'Load earlier messages'}).and(page.locator(':enabled'));
    await load.press('Enter');
    const next = page.getByText('Earlier fixture message',{exact:true});
    await next.waitFor();
    assert.equal(await next.evaluate(node => node === document.activeElement),true);
    await page.getByText('This contact is on hold.',{exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Review and queue',exact:true}).count(),0);
    assert.equal(await page.getByText('Consent · General',{exact:true}).count(),0);
    assert.deepEqual(writes,[]);

    await page.goto(admin + '/#crm/messages');
    const body = page.getByRole('textbox',{name:'Message override (optional)'});
    const subject = page.getByRole('textbox',{name:'Subject override (optional)'});
    const channel = page.getByLabel('Channel',{exact:true});
    const occasion = page.getByLabel('Occasion',{exact:true});
    await subject.fill('Saved email subject');
    await body.fill('General email draft');
    await channel.selectOption('sms');
    await body.fill('General SMS draft');
    await occasion.selectOption('order');
    await body.fill('Order SMS draft');
    await occasion.selectOption('general');
    assert.equal(await body.inputValue(),'General SMS draft');
    await channel.selectOption('email');
    assert.equal(await subject.inputValue(),'Saved email subject');
    assert.equal(await body.inputValue(),'General email draft');
    await page.getByText('General email draft',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Use default template'}).click();
    await page.getByText('Default fixture preview',{exact:true}).waitFor();
    assert.equal(await subject.inputValue(),'');
    assert.equal(await body.inputValue(),'');
    await channel.selectOption('sms');
    assert.equal(await body.inputValue(),'General SMS draft');
    const setPreferences = async enabled => {
      const response = await fixture.request(admin, '/api/admin/crm/features/account.preferences', 'PUT', {enabled}, fixture.cookie);
      assert.equal(response.status,200);
    };
    await setPreferences(true);
    historyMode = true;
    await page.goto(admin + '/?account-view=history#crm/customers/consumer%3Amessaging-test');
    const readsBeforeHistory = deliveryReads;
    const openSection = name => viewport.width < 768
      ? page.getByLabel('Account section',{exact:true}).selectOption(name)
      : page.getByRole('navigation',{name:'Account sections'}).getByRole('button',{name,exact:true}).click();
    const pendingRead = page.waitForRequest(request => request.method() === 'GET'
      && request.url().includes('/api/admin/crm/delivery/contacts/'));
    await openSection('History');
    await page.getByRole('heading',{name:'Message delivery',exact:true}).scrollIntoViewIfNeeded();
    await pendingRead;
    const deliveryPanel = await refresh.evaluateHandle(node => node.closest('header').parentElement);
    await openSection('Overview');
    assert.equal(await deliveryPanel.evaluate(node => node.isConnected),false);
    historyRead.resolve();
    await page.waitForFunction(node => node.textContent.includes('Newest fixture message'),deliveryPanel);
    await openSection('History');
    await verify.waitFor();
    assert.equal(deliveryReads,readsBeforeHistory + 1);

    await verify.click();
    const deliveryEditor = page.locator('form').filter({has:page.getByLabel('Verification evidence')});
    await deliveryEditor.getByLabel('Channel',{exact:true}).selectOption('email');
    await page.getByLabel('Email address, telephone or Push destination').fill('updated@fixture.invalid');
    await page.getByLabel('Verification evidence').fill('Synthetic verification evidence');
    await page.getByLabel('I checked that this destination belongs to this contact.').check();
    const pendingSave = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/verify'));
    await page.getByRole('button',{name:'Verify destination',exact:true}).click();
    await pendingSave;
    await openSection('Overview');
    const focusedControl = await page.evaluateHandle(() => document.activeElement);
    historySave.resolve();
    await page.waitForFunction(node => node.textContent.includes('Destination verified.') &&
      node.textContent.includes('updated@fixture.invalid'),deliveryPanel);
    assert.equal(await focusedControl.evaluate(node => node === document.activeElement),true);
    await openSection('History');
    await page.getByText('updated@fixture.invalid',{exact:true}).waitFor();
    assert.equal(await page.getByLabel('Verification evidence').count(),0);
    assert.equal(deliveryReads,readsBeforeHistory + 2);
    await setPreferences(false);
    await context.close();
  }
});
