import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import vm from 'node:vm';
import {build} from 'esbuild';

const source=(path)=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const bundle=await build({entryPoints:['src/quickbooks/jobs.ts'],bundle:true,format:'esm',platform:'node',write:false,plugins:[{
  name:'stub-invoice-provider',setup(b){
    b.onResolve({filter:/^\.\/(connection|observations|ledger|matchedObservations|settings)$/},args=>args.importer.endsWith('/jobs.ts')?
      {path:args.path,namespace:'provider-stubs'}:undefined);
    const modules={
      './connection':`export const connection=(env,environment)=>({status:'connected',realm_id:env.realm[environment]});
        export class ProviderError extends Error {
          constructor(providerStatus,retryAt){super('Synthetic provider retry'); this.providerStatus=providerStatus;this.retryAt=retryAt;this.code='quickbooks_busy';}
        }
        export const configuration=()=>{}, resourceReader=()=>{};`,
      './observations':`import {ProviderError} from './connection';
        export const refreshObservation=async(req,env,linked)=>{ env.reads.push(linked.remote_id);
          if(env.rateLimit===linked.remote_id) throw new ProviderError(429,env.retryAt);
          await env.beforeComplete?.(linked.remote_id); };`,
      './ledger':'export const processExport=()=>{};',
      './matchedObservations':'export const observeMatched=()=>{};',
      './settings':'export const settings=()=>({});',
    };
    b.onLoad({filter:/.*/,namespace:'provider-stubs'},args=>({contents:modules[args.path],resolveDir:process.cwd()}));
    b.onResolve({filter:/^\.\/connection$/,namespace:'provider-stubs'},args=>({path:args.path,namespace:'provider-stubs'}));
  }
}]});
const {processEvents,pruneQuickBooksPaymentEvents}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const ddl=source('src/quickbooks/runtimeSchema.ts').match(/CREATE TABLE IF NOT EXISTS quickbooks_events\([^"]*?\)"/)[0].slice(0,-1);
  db.exec(ddl+`; CREATE TABLE quickbooks_connections(environment,realm_id,status);
    INSERT INTO quickbooks_connections VALUES('production','1','connected');
    CREATE TABLE quickbooks_exports(environment,realm_id,remote_id,state);
    INSERT INTO quickbooks_exports VALUES('production','1','10','linked'),('production','1','20','linked');`);
  function prepare(sql,args=[]){
    return {bind:(...values)=>prepare(sql,values),async first(){return db.prepare(sql).get(...args)??null;},
      async run(){return {meta:db.prepare(sql).run(...args)};}};
  }
  const env={DB:{prepare},realm:{production:'1'},reads:[],rateLimit:'10',retryAt:Date.now()+20*60_000};
  const enqueue=(key,id,created, state='queued')=>db.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at,state)
    VALUES(?,'production','1','Invoice',?,'refresh',1,?,?)`).run(key,id,created,state);
  return {db,env,enqueue};
}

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
  vm.runInContext(src.slice(src.indexOf('function customerInvoiceCard'),src.indexOf('async function loadInvoices')),context);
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
  const result={invoice_id:1,status:'part-paid',outstanding_pence:500,paid_pence:1500};
  const env={DB:{prepare:()=>({bind:()=>({all:async()=>({results:[result]})})})}};
  result.due_date='2025-01-02';
  const [past]=await withAccounting(env,[fixture],true);
  assert.equal(past.payment.status,'part-paid');
  assert.equal(past.payment.overdue,true);
  result.due_date='2099-01-02';
  const [future]=await withAccounting(env,[fixture],true);
  assert.equal(future.payment.status,'part-paid');
  assert.equal(future.payment.overdue,false);
});
