import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";

const root = fileURLToPath(new URL("../",import.meta.url));
const bundle = await build({ stdin:{ resolveDir:root,contents:`
  export { handleWholesaleAdmin } from "./src/wholesale";
  export { shippingFingerprint } from "./src/wholesaleRoyalMail";
  export { handleTrackingReconciliation } from "./src/wholesale/trackingReconciliation";
` }, bundle:true,platform:"node",format:"esm",write:false });
const { handleWholesaleAdmin, shippingFingerprint, handleTrackingReconciliation } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const { applySchema } = await loadSchemaModule();
const dayMs = 86_400_000, hourly = 3_600_000;
const key = "sample-only-booking-key", account = createHash("sha256").update(key).digest("base64");
const orderId = n => "WS-" + String(n).padStart(32,"0"), ref = n => "AB" + String(n).padStart(9,"0") + "GB";
const today = new Date().toISOString().slice(0,10);
const daysAgo = n => new Date(Date.parse(today + "T12:00:00Z") - dayMs*n).toISOString().slice(0,10);
const labelAt = Date.parse(daysAgo(20)+"T12:00:00Z");
async function fixture(t) {
  const mf = new Miniflare({host:"127.0.0.1",port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name:"reconciliation",compatibilityDate:"2026-10-01",manifest:{modulesRoot:root,mainModule:"index.js",modules:{
      "index.js":{type:"esm",contents:'export default {fetch(){return new Response("fixture")}}'},
    }},env:{DB:{type:"d1",name:"reconciliation"}},
  }}]});
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database("DB"); await applySchema({DB});
  const sql = (statement,...values) => DB.prepare(statement).bind(...values);
  const env = {DB,WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:key,WHOLESALE_ROYAL_MAIL_SERVICE_CODE:"TPS48"};
  const endpoint = "https://admin.example.test/api/admin/wholesale/royal-mail/reconciliation";
  async function request(body,role="admin",usedEnv=env) {
    return (await handleWholesaleAdmin(new Request(endpoint,body ? {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)} : {}),
      usedEnv,"royal-mail/reconciliation",{id:"test-admin-id",name:"Fixture manager",role},{})).json();
  }
  async function order(n,{data={},box=false,booking=account}={}) {
    const fields = {preview:false,customerId:"customer-fixture",business:"Fixture café",delivery:"Delivery",status:"Ready",
      ...data};
    const fingerprint = await shippingFingerprint(fields);
    await sql("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)",orderId(n),JSON.stringify(fields),labelAt).run();
    if (box) await sql("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,'current','[1000,1000]',?)",orderId(n),fingerprint).run();
    for (const i of box ? [1,2] : [0]) {
      await sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,weight_grams,
        updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection) VALUES(?,'labelled','op',1,?,?,1000,?,?,?,?,?)`,
        orderId(n)+(box?"-B"+i:""),n+i,ref(n+i),labelAt,labelAt,labelAt,fingerprint,booking).run();
    }
  }
  return {DB,sql,env,request,order};
}

test("actual collection days are sampled per current physical box, isolated to the active booking account and admin roles",async t => {
  const {sql,request,env,order} = await fixture(t);
  const add = (n,day=daysAgo(1),role="admin") => request({action:"sample",day,number:ref(n)},role);
  for (const role of ["manager","staff"]) {
    await assert.rejects(request(undefined,role),{status:403});
    await assert.rejects(add(50,today,role),{status:403});
  }
  await order(50,{box:true});
  const first = await add(51); assert.equal(first.samples[0].box,1);
  const second = await add(52); assert.deepEqual(second.samples.map(s=>s.box).sort(),[1,2]);
  assert.equal((await add(51)).samples.length,2);
  await assert.rejects(add(51,daysAgo(2)),{status:409});
  await assert.rejects(add(51,"2026-02-30"),{status:400});
  await assert.rejects(add(51,daysAgo(30)),{status:400});
  await order(70,{booking:"unrelated-booking-account"});
  await assert.rejects(add(70),{status:409});
  const other = {...env,WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:"different-fixture-key"};
  assert.equal((await request(undefined,"admin",other)).samples.length,0);
  await assert.rejects(request({action:"review",id:first.samples[0].id,status:"custody",confirmedFalse:false},"admin",other),{status:409});
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='replacement' WHERE order_id=?",orderId(50)+"-B1").run();
  await assert.rejects(request({action:"review",id:first.samples[0].id,status:"custody",confirmedFalse:false}),{status:409});
  for (const [i,days] of [2,4,6,8,10].entries()) {await order(100+i); await add(100+i,daysAgo(days));}
  const result = await request();
  assert.equal(result.days,5);
  assert.deepEqual([...new Set(result.samples.map(s=>s.collectionDay))],[1,2,4,6,8].map(daysAgo));
  assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_collection_samples").first("n"),7);
  assert.doesNotMatch(JSON.stringify(result),/test-admin-id|customer-fixture|Fixture café|booking_connection/);
});

test("comparisons freeze collection evidence, separate disputed automatic and manual dispatch and measure time only for matching custody",async t => {
  const {sql,request,order} = await fixture(t);
  const day = daysAgo(1), firstScan = Date.parse(day+"T09:00:00Z"), seen = firstScan + hourly;
  for (let n=1;n<=5;n++) {
    const auto = n===2 || n===3 || n===5;
    const data = n===1 ? {} : { status:"Dispatched",dispatchedAt:seen,trackingUrl:"https://www.royalmail.com/track-your-item#/tracking-results/"+ref(n),
      ...(auto ? {dispatchSource:"royal_mail_scan",lastCarrierDispatchAt:seen} : {manualDispatch:{at:seen,by:"Fixture"}})};
    await order(n,{data});
    if (auto) {
      await sql(`INSERT INTO wholesale_royal_mail_custody(shipment_id,booking_operation,provider_id,number,booking_connection,event_at,observed_at,event_code,event_kind)
        VALUES(?,'op',?,?,?, ?,?,'PUBLIC_GOT_IT','public_tracking_page')`,orderId(n),n,ref(n),account,seen,seen).run();
      await sql(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,provider_id,number,booking_connection,next_at,checked_at,status,observed_at,last_result)
        VALUES(?,'op',?,?,?,?,?,'in-transit',?,'observed')`,orderId(n),n,ref(n),account,seen,seen,seen).run();
    }
    if (n===1) await sql(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,provider_id,number,booking_connection,next_at,checked_at,status,observed_at,last_result)
      VALUES(?,'op',?,?,?,?,?,'in-transit',?,'observed')`,orderId(n),n,ref(n),account,seen,seen,seen).run();
    await request({action:"sample",day,number:ref(n)});
  }
  const getId = async n => (await request()).samples.find(s=>s.number===ref(n)).id;
  const pre = (await sql("SELECT id,data,version FROM wholesale_preview ORDER BY id").all()).results;
  async function review(n,status,firstScanAt=null,confirmedFalse=false) {
    return request({action:"review",id:await getId(n),status,firstScanAt,confirmedFalse});
  }
  await review(1,"delivered",firstScan);
  await review(2,"awaiting");
  await review(3,"awaiting",null,true);
  await assert.rejects(review(4,"awaiting",null,true),{status:409});
  await review(4,"awaiting");
  await assert.rejects(review(5,"custody",Date.now()+dayMs),{status:400});
  const {summary,monitor} = await review(5,"custody",firstScan);
  assert.equal(summary.reviewed,5);
  assert.equal(summary.missed,1); assert.equal(summary.missedDelivery,1);
  assert.equal(summary.conflicts,1); assert.equal(summary.falseDispatches,1); assert.equal(summary.manual,1);
  assert.equal(summary.timed,1); assert.equal(summary.longestDelay,hourly); assert.equal(summary.neverObserved,1);
  assert.ok(summary.oldestObservation >= 0);
  assert.deepEqual(monitor,{lookups:0,matched:0,browserMs:0,metered:0,dailyUsage:[]});
  await sql("UPDATE wholesale_royal_mail_public_tracking SET status='delivered',observed_at=? WHERE shipment_id=?",Date.now(),orderId(5)).run();
  assert.equal((await review(5,"custody",firstScan)).samples.find(s=>s.number===ref(5)).observed,"in-transit");
  await assert.rejects(review(5,"unclear"),{status:409});
  assert.deepEqual((await sql("SELECT id,data,version FROM wholesale_preview ORDER BY id").all()).results,pre);
  assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_custody").first("n"),3);
});

test("admins can read metered tracking usage for the current and preceding seven UTC days",async t => {
  const {env,sql,request} = await fixture(t);
  let browserRequests = 0;
  env.ROYAL_MAIL_BROWSER = {quickAction() { browserRequests++; throw new Error("Report must not check a parcel"); }};
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING = "yes";
  await sql(`UPDATE wholesale_royal_mail_public_monitor SET lookup_count=92,matched_count=65,browser_ms_total=321750,metered_count=85 WHERE id=1`).run();
  for (const row of [
    ["2026-07-09",6,5,41500,6],
    ["2026-07-14",2,2,60000,2],
    ["2026-07-06",4,3,30000,4],
    ["2026-07-05",3,2,20000,3],
    ["2026-07-11",0,0,0,0],
    ["2026-07-13",10,7,80425,8],
  ]) await sql(`INSERT INTO wholesale_royal_mail_public_daily_usage(day,lookup_count,matched_count,browser_ms_total,metered_count)
    VALUES(?,?,?,?,?)`,...row).run();

  for (const role of ["manager","staff"]) await assert.rejects(request(undefined,role),{status:403});
  const now = Date.parse("2026-07-13T23:30:00Z");
  const response = await handleTrackingReconciliation(new Request("https://admin.example.test/api/admin/wholesale/royal-mail/reconciliation"),
    env,{id:"test-admin-id",name:"Fixture admin",role:"admin"},now);
  const result = await response.json();
  assert.equal(result.today,"2026-07-14","the UK collection date has already advanced");
  assert.deepEqual(result.monitor,{lookups:92,matched:65,browserMs:321750,metered:85,dailyUsage:[
    {day:"2026-07-13",lookups:10,matched:7,browserMs:80425,metered:8},
    {day:"2026-07-09",lookups:6,matched:5,browserMs:41500,metered:6},
    {day:"2026-07-06",lookups:4,matched:3,browserMs:30000,metered:4},
  ]});
  assert.equal(browserRequests,0);
});

function trackingRead(env,params={},role="admin",method="GET") {
  const route = "royal-mail/tracked-parcels";
  return handleWholesaleAdmin(new Request("https://admin.example.test/api/admin/wholesale/"+route+"?"+new URLSearchParams(params),{method}),
    env,route,{id:"test-admin-id",name:"Fixture admin",role},{});
}

test("the admin parcel list pages the active account's live physical labels and preserves the last match after an unsuccessful check",async t => {
  const {env,sql,order} = await fixture(t);
  const checked = Date.now()-hourly, observed = checked-hourly;
  env.ROYAL_MAIL_BROWSER = {quickAction:() => assert.fail("Reading tracking history must not call Royal Mail")};
  env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING = "yes";
  for (const role of ["manager","staff"]) await assert.rejects(trackingRead(env,{},role),{status:403});
  assert.equal((await trackingRead(env,{},"admin","POST")).status,405);
  await order(2,{data:{business:"North Square Coffee",customerSnapshot:{contact:"Private name",address:"Private street",postcode:"Private postcode"}}});
  await order(10,{box:true});
  await order(20,{data:{preview:true}});
  await order(30,{booking:"different-account"});
  await order(40); await sql("UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=? WHERE order_id=?",Date.now()-91*dayMs,orderId(40)).run();
  await order(50); await sql("UPDATE wholesale_preview SET data=json_set(data,'$.business','Different business'),version=version+1 WHERE id=?",orderId(50)).run();
  await order(60,{data:{status:"Cancelled"}});
  await order(70); await sql("UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=NULL WHERE order_id=?",orderId(70)).run();
  await sql(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,booking_connection,provider_id,number,next_at,checked_at,last_result,status,observed_at,unavailable_reason)
    VALUES(?,'op',?,?,?,? ,?,'unavailable','in-transit',?,'status-unreadable')`,orderId(2),account,2,ref(2),checked+hourly,checked,observed).run();
  await sql(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,booking_connection,provider_id,number,next_at,checked_at,last_result,status,observed_at)
    VALUES(?,'obsolete-operation',?,?,?,?,?,'observed','delivered',?)`,orderId(10)+"-B1",account,11,ref(11),checked+hourly,checked,checked).run();
  const read = async params => (await trackingRead(env,params)).json();
  const a = await read({limit:1}); const b = await read({limit:1,cursor:a.nextCursor}); const c = await read({limit:1,cursor:b.nextCursor});
  assert.deepEqual([...a.parcels,...b.parcels,...c.parcels].map(x=>x.shipmentId),[orderId(10)+"-B2",orderId(10)+"-B1",orderId(2)]);
  assert.equal(c.nextCursor,null);
  assert.equal(b.parcels[0].checkedAt,null); assert.equal(b.parcels[0].lastResult,null); assert.equal(b.parcels[0].status,null);
  assert.equal(b.parcels[0].nextCheckAt,null, "the previous booking cannot supply the current box's next check");
  assert.equal(b.parcels[0].firstCheckAt,labelAt,"first eligibility comes from the current box's label");
  assert.equal(b.parcels[0].boxNumber,1); assert.equal(b.parcels[0].boxCount,2);
  const pkg = c.parcels[0];
  assert.equal(pkg.customerName,"North Square Coffee"); assert.equal(pkg.trackingNumber,ref(2)); assert.equal(pkg.orderId,orderId(2));
  assert.equal(pkg.lastResult,"unavailable"); assert.equal(pkg.failureReason,"status-unreadable");
  assert.equal(pkg.checkedAt,checked); assert.equal(pkg.observedAt,observed); assert.equal(pkg.status,"in-transit"); assert.equal(pkg.returnedAt,null);
  assert.equal((await read({q:ref(2).toLowerCase()})).parcels[0].shipmentId,pkg.shipmentId);
  assert.equal((await read({q:orderId(10)})).parcels.length,2);
  await assert.rejects(read({q:"North Square"}),{status:400}); await assert.rejects(read({q:ref(2),cursor:a.nextCursor}),{status:400});
  assert.doesNotMatch(JSON.stringify(c),/Private street|Private name|Private postcode|customer-fixture|booking_connection|test-admin-id/);
  const disconnected = {...env,WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:undefined};
  assert.deepEqual(await (await trackingRead(disconnected)).json(),{connected:false,parcels:[],nextCursor:null,
    monitor:{enabled:false,pauseUntil:null,pauseReason:null}});
  assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_custody").first("n"),0);
  assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_tracking_checks_history").first("n"),0);
});

test("the parcel list shows real tracking pauses and each current box's earliest eligible retry",async t => {
  const {env,sql,order} = await fixture(t);
  const now = Date.now(), checked = now-hourly, single = orderId(80), combined = orderId(90);
  const enabled = {...env,WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING:"yes",ROYAL_MAIL_BROWSER:{quickAction() {
    assert.fail("Reading the tracking schedule must not contact Royal Mail");
  }}};
  await order(80);
  await order(85);
  await order(90,{box:true});
  await order(100);
  const add = (shipment,provider,next,status,result,source,reason,returnCompleted=null) => sql(`INSERT INTO wholesale_royal_mail_public_tracking
    (shipment_id,booking_operation,booking_connection,provider_id,number,next_at,status,last_result,failure_source,unavailable_reason,
    checked_at,observed_at,return_delivered_at) VALUES(?,'op',?,?,?,?,?,?,?,?,?,?,?)`,
    shipment,account,provider,ref(provider),next,status,result,source,reason,checked,checked-1000,returnCompleted).run();
  const pieceDue = now+hourly;
  await add(single,80,checked,"in-transit","rate-limited","browser",null);
  await add(combined+"-B1",91,pieceDue,"in-transit","unavailable","parcel","status-unreadable");
  await add(combined+"-B2",92,pieceDue,"delivered","observed",null,null);
  await add(orderId(85),85,pieceDue,"exception","observed",null,null,checked);

  const read = async (params={},usedEnv=enabled) => (await trackingRead(usedEnv,params)).json();
  const newMonitor = {enabled:true,pauseUntil:null,pauseReason:null};
  assert.deepEqual((await read()).monitor,newMonitor);
  await sql("UPDATE wholesale_royal_mail_public_monitor SET lease_until=?,pause_until=? WHERE id=1",pieceDue,pieceDue).run();
  const reserved = await read();
  assert.deepEqual(reserved.monitor,newMonitor,"a normal cron reservation is not a restriction");
  const late = reserved.parcels.find(p=>p.shipmentId===single);
  assert.equal(late.nextCheckAt,checked,"a due parcel can still be waiting its turn");
  assert.equal(late.failureSource,"browser");
  assert.equal(late.failureReason,"browser");
  assert.equal(reserved.parcels.find(p=>p.shipmentId===orderId(85)).nextCheckAt,null,"a finished return is terminal");
  const newParcel = reserved.parcels.find(p=>p.shipmentId===orderId(100));
  assert.equal(newParcel.nextCheckAt,null,"a new label has no saved check schedule");
  assert.equal(newParcel.firstCheckAt,labelAt);

  const interval = 15 * 60_000, nextSlot = Math.floor(now / interval) * interval + interval;
  await sql("UPDATE wholesale_royal_mail_public_monitor SET pause_until=?,pause_reason='carrier-rate-limited' WHERE id=1",nextSlot).run();
  assert.deepEqual((await read()).monitor,newMonitor,"a stale reason does not turn the usual interval into a restriction");

  const pauseUntil = now+2*hourly;
  await sql("UPDATE wholesale_royal_mail_public_monitor SET pause_until=?,pause_reason='carrier-rate-limited' WHERE id=1",pauseUntil).run();
  const first = await read({q:combined,limit:1});
  const second = await read({q:combined,limit:1,cursor:first.nextCursor});
  const [delivered,retry] = [...first.parcels,...second.parcels];
  assert.deepEqual([delivered.shipmentId,retry.shipmentId],[combined+"-B2",combined+"-B1"]);
  assert.deepEqual(first.monitor,{enabled:true,pauseUntil,pauseReason:"carrier-rate-limited"});
  assert.deepEqual(second.monitor,first.monitor);
  assert.equal(delivered.nextCheckAt,null);
  assert.equal(delivered.firstCheckAt,null);
  assert.equal(retry.nextCheckAt,pauseUntil);
  assert.equal(retry.firstCheckAt,null);
  assert.equal(retry.failureSource,"parcel");
  assert.equal(retry.failureReason,"status-unreadable");
  const [waiting] = (await read({q:orderId(100)})).parcels;
  assert.equal(waiting.nextCheckAt,null);
  assert.equal(waiting.firstCheckAt,Math.ceil(pauseUntil/interval)*interval);

  const leaseUntil = now+3*hourly;
  await sql("UPDATE wholesale_royal_mail_public_tracking SET lease='fixture',lease_until=? WHERE shipment_id=?",leaseUntil,combined+"-B1").run();
  assert.equal((await read({q:ref(91)})).parcels[0].nextCheckAt,leaseUntil);
  const off = await read({},env);
  assert.deepEqual(off.monitor,{enabled:false,pauseUntil:null,pauseReason:null});
  assert.ok(off.parcels.every(row=>row.nextCheckAt===null && row.firstCheckAt===null));

  await sql("UPDATE wholesale_royal_mail_public_monitor SET pause_until=? WHERE id=1",now-1).run();
  assert.deepEqual((await read()).monitor,newMonitor,"an expired restriction is not shown");
});

test("past checks require the current booking and customer; failed attempts have no status and pre-upgrade baselines have no invented customer",async t => {
  const {env,sql,order} = await fixture(t);
  await order(3);
  const list = async (usedEnv=env) => (await (await trackingRead(usedEnv)).json()).parcels;
  const [{bookingToken,shipmentId}] = await list();
  assert.match(bookingToken,/^[a-f0-9]{64}$/);
  const now = Date.now()-hourly, table = "wholesale_royal_mail_tracking_checks_history";
  async function history(tim,options={}) {
    const {operation="op",provider=3,booking=account,number=ref(3),customer="customer-fixture",name="Fixture café",result="observed",status="awaiting"}=options;
    await sql(`INSERT INTO ${table}(booking_connection,shipment_id,booking_operation,provider_id,number,checked_at,last_result,status,customer_id,customer_name)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,booking,shipmentId,operation,provider,number,tim,result,status,customer,name).run();
  }
  await history(now-1); await history(now-2,{customer:null,name:null}); await history(now,{result:"rate-limited",status:"delivered"});
  await history(now-3,{customer:"other-tenant",name:"Secret customer"}); await history(now-4,{operation:"old"});
  await history(now-5,{provider:999}); await history(now-6,{number:ref(99)}); await history(now-7,{booking:"other"});
  await history(labelAt-1); await history(Date.now()+dayMs);
  const read = async (extra={},usedEnv=env) => (await trackingRead(usedEnv,{shipmentId,bookingToken,...extra})).json();
  const a = await read({limit:1}); const b = await read({limit:1,cursor:a.nextCursor}); const c = await read({limit:1,cursor:b.nextCursor});
  assert.deepEqual([a,b,c].map(p=>p.checks[0].checkedAt),[now,now-1,now-2]);
  assert.equal(a.checks[0].status,null); assert.equal(c.checks[0].customerName,null); assert.equal(b.checks[0].customerName,"Fixture café");
  assert.equal(c.nextCursor,null);
  await assert.rejects(read({bookingToken:""}),{status:400}); await assert.rejects(read({bookingToken:"0".repeat(64)}),{status:409});
  await assert.rejects(read({}, {...env,WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY:"different-booking-key"}),{status:409});
  await assert.rejects(read({cursor:"bad"}),{status:400});
  assert.equal(await sql("SELECT count(*) n FROM "+table).first("n"),10);
  await sql("UPDATE wholesale_royal_mail_shipments SET operation='replacement',provider_id=77,tracking_number=? WHERE order_id=?",ref(77),shipmentId).run();
  await assert.rejects(read(),{status:409});
  const replacement = (await list())[0]; assert.notEqual(replacement.bookingToken,bookingToken);
  assert.deepEqual(await read({bookingToken:replacement.bookingToken}),{checks:[],nextCursor:null});
});

