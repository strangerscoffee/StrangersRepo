// A cancelled Cloudflare request must not leave later requests awaiting its I/O.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {timingSafeEqual} from 'node:crypto';
const {build}=createRequire(import.meta.url)('esbuild');
async function load(entry){
 const result=await build({entryPoints:[fileURLToPath(new URL(entry,import.meta.url))],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',logLevel:'silent',
  plugins:[{name:'cloudflare-worker-stub',setup(plugin){
   plugin.onResolve({filter:/^cloudflare:workers$/},()=>({path:'workers',namespace:'test'}));
   plugin.onLoad({filter:/.*/,namespace:'test'},()=>({contents:'export class DurableObject {}'}));
  }}]});
 return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
}
const schema=await load('../src/schema.ts'), auth=await load('../src/auth.ts');
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}};
async function promptly(work){let timer;try{return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('A new request is still waiting on an ended request')),500)})])}finally{clearTimeout(timer)}}
function database({firstSchema,firstKeyRead,firstKeyInsert,key='a'.repeat(64),hasKey=true}={}){
 const calls={batch:0,readKey:0,insertKey:0};
 let stored=hasKey?{v:key}:null;
 const db={
  batch(){calls.batch++;return calls.batch===1&&firstSchema?firstSchema.promise:Promise.resolve([])},
  prepare(sql){return{
   bind(){return this},
   async run(){
    if(sql.includes('INSERT OR IGNORE INTO secrets')){
     calls.insertKey++;
     if(calls.insertKey===1&&firstKeyInsert)await firstKeyInsert.promise;
     stored??={v:key};
    }
    return {success:true,meta:{changes:0}};
   },
   all(){return Promise.resolve({results:schema.MIGRATION_LIST().map(({id})=>({id}))})},
   first(){
    if(sql.startsWith('SELECT COUNT(*) AS applied FROM schema_migrations'))return Promise.resolve({applied:0});
    assert.match(sql,/SELECT v FROM secrets/);
    calls.readKey++;
    return calls.readKey===1&&firstKeyRead?firstKeyRead.promise:Promise.resolve(stored);
   },
  }},
 };
 return{env:{DB:db},calls};
}
test('an abandoned schema request cannot poison later requests or clear their completed readiness',async()=>{
 const abandoned=deferred(),{env,calls}=database({firstSchema:abandoned});
 const first=schema.ensureSchema(env).catch(e=>e);
 try{
  await promptly(schema.ensureSchema(env));
  assert.equal(calls.batch,2,'each in-flight request owns its initialization work');
 }finally{abandoned.reject(new Error('The original request ended'));await first}
 await promptly(schema.ensureSchema(env));assert.equal(calls.batch,2,'successful readiness survives the earlier request failing');
 const separate=database();await promptly(schema.ensureSchema(separate.env));assert.equal(separate.calls.batch,1,'a different database is initialized independently');
});
test('a failed schema request can retry without caching the failure',async()=>{
 const broken=deferred(),{env,calls}=database({firstSchema:broken});
 const first=schema.ensureSchema(env);broken.reject(new Error('Temporary database failure'));
 await assert.rejects(first,/Temporary database failure/);
 await promptly(schema.ensureSchema(env));await promptly(schema.ensureSchema(env));assert.equal(calls.batch,2);
});
test('each cron event shares one schema check across its jobs and owns its own pending I/O', async t => {
 const worker = (await load('../src/index.ts')).default;
 const gates = [deferred(), deferred()];
 let checks = 0;
 const env = {
   DB: {prepare(sql) {
     assert.match(sql, /SELECT COUNT\(\*\) AS applied FROM schema_migrations/);
     const gate = gates[checks++];
     assert.ok(gate, 'the jobs in each event share their readiness read');
     return {first: () => gate.promise};
   }},
   SCHEMA_DEPLOY_ONLY: '1', WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: 'yes',
   WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE: 'busy', ROYAL_MAIL_BROWSER: {},
 };
 const errors = t.mock.method(console, 'error', () => {});
 const tick = async () => {
   const jobs = [];
   await worker.scheduled({cron: '*/5 * * * *', scheduledTime: Date.now()}, env, {
     waitUntil(promise) { jobs.push(promise.catch(error => error.code)); },
   });
   return jobs;
 };
 const first = await tick(), second = await tick();
 assert.equal(checks, 2, 'one readiness read for each of the two overlapping events');
 // The invocation records no successful jobs when schema readiness fails.
 const expected = ['schema_pending'];
 try {
   gates[1].resolve({applied: 0});
   assert.deepEqual(await promptly(Promise.all(second)), expected);
   assert.equal(errors.mock.calls.filter(call => call.arguments[0] === 'Scheduled invocation evidence unavailable').length, 1);
 } finally {
   gates[0].resolve({applied: 0});
 }
 assert.deepEqual(await promptly(Promise.all(first)), expected);
 assert.equal(errors.mock.calls.filter(call => call.arguments[0] === 'Scheduled invocation evidence unavailable').length, 2);
});
test('a token request can recover while an earlier key lookup belongs to an ended request',async()=>{
 const abandoned=deferred(),{env,calls}=database({firstKeyRead:abandoned});
 const first=auth.signToken(env,'test.',{user:'example'}).catch(e=>e);
 let token;
 try{token=await promptly(auth.signToken(env,'test.',{user:'example'}));assert.equal(calls.readKey,2)}
 finally{abandoned.reject(new Error('The original request ended'));await first}
 assert.deepEqual(await promptly(auth.readToken(env,'test.',token)),{user:'example'});
 assert.equal(calls.readKey,2,'only the resolved signing key is cached');
 assert.equal(calls.insertKey,0,'a persisted key requires no write');
});
test('a second request can initialise a missing signing key when the first insert is interrupted',async()=>{
 const abandoned=deferred(),{env,calls}=database({hasKey:false,firstKeyInsert:abandoned});
 const first=auth.signToken(env,'test.',{user:'example'}).catch(e=>e);
 let token;
 try{token=await promptly(auth.signToken(env,'test.',{user:'example'}));assert.equal(calls.insertKey,2)}
 finally{abandoned.reject(new Error('The original request ended'));await first}
 assert.deepEqual(await promptly(auth.readToken(env,'test.',token)),{user:'example'});
 assert.equal(calls.readKey,3,'the successful request reads the persisted key after creation');
});
test('resolved signing keys remain scoped to their database and preserve token verification',async()=>{
 const a=database({key:'b'.repeat(64)}),b=database({key:'c'.repeat(64)});
 const token=await auth.signToken(a.env,'test.',{user:'example'});
 assert.deepEqual(await auth.readToken(a.env,'test.',token),{user:'example'});
 assert.equal(await auth.readToken(b.env,'test.',token),null,'a different database must not reuse another signing key');
 assert.equal(a.calls.readKey,1);assert.equal(b.calls.readKey,1);
 assert.equal(a.calls.insertKey,0);assert.equal(b.calls.insertKey,0);
});

