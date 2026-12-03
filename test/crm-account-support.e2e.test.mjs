import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {admin,startEditorFixture,openLocalBrowser} from './editor-integration-fixture.mjs';
import {base,service,worker} from './crm-account-support-fixture.mjs';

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
    await page.goto(admin+'/#consumer/orders?order=SC-00000000');
    await page.getByText('This linked order is unavailable.').waitFor();assert.equal(await order.count(),0);
    assert.deepEqual(errors,[]);
    await context.close();
  }
});
