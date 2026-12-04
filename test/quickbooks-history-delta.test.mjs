import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { HISTORY_REPORT_REFRESH_SCHEMA } from '../src/quickbooks/historyReportRefreshSchema.ts';
import { HISTORY_REPORT_SCHEMA } from '../src/quickbooks/historyReportSchema.ts';
import { HISTORY_SCHEMA } from '../src/quickbooks/historySchema.ts';
import { HISTORY_DELTA_SCHEMA } from '../src/quickbooks/historyDeltaSchema.ts';
import { HISTORY_FEED_SCHEMA } from '../src/quickbooks/historyFeedSchema.ts';

const load = async entry => {
  const out = await build({entryPoints:[entry],bundle:true,preserveSymlinks:true,platform:'node',format:'esm',write:false});
  return import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
};
const comparison=await load('src/quickbooks/historyDeltaCompare.ts');
const observations=await load('src/quickbooks/historyDeltaObservations.ts');
const feed=await load('src/quickbooks/historyFeedStore.ts');
const scheduler=await load('src/quickbooks/historyDelta.ts');
const directory=await load('src/quickbooks/historyDirectory.ts');
const dayMs=86400000;
const forms=['Customer','Invoice','Payment','CreditMemo','SalesReceipt','RefundReceipt'];
function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  const dbCost={queries:0};
  const statement=(sql,args=[])=>{
    const call=method=>{dbCost.queries++;return sqlite.prepare(sql)[method](...args);};
    return {bind:(...args)=>statement(sql,args),all:async()=>({results:call('all')}),first:async()=>call('get')??null,
      async run(){return /^\s*SELECT|\bRETURNING\b/i.test(sql)?{results:call('all')}:{meta:call('run')};}};
  };
  const env={DB:{prepare:statement,async batch(stmts){
    if(env.DB.beforeBatch){const before=env.DB.beforeBatch;delete env.DB.beforeBatch;await before();}
    sqlite.exec('BEGIN');
    try{const results=[];for(const stmt of stmts)results.push(await stmt.run());sqlite.exec('COMMIT');return results;}
    catch(error){sqlite.exec('ROLLBACK');throw error;}
  }}};
  for(const sql of [...HISTORY_SCHEMA,...HISTORY_DELTA_SCHEMA,...HISTORY_FEED_SCHEMA,...HISTORY_REPORT_SCHEMA,...HISTORY_REPORT_REFRESH_SCHEMA])sqlite.exec(sql);
  sqlite.exec(`CREATE TABLE quickbooks_connections(environment TEXT,status TEXT,country TEXT,currency TEXT,realm_id TEXT,generation TEXT,version INTEGER);
    CREATE TABLE quickbooks_environment_mappings(environment TEXT,realm_id TEXT,version INTEGER);
    CREATE TABLE qb_history_automation(id INTEGER,enabled INTEGER,realm TEXT,generation TEXT,from_day TEXT,version INTEGER DEFAULT 1);
    CREATE TABLE qb_history_directory(run_id TEXT PRIMARY KEY,complete INTEGER,captured_at INTEGER);
    CREATE TABLE qb_history_identities(run_id TEXT,remote_id TEXT,display_name TEXT,company_name TEXT,qualified_name TEXT,email TEXT,child INTEGER,eligible INTEGER, PRIMARY KEY(run_id,remote_id));
    INSERT INTO quickbooks_connections VALUES('production','connected','GB','GBP','123','g',1);
    INSERT INTO qb_history_automation VALUES(1,1,'123','g','2024-01-01',1);
    INSERT INTO qb_history_feed_state(realm,generation) VALUES('123','g');`);
  function publish(id,at,docs=[['Invoice','99','1',1000,1200,1200,'wholesale-1']]){
    sqlite.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,stage,published_at)
      VALUES(?,'123','g',1,0,'2024-01-01','2099-12-04',?,'published',4,?)`).run(id,at,at+1000);
    sqlite.prepare('INSERT INTO qb_history_directory VALUES(?,1,?)').run(id,at);
    for(const [type,remote,owner,net,gross,balance,local] of docs)sqlite.prepare(`INSERT INTO qb_history_docs VALUES(?,?,?,'2025-01-01',?,'R-1',?,?,?,'','[]',?)`)
      .run(id,type,remote,owner,net,gross,balance,local);
    sqlite.prepare("UPDATE qb_history_settings SET active_run=? WHERE id=1").run(id);
    for(const entity of forms)sqlite.prepare(`INSERT INTO qb_history_feed_cursors(realm,generation,entity,through_at,last_checked_at)
      VALUES('123','g',?,?,?) ON CONFLICT(realm,generation,entity) DO UPDATE SET through_at=excluded.through_at,last_checked_at=excluded.last_checked_at`)
      .run(entity,at,at);
  }
  const status=()=>comparison.historyDeltaStatus(env,'123','g');
  return {sqlite,env,publish,status,dbCost};
}
test('shadow compares every typed ID, amount, balance and owner; it requires one continuously covered UK calendar month',async t=>{
  const {env,sqlite,publish,status}=fixture(t);
  const start=Date.parse('2026-10-01T00:10:00Z');
  t.mock.timers.enable({apis:['Date'],now:start});
  assert.equal(new Date(comparison.eligibleMonthEnd(start)).toISOString(),'2026-12-01T00:00:00.000Z');
  assert.equal(new Date(comparison.eligibleMonthEnd(Date.parse('2026-09-30T23:00:00Z'))).toISOString(),'2026-11-01T00:00:00.000Z');
  const data=[['Invoice','99','1',1000,1200,1200,'wholesale-1'],['CreditMemo','99','1',-200,-240,null,'wholesale-1']];
  for(let i=0;i<65;i++){
    const at=start+i*dayMs;
    t.mock.timers.setTime(at+2000);
    publish('run-'+i,at,data);
    await comparison.reconcileHistoryDelta(env);
  }
  const s=await status();
  assert.equal(s.phase,'verified');
  assert.equal(s.checked,2);
  assert.equal(s.different,0);
  assert.equal(await comparison.verifiedHistoryDeltaRun(env),'run-64');
  sqlite.exec("UPDATE qb_history_feed_cursors SET capture_after=1 WHERE entity='CreditMemo'");
  assert.equal(await comparison.verifiedHistoryDeltaRun(env),null,'a CDC gap prevents promotion');
  sqlite.exec("UPDATE qb_history_feed_cursors SET capture_after=0");
  const bumped=data.map(row=>[...row]);bumped[0][5]=0;bumped[1][6]='different-wholesale';
  publish('correction',start+65*dayMs,bumped);await comparison.reconcileHistoryDelta(env);
  assert.equal((await status()).different,2);
  assert.equal((await status()).pending,1,'independent evidence must resolve the amount or balance mismatch');
  assert.equal(await comparison.verifiedHistoryDeltaRun(env),null);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE entity='Invoice'").get().n,1);
});
test('a lagging complete capture cannot overwrite verified customer reassignment or release its privacy hold',async t=>{
  const {env,sqlite,publish,status}=fixture(t);
  const at=Date.now()-4*dayMs;
  publish('original',at);await comparison.reconcileHistoryDelta(env);
  const run=await comparison.activeDeltaCapture(env);
  sqlite.exec(`INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at,lease_owner,lease_until)
    VALUES('123','g','event','Invoice','99','update',1,'webhook',1,'lease',9999999999999)`);
  const change={realm:'123',generation:'g',key:'event',lease:'lease'};
  const target=await comparison.documentProjection({id:'99',day:'2025-01-01',customerRef:'2',number:'R-1',
    net:1000,gross:1200,balance:1200,issue:'',lines:[]},'');
  const proof=(p,time,seq)=>({projection:{...p},proof:p,sourceAt:time,providerAt:time,providerSeq:seq,unavailable:false,voided:false,confirmedMissing:false});
  const guard=observations.feedGuard(run,change);
  await observations.saveObservation(env,run,'Invoice',proof(target,at+1000,3),guard,at+1000);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_holds').get().n,1);
  assert.equal(sqlite.prepare("SELECT customer_ref FROM qb_history_docs WHERE run_id='original'").get().customer_ref,'1');
  for(let i=1;i<=2;i++){
    publish('stale-'+i,at+i*dayMs);await comparison.reconcileHistoryDelta(env);
    assert.equal((await status()).different,1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_holds').get().n,1);
    assert.equal(sqlite.prepare('SELECT customer_ref,pending FROM qb_history_delta_mirror').get().customer_ref,'2');
  }
  publish('caught-up',at+3*dayMs,[['Invoice','99','2',1000,1200,1200,'wholesale-2']]);
  await comparison.reconcileHistoryDelta(env);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_holds').get().n,0);
  assert.equal(sqlite.prepare('SELECT owner FROM qb_history_delta_mirror').get().owner,'wholesale-2');
  const acceptedAt=at+1000;
  const original=await comparison.documentProjection({id:'99',day:'2025-01-01',customerRef:'1',number:'R-1',
    net:1000,gross:1200,balance:1200,issue:'',lines:[]},'wholesale-1');
  const confirmed=await comparison.activeDeltaCapture(env);
  const confirmedGuard=observations.feedGuard(confirmed,change);
  await observations.saveObservation(env,confirmed,'Invoice',proof(original,acceptedAt-100,2),confirmedGuard,at+3*dayMs+100);
  assert.equal(sqlite.prepare('SELECT provider_ref FROM qb_history_delta_mirror').get().provider_ref,'2','a late point read cannot regress an accepted version');
  publish('replayed-old',at+3*dayMs+1000);await comparison.reconcileHistoryDelta(env);
  assert.deepEqual({...sqlite.prepare('SELECT provider_ref,provider_at FROM qb_history_delta_mirror').get()},
    {provider_ref:'2',provider_at:acceptedAt});
  const replay=await comparison.activeDeltaCapture(env),replayGuard=observations.feedGuard(replay,change);
  await observations.saveObservation(env,replay,'Invoice',proof(original,acceptedAt,3),replayGuard,at+3*dayMs+2000);
  assert.equal(sqlite.prepare('SELECT provider_conflict FROM qb_history_delta_mirror').get().provider_conflict,1,'equal versions with different facts are withheld');
  await observations.saveObservation(env,replay,'Invoice',proof(original,at+3*dayMs+3000,4),replayGuard,at+3*dayMs+4000);
  publish('legitimate-return',at+3*dayMs+5000);await comparison.reconcileHistoryDelta(env);
  assert.deepEqual({...sqlite.prepare('SELECT provider_ref,provider_conflict,owner FROM qb_history_delta_mirror').get()},
    {provider_ref:'1',provider_conflict:0,owner:'wholesale-1'});
  sqlite.exec('UPDATE qb_history_automation SET version=version+1');
  await assert.rejects(observations.saveObservation(env,replay,'Invoice',proof(original,Date.now(),6),replayGuard,Date.now()));
  assert.equal(await comparison.verifiedHistoryDeltaRun(env),null);
  sqlite.exec("UPDATE quickbooks_connections SET generation='different'");
  await assert.rejects(observations.saveObservation(env,run,'Invoice',proof(target,Date.now(),7),guard,Date.now()));
  assert.equal((await status()).phase,'waiting');
});

test('large captures resume at their stable cursor, including a change on the last page',async t=>{
  const {env,sqlite,publish,status,dbCost}=fixture(t);
  const docs=Array.from({length:1603},(_,i)=>['Invoice',String(10000+i),'1',1000,1200,1200,'wholesale-1']);
  const now=Date.now();
  publish('large',now-2*dayMs,docs);
  dbCost.queries=0;await scheduler.runHistoryComparison(env,40);
  assert.ok(dbCost.queries<=34,'a scheduled stage leaves budget for the rest of a free Worker invocation');
  assert.notEqual(sqlite.prepare('SELECT complete_run FROM qb_history_delta_state').get().complete_run,'large');
  for(let i=0;i<4;i++)await comparison.reconcileHistoryDelta(env);
  assert.equal((await status()).checked,1603);
  docs[1602][5]=0;
  publish('large-late-change',now-dayMs,docs);
  for(let i=0;i<4;i++)await comparison.reconcileHistoryDelta(env);
  assert.equal((await status()).different,1);
  assert.deepEqual({...sqlite.prepare('SELECT remote_id,reason FROM qb_history_delta_differences').get()},{remote_id:'11602',reason:'source-values'});
});
test('a point read between the comparison select and batch keeps its newer private evidence',async t=>{
  const {env,sqlite,publish}=fixture(t);
  const now=Date.now();
  publish('original',now-2*dayMs);await comparison.reconcileHistoryDelta(env);
  publish('new',now-dayMs);
  const run=await comparison.activeDeltaCapture(env);
  sqlite.exec(`INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at,lease_owner,lease_until)
    VALUES('123','g','event','Invoice','99','update',1,'webhook',1,'lease',9999999999999)`);
  const guard=observations.feedGuard(run,{key:'event',lease:'lease'});
  const projection=await comparison.documentProjection({id:'99',day:'2025-01-01',customerRef:'2',number:'R-1',
    net:1000,gross:1200,balance:0,issue:'',lines:[]},'');
  env.DB.beforeBatch=async()=>observations.saveObservation(env,run,'Invoice',
    {projection,proof:projection,sourceAt:now,providerAt:now,providerSeq:4,unavailable:false,voided:false,confirmedMissing:false},guard,now);
  await comparison.reconcileHistoryDelta(env);
  assert.deepEqual({...sqlite.prepare('SELECT provider_ref,customer_ref,pending FROM qb_history_delta_mirror').get()},
    {provider_ref:'2',customer_ref:'2',pending:1});
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_holds').get().n,1);
});

test('invalid void totals and confirmed tombstones suppress a stale sale across later publications',async t=>{
  const {env,sqlite,publish}=fixture(t);
  const now=Date.now(),before=now-3*dayMs;
  const read=async()=>{throw new Error('explicit currency requires no extra reads');};
  publish('before',before);await comparison.reconcileHistoryDelta(env);
  const run=await comparison.activeDeltaCapture(env);
  sqlite.exec(`INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at,lease_owner,lease_until)
    VALUES('123','g','event','Invoice','99','update',1,'webhook',1,'lease',9999999999999)`);
  const notice={key:'event',lease:'lease'};
  const guard=observations.feedGuard(run,notice);
  const doc={Id:'99',TxnDate:'2025-01-01',CustomerRef:{value:'1'},DocNumber:'R-1',CurrencyRef:{value:'GBP'},
    TotalAmt:12,Balance:12,TxnStatus:'Voided',TxnTaxDetail:{TotalTax:2},MetaData:{LastUpdatedTime:new Date(before+1000).toISOString()},SyncToken:'4'};
  const suspect=await observations.observeSource(read,run,'Invoice','99',doc,before+2000);
  assert.equal(suspect.voided,true);
  await observations.saveObservation(env,run,'Invoice',suspect,guard,before+2000);
  assert.equal(sqlite.prepare('SELECT provider_void FROM qb_history_delta_mirror').get().provider_void,1);
  const missing=await observations.observeSource(read,run,'Invoice','99',null,before+3000);
  await observations.saveObservation(env,run,'Invoice',missing,guard,before+3000);
  publish('removed',before+dayMs,[]);await comparison.reconcileHistoryDelta(env);
  assert.deepEqual({...sqlite.prepare('SELECT provider_present,provider_at,pending FROM qb_history_delta_mirror').get()},
    {provider_present:0,provider_at:before+3000,pending:0});
  publish('stale-inventory',before+2*dayMs);await comparison.reconcileHistoryDelta(env);
  assert.equal(sqlite.prepare('SELECT provider_present FROM qb_history_delta_mirror').get().provider_present,0);
  const current=await comparison.activeDeltaCapture(env),currentGuard=observations.feedGuard(current,notice);
  const late=await observations.observeSource(read,current,'Invoice','99',doc,now);
  await observations.saveObservation(env,current,'Invoice',late,currentGuard,now);
  assert.equal(sqlite.prepare('SELECT provider_present FROM qb_history_delta_mirror').get().provider_present,0);
});

test('a signed merge is quarantined at intake and deduplicated across notification IDs, startup, and connection changes',async t=>{
  const {env,publish,sqlite,status}=fixture(t);
  const now=Date.now(),old=now-2*dayMs,occurred=old+dayMs;
  const sales=[['SalesReceipt','30','5',1000,1200,null,'acorn'],['Invoice','30','6',200,240,240,'juniper']];
  publish('original',old,sales);
  sqlite.prepare("INSERT INTO qb_history_identities VALUES('original',?,'Business','','','',0,1)").run('5');
  const scope={realm:'123',generation:'g'};
  const notice={key:'signed-merge',entity:'Customer',entityId:'6',operation:'merge',mergedId:'5',at:occurred};
  const plain={...notice,operation:'update',mergedId:undefined};
  assert.equal(feed.feedInserts(env,scope,[plain],'webhook',now).length,1,'ordinary events have only the inbox write');
  assert.equal(feed.feedInserts(env,scope,[notice],'cdc',now).length,1,'CDC can never introduce a merge pair');
  const intake=()=>env.DB.batch(feed.feedInserts(env,scope,[notice],'webhook',now));
  await intake();
  assert.deepEqual({...sqlite.prepare('SELECT event_key,source_id,survivor_id,source_run,source_child,state,event_at FROM qb_history_delta_merges').get()},
    {event_key:'signed-merge',source_id:'5',survivor_id:'6',source_run:'original',source_child:0,state:'observed',event_at:occurred});
  assert.deepEqual({...sqlite.prepare('SELECT entity,remote_id FROM qb_history_delta_merge_docs').get()},{entity:'SalesReceipt',remote_id:'30'});
  assert.equal(sqlite.prepare("SELECT first_seen FROM qb_history_delta_associations WHERE entity='Invoice' AND customer_ref='6'").get().first_seen,old+1000);
  await comparison.reconcileHistoryDelta(env);
  assert.equal((await status()).mergeCases,1);assert.equal((await status()).mergeDocuments,1);
  await env.DB.batch(feed.feedInserts(env,scope,[{...notice,key:'duplicate-id'}],'webhook',now+1));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_merges').get().n,1);
  assert.equal(sqlite.prepare('SELECT source_run FROM qb_history_delta_merges').get().source_run,'original');
  const moved=[['SalesReceipt','30','6',1000,1200,null,'juniper'],sales[1],['Invoice','42','6',100,120,120,'juniper']];
  publish('after',now,moved);await comparison.reconcileHistoryDelta(env);
  const provenance=sqlite.prepare("SELECT first_seen FROM qb_history_delta_associations WHERE entity='Invoice' AND remote_id=? AND customer_ref='6'");
  assert.ok(provenance.get('30').first_seen<occurred,'existing typed survivor sale has distinct, pre-merge evidence');
  assert.ok(provenance.get('42').first_seen>occurred,'newly surfaced old sale does not qualify for automatic grandfathering');
  await env.DB.batch(feed.feedInserts(env,scope,[{...notice,entityId:'9'}],'webhook',now+1));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_merges').get().n,1,'a repeated signed delivery ID cannot change the logical pair');
  sqlite.exec('UPDATE qb_history_automation SET enabled=0');
  await env.DB.batch(feed.feedInserts(env,scope,[{...notice,key:'off',entityId:'7'}],'webhook',now+2));
  sqlite.exec("UPDATE qb_history_automation SET enabled=1; UPDATE quickbooks_connections SET generation='new'");
  await env.DB.batch(feed.feedInserts(env,scope,[{...notice,key:'reconnected',entityId:'8'}],'webhook',now+3));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM qb_history_delta_merges').get().n,1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM qb_history_feed_events WHERE source='webhook'").get().n,2);
});

test('malformed or ambiguous QuickBooks branch metadata cannot establish a root customer identity',()=>{
  const base={Id:'5',DisplayName:'Customer',Active:true,CurrencyRef:{value:'GBP'}};
  assert.equal(directory.historyIdentity(base).eligible,1);
  for(const shape of [{Job:'true'},{Job:'no'},{ParentRef:{}},{ParentRef:{value:'5'}},{Job:true},{FullyQualifiedName:'Parent:'}]){
    const result=directory.historyIdentity({...base,...shape});
    assert.equal(result.eligible,0);assert.equal(result.child,1);
  }
  const branch=directory.historyIdentity({...base,ParentRef:{value:'7'},FullyQualifiedName:'Parent:Norwich'});
  assert.equal(branch.eligible,1);assert.equal(branch.child,1);
});

test('re-enabling after UK month start cannot claim the previous configuration’s earlier publication as fresh coverage',async t=>{
  const {env,publish,sqlite,status}=fixture(t);
  const midnight=Date.parse('2026-04-30T23:00:00Z'),enabled=midnight+20*60_000;
  t.mock.timers.enable({apis:['Date'],now:midnight});
  publish('old-config',midnight-60000);await comparison.reconcileHistoryDelta(env);
  assert.equal((await status()).eligibleAt,Date.parse('2026-05-31T23:00:00Z'));
  t.mock.timers.setTime(enabled);
  sqlite.exec("UPDATE qb_history_automation SET version=3");
  await comparison.reconcileHistoryDelta(env);
  const restarted=await status();
  assert.equal(restarted.cleanFrom,enabled);assert.equal(restarted.baselineAt,enabled);
  assert.equal(restarted.eligibleAt,Date.parse('2026-06-30T23:00:00Z'),'May already started before the new configuration');
  assert.equal(await comparison.verifiedHistoryDeltaRun(env),null);
});
