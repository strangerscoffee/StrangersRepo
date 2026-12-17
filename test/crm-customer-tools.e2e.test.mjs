import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const customers='/api/admin/wholesale/customers';
const editor=customers+'?editor=1';
const directory='#crm/customers?source=wholesale&status=none';

test('Customer tools stay with the directory, preserve filters and discard late results',{timeout:150000},async t=>{
  const fixture=await startEditorFixture();
  t.after(()=>fixture.stop());
  const request=(path,method='GET',body)=>fixture.request(admin,path,method,body,fixture.cookie);
  const set=async(id,enabled=true)=>assert.ok((await request('/api/admin/crm/features/'+id,'PUT',{enabled})).ok);
  const add=async(business,email)=>{
    const response=await request(customers,'POST',{business,email,contact:'Buyer',status:'Active'});
    assert.equal(response.status,201);
    return (await response.json()).customer;
  };
  const initial=await add('Birch Coffee','birch@fixture.invalid');
  const unrelated=await add('Other business','other@fixture.invalid');
  const db=await fixture.runtime.getD1Database('DB');
  await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES('wholesale',0,?,'Old name','old name','old@fixture.invalid','Active',7,'[]')`).bind(initial.id).run();
  assert.equal((await fixture.request(admin,editor)).status,401);
  assert.equal((await request(editor)).status,409);
  for (const feature of ['workspace','customers','overview','sources.wholesale','account.people','account.access','account.billing']) await set(feature);
  assert.deepEqual(Object.keys(await (await request(editor)).json()).sort(),['minimumOrderGrams','paymentTermChoices','royalMailServiceChoices']);
  const opened=await (await request(editor+'&customer='+initial.id)).json();
  assert.equal(opened.customer.id,initial.id);
  assert.equal(opened.customer.version,initial.version);
  assert.equal(opened.orders,undefined);
  assert.equal(opened.customers,undefined);
  assert.equal(JSON.stringify(opened).includes(unrelated.id),false);
  assert.equal((await request(editor+'&customer='+crypto.randomUUID())).status,404);
  assert.equal((await request(editor+'&customer=bad')).status,400);

  const browser=await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  const context=await openLocalBrowser(fixture,browser,{width:390,height:844},true,{hasTouch:true});
  t.after(()=>context.close());
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  const errors=[],detours=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',req=>{
    const url=new URL(req.url());
    if (['/api/admin/wholesale','/api/admin/wholesale/orders'].includes(url.pathname)) detours.push(url.pathname);
  });
  const toolButton=page.locator('.crm-directory-tools summary');
  const search=page.getByRole('searchbox',{name:'Search customers'});
  const trigger=page.getByRole('link',{name:'Add customer',exact:true});
  const form=page.locator('#wCustomerForm');
  const close=page.getByRole('button',{name:'Close customer editor'});
  const back=page.getByRole('link',{name:/^‹\s+Directory$/});
  const result=page.getByRole('link',{name:/Birch Coffee/});
  const first=page.getByRole('link',{name:/Birch Coffee Roasters/});
  const edit=page.getByRole('button',{name:'Edit customer',exact:true});
  await page.goto(admin+'/'+directory);
  await search.fill('Birch');
  await result.waitFor();
  await page.route('**'+editor,route=>route.fulfill({status:400,json:{message:'Could not load customer options.'}}),{times:1});
  await trigger.click();
  await page.getByRole('alert').filter({hasText:'Could not load customer options.'}).waitFor();
  await trigger.click();
  await form.waitFor();
  assert.equal(new URL(page.url()).hash,directory);
  const oldSearch=Promise.withResolvers(), releaseOld=Promise.withResolvers(), released=Promise.withResolvers();
  await page.route('**'+customers+'/quickbooks?*',async route=>{
    const name=new URL(route.request().url()).searchParams.get('q');
    if(name==='Zen') { oldSearch.resolve(); await releaseOld.promise; }
    try {
      await route.fulfill({json:{customers:[{id:name==='Zen'?'100':'101',name,active:true,gbp:true}]}});
    } finally { if(name==='Zen')released.resolve(); }
  });
  const qb=form.locator('#wQbSearch');
  try {
    await qb.fill('Zen');
    await qb.press('Enter');
    await oldSearch.promise;
    await qb.fill('River');
    await qb.press('Enter');
    await form.getByRole('button',{name:/River/}).waitFor();
  } finally { releaseOld.resolve(); }
  await released.promise;
  await form.getByRole('button',{name:/River/}).click();
  await qb.fill('Other');
  assert.equal(await form.locator('.w-qb-result').count(),0);
  assert.match(await form.locator('#wQbPicked').textContent(),/Will link to River/);
  await close.click();
  assert.equal(await search.inputValue(),'Birch');
  assert.ok(await trigger.evaluate(el=>el===document.activeElement));

  await trigger.click();
  await form.locator('#wBusiness').fill('Elm Espresso');
  await form.getByRole('button',{name:'Add location'}).click();
  await page.locator('#wLocationName').fill('Market');
  await page.getByRole('button',{name:'Apply location'}).click();
  await form.getByRole('button',{name:'Save customer'}).click();
  await page.getByRole('heading',{name:'Elm Espresso',exact:true}).waitFor();
  await back.click();
  await result.waitFor();
  assert.equal(await search.inputValue(),'Birch');
  assert.equal(new URL(page.url()).hash,directory);
  assert.ok(await trigger.evaluate(el=>el===document.activeElement));
  await result.click();
  await edit.click();
  await form.locator('#wBusiness').fill('Birch Coffee Roasters');
  await form.locator('#wEmail').fill('changed@fixture.invalid');
  await form.getByRole('button',{name:'Save customer'}).click();
  await page.getByRole('heading',{name:'Birch Coffee Roasters',exact:true}).waitFor();
  assert.ok(await edit.evaluate(el=>el===document.activeElement));
  await page.goBack();
  await first.waitFor();
  assert.match(await first.innerText(),/changed@fixture.invalid/);
  assert.equal(await search.inputValue(),'Birch');
  assert.equal(new URL(page.url()).hash,directory);
  assert.ok(await first.evaluate(el=>el===document.activeElement));
  const [live]=(await (await request('/api/admin/crm/customers?q=changed%40fixture.invalid')).json()).customers;
  assert.deepEqual([live.id,live.name,live.orderCount],['wholesale:'+initial.id,'Birch Coffee Roasters',7]);

  // The first customer now falls outside the default wholesale page.
  const insert=db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)");
  await db.batch(Array.from({length:201},(_,index)=>insert.bind(crypto.randomUUID(),JSON.stringify({
    business:'Market '+index,status:'On hold',note:'Internal only',
  }),Date.now()+index)));
  assert.ok((await request(customers+'/'+unrelated.id+'/account','POST',{username:'other.business'})).ok);
  const firstPage=await (await request(customers)).json();
  assert.equal(firstPage.customers.length,200);
  assert.equal(firstPage.customers.some(row=>row.id===initial.id),false);
  const invites=await (await request(customers+'?batch=invite')).json();
  assert.equal(invites.customers.length,203);
  assert.equal(invites.customers.some(row=>row.id===unrelated.id),false);
  assert.equal(JSON.stringify(invites).includes('Internal only'),false);
  assert.equal((await fixture.request(admin,customers+'?batch=import')).status,401);
  assert.equal((await fixture.request(admin,customers+'?batch=invite')).status,401);
  await toolButton.click();
  await page.getByRole('button',{name:'Import from QuickBooks',exact:true}).click();
  await page.locator('#wImportFile').setInputFiles({name:'customers.csv',mimeType:'text/csv',
    buffer:Buffer.from('Name,Email\nBirch Espresso,new@fixture.invalid\nBirch Coffee Roasters,changed@fixture.invalid')});
  const existing=page.locator('.w-import-row').filter({hasText:'Birch Coffee Roasters'});
  await existing.waitFor();
  assert.match(await existing.innerText(),/Already set up/);
  await existing.locator('input').uncheck();
  await page.getByRole('button',{name:'Import 1 customer',exact:true}).click();
  await page.getByRole('link',{name:/Birch Espresso/}).waitFor();
  assert.equal(await search.inputValue(),'Birch');
  assert.equal(new URL(page.url()).hash,directory);
  assert.ok(await toolButton.evaluate(el=>el===document.activeElement));
  await toolButton.click();
  await page.getByRole('button',{name:'Invite to order online',exact:true}).click();
  await page.locator('#sheet .w-import-row').filter({hasText:'Birch Espresso'}).waitFor();
  assert.equal(await page.locator('[data-invite="'+initial.id+'"]').count(),1);
  assert.equal(await page.locator('[data-invite="'+unrelated.id+'"]').count(),0);
  const selected=page.locator('#sheet [data-invite]:checked');
  assert.equal(await selected.count(),2);
  await page.getByRole('button',{name:'Clear selection',exact:true}).click();
  assert.equal(await selected.count(),0);
  assert.ok(await page.getByRole('button',{name:'Send 0 invites',exact:true}).isDisabled());
  await page.getByRole('button',{name:'Restore defaults',exact:true}).click();
  assert.equal(await selected.count(),2);
  await page.keyboard.press('Escape');
  assert.ok(await toolButton.evaluate(el=>el===document.activeElement));

  await toolButton.click();
  await page.getByRole('link',{name:'Import account emails'}).click();
  await page.locator('#wAeFile').waitFor({state:'attached'});
  await page.getByRole('link',{name:'Back to Directory'}).click();
  await first.waitFor();
  assert.ok(await toolButton.evaluate(el=>el===document.activeElement));
  assert.equal(await search.inputValue(),'Birch');
  await first.click();
  await page.getByLabel('Location',{exact:true}).selectOption('primary');
  await page.getByLabel('Account section',{exact:true}).selectOption({label:'Billing & delivery'});
  const previous=new URL(page.url()).hash;
  assert.match(previous,/tab=billing&branch=primary/);
  await page.getByRole('link',{name:'Edit billing email'}).click();
  const policy=page.locator('#wBillingPolicy');
  await policy.locator('[name=accountsEmail]').fill('accounts@fixture.invalid');
  await policy.getByRole('button',{name:'Save billing policy'}).click();
  await page.getByText('Billing policy saved.',{exact:true}).waitFor();
  await page.getByRole('link',{name:'Back to customer account'}).click();
  await page.getByText('accounts@fixture.invalid',{exact:true}).waitFor();
  assert.equal(new URL(page.url()).hash,previous);
  assert.equal(await page.getByLabel('Location',{exact:true}).inputValue(),'primary');
  await back.click();
  await first.waitFor();
  assert.equal(await search.inputValue(),'Birch');
  assert.equal(new URL(page.url()).hash,directory);

  const held=Promise.withResolvers(), release=Promise.withResolvers();
  await page.route('**'+editor,async route=>{
    held.resolve();
    await release.promise;
    await route.fulfill({json:await (await request(editor)).json()});
  },{times:1});
  try {
    await trigger.click();
    await held.promise;
    await page.getByRole('button',{name:'New',exact:true}).click();
    await page.locator('.admin-create').waitFor();
  } finally { release.resolve(); }
  await page.getByText('Opening customer editor…',{exact:true}).waitFor({state:'hidden'});
  assert.equal(await form.count(),0);
  await page.locator('.admin-create a[href="#crm/customers/new"]').click();
  await form.waitFor();
  await close.click();
  assert.equal(new URL(page.url()).hash,directory);
  assert.equal(await search.inputValue(),'Birch');
  assert.equal(await page.locator('#wCustomersTitle').count(),0);

  // Single-account sign-in tools must not silently save the business or invite
  // any of the other eligible customers in the directory.
  await page.setViewportSize({width:320,height:740});
  await first.click();
  const section=page.getByLabel('Account section',{exact:true});
  await section.selectOption({label:'People & access'});
  const invite=page.getByRole('button',{name:'Invite to order online',exact:true});
  const create=page.locator('#crmSignInAction');
  const sheet=page.locator('#sheet');
  const fit=async name=>{
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      ['.ac-workspace','#sheet','.w-import-list'].every(selector=>{
        const node=document.querySelector(selector);
        return !node || node.scrollWidth <= node.clientWidth + 1;
      })),name+' fits on the phone');
    if (process.env.CRM_SCREENSHOT_DIR) {
      await page.locator('.toast:visible').waitFor({state:'hidden'});
      await page.screenshot({animations:'disabled',path:process.env.CRM_SCREENSHOT_DIR+'/'+name+'.png'});
    }
  };
  const before=await (await request(editor+'&customer='+initial.id)).json();
  const sent=[];
  await page.route('**'+customers+'/invites',async route=>{
    sent.push(route.request().postDataJSON());
    await route.fulfill({json:{results:{[initial.id]:'sent'}}});
  });
  await invite.waitFor();
  await fit('access-create');
  await invite.click();
  await sheet.locator('[data-invite="'+initial.id+'"]').waitFor();
  assert.equal(await sheet.locator('[data-invite]').count(),1);
  await fit('access-invite');
  await sheet.getByRole('button',{name:'Cancel',exact:true}).click();
  assert.ok(await invite.evaluate(el=>el===document.activeElement));
  assert.equal(sent.length,0);
  await invite.click();
  await sheet.getByRole('button',{name:'Send 1 invite',exact:true}).click();
  await sheet.waitFor({state:'hidden'});
  assert.deepEqual(sent,[{customerIds:[initial.id]}]);
  await create.click();
  await sheet.locator('#wUsername').waitFor();
  await fit('access-username');
  await page.keyboard.press('Escape');
  assert.ok(await create.evaluate(el=>el===document.activeElement));
  await create.click();
  await sheet.locator('#wUsername').fill('birch.coffee');
  await sheet.getByRole('button',{name:'Create sign-in',exact:true}).click();
  const password=await sheet.locator('#wTemporaryPassword').textContent();
  assert.ok(password);
  await sheet.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Reset shared password',exact:true}).waitFor();
  assert.equal(await page.getByText(password,{exact:true}).count(),0);
  assert.ok(await create.evaluate(el=>el===document.activeElement));
  assert.equal(await section.inputValue(),'People & access');
  const manage=page.getByRole('button',{name:'Manage sign-in',exact:true});
  await fit('access-active');
  await manage.click();
  assert.equal(await sheet.locator('#wUsername').inputValue(),'birch.coffee');
  assert.equal(await sheet.locator('[data-sheet="reset"]').count(),0);
  await fit('access-manage');
  await sheet.locator('#wUsername').fill('birch.roasters');
  await sheet.getByRole('button',{name:'Save account',exact:true}).click();
  await page.getByText('birch.roasters',{exact:true}).waitFor();
  assert.ok(await manage.evaluate(el=>el===document.activeElement));
  await edit.click();
  await form.waitFor();
  assert.equal(await form.locator('#wSigninTitle').count(),0);
  await close.click();
  const after=await (await request(editor+'&customer='+initial.id)).json();
  assert.equal(after.customer.version,before.customer.version);
  assert.equal(after.accounts[0].username,'birch.roasters');
  await back.click();
  await search.waitFor();
  assert.equal(await search.inputValue(),'Birch');
  assert.equal(new URL(page.url()).hash,directory);
  assert.deepEqual(errors,[]);
  assert.deepEqual(detours,[]);

  await set('account.access',false);
  assert.equal((await request(editor+'&customer='+initial.id)).status,409);
  assert.equal((await (await request('/api/admin/crm/customers?q=changed%40fixture.invalid')).json()).customers.length,0);
});
