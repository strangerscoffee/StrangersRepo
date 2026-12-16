import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("../",import.meta.url));
const {outputFiles} = await build({stdin:{resolveDir:root,contents:`
  export { migrateOrderCommands } from './src/orderCommand';
  export * from './src/bikeCourier/connection';
  export * from './src/bikeCourier/connectionSchema';
  export * from './src/wholesale/bikeCourierOutboxSchema';`},bundle:true,platform:"node",format:"esm",write:false});
const {migrateOrderCommands,handleBikeConnection,bikeSender,bikeRecipient,BIKE_CONNECTION_SCHEMA,BIKE_REPLY_SCHEMA} = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const admin = {id:"boss",name:"Boss",role:"admin"};
const base = "https://admin.example.test/api/admin/wholesale/bike-courier";
const testToken = "test-token-for-registered-bike-sender";
let runtime, env;

before(async()=>{
  runtime = new Miniflare({host:"127.0.0.1",port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name:"bike-connect",compatibilityDate:"2026-10-01",manifest:{modulesRoot:root,mainModule:"index.js",modules:{
      "index.js":{type:"esm",contents:'export default { fetch() { return new Response("fixture"); } };'},
    }},env:{DB:{type:"d1",name:"bike-connect"}},
  }}]});
  const DB = await runtime.getD1Database("DB","bike-connect");
  await DB.batch(BIKE_CONNECTION_SCHEMA.map(s=>DB.prepare(s)));
  await DB.batch([...BIKE_REPLY_SCHEMA,"ALTER TABLE bike_courier_connection ADD COLUMN webhook_verified_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bike_courier_connection ADD COLUMN subscribed_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bike_courier_connection ADD COLUMN hours TEXT",
    "ALTER TABLE bike_courier_connection ADD COLUMN cancel_template TEXT NOT NULL DEFAULT 'strangers_bike_cancelled'",
    "ALTER TABLE bike_courier_connection ADD COLUMN cancel_verified INTEGER NOT NULL DEFAULT 0"].map(s=>DB.prepare(s)));
  // Sampled audit retention also prunes expired order commands.
  await migrateOrderCommands(DB);
  await DB.prepare("CREATE TABLE audit_log (id INTEGER PRIMARY KEY, at INTEGER, kind TEXT, actor TEXT, text TEXT)").run();
  env = {DB, ADMIN_HOST:"admin.example.test",WHATSAPP_APP_ID:"101",WHATSAPP_LOGIN_CONFIG_ID:"102",WHATSAPP_BUSINESS_ACCOUNT_ID:"103",
    WHATSAPP_PHONE_NUMBER_ID:"104",WHATSAPP_APP_SECRET:"fixture-app-secret",WHATSAPP_TOKEN_KEY:Buffer.alloc(32,17).toString("base64")};
});
after(async()=>{ await runtime?.dispose(); });

function fakeGraph(options={}) {
  const calls=[];
  const fetch = async (input,init)=>{
    const url=new URL(input);
    assert.equal(url.origin,"https://graph.facebook.com");
    assert.equal(init.redirect,"manual");
    const path=url.pathname.replace("/v27.0/","");
    calls.push(path);
    if(path==="oauth/access_token"){
      assert.equal(url.searchParams.get("redirect_uri"),base+"/callback");
      assert.equal(url.searchParams.get("code"),"fixture-code");
      assert.equal(url.searchParams.get("client_secret"),env.WHATSAPP_APP_SECRET);
      if(options.exchangeError) return Response.json({error:{message:"Error validating client secret. token=EAAGabcdefghijklmnopqrstuvwxyz0123456789",type:"OAuthException",code:1,error_subcode:463}},{status:400});
      return Response.json({access_token:testToken,expires_in:1800});
    }
    if(path==="debug_token"){
      assert.equal(url.searchParams.get("input_token"),testToken);
      assert.equal(init.headers.authorization,"Bearer 101|fixture-app-secret");
      return Response.json({data:{is_valid:true,app_id:options.wrongApp?"105":"101",granular_scopes:[{scope:"whatsapp_business_messaging",target_ids:[options.wrongGrant?"999":"103"]}],scopes:["whatsapp_business_management","whatsapp_business_messaging"]}});
    }
    assert.equal(init.headers.authorization,"Bearer "+testToken);
    assert.equal(url.searchParams.get("appsecret_proof"),createHmac("sha256",env.WHATSAPP_APP_SECRET).update(testToken).digest("hex"));
    if(path==="103/phone_numbers") return Response.json({data:[{id:options.wrongPhone?"999":"104",display_phone_number:"+44 7700 900100"}]});
    if(path==="103/message_templates"){
      const name=url.searchParams.get("name");
      return Response.json({data:[{name,language:"en_GB",category:options.marketing?"MARKETING":"UTILITY",status:"APPROVED",
        components:[{type:"BODY",text:name.includes("cancel")?"{{1}} {{2}}":"{{1}} {{2}} {{3}} {{4}} {{5}} {{6}}"}]}]});
    }
    assert.fail("Unexpected provider route "+path);
  };
  return {fetch,calls};
}