function sqliteBinding(t, beforeStatement=()=>{}, beforeBatch=()=>{}) {
 const sqlite=new DatabaseSync(':memory:');
 t.after(()=>sqlite.close());
 function statement(sql, args=[]) {
  return {
   sql,
   bind(...values){return statement(sql,values);},
   async first(){await beforeStatement(sql);return sqlite.prepare(sql).get(...args)??null;},
   async all(){await beforeStatement(sql);return {results:sqlite.prepare(sql).all(...args)};},
   async run(){
    await beforeStatement(sql);
    const prepared=sqlite.prepare(sql);
    return prepared.columns().length ? {results:prepared.all(...args)} : {meta:prepared.run(...args)};
   },
  };
 }
 const DB={prepare:statement,async batch(statements){
  await beforeBatch(statements.map(statement => statement.sql));
  sqlite.exec('BEGIN');
  try {
   const results=[];
   for(const stmt of statements)results.push(await stmt.run());
   sqlite.exec('COMMIT');
   return results;
  }catch(error){sqlite.exec('ROLLBACK');throw error;}
 }};
 return {sqlite,env:{DB,SETUP_CODE:'test-setup-code'}};
}

const request=(path,body,cookie)=>new Request('https://staff.example'+path,{
 method:body===undefined?'GET':'POST',
 headers:{'content-type':'application/json',...(cookie?{cookie}:{})},
 body:body===undefined?undefined:JSON.stringify(body),
});
const cookieOf=response=>response.headers.getSetCookie().find(cookie=>cookie.startsWith('sfbb_session=')).split(';')[0];
async function setupAccount(env) {
 await schema.ensureSchema(env);
 return auth.handleAuth(request('/api/auth/setup',{
  code:env.SETUP_CODE,username:'admin',name:'Test Admin',password:'original-password',
 }),env,'setup',null);
}
function workerCrypto(t) {
 Object.defineProperty(crypto.subtle,'timingSafeEqual',{
  value:(left,right)=>timingSafeEqual(new Uint8Array(left),new Uint8Array(right)),configurable:true,
 });
 t.after(()=>delete crypto.subtle.timingSafeEqual);
}

test('password change and recovery reject a stale credential or account and issue the committed session',async t=>{
 workerCrypto(t);
 let race;
 const {env,sqlite}=sqliteBinding(t,sql=>{
  if(sql.includes('RETURNING id, name, role, username, session_ver'))race?.();
 });
 const original=await setupAccount(env);
 assert.equal(original.status,200);
 sqlite.exec(`INSERT INTO staff_passkeys
   (id,user_id,rp_id,credential_id,public_key,counter,transports,device_type,backed_up,name,created_at)
   SELECT 'old-passkey',id,'staff.example','credential','public-key',0,'[]','singleDevice',0,'Personal device',0 FROM users`);
 const reset=await auth.hashPassword('newer-temporary-password');
 race=()=>sqlite.prepare('UPDATE users SET pin_hash=?, pin_salt=?, must_change=1, session_ver=session_ver+1 WHERE username=?')
  .run(reset.hash,reset.salt,'admin');
 await assert.rejects(auth.handleAuth(request('/api/auth/change',{
  username:'admin',password:'original-password',newPassword:'stale-password',
 }),env,'change',null),{status:409,code:'conflict'});
 assert.equal(sqlite.prepare('SELECT pin_hash FROM users').get().pin_hash,reset.hash);

 race=()=>sqlite.exec("UPDATE users SET role='staff'");
 const recover=()=>auth.handleAuth(request('/api/auth/recover',{
  username:'admin',code:env.SETUP_CODE,password:'recovered-password',
 }),env,'recover',null);
 await assert.rejects(recover(),{status:409,code:'conflict'});
 assert.equal(sqlite.prepare('SELECT pin_hash FROM users').get().pin_hash,reset.hash);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM staff_passkeys').get().n,1);

 sqlite.exec("UPDATE users SET role='admin'");
 race=undefined;
 const recovered=await recover();
 const current=await auth.sessionUser(request('/api/auth/me',undefined,cookieOf(recovered)),env);
 assert.equal(current?.role,'admin');
 assert.equal(await auth.sessionUser(request('/api/auth/me',undefined,cookieOf(original)),env),null);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM staff_passkeys').get().n,0);
});

test('concurrent recovery guesses reserve the last shared IP attempt before comparison',async t=>{
 workerCrypto(t);
 const {env,sqlite}=sqliteBinding(t);
 await setupAccount(env);
 sqlite.exec('UPDATE rate_limits SET n=29');
 const guesses=await Promise.allSettled(Array.from({length:4},()=>auth.handleAuth(request('/api/auth/recover',{
  username:'admin',code:'incorrect',password:'unused-password',
 }),env,'recover',null)));
 assert.deepEqual(guesses.map(guess=>guess.reason.code).sort(),
  ['rate_limited','rate_limited','rate_limited','wrong_setup_code']);
 assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind='signin_failed'").get().n,1);
});

test('the fifth wrong password still starts a finite lock during global sign-out',async t=>{
 workerCrypto(t);
 let revoke=false;
 const {env,sqlite}=sqliteBinding(t,sql=>{
  if(revoke && sql.startsWith('UPDATE users SET failed = 0, locked_until = ?')){
   revoke=false;
   sqlite.exec('UPDATE users SET session_ver=session_ver+1');
  }
 });
 await setupAccount(env);
 sqlite.exec('UPDATE users SET failed=4');
 const login=password=>auth.handleAuth(request('/api/auth/login',{username:'admin',password}),env,'login',null);
 revoke=true;
 await assert.rejects(login('wrong-password'),{status:423,code:'locked'});
 const locked=sqlite.prepare('SELECT failed, locked_until, session_ver FROM users').get();
 assert.equal(locked.session_ver,2);
 assert.equal(locked.failed,0);
 assert.ok(locked.locked_until>Date.now());
 sqlite.prepare('UPDATE users SET locked_until=?').run(Date.now()-1);
 const response=await login('original-password');
 assert.equal(response.status,200);
 assert.equal((await auth.sessionUser(request('/api/auth/me',undefined,cookieOf(response)),env))?.role,'admin');
});

