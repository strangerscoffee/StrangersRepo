import assert from 'node:assert/strict';
import {test} from 'node:test';
import {royalMailParcelDelivered,royalMailParcelStage,royalMailPhysicalScan,royalMailScanState} from '../src/royalMailScanState.ts';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {Miniflare,Response as CarrierResponse} from 'miniflare';
const root=fileURLToPath(new URL('../',import.meta.url));
const id=n=>'WS-'+String(n).padStart(32,'0');
const num=n=>'AB'+String(n).padStart(9,'0')+'GB';

test('delivery issues follow verified booking, cutoff and tracking evidence per parcel',async t=>{
  const bundle=await build({stdin:{resolveDir:root,contents:`
    import {applySchema} from './src/schema';
    import {handleWholesaleAdmin} from './src/wholesale';
    import {refreshDeliveryScans,refreshRoyalMailParcelScan} from './src/wholesale/deliveryAttention';
    import {errorResponse} from './src/http';
    export default {async fetch(req,env){try{
      const u=new URL(req.url);
      if (u.pathname==='/schema') await applySchema(env);
      else if(u.pathname==='/single') return Response.json(await refreshRoyalMailParcelScan(env,u.searchParams.get('id')));
      else if(u.pathname==='/tick') await refreshDeliveryScans(env,Number(u.searchParams.get('time')));
      else return await handleWholesaleAdmin(req,env,u.pathname==='/settings'?'royal-mail':'royal-mail/'+u.pathname.slice(1),{id:'local',name:'Fixture',role:req.headers.get('role')},{});
      return new Response('ok');
    }catch(e){if(e.status)return errorResponse(e);throw e;}}};
  `},format:'esm',platform:'browser',target:'es2022',bundle:true,write:false,external:['cloudflare:*']});
  const calls=[];
  const responses=new Map();
  let carrierError, beforeReply;
  const text=value=>({type:'text',value});
  const runtime=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name:'attention',compatibilityDate:'2026-10-01',manifest:{modulesRoot:root,mainModule:'index.js',modules:{'index.js':{type:'esm',contents:bundle.outputFiles[0].text}}},
    env:{DB:{type:'d1',name:'delivery-issues'},QUICKBOOKS_TOKEN_KEY:text(Buffer.alloc(32,32).toString('base64')),
      WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:text('fixture-key'),WHOLESALE_ROYAL_MAIL_SERVICE_CODE:text('NDA'),
      WHOLESALE_ROYAL_MAIL_TRACKING_CLIENT_ID:text('fixture-id'),WHOLESALE_ROYAL_MAIL_TRACKING_CLIENT_SECRET:text('fixture-secret'),WHOLESALE_ROYAL_MAIL_TRACKING_TERMS_ACCEPTED:text('yes')}
  },dev:{outboundService:{type:'fetcher',handler:async req=>{
    const url=new URL(req.url);
    assert.equal(url.host,'api.royalmail.net');assert.equal(req.method,'GET');
    const refs=url.searchParams.get('mailPieceId').split(',');
    calls.push(refs);
    if(beforeReply) await beforeReply();
    if (carrierError) return new CarrierResponse('Fixture carrier response',{status:carrierError});
    return CarrierResponse.json({mailPieces:refs.map(n=>({mailPieceId:n,...(responses.get(n)||{status:'404'})}))});
  }}}}]});
  t.after(()=>runtime.dispose());
  const call=(path,method='GET',body,role='admin')=>runtime.dispatchFetch('https://fixture.test'+path,{method,
    headers:{role,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  async function data(path) {
    const res=await call(path);assert.equal(res.status,200,await res.clone().text());return res.json();
  }
  assert.equal((await call('/schema')).status,200);
  assert.equal((await call('/attention','GET',null,'staff')).status,403);
  assert.equal((await call('/attention','POST')).status,405);
  assert.equal((await call('/attention?cursor=invalid')).status,400);
  const {version,scope}=await data('/checks');
  const cutoff=await call('/checks','PUT',{ifVersion:version,scope,id:'collection',confirmed:true,
    evidence:{carrier:'royalMail',site:'roastery',cutoff:'13:30',owner:'dispatchLead'}});
  assert.equal(cutoff.status,200,await cutoff.clone().text());
  const db=await runtime.getD1Database('DB');
  const now=Date.now(), ago=now-2*864e5;
  const connection=createHash('sha256').update('fixture-key').digest('base64');
  for(const [n,state,status,extra={},box=''] of [
    [1,'review','Ready'],[2,'labelled','Ready'],[3,'labelled','Dispatched'],[4,'dispatched','Dispatched',{},'-B2'],
    [5,'labelled','Dispatched',{dispatchedAt:now-60_000}],[6,'review','Ready',{preview:true}],
    [7,'labelled','Ready',{dispatchDate:'2099-01-01'}],[8,'labelled','Dispatched'],[9,'labelled','Dispatched'],[10,'labelled','Dispatched',{trackingUrl:'https://other-courier.example/parcel'}],[11,'failed','Ready'],
    [12,'review','Ready'],
  ]){
    const order={business:'Café '+n,customerId:'customer',status,dispatchedAt:status==='Dispatched'?ago:null,delivery:'Delivery',
      trackingUrl:box ? '' : 'https://www.royalmail.com/track-your-item#/tracking-results/'+num(n),preview:false,customerNote:'Private recipient',...extra};
    await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)").bind(id(n),JSON.stringify(order),now).run();
    await db.prepare(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,weight_grams,
      updated_at,requested_at,booking_connection,tracking_number,label_downloaded_at) VALUES(?,?,?,1,?,1400,?,?,?,?,?)`)
      .bind(id(n)+box,state,'claimed'+n,state==='review'?null:n,ago,ago,connection,n===9?'123456789':num(n),state==='review'?null:ago).run();
  }
  await db.prepare('INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,?,?,?)').bind(id(4),'plan','[1400,1400]','parcel-fingerprint').run();
  await db.prepare('UPDATE wholesale_royal_mail_shipments SET shipping_fingerprint=? WHERE order_id=?').bind('parcel-fingerprint',id(4)+'-B2').run();
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET provider_id=NULL,tracking_number=NULL,label_downloaded_at=NULL,problem=? WHERE order_id=?")
    .bind('Postage request declined. Royal Mail rejected the label request. Check the delivery postcode.',id(11)).run();
  await db.batch([
    db.prepare('UPDATE wholesale_royal_mail_shipments SET retired_operation=operation,tracking_number=NULL WHERE order_id=?').bind(id(12)),
    db.prepare('UPDATE wholesale_royal_mail_shipments SET retired_operation=?,tracking_number=NULL WHERE order_id=?').bind('earlier-operation',id(1)),
    db.prepare('UPDATE wholesale_royal_mail_shipments SET retired_operation=operation WHERE order_id=?').bind(id(2)),
  ]);
  const read=()=>data('/attention');
  assert.deepEqual((await read()).orders.map(r=>r.kind),['booking','collection','booking']);
  assert.equal(calls.length,0);
  const eventTime=new Date(now-1800_000).toISOString();
  responses.set(num(4),{status:'200',summary:{statusCategory:'EXCEPTION',lastEventName:'Delivery attempted',lastEventDateTime:eventTime}});
  responses.set(num(8),{status:'200',summary:{statusCategory:'DELIVERED',lastEventName:'Delivered',lastEventDateTime:eventTime}});
  carrierError=503;
  assert.ok((await call('/tick?time='+now)).status>=500);
  const unavailable=(await read()).orders.filter(r=>r.kind==='no_scan');
  assert.deepEqual(unavailable.map(r=>r.id),[id(2),id(7)],'only printed Ready labels surface an unavailable scan');
  for(const issue of unavailable) assert.match(issue.evidence,/unavailable.*retry/);
  carrierError=undefined;calls.length=0;
  const firstPoll=now+31*60_000;
  for (const res of await Promise.all([call('/tick?time='+firstPoll),call('/tick?time='+firstPoll)])) assert.equal(res.status,200,await res.text());
  assert.equal(calls.length,1,'concurrent ticks share one carrier read');assert.deepEqual(calls[0].sort(),[2,3,4,5,7,8].map(num));
  const page=await read();
  assert.equal(page.cutoff,'13:30');assert.equal(page.trackingEnabled,true);
  assert.deepEqual(page.orders.map(r=>[r.id,r.kind,r.box]),[[id(1),'booking',null],[id(2),'collection',null],[id(3),'no_scan',null],[id(4),'exception',2],[id(11),'booking',null]]);
  assert.match(page.orders[4].evidence,/rejected.*postcode/);
  assert.equal(page.orders[3].trackingUrl,'https://www.royalmail.com/track-your-item#/tracking-results/'+num(4));
  assert.equal((await data('/attention?kind=no_scan')).orders.length,1);
  assert.doesNotMatch(JSON.stringify(page),/PRIVATE|Private recipient|claimed|fixture-secret|fixture-key/);
  const first=await data('/attention?limit=2');
  assert.deepEqual((await data('/attention?limit=2&cursor='+encodeURIComponent(first.nextCursor))).orders.map(r=>r.kind),['no_scan','exception']);
  assert.equal((await call('/attention?kind=no_scan&cursor='+encodeURIComponent(first.nextCursor))).status,400);
  responses.set(num(3),{status:'200',summary:{statusCategory:'IN_TRANSIT',lastEventName:'Received at depot',lastEventDateTime:new Date(now+3000).toISOString()}});
  responses.set(num(4),{status:'200',summary:{statusCategory:'DELIVERED',lastEventName:'Delivered',lastEventDateTime:new Date(now+4000).toISOString()}});
  assert.equal((await call('/tick?time='+(now+3*3600_000))).status,200);
  assert.deepEqual((await read()).orders.map(r=>r.kind),['booking','collection','booking']);
  assert.ok(!calls[1].includes(num(8)),'terminal parcels stop polling');
  await db.prepare("UPDATE wholesale_royal_mail_setup_checks SET scope='retired'").run();
  assert.equal((await read()).cutoff,null);
  assert.deepEqual((await read()).orders.map(r=>r.kind),['booking','no_scan','booking'],'a label still awaiting its first scan for 24 hours needs review even with no collection cutoff');
  await db.prepare('UPDATE wholesale_royal_mail_shipments SET candidate_provider_id=120 WHERE order_id=?').bind(id(12)).run();
  assert.deepEqual((await data('/attention?kind=booking')).orders.map(row=>row.id),[1,11,12].map(id),
    'new carrier evidence restores an archived operation to delivery issues');

  const tick=now+6*3600_000;
  const when=new Date(tick-10_000).toISOString();
  const summary=(name,date=when,category='IN_TRANSIT',code=null)=>({status:'200',summary:{
    lastEventName:name,lastEventDateTime:date,statusCategory:category,lastEventCode:code}});
  for (const n of [13,14,15,16,17,18,19,20,21,22,23,24]) {
    const order={business:'Fixture',customerId:'customer',preview:false,status:'Ready',delivery:'Delivery',grams:1000,lines:[]};
    await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)").bind(id(n),JSON.stringify(order),now).run();
    await db.prepare(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,weight_grams,
      updated_at,requested_at,booking_connection,tracking_number,label_downloaded_at) VALUES(?,'labelled',?,1,?,1400,?,?,?,?,?)`)
      .bind(id(n),'operation'+n,n===18?17:n,now,now,n===19?'retired account':connection,n===20?num(21):num(n),now).run();
    responses.set(num(n),summary('Accepted at a Post Office'));
  }
  responses.set(num(14),summary('Sender has despatched item'));
  responses.set(num(15),summary('Item received', new Date(now-1).toISOString()));
  responses.set(num(16),summary('Item received', new Date(tick+1000).toISOString()));
  responses.set(num(22),summary('Unrecognised event',when,'DELIVERED'));
  responses.set(num(23),summary('Forwarded - Mis-sort',when,'IN TRANSIT','EVNMI'));
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  beforeReply=async()=>{entered.resolve(); await resume.promise;};
  const pending=call('/tick?time='+tick);
  await Promise.race([entered.promise, pending.then(r=>{throw Error("Scan finished before carrier request (HTTP "+r.status+")");})]);
  await db.prepare('UPDATE wholesale_royal_mail_shipments SET provider_id=999 WHERE order_id=?').bind(id(24)).run();
  resume.resolve();
  const scan=await pending;
  assert.equal(scan.status,200,await scan.text());
  beforeReply=null;
  const receipts=()=>db.prepare('SELECT shipment_id,booking_operation,provider_id,number,event_at,event_code,event_kind FROM wholesale_royal_mail_custody WHERE shipment_id>=? ORDER BY shipment_id')
    .bind(id(13)).all().then(r=>r.results);
  assert.deepEqual((await receipts()).map(row=>[row.shipment_id,row.provider_id,row.event_at,row.event_code,row.event_kind]),[
    [id(13),13,Date.parse(when),'','in_transit'],[id(23),23,Date.parse(when),'EVNMI','exception'],
  ],'only qualified physical scans establish custody for the unchanged matching booking');
  for(const n of [17,18,19,20,21]) assert.ok(!calls.at(-1).includes(num(n)),'invalid booking identity is excluded before contacting the carrier');
  responses.set(num(16),summary('Pre-advice',when,'IN_TRANSIT'));
  responses.set(num(24),summary('Pre-advice',when,'IN_TRANSIT'));
  const again=await call('/tick?time='+(tick+31*60_000));
  assert.equal(again.status,200,await again.text());
  assert.equal((await receipts()).length,2,'retries retain earlier evidence and do not attach the old response to a changed provider ID');
  await db.prepare("UPDATE wholesale_royal_mail_scan_checks SET next_at=0").run();
  responses.delete(num(24));
  const count=calls.length;
  assert.equal(await data('/single?id='+id(24)),'not-found');
  assert.equal(await data('/single?id='+id(24)),null);
  assert.deepEqual(calls.slice(count),[[num(24)]],'manual checks reuse the scheduler lease and only read the requested parcel');

  const rejectedAt=tick+3*3600_000;
  carrierError=401;
  assert.equal((await call('/tick?time='+rejectedAt)).status,200,'a carrier credential rejection is an operational state');
  const blocked=await read();
  assert.equal(blocked.trackingRejectedAt,rejectedAt);
  assert.equal(blocked.trackingEnabled,false);
  assert.equal((await data('/checks')).trackingRejectedAt,rejectedAt);
  const settings=await data('/settings');
  assert.equal(settings.trackingRejectedAt,rejectedAt);
  assert.equal(settings.bookingConfigured,true);
  assert.doesNotMatch(JSON.stringify(settings),/fixture-key|fixture-id|fixture-secret|connection_scope/);
  const paused=calls.length;
  assert.equal(await data('/single?id='+id(24)),'tracking-rejected');
  assert.equal((await call('/tick?time='+(rejectedAt+3600_000))).status,200);
  assert.equal(calls.length,paused,'parcel refreshes and scheduled checks avoid the rejected credentials');
  carrierError=403;
  const recheckedAt=rejectedAt+6*3600_000;
  assert.equal((await call('/tick?time='+recheckedAt)).status,200);
  assert.equal(calls.length,paused+1,'the scheduler rechecks in case carrier access has been restored');
  assert.equal((await data('/settings')).trackingRejectedAt,recheckedAt);

  const updated=await call('/credentials','PUT',{ifVersion:settings.version,kind:'tracking',
    clientId:'updated-id',clientSecret:'updated-secret',acceptTerms:true});
  assert.equal(updated.status,200,await updated.clone().text());
  assert.equal((await updated.json()).trackingRejectedAt,null,'a replacement pair is independent of the rejected connection');
  carrierError=undefined;
  assert.equal((await call('/tick?time='+(recheckedAt+60_000))).status,200);
  assert.equal(calls.length,paused+2);
  assert.equal((await read()).trackingRejectedAt,null);
  assert.equal((await data('/checks')).trackingRejectedAt,null);

  const pendingConsignment = id(30) + '-C2';
  const issueOrder = n => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
    .bind(id(n),JSON.stringify({business:'Fixture',customerId:'customer',status:'Ready',delivery:'Delivery',preview:false}),now);
  const unconfirmed = (reference, parentReference = null) => db.prepare(`INSERT INTO wholesale_royal_mail_shipments
    (order_id,state,operation,order_version,weight_grams,updated_at,requested_at,consignment_of)
    VALUES(?,'review','unconfirmed-booking',1,1400,?,?,?)`).bind(reference,now,now,parentReference);
  await db.batch([issueOrder(30),issueOrder(31),unconfirmed(pendingConsignment),
    unconfirmed(id(30)+'-B1',pendingConsignment),unconfirmed(id(30)+'-B2',pendingConsignment),unconfirmed(id(31))]);
  const issuePage = await data('/attention?kind=booking&limit=1&cursor='+encodeURIComponent('booking:'+id(29)));
  assert.deepEqual(issuePage.orders.map(({id,box,isConsignment,boxCount})=>[id,box,isConsignment,boxCount]),[[id(30),null,true,2]]);
  assert.equal(issuePage.nextCursor,'booking:'+pendingConsignment);
  const nextIssue = await data('/attention?kind=booking&limit=1&cursor='+encodeURIComponent(issuePage.nextCursor));
  assert.deepEqual(nextIssue.orders.map(row=>row.id),[id(31)]);

  const parent = id(25);
  const weights = Array(21).fill(1400);
  const tracked = weights.map((_,i)=>num(250+i));
  const consignment = parent+'-C'+weights.length;
  const planFingerprint = 'consignment-fixture';
  await db.batch([
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
      .bind(parent,JSON.stringify({business:'Example roastery',customerId:'customer',status:'Ready',delivery:'Delivery',preview:false}),now),
    db.prepare('INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,?,?,?)')
      .bind(parent,'consignment-plan',JSON.stringify(weights),planFingerprint),
    ...tracked.map((tracking,i)=>db.prepare(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,
      weight_grams,updated_at,requested_at,booking_connection,tracking_number,label_downloaded_at,shipping_fingerprint,consignment_of)
      VALUES(?,'labelled','consignment-booking',1,2500,1400,?,?,?,?,?,?,?)`)
      .bind(parent+'-B'+(i+1),now,now,connection,tracking,now,planFingerprint,consignment)),
  ]);
  const beforeConsignment = calls.length;
  assert.equal(await data('/single?id='+consignment),'not-found');
  const batches = calls.slice(beforeConsignment);
  assert.deepEqual(batches.map(items=>items.length),[20,1]);
  assert.deepEqual(batches.flat().sort(),tracked.slice().sort(),'a manual consignment refresh checks every box without querying unrelated shipments');
  assert.equal(await data('/single?id='+consignment),null,'the scheduled retry lease also applies to boxes from a manual consignment refresh');
});

test('physical delivery, sender advice and delivery attempts have independent meanings',()=>{
  assert.equal(royalMailScanState('Delivered to sender','DELIVERED'),'exception');
  assert.equal(royalMailScanState('Delivered back to sender','DELIVERED'),'exception');
  assert.equal(royalMailScanState('We tried to deliver','IN_TRANSIT'),'exception');
  assert.equal(royalMailScanState('Not yet delivered','DELIVERED'),'exception');
  assert.equal(royalMailScanState('Sender has despatched item','IN_TRANSIT'),'awaiting');
  assert.equal(royalMailScanState('Delivered to neighbour','DELIVERED'),'delivered');
  assert.equal(royalMailScanState('Delivered to local office',null),'unknown');
  assert.equal(royalMailScanState(null,null),'unknown');
});

test('only timely explicit carrier delivery evidence completes the parcel', () => {
  const now = Date.now(), event = now - 500;
  const row = { booking_start: now - 2000, label_printed: now - 1000, scan_checked: now,
    scan_event: new Date(event).toISOString(), scan_status: 'delivered', scan_description: 'Delivered to neighbour' };
  assert.equal(royalMailParcelDelivered(row, now), true);
  assert.equal(royalMailParcelDelivered({...row, label_printed:null}, now), true, 'official delivery after an external label download');
  assert.equal(royalMailParcelDelivered({...row, label_printed:null, scan_event:null, public_status:'delivered',
    public_observed:event, public_checked:now}, now), false, 'public delivery needs a current printed label');
  for (const scan_description of ['Unrecognised event', 'Delivery attempted', 'Not delivered', 'Delivered to sender', 'Out for delivery']) {
    assert.equal(royalMailParcelDelivered({...row, scan_description}, now), false, scan_description);
  }
  assert.equal(royalMailParcelDelivered({...row, public_status: 'exception', public_observed: event + 1, public_checked: now}, now), false);
  assert.equal(royalMailParcelDelivered({...row, public_status: 'exception', public_observed: event - 1, public_checked: now}, now), true);
  assert.equal(royalMailParcelDelivered({...row, scan_checked: event - 1}, now), false);
  assert.equal(royalMailParcelStage({...row, public_status:'exception', public_observed:event, public_checked:now}, now), 'exception');
  assert.equal(royalMailParcelStage({...row, public_status:'out-for-delivery', public_observed:event+1, public_checked:now}, now), 'in_transit');
});

test('automatic dispatch requires an explicit physical carrier event',()=>{
  for(const [description,category,code] of [
    [null,'DELIVERED','EVNDL'],['Item received','PRE_ADVICE'],['Sender has despatched item','IN_TRANSIT'],
    ['Out for delivery tomorrow','IN_TRANSIT'],['Electronic information received','IN_TRANSIT'],
    ['Item received at sender depot','IN_TRANSIT'],['Received at partner warehouse','IN_TRANSIT'],
    ['Received at depot','IN_TRANSIT','EVNDL'],['Unrecognised event','DELIVERED'],
    ['Not delivered','DELIVERED'],['Item received','UNKNOWN'],['Delivered','IN_TRANSIT'],
    ['Forwarded - Mis-sort','IN_TRANSIT','UNKNOWN'],
  ]) assert.equal(royalMailPhysicalScan(description,category,code??null),false,description);
  for(const [description,category,code] of [
    ['Accepted at a Post Office','IN_TRANSIT'],['Item received at Norwich MC','IN_TRANSIT'],
    ['Collected by Royal Mail','COLLECTED'],['Item delivered','DELIVERED'],
    ['Out for delivery','OUT_FOR_DELIVERY'],['Delivered to neighbour','DELIVERED','EVNDL'],
    ['Forwarded - Mis-sort','IN TRANSIT','EVNMI'],
  ]) assert.equal(royalMailPhysicalScan(description,category,code??null),true,description);
});
