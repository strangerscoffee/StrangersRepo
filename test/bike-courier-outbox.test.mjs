import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({stdin:{resolveDir:root,contents:`
  export { updateOrderStatus, switchOrderCourier } from "./src/wholesale";
  export { postponeStanding } from "./src/wholesaleStanding";
  export { bikeCourierEvent, bikeCourierOrderNotice, drainBikeCourier, listBikeCourierNotifications } from "./src/wholesale/bikeCourierOutbox";
  export { seal } from "./src/quickbooks/crypto";
`}, bundle:true,platform:"node",format:"esm",write:false});
const {updateOrderStatus,switchOrderCourier,postponeStanding,bikeCourierEvent,bikeCourierOrderNotice,drainBikeCourier,listBikeCourierNotifications,seal} =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const {applySchema} = await loadSchemaModule();
// The courier's hours decide when messages go (bikeCourierHours.ts): run these on a Tuesday at 10:00 UK time.
const realNow = Date.now.bind(Date);
let clockOffset = 0;
const setClock = iso => { clockOffset = Date.parse(iso) - realNow(); };
Date.now = () => realNow() + clockOffset;
setClock("2026-12-01T10:00:00Z");
const id = "WS-00000000000000000000000000000010";
const number = "+447700900111";
const parcel = {weightGrams:3250,boxes:2};

async function setup(t, transport) {
  const name = "bike-outbox";
  const vars = {WHATSAPP_APP_ID:"1",WHATSAPP_BUSINESS_ACCOUNT_ID:"2",WHATSAPP_PHONE_NUMBER_ID:"3",
    WHATSAPP_LOGIN_CONFIG_ID:"4",WHATSAPP_APP_SECRET:"fixture secret",WHATSAPP_TOKEN_KEY:Buffer.alloc(32,9).toString("base64")};
  const runtime = new Miniflare({host:"127.0.0.1", port:0, cf:false, telemetry:{enabled:false}, workers:[{config:{
    name, compatibilityDate:"2026-10-01", manifest:{modulesRoot:root,mainModule:"index.js",modules:{
      "index.js":{type:"esm",contents:transport?.script || 'export default {fetch(){return new Response("fixture")}}'}
    }},env:{DB:{type:"d1",name}, ...Object.fromEntries(Object.entries(vars).map(([k,value]) => [k,{type:"text",value}]))},
  }, ...(transport && {dev:{outboundService:{type:"fetcher",handler:transport.provider}}})}]});
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database("DB");
  await applySchema({DB});
  const env = {DB, ...vars};
  const encrypted = await seal("fixture-token",env.WHATSAPP_TOKEN_KEY,"1:2:3","test-generation","bike-courier");
  const sql = (q,...args) => DB.prepare(q).bind(...args);
  await sql("UPDATE bike_courier_connection SET token_data=?,token_context='1:2:3',generation='test-generation',courier_number=?,opted_in=1,templates_verified=1 WHERE id=1",encrypted,number).run();
  const original = {preview:false,delivery:"Local bike delivery",status:"Preparing",business:"Test Café",customerId:"fixture",
    locationSnapshot:{name:"Market kitchen",address:"1 Market Road\nNorwich",postcode:"NR1 1AA"},grams:3000,packs:3,
    note:"Private finance note",lines:[{title:"House roast",packLabel:"1 kg bag",quantity:3}],createdAt:Date.now()};
  await sql("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)",id,JSON.stringify(original),Date.now()).run();
  const change = (ifVersion,status,extra={}) => updateOrderStatus(env,id,{ifVersion,status,...extra},"Fixture staff");
  const job = kind => sql("SELECT * FROM bike_courier_notifications WHERE order_id=? AND kind=?",id,kind).first();
  const events = [];
  const receive = async (url,init) => {
    assert.equal(new URL(url).origin,"https://graph.facebook.com");
    assert.equal(new URL(url).pathname,"/v27.0/3/messages");
    assert.match(new URL(url).searchParams.get("appsecret_proof"),/^[a-f0-9]{64}$/);
    assert.equal(init.headers.authorization,"Bearer fixture-token");
    events.push(JSON.parse(init.body));
    return Response.json({messages:[{id:"wamid.fixture-" + events.length}]});
  };
  return {env,sql,original,change,job,events,receive,runtime};
}

