import assert from 'node:assert/strict';
import {test} from 'node:test';
import {royalMailParcelDelivered,royalMailParcelStage,royalMailScanState} from '../src/royalMailScanState.ts';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {Miniflare} from 'miniflare';
import '../public/shared/wholesale-preparation.js';
const root=fileURLToPath(new URL('../',import.meta.url));
const id=n=>'WS-'+String(n).padStart(32,'0');
const num=n=>'AB'+String(n).padStart(9,'0')+'GB';

test('delivery issues follow verified booking, cutoff and tracking evidence per parcel',async t=>{
  const bundle=await build({stdin:{resolveDir:root,contents:`
    import {applySchema} from './src/schema';
    import {handleWholesaleAdmin} from './src/wholesale';
    import {handleStaffOrders} from './src/staffOrders';
    import {shippingFingerprint} from './src/wholesaleRoyalMail';
    import {wholesaleDeliveryProgress} from './src/wholesale/customerParcels';
    import {refreshRoyalMailPublicTracking} from './src/wholesale/publicTrackingMonitor';
    import {errorResponse} from './src/http';
    export default {async fetch(req,env){try{
      const u=new URL(req.url);
      const user={id:'local',name:'Fixture',role:req.headers.get('role')};
      env = {...env, WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: 'yes', ROYAL_MAIL_BROWSER: {quickAction(){throw Error('Unexpected lookup')}}};
      if (u.pathname==='/schema') await applySchema(env);
      else if (u.pathname==='/fixture-fingerprint') return Response.json(await shippingFingerprint(await req.json()));
      else if (u.pathname==='/fixture-track') {
        const references=[];
        await refreshRoyalMailPublicTracking(env,+u.searchParams.get('at'),async (_browser,reference)=>{
          references.push(reference);
          return {kind:'observed', status: reference === 'AB000000042GB' ? 'exception' : 'delivered', laterCustody:true};
        },undefined,async()=>{});
        return Response.json(references);
      }
      else if (['/delivery','/historical-delivery'].includes(u.pathname)) {
        const id=u.searchParams.get('id');
        const progress=await wholesaleDeliveryProgress(u.pathname==='/delivery' ? env : {...env,WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING:'no'},
          [{id,version:1,status:'Dispatched'}]);
        return Response.json(progress.get(id) ?? null);
      }
      else if (u.pathname.startsWith('/orders/')) {
        const route=u.pathname.slice(1);
        if (user.role==='staff') return await handleStaffOrders(req,env,route,user);
        return await handleWholesaleAdmin(req,env,route,user,{});
      }
      else return await handleWholesaleAdmin(req,env,u.pathname==='/settings'?'royal-mail':'royal-mail/'+u.pathname.slice(1),user,{});
      return new Response('ok');
    }catch(e){if(e.status)return errorResponse(e);throw e;}}};
  `},format:'esm',platform:'browser',target:'es2022',bundle:true,write:false,external:['cloudflare:*']});
  const calls=[];
  const text=value=>({type:'text',value});
  const runtime=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name:'attention',compatibilityDate:'2026-10-01',manifest:{modulesRoot:root,mainModule:'index.js',modules:{'index.js':{type:'esm',contents:bundle.outputFiles[0].text}}},
    env:{DB:{type:'d1',name:'delivery-issues'},QUICKBOOKS_TOKEN_KEY:text(Buffer.alloc(32,32).toString('base64')),
      WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:text('fixture-key'),WHOLESALE_ROYAL_MAIL_SERVICE_CODE:text('NDA')}
  },dev:{outboundService:{type:'fetcher',handler:async req=>{
    calls.push(req.url);
    throw Error("Delivery attention must not contact a carrier");
  }}}}]});
  t.after(()=>runtime.dispose());
  const call=(path,method='GET',body,role='admin')=>runtime.dispatchFetch('https://fixture.test'+path,{method,
    headers:{role,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  async function data(path,method='GET',role='admin') {
    const res=await call(path,method,null,role);assert.equal(res.status,200,await res.clone().text());return res.json();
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
  const fingerprints = new Map();
  async function seed(n,state,status,extra={},box='') {
    const order={business:'Café '+n,customerId:'customer',status,dispatchedAt:status==='Dispatched'?ago:null,delivery:'Delivery',
      trackingUrl:box ? '' : 'https://www.royalmail.com/track-your-item#/tracking-results/'+num(n),preview:false,customerNote:'Private recipient',...extra};
    const fingerprint=await (await call('/fixture-fingerprint','POST',order)).json();
    fingerprints.set(n,fingerprint);
    await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)").bind(id(n),JSON.stringify(order),now).run();
    await db.prepare(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,weight_grams,
      updated_at,requested_at,booking_connection,tracking_number,label_downloaded_at,shipping_fingerprint) VALUES(?,?,?,1,?,1400,?,?,?,?,?,?)`)
      .bind(id(n)+box,state,'claimed'+n,state==='review'?null:n,ago,ago,connection,n===9?'123456789':num(n),state==='review'?null:ago,fingerprint).run();
  }
  for(const [n,state,status,extra={},box=''] of [
    [1,'review','Ready'],[2,'labelled','Ready'],[3,'labelled','Dispatched'],[4,'dispatched','Dispatched',{},'-B2'],
    [5,'labelled','Dispatched',{dispatchedAt:now-60_000}],[6,'review','Ready',{preview:true}],
    [7,'labelled','Ready',{dispatchDate:'2099-01-01'}],[8,'labelled','Dispatched'],[9,'labelled','Dispatched'],[10,'labelled','Dispatched',{trackingUrl:'https://other-courier.example/parcel'}],[11,'failed','Ready'],
    [12,'review','Ready'],
  ]){
    await seed(n,state,status,extra,box);
  }
  await db.prepare('INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,?,?,?)').bind(id(4),'plan','[1400,1400]',fingerprints.get(4)).run();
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
  const observed = now-60_000;
  const observation = (n,status,box='') => db.prepare(`INSERT INTO wholesale_royal_mail_public_tracking
    (shipment_id,booking_operation,provider_id,number,booking_connection,next_at,last_result,status,status_since_at,observed_at,checked_at)
    VALUES(?,?,?,?,?,0,'observed',?,?,?,?)`).bind(id(n)+box,'claimed'+n,n,num(n),connection,status,observed,observed,now);
  await db.batch([observation(3,'awaiting'),observation(4,'exception','-B2'), observation(8,'delivered')]);
  await db.prepare("UPDATE wholesale_royal_mail_shipments SET carrier_status='Delivered to recipient',carrier_event_at=? WHERE order_id=?")
    .bind(new Date(observed).toISOString(),id(8)).run();
  assert.deepEqual(await data('/historical-delivery?id='+id(8)),{delivered:1,total:1},
    'the verified shipment retains its dated delivery after retiring the tracking credentials');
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
  await db.prepare("UPDATE wholesale_royal_mail_public_tracking SET status='delivered',status_since_at=?,observed_at=?,checked_at=? WHERE shipment_id IN (?,?)")
    .bind(now,now,now,id(3),id(4)+'-B2').run();
  assert.deepEqual((await read()).orders.map(r=>r.kind),['booking','collection','booking']);
  await db.prepare("UPDATE wholesale_royal_mail_setup_checks SET scope='retired'").run();
  assert.equal((await read()).cutoff,null);
  assert.deepEqual((await read()).orders.map(r=>r.kind),['booking','no_scan','booking'],'a label still awaiting its first scan for 24 hours needs review even with no collection cutoff');
  await db.prepare('UPDATE wholesale_royal_mail_shipments SET candidate_provider_id=120 WHERE order_id=?').bind(id(12)).run();
  assert.deepEqual((await data('/attention?kind=booking')).orders.map(row=>row.id),[1,11,12].map(id),
    'new carrier evidence restores an archived operation to delivery issues');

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

  await t.test('only exact historical official links resume monitoring after dispatch', async () => {
    await db.batch([
      db.prepare('UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=1 WHERE label_downloaded_at IS NOT NULL'),
      db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer','customer',?,1,?)")
        .bind(JSON.stringify({status:'Active',noInvoice:true}),now),
      db.prepare("INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at) VALUES('local','Fixture','fixture','staff','test','test',?,?)").bind(now,now),
      db.prepare("INSERT INTO staff_order_access(user_id,enabled,updated_at,updated_by) VALUES('local',1,?,'fixture')").bind(now),
    ]);
    const URLs = new Map([
      [40, 'http://royalmail.com/track-your-item/#/tracking-results/'+num(40).toLowerCase()],
      [41, 'http://www.parcelforce.com/portal/pw/track?trackNumber='+num(41)+'&track=1'],
      [42, 'https://www.royalmail.com/portal/rm/track?trackNumber='+num(42)],
      [43, 'https://www.parcelforce.com/track-trace?trackNumber='+num(444)],
      [44, 'https://other-courier.example/track-trace?trackNumber='+num(44)],
      [45, 'https://www.royalmail.com.example/track-your-item#/tracking-results/'+num(45)],
      [46, 'https://www.parcelforce.com/track-trace?trackNumber='+num(46)+'&track=1&trackNumber='+num(42)],
      [47, 'https://www.parcelforce.com:8443/track-trace?trackNumber='+num(47)],
      [48, 'https://www.parcelforce.com/track-trace?trackNumber='+num(48)],
    ]);
    for (const [n,trackingUrl] of URLs) await seed(n,'labelled',n===48?'Ready':'Dispatched',{trackingUrl});

    assert.deepEqual((await data('/fixture-track?at='+now)).sort(),[40,41,42].map(num));
    assert.deepEqual((await data('/attention?kind=exception')).orders.map(row=>row.id),[id(42)]);
    assert.match((await data('/orders/'+id(42)+'/shipping/refresh-tracking','POST','staff')).trackingWarning,/checked recently/i);
    const nextCheck=await db.prepare('SELECT next_at FROM wholesale_royal_mail_public_tracking WHERE shipment_id=?').bind(id(42)).first('next_at');
    assert.equal(nextCheck,now+30*60_000);
    assert.match((await data('/orders/'+id(43)+'/shipping/refresh-tracking','POST')).trackingWarning,/no parcel eligible/i);
    for (const n of [40,41]) {
      assert.deepEqual(await data('/delivery?id='+id(n)),{delivered:1,total:1});
      for (const role of ['admin','staff']) {
        const view=await data('/orders/'+id(n)+'/shipping','GET',role);
        assert.deepEqual(view.scanDispatch.deliveryProgress,{delivered:1,total:1});
        assert.equal(view.scanDispatch.parcels[0].publicTracking.status,'delivered');
      }
      const stored=await db.prepare("SELECT json_extract(data,'$.trackingUrl') url FROM wholesale_preview WHERE id=?").bind(id(n)).first('url');
      assert.equal(stored,URLs.get(n));
    }
    await db.batch([43,44,45,46,47,48].map(n=>observation(n,'delivered')));
    for (const n of [43,44,45,46,47,48]) {
      assert.equal(await data('/delivery?id='+id(n)),null);
      const view=await data('/orders/'+id(n)+'/shipping');
      assert.equal(view.scanDispatch.parcels[0].publicTracking,undefined);
    }
    assert.equal(await db.prepare('SELECT COUNT(*) count FROM wholesale_royal_mail_custody WHERE shipment_id>=?').bind(id(40)).first('count'),0);
  });

  await t.test('parcel details attribute a restricted check only when its source is known', async () => {
    await seed(49,'labelled','Dispatched');
    await observation(49,'in-transit').run();
    for (const [result,source,restriction] of [
      ['rate-limited','browser','Cloudflare Browser Run restricted automated access'],
      ['blocked','carrier','Royal Mail paused automated access'],
      ['blocked',null,'Automated tracking access was restricted'],
      ['observed','browser',null],
    ]) {
      await db.prepare('UPDATE wholesale_royal_mail_public_tracking SET last_result=?,failure_source=? WHERE shipment_id=?')
        .bind(result,source,id(49)).run();
      for (const role of ['admin','staff']) {
        const {scanDispatch}=await data('/orders/'+id(49)+'/shipping','GET',role);
        assert.equal(scanDispatch.parcels[0].publicTracking.source,restriction && source || undefined);
        assert.deepEqual(globalThis.SCWholesalePreparation.publicTrackingLines(scanDispatch,String),[
          'In transit · Seen '+observed,...(restriction ? [restriction+' · Checked '+now] : []),
        ]);
      }
    }
  });

  assert.deepEqual(calls,[],'reads and setup changes never contact the retired credentialed API');

});

test('physical delivery, sender advice and delivery attempts have independent meanings',()=>{
  assert.equal(royalMailScanState('Delivered to sender'),'returned');
  assert.equal(royalMailScanState('Delivered back to sender'),'returned');
  assert.equal(royalMailScanState('We tried to deliver'),'exception');
  assert.equal(royalMailScanState('Not yet delivered'),'exception');
  assert.equal(royalMailScanState('Sender has despatched item'),'awaiting');
  assert.equal(royalMailScanState('Delivered to neighbour'),'delivered');
  assert.equal(royalMailScanState('Delivered to local office'),'unknown');
  assert.equal(royalMailScanState(null),'unknown');
});

test('only timely explicit carrier delivery evidence completes the parcel', () => {
  const now = Date.now(), event = now - 500;
  const row = { booking_start: now - 2000, label_printed: now - 1000,
    carrier_event_at: new Date(event).toISOString(), carrier_status: 'Delivered to neighbour' };
  assert.equal(royalMailParcelDelivered(row, now), true);
  assert.equal(royalMailParcelDelivered({...row, label_printed:null}, now), true, 'official delivery after an external label download');
  assert.equal(royalMailParcelDelivered({...row, label_printed:null, carrier_event_at:null, public_status:'delivered',
    public_observed:event, public_checked:now}, now), false, 'public delivery needs a current printed label');
  for (const carrier_status of ['Unrecognised event', 'Delivery attempted', 'Not delivered', 'Delivered to sender', 'Out for delivery']) {
    assert.equal(royalMailParcelDelivered({...row, carrier_status}, now), false, carrier_status);
  }
  assert.equal(royalMailParcelDelivered({...row, public_status: 'exception', public_observed: event + 1, public_checked: now}, now), false);
  assert.equal(royalMailParcelDelivered({...row, public_status: 'exception', public_observed: event - 1, public_checked: now}, now), true);
  assert.equal(royalMailParcelDelivered({...row, carrier_event_at: new Date(now + 1).toISOString()}, now), false);
  assert.equal(royalMailParcelStage({...row, public_status:'exception', public_observed:event, public_checked:now}, now), 'exception');
});

test('reading the public page again does not redate a parcel event', () => {
  const at = minutes => Date.UTC(2026, 10, 28, 14, minutes);
  const row = { booking_start: at(-60), label_printed: at(-55), public_observed: at(5), public_checked: at(5),
    carrier_event_at: new Date(at(0)).toISOString(), carrier_status: 'Delivered' };
  for (const public_status of ['in-transit', 'out-for-delivery']) {
    assert.equal(royalMailParcelStage({...row, public_status, public_since:at(5)}, at(6)), 'delivered');
    assert.equal(royalMailParcelStage({...row, public_status}, at(6)), 'delivered', 'legacy observation beside a dated shipment event');
  }
  assert.equal(royalMailParcelStage({...row, public_status:'exception', public_since:at(-5)}, at(6)), 'delivered',
    'rereading an earlier exception after delivery');
  assert.equal(royalMailParcelStage({...row, public_status:'exception', public_since:at(0)}, at(6)), 'exception',
    'explicit simultaneous conflict');
  const returned = {...row, carrier_status:'Returned to sender', carrier_event_at:new Date(at(3)).toISOString()};
  assert.equal(royalMailParcelStage({...returned, public_status:'delivered', public_since:at(2)}, at(6)), 'returned',
    'repeated public delivery cannot supersede a newer official return');
  assert.equal(royalMailParcelStage({...returned, public_status:'delivered', public_since:at(5)}, at(6)), 'returned',
    'seeing a generic delivery page later cannot turn a dated return into customer delivery');
  assert.equal(royalMailParcelStage({...returned, carrier_status:'Delivery attempted', public_status:'delivered', public_since:at(5)}, at(6)), 'delivered',
    'a verified delivery can follow a failed attempt');
  const pageOnly = {...row, carrier_event_at:null, public_status:'delivered'};
  assert.equal(royalMailParcelStage({...pageOnly, public_since:at(2)}, at(6)), 'delivered');
  assert.equal(royalMailParcelStage(pageOnly, at(6)), 'delivered', 'legacy matched observation');
  for (const invalid of [{public_since:at(-56)}, {public_since:at(6)}, {public_observed:at(6)}, {public_checked:at(7)}]) {
    assert.equal(royalMailParcelStage({...pageOnly, ...invalid}, at(6)), null);
  }
});
