import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { HISTORY_DELTA_SCHEMA } from '../src/quickbooks/historyDeltaSchema.ts';
import { HISTORY_FEED_SCHEMA } from '../src/quickbooks/historyFeedSchema.ts';
import { HISTORY_FEED_HEALTH_SCHEMA } from '../src/quickbooks/historyFeedHealthSchema.ts';

let runtime, db, feed;
const env={};
const fixture={reads:[],observed:[],async read(){return {CDCResponse:[{QueryResponse:[{}]}],time:new Date().toISOString()};},async apply(){}};
before(async()=>{
  // Use real D1 SQL and transactions. The two doubles stand in for an authorised provider
  // read and the downstream comparison. Neither is allowed to write to QuickBooks.
  const compiled=await build({stdin:{contents:`export * from './src/quickbooks/historyFeed';export * from './src/quickbooks/historyFeedStore';
    export * from './src/quickbooks/historyFeedCdc';export * from './src/quickbooks/historyReadBackoff';
    export {ProviderError} from 'test-history-provider';export {notifications} from './src/quickbooks/webhooks';`,resolveDir:process.cwd()},
    bundle:true,write:false,platform:'node',format:'esm',plugins:[{name:'read-only-provider',setup(b){
      b.onResolve({filter:/^\.\/historyDelta$/},()=>({path:'delta',namespace:'mock-qb'}));
      b.onResolve({filter:/^test-history-provider$/},()=>({path:'connection',namespace:'mock-qb'}));
      b.onResolve({filter:/^\.\/connection$/},args=>/history(?:Feed|ReadBackoff)\.ts$/.test(args.importer)?{path:'connection',namespace:'mock-qb'}:undefined);
      b.onLoad({filter:/.*/,namespace:'mock-qb'},args=>({contents:args.path==='delta'?
        'export async function applyHistoryChange(req,env,event){return env.mock.apply(event)}':
        `export class ProviderError extends Error {constructor(status,retry){super();this.providerStatus=status;this.retryAt=retry;}}
         export async function connection(env){return env.mock.connection();}
         export async function resourceReader(req,env){return {read:async path=>{try{return await env.mock.read(path)}catch(e){if(e.status)throw new ProviderError(e.status,e.retry);throw e}},check:async()=>{}};}`}));
    }}]});
  feed=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].text).toString('base64'));
  runtime=new Miniflare({host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},workers:[{config:{
    name:'history-feed',compatibilityDate:'2026-10-01',
    manifest:{modulesRoot:process.cwd(),mainModule:'index.js',modules:{'index.js':{type:'esm',contents:'export default {fetch(){return new Response()}}'}}},
    env:{DB:{type:'d1',name:'history-feed'}},
  }}]});
  db=await runtime.getD1Database('DB');
  Object.assign(env,{DB:db,mock:{connection:()=>({realm_id:'100',generation:'gen'}),read:path=>{fixture.reads.push(path);return fixture.read(path);},
    apply:event=>{fixture.observed.push(event);return fixture.apply(event);}}});
  const setup=[
    'CREATE TABLE quickbooks_connections(environment TEXT,realm_id TEXT,generation TEXT,status TEXT,country TEXT,currency TEXT,version INTEGER)',
    'CREATE TABLE qb_history_automation(id INTEGER,enabled INTEGER,realm TEXT,generation TEXT,from_day TEXT,next_at INTEGER,last_success INTEGER,lease_until INTEGER,failures INTEGER)',
    'CREATE TABLE qb_history_settings(id INTEGER,active_run TEXT)',
    'CREATE TABLE qb_history_runs(id TEXT,realm TEXT,generation TEXT,from_day TEXT,to_day TEXT,state TEXT,created_at INTEGER,connection_version INTEGER,mapping_version INTEGER,link_version INTEGER,stage INTEGER DEFAULT 4,published_at INTEGER DEFAULT 0)',
    'CREATE TABLE qb_history_directory(run_id TEXT,complete INTEGER)',
    'CREATE TABLE qb_history_identities(run_id TEXT,remote_id TEXT,child INTEGER,eligible INTEGER,PRIMARY KEY(run_id,remote_id))',
    "CREATE TABLE qb_history_docs(run_id TEXT,kind TEXT,remote_id TEXT,customer_ref TEXT NOT NULL DEFAULT '',PRIMARY KEY(run_id,kind,remote_id))",
    'CREATE TABLE quickbooks_environment_mappings(environment TEXT,realm_id TEXT,version INTEGER)',
    'CREATE TABLE qb_history_link_versions(realm TEXT,generation TEXT,version INTEGER)',
    ...HISTORY_FEED_SCHEMA,...HISTORY_DELTA_SCHEMA,...HISTORY_FEED_HEALTH_SCHEMA,
    "INSERT INTO quickbooks_connections VALUES('production','100','gen','connected','GB','GBP',2)",
    "INSERT INTO qb_history_automation VALUES(1,1,'100','gen','2025-01-01',0,0,0,0)",
    "INSERT INTO qb_history_settings VALUES(1,'active')",
    "INSERT INTO qb_history_directory VALUES('active',1)",
  ];
  await db.batch(setup.map(sql=>db.prepare(sql)));
});
after(async()=>{await runtime?.dispose();});
const scope={realm:'100',generation:'gen'},req=new Request('https://example.invalid/');
const run=(sql,...args)=>db.prepare(sql).bind(...args).run();
const first=(sql,...args)=>db.prepare(sql).bind(...args).first();
const notice=(key,entity='Invoice',id='78')=>({key,entity,entityId:id,at:Date.now(),operation:'update'});
async function reset(){
  for(const table of ['qb_history_feed_health','qb_history_feed_state','qb_history_feed_cursors','qb_history_feed_events','qb_history_delta_merge_docs','qb_history_delta_merges','qb_history_delta_associations','qb_history_identities','qb_history_runs','qb_history_docs'])
    await run('DELETE FROM '+table);
  await run("UPDATE qb_history_automation SET enabled=1,lease_until=0,failures=0,last_success=?,next_at=?",Date.now(),Date.now()+86400000);
  await run("INSERT INTO qb_history_runs VALUES('active','100','gen','2025-01-01','2099-12-31','published',?,2,0,0,4,?)",Date.now()-3600000,Date.now()-3500000);
  fixture.reads.length=0;fixture.observed.length=0;
  fixture.read=async()=>({CDCResponse:[{QueryResponse:[{}]}],time:new Date().toISOString()});
  fixture.apply=async()=>{};
}
test('signed webhook field parsing preserves documented merge direction and stable replay identity',()=>{
  const time=new Date().toISOString();
  const cloud=(type,data={})=>({specversion:'1.0',id:'one',type,intuitaccountid:'100',intuitentityid:'71',time,data});
  const legacy={eventNotifications:[{realmId:'100',dataChangeEvent:{entities:[{name:'Customer',id:'71',operation:'Merge',lastUpdated:time,deletedId:'35',private:'do not persist'}]}}]};
  const [modern,old]=feed.notifications([cloud('qbo.customer.merged.v1',{deletedid:'35',private:'do not persist'}),legacy],'production','hash');
  assert.equal(modern.mergedId,'35');assert.equal(old.mergedId,'35');assert.equal(modern.entityId,'71');
  assert.equal(modern.key,'production:100:one');assert.equal(old.key,feed.notifications(legacy,'production','another')[0].key);
  for(const event of [cloud('qbo.customer.merged.v1',{from:'35'}),cloud('qbo.customer.merged.v1',{deletedid:'71'}),{...cloud('qbo.customer.merged.v1',{deletedid:'35'}),time:'bad'}])
    assert.equal(feed.notifications(event,'production','hash')[0].mergedId,undefined);
  assert.deepEqual(feed.notifications(cloud('qbo.employee.created.v1'),'production','hash'),[]);
  assert.deepEqual(feed.notifications(cloud('qbo.invoice.merged.v1'),'production','hash'),[]);
  for(const name of ['invoice','salesreceipt','refundreceipt','creditmemo','payment','customer']){
    const parsed=feed.notifications(cloud('qbo.'+name+'.updated.v1'),'production','hash');
    assert.equal(parsed.length,1);assert.equal(parsed[0].entity.toLowerCase(),name);
  }
  assert.ok(!JSON.stringify([modern,old]).includes('do not persist'));
});