test('PIN enrollment uses the exact authorized session and stale fifth guesses preserve replacement credentials',async t=>{
 workerCrypto(t);
 const worker=(await load('../src/index.ts')).default;
 let interleave;
 const {env,sqlite}=sqliteBinding(t,sql=>interleave?.(sql));
 const ctx={waitUntil(){}};
 const initial=await setupAccount(env);
 const cookie=cookieOf(initial);
 const device=initial.headers.getSetCookie().find(value=>value.startsWith('sfbb_device=')).split(';')[0];
 const id=sqlite.prepare('SELECT id FROM users').get().id;
 sqlite.exec("UPDATE users SET role='staff'");
 const pin=(value,session=cookie)=>worker.fetch(request('/api/auth/pin',{pin:value},session),env,ctx);
 assert.equal((await pin('5862')).status,200);
 const fresh=await auth.handleAuth(request('/api/auth/login',{username:'admin',password:'original-password'}),env,'login',null);
 const newest=cookieOf(fresh), session=await auth.staffSessionForWrite(request('/api/auth/me',undefined,newest),env);
 const before=sqlite.prepare('SELECT quick_hash FROM users').get().quick_hash;
 interleave=sql=>{
  if(!sql.startsWith('UPDATE users SET quick_hash = ?, quick_salt = ?')) return;
  interleave=undefined;
  sqlite.prepare('INSERT INTO revoked_sessions VALUES (?, ?)').run(session.sid,session.exp);
 };
 const revoked=await pin('5782',cookie+'; '+newest);
 assert.equal(revoked.status,409,await revoked.clone().text());
 assert.equal(sqlite.prepare('SELECT quick_hash FROM users').get().quick_hash,before);

 interleave=sql=>{
  if(!sql.startsWith('UPDATE users SET quick_hash = ?, quick_salt = ?')) return;
  interleave=undefined;
  sqlite.exec("UPDATE users SET role='admin'");
 };
 assert.equal((await pin('5782')).status,409);
 assert.equal(sqlite.prepare('SELECT quick_hash FROM users').get().quick_hash,before);
 sqlite.exec("UPDATE users SET role='staff'");

 let forceDbNow;
 sqlite.function('julianday',_=>2440587.5+(forceDbNow??Date.now())/86400000);
 interleave=sql=>{
  if(!sql.startsWith('UPDATE users SET quick_hash = ?, quick_salt = ?')) return;
  interleave=undefined;
  forceDbNow=session.exp+10000;
 };
 assert.equal((await pin('5782')).status,409);
 assert.equal(sqlite.prepare('SELECT quick_hash FROM users').get().quick_hash,before);
 forceDbNow=undefined;

 const switchWith=value=>worker.fetch(request('/api/auth/switch',{id,pin:value},device),env,ctx);
 sqlite.exec('UPDATE users SET failed=4');
 interleave=async sql=>{
  if(!sql.startsWith('UPDATE users SET failed = 0, locked_until = ?, quick_hash = NULL')) return;
  interleave=undefined;
  assert.equal((await pin('5782')).status,200);
 };
 const staleGuess=await switchWith('4859');
 assert.equal(staleGuess.status,409,await staleGuess.clone().text());
 assert.deepEqual({...sqlite.prepare('SELECT failed,locked_until FROM users').get()},{failed:0,locked_until:0});
 assert.equal((await switchWith('5782')).status,200);

 const reset=await auth.hashPassword('temporary-replacement');
 interleave=sql=>{
  if(!sql.startsWith('UPDATE users SET quick_hash = ?, quick_salt = ?')) return;
  interleave=undefined;
  sqlite.prepare('UPDATE users SET pin_hash=?,pin_salt=?,must_change=1,session_ver=session_ver+1,quick_hash=NULL,quick_salt=NULL')
   .run(reset.hash,reset.salt);
 };
 assert.equal((await pin('5862')).status,409);
 assert.equal(sqlite.prepare('SELECT quick_hash FROM users').get().quick_hash,null);
});

test('session database failures retry safe reads and return unavailable without clearing cookies',async t=>{
 workerCrypto(t);
 t.mock.method(console,'error',()=>{});
 const worker=(await load('../src/index.ts')).default;
 let fail;
 const {env}=sqliteBinding(t,sql=>fail?.(sql));
 const admin=cookieOf(await setupAccount(env));
 const jobs=[], ctx={waitUntil(promise){jobs.push(promise);}};
 const send=(path,body,cookie=admin)=>worker.fetch(request(path,body,cookie),env,ctx);
 let tries=0;
 fail=sql=>{
  if(sql==="SELECT v FROM secrets WHERE k = 'session_key'"&&++tries===1)throw new Error('D1_ERROR: internal');
 };
 assert.equal((await send('/api/admin/status')).status,200);
 assert.equal(tries,2);
 tries=0;
 fail=sql=>{
  if(sql.includes('AS revoked FROM users')){
   ++tries;
   throw new Error('D1_ERROR: internal');
  }
 };
 const read=await send('/api/auth/me');
 assert.equal(read.status,503);
 assert.equal((await read.json()).code,'session_unavailable');
 assert.equal(tries,2);
 const write=await send('/api/auth/logout',{});
 assert.equal(write.status,503);
 assert.equal(tries,3);
 assert.deepEqual(write.headers.getSetCookie(),[]);
 const forged=admin.split('.')[0]+'.'+Buffer.alloc(32).toString('base64url');
 const unauthenticated=await send('/api/auth/me',undefined,forged);
 assert.equal(unauthenticated.status,200);
 assert.equal((await unauthenticated.json()).user,null);
 fail=undefined;
 assert.equal((await (await send('/api/auth/me')).json()).user.role,'admin');
 await Promise.all(jobs);
});