function call(route="",{method="GET",body,user=admin,session="fixture-session",params={},provider=async()=>{throw Error("Unexpected provider request");}}={}) {
  const url = new URL(base+(route?"/"+route:""));
  for(const [key,value] of Object.entries(params)) url.searchParams.set(key,value);
  const req = new Request(url,{method,headers:{"content-type":"application/json",cookie:"sfbb_session="+session},...(body?{body:JSON.stringify(body)}:{})});
  return handleBikeConnection(req,env,route,user,provider);
}
async function authorize() {
  const response = await (await call("connect",{method:"POST"})).json();
  const url = new URL(response.url);
  assert.equal(url.origin,"https://www.facebook.com");
  assert.equal(url.searchParams.get("config_id"),env.WHATSAPP_LOGIN_CONFIG_ID);
  assert.equal(url.searchParams.get("response_type"),"code");
  assert.equal(url.searchParams.get("redirect_uri"),base+"/callback");
  assert.equal(url.searchParams.has("scope"),false);
  return {state:url.searchParams.get("state"),code:"fixture-code"};
}

test("only the initiating administrator and browser can complete OAuth once; token stays encrypted and external setup stays disabled",async()=>{
  const provider=fakeGraph();
  await assert.rejects(call("connect",{method:"POST",user:{...admin,role:"manager"}}),{status:403});
  const params=await authorize();
  for(const impersonation of [{session:"another-session"},{user:{...admin,id:"another-admin"}}]){
    const denied=await call("callback",{params,provider:provider.fetch,...impersonation});
    assert.match(denied.headers.get("location"),/bike_connection=expired/);
  }
  assert.equal(provider.calls.length,0);
  const callback=await call("callback",{params,provider:provider.fetch});
  assert.equal(callback.status,303);
  assert.equal(callback.headers.get("location"),"https://admin.example.test/#wholesale/bike-courier");
  const stored=await env.DB.prepare("SELECT * FROM bike_courier_connection").first();
  assert.ok(stored.token_data && !stored.token_data.includes(testToken));
  assert.equal(stored.state_hash,null);
  const details=await (await call()).json();
  assert.equal(details.connected,true); assert.equal(details.ready,false);
  assert.ok(!JSON.stringify(details).includes(testToken));
  assert.equal(await bikeSender(env),null);
  const replay=await call("callback",{params,provider:provider.fetch});
  assert.match(replay.headers.get("location"),/bike_connection=expired/);
  assert.deepEqual(provider.calls,["oauth/access_token","debug_token","103/phone_numbers"]);
});

test("OAuth rejects different Meta apps and sender phone IDs, and cancellation uses no provider calls",async()=>{
  // Each failure records why in Admin's activity log (8 Dec 2026), with Meta's code but never a token or secret.
  const reasons={wrongApp:/Token check: another app/,wrongPhone:/WHATSAPP_PHONE_NUMBER_ID isn't one of them/,
    wrongGrant:/different WhatsApp account/,exchangeError:/Code exchange, HTTP 400, code 1, subcode 463, OAuthException, Error validating client secret/};
  for(const [name,reason] of Object.entries(reasons)) {
    const provider=fakeGraph({[name]:true});
    const callback=await call("callback",{params:await authorize(),provider:provider.fetch});
    assert.match(callback.headers.get("location"),/bike_connection=failed/);
    const logged=await env.DB.prepare("SELECT kind,text FROM audit_log ORDER BY id DESC LIMIT 1").first();
    assert.equal(logged.kind,"bike_courier_connect_failed");
    assert.match(logged.text,reason);
    assert.doesNotMatch(logged.text,/EAAG|fixture-app-secret|fixture-code/);
  }
  const denied=await call("callback",{params:{...await authorize(),error:"access_denied"}});
  assert.match(denied.headers.get("location"),/bike_connection=cancelled/);
});