test("the Worker verifies and posts to Meta, keeping redirected or unconfirmed sends distinct from refusals", async t => {
  const {outputFiles} = await build({stdin:{resolveDir:root,contents:`
    import { handleBikeConnection } from "./src/bikeCourier/connection";
    import { drainBikeCourier } from "./src/wholesale/bikeCourierOutbox";
    Date.now = () => Date.parse("2026-12-01T10:30:00Z");
    export default {async fetch(req,env) {
      try {
        if (new URL(req.url).pathname === "/verify") return await handleBikeConnection(req,env,"verify",{role:"admin",id:"fixture"});
        await drainBikeCourier(env);
        return new Response();
      } catch (error) { return Response.json({code:error.code},{status:error.status || 500}); }
    }};
  `},bundle:true,platform:"browser",format:"esm",write:false});
  let mode = "accepted";
  const destinations = [];
  const provider = async request => {
    const url = new URL(request.url);
    destinations.push(url.origin + url.pathname);
    assert.equal(url.origin,"https://graph.facebook.com");
    assert.equal(request.headers.get("authorization"),"Bearer fixture-token");
    assert.match(url.searchParams.get("appsecret_proof"),/^[a-f0-9]{64}$/);
    if (mode === "redirect") return Response.redirect("https://other-fixture.invalid/redirected",307);
    if (mode === "unconfirmed") return Response.json({error:{code:190}},{status:502});
    if (mode === "timeout") return Response.json({error:{code:130429}},{status:408});
    if (url.pathname.endsWith("/message_templates")) {
      return Response.json({data:[{name:"strangers_bike_ready",language:"en_GB",category:"UTILITY",status:"APPROVED",
        components:[{type:"BODY",text:"{{1}} {{2}} {{3}} {{4}} {{5}} {{6}}"}]}]});
    }
    assert.equal(url.pathname,"/v27.0/3/messages");
    assert.equal((await request.json()).to,"447700900111");
    if (mode === "declined") return Response.json({error:{code:132001}},{status:400});
    return Response.json({messages:[{id:"wamid.local"}]});
  };
  const {runtime,sql,env,original} = await setup(t,{script:outputFiles[0].text,provider});
  const verify = () => runtime.dispatchFetch("https://fixture.test/verify",{method:"POST"});
  const tick = () => runtime.dispatchFetch("https://fixture.test/cron");
  const verified = (await verify()).status;
  mode = "redirect";
  const redirected = (await verify()).status;
  const states = [];
  for (const [i,value] of ["accepted","redirect","declined","unconfirmed","timeout"].entries()) {
    mode = value;
    const orderId = "WS-" + String(30 + i).padStart(32,"0");
    await sql("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)",orderId,JSON.stringify(original),Date.now()).run();
    await updateOrderStatus(env,orderId,{ifVersion:1,status:"Ready",bikeParcel:parcel},"Fixture staff");
    assert.equal((await tick()).status,200);
    assert.equal((await tick()).status,200);
    states.push(await sql("SELECT state FROM bike_courier_notifications WHERE order_id=?",orderId).first("state"));
  }
  mode = "unconfirmed";
  const unavailable = (await verify()).status;
  assert.equal(await sql("SELECT token_data IS NOT NULL AS connected FROM bike_courier_connection").first("connected"),1);
  assert.deepEqual({verified,redirected,unavailable,states},{verified:200,redirected:503,unavailable:503,
    states:["accepted","unknown","failed","unknown","unknown"]});
  // Each verify looks up the Ready template and the cancellation template (the owner's request, 10 Dec 2026).
  assert.deepEqual(destinations,[
    ...Array(4).fill("https://graph.facebook.com/v27.0/2/message_templates"),
    ...Array(5).fill("https://graph.facebook.com/v27.0/3/messages"),
    ...Array(2).fill("https://graph.facebook.com/v27.0/2/message_templates"),
  ]);
});