test('D1 capacity errors back off and keep both sign-in and write outcomes intact', async t => {
 workerCrypto(t);
 const logs = [];
 t.mock.method(console, 'error', value => logs.push(value));
 const worker = (await load('../src/index.ts')).default;
 let fail;
 const {env, sqlite} = sqliteBinding(t, sql => fail?.(sql));
 const cookie = cookieOf(await setupAccount(env));
 const jobs = [], ctx = {waitUntil(promise) { jobs.push(promise); }};
 const send = (path, body) => worker.fetch(request(path, body, cookie), env, ctx);
 const cpu = 'D1 DB exceeded its CPU time limit and was reset.';
 let attempts = 0;
 fail = sql => {
   if (sql.startsWith('SELECT COUNT(*) AS n FROM docs')) {
     attempts++;
     throw new Error('D1_ERROR: internal', {cause: new Error(cpu)});
   }
 };
 const read = await send('/api/admin/status');
 assert.equal(read.status, 503);
 assert.deepEqual(read.headers.getSetCookie(), []);
 assert.equal(read.headers.get('retry-after'), '15');
 assert.equal(read.headers.get('cache-control'), 'no-store');
 const {code, ref} = await read.json();
 assert.equal(code, 'database_busy');
 assert.equal(attempts, 1, 'a wrapper marked internal must not replay an expensive query');
 assert.ok(logs.some(entry => entry.event === 'd1_capacity' && entry.limit === 'cpu' && entry.ref === ref));

 attempts = 0;
 fail = sql => {
   if (sql.includes('AS revoked FROM users')) { attempts++; throw new Error('D1_ERROR: ' + cpu); }
 };
 const session = await send('/api/auth/me');
 assert.equal(session.status, 503);
 assert.equal((await session.json()).code, 'session_unavailable');
 assert.equal(session.headers.get('retry-after'), '15');
 assert.deepEqual(session.headers.getSetCookie(), []);
 assert.equal(attempts, 1);

 attempts = 0;
 fail = sql => {
   if (sql.startsWith('INSERT INTO users')) { attempts++; throw new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.'); }
 };
 const write = await send('/api/admin/users', {name:'Example', username:'example', role:'staff', password:'example-password'});
 assert.equal(write.status, 503);
 assert.equal(write.headers.get('retry-after'), null);
 assert.equal((await write.json()).code, 'database_busy');
 assert.equal(attempts, 1);
 fail = undefined;
 assert.equal((await (await send('/api/auth/me')).json()).user.role, 'admin');
 await Promise.all(jobs);
 assert.ok(sqlite.prepare("SELECT 1 FROM errors WHERE page='GET /api/admin/status'").get());
});

test('the Worker retries a failed read without replaying a one-use callback or a committed write',async t=>{
 workerCrypto(t);
 t.mock.method(console,'error',()=>{});
 const worker=(await load('../src/index.ts')).default;
 const tracked=[];
 let fail;
 const transient=()=>new Error('D1_ERROR: internal');
 const {env,sqlite}=sqliteBinding(t,sql=>fail?.(sql));
 const ctx={waitUntil(promise){tracked.push(promise);}};
 const admin=cookieOf(await setupAccount(env));
 const send=(path,body)=>worker.fetch(request(path,body,admin),env,ctx);

 let tries=0;
 fail=sql=>{
  if(sql.startsWith('SELECT COUNT(*) AS n FROM docs')&&++tries===1)throw transient();
 };
 assert.equal((await send('/api/admin/status')).status,200);
 assert.equal(tries,2);

 const state='a'.repeat(64);
 const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(state))).toString('hex');
 sqlite.prepare('INSERT INTO quickbooks_auth_states VALUES (?,?,?,?,?,?)')
  .run(digest,'sandbox',sqlite.prepare('SELECT id FROM users').get().id,'unused',1,Date.now()+60000);
 tries=0;
 fail=sql=>{
  if(sql.startsWith('DELETE FROM quickbooks_auth_states WHERE state_hash=')){
   ++tries;
   sqlite.prepare('DELETE FROM quickbooks_auth_states WHERE state_hash=?').run(digest);
   throw transient();
  }
 };
 assert.equal((await send('/api/admin/wholesale/quickbooks/callback?state='+state)).status,500);
 assert.equal(tries,1);

 tries=0;
 fail=sql=>{
  if(sql.startsWith('UPDATE meta SET v = v + 1 WHERE k IN')&&++tries===1)throw transient();
 };
 const updated=await send('/api/admin/users',{name:'Staff',username:'staff',role:'staff',password:'staff-password'});
 assert.equal(updated.status,200,await updated.clone().text());
 await Promise.all(tracked);
 assert.equal(tries,2);
 assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE username='staff'").get().n,1);
 assert.equal(sqlite.prepare("SELECT v FROM meta WHERE k='accounts'").get().v,1);

 fail=sql=>{
  if(sql.startsWith('UPDATE meta SET v = v + 1 WHERE k IN'))throw new Error('Unexpected notification error');
 };
 const rota=await worker.fetch(new Request('https://staff.example/api/rota/me/emails',{
  method:'PUT',headers:{cookie:admin},body:JSON.stringify({prefs:{published:false}}),
 }),env,ctx);
 assert.equal(rota.status,200,await rota.clone().text());
 await Promise.all(tracked);
 assert.equal(JSON.parse(sqlite.prepare("SELECT email_prefs FROM users WHERE username='admin'").get().email_prefs).published,false);
 assert.equal(sqlite.prepare("SELECT page FROM errors WHERE message LIKE 'Change counters failed%'").get().page,'/api/rota/me/emails');
});

test('the staff gateway signs and forwards only the support search and cursor for admins',async t=>{
 workerCrypto(t);
 const worker=(await load('../src/index.ts')).default;
 const {env,sqlite}=sqliteBinding(t);
 const admin=cookieOf(await setupAccount(env));
 const ctx={waitUntil(){}};
 const query='?q=Older+%25_&cursor=dGVzdA';
 let calls=0;
 t.mock.method(globalThis,'fetch',async (url,{headers,method})=>{
  calls++;
  assert.equal(url.pathname+url.search,'/api/control/consumer/support'+query);
  const {privateKey:{kty,crv,x,y}}=JSON.parse(sqlite.prepare("SELECT v FROM secrets WHERE k='retail_service_v1'").get().v);
  const key=await crypto.subtle.importKey('jwk',{kty,crv,x,y},{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
  const header=name=>headers.get('x-strangers-service-'+name);
  const input=['STRANGERS-RETAIL-SERVICE-V1',method,url.origin,url.pathname+url.search,
   header('time'),header('nonce'),header('client'),'','',header('digest')].join('\n');
  assert.equal(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,
   Buffer.from(header('signature'),'base64url'),new TextEncoder().encode(input)),true);
  return Response.json({messages:[],count:0,nextCursor:null,query:{search:'Older %_',cursor:'dGVzdA'}});
 });
 const path='/api/admin/consumer/support'+query+'&ignored=1';
 assert.equal((await worker.fetch(request(path),env,ctx)).status,401);
 const result=await worker.fetch(request(path,undefined,admin),env,ctx);
 assert.equal(result.status,200,await result.clone().text());
 assert.deepEqual(await result.json(),{messages:[],count:0,nextCursor:null,query:{search:'Older %_',cursor:'dGVzdA'},supportGateway:1});
 assert.equal(calls,1);
});

test("checkout rechecks customer, catalogue and sign-in state at insertion and preserves successful retries", async (t) => {
  const { handleWholesale } = await load("../src/wholesale.ts");
  let changeBeforeInsert;
  const { env, sqlite } = sqliteBinding(t, (sql) => {
    if (/INSERT INTO wholesale_preview/.test(sql) && changeBeforeInsert) {
      const change = changeBeforeInsert;
      changeBeforeInsert = undefined;
      sqlite.exec(change);
    }
  });
  await schema.ensureSchema(env);
  const token = "a".repeat(64);
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
  const customer = { business: "Test Business", contact: "Buyer", status: "Active", address: "1 Market Place", postcode: "NR2 1AA" };
  sqlite.prepare("INSERT INTO wholesale_preview VALUES ('customer','shop',?,1,1)").run(JSON.stringify(customer));
  sqlite.exec("INSERT INTO wholesale_accounts (id,customer_id,username,password_hash,password_salt,must_change,created_at,updated_at) VALUES ('buyer','shop','buyer','','',0,1,1)");
  sqlite.prepare("INSERT INTO wholesale_sessions VALUES (?,'buyer',1,?)").run(digest, Date.now() + 60_000);
  const user = { role: "wholesale", accountId: "buyer", id: "wholesale:buyer", customerId: "shop", name: "Buyer", username: "buyer" };
  const order = { requestId: crypto.randomUUID(), customerVersion: 1, delivery: "Delivery",
    lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }] };
  const place = (body = order, cookie = token) => handleWholesale(request("/api/wholesale/orders", body, "sf_wholesale_session=" + cookie), env, "orders", user, { admin: "", diary: "/" });
  const count = () => sqlite.prepare("SELECT COUNT(*) AS n FROM wholesale_preview WHERE kind='order'").get().n;

  changeBeforeInsert = "UPDATE wholesale_preview SET data=json_set(data,'$.status','On hold','$.address',''),version=2 WHERE kind='customer'";
  await assert.rejects(place(), { status: 409, code: "conflict" });
  sqlite.prepare("UPDATE wholesale_preview SET data=?,version=3 WHERE kind='customer'").run(JSON.stringify(customer));
  order.customerVersion = 3;

  changeBeforeInsert = `INSERT INTO wholesale_preview VALUES ('catalogue','campo','{"active":true,"inStock":false,"prices":{"quarter":500,"kilo":1900}}',1,1)`;
  await assert.rejects(place(), { status: 409, code: "conflict" });
  sqlite.exec("DELETE FROM wholesale_preview WHERE kind='catalogue'");

  changeBeforeInsert = "UPDATE wholesale_accounts SET session_ver=2 WHERE id='buyer'";
  await assert.rejects(place(), { status: 409, code: "conflict" });
  assert.equal(count(), 0);
  const freshToken = "b".repeat(64);
  const freshDigest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(freshToken))).toString("hex");
  sqlite.prepare("INSERT INTO wholesale_sessions VALUES (?,'buyer',2,?)").run(freshDigest, Date.now() + 60_000);
  await assert.rejects(place(), { status: 409, code: "conflict" });

  const attempts = await Promise.all([place(order, freshToken), place(order, freshToken)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 201]);
  assert.equal(count(), 1);
  sqlite.exec("UPDATE wholesale_preview SET data=json_set(data,'$.status','On hold','$.address',''),version=4 WHERE kind='customer'");
  const replay = await place(order, freshToken);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).order.locationSnapshot.address, customer.address);
  assert.equal(count(), 1);
});