test("consent, the approved Ready template, and the verified sender gate notifications",async()=>{
  const provider=fakeGraph();
  await call("callback",{params:await authorize(),provider:provider.fetch});
  const current=await (await call()).json();
  const data={...current,courierNumber:"+44 7700 900111",optedIn:true};
  await call("settings",{method:"PUT",body:data});
  await assert.rejects(call("settings",{method:"PUT",body:data}),{status:409});
  assert.equal(await bikeRecipient(env),null);
  await assert.rejects(call("verify",{method:"POST",provider:fakeGraph({marketing:true}).fetch}),{status:400});
  const verified=await (await call("verify",{method:"POST",provider:provider.fetch})).json();
  assert.equal(verified.ready,true); assert.equal(verified.courierNumber,"+447700900111");
  const sender=await bikeSender(env);
  assert.equal(sender.token,testToken); assert.equal(sender.phoneId,"104");
  assert.equal(sender.appSecretProof,createHmac("sha256",env.WHATSAPP_APP_SECRET).update(testToken).digest("hex"));
  assert.equal(await bikeRecipient({...env,WHATSAPP_PHONE_NUMBER_ID:"201"}),null);
  // Only the Ready template is used; a save may leave the old dispatch template out.
  const {dispatchTemplate:_unused,...withoutDispatch}=verified;
  const disabled=await (await call("settings",{method:"PUT",body:{...withoutDispatch,optedIn:false}})).json();
  assert.equal(disabled.ready,false); assert.equal(await bikeRecipient(env),null);
  assert.equal((await (await call("disconnect",{method:"POST"})).json()).connected,false);
  assert.equal(await env.DB.prepare("SELECT token_data FROM bike_courier_connection").first("token_data"),null);
  assert.ok(!provider.calls.some(path=>path.endsWith("/messages")));
  // The Ready template and the cancellation template (the owner's request, 10 Dec 2026) are both looked up.
  assert.equal(provider.calls.filter(path=>path.endsWith("/message_templates")).length,2,"the Ready and cancellation templates are checked");
  assert.equal(verified.cancelVerified,true);
});

test("an expired connect link or a replaced connection attempt can never replace credentials",async()=>{
  const first=await authorize(), latest=await authorize(), provider=fakeGraph();
  assert.match((await call("callback",{params:first,provider:provider.fetch})).headers.get("location"),/bike_connection=expired/);
  await env.DB.prepare("UPDATE bike_courier_connection SET state_expires=1").run();
  assert.match((await call("callback",{params:latest,provider:provider.fetch})).headers.get("location"),/bike_connection=expired/);
  assert.equal(provider.calls.length,0);
});

test("verifying a revoked provider token clears local access without exposing the provider response",async()=>{
  await call("callback",{params:await authorize(),provider:fakeGraph().fetch});
  await assert.rejects(call("verify",{method:"POST",provider:async()=>Response.json({error:{code:190,message:testToken}},{status:400})}),
    error=>error.code==="bike_courier_reconnect"&&!error.message.includes(testToken));
  const state=await (await call()).json();
  assert.equal(state.connected,false); assert.equal(state.ready,false);
  assert.equal(await bikeSender(env),null);
});

test("a system user key can connect instead (8 Dec 2026): checked with Meta, stored encrypted, never returned",async()=>{
  await call("disconnect",{method:"POST"});
  let details=await (await call()).json();
  await assert.rejects(call("token",{method:"POST",body:{token:testToken,ifVersion:details.version},user:{...admin,role:"manager"}}),{status:403});
  await assert.rejects(call("token",{method:"POST",body:{token:"short",ifVersion:details.version}}),{status:400});
  await assert.rejects(call("token",{method:"POST",body:{token:testToken,ifVersion:details.version-1}}),{status:409});
  // A key without access to this WhatsApp account is refused and the reason logged.
  const wrong=fakeGraph({wrongGrant:true});
  await assert.rejects(call("token",{method:"POST",body:{token:testToken,ifVersion:details.version},provider:wrong.fetch}),{status:503});
  assert.match((await env.DB.prepare("SELECT text FROM audit_log ORDER BY id DESC LIMIT 1").first()).text,/system user key.*different WhatsApp account/);
  assert.equal((await (await call()).json()).connected,false);
  const provider=fakeGraph();
  const response=await call("token",{method:"POST",body:{token:testToken,ifVersion:details.version},provider:provider.fetch});
  details=await response.json();
  assert.equal(details.connected,true);
  assert.equal(details.sender,"+44 7700 900100");
  assert.ok(!JSON.stringify(details).includes(testToken));
  assert.deepEqual(provider.calls,["debug_token","103/phone_numbers"]);
  const stored=await env.DB.prepare("SELECT token_data FROM bike_courier_connection").first();
  assert.ok(stored.token_data && !stored.token_data.includes(testToken));
  assert.match((await env.DB.prepare("SELECT kind,text FROM audit_log ORDER BY id DESC LIMIT 1").first()).text,/Connected WhatsApp \(\+44 7700 900100\) with a system user key/);
});