test('CDC verifies Intuit empty, deleted, partial and saturated responses',()=>{
  const now=Date.now(), time=new Date(now).toISOString();
  const data=query=>({time,CDCResponse:[{QueryResponse:[query]}]});
  const read=query=>feed.readHistoryCdc(data(query),'Invoice',now-300000,now);
  assert.deepEqual(read({}),{through:now,complete:true,notices:[]});
  const row={Id:'13',status:'Deleted',MetaData:{LastUpdatedTime:time}};
  const page=read({Invoice:[row],startPosition:1,maxResults:1,totalCount:1});
  assert.equal(page.notices[0].operation,'delete');assert.equal(page.notices[0].entityId,'13');
  const newInvoice={Id:'14',MetaData:{CreateTime:time,LastUpdatedTime:time},SyncToken:'0'};
  assert.equal(read({Invoice:[newInvoice]}).notices[0].operation,'create');
  assert.equal(read({Invoice:[{...newInvoice,SyncToken:'1'}]}).notices[0].operation,'update');
  for(const invalid of [{Other:[]},{maxResults:2},{Invoice:[{}]},{Invoice:[row,row]},{Invoice:[row],startPosition:2},{Invoice:[row],maxResults:3},
    {Invoice:[{...row,MetaData:{LastUpdatedTime:new Date(now-3600000).toISOString()}}]},
    {Invoice:[{...row,MetaData:{LastUpdatedTime:new Date(now+3600000).toISOString()}}]}])assert.throws(()=>read(invalid));
  for(const capped of [{Invoice:Array(1000).fill(row)},{Invoice:[row],totalCount:3},{Invoice:[row],maxResults:1000}])
    assert.equal(read(capped).complete,false);
  assert.throws(()=>feed.readHistoryCdc({...data({}),time:'not a timestamp'},'Invoice',now-1000,now));
  assert.throws(()=>feed.readHistoryCdc({...data({}),Fault:{}},'Invoice',now-1000,now));
  assert.throws(()=>feed.readHistoryCdc({time,CDCResponse:[{QueryResponse:[{}],Fault:{}}]},'Invoice',now-1000,now));
});

