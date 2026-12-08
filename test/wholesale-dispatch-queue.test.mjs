import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import "../public/shared/wholesale-preparation.js";
import { DISPATCH_QUEUE_BATCH } from "../src/wholesale/dispatchQueueCandidates.ts";

const root = fileURLToPath(new URL("../",import.meta.url));
const id = n => "WS-" + n.toString(16).toUpperCase().padStart(32,"0");
const base = {status:"Ready",preview:false,business:"Norwich Coffee",delivery:"Delivery",customerId:"account",
  grams:1000,pence:98765,lines:[],dispatchDate:"2026-12-01",paymentTerms:{id:"net-30"},
  locationSnapshot:{address:"10 Dove Street, Norwich, Norfolk",postcode:"NR2 1DE",contact:"Private recipient"},
};
const binding = value => ({type:"text",value});

test("Staff and Admin dispatch queue share accurate role-limited packing, label and carrier-scan stages with guarded paging", async t => {
  const exp = Date.now() + 60 * 60 * 1000;
  const sessions = {
    staff: { user: { id: "queue-staff", name: "Queue Staff", role: "staff" }, sessionVersion: 1, sid: "queue-staff-session", exp },
    admin: { user: { id: "queue-admin", name: "Queue Admin", role: "admin" }, sessionVersion: 1, sid: "queue-admin-session", exp },
  };
  const bundle = await build({stdin:{resolveDir:root,contents:`
    import { ensureSchema } from "./src/schema";
    import { handleStaffOrders } from "./src/staffOrders";
    import { handleWholesaleAdmin } from "./src/wholesale";
    import { errorResponse } from "./src/http";
    const sessions = ${JSON.stringify(sessions)};
    export default { async fetch(req,env) {
      await ensureSchema(env);
      const session = sessions[req.headers.get("role")];
      const { user } = session;
      const [workspace,...parts]=new URL(req.url).pathname.slice(1).split("/");
      try {
        return workspace==="admin" ? await handleWholesaleAdmin(req,env,parts.join("/"),user,{},undefined,session)
          : await handleStaffOrders(req,env,parts.join("/"),user,{},undefined,session);
      } catch(error) { if(error.status) return errorResponse(error); throw error; }
    }};
  `}, format:"esm",platform:"browser",target:"es2022",bundle:true,write:false,external:["cloudflare:*"]});
  const worker = new Miniflare({host:"127.0.0.1",port:0,telemetry:{enabled:false},cf:false,workers:[{config:{
    name:"queue-test",compatibilityDate:"2026-10-01",manifest:{modulesRoot:root,mainModule:"index.js",
      modules:{"index.js":{type:"esm",contents:bundle.outputFiles[0].text}}},
    env:{DB:{type:"d1",name:"queue-db"},WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:binding("test-click-drop"),
      WHOLESALE_ROYAL_MAIL_SERVICE_CODE:binding("TPS48"),WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING:binding("yes"),ROYAL_MAIL_BROWSER:binding("fixture")},
  },dev:{outboundService:{type:"fetcher",handler(){throw new Error("The queue attempted a provider operation.");}}}}]});
  t.after(()=>worker.dispose());
  function req(role="admin",space=role,path="dispatch-queue",method="GET",body) {
    return worker.dispatchFetch("https://example.com/"+space+"/"+path,{method,headers:{role,"content-type":"application/json"},
      ...(body&&{body:JSON.stringify(body)})});
  }
  async function queue(role="staff",query="") {
    const result = await req(role,role,"dispatch-queue"+query);
    assert.equal(result.status,200,await result.clone().text());
    assert.match(result.headers.get("cache-control"),/no-store/);
    return result.json();
  }
  assert.equal((await req("staff","admin")).status,403);
  const db=await worker.getD1Database("DB");
  const query=(sql,...args)=>db.prepare(sql).bind(...args);
  await db.batch(Object.values(sessions).map(({ user, sessionVersion }) => query(
    `INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at,active,session_ver)
     VALUES (?,?,?,?,'x','x',0,0,1,?)`, user.id, user.name, user.name.toLowerCase(), user.role, sessionVersion,
  )));
  assert.equal((await req("staff")).status,403);
  await db.batch([
    query("INSERT INTO staff_order_access(user_id,enabled,updated_at,updated_by) VALUES(?,1,0,?)", sessions.staff.user.id, sessions.admin.user.id),
    query("INSERT INTO wholesale_preview(kind,id,data,updated_at) VALUES('customer','account',?,0)",JSON.stringify({status:"Active"})),
    query("INSERT INTO wholesale_preview(kind,id,data,updated_at) VALUES('customer','held',?,0)",JSON.stringify({status:"On hold"})),
    query("UPDATE wholesale_royal_mail_settings SET enabled=1"),
  ]);
  const seed=(n,changes={})=>query("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,0)",id(n),JSON.stringify({...base,...changes}));
  const at=Date.now();
  const account=createHash("sha256").update("test-click-drop").digest("base64");
  const number=n=>"AB"+String(n).padStart(9,"0")+"GB";
  const shipment=(n,state,provider=null,download=null,due=null,requested=1)=>query(
    "INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,weight_grams,updated_at,label_downloaded_at,recovery_due_at,requested_at,booking_connection,tracking_number) VALUES(?,?,?,1,?,1200,1,?,?,?,?,?)",
    id(n),state,"op-"+n,provider,download ? at : null,due,requested,account,provider ? number(n) : null);
  await db.batch([
    seed(1),seed(2),seed(3),seed(4),seed(5),seed(6,{customerId:"held"}),seed(7,{locationSnapshot:{address:"UNKNOWN",postcode:"??"}}),
    seed(8),seed(9),seed(10),seed(11,{status:"Dispatched"}),seed(12,{skipped:true}),seed(13,{delivery:"Collection"}),
    seed(14,{deletedAt:1}),seed(15,{preview:true}),seed(16,{delivery:" courier "}),seed(18,{status:"New"}),seed(19,{status:"Preparing"}),
    shipment(2,"labelled",2),shipment(3,"labelled",3,123),shipment(4,"review",null,null,Date.now()+1000),
    shipment(5,"review",null,null,0),shipment(8,"created",8),shipment(9,"failed"),shipment(10,"failed",null,null,null,0),
  ]);
  const plan=await query("EXPLAIN QUERY PLAN "+DISPATCH_QUEUE_BATCH,"",100).all();
  assert.ok(plan.results.some(row=>row.detail.startsWith("SEARCH ") && row.detail.includes("wholesale_dispatch_queue_guided_orders")),JSON.stringify(plan.results));
  assert.ok(plan.results.every(row=>!row.detail.includes("TEMP B-TREE")),JSON.stringify(plan.results));
  const expected={pack:2,weigh:3,print:1,tracking:1,handover:1,attention:5,checking:1};
  const staff=await queue();
  assert.deepEqual(staff.counts,expected);
  assert.equal(staff.orders.length,13);
  assert.deepEqual(staff.orders.filter(order=>order.stage==="pack").map(order=>[order.action,order.actionLabel]),[["order","Start packing"],["order","Continue packing"]]);
  assert.equal(staff.orders.find(o=>o.id===id(3)).action,"shipping");
  assert.doesNotMatch(JSON.stringify(staff), /Private recipient|98765|10 Dove Street|customerId|TPS48/);
  const admin=await queue("admin");
  assert.deepEqual(admin.counts,expected);
  assert.deepEqual(admin.orders.map(o=>[o.id,o.stage]),staff.orders.map(o=>[o.id,o.stage]));
  // Returning from a printed label should show only the remaining preparation work, even across pages.
  const expectedWork=staff.orders.filter(row=>["pack","weigh","print"].includes(row.stage));
  for (const role of ["staff","admin"]) {
    const first=await queue(role,"?stage=work&limit=2");
    assert.match(first.nextCursor,/^work:/);
    const rest=await queue(role,"?stage=work&cursor="+encodeURIComponent(first.nextCursor));
    assert.deepEqual([...first.orders,...rest.orders].map(row=>row.id),expectedWork.map(row=>row.id));
    assert.equal(rest.nextCursor,null);
    assert.deepEqual(first.counts,expected);
  }
  assert.equal(admin.orders.find(o=>o.id===id(6)).action,"account");
  assert.equal(staff.orders.find(o=>o.id===id(6)).action,"shipping");
  assert.equal(staff.orders.find(o=>o.id===id(9)).stage,"attention");
  assert.equal(staff.orders.find(o=>o.id===id(10)).stage,"weigh");

  // The operational workspace includes non-postal work and resolves exceptions before counting or paging.
  await db.batch([
    seed(20,{delivery:"Local bike delivery",locationSnapshot:{...base.locationSnapshot,name:"Market Lane"}}),
    seed(21,{status:"Cancelled",delivery:"Roastery collection"}),
  ]);
  for (const role of ["admin","staff"]) {
    const list = async params => {
      const response = await req(role,role,"orders?fulfilment=1&"+(role==="admin"?"workspace=1":"view=queue")+"&"+params);
      assert.equal(response.status,200,await response.clone().text());
      return response.json();
    };
    const parcels = await list("status=open&method=post");
    const labelled = parcels.orders.find(row=>row.id===id(2));
    assert.equal(labelled.dispatchStep.stage,"print");
    assert.equal(labelled.dispatchStep.version,labelled.version);
    assert.ok(parcels.orders.some(row=>row.id===id(16)), "legacy courier delivery remains postal");
    const bike = await list("status=open&method=bike&q=Market%20Lane");
    assert.equal(bike.count,1);
    assert.deepEqual(bike.orders.map(row=>row.id),[id(20)]);
    assert.equal(bike.orders[0].dispatchStep,undefined);
    assert.deepEqual((await list("status=open&method=collection")).orders.map(row=>row.id),[id(13)]);
    assert.deepEqual((await list("status=history")).orders.map(row=>row.id).sort(),[id(11),id(21)]);
    const issues = await list("status=attention");
    assert.equal(issues.count,expected.attention+expected.checking);
    assert.deepEqual(issues.orders.map(row=>row.id).sort(),staff.orders.filter(row=>["attention","checking"].includes(row.stage)).map(row=>row.id).sort());
    const hold=issues.orders.find(row=>row.id===id(6)).dispatchStep;
    assert.equal(hold.action,role==="admin"?"account":"shipping");
    if (role==="staff") assert.doesNotMatch(JSON.stringify(issues), /Private recipient|98765|10 Dove Street|customerId|TPS48|totalPence/);
    assert.equal((await list("status=attention&method=bike")).count,0);
    assert.equal((await req(role,role,"orders?method=unlisted")).status,400);
  }

  await db.batch([seed(17),shipment(17,"review",null,null,0),
    query("UPDATE wholesale_royal_mail_shipments SET retired_operation=operation WHERE order_id=?",id(17))]);
  for (const role of ["admin","staff"]) {
    const result=await queue(role);
    assert.deepEqual(result.counts,expected);
    assert.ok(result.orders.every(order=>order.id!==id(17)));
  }
  assert.equal(await query("SELECT json_extract(data,'$.status') AS status FROM wholesale_preview WHERE kind='order' AND id=?",id(17)).first("status"),"Ready");
  await query("UPDATE wholesale_royal_mail_shipments SET candidate_provider_id=17 WHERE order_id=?",id(17)).run();
  assert.ok((await queue("admin","?stage=attention")).orders.some(order=>order.id===id(17)));
  await query("UPDATE wholesale_royal_mail_shipments SET candidate_provider_id=NULL WHERE order_id=?",id(17)).run();

  await query("UPDATE wholesale_royal_mail_shipments SET problem=? WHERE order_id=?",
    "Royal Mail rejected the order-reference lookup. The order list could not confirm this reference because it contained unreadable or conflicting booking details.",id(10)).run();
  for(const role of ["staff","admin"]){
    assert.equal((await queue(role,"?stage=weigh")).orders.find(o=>o.id===id(10)).stage,"weigh");
  }

  // Actual conflict evidence and a missing outbound marker keep the parcel on hold.
  const setProblem=(n,problem)=>query("UPDATE wholesale_royal_mail_shipments SET problem=? WHERE order_id=?",problem,id(n));
  await db.batch([
    setProblem(8,"Royal Mail accepted this order but could not generate its label. Private recipient"),
    setProblem(10,"Royal Mail rejected the order-reference lookup. (Royal Mail's reply named another order in channelOrderReference.)"),
  ]);
  for(const role of ["staff","admin"]){
    const result=await queue(role,"?stage=attention");
    assert.equal(result.counts.weigh,expected.weigh-1);
    assert.equal(result.counts.attention,expected.attention+1);
    for(const [n,label,reason] of [[8,"Review label",/label problem/],[10,"Review booking",/existing booking/]]){
      const item=result.orders.find(o=>o.id===id(n));
      assert.equal(item.action,"shipping");
      assert.equal(item.actionLabel,role==="admin"?label:"View details");
      assert.match(item.reason,reason);
    }
    assert.doesNotMatch(JSON.stringify(result),/Private recipient|channelOrderReference/);
  }
  await query("UPDATE wholesale_royal_mail_shipments SET requested_at=NULL WHERE order_id=?",id(10)).run();
  for(const role of ["staff","admin"]){
    const legacy=(await queue(role,"?stage=attention")).orders.find(o=>o.id===id(10));
    assert.equal(legacy.action,"shipping");
    assert.equal(legacy.actionLabel,"Check label request");
    assert.match(legacy.reason,/postage outcome is unconfirmed/);
  }
  await db.batch([setProblem(8,null),query("UPDATE wholesale_royal_mail_shipments SET requested_at=0,problem=NULL WHERE order_id=?",id(10))]);

  // Keyset pages cross DB slices and keep global filtered counts even when the next action changes.
  const many=Array.from({length:110},(_,i)=>seed(100+i,{dispatchDate:i<2?"2026-11-01":null}));
  for(let i=0;i<many.length;i+=40) await db.batch(many.slice(i,i+40));
  const first=await queue("staff","?stage=weigh&limit=99");
  const second=await queue("staff","?stage=weigh&cursor="+encodeURIComponent(first.nextCursor));
  assert.equal(first.orders[0].id,id(100));
  assert.equal(first.orders.length,99);
  assert.equal(second.orders.length,14);
  assert.equal(second.nextCursor,null);
  assert.equal(new Set([...first.orders,...second.orders].map(o=>o.id)).size,113);
  assert.deepEqual(first.counts,second.counts);
  for(const query of ["?limit=101","?stage=unknown","?stage=all&cursor="+encodeURIComponent(first.nextCursor)]) {
    assert.equal((await req("staff","staff","dispatch-queue"+query)).status,400);
  }
  assert.equal((await req("staff","staff","dispatch-queue","POST",{})).status,405);

  // Changing an unrelated order field does not invalidate the label; changing its address does.
  const fingerprint=createHash("sha256").update(JSON.stringify([base.customerId,null,base.business,base.delivery,
    base.locationSnapshot.address,base.locationSnapshot.postcode,base.locationSnapshot.contact,base.grams,[]])).digest("base64");
  await query("UPDATE wholesale_royal_mail_shipments SET shipping_fingerprint=? WHERE order_id=?",fingerprint,id(2)).run();
  await query("UPDATE wholesale_preview SET data=json_set(data,'$.note','Private note'),version=2 WHERE id=?",id(2)).run();
  assert.equal((await queue("staff","?stage=print")).orders[0].id,id(2));
  await query("UPDATE wholesale_preview SET data=json_set(data,'$.locationSnapshot.address','52 Another Road, Norwich'),version=3 WHERE id=?",id(2)).run();
  assert.equal((await queue("staff","?stage=print")).orders.length,0);
  assert.match((await queue("admin","?stage=attention")).orders.find(o=>o.id===id(2)).reason,/order changed/i);
  await query("UPDATE wholesale_preview SET data=?,version=1 WHERE id=?",JSON.stringify(base),id(2)).run();

  // Coffee below 30 kg can exceed the one-parcel limit once the bags, overfill and box are added.
  const kilos=quantity=>({grams:quantity*1000,lines:[{productId:"beans",pack:"kilo",grams:1000,quantity}]});
  await db.batch([seed(280,kilos(28)),seed(270,kilos(27)),seed(290,{grams:29500}),seed(291,{grams:29501}),
    seed(292,kilos(28)),shipment(292,"labelled",292,123)]);
  const attention=await queue("admin","?stage=attention");
  for(const n of [280,291]) assert.match(attention.orders.find(o=>o.id===id(n)).reason,/exceeds 30 kg.*each sealed box/);
  assert.equal(attention.orders.some(o=>o.id===id(270)||o.id===id(290)),false);
  assert.equal((await queue("staff","?stage=handover")).orders.some(o=>o.id===id(292)),true);

  // Printed boxes await physical evidence separately.
  const parent = id(707);
  const boxContents = JSON.stringify({ basis: JSON.stringify([98765,0,null,[]]), quantities: [[],[]], goodsPence: [49382, 49383] });
  // Before carrier tracking numbers arrive, the combined booking exists without any child rows.
  const whole = id(706), consignment = whole + "-C2";
  await db.batch([
    seed(706),
    query("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint,contents) VALUES(?,?,?,?,?)",whole,"plan","[1200,1300]",fingerprint,boxContents),
    query(`INSERT INTO wholesale_royal_mail_shipments
       (order_id,state,operation,order_version,weight_grams,updated_at,requested_at,shipping_fingerprint,package_weights)
       VALUES(?,'review','combined-booking',1,2500,1,10,?,'[1200,1300]')`,consignment,fingerprint),
  ]);
  const queueRow = role => queue(role,"?stage=checking").then(view=>view.orders.find(row=>row.id===whole));
  assert.equal((await queueRow("admin")).actionLabel,"Check consignment");
  assert.equal((await queueRow("staff")).actionLabel,"Check consignment");
  assert.equal((await queue("admin","?stage=weigh")).orders.some(row=>row.id===whole),false);
  await query("UPDATE wholesale_royal_mail_shipments SET state='created',provider_id=7060 WHERE order_id=?",consignment).run();
  assert.match((await queue("admin","?stage=attention")).orders.find(row=>row.id===whole).reason,/booked the consignment/);

  await db.batch([seed(707), query("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint,contents) VALUES(?,?,?,?,?)",parent,"plan","[1200,1300]",fingerprint,boxContents)]);
  const nextBoxAction = async () => (await queue("admin","?limit=100&stage=print")).orders.find(row => row.id === parent);
  await query(`INSERT INTO wholesale_royal_mail_shipments
    (order_id,state,operation,order_version,provider_id,weight_grams,updated_at,label_downloaded_at,requested_at,shipping_fingerprint)
    VALUES(?,'labelled','first',1,7071,1200,1,20,10,?)`, parent+"-B1",fingerprint).run();
  await query(`INSERT INTO wholesale_royal_mail_shipments
    (order_id,state,operation,order_version,weight_grams,updated_at,requested_at,shipping_fingerprint)
    VALUES(?,'review','second',1,1300,1,10,?)`,parent+"-B2",fingerprint).run();
  assert.ok((await queue("staff","?stage=checking")).orders.find(row=>row.id===parent));
  await query("UPDATE wholesale_royal_mail_shipments SET state='labelled',provider_id=7072 WHERE order_id=?",parent+"-B2").run();
  assert.match((await nextBoxAction()).reason,/1 of 2 box labels/);
  await query("UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=30 WHERE order_id=?",parent+"-B2").run();
  const savedBoxIds=[parent+"-B1",parent+"-B2"];
  await db.batch(savedBoxIds.map((box,i)=>query("UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=?,booking_connection=?,tracking_number=? WHERE order_id=?",at,account,number(7071+i),box)));
  const trackingView=async()=>(await queue("staff","?stage=tracking")).orders.find(row=>row.id===parent);
  assert.equal((await trackingView()).action,"shipping");
  await query("INSERT INTO wholesale_royal_mail_custody(shipment_id,booking_operation,provider_id,number,booking_connection,event_at,event_code,observed_at) VALUES(?,?,?,?,?,?,?,?)",savedBoxIds[0],"first",7071,number(7071),account,at,"received",at).run();
  assert.match((await trackingView()).reason,/1 of 2 boxes/);
  // A first sighting of Delivered is a review task for the identified box. Reads never record a handover.
  await query(`INSERT INTO wholesale_royal_mail_public_tracking
    (shipment_id,booking_operation,provider_id,number,booking_connection,next_at,status,last_result,status_since_at,observed_at,checked_at)
    SELECT order_id,operation,provider_id,tracking_number,booking_connection,0,'delivered','observed',?,?,? FROM wholesale_royal_mail_shipments
    WHERE order_id=?`,at,at,at,savedBoxIds[1]).run();
  const issueRow=async()=> {
    const res=await req("admin","admin","royal-mail/attention?kind=delivery_review");
    assert.equal(res.status,200,await res.clone().text());
    return (await res.json()).orders.find(row=>row.id===parent);
  };
  for (const role of ["staff","admin"]) {
    const task=(await queue(role,"?stage=attention&limit=100")).orders.find(row=>row.id===parent);
    assert.match(task.reason,/box 2 of 2 as delivered.*acceptance scan is missing/);
    assert.equal(task.action,"shipping");
    const res=await req(role,role,"orders/"+parent+"/shipping");
    assert.equal(res.status,200,await res.clone().text());
    const {scanDispatch}=await res.json();
    assert.deepEqual(scanDispatch.parcels.map(p=>p.issue ?? null),[null,"delivery_review"]);
    assert.deepEqual(scanDispatch.deliveryProgress,{delivered:1,total:2});
    assert.equal(scanDispatch.confirmed,1);
  }
  assert.equal((await issueRow()).box,2);
  const stored=()=>query("SELECT json_extract(data,'$.status') status FROM wholesale_preview WHERE kind='order' AND id=?",parent).first("status");
  assert.equal(await stored(),"Ready");
  await query("UPDATE wholesale_royal_mail_public_tracking SET status='exception' WHERE shipment_id=?",savedBoxIds[1]).run();
  assert.equal(await issueRow(),undefined);
  assert.match((await queue("staff","?stage=attention&limit=100")).orders.find(row=>row.id===parent).reason,/delivery issue for box 2 of 2/);
  await query("UPDATE wholesale_royal_mail_public_tracking SET status='delivered',booking_operation='retired' WHERE shipment_id=?",savedBoxIds[1]).run();
  assert.equal(await issueRow(),undefined);
  assert.match((await trackingView()).reason,/1 of 2 boxes/);
  const exception=async(kind="exception")=>{
    const res=await req("admin","admin","royal-mail/attention?kind="+kind);
    assert.equal(res.status,200,await res.clone().text());
    return (await res.json()).orders.find(row=>row.id===parent);
  };
  const historicalTime=at-1000;
  await query("UPDATE wholesale_royal_mail_shipments SET carrier_status='Returned to sender',carrier_event_at=? WHERE order_id=?",
    new Date(historicalTime).toISOString(),savedBoxIds[1]).run();
  const historical=await exception();
  assert.equal(historical.kind,"returned");
  assert.deepEqual(await exception("returned"),historical);
  assert.equal(historical.evidence,"Returned to sender");
  assert.equal(historical.at,historicalTime);
  assert.equal(historical.box,2);
  await query("UPDATE wholesale_royal_mail_shipments SET carrier_status='In transit' WHERE order_id=?",savedBoxIds[1]).run();
  await query(`UPDATE wholesale_royal_mail_public_tracking SET status='exception',
    booking_operation=(SELECT operation FROM wholesale_royal_mail_shipments WHERE order_id=shipment_id) WHERE shipment_id=?`,savedBoxIds[1]).run();
  const recent=await exception();
  assert.match(recent.evidence,/tracking page reports a delivery issue/);
  assert.equal(recent.at,at);
  assert.equal(recent.checkedAt,at);
  assert.equal(recent.kind,"exception");
  assert.equal(await exception("returned"),undefined);
  await query("UPDATE wholesale_royal_mail_public_tracking SET returned_at=? WHERE shipment_id=?",at,savedBoxIds[1]).run();
  const returned=await exception();
  assert.equal(returned.kind,"returned");
  assert.equal(returned.box,2);
  assert.equal(returned.at,at);
  assert.match(returned.evidence,/returned to the sender/i);
  assert.deepEqual(await exception("returned"),returned);
  for (const role of ["staff","admin"]) {
    const task=(await queue(role,"?stage=attention&limit=100")).orders.find(row=>row.id===parent);
    assert.match(task.reason,/returned box 2 of 2 to the sender/i);
    const res=await req(role,role,"orders/"+parent+"/shipping");
    assert.equal(res.status,200,await res.clone().text());
    const {scanDispatch}=await res.json();
    assert.equal(scanDispatch.parcels[1].publicTracking.status,"returned");
    assert.equal(scanDispatch.parcels[1].issue,"returned");
    assert.equal(globalThis.SCWholesalePreparation.royalMailScanStage(scanDispatch).title,"Returned to sender");
    assert.ok(globalThis.SCWholesalePreparation.publicTrackingLines(scanDispatch,String).includes("Box 2 · Returned to sender · Seen "+at));
    assert.equal(scanDispatch.deliveryProgress,undefined);
  }
  assert.equal(await stored(),"Ready");
  await query("UPDATE wholesale_royal_mail_public_tracking SET returned_at=NULL WHERE shipment_id=?",savedBoxIds[1]).run();
  await query("UPDATE wholesale_royal_mail_public_tracking SET status='delivered' WHERE shipment_id=?",savedBoxIds[1]).run();
  assert.equal(await exception(),undefined);
  await query("UPDATE wholesale_preview SET version=2,data=json_set(data,'$.pence',87654) WHERE id=?",parent).run();
  assert.match((await queue("admin","?stage=attention")).orders.find(row=>row.id===parent).reason,/order changed/i);

  // Older clients cannot confirm a Royal Mail parcel manually.
  const confirm=(n,space,extra={})=>req(space,space,"orders/"+id(n),"PATCH",{ifVersion:1,status:"Dispatched",customerId:"account",queueHandover:true,...extra});
  const noDownload=await confirm(2,"admin");
  assert.equal(noDownload.status,409,await noDownload.clone().text());
  assert.equal((await noDownload.json()).code,"royal_mail_handover_review");
  for (const role of ["staff","admin"]) {
    const waiting=await confirm(3,role);
    assert.equal(waiting.status,409);
    assert.equal((await waiting.json()).code,"royal_mail_awaiting_scan");
  }
  await query("UPDATE wholesale_preview SET data=json_set(data,'$.status','On hold') WHERE id='account'").run();
  for(const role of ["admin","staff"]) {
    const response=await confirm(3,role);
    assert.equal(response.status,409,await response.clone().text());
    assert.equal((await response.json()).code,"royal_mail_account_on_hold");
  }
  assert.equal((await queue("staff","?stage=handover")).orders.length,0);
  assert.equal(await query("SELECT json_extract(data,'$.status') AS status FROM wholesale_preview WHERE id=?",id(3)).first("status"),"Ready");
  await query("UPDATE staff_order_access SET enabled=0 WHERE user_id=?", sessions.staff.user.id).run();
  assert.equal((await req("staff")).status,403);

});
