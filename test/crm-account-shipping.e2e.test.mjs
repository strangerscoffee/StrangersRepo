import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {chromium} from 'playwright';
import {admin,startEditorFixture,openLocalBrowser} from './editor-integration-fixture.mjs';

test('account shipping isolates branches, keeps booked labels immutable and separates carrier progress from failed tracking checks',async t=>{
  const fixture=await startEditorFixture({bindings:{WHOLESALE_ROYAL_MAIL_SERVICE_CODE:{type:'text',value:'NDA'}}});
  t.after(()=>fixture.stop());
  const db=await fixture.runtime.getD1Database('DB');
  const call=(url,method,body)=>fixture.request(admin,url,method,body,fixture.cookie);
  const ok=async (...args)=>{const r=await call(...args);const body=await r.json();assert.ok(r.ok,JSON.stringify(body));return body;};
  const route=id=>'/api/admin/crm/customers/wholesale%3A'+id+'/account/shipping';
  const account=route('north'), other=route('south'), branch='b736e431-e76c-44ff-b6a9-c95ee9163cfe';
  const now=Date.now(), start=now-3600000,seen=start+100000,lastCheck=now-10000;
  const ref=n=>'WS-'+n.toString(16).toUpperCase().padStart(32,'0');
  const run=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const store=(kind,id,data)=>run("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)",kind,id,JSON.stringify(data),now);
  for (const id of ['workspace','customers','sources.wholesale','sources.consumer','account.billing','account.shipping'])
    await ok('/api/admin/crm/features/'+id,'PUT',{enabled:true});
  await run("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=?",now);
  const saveProfile=(source,id)=>run("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,net_paid_pence,outstanding_pence,orders_json) VALUES(?,1,?,?,?,'','active',0,NULL,NULL,NULL,'[]')",source,id,id,id);
  for(const id of ['north','south']){
    await saveProfile('wholesale',id);
    await store('customer',id,{business:id,status:'Active',address:'Current street',postcode:'NR1 2AB',email:'',royalMailService:'TPS48',locations:[
      {id:branch,name:'Market',address:'New branch address',postcode:'NR2 1AA'}]});
  }
  await saveProfile('consumer','north');
  const data={customerId:'north',business:'north',status:'Ready',delivery:'Delivery',preview:false,createdAt:now,grams:1000,lines:[],
    locationId:branch,locationSnapshot:{id:branch,name:'Old Market',address:'Historic order address',postcode:'NR1 1AA'}};
  const fingerprint=createHash('sha256').update(JSON.stringify(['north',branch,'north','Delivery','Historic order address','NR1 1AA',null,1000,[]])).digest('base64');
  for(const [n,overrides] of [[1,{}],[2,{locationId:'primary',locationSnapshot:undefined}],[3,{customerId:'south'}],[4,{preview:true}],[5,{deletedAt:now}],[6,{delivery:'Collection'}],[7,{skipped:true}]])
    await store('order',ref(n),{...data,...overrides});
  await run("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint,contents) VALUES(?,1,'[600,700]',?,NULL)",ref(1),fingerprint);
  for(const [index,number] of [[1,'AB123456789GB'],[2,'AB987654321GB']]){
    await run(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,weight_grams,updated_at,
      shipping_fingerprint,booking_connection,requested_at,label_downloaded_at,destination_address,destination_postcode,service_code)
      VALUES(?,'labelled','booking-1',1,?,?,?,?,?,'parcel-account',?,?,'Actual label address','NR3 1AB','NDA')`,ref(1)+'-B'+index,index,number,index===1?600:700,now,fingerprint,start,start+1000);
  }
  await run(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,booking_connection,provider_id,number,next_at,checked_at,last_result,
    status,observed_at,status_since_at,unavailable_reason) VALUES(?,'booking-1','parcel-account',1,'AB123456789GB',? ,?,'unavailable','in-transit',?,?,'page-unavailable')`,
    ref(1)+'-B1',now,lastCheck,seen,seen);
  // A stale lookup for an old booking cannot supply this parcel's latest check or delivery.
  await run(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,booking_connection,provider_id,number,next_at,checked_at,last_result,
    status,observed_at,status_since_at) VALUES(?,'replaced','parcel-account',2,'AB987654321GB',?,?,'observed','delivered',?,?)`,ref(1)+'-B2',now,lastCheck,seen,seen);
  const forOrder=account+'/order/'+ref(1);
  const results=await ok(account+'/orders?branch='+branch);
  assert.deepEqual(results.orders.map(o=>o.id),[ref(1)]);assert.equal(results.orders[0].boxes,2);
  assert.deepEqual((await ok(account+'/orders?branch=primary')).orders.map(o=>o.id),[ref(2)]);
  assert.equal((await call(other+'/order/'+ref(1))).status,404);
  assert.equal((await call(forOrder+'?branch=primary')).status,404);
  assert.equal((await call(account+'/orders?branch=unknown')).status,404);
  assert.equal((await call(account.replace('wholesale%3A','consumer%3A')+'/orders')).status,404);
  assert.ok((await fixture.request(admin,forOrder)).status>=400);
  const detail=await ok(forOrder+'?branch='+branch);
  assert.equal(detail.orderDestination.address,'Historic order address');
  const [first,second]=detail.parcels;
  assert.equal(first.destination.address,'Actual label address');assert.equal(first.bookedService,'NDA');
  assert.deepEqual(first.lastScan,{at:seen,stage:'in_transit',source:'public'});
  assert.deepEqual(first.lastCheck,{at:lastCheck,outcome:'unavailable',reason:'page-unavailable'});
  assert.equal(second.trackingNumber,'AB987654321GB');assert.equal(second.lastScan,null);assert.equal(second.lastCheck,null);
  const service=await ok(account+'/service');
  assert.equal(service.serviceCode,'TPS48');assert.equal(service.effectiveService,'TPS48');assert.equal(service.defaultService,'NDA');
  assert.equal((await call(account+'/service?branch='+branch,'PUT',{revision:1,branch:'all',serviceCode:'TPN24'})).status,400);
  assert.equal((await call(account+'/service','PUT',{revision:1,branch:'all',serviceCode:'bogus'})).status,400);
  const choice={revision:service.revision,branch:'all',serviceCode:'TPN24'};
  const saves=await Promise.all([call(account+'/service','PUT',choice),call(account+'/service','PUT',choice)]);
  assert.deepEqual(saves.map(s=>s.status).sort(),[200,409]);
  assert.equal((await ok(account+'/service')).effectiveService,'TPN24');
  assert.equal((await ok(forOrder)).parcels[0].bookedService,'NDA');
  assert.equal((await ok(other+'/service')).serviceCode,'TPS48');
  await ok(account+'/service','PUT',{revision:2,branch:'all',serviceCode:''});
  assert.equal((await ok(account+'/service')).effectiveService,'NDA');
  await run("UPDATE wholesale_royal_mail_shipments SET shipping_fingerprint='changed' WHERE order_id=?",ref(1)+'-B2');
  assert.deepEqual((await ok(forOrder)).parcels[1],{box:2,count:2,state:'review'});
  // A conventional label predating stored fingerprints and addresses keeps its own number and an unknown label destination.
  await run(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,weight_grams,updated_at)
    VALUES(?,'labelled','legacy',1,19,'AB111111111GB',1000,?)`,ref(2),now);
  const legacy=(await ok(account+'/order/'+ref(2))).parcels[0];
  assert.equal(legacy.trackingNumber,'AB111111111GB');assert.equal(legacy.destination,null);assert.equal(legacy.bookedService,null);
  const browser=await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  const context=await openLocalBrowser(fixture,browser,{width:390,height:844},true,{hasTouch:true});
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(admin+'/#crm/customers/wholesale%3Anorth?tab=billing');
  await page.getByRole('button',{name:'Change service',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Change Royal Mail service'});
  await dialog.getByLabel('Business service').selectOption('TPS48');
  await dialog.getByText(/New bookings will use TPS48/).waitFor();
  await dialog.getByRole('button',{name:'Save business service'}).click();
  await page.getByText('Business service override',{exact:true}).waitFor();
  await page.getByLabel('Location',{exact:true}).selectOption(branch);
  await page.getByText('Select Whole account to change the business service.').waitFor();
  await page.getByLabel('Account section',{exact:true}).selectOption('History');
  await page.locator('.ac-shipping-order summary').filter({hasText:ref(1)}).click();
  await page.getByRole('link',{name:'Track parcel AB123456789GB on Royal Mail'}).waitFor();
  await page.getByText(/Tracking unavailable.*Tracking page unavailable/).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),'Mobile evidence fits');
  await context.close();
  await ok('/api/admin/crm/features/account.shipping','PUT',{enabled:false});
  assert.equal((await call(forOrder)).status,409);
  assert.equal((await call(account+'/service','PUT',{revision:3,branch:'all',serviceCode:'TPS48'})).status,409);
});