test("marking Ready sends one atomic WhatsApp message with measured boxes, weight and destination; dispatch sends nothing", async t => {
  const {env,sql,original,change,job,events,receive} = await setup(t);
  await assert.rejects(change(1,"Ready",{}),/box count|packed weight/i);
  assert.equal(await job("ready"), null);
  const stale = await bikeCourierEvent(env,id,8,"Preparing",{...original,status:"Ready",bikeParcel:parcel});
  assert.equal((await stale.run()).meta.changes,0);
  await change(1,"Ready",{bikeParcel:parcel});
  await assert.rejects(change(1,"Ready",{bikeParcel:parcel}),/changed/);
  await Promise.all([drainBikeCourier(env,id,receive),drainBikeCourier(env,undefined,receive)]);
  assert.equal(events.length,1);
  assert.deepEqual(events[0].template.components[0].parameters.map(p=>p.text),
    [id,"Test Café","Market kitchen, 1 Market Road Norwich, NR1 1AA","3 × House roast (1 kg bag)","3.25 kg","2"]);
  assert.equal(events[0].template.name,"strangers_bike_ready");
  assert.equal(events[0].to,"447700900111");
  assert.equal((await job("ready")).state,"accepted");
  // The courier knows when he's collected it (the owner's decision, 2 Dec 2026): Dispatched sends nothing.
  await change(2,"Dispatched");
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1);
  assert.equal(await job("dispatched"),null);
  const state = async () => sql("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?",id).first("version");
  await change(await state(),"Preparing");
  await change(await state(),"Ready",{bikeParcel:{...parcel,boxes:3}});
  assert.match((await job("ready")).detail,/Parcel details changed/);
  await change(await state(),"Dispatched");
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1,"Ready is sent once however often the order goes back and forth");
  const listing = await (await listBikeCourierNotifications(env)).json();
  assert.equal(listing.notifications.length,1);
  assert.ok(listing.notifications.every(n=>n.orderId===id && n.status==="accepted" && !("recipient" in n) && !("parameters" in n)));
});

test("a withdrawn Ready pickup warns staff if WhatsApp might already have reached the courier", async t => {
  const {env,change,events,job,receive} = await setup(t);
  const preparing = { id, delivery: "Local bike delivery", status: "Preparing" };
  assert.equal(await bikeCourierOrderNotice(env,preparing),undefined,"no notice before any pickup was attempted");
  const firstReady = await change(1,"Ready",{bikeParcel:parcel});
  assert.equal(await bikeCourierOrderNotice(env,firstReady),"waiting");
  await drainBikeCourier(env,id,receive);
  assert.equal(await bikeCourierOrderNotice(env,firstReady),"accepted");
  const reopened = await change(firstReady.version,"Preparing");
  assert.equal(await bikeCourierOrderNotice(env,reopened),"withdrawn");
  const cancelled = await change(reopened.version,"Cancelled");
  assert.equal(await bikeCourierOrderNotice(env,cancelled),"withdrawn");
  assert.equal(await bikeCourierOrderNotice(env,{...cancelled,status:"Dispatched"}),undefined);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1,"no automatic withdrawal/correction message is sent");
  assert.equal((await job("ready")).state,"accepted","keep the original provider result");
});

test("a dispatch message still waiting from before is cancelled, never sent", async t => {
  const {env,sql,job,events,receive} = await setup(t);
  await sql("UPDATE wholesale_preview SET data=json_set(data,'$.status','Dispatched') WHERE id=?",id).run();
  await sql(`INSERT INTO bike_courier_notifications(order_id,kind,recipient,parameters,next_at,created_at,updated_at)
    VALUES(?,'dispatched',?,'[]',0,1,1)`,id,number).run();
  await drainBikeCourier(env,undefined,receive);
  assert.equal((await job("dispatched")).state,"cancelled");
  assert.equal(events.length,0);
});

