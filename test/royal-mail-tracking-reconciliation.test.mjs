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
` }, bundle:true,platform:"node",format:"esm",write:false });
const { handleWholesaleAdmin, shippingFingerprint } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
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
  assert.deepEqual(monitor,{lookups:0,matched:0,browserMs:0,metered:0});
  await sql("UPDATE wholesale_royal_mail_public_tracking SET status='delivered',observed_at=? WHERE shipment_id=?",Date.now(),orderId(5)).run();
  assert.equal((await review(5,"custody",firstScan)).samples.find(s=>s.number===ref(5)).observed,"in-transit");
  await assert.rejects(review(5,"unclear"),{status:409});
  assert.deepEqual((await sql("SELECT id,data,version FROM wholesale_preview ORDER BY id").all()).results,pre);
  assert.equal(await sql("SELECT count(*) n FROM wholesale_royal_mail_custody").first("n"),3);
});
