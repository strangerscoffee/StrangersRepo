import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import vm from 'node:vm';
import {build} from 'esbuild';

const source=(path)=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const bundle=await build({entryPoints:['src/quickbooks/jobs.ts'],bundle:true,format:'esm',platform:'node',write:false,plugins:[{
  name:'stub-invoice-provider',setup(b){
    b.onResolve({filter:/^\.\/(connection|observations|ledger|matchedObservations|settings|paymentReceiptSync|paymentHealth)$/},args=>args.importer.endsWith('/jobs.ts')?
      {path:args.path,namespace:'provider-stubs'}:undefined);
    const modules={
      './connection':`export {activeCompany,companyScope,connection,current} from './src/quickbooks/connection';
        export class ProviderError extends Error {
          constructor(providerStatus,retryAt){super('Synthetic provider retry'); this.providerStatus=providerStatus;this.retryAt=retryAt;this.code='quickbooks_busy';}
        }
        export const configuration=async()=>({config:true});
        export const resourceReader=async(req,env)=>({check:async()=>{},read:env.readChangePage});`,
      './observations':`import {ProviderError} from './connection';
        export const refreshObservation=async(req,env,linked)=>{ env.reads.push(linked.remote_id);
          if(env.rateLimit===linked.remote_id) throw new ProviderError(429,env.retryAt);
          await env.beforeComplete?.(linked.remote_id); };`,
      './ledger':'export const processExport=()=>{};',
      './matchedObservations':'export const observeMatched=()=>{};',
      './settings':'export const settings=()=>({active_environment:"production"});',
      './paymentReceiptSync':'export const runPaymentReceiptSync=async()=>[];',
      './paymentHealth':'export const queuePaymentIntegrityRechecks=async()=>{};',
    };
    b.onLoad({filter:/.*/,namespace:'provider-stubs'},args=>({contents:modules[args.path],resolveDir:process.cwd()}));
    b.onResolve({filter:/^\.\/connection$/,namespace:'provider-stubs'},args=>({path:args.path,namespace:'provider-stubs'}));
  }
}]});
const {processEvents,pruneQuickBooksPaymentEvents,runQuickBooksJobs}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const ddl=source('src/quickbooks/runtimeSchema.ts').match(/CREATE TABLE IF NOT EXISTS quickbooks_(?:events|reconciliation)\([^"]*?\)"/g).map(sql=>sql.slice(0,-1));
  const receiptSync=source('src/quickbooks/paymentReceiptSchema.ts').match(/CREATE TABLE IF NOT EXISTS qb_payment_sync \([^`]+`/)[0].slice(0,-1);
  db.exec([...ddl,receiptSync].join(';')+`; CREATE TABLE quickbooks_connections(environment,realm_id,status,generation,version);
    INSERT INTO quickbooks_connections VALUES('production','1','connected','reviewed',1);
    CREATE TABLE quickbooks_exports(id INTEGER PRIMARY KEY,environment,realm_id,remote_id,state,retry_at DEFAULT 0,created_at DEFAULT 1,lease_until DEFAULT 0);
    INSERT INTO quickbooks_exports(environment,realm_id,remote_id,state) VALUES('production','1','10','linked'),('production','1','20','linked');
    CREATE TABLE wholesale_invoiced_elsewhere(environment,realm_id,remote_id);
    CREATE TABLE quickbooks_matched_observations(environment,realm_id,remote_id,observed_at);`);
  function prepare(sql,args=[]){
    return {bind:(...values)=>prepare(sql,values),async first(){return db.prepare(sql).get(...args)??null;},
      async all(){return {results:db.prepare(sql).all(...args)};},
      async run(){return {meta:db.prepare(sql).run(...args)};}};
  }
  async function batch(statements){
    db.exec('BEGIN');
    try {
      const result=[];
      for(const statement of statements)result.push(await statement.all());
      db.exec('COMMIT');
      return result;
    } catch(error){
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const env={DB:{prepare,batch},realm:{production:'1'},reads:[],rateLimit:'10',retryAt:Date.now()+20*60_000};
  const enqueue=(key,id,created, state='queued')=>db.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at,state)
    VALUES(?,'production','1','Invoice',?,'refresh',1,?,?)`).run(key,id,created,state);
  return {db,env,enqueue};
}

test('payment CDC preserves the last confirmed cursor through incomplete or older pages and then recovers',async t=>{
  const {db,env}=fixture(t),now=Date.now(),checkpoint=new Date(now-15*60_000).toISOString();
  db.prepare(`INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint,last_full_at) VALUES('production','1',?,?)`).run(checkpoint,now);
  const reply=page=>({CDCResponse:[{QueryResponse:[page]}],time:new Date().toISOString()});
  const latest=()=>db.prepare('SELECT checkpoint,retry_at,last_error FROM quickbooks_reconciliation').get();
  for(const malformed of [
    reply({Fault:{Error:[{code:'error'}]}}),
    reply({Invoice:[{Id:'10'},{Id:20}]}),
    reply({Invoice:[{Id:'10'}],maxResults:2}),
    reply({startPosition:1,maxResults:0,totalCount:2}),
    {...reply({}),time:'not dated'},
    {...reply({}),time:new Date(now-16*60_000).toISOString()},
  ]){
    env.readChangePage=async()=>malformed;
    await runQuickBooksJobs(env);
    assert.equal(latest().checkpoint,checkpoint);
    assert.ok(latest().retry_at>Date.now());
    assert.match(latest().last_error,/incomplete response/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quickbooks_events').get().n,0);
    db.exec('UPDATE quickbooks_reconciliation SET retry_at=0,updated_at=0');
  }
  env.readChangePage=async path=>{
    assert.equal(new URL(path,'https://provider.example').searchParams.get('changedSince'),new Date(Date.parse(checkpoint)-120000).toISOString());
    return reply({Invoice:[{Id:'10'}]});
  };
  await runQuickBooksJobs(env);
  assert.ok(latest().checkpoint>checkpoint);
  assert.equal(latest().last_error,'');
  assert.equal(db.prepare("SELECT entity_id FROM quickbooks_events WHERE state='queued'").get().entity_id,'10');
});

test('the documented blank page and explicit empty counts both confirm an unchanged invoice window',async t=>{
  const {db,env}=fixture(t),now=Date.now();
  const row=db.prepare('SELECT checkpoint,last_error FROM quickbooks_reconciliation');
  for(const page of [{},{startPosition:1,maxResults:0,totalCount:0,domain:'QBO',time:new Date(now).toISOString()}]){
    const checkpoint=new Date(now-15*60_000).toISOString();
    db.prepare(`INSERT OR REPLACE INTO quickbooks_reconciliation(environment,realm_id,checkpoint,last_full_at)
      VALUES('production','1',?,?)`).run(checkpoint,now);
    env.readChangePage=async()=>({CDCResponse:[{QueryResponse:[page]}],time:new Date().toISOString()});
    await runQuickBooksJobs(env);
    assert.ok(row.get().checkpoint>checkpoint);
    assert.equal(row.get().last_error,'');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quickbooks_events').get().n,0);
  }
});

test('a late payment poll cannot enqueue page or sweep jobs or change the newer owner’s checkpoint',async t=>{
  const {db,env}=fixture(t),now=Date.now(),checkpoint=new Date(now-15*60_000).toISOString();
  const current=new Date(now-30_000).toISOString();
  db.prepare(`INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint,last_full_at) VALUES('production','1',?,?)`).run(checkpoint,now);
  const row=db.prepare('SELECT checkpoint,lease_owner FROM quickbooks_reconciliation');
  const change=page=>({CDCResponse:[{QueryResponse:[page]}],time:new Date().toISOString()});
  for(const page of [{Invoice:[{Id:'10'}]},{Invoice:[{Id:'10'}],totalCount:2}]){
    // Expire the first lease and install a new owner while the first one is
    // awaiting its provider reply. A legitimate (even capped) reply is stale.
    env.readChangePage=async()=>{
      db.prepare("UPDATE quickbooks_reconciliation SET lease_owner='new-owner',lease_until=?,checkpoint=?").run(now+90000,current);
      return change(page);
    };
    await runQuickBooksJobs(env);
    assert.deepEqual({...row.get()},{checkpoint:current,lease_owner:'new-owner'});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quickbooks_events').get().n,0);
    db.prepare("UPDATE quickbooks_reconciliation SET lease_owner=NULL,lease_until=0,updated_at=0,checkpoint=?").run(checkpoint);
  }
  let expiredOwner;
  env.readChangePage=async()=>{
    expiredOwner=row.get().lease_owner;
    db.prepare('UPDATE quickbooks_reconciliation SET lease_until=?').run(now-1000);
    return change({Invoice:[{Id:'10'}]});
  };
  await runQuickBooksJobs(env);
  assert.deepEqual({...row.get()},{checkpoint,lease_owner:expiredOwner});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM quickbooks_events').get().n,0);
});

test('a second capped QuickBooks change page the same day rechecks omitted linked invoices again',async t=>{
  const {db,env}=fixture(t),now=Date.now(),initial=new Date(now-15*60_000).toISOString();
  db.prepare(`INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint,last_full_at) VALUES('production','1',?,?)`).run(initial,now);
  env.readChangePage=async()=>({CDCResponse:[{QueryResponse:[{Invoice:[{Id:'10'}],totalCount:2}]}],time:new Date().toISOString()});
  env.rateLimit='';
  const req=new Request('https://internal.example');
  const called=()=>db.prepare("SELECT COUNT(*) AS n FROM quickbooks_events WHERE entity_id='20'").get().n;
  for(let sweep=1;sweep<=2;sweep++){
    await runQuickBooksJobs(env);
    assert.equal(called(),sweep);
    await processEvents(req,env,2);
    db.exec('UPDATE quickbooks_reconciliation SET updated_at=0');
  }
  assert.deepEqual(env.reads,['10','20','10','20']);
});

test('fresh invoice notices cannot bypass an earlier 429, but are still processed after its delay',async t=>{
  const {db,env,enqueue}=fixture(t);
  enqueue('first','10',1);
  const req=new Request('https://internal.example');
  await processEvents(req,env,1);
  assert.deepEqual(env.reads,['10']);
  assert.equal(db.prepare("SELECT retry_at FROM quickbooks_events WHERE event_key='first'").get().retry_at,env.retryAt);
  enqueue('fresh','10',2);enqueue('other','20',3);
  await processEvents(req,env,3,['fresh','other']);
  assert.deepEqual(env.reads,['10','20']);
  assert.equal(db.prepare("SELECT attempts FROM quickbooks_events WHERE event_key='fresh'").get().attempts,0);
  env.rateLimit='';
  db.prepare("UPDATE quickbooks_events SET retry_at=0 WHERE event_key='first'").run();
  await processEvents(req,env,3);
  assert.deepEqual(env.reads,['10','20','10','10']);
  assert.equal(db.prepare("SELECT state FROM quickbooks_events WHERE event_key='fresh'").get().state,'done');
});

test('nightly payment event cleanup leaves queued and recent events and deletes bounded old batches',async t=>{
  const {db,env,enqueue}=fixture(t);
  const now=Date.now(),old=now-31*86400000;
  db.exec('BEGIN');
  for(let i=0;i<1002;i++)enqueue('done-'+i,'10',old,'done');
  enqueue('queued','10',old);
  enqueue('recent','10',now-86400000,'done');
  db.exec('COMMIT');
  await pruneQuickBooksPaymentEvents(env,now);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM quickbooks_events").get().total,4);
  await pruneQuickBooksPaymentEvents(env,now);
  assert.deepEqual(db.prepare("SELECT event_key FROM quickbooks_events ORDER BY event_key").all().map(r=>r.event_key),['queued','recent']);
});

test('an in-flight invoice does not lose a newer notification or block another invoice',async t=>{
  const {db,env,enqueue}=fixture(t);
  env.rateLimit='';
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  env.beforeComplete=id=>{if(id==='10' && env.reads.length===1){started.resolve();return finish.promise;}};
  const req=new Request('https://internal.example');
  enqueue('running','10',1);
  const original=processEvents(req,env,1);
  await started.promise;
  try {
    enqueue('new-change','10',2);enqueue('unrelated','20',3);
    await processEvents(req,env,2);
    assert.deepEqual(env.reads,['10','20']);
    assert.equal(db.prepare("SELECT state FROM quickbooks_events WHERE event_key='new-change'").get().state,'queued');
  } finally { finish.resolve();await original; }
  await processEvents(req,env,2);
  assert.deepEqual(env.reads,['10','20','10']);
});

test('Trade invoice cards omit payment instructions for paid invoices, and present both flags for overdue part payment',()=>{
  const src=source('public/wholesale/wholesale.js');
  const context=vm.createContext({escape:String,money:p=>'£'+(p/100).toFixed(2)});
  vm.runInContext(src.match(/^const shortOrder = .*$/m)[0]+'\n'+src.slice(src.indexOf('function customerInvoiceCard'),src.indexOf('async function loadInvoices')),context);
  const invoice={id:1,number:'Test',invoiceDate:'2024-10-01',billTo:{name:'Test wholesale customer'},totals:{netPence:2000,vatPence:0,grossPence:2000},paymentTerms:{label:'30 days'},paymentInstructions:'Synthetic payment instructions'};
  const render=payment=>context.customerInvoiceCard({...invoice,payment},new Set());
  const paid=render({status:'paid',paid:true,outstandingPence:0});
  assert.match(paid,/>Paid</);assert.match(paid,/£0.00 due/);assert.doesNotMatch(paid,/How to pay|Synthetic payment instructions/);
  const remaining=render({status:'part-paid',paid:false,outstandingPence:500,overdue:true});
  assert.match(remaining,/Part paid · Overdue/);assert.match(remaining,/How to pay/);assert.match(remaining,/£5.00/);
});

test('a verified part-paid balance is independently overdue only after its QuickBooks due date',async()=>{
  const observations=await build({entryPoints:['src/quickbooks/observations.ts'],bundle:true,format:'esm',platform:'node',write:false});
  const {withAccounting}=await import('data:text/javascript;base64,'+Buffer.from(observations.outputFiles[0].contents).toString('base64'));
  const fixture={id:1,dueDate:'2025-01-01',payment:{status:'unpaid'}};
  const result={invoice_id:1,export_id:22,cancelled:null,status:'part-paid',outstanding_pence:500,paid_pence:1500};
  const env={DB:{prepare:()=>({bind:()=>({all:async()=>({results:[result]})})})}};
  result.due_date='2025-01-02';
  const [past]=await withAccounting(env,[fixture],true);
  assert.equal(past.payment.status,'part-paid');
  assert.equal(past.payment.overdue,true);
  result.due_date='2099-01-02';
  const [future]=await withAccounting(env,[fixture],true);
  assert.equal(future.payment.status,'part-paid');
  assert.equal(future.payment.overdue,false);
  assert.equal(future.payment.outstandingPence,500);
  result.export_id=null;
  const [unlinked]=await withAccounting(env,[fixture],true);
  assert.deepEqual(unlinked.payment,fixture.payment,'without a linked export the local invoice remains authoritative');
});

test('each scheduled run reads a batch of changed invoices and stops early when QuickBooks says slow down',async t=>{
  const {db,env,enqueue}=fixture(t);
  // Missed-event recovery is up to date, so the run goes straight to the queued reads.
  db.prepare(`INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint,last_full_at,updated_at) VALUES('production','1',?,?,?)`)
    .run(new Date().toISOString(),Date.now(),Date.now());
  env.rateLimit='';
  for(let n=0;n<30;n++){
    db.prepare("INSERT INTO quickbooks_exports(environment,realm_id,remote_id,state) VALUES('production','1',?,'linked')").run(String(100+n));
    enqueue('payment:'+n,String(100+n),n+1);
  }
  await runQuickBooksJobs(env);
  assert.equal(env.reads.length,25,'one run reads 25 invoices, not three');
  assert.deepEqual(env.reads.slice(0,3),['100','101','102'],'oldest first');
  env.rateLimit='126';
  await runQuickBooksJobs(env);
  assert.deepEqual(env.reads.slice(25),['125','126'],'a 429 ends the run');
  const left=db.prepare("SELECT entity_id FROM quickbooks_events WHERE state='queued' ORDER BY created_at").all().map(r=>r.entity_id);
  assert.deepEqual(left,['126','127','128','129']);
});