test("long destination names and addresses retain the street and postcode in the courier message", async t => {
  const {env,sql,original,change,events,receive} = await setup(t);
  const locationSnapshot = {name:"Market Kitchen ".repeat(9),address:"17 King Street, " + "Industrial Courtyard ".repeat(22),postcode:"NR1 1AA"};
  await sql("UPDATE wholesale_preview SET data=? WHERE id=?",JSON.stringify({...original,locationSnapshot}),id).run();
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,receive);
  const address = events[0].template.components[0].parameters[2].text;
  assert.ok(address.length <= 250);
  assert.match(address,/17 King Street/);
  assert.ok(address.endsWith(", NR1 1AA"));
});

test("unconfigured, postal, collection and skipped orders do not produce bike WhatsApp messages", async t => {
  const {env,sql,original,change,job} = await setup(t);
  for (const extra of [{delivery:"Delivery"},{delivery:"Roastery collection"},{preview:true},{skipped:{by:"fixture"}}]) {
    assert.equal(await bikeCourierEvent(env,id,1,"Preparing",{...original,status:"Ready",bikeParcel:parcel,...extra}),null);
  }
  await sql("UPDATE bike_courier_connection SET opted_in=0 WHERE id=1").run();
  await change(1,"Ready",{bikeParcel:parcel});
  assert.equal((await job("ready")).state,"cancelled");
  assert.match((await job("ready")).detail,/No opted-in courier/);
  await sql("UPDATE bike_courier_connection SET opted_in=1 WHERE id=1").run();
  await drainBikeCourier(env,id,()=>assert.fail("past orders are never backfilled"));
});

test("a pending pickup waits for reauthorization but is cancelled if the opted-in recipient changes", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  const state = async () => sql("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?",id).first("version");
  await sql("UPDATE bike_courier_connection SET expires_at=1 WHERE id=1").run();
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  assert.equal((await job("ready")).state,"pending");
  assert.match((await job("ready")).detail,/connection/);
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await sql("UPDATE bike_courier_connection SET courier_number='+447700900222' WHERE id=1").run();
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("ready")).state,"cancelled");
  assert.equal(events.length,0);
  await sql("UPDATE bike_courier_connection SET expires_at=0 WHERE id=1").run();
  await change(await state(),"Preparing");
  await change(await state(),"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,async()=>Response.json({error:{code:190}},{status:401}));
  assert.equal((await job("ready")).state,"pending");
  assert.match((await job("ready")).detail,/Reconnect/);
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1);
  assert.equal(events[0].to,"447700900222");
});

test("known rate limits retry, stale pickup jobs are skipped, and uncertain acceptance never sends twice", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  const state = async () => sql("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?",id).first("version");
  await change(1,"Ready",{bikeParcel:parcel});
  let calls = 0;
  await drainBikeCourier(env,id,async()=>{calls++;return Response.json({error:{code:130429}},{status:429,headers:{"retry-after":"600"}})});
  const limited = await job("ready");
  assert.equal(limited.state,"pending");
  assert.ok(limited.next_at-limited.updated_at>=600000);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  await change(2,"Preparing");
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("ready")).state,"cancelled");
  await change(await state(),"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,async()=>{calls++;throw Error("fixture network interruption")});
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("ready")).state,"unknown");
  assert.equal(calls,2);
  assert.equal(events.length,0);
});

test("an abandoned claim needs manual review", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  await change(1,"Ready",{bikeParcel:parcel});
  await sql("UPDATE bike_courier_notifications SET state='sending',claim='crashed',updated_at=1").run();
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("ready")).state,"unknown");
  assert.equal(events.length,0);
});