test("taking a wholesale order rechecks staff role and order access at insertion", async (t) => {
  workerCrypto(t);
  const { takeOrderFor } = await load("../src/wholesale.ts");
  let changeBeforeInsert;
  const { env, sqlite } = sqliteBinding(t, (sql) => {
    if (/INSERT INTO wholesale_preview/.test(sql) && changeBeforeInsert) sqlite.exec(changeBeforeInsert);
  });
  const cookie = cookieOf(await setupAccount(env));
  const user = sqlite.prepare("SELECT id,name,role FROM users").get();
  const order = { customerId: "shop", source: "Phone", requestId: crypto.randomUUID(), delivery: "Roastery collection",
    lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6 }] };
  const place = (staff) => takeOrderFor(request("/api/staff-orders/orders", order, cookie), env, staff, { admin: "", diary: "/" });
  sqlite.exec(`INSERT INTO wholesale_preview VALUES ('customer','shop','{"business":"Test Business","status":"Active"}',1,1)`);
  changeBeforeInsert = "UPDATE users SET role='staff'";
  await assert.rejects(place(user), { status: 409, code: "conflict" });
  sqlite.prepare("INSERT INTO staff_order_access(user_id,enabled,version,updated_at,updated_by) VALUES (?,1,1,1,?)").run(user.id, user.id);
  changeBeforeInsert = "UPDATE staff_order_access SET enabled=0";
  await assert.rejects(place({ ...user, role: "staff" }), { status: 409, code: "conflict" });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM wholesale_preview WHERE kind='order'").get().n, 0);
});

test("standing rollover compares catalogue revisions before claiming even a pending next run, then recovery reads current availability and price", async (t) => {
  const { rollStanding, repairStandingRuns } = await load("../src/wholesaleStanding.ts");
  let changeBeforeClaim = true;
  const { env, sqlite } = sqliteBinding(t, (sql) => {
    if (changeBeforeClaim && /UPDATE wholesale_preview SET data=\?,version=version\+1,updated_at=\?/.test(sql)) {
      changeBeforeClaim = false;
      sqlite.exec(`INSERT INTO wholesale_preview VALUES ('catalogue','campo','{"active":true,"inStock":false,"prices":{"quarter":500,"kilo":1900}}',1,1)`);
    }
  });
  await schema.ensureSchema(env);
  const id = "WS-" + "A".repeat(32), nextRunId = "WS-" + "B".repeat(32);
  const parent = { preview: false, status: "Cancelled", customerId: "shop", delivery: "Roastery collection", nextRunId,
    standing: { every: 1, seriesId: id, run: 1 },
    repeatLines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, grams: 1000, price: 1800 }],
    lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, grams: 1000, price: 1800 }] };
  sqlite.exec(`INSERT INTO wholesale_preview VALUES ('customer','shop','{"business":"Test Business","status":"Active"}',1,1)`);
  sqlite.prepare("INSERT INTO wholesale_preview VALUES ('order',?,?,1,1)").run(id, JSON.stringify(parent));
  const row = (orderId) => sqlite.prepare("SELECT data,version FROM wholesale_preview WHERE kind='order' AND id=?").get(orderId);
  assert.equal(await rollStanding(env, { ...parent, id, version: 1, updatedAt: 1 }, "Admin"), null);
  assert.equal(row(id).version, 1, "the failed guard does not claim the parent");
  assert.equal(row(nextRunId), undefined);
  assert.equal(await repairStandingRuns(env), 0);
  assert.equal(JSON.parse(row(id).data).standingIssue.code, "catalogue_changed");
  assert.equal(row(nextRunId), undefined);
  sqlite.exec("UPDATE wholesale_preview SET data=json_set(data,'$.inStock',json('true')),version=2 WHERE kind='catalogue'");
  sqlite.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.standingRetryAt',0) WHERE kind='order' AND id=?").run(id);
  assert.equal(await repairStandingRuns(env), 1);
  assert.equal(JSON.parse(row(nextRunId).data).lines[0].price, 1900);
  assert.equal(JSON.parse(row(id).data).standingIssue, undefined);
  assert.equal(await repairStandingRuns(env), 0);
});