test('an enabled current capture seeds entity checkpoints, and an overlap durably deduplicates a missed update',async()=>{
  await reset();
  await feed.settleHistoryCaptures(env,scope,Date.now());
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_cursors')).n,6);
  const since=Date.now()-1200000, when=new Date(since+5000).toISOString();
  await run('UPDATE qb_history_feed_cursors SET retry_at=?,through_at=?',Date.now()+86400000,since);
  await run("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE entity='SalesReceipt'");
  fixture.read=async()=>({time:new Date().toISOString(),CDCResponse:[{QueryResponse:[{SalesReceipt:[{Id:'82',SyncToken:'7',MetaData:{LastUpdatedTime:when}}],startPosition:1,maxResults:1}]}]});
  await feed.runHistoryFeed(env,req);
  assert.equal(fixture.reads.length,1);
  assert.equal(new URL(fixture.reads[0],'https://example.invalid').searchParams.get('changedSince'),new Date(since-300000).toISOString());
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE source='cdc' AND entity='SalesReceipt'")).n,1);
  await run("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE entity='SalesReceipt'");
  await feed.runHistoryFeed(env,req);
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events")).n,1);
  assert.equal(fixture.observed.length,1);
  assert.equal((await first("SELECT state FROM qb_history_feed_events")).state,'done');
  const status=await feed.historyFeedStatus(env,'100','gen');
  assert.equal(status.pending,0);assert.ok(status.checkpoints.find(c=>c.entity==='SalesReceipt').checkedThrough>since);
  assert.equal((await feed.historyFeedStatus(env,'101','gen')).lastProcessedAt,null);
});

test('stale and saturated checkpoints require a newer verified inventory and respect active capture/cooldown',async()=>{
  await reset();
  const now=Date.now(),stale=now-31*86400000;
  await feed.settleHistoryCaptures(env,scope,now);
  await run('UPDATE qb_history_feed_cursors SET retry_at=?',now+86400000);
  await run("UPDATE qb_history_feed_cursors SET retry_at=0,through_at=? WHERE entity='Invoice'",stale);
  await run('UPDATE qb_history_automation SET lease_until=?',now+120000);
  await feed.runHistoryFeed(env,req);
  const old=await first("SELECT * FROM qb_history_feed_cursors WHERE entity='Invoice'");
  assert.equal(fixture.reads.length,0);assert.equal(old.through_at,stale);assert.ok(old.capture_after>=now);
  assert.ok((await first('SELECT next_at FROM qb_history_automation')).next_at>now+7200000);
  await run('UPDATE qb_history_automation SET lease_until=0,failures=1');
  await feed.runHistoryFeed(env,req);
  assert.ok((await first('SELECT next_at FROM qb_history_automation')).next_at>now+7200000);
  await run('UPDATE qb_history_automation SET failures=0');
  await feed.runHistoryFeed(env,req);
  const wake=(await first('SELECT next_at FROM qb_history_automation')).next_at;
  assert.ok(wake>=now+3590000 && wake<=now+3610000);
  await run("UPDATE qb_history_runs SET created_at=? WHERE id='active'",Date.now());
  await run('UPDATE qb_history_directory SET complete=0');
  await feed.runHistoryFeed(env,req);
  assert.equal((await first("SELECT through_at FROM qb_history_feed_cursors WHERE entity='Invoice'")).through_at,stale);
  await run('UPDATE qb_history_directory SET complete=1');
  fixture.read=async()=>({time:new Date().toISOString(),CDCResponse:[{QueryResponse:[{Invoice:[],totalCount:1000}]}]});
  await feed.runHistoryFeed(env,req);
  const waiting=await first("SELECT * FROM qb_history_feed_cursors WHERE entity='Invoice'");
  assert.ok(waiting.through_at>stale);assert.ok(waiting.capture_after>0);
});