test("after a definitive rate refusal the scheduled attempt can succeed; permanent template rejection is reported once", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  const state = async () => sql("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?",id).first("version");
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,async()=>Response.json({error:{code:132001}},{status:400}));
  assert.equal((await job("ready")).state,"failed");
  assert.match((await job("ready")).detail,/132001/);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  await sql("DELETE FROM bike_courier_notifications").run();
  await change(await state(),"Preparing");
  await change(await state(),"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,async()=>Response.json({error:{code:131056}},{status:400}));
  assert.equal((await job("ready")).state,"pending");
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await Promise.all([drainBikeCourier(env,id,receive),drainBikeCourier(env,id,receive)]);
  assert.equal(events.length,1);
  assert.equal((await job("ready")).attempts,2);
});

test("outside the courier's hours a Ready message waits until they next start", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  t.after(() => setClock("2026-12-01T10:00:00Z"));
  setClock("2026-12-04T11:30:00Z"); // Friday 11:30, after Friday's 11:00 finish
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,undefined,receive);
  assert.equal(events.length,0);
  const held = await job("ready");
  assert.equal(held.state,"pending");
  assert.equal(held.next_at,Date.parse("2026-12-07T08:00:00Z"));
  assert.match(held.detail,/Held until the courier's hours; eligible to send Mon 7 Dec, 08:00/);
  setClock("2026-12-06T15:00:00Z"); // Sunday: still waiting
  await drainBikeCourier(env,undefined,receive);
  assert.equal(events.length,0);
  setClock("2026-12-07T08:02:00Z"); // Monday morning
  await drainBikeCourier(env,undefined,receive);
  assert.equal(events.length,1);
  assert.equal((await job("ready")).state,"accepted");
});

test("a delayed pickup worker rechecks collection hours before sending an overdue message", async t => {
  const {env,change,job,events,receive} = await setup(t);
  t.after(() => setClock("2026-12-01T10:00:00Z"));
  setClock("2026-12-04T10:59:00Z");
  await change(1,"Ready",{bikeParcel:parcel});
  setClock("2026-12-04T11:01:00Z");
  await drainBikeCourier(env,id,receive);
  const held = await job("ready");
  assert.equal(events.length,0);
  assert.equal(held.attempts,0);
  assert.equal(held.next_at,Date.parse("2026-12-07T08:00:00Z"));
  setClock("2026-12-07T08:00:00Z");
  await Promise.all([drainBikeCourier(env,id,receive),drainBikeCourier(env,undefined,receive)]);
  assert.equal(events.length,1);
  assert.equal((await job("ready")).attempts,1);
});

test("a closure withdraws the old queued bike pickup, preserving packing and requiring a fresh decision", async t => {
  t.after(() => setClock("2026-12-01T10:00:00Z"));
  setClock("2026-12-27T17:00:00Z");
  const {env,sql,change,job,events,receive} = await setup(t);
  const standing = {every:1,seriesId:id,run:3};
  await sql("UPDATE wholesale_preview SET data=json_set(data,'$.dispatchDate',?,'$.standing',json(?),'$.packedLines',json('[0]')) WHERE id=?",
    "2026-12-28",JSON.stringify(standing),id).run();
  await change(1,"Ready",{bikeParcel:parcel});
  const originalJob = await job("ready");
  assert.equal(originalJob.state,"pending");
  assert.ok(originalJob.next_at > Date.now());
  await assert.rejects(postponeStanding(env,id,1,"2027-01-04","Fixture admin"),/changed/);
  assert.deepEqual(await job("ready"),originalJob);
  const postponed = await postponeStanding(env,id,2,"2027-01-04","Fixture admin");
  assert.equal(postponed.status,"Preparing");
  assert.equal(postponed.dispatchDate,"2027-01-04");
  assert.deepEqual(postponed.standing,standing);
  assert.deepEqual(postponed.packedLines,[0]);
  assert.deepEqual(postponed.bikeParcel,parcel);
  assert.equal((await job("ready")).state,"cancelled");
  setClock(new Date(originalJob.next_at + 1000).toISOString());
  await assert.rejects(change(3,"Ready",{}),{code:"bike_pickup_paused"});
  await assert.rejects(change(3,"Dispatched",{}),/weight|Ready/);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  setClock("2027-01-04T10:00:00Z");
  // Getting to the new date alone never sends; staff must explicitly mark it Ready again.
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  const resumed = await change(3,"Ready",{});
  assert.equal(resumed.bikeCourierPausedUntil,undefined);
  assert.deepEqual(resumed.bikeParcel,parcel);
  await drainBikeCourier(env,id,receive);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1);
  assert.equal((await job("ready")).state,"accepted");
  assert.equal(await bikeCourierOrderNotice(env,{id,delivery:resumed.delivery,status:resumed.status}),"accepted");
});