test("amending an order rechecks stock and prices for new or increased bags and preserves historical reductions", async t => {
  const { amendLines } = await load("../src/wholesaleStanding.ts");
  let duringSave;
  const { env, sqlite } = sqliteBinding(t, sql => {
    if (duringSave && sql.startsWith("UPDATE wholesale_preview SET data=")) {
      const change = duringSave;
      duringSave = null;
      sqlite.exec(change);
    }
  });
  await schema.ensureSchema(env);
  const id = "WS-" + "A".repeat(32);
  const line = { productId: "campo", pack: "kilo", grind: "beans", quantity: 6, grams: 1000, price: 1800 };
  const order = { preview: false, status: "New", customerId: "shop", delivery: "Roastery collection", lines: [line] };
  sqlite.exec(`INSERT INTO wholesale_preview VALUES ('customer','shop','{"business":"Test Business","status":"Active"}',1,1)`);
  sqlite.prepare("INSERT INTO wholesale_preview VALUES ('order',?,?,1,1)").run(id, JSON.stringify(order));
  const amend = lines => amendLines(env, id, { ifVersion: 1, lines }, "Fixture admin");
  duringSave = `INSERT INTO wholesale_preview VALUES ('catalogue','campo','{"active":true,"inStock":false,"prices":{"quarter":500,"kilo":1900}}',1,1)`;
  await assert.rejects(amend([{ ...line, quantity: 7 }]), { status: 409, code: "conflict" });
  duringSave = `INSERT INTO wholesale_preview VALUES ('catalogue','rosalina','{"active":true,"inStock":true,"prices":{"quarter":500,"kilo":4000}}',1,1)`;
  await assert.rejects(amend([line, { ...line, productId: "rosalina" }]), { status: 409, code: "conflict" });
  assert.equal(sqlite.prepare("SELECT version FROM wholesale_preview WHERE kind='order' AND id=?").get(id).version, 1);
  duringSave = "UPDATE wholesale_preview SET version=2 WHERE kind='catalogue' AND id='campo'";
  const reduced = await amend([{ ...line, quantity: 4 }]);
  assert.deepEqual([reduced.lines[0].quantity, reduced.lines[0].price, reduced.pence], [4, 1800, 7200]);
});

test('staff identity and change polls each take one indexed statement with a current session', async t => {
  workerCrypto(t);
  const worker = (await load('../src/index.ts')).default;
  const statements = [];
  const { env, sqlite } = sqliteBinding(t, sql => statements.push(sql));
  const signedIn = await setupAccount(env);
  const device = signedIn.headers.getSetCookie().find(value => value.startsWith('sfbb_device=')).split(';')[0];
  const cookies = cookieOf(signedIn) + '; ' + device;
  const id = sqlite.prepare('SELECT id FROM users').get().id;
  const fetch = (path, headers = {}) => worker.fetch(new Request('https://staff.example' + path, {
    headers: { cookie: cookies, ...headers },
  }), env, { waitUntil() {} });
  await fetch('/api/auth/me'); // warm the Worker's schema and signing key
  sqlite.prepare("UPDATE users SET role='staff', notif_seen=73, quick_hash='enrolled' WHERE id=?").run(id);
  sqlite.prepare("INSERT INTO staff_order_access(user_id, enabled, updated_at, updated_by) VALUES (?,1,1,'test')").run(id);
  sqlite.exec("UPDATE meta SET v=19 WHERE k='seq'; UPDATE meta SET v=7 WHERE k='accounts'; DELETE FROM meta WHERE k='rota'");
  const priorRole = await fetch('/api/changes', { 'x-expected-user-id': id, 'x-expected-user-role': 'admin' });
  assert.equal(priorRole.status, 409);
  assert.equal((await priorRole.json()).code, 'session_changed');
  for (const [path, headers, tables, check] of [
    ['/api/auth/me', {}, ['users', 'revoked_sessions', 'staff_order_access'], data => {
      assert.equal(data.user.quickPin, true);
      assert.equal(data.user.notifSeen, 73);
      assert.equal(data.capabilities.staffOrders, true);
      assert.equal(data.quickSwitch, true);
    }],
    ['/api/auth/me', { 'x-sc-session-check': '1' }, ['users', 'revoked_sessions'], data => {
      assert.deepEqual(data, { user: { id, role: 'staff' } });
    }],
    ['/api/changes', {}, ['users', 'revoked_sessions', 'meta', 'meta', 'meta'], data => {
      assert.deepEqual(data, { docs: 19, rota: 0, accounts: 7 });
    }],
  ]) {
    statements.length = 0;
    const response = await fetch(path, headers);
    assert.equal(response.status, 200);
    assert.deepEqual(response.headers.getSetCookie(), []);
    check(await response.json());
    assert.equal(statements.length, 1, path + ' should take one fresh read');
    const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + statements[0]).all('sid', id).map(row => row.detail);
    const indexed = plan.flatMap(detail => [...detail.matchAll(/SEARCH (\w+) USING (?:COVERING )?INDEX/g)].map(match => match[1]));
    assert.deepEqual(indexed.sort(), tables.sort(), plan.join('\n'));
    assert.ok(plan.every(detail => !detail.startsWith('SCAN ')), plan.join('\n'));
  }
  sqlite.prepare('UPDATE staff_order_access SET enabled=0 WHERE user_id=?').run(id);
  assert.equal((await (await fetch('/api/auth/me')).json()).capabilities.staffOrders, false);
  sqlite.prepare('UPDATE users SET active=0 WHERE id=?').run(id);
  const disabled = await (await fetch('/api/auth/me')).json();
  assert.equal(disabled.user, null);
  assert.equal(disabled.quickSwitch, false);
  assert.equal(disabled.setupNeeded, false);
  assert.equal((await fetch('/api/changes')).status, 401);
});

test('a shared device keeps the trust of its own account and distinguishes key lookup failure from invalid cookies', async t => {
  workerCrypto(t);
  const worker = (await load('../src/index.ts')).default;
  let failKey = false;
  const { env, sqlite } = sqliteBinding(t, sql => {
    if (failKey && sql.includes("SELECT v FROM secrets WHERE k = 'session_key'")) throw new Error('D1_ERROR: internal');
  });
  const signedIn = await setupAccount(env);
  const cookie = cookieOf(signedIn);
  const device = signedIn.headers.getSetCookie().find(value => value.startsWith('sfbb_device=')).split(';')[0];
  const who = await auth.staffSessionForWrite(request('/api/auth/me', undefined, cookie), env);
  sqlite.exec("INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at) VALUES ('other','Other','other','staff','unused','unused',1,1)");
  const otherDevice = 'sfbb_device=' + await auth.signToken(env, 'device.', { u: 'other', v: 1, e: Date.now() + 60000 });
  const me = async cookies => (await worker.fetch(request('/api/auth/me', undefined, cookies), env, { waitUntil() {} })).json();
  assert.equal((await me(cookie + '; ' + otherDevice)).quickSwitch, true);
  sqlite.exec("UPDATE users SET session_ver=2 WHERE id='other'");
  const switched = await me(cookie + '; ' + otherDevice);
  assert.equal(switched.user.id, who.user.id);
  assert.equal(switched.quickSwitch, false);
  assert.equal((await me(device)).quickSwitch, true);
  // A new binding has no in-memory key. The device-only sign-in screen must distinguish D1 failure
  // from signature failure rather than reporting that this known device can no longer switch users.
  const cold = { ...env, DB: { ...env.DB } };
  failKey = true;
  await assert.rejects(auth.trustedDevice(request('/api/auth/me', undefined, device), cold), /D1_ERROR/);
  failKey = false;
  assert.equal(await auth.trustedDevice(request('/api/auth/me', undefined, device), cold), true);
});