test('only the live generation receives a change and simultaneous manual wakes share one drainer',async()=>{
  await reset();
  const event=notice('external-event');
  const all=[...feed.feedInserts(env,scope,[event,event],'webhook',Date.now()),
    ...feed.feedInserts(env,{realm:'another',generation:'gen'},[event],'webhook',Date.now()),
    ...feed.feedInserts(env,{realm:'100',generation:'old'},[event],'webhook',Date.now())];
  await db.batch(all);
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_events')).n,1);
  let signal,release;
  const start=new Promise(resolve=>{signal=resolve;});
  fixture.apply=()=>new Promise(resolve=>{release=()=>resolve('full-capture');signal();});
  const draining=feed.drainHistoryEvents(env,req);
  await start; await feed.drainHistoryEvents(env,req); release();await draining;
  assert.equal(fixture.observed.length,1);
  assert.ok((await feed.historyFeedStatus(env,'100','gen')).waitingForCapture);
  await run('UPDATE qb_history_automation SET enabled=0');
  await db.batch(feed.feedInserts(env,scope,[notice('late')],'webhook',Date.now()));
  await feed.runHistoryFeed(env,req);
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_events')).n,1);
});

test('a provider cooldown blocks immediate wakes and future CDC data while retaining the prior checkpoint',async()=>{
  await reset();await feed.settleHistoryCaptures(env,scope,Date.now());
  const before=(await first("SELECT through_at FROM qb_history_feed_cursors WHERE entity='CreditMemo'")).through_at;
  const retry=Date.now()+38*60000;
  fixture.read=async()=>{throw {status:429,retry};};
  await feed.runHistoryFeed(env,req);
  assert.equal(fixture.reads.length,1);
  let status=await feed.historyFeedStatus(env,'100','gen');
  assert.equal(status.retryAt,retry);
  assert.equal(status.checkpoints.find(c=>c.entity==='CreditMemo').checkedThrough,before);
  await db.batch(feed.feedInserts(env,scope,[notice('late-on-cooldown')],'webhook',Date.now()));
  await feed.drainHistoryEvents(env,req);
  await feed.runHistoryFeed(env,req);
  assert.equal(fixture.reads.length,1);assert.equal(fixture.observed.length,0);
  status=await feed.historyFeedStatus(env,'100','gen');assert.equal(status.pending,1);
});

test('a company shares only actual provider read delays and concurrent signals never shorten them',async()=>{
  await reset();
  const short=Date.now()+60000,long=short+300000;
  const remember=(status,until,realm='100',gen='gen')=>feed.rememberHistoryReadBackoff(env,realm,gen,new feed.ProviderError(status,until));
  await Promise.all([remember(403,long),remember(503,0),remember(429,short,'101'),remember(429,long,'100','obsolete')]);
  assert.equal(await feed.historyReadsPaused(env,'100','gen'),false);
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_state')).n,0);
  await Promise.all([remember(503,long),remember(429,short)]);
  assert.equal(await feed.historyReadsPaused(env,'100','gen'),true);
  assert.equal(await feed.historyReadsPaused(env,'101','gen'),false);
  assert.equal(await feed.historyReadsPaused(env,'100','obsolete'),false);
  assert.equal((await first('SELECT retry_at FROM qb_history_feed_state')).retry_at,long);
  await run('UPDATE qb_history_automation SET enabled=0');
  await remember(429,long+900000);assert.equal((await first('SELECT retry_at FROM qb_history_feed_state')).retry_at,long);
  await run('UPDATE qb_history_feed_state SET retry_at=?',Date.now()-1);
  assert.equal(await feed.historyReadsPaused(env,'100','gen'),false);
});