test("a closure preserves review for a request already in flight and prevents retry", async t => {
  t.after(() => setClock("2026-12-01T10:00:00Z"));
  setClock("2026-12-28T10:00:00Z");
  const {env,sql,change,job,events,receive} = await setup(t);
  await sql("UPDATE wholesale_preview SET data=json_set(data,'$.dispatchDate',?,'$.standing',json(?)) WHERE id=?",
    "2026-12-28",JSON.stringify({every:1,seriesId:id,run:3}),id).run();
  await change(1,"Ready",{bikeParcel:parcel});
  const inFlight = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const draining = drainBikeCourier(env,id,async () => {
    inFlight.resolve();
    await finish.promise;
    return Response.json({error:{code:130429}},{status:429});
  });
  let postponed;
  try {
    await Promise.race([inFlight.promise,draining]);
    assert.equal((await job("ready")).state,"sending");
    postponed = await postponeStanding(env,id,2,"2027-01-04","Fixture admin");
    assert.equal(await bikeCourierOrderNotice(env,{id,delivery:postponed.delivery,status:postponed.status}),"withdrawn");
  } finally { finish.resolve(); await draining; }
  const retired = await job("ready");
  assert.equal(retired.state,"failed");
  assert.equal(retired.attempts,1);
  assert.match(retired.detail,/postponed after a WhatsApp attempt/);
  setClock("2027-01-04T10:00:00Z");
  const resumed = await change(3,"Ready",{});
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  assert.equal(await bikeCourierOrderNotice(env,{id,delivery:resumed.delivery,status:resumed.status}),"review");
  assert.equal((await job("ready")).attempts,1);
});

test("a previously accepted pickup remains visible for review but is never sent again after reopening", async t => {
  t.after(() => setClock("2026-12-01T10:00:00Z"));
  setClock("2026-12-28T10:00:00Z");
  const {env,sql,change,job,events,receive} = await setup(t);
  await sql("UPDATE wholesale_preview SET data=json_set(data,'$.dispatchDate',?,'$.standing',json(?)) WHERE id=?",
    "2026-12-28",JSON.stringify({every:1,seriesId:id,run:3}),id).run();
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,receive);
  const accepted = await job("ready");
  assert.equal(accepted.state,"accepted");
  const postponed = await postponeStanding(env,id,2,"2027-01-04","Fixture admin");
  assert.equal(await bikeCourierOrderNotice(env,{id,delivery:postponed.delivery,status:postponed.status}),"withdrawn");
  setClock("2027-01-04T10:00:00Z");
  const resumed = await change(3,"Ready",{bikeParcel:{...parcel,boxes:3}});
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1);
  assert.equal(await bikeCourierOrderNotice(env,{id,delivery:resumed.delivery,status:resumed.status}),"review");
  const saved = await job("ready");
  assert.equal(saved.state,"accepted");
  assert.equal(saved.provider_id,accepted.provider_id);
  assert.equal(saved.parameters,accepted.parameters);
});