test('change polling rechecks revocation after an interrupted read and never serves counters through an exhausted reset', async t => {
  workerCrypto(t);
  t.mock.method(console, 'error', () => {});
  const worker = (await load('../src/index.ts')).default;
  let fail;
  const { env, sqlite } = sqliteBinding(t, sql => fail?.(sql));
  const cookie = cookieOf(await setupAccount(env));
  const session = await auth.staffSessionForWrite(request('/api/changes', undefined, cookie), env);
  const jobs = [], ctx = { waitUntil(work) { jobs.push(work); } };
  const poll = () => worker.fetch(request('/api/changes', undefined, cookie), env, ctx);
  assert.equal((await poll()).status, 200);
  let tries = 0;
  fail = sql => {
    if (sql.includes('AS revoked FROM users') && ++tries === 1) {
      sqlite.prepare('INSERT INTO revoked_sessions VALUES (?, ?)').run(session.sid, session.exp);
      throw new Error('D1_ERROR: internal');
    }
  };
  const revoked = await poll();
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).code, 'unauthenticated');
  assert.equal(tries, 2);
  sqlite.prepare('DELETE FROM revoked_sessions WHERE sid=?').run(session.sid);
  tries = 0;
  fail = sql => {
    if (sql.includes('AS revoked FROM users')) {
      tries++;
      throw new Error('D1_ERROR: D1 DB exceeded its CPU time limit and was reset.');
    }
  };
  const unavailable = await poll();
  assert.equal(unavailable.status, 503);
  assert.deepEqual(unavailable.headers.getSetCookie(), []);
  assert.equal('docs' in await unavailable.json(), false);
  assert.equal(tries, 1, 'do not amplify a CPU limit by replaying the request');
  await Promise.all(jobs);
});