test('a burst of sales shares a verified full capture while a signed merge still gets its own comparison',async()=>{
  await reset();
  const events=Array.from({length:40},(_,i)=>({...notice('item'+i,'Invoice',String(300+i)),operation:'create'}));
  const merge={...notice('merge','Customer','55'),operation:'merge',mergedId:'54'};
  await db.batch(feed.feedInserts(env,scope,[...events,merge],'webhook',Date.now()));
  await feed.drainHistoryEvents(env,req);
  assert.deepEqual(fixture.observed.map(n=>[n.entity,n.id,n.mergedId]),[['Customer','55','54']]);
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE state='capture'")).n,40);
  await feed.settleHistoryCaptures(env,scope,Date.now());
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE state='done'")).n,1);
  await run("UPDATE qb_history_runs SET created_at=? WHERE id='active'",Date.now());
  await feed.settleHistoryCaptures(env,scope,Date.now());
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE state='done'")).n,41);
});

test('a shorter manual history period cannot establish a checkpoint for the current company',async()=>{
  await reset();
  await run("UPDATE qb_history_runs SET to_day='2025-02-01'");
  await feed.runHistoryFeed(env,req);
  assert.deepEqual(fixture.reads,[]);
  assert.equal((await first('SELECT MAX(through_at) AS throughAt FROM qb_history_feed_cursors')).throughAt,0);
  assert.ok((await feed.historyFeedStatus(env,'100','gen')).waitingForCapture);
  await run("UPDATE qb_history_runs SET to_day='2099-12-31'");
  await feed.runHistoryFeed(env,req);
  assert.equal(fixture.reads.length,1);
  await run("UPDATE quickbooks_connections SET generation='replacement'");
  const retired=await feed.historyFeedStatus(env,'100','gen');
  assert.deepEqual(retired.checkpoints,[]);
  assert.equal(retired.lastProcessedAt,null);
  await run("UPDATE quickbooks_connections SET generation='gen'");
});

test('new sales coalesce while rechecks, updates, deletes and late creates for known invoices retain independent checks',async()=>{
  await reset();
  await run("INSERT INTO qb_history_docs(run_id,kind,remote_id) VALUES('active','Invoice','500')");
  const notices=Array.from({length:36},(_,i)=>({...notice('sale'+i,'Invoice',String(500+i)),operation:'create'}));
  await db.batch(feed.feedInserts(env,scope,notices,'webhook',Date.now()));
  const rechecks=Array.from({length:32},(_,i)=>[String(i+600),'check:'+i]);
  await run(`INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at)
    SELECT '100','gen',value->>1,'Invoice',value->>0,'update',1,'recheck',1 FROM json_each(?)`,JSON.stringify(rechecks));
  await db.batch(feed.feedInserts(env,scope,[{...notice('removed','CreditMemo','90'),operation:'delete'},notice('reassigned','Invoice','501')],'webhook',Date.now()));
  await feed.drainHistoryEvents(env,req);
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE source='recheck' AND state='done'")).n,2);
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE source='recheck' AND state='capture'")).n,0);
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE event_key IN ('removed','reassigned','sale0') AND state='queued'")).n,3);
  assert.equal((await first("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE state='capture'")).n,35);
});

test('retention deletes only a bounded page of old completed work and an old redelivery gets a point read',async()=>{
  await reset();
  const now=Date.now(),old=now-feed.EVENT_RETENTION-86400000;
  await run(`WITH RECURSIVE nums(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM nums WHERE x<504)
    INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at,processed_at,state)
    SELECT '100','gen','old'||x,'Invoice',CAST(x AS TEXT),'create',?1,'webhook',?1,?1,'done' FROM nums`,old);
  await run("UPDATE qb_history_feed_events SET state='queued' WHERE event_key='old0'");
  await run("UPDATE qb_history_feed_events SET state='capture' WHERE event_key='old1'");
  await run("UPDATE qb_history_feed_events SET processed_at=? WHERE event_key='old2'",now);
  await feed.pruneHistoryEvents(env,now);
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_events')).n,5);
  await feed.pruneHistoryEvents(env,now);
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_events')).n,3);
  const replay={...notice('old3','Invoice','3'),at:old,operation:'create'};
  const sales=Array.from({length:35},(_,i)=>({...notice('new'+i,'Invoice',String(700+i)),operation:'create'}));
  await db.batch(feed.feedInserts(env,scope,[...sales,replay],'webhook',now));
  await feed.drainHistoryEvents(env,req);
  assert.deepEqual(fixture.observed.map(o=>o.key),['old0','old3']);
  assert.equal((await first("SELECT state FROM qb_history_feed_events WHERE event_key='old1'")).state,'capture');
});