test("a reconciled completed return and a historic return with a generic Delivered page retain their destination", async t => {
  const {sql,request,order} = await fixture(t);
  const day=daysAgo(1), seen=Date.parse(day+"T10:00:00Z");
  for (const n of [1,2]) {
    await order(n);
    await sql(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,provider_id,number,booking_connection,next_at,checked_at,status,observed_at,last_result,returned_at)
      VALUES(?,'op',?,?,?,?,?,?,?,'observed',?)`,orderId(n),n,ref(n),account,seen,seen,n===1?"exception":"delivered",seen,n===1?seen:null).run();
    if (n===2) await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Returned to sender',carrier_event_at=? WHERE order_id=?",new Date(seen-hourly).toISOString(),orderId(n)).run();
    const {samples} = await request({action:"sample",day,number:ref(n)});
    const id=samples.find(row=>row.number===ref(n)).id;
    const reviewed=await request({action:"review",id,status:"exception",confirmedFalse:false});
    assert.equal(reviewed.samples.find(row=>row.id===id).observed,n===1?"returned":"return-delivery-review");
  }
});

test("a consignment lists individual boxes once; a previously returned box retains that evidence after another check fails",async t => {
  const {env,sql,order} = await fixture(t);
  const at = Date.now()-3*hourly, id = orderId(81);
  await order(81);
  const fingerprint = await sql("SELECT shipping_fingerprint FROM wholesale_royal_mail_shipments WHERE order_id=?",id).first("shipping_fingerprint");
  await sql("INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint) VALUES(?,'plan','[1000,1000]',?)",id,fingerprint).run();
  const tracking = [ref(901),ref(902)];
  for (const i of [0,1,2]) {
    await sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,tracking_number,
      weight_grams,updated_at,requested_at,label_downloaded_at,shipping_fingerprint,booking_connection,consignment_of,package_weights,package_numbers)
      VALUES(?,'labelled','consignment',1,901,?,?,?,?,?,?,?,?,?,?)`,id+(i ? "-B"+i : "-C2"),tracking[Math.max(0,i-1)],
      i ? 1000 : 2000,labelAt,labelAt,labelAt,fingerprint,account,i ? id+"-C2" : null,i ? null : "[1000,1000]",i ? null : JSON.stringify(tracking)).run();
  }
  await sql("UPDATE wholesale_royal_mail_shipments SET carrier_status='Returned to sender',carrier_event_at=? WHERE order_id=?",new Date(at).toISOString(),id+"-B1").run();
  await sql(`INSERT INTO wholesale_royal_mail_public_tracking(shipment_id,booking_operation,provider_id,number,booking_connection,next_at,
    last_result,status,observed_at,checked_at) VALUES(?,'consignment',901,?,?,?,'unavailable','delivered',?,?)`,
    id+"-B1",tracking[0],account,at+2*hourly,at+hourly,at+2*hourly).run();
  const {parcels} = await (await trackingRead(env)).json();
  assert.deepEqual(parcels.map(p=>p.shipmentId),[id+"-B2",id+"-B1"]); assert.equal(parcels[1].returnedAt,at);
  const matched = await (await trackingRead(env,{q:tracking[0]})).json();
  assert.equal(matched.parcels.length,1); assert.equal(matched.parcels[0].boxNumber,1);
  // Capture the real queries to verify the production account/date and exact-reference lookup paths.
  async function plan(params) {
    const queries=[];
    const recorded = {...env,DB:{prepare(query) {
      if (!query.includes("o.data order_data")) return env.DB.prepare(query);
      return {bind(...args){queries.push([query,args]);return env.DB.prepare(query).bind(...args)}};
    }}};
    await (await trackingRead(recorded,params)).json();
    const [query,args] = queries[0];
    return (await sql("EXPLAIN QUERY PLAN "+query,...args).all()).results.map(r=>r.detail).join("\n");
  }
  assert.match(await plan({}),/SEARCH s USING INDEX wholesale_royal_mail_tracked_parcels/);
  assert.match(await plan({q:tracking[0]}),/SEARCH s USING INDEX wholesale_royal_mail_tracking_number/);
  assert.match(await plan({q:id}),/SEARCH s USING INDEX wholesale_royal_mail_scan_parent/);
});
