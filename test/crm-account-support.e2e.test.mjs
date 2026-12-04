import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {admin,startEditorFixture,openLocalBrowser} from './editor-integration-fixture.mjs';
import {account as supportPath,base,service,worker} from './crm-account-support-fixture.mjs';

test('the account History and Support follow-up queue share a single scoped support record',async t=>{
  const f=await startEditorFixture({assetsDirectory:process.env.STRANGERS_TEST_ASSETS_DIRECTORY,retailWorker:{config:{name:service,compatibilityDate:'2026-10-01',
    manifest:{mainModule:'s.mjs',modules:{'s.mjs':{type:'esm',contents:worker}}}}}});
  t.after(()=>f.stop());
  for(const id of ['workspace','customers','followups','sources.consumer','account.support']){
    const r=await f.request(admin,base+'/features/'+id,'PUT',{enabled:true},f.cookie);assert.ok(r.ok);
  }
  const db=await f.runtime.getD1Database('DB');
  await db.prepare("UPDATE crm_sources SET active_generation=1,generation=1,last_sync_at=?").bind(Date.now()).run();
  await db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json) VALUES('consumer',1,'alice','Maya Hart','maya hart','alice@example.invalid','active',0,'[]')").run();
  const browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
  t.after(()=>browser.close());
  for(const [layout,width,height] of [['desktop',1280,900],['mobile',390,844]]){
    const context=await openLocalBrowser(f,browser,{width,height},true,{hasTouch:layout==='mobile'});
    const page=await context.newPage();page.setDefaultTimeout(8000);
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    const newerOrder = layout === 'desktop';
    await db.prepare("UPDATE crm_profiles SET last_order_at=? WHERE source='consumer' AND external_id='alice'")
      .bind(Date.parse(newerOrder ? '2026-11-28T12:00:00Z' : '2026-11-26T12:00:00Z')).run();
    await page.goto(admin+'/#crm/customers?source=consumer');
    const account=page.locator('.crm-directory-row').filter({hasText:'Maya Hart'});
    await account.getByText('Open enquiry',{exact:true}).waitFor();
    assert.match(await account.locator('.crm-directory-activity').textContent(),newerOrder ? /Last order.*28 Nov/ : /Support enquiry.*27 Nov/);
    await page.goto(admin+'/#crm/followups?category=support');
    const enquiry=page.getByRole('link').filter({hasText:'HELP-AABBCCDD'});
    await enquiry.click();
    const help=page.locator('[data-enquiry="HELP-AABBCCDD"]');await help.waitFor();
    assert.match(await help.innerText(),/Can I collect my coffee on Friday/);
    assert.match(await help.innerText(),/Market café · Collection/);assert.match(await help.innerText(),/4 Dec 2026/);
    assert.match(await help.innerText(),/House Blend · 250 g/);
    assert.match(await help.getByRole('link',{name:'Reply by email'}).getAttribute('href'),/^mailto:alice(?:%40|@)example\.invalid/);
    assert.equal(await page.getByRole('link',{name:'Shared support inbox'}).getAttribute('href'),'#consumer/support');
    const output=process.env.CRM_SCREENSHOT_DIR;
    if(output){await mkdir(output,{recursive:true});await page.screenshot({path:output+'/linked-consumer-enquiry-'+layout+'.png'});}
    await help.getByRole('button',{name:'Mark resolved'}).click();
    await help.getByRole('button',{name:'Reopen'}).click();
    await help.getByRole('button',{name:'Mark resolved'}).waitFor();
    await help.getByRole('link',{name:'Open order SC-DEADBEEF'}).click();
    const order=page.locator('#consumerDetailTitle');
    await order.waitFor();assert.equal(await order.innerText(),'SC-DEADBEEF');
    assert.match(page.url(),/#consumer\/orders\?order=SC-DEADBEEF$/);
    assert.equal(await page.locator('[data-act="consumer-order"][data-id="SC-AAAAAAAA"]').count(),0);
    await page.reload();await order.waitFor();assert.equal(await order.innerText(),'SC-DEADBEEF');
    await page.goBack();await help.waitFor();
    // Serve all pages through fixtures, including the simulated failure.
    const initial=await f.request(admin,supportPath,'GET',undefined,f.cookie);
    assert.ok(initial.ok);
    const first=await initial.json(), message=first.messages[0];
    const middle={...message,reference:'HELP-11223344',createdAt:'2026-11-26T12:00:00.000Z',
      subject:'Earlier enquiry: delivery address',message:'Can you confirm the address on my order?',orderReference:null,relatedOrder:null};
    const older={...middle,reference:'HELP-55667788',createdAt:'2026-11-25T12:00:00.000Z',subject:'Earlier enquiry: bag size'};
    const last={...middle,reference:'HELP-1122AABB',createdAt:'2026-11-24T12:00:00.000Z',subject:'Earlier enquiry: grind'};
    const pending=Array.from({length:3},()=>({arrived:Promise.withResolvers(),release:Promise.withResolvers()}));
    const attempts=[];
    await page.route(url=>url.origin===admin && decodeURIComponent(url.pathname)===decodeURIComponent(supportPath),async route=>{
      const cursor=new URL(route.request().url()).searchParams.get('cursor');
      if(!cursor)return route.fulfill({json:{...first,nextCursor:'test-page-one'}});
      attempts.push(cursor);
      if(attempts.length===1){
        pending[0].arrived.resolve();
        await pending[0].release.promise;
        return route.fulfill({status:503,json:{message:'Could not load this fixture page.'}}).catch(()=>{});
      }
      if(attempts.length===2)return route.fulfill({json:{messages:[message,middle],nextCursor:'test-page-two'}});
      if(attempts.length===3){
        pending[1].arrived.resolve();
        await pending[1].release.promise;
        return route.fulfill({json:{messages:[older],nextCursor:'test-page-three'}}).catch(()=>{});
      }
      if(attempts.length===4)return route.fulfill({json:{messages:[last],nextCursor:null}});
      pending[2].arrived.resolve();
      await pending[2].release.promise;
      return route.fulfill({json:{messages:[middle],nextCursor:null}}).catch(()=>{});
    });
    try {
      await page.reload();
      const more=page.getByRole('button',{name:'Load earlier enquiries',exact:true});
      const retry=page.getByRole('button',{name:'Try again',exact:true});
      await more.focus();
      const button=await more.elementHandle();
      const focusIs = element=>element.evaluate(e=>e===document.activeElement);
      await page.keyboard.press('Enter');
      await pending[0].arrived.promise;
      assert.equal(await focusIs(button),true,'paging keeps focus while pending');
      assert.equal(await button.getAttribute('aria-disabled'),'true');
      await page.keyboard.press('Enter');
      pending[0].release.resolve();
      await retry.waitFor();
      assert.equal(await focusIs(button),true,'failure keeps the same button focused');
      assert.equal(await help.count(),1,'failure retains loaded enquiries');
      await page.keyboard.press('Enter');
      const appended=page.locator('[data-enquiry="HELP-11223344"]');
      await appended.waitFor();
      await page.waitForFunction(()=>document.activeElement?.dataset.enquiry==='HELP-11223344');
      assert.deepEqual(attempts,['test-page-one','test-page-one'],'retry requests the same cursor, without a duplicate in flight');
      assert.equal(await help.count(),1,'a repeated boundary record is not duplicated');
      if(output)await page.screenshot({path:output+'/support-history-pagination-'+layout+'.png',animations:'disabled'});

      await more.focus();
      await page.keyboard.press('Enter');
      await pending[1].arrived.promise;
      await page.keyboard.press('Shift+Tab');
      const statusAction=appended.getByRole('button',{name:'Mark resolved'});
      assert.equal(await focusIs(statusAction),true);
      pending[1].release.resolve();
      await page.locator('[data-enquiry="HELP-55667788"]').waitFor();
      assert.equal(await focusIs(statusAction),true,'keeps focus on an existing row if the user tabs away while waiting');

      await more.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.activeElement?.dataset.enquiry==='HELP-1122AABB');
      assert.equal(await more.isVisible(),false);
      assert.equal(await page.locator('.ac-history [data-enquiry]').count(),4);

      await page.reload();
      await more.focus();
      await page.keyboard.press('Enter');
      await pending[2].arrived.promise;
      if(layout==='mobile')await page.getByLabel('Account section',{exact:true}).selectOption('Overview');
      else await page.locator('.ac-nav').getByRole('button',{name:'Overview',exact:true}).click();
      const nav=layout==='mobile'?page.getByLabel('Account section',{exact:true}):page.locator('.ac-nav').getByRole('button',{name:'Overview',exact:true});
      pending[2].release.resolve();
      await help.waitFor({state:'detached'});
      assert.equal(await focusIs(nav),true,'leaving the section keeps navigation focus');
    } finally {
      for(const gate of pending)gate.release.resolve();
    }
    await page.goto(admin+'/#consumer/orders?order=SC-00000000');
    await page.getByText('This linked order is unavailable.').waitFor();assert.equal(await order.count(),0);
    assert.deepEqual(errors,[]);
    await context.close();
  }
});