test('a signed relationship received before a usable baseline is replayed in full after the verified capture',async()=>{
  await reset();
  const change={...notice('signed-merge','Customer','71'),operation:'merge',mergedId:'35'};
  await db.batch(feed.feedInserts(env,scope,[change],'webhook',Date.now()));
  fixture.apply=async()=>'retry-after-capture';
  await feed.drainHistoryEvents(env,req);
  await feed.settleHistoryCaptures(env,scope,Date.now());
  assert.equal((await first("SELECT replay_after_capture FROM qb_history_feed_events WHERE event_key='signed-merge'")).replay_after_capture,1);
  await run("UPDATE qb_history_runs SET created_at=?,stage=3 WHERE id='active'",Date.now());
  await feed.settleHistoryCaptures(env,scope,Date.now());
  assert.equal((await first("SELECT state FROM qb_history_feed_events WHERE event_key='signed-merge'")).state,'capture');
  await run("UPDATE qb_history_runs SET stage=4 WHERE id='active'");
  await feed.settleHistoryCaptures(env,scope,Date.now());
  assert.equal((await first("SELECT state FROM qb_history_feed_events WHERE event_key='signed-merge'")).state,'queued');
  fixture.apply=async()=>{};
  await feed.drainHistoryEvents(env,req);
  assert.deepEqual(fixture.observed.map(c=>[c.source,c.key,c.mergedId]),[['webhook','signed-merge','35'],['webhook','signed-merge','35']]);
  assert.equal((await first("SELECT state FROM qb_history_feed_events WHERE event_key='signed-merge'")).state,'done');
});


test('a signed delivery uses local receipt time, preserves retries after pruning, and never crosses a company or generation',async()=>{
  await reset();
  const now=Date.now(), old=now-feed.EVENT_RETENTION-feed.DAY;
  const invoice={...notice('same-delivery'),at:old};
  const signed=async (target,rows,at)=>db.batch([...feed.feedInserts(env,target,rows,'webhook',at),feed.signedHistoryDelivery(env,target,rows,at)]);
  await signed(scope,[invoice,invoice],old+1000);
  await signed(scope,[invoice],old+2000);
  await signed(scope,[invoice],old+1500);
  await signed({realm:'101',generation:'gen'},[notice('other','Customer')],now);
  await signed({realm:'100',generation:'previous'},[notice('previous','Payment')],now);
  let status=await feed.historyFeedStatus(env,'100','gen',now);
  const entity=(type)=>status.checkpoints.find(check=>check.entity===type);
  assert.equal(status.checkpoints.length,6);
  assert.equal(status.pending,1);
  assert.equal(status.lastEventAt,old);
  assert.equal(status.lastSignedReceivedAt,old+2000,'redelivery advances the local receipt clock without a new job');
  assert.equal(entity('Invoice').oldestPendingAt,old+1000,'redelivery keeps the original wait');
  assert.equal(entity('Invoice').oldestPendingAgeMs,now-old-1000);
  assert.equal(entity('Invoice').pendingOverdue,true);
  assert.equal(entity('Customer').lastSignedReceivedAt,null);
  assert.equal(entity('Payment').lastSignedReceivedAt,null);
  assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_health')).n,1);
  await run("UPDATE qb_history_feed_events SET state='done',processed_at=?",old+3000);
  await feed.pruneHistoryEvents(env,now);
  status=await feed.historyFeedStatus(env,'100','gen',now);
  assert.equal(status.pending,0);
  assert.equal(status.oldestPendingAt,null);
  assert.equal(status.lastEventAt,null);
  assert.equal(entity('Invoice').lastSignedReceivedAt,old+2000,'signed receipt survives inbox retention');
  await run('UPDATE qb_history_automation SET enabled=0');
  await signed(scope,[invoice],now);
  status=await feed.historyFeedStatus(env,'100','gen',now);
  assert.equal(entity('Invoice').lastSignedReceivedAt,old+2000);
  assert.equal(entity('Invoice').catchupStatus,'paused');
  assert.equal(status.pending,0);
  await run("UPDATE quickbooks_connections SET generation='replacement'");
  const retired=await feed.historyFeedStatus(env,'100','gen',now), replacement=await feed.historyFeedStatus(env,'100','replacement',now);
  assert.deepEqual(retired.checkpoints,[]);assert.equal(retired.lastSignedReceivedAt,null);
  assert.equal(replacement.checkpoints.length,6);assert.ok(replacement.checkpoints.every(c=>!c.lastSignedReceivedAt));
  await run("UPDATE quickbooks_connections SET generation='gen'");
});

