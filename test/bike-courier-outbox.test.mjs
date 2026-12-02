import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({stdin:{resolveDir:root,contents:`
  export { updateOrderStatus } from "./src/wholesale";
  export { bikeCourierEvent, drainBikeCourier, listBikeCourierNotifications } from "./src/wholesale/bikeCourierOutbox";
  export { seal } from "./src/quickbooks/crypto";
`}, bundle:true,platform:"node",format:"esm",write:false});
const {updateOrderStatus,bikeCourierEvent,drainBikeCourier,listBikeCourierNotifications,seal} =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const {applySchema} = await loadSchemaModule();
const id = "WS-00000000000000000000000000000010";
const number = "+447700900111";
const parcel = {weightGrams:3250,boxes:2};

async function setup(t) {
  const name = "bike-outbox";
  const runtime = new Miniflare({host:"127.0.0.1", port:0, cf:false, telemetry:{enabled:false}, workers:[{config:{
    name, compatibilityDate:"2026-10-01", manifest:{modulesRoot:root,mainModule:"index.js",modules:{
      "index.js":{type:"esm",contents:'export default {fetch(){return new Response("fixture")}}'}
    }},env:{DB:{type:"d1",name}},
  }}]});
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database("DB");
  await applySchema({DB});
  const env = {DB,WHATSAPP_APP_ID:"1",WHATSAPP_BUSINESS_ACCOUNT_ID:"2",WHATSAPP_PHONE_NUMBER_ID:"3",
    WHATSAPP_LOGIN_CONFIG_ID:"4",WHATSAPP_APP_SECRET:"fixture secret",WHATSAPP_TOKEN_KEY:Buffer.alloc(32,9).toString("base64")};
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
  return {env,sql,original,change,job,events,receive};
}

test("packing and dispatch create one atomic WhatsApp event each with measured boxes, weight and order destination", async t => {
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
  await change(2,"Dispatched");
  await drainBikeCourier(env,id,receive);
  assert.equal(events[1].template.name,"strangers_bike_dispatched");
  assert.deepEqual(events[0].template.components,events[1].template.components);
  assert.match((await job("dispatched")).provider_id,/^wamid/);
  const state = async () => sql("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?",id).first("version");
  await change(await state(),"Preparing");
  await change(await state(),"Ready",{bikeParcel:parcel});
  await change(await state(),"Dispatched");
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,2);
  const listing = await (await listBikeCourierNotifications(env)).json();
  assert.equal(listing.notifications.length,2);
  assert.ok(listing.notifications.every(n=>n.orderId===id && n.status==="accepted" && !("recipient" in n) && !("parameters" in n)));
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
  assert.equal(await job("ready"),null);
  await sql("UPDATE bike_courier_connection SET opted_in=1 WHERE id=1").run();
  await drainBikeCourier(env,id,()=>assert.fail("past orders are never backfilled"));
});

test("a pending pickup waits for reauthorization but is cancelled if the opted-in recipient changes", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  await sql("UPDATE bike_courier_connection SET expires_at=1 WHERE id=1").run();
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  assert.equal((await job("ready")).state,"pending");
  assert.match((await job("ready")).detail,/connection/);
  await sql("UPDATE bike_courier_connection SET expires_at=0 WHERE id=1").run();
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1);
  await change(2,"Dispatched");
  await drainBikeCourier(env,id,async()=>Response.json({error:{code:190}},{status:401}));
  assert.equal((await job("dispatched")).state,"pending");
  assert.match((await job("dispatched")).detail,/Reconnect/);
  await sql("UPDATE bike_courier_notifications SET next_at=0 WHERE kind='dispatched'").run();
  await sql("UPDATE bike_courier_connection SET courier_number='+447700900222' WHERE id=1").run();
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("dispatched")).state,"cancelled");
  assert.equal(events.length,1);
});

test("known rate limits retry, stale pickup jobs are skipped, and uncertain acceptance never sends twice", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  await change(1,"Ready",{bikeParcel:parcel});
  let calls = 0;
  await drainBikeCourier(env,id,async()=>{calls++;return Response.json({error:{code:130429}},{status:429,headers:{"retry-after":"600"}})});
  const limited = await job("ready");
  assert.equal(limited.state,"pending");
  assert.ok(limited.next_at-limited.updated_at>=600000);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,0);
  await change(2,"Dispatched");
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await drainBikeCourier(env,id,async()=>{calls++;throw Error("fixture network interruption")});
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("ready")).state,"cancelled");
  assert.equal((await job("dispatched")).state,"unknown");
  assert.equal(calls,2);
  assert.equal(events.length,0);
});

test("a dispatch waits for an in-flight pickup attempt and an abandoned claim needs manual review", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  await change(1,"Ready",{bikeParcel:parcel});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const inFlight=drainBikeCourier(env,id,async (...args)=>{entered.resolve();await release.promise;return receive(...args)});
  try {
    await entered.promise;
    await change(2,"Dispatched");
    await drainBikeCourier(env,id,receive);
    assert.equal((await job("dispatched")).state,"pending");
  } finally { release.resolve(); await inFlight; }
  await sql("UPDATE bike_courier_notifications SET state='sending',claim='crashed',updated_at=1 WHERE kind='dispatched'").run();
  await drainBikeCourier(env,id,receive);
  assert.equal((await job("dispatched")).state,"unknown");
  assert.equal(events.length,1);
  assert.equal(events[0].template.name,"strangers_bike_ready");
});

test("after a definitive rate refusal the scheduled attempt can succeed; permanent template rejection is reported once", async t => {
  const {env,sql,change,job,events,receive} = await setup(t);
  await change(1,"Ready",{bikeParcel:parcel});
  await drainBikeCourier(env,id,async()=>Response.json({error:{code:131056}},{status:400}));
  assert.equal((await job("ready")).state,"pending");
  await sql("UPDATE bike_courier_notifications SET next_at=0").run();
  await Promise.all([drainBikeCourier(env,id,receive),drainBikeCourier(env,id,receive)]);
  assert.equal(events.length,1);
  assert.equal((await job("ready")).attempts,2);
  await change(2,"Dispatched");
  await drainBikeCourier(env,id,async()=>Response.json({error:{code:132001}},{status:400}));
  assert.equal((await job("dispatched")).state,"failed");
  assert.match((await job("dispatched")).detail,/132001/);
  await drainBikeCourier(env,id,receive);
  assert.equal(events.length,1);
});