test('Staff and Admin order commits require the original session and current permission', async t => {
  workerCrypto(t);
  const worker = (await load('../src/index.ts')).default;
  let delay;
  const grantWrite = /^(?:INSERT INTO|UPDATE) staff_order_access/;
  const orderWrite = /^UPDATE wholesale_preview SET data\s*=/;
  const holdWrite = async statements => {
    if (!delay || !statements.some(sql => delay.match.test(sql))) return;
    const { entered, resume } = delay;
    delay = null;
    entered.resolve();
    await resume.promise;
  };
  const { env, sqlite } = sqliteBinding(t, sql => holdWrite([sql]), holdWrite);
  const owner = cookieOf(await setupAccount(env));
  Object.assign(env, { ADMIN_HOST: 'admin.staff.example', RESEND_API_KEY: 'fixture', RESEND_API_URL: 'https://provider.example/emails' });
  const signals = [], jobs = [];
  env.DISPATCH_EMAIL_QUEUE = { async send(signal) { signals.push(signal); } };
  const ctx = { waitUntil(work) { jobs.push(work); } };
  const perform = (method, path, cookie, body, host = 'staff.example') => worker.fetch(new Request(`https://${host}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }), ...(path.startsWith('/api/admin/crm/') && {origin: 'https://' + host}) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }), env, ctx);
  const send = async (...args) => {
    const response = await perform(...args);
    assert.equal(response.status, 200, await response.clone().text());
    return response;
  };
  const admin = (method, path, body, cookie = owner) => send(method, '/api/admin/' + path, cookie, body, env.ADMIN_HOST);
  const create = async (username, role) => {
    const { user } = await (await admin('POST', 'users', { username, name: username, role, password: 'fixture-temporary' })).json();
    const changed = await send('POST', '/api/auth/change', null, { username, password: 'fixture-temporary', newPassword: 'fixture-permanent' });
    return { ...user, cookie: cookieOf(changed) };
  };
  const login = async username => cookieOf(await send('POST', '/api/auth/login', null, { username, password: 'fixture-permanent' }));
  const staff = await create('packing-staff', 'staff');
  const delegate = await create('dispatch-admin', 'admin');
  const accessPath = 'users/' + staff.id + '/orders-access';
  const setAccess = (enabled, ifVersion) => admin('PUT', accessPath, { enabled, ifVersion });
  await setAccess(true, 0);

  const id = 'WS-' + '1'.repeat(32);
  const ready = 'ready:' + id;
  const staffOrder = '/api/staff-orders/orders/' + id;
  const adminOrder = '/api/admin/wholesale/orders/' + id;
  const customer = 'fixture-buyer';
  const insert = sqlite.prepare('INSERT INTO wholesale_preview (kind,id,version,data,updated_at) VALUES (?,?,1,?,0)');
  insert.run('customer', customer, JSON.stringify({ business: 'Fixture Café', email: 'buyer@example.test', status: 'Active' }));
  insert.run('order', id, JSON.stringify({ customerId: customer, business: 'Fixture Café', preview: false, status: 'Preparing', delivery: 'Roastery collection',
    grams: 1000, packs: 1, pence: 1800, lines: [{ title: 'Fixture coffee', pack: 'kilo', quantity: 1 }] }));
  const update = { ifVersion: 1, status: 'Ready' };
  const stored = () => sqlite.prepare("SELECT version, json_extract(data,'$.status') status FROM wholesale_preview WHERE kind='order' AND id=?").get(id);
  const queued = () => sqlite.prepare('SELECT state FROM wholesale_email_outbox WHERE event_key=?').get(ready)?.state;
  const assertUnchanged = () => {
    assert.deepEqual({ ...stored() }, { version: 1, status: 'Preparing' });
    assert.equal(queued(), undefined);
    assert.deepEqual(signals, []);
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_log WHERE kind='wholesale_order_status'").get().n, 0);
  };
  const finish = async (match, action, revoke) => {
    const entered = deferred(), resume = deferred();
    delay = { match, entered, resume };
    const pending = action();
    try {
      const early = await Promise.race([entered.promise.then(() => null), pending]);
      if (early) assert.fail(`Request returned ${early.status} before ${match}: ${await early.text()}`);
      await revoke();
    } finally { resume.resolve(); }
    return pending;
  };
  const assertRefused = async (response, status, code) => {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal((await response.json()).code, code);
  };

  await assertRefused(await perform('PATCH', staffOrder, staff.cookie, update, env.ADMIN_HOST), 404, 'not_found');
  const staffRetry = await login(staff.username);
  const originalSignOut = () => send('POST', '/api/auth/logout', staff.cookie, {});
  await assertRefused(await finish(orderWrite, () => perform('PATCH', staffOrder, staff.cookie, update), originalSignOut), 401, 'unauthenticated');
  assertUnchanged();
  await assertRefused(await perform('PATCH', staffOrder, staff.cookie, update), 401, 'unauthenticated');
  assert.equal((await (await send('GET', staffOrder, staffRetry)).json()).order.version, 1, 'another session for the same staff member survives');

  await assertRefused(await finish(orderWrite, () => perform('PATCH', staffOrder, staffRetry, update), () => setAccess(false, 1)), 403, 'permission_denied');
  assertUnchanged();

  await assertRefused(await finish(orderWrite, () => perform('PATCH', adminOrder, delegate.cookie, { ...update, customerId: customer }, env.ADMIN_HOST),
    () => admin('PATCH', 'users/' + delegate.id, { role: 'manager' })), 403, 'permission_denied');
  assertUnchanged();
  await assertRefused(await perform('PATCH', adminOrder, delegate.cookie, update, env.ADMIN_HOST), 403, 'permission_denied');

  await setAccess(true, 2);
  const packing = { ifVersion: 1, packedLines: [0] };
  await assertRefused(await finish(orderWrite, () => perform('PATCH', staffOrder + '/packing', staffRetry, packing),
    () => admin('PATCH', 'users/' + staff.id, { signOut: true })), 401, 'unauthenticated');
  assertUnchanged();

  const actor = await login(staff.username);
  await send('PATCH', staffOrder, actor, update);
  await Promise.all(jobs);
  assert.deepEqual({ ...stored() }, { version: 2, status: 'Ready' });
  assert.equal(queued(), 'queued');
  assert.deepEqual(signals, [{ key: ready }]);
  await send('POST', '/api/auth/logout', actor, {});
  const mail = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, env.RESEND_API_URL);
    assert.equal(init.headers['idempotency-key'], ready);
    mail.push(JSON.parse(init.body));
    return Response.json({ id: 'fixture-email' });
  });
  let acknowledgements = 0;
  const batch = { queue: 'strangers-dispatch-email', messages: [{ body: signals[0], ack() { acknowledgements++; }, retry() { assert.fail('Provider delivery must succeed'); } }] };
  await worker.queue(batch, env);
  await worker.queue(batch, env);
  assert.equal(acknowledgements, 2);
  assert.equal(queued(), 'sent');
  assert.equal(mail.length, 1);
  assert.deepEqual(mail[0].to, ['buyer@example.test']);

  await admin('PATCH', 'users/' + delegate.id, { role: 'admin' });
  const grant = { ifVersion: 3, enabled: false };
  await assertRefused(await finish(grantWrite, () => perform('PUT', '/api/admin/' + accessPath, delegate.cookie, grant, env.ADMIN_HOST),
    () => send('POST', '/api/auth/logout', delegate.cookie, {})), 401, 'unauthenticated');
  const current = await (await admin('GET', accessPath)).json();
  assert.deepEqual([current.enabled, current.version], [true, 3]);
  const revised = await (await admin('PUT', accessPath, grant)).json();
  assert.deepEqual([revised.enabled, revised.version], [false, 4]);

  // Revoking access between review and commit must also protect a tab
  // change and the transaction that settles its orders together.
  const tabBuyer = '2363ab71-c236-4890-a50f-5c811dc53d0c';
  const tabOrder = 'WS-' + '2'.repeat(32);
  const tabPath = '/api/staff-orders/orders/' + tabOrder + '/tab';
  insert.run('customer', tabBuyer, JSON.stringify({ business: 'Test buyer', status: 'Active' }));
  insert.run('order', tabOrder, JSON.stringify({ customerId: tabBuyer, preview: false, status: 'Preparing', delivery: 'Roastery collection',
    business: 'Test buyer', grams: 1000, packs: 1, pence: 1800, lines: [{ title: 'Fixture coffee', pack: 'kilo', quantity: 1 }] }));
  const readTab = () => sqlite.prepare("SELECT version, json_type(data,'$.tab') AS tab, json_extract(data,'$.tabClearedId') AS cleared FROM wholesale_preview WHERE id=?").get(tabOrder);
  const addTab = { ifVersion: 1, onTab: true };
  const tabStaff = await login(staff.username);
  await setAccess(true, 4);
  await assertRefused(await finish(orderWrite, () => perform('PUT', tabPath, tabStaff, addTab),
    () => setAccess(false, 5)), 403, 'permission_denied');
  assert.deepEqual({ ...readTab() }, { version: 1, tab: null, cleared: null });
  await setAccess(true, 6);
  await send('PUT', tabPath, tabStaff, addTab);
  const settle = { orderIds: [tabOrder], seenVersions: { [tabOrder]: 2 } };
  const claim = /^INSERT INTO wholesale_tabs /;
  const clearPath = '/tabs/' + tabBuyer + '/clear';
  await assertRefused(await finish(claim, () => perform('POST', '/api/staff-orders' + clearPath, tabStaff, settle),
    () => setAccess(false, 7)), 403, 'permission_denied');
  const tabAdmin = await login(delegate.username);
  await assertRefused(await finish(claim, () => perform('POST', '/api/admin/wholesale' + clearPath, tabAdmin, settle, env.ADMIN_HOST),
    () => send('POST', '/api/auth/logout', tabAdmin, {})), 401, 'unauthenticated');

  // CRM must honour the feature switches and their dependencies at the instant
  // of the write. The original admin session stays valid during each change.
  const toggle = (feature, enabled) => admin('PUT', 'crm/features/' + feature, { enabled });
  for (const feature of ['workspace', 'customers', 'sources.wholesale', 'account.people', 'account.access', 'account.tab', 'account.rules']) await toggle(feature, true);
  const commerce = '/api/admin/crm/customers/' + encodeURIComponent('wholesale:' + tabBuyer) + '/account/coffee/';
  const attempt = (action, data, cookie = owner) => perform(action === 'tab-clear' ? 'POST' : 'PUT', commerce + action, cookie, data, env.ADMIN_HOST);
  const change = { revision: 1, autoTab: true };
  const clear = { ...settle, seen: [tabOrder] };
  for (const [match, action, data, feature] of [
    [claim, 'tab-clear', clear, 'account.tab'],
    [orderWrite, 'tab', change, 'sources.wholesale'],
    [orderWrite, 'rules', { revision: 1, noMinimumOrder: true, hidePrices: true }, 'account.rules'],
  ]) {
    await assertRefused(await finish(match, () => attempt(action, data), () => toggle(feature, false)), 409, 'crm_feature_off');
    await toggle(feature, true);
  }
  for (const [match, action, data] of [[claim, 'tab-clear', clear], [orderWrite, 'tab', change]]) {
    const session = await login(delegate.username);
    await assertRefused(await finish(match, () => attempt(action, data, session),
      () => send('POST', '/api/auth/logout', session, {})), 401, 'unauthenticated');
  }
  assert.equal(sqlite.prepare("SELECT version FROM wholesale_preview WHERE kind='customer' AND id=?").get(tabBuyer).version, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_log WHERE kind='crm_account_commerce'").get().n, 0);
  assert.deepEqual({ ...readTab() }, { version: 2, tab: 'object', cleared: null });
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM wholesale_tabs').get().n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_log WHERE kind='wholesale_tab_cleared'").get().n, 0);
});