test('a quiet entity shows its successful CDC coverage independently of signed deliveries, failures and full captures',async()=>{
  await reset();
  const now=Date.now(), hour=60*feed.MINUTE;
  await feed.settleHistoryCaptures(env,scope,now);
  const invoice=async at=>(await feed.historyFeedStatus(env,'100','gen',at)).checkpoints.find(check=>check.entity==='Invoice');
  assert.equal((await invoice(now)).catchupStatus,'waiting','a baseline is not a successful catch-up');
  await run('UPDATE qb_history_feed_cursors SET retry_at=?',now+7*feed.DAY);
  await run("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE entity='Invoice'");
  await feed.runHistoryFeed(env,req); // successful, empty provider page
  const success=await invoice(Date.now());
  assert.equal(success.catchupStatus,'current');
  assert.equal(success.lastSignedReceivedAt,null);assert.ok(success.lastCatchupAt>=now);assert.ok(success.lastCatchupThrough>=now);
  assert.equal((await invoice(success.lastCatchupThrough+36*hour-1)).overdue,false);
  assert.equal((await invoice(success.lastCatchupThrough+36*hour)).catchupStatus,'overdue');
  await run("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE entity='Invoice'");
  const retryAt=Date.now()+hour;
  fixture.read=async()=>{throw {status:429,retry:retryAt};};
  await feed.runHistoryFeed(env,req);
  const failed=await invoice(Date.now());
  assert.equal(failed.catchupStatus,'backoff');assert.equal(failed.lastCatchupAt,success.lastCatchupAt);
  assert.equal(failed.lastCatchupThrough,success.lastCatchupThrough);assert.equal(failed.retryAt,retryAt);
  assert.equal((await invoice(retryAt)).catchupStatus,'retry_due','an expired delay does not clear a failed attempt');
  await run("UPDATE qb_history_feed_state SET retry_at=0");
  await run("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE entity='Invoice'");
  fixture.read=async()=>({time:new Date().toISOString(),CDCResponse:[{QueryResponse:[{Invoice:[],totalCount:1000}]}]});
  await feed.runHistoryFeed(env,req);
  assert.equal((await invoice(Date.now())).catchupStatus,'capture');
  await run("UPDATE qb_history_runs SET created_at=? WHERE id='active'",Date.now());
  await feed.settleHistoryCaptures(env,scope,Date.now());
  const baseline=await invoice(Date.now());
  assert.equal(baseline.awaitingCapture,false);assert.equal(baseline.lastCatchupAt,success.lastCatchupAt);
  fixture.read=async()=>({time:new Date().toISOString(),CDCResponse:[{QueryResponse:[{}]}]});
  await feed.runHistoryFeed(env,req);
  const recovered=await invoice(Date.now());
  assert.ok(recovered.lastCatchupAt>success.lastCatchupAt);assert.equal(recovered.catchupStatus,'current');
  assert.equal(recovered.pending,0);assert.equal(recovered.pendingOverdue,false);assert.equal(recovered.lastSignedReceivedAt,null);
});

test('a missing first check becomes overdue after its own observation window; a re-enable starts a new one',async()=>{
  await reset();
  const now=Date.now();
  await run("UPDATE qb_history_feed_watch SET enabled_since=? WHERE realm='100' AND generation='gen'",now-36*60*feed.MINUTE);
  const read=()=>feed.historyFeedStatus(env,'100','gen');
  assert.ok((await read()).checkpoints.every(check=>check.catchupStatus==='overdue'));
  await run('UPDATE qb_history_automation SET enabled=0');
  assert.ok((await read()).checkpoints.every(check=>check.catchupStatus==='paused' && !check.overdue));
  await run('UPDATE qb_history_automation SET enabled=1');
  assert.ok((await read()).checkpoints.every(check=>check.catchupStatus==='waiting' && !check.overdue));
});

