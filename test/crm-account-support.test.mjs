import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {admin,retail,startEditorFixture} from './editor-integration-fixture.mjs';

import {base,account,service,worker} from './crm-account-support-fixture.mjs';

test('Admin account support and the retail contact form enforce source, mode, customer and submission session',async t=>{
  const f=await startEditorFixture({retailWorker:{config:{name:service,compatibilityDate:'2026-10-01',
    manifest:{mainModule:'s.mjs',modules:{'s.mjs':{type:'esm',contents:worker}}}}}});
  t.after(()=>f.stop());
  const local=await f.runtime.getWorker(service), db=await f.runtime.getD1Database('DB');
  const call=(p,m='GET',b)=>f.request(admin,p,m,b,f.cookie), ok=async(p,m,b)=>{const r=await call(p,m,b);const value=await r.json();assert.ok(r.ok,JSON.stringify(value));return value;};
  const flag=(id,on)=>ok(base+'/features/'+id,'PUT',{enabled:on});
  const simulate=state=>local.fetch('https://fixture.invalid/control',{method:'POST',body:state});
  for(const kind of ['workspace','customers','followups','sources.consumer','sources.wholesale'])await flag(kind,true);
  await db.prepare("UPDATE crm_sources SET active_generation=1,generation=1,last_sync_at=?").bind(Date.now()).run();
  for(const [source,id] of [['consumer','alice'],['consumer','other'],['wholesale','alice']]){
    await db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json) VALUES(?,1,?,'Local name','local','alice@example.invalid','active',0,'[]')").bind(source,id).run();
  }
  assert.equal((await call(account)).status,409);
  const session=randomBytes(32).toString('base64url'), cookie='__Host-strangers_consumer_session='+session;
  const http=(p,init={})=>f.runtime.dispatchFetch(retail+p,init);
  const page=await http('/contact/',{headers:{cookie}});
  const html=await page.text(),binding=createHash('sha256').update('retail-profile:'+session).digest('hex');
  assert.equal(page.status,200); assert.ok(html.includes('data-retail-support-session="'+binding+'"'));assert.ok(!html.includes(session));
  const submit=(bound,c=cookie)=>http('/api/retail/support',{method:'POST',headers:{origin:retail,cookie:c,'content-type':'application/json',
    ...(bound?{'x-retail-profile-session':bound}:{})},body:'{}'});
  assert.equal((await submit(binding)).status,202);
  await flag('account.support',true);
  assert.equal((await submit(binding)).status,202);
  assert.equal((await submit('guest')).status,202);
  assert.equal((await submit()).status,202);
  assert.equal((await submit(binding,'')).status,409);
  assert.equal((await submit(binding,'__Host-strangers_consumer_session='+randomBytes(32).toString('base64url'))).status,409);
  assert.deepEqual(await (await local.fetch('https://fixture.invalid/control')).json(),[false,true,false,false]);
  const h=await ok(account);
  assert.equal(h.messages.length,1);assert.equal(h.messages[0].subject,'Collection time');assert.ok(!JSON.stringify(h).includes('private marker'));
  assert.deepEqual(h.messages[0].relatedOrder,{reference:'SC-DEADBEEF',method:'collection',location:'Market café',collectionDate:'2026-12-04',
    items:[{name:'House Blend',size:'250 g',quantity:1}],moreItems:0});
  assert.deepEqual((await ok(account.replace('alice','other'))).messages,[]);
  assert.equal((await call(account.replace('consumer%3A','wholesale%3A'))).status,404);
  const statuses=ids=>base+'/support/statuses?ids='+encodeURIComponent(JSON.stringify(ids));
  const batch=statuses(['consumer:alice','consumer:other','consumer:absent-local-account']);
  await flag('followups',false);
  assert.deepEqual(await ok(batch),{checkedIds:['consumer:alice','consumer:other'],
    statuses:[{customerId:'consumer:alice',reference:'HELP-AABBCCDD',createdAt:Date.parse('2026-11-27T12:00:00.000Z')}]});
  assert.equal((await call(statuses(['wholesale:alice']))).status,400);
  assert.equal((await call(statuses(Array.from({length:31},(_,i)=>'consumer:person'+i)))).status,400);
  await flag('followups',true);
  const q=await ok(base+'/support/followups');
  assert.equal(q.followUps.length,1);assert.equal(q.followUps[0].id,'consumer:alice');assert.ok(!JSON.stringify(q).includes('alice@example.invalid'));
  const ref=h.messages[0].reference, detail=account+'/'+ref;
  assert.equal((await call(detail,'PATCH',{resolved:true,revision:1,customerId:'other'})).status,400);
  assert.equal((await ok(detail,'PATCH',{resolved:true,revision:1})).revision,2);
  assert.equal((await call(detail,'PATCH',{resolved:true,revision:1})).status,409);
  assert.deepEqual((await ok(base+'/support/followups')).followUps,[]);assert.deepEqual((await ok(batch)).statuses,[]);
  await simulate('owner');assert.equal((await call(account)).status,503);assert.equal((await call(batch)).status,503);
  await simulate('wrong-order');assert.equal((await call(account)).status,503);
  await simulate('legacy');assert.equal((await ok(account)).messages[0].relatedOrder,null);
  await simulate('mode');assert.equal((await call(account)).status,503);
  await simulate('outage');assert.equal((await call(base+'/support/followups')).status,503);
  await flag('sources.consumer',false);assert.equal((await call(account)).status,409);
});