// Switching an order between Royal Mail and the bike courier (the owner's request, 10 Dec 2026).
test("switching to Royal Mail cancels the courier's collection, and back to bike tells him again", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  const sw = (ifVersion, courier, extra = {}) => switchOrderCourier(env, id, {ifVersion, courier, ...extra}, "Fixture staff", {fetcher: receive});
  const cancellations = async () => (await sql("SELECT * FROM bike_courier_cancellations WHERE order_id=? ORDER BY id", id).all()).results;
  await change(1, "Ready", {bikeParcel:parcel});
  await drainBikeCourier(env, id, receive);
  assert.equal((await job("ready")).state, "accepted");
  assert.equal(events.length, 1);

  // To Royal Mail after he was told: a cancellation is queued; nothing goes until its template is verified.
  const moved = await sw(2, "royal-mail");
  assert.equal(moved.cancellation, true);
  assert.equal(moved.order.delivery, "Delivery");
  assert.equal(moved.order.bikeParcel, undefined);
  assert.deepEqual({to: moved.order.courierChanged.to, by: moved.order.courierChanged.by}, {to: "Delivery", by: "Fixture staff"});
  assert.equal((await job("ready")).state, "cancelled");
  assert.equal((await cancellations()).length, 1);
  await drainBikeCourier(env, id, receive);
  assert.equal(events.length, 1);
  assert.match((await cancellations())[0].detail, /cancellation template to be approved/);

  await sql("UPDATE bike_courier_connection SET cancel_verified=1 WHERE id=1").run();
  await sql("UPDATE bike_courier_cancellations SET next_at=0").run();
  await drainBikeCourier(env, id, receive);
  assert.equal(events.length, 2);
  assert.equal(events[1].template.name, "strangers_bike_cancelled");
  assert.deepEqual(events[1].template.components[0].parameters.map(p => p.text), [id, "Test Café"]);
  assert.equal(events[1].to, number.slice(1));
  assert.equal((await cancellations())[0].state, "accepted");

  // Back to bike while Ready needs the parcel; then the courier is told again straight away.
  await assert.rejects(sw(3, "bike"), {status: 400});
  const back = await sw(3, "bike", {bikeParcel: parcel});
  assert.equal(back.order.delivery, "Local bike delivery");
  assert.equal(events.length, 3);
  assert.equal(events[2].template.name, (await sql("SELECT ready_template FROM bike_courier_connection").first()).ready_template);
  // And away again: told, so cancelled again.
  assert.equal((await sw(4, "royal-mail")).cancellation, true);
  assert.equal(events.length, 4);
  assert.equal(events[3].template.name, "strangers_bike_cancelled");
  // Outside his hours the message waits; switching away before it goes sends nothing.
  setClock("2026-12-01T20:00:00Z");
  await sw(5, "bike", {bikeParcel: parcel});
  assert.equal((await job("ready")).state, "pending");
  const quiet = await sw(6, "royal-mail");
  assert.equal(quiet.cancellation, false);
  assert.equal((await job("ready")).detail, "Switched to Royal Mail before sending.");
  setClock("2026-12-01T10:00:00Z");
  await drainBikeCourier(env, id, receive);
  assert.equal(events.length, 4);

  // A Royal Mail label stops a switch to bike until it's replaced.
  await sql("INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,weight_grams,updated_at) VALUES(?,'labelled','op',7,3250,?)", id, Date.now()).run();
  await assert.rejects(sw(7, "bike", {bikeParcel: parcel}), {status: 409, code: "royal_mail_booked"});
  await sql("DELETE FROM wholesale_royal_mail_shipments WHERE order_id=?", id).run();
  await sw(7, "bike", {bikeParcel: parcel});
  assert.equal(events.length, 5);

  // Stale versions, collections, closed orders and unknown couriers are refused.
  await assert.rejects(sw(7, "royal-mail"), {status: 409, code: "conflict"});
  await assert.rejects(sw(8, "van"), {status: 400});
  await change(8, "Dispatched");
  await assert.rejects(sw(9, "royal-mail"), {status: 409, code: "order_closed"});
  const audit = (await sql("SELECT text FROM audit_log WHERE kind='wholesale_courier_changed' ORDER BY id").all()).results.map(r => r.text);
  assert.equal(audit.length, 6);
  assert.match(audit[0], /from the bike courier to Royal Mail\. A cancellation message was queued/);
});