test('migration recovers only evidenced legacy timestamps and cannot overwrite newer observations on replay',async()=>{
  await reset();
  const delivered=Date.now()-feed.DAY, occurred=delivered-10000, checked=delivered+60000;
  await db.batch(feed.feedInserts(env,scope,[{...notice('legacy'),at:occurred}],'webhook',delivered));
  await db.batch(feed.feedInserts(env,scope,[notice('polled','Customer')],'cdc',delivered+100));
  await feed.settleHistoryCaptures(env,scope,Date.now());
  await run("UPDATE qb_history_feed_cursors SET through_at=?,last_checked_at=?,retry_at=? WHERE entity='Invoice'",checked-5000,checked,checked+feed.DAY);
  await run("UPDATE qb_history_feed_cursors SET last_checked_at=?,retry_at=?,attempts=1 WHERE entity='Payment'",checked,checked+feed.DAY);
  await db.batch(HISTORY_FEED_HEALTH_SCHEMA.map(sql=>db.prepare(sql)));
  const get=async type=>(await feed.historyFeedStatus(env,'100','gen')).checkpoints.find(row=>row.entity===type);
  assert.equal((await get('Invoice')).lastSignedReceivedAt,delivered);
  assert.equal((await get('Invoice')).lastCatchupAt,checked);assert.equal((await get('Invoice')).lastCatchupThrough,checked-5000);
  assert.equal((await get('Customer')).lastSignedReceivedAt,null);
  assert.equal((await get('Payment')).lastCatchupAt,null);
  await run("UPDATE qb_history_feed_health SET signed_received_at=?,catchup_at=?,catchup_through=? WHERE entity='Invoice'",checked+200,checked+300,checked+225);
  await db.batch(HISTORY_FEED_HEALTH_SCHEMA.map(sql=>db.prepare(sql)));
  const fresh=await get('Invoice');
  assert.equal(fresh.lastSignedReceivedAt,checked+200);assert.equal(fresh.lastCatchupAt,checked+300);assert.equal(fresh.lastCatchupThrough,checked+225);
});

test('the Admin status reads the pending queue and latest event timestamps from scoped indexes',async()=>{
  await reset();
  const prepared=[];
  const recording={DB:{batch:statements=>db.batch(statements),prepare:sql=>({bind:(...args)=>{
    prepared.push({sql,args});return db.prepare(sql).bind(...args);
  }})}};
  await feed.historyFeedStatus(recording,'100','gen');
  const plan=[];
  for(const {sql,args} of prepared){
    const rows=await db.prepare('EXPLAIN QUERY PLAN '+sql).bind(...args).all();
    plan.push(...rows.results.map(row=>row.detail));
  }
  assert.ok(plan.some(detail=>detail.includes('qb_feed_pending_by_entity')),plan.join('\n'));
  assert.ok(plan.some(detail=>detail.includes('qb_feed_received')),plan.join('\n'));
  assert.ok(plan.some(detail=>detail.includes('qb_feed_processed')),plan.join('\n'));
  assert.ok(!plan.some(detail=>detail.startsWith('SCAN qb_history_feed_events')),plan.join('\n'));
});

test('a completed provider read cannot attest coverage after the connection changes in flight',async()=>{
  await reset();
  const now=Date.now();
  await feed.settleHistoryCaptures(env,scope,now);
  await run('UPDATE qb_history_feed_cursors SET retry_at=?',now+feed.DAY);
  await run("UPDATE qb_history_feed_cursors SET retry_at=0 WHERE entity='Invoice'");
  const starting=(await first("SELECT through_at FROM qb_history_feed_cursors WHERE entity='Invoice'")).through_at;
  let notify,finish;
  const reading=new Promise(resolve=>{notify=resolve;});
  fixture.read=()=>new Promise(resolve=>{finish=()=>resolve({time:new Date().toISOString(),CDCResponse:[{QueryResponse:[{}]}]});notify();});
  const polling=feed.runHistoryFeed(env,req);
  await reading;
  try{
    await run("UPDATE quickbooks_connections SET generation='replacement'");
    finish();
    await polling;
    assert.equal((await first('SELECT COUNT(*) AS n FROM qb_history_feed_health WHERE catchup_at>0')).n,0);
    assert.equal((await first("SELECT through_at FROM qb_history_feed_cursors WHERE entity='Invoice'")).through_at,starting);
  }finally{
    await run("UPDATE quickbooks_connections SET generation='gen'");
  }
});
