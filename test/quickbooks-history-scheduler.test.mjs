import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { build } from 'esbuild';
import { HISTORY_SCHEDULER_SCHEMA } from '../src/quickbooks/historySchedulerSchema.ts';
import { quarterHourJobs, scheduledJob } from '../src/scheduledJobs.ts';

test('the deployed cron gives QuickBooks its own invocation and retains the original operations schedule', () => {
  const source = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', source);
  assert.ifError(error);
  assert.ok(config.triggers.crons.includes(quarterHourJobs));
  const configuredMinutes = quarterHourJobs.split(' ')[0].split(',').map(Number);
  const jobs = configuredMinutes.map(minute => scheduledJob(quarterHourJobs, Date.UTC(2026, 6, 1, 23, minute)));
  assert.deepEqual(configuredMinutes.filter((_, i) => jobs[i] === '*/15 * * * *'), [0, 15, 30, 45]);
  assert.deepEqual(configuredMinutes.filter((_, i) => jobs[i] === 'quickbooks-history'), [2, 17, 32, 47]);
  assert.equal(scheduledJob('*/15 * * * *', Date.now()), '*/15 * * * *');
  for (const cron of config.triggers.crons.filter(value => value !== quarterHourJobs)) assert.equal(scheduledJob(cron, Date.now()), cron);
});

// This fixture counts real scheduler SQL executions, and records which independently
// bounded job received a wake. The individual job suites exercise their real D1 work.
const stubs={
  historyFeed:`export const historyFeedStatus=()=>{};export const runHistoryFeed=e=>e.work('feed');`,
  historyDelta:`export const historyDeltaStatus=()=>{},requestHistoryPeriodRecheck=()=>{};
    export const runHistoryComparison=(e,max)=>e.work('comparison',max),runHistoryFollowup=(e,k)=>e.work(k),verifiedHistoryDeltaRun=()=> 'capture';`,
  historyReports:`export const historyReportStatus=()=>{},historyReportsVerifiedForRun=()=>true,runHistoryReports=e=>e.work('reports');`,
  historyAliases:`export const historyAliasCount=()=>0,discoverInvoiceAliases=e=>e.work('aliases');`,
};
const bundle=await build({entryPoints:['src/quickbooks/historyReliability.ts'],bundle:true,platform:'node',format:'esm',write:false,
  plugins:[{name:'record-history-jobs',setup(b){
    b.onResolve({filter:/^\.\/history(?:Feed|Delta|Reports|Aliases)$/},args=>args.importer.endsWith('historyReliability.ts')?
      {path:args.path.slice(2),namespace:'history-task'}:undefined);
    b.onLoad({filter:/.*/,namespace:'history-task'},args=>({contents:stubs[args.path]}));
  }}]});
const {runHistoryReliability,runQueuedHistoryStage}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const quarter=900000,origin=2000000;
function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE quickbooks_connections(environment TEXT,status TEXT,country TEXT,currency TEXT,realm_id TEXT,generation TEXT,version INTEGER);
    CREATE TABLE quickbooks_environment_mappings(environment TEXT,realm_id TEXT,version INTEGER);
    CREATE TABLE qb_history_link_versions(realm TEXT,generation TEXT,version INTEGER);
    CREATE TABLE qb_history_automation(id INTEGER,enabled INTEGER,realm TEXT,generation TEXT,version INTEGER);
    INSERT INTO quickbooks_connections VALUES('production','connected','GB','GBP','120','generation-a',2);
    INSERT INTO qb_history_automation VALUES(1,1,'120','generation-a',1);`);
  for(const sql of HISTORY_SCHEDULER_SCHEMA)db.exec(sql);
  const calls=[],cost={bindings:0};
  const statement=(sql,args=[])=>({bind:(...values)=>statement(sql,values),
    async first(){cost.bindings++;return db.prepare(sql).get(...args)??null;},
    async run(){cost.bindings++;return {meta:db.prepare(sql).run(...args)};}});
  const env={DB:{prepare:statement},async work(...args){calls.push(args);}};
  const tick=n=>runHistoryReliability(env,(origin+n)*quarter);
  return {db,calls,cost,env,tick};
}

test('the optional-queue fallback persists one bounded job per quarter and fairly rotates each follow-up',async t=>{
  const {db,calls,cost,tick}=fixture(t);
  db.exec('UPDATE qb_history_automation SET enabled=0');await tick(0);
  assert.equal(cost.bindings,1,'the off switch performs only one read');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM qb_history_scheduler').get().n,0);
  db.exec('UPDATE qb_history_automation SET enabled=1');
  for(let i=0;i<12;i++){
    const before=cost.bindings;await tick(i);
    assert.equal(cost.bindings-before,4,'scope, persisted slot, work lease, acknowledgement');
    await Promise.all([tick(i),tick(i-1)]);
  }
  assert.deepEqual(calls,[['feed'],['comparison',4],['reports'],['merge'],['feed'],['comparison',4],['reports'],['period'],
    ['feed'],['comparison',4],['reports'],['aliases']]);
  assert.equal(db.prepare("SELECT sequence FROM qb_history_scheduler_stages WHERE stage='followup'").get().sequence,2);
});

test('queue handoff sends four independent jobs; races, duplicate deliveries, gaps and old companies cannot repeat work',async t=>{
  const {db,calls,cost,env,tick}=fixture(t),batches=[];
  env.QUICKBOOKS_QUEUE={async sendBatch(body){batches.push(body.map(entry=>entry.body.history));}};
  await Promise.all([tick(0),tick(0)]);
  assert.equal(batches.length,1);assert.deepEqual(calls,[]);
  assert.deepEqual(batches[0].map(s=>s.stage),['feed','comparison','reports','followup']);
  const [feed,comparison,reports]=batches[0];
  let finish;env.work=async(...args)=>{calls.push(args);if(args[0]==='feed')await new Promise(resolve=>{finish=resolve;});};
  const running=runQueuedHistoryStage(env,feed);
  for(let i=0;!finish&&i<100;i++)await new Promise(r=>setTimeout(r,1));
  assert.ok(finish,'the issued job acquired its lease');
  await runQueuedHistoryStage(env,feed);finish();await running;
  await runQueuedHistoryStage(env,feed);
  assert.deepEqual(calls,[['feed']]);
  const before=cost.bindings;await runQueuedHistoryStage(env,comparison);
  assert.equal(cost.bindings-before,2,'a queued job adds just its indexed claim and acknowledgement');
  await tick(3);
  await runQueuedHistoryStage(env,{...reports,slot:reports.slot+2});
  await runQueuedHistoryStage(env,{...reports,slot:reports.slot+4});
  await runQueuedHistoryStage(env,{...reports,generation:'other'});
  await runQueuedHistoryStage(env,{...reports,stage:'unknown'});
  await runQueuedHistoryStage(env,{...reports,realm:'125'});
  await runQueuedHistoryStage(env,undefined);
  assert.deepEqual(calls,[['feed'],['comparison',4]]);
  await runQueuedHistoryStage(env,reports);assert.equal(calls.at(-1)[0],'reports','a recently issued delayed slot remains usable');
  db.exec('UPDATE qb_history_automation SET version=2');
  await runQueuedHistoryStage(env,batches[1][3]);assert.equal(calls.length,3);
  await tick(6);assert.equal(batches[2][0].automationVersion,2);
  db.exec('UPDATE qb_history_automation SET enabled=0');
  await runQueuedHistoryStage(env,batches[2][0]);assert.equal(calls.length,3);
});

test('an ambiguous queue acknowledgement executes at most one inline job, and a failed delivery retries its original work',async t=>{
  const {calls,env,tick}=fixture(t),batches=[];
  env.QUICKBOOKS_QUEUE={async sendBatch(body){batches.push(body.map(e=>e.body.history));throw new Error('queue interrupted');}};
  await tick(0);await tick(0);assert.deepEqual(calls,[['feed']]);
  await runQueuedHistoryStage(env,batches[0][0]);assert.deepEqual(calls,[['feed']]);
  let failing=true;env.work=async(...args)=>{calls.push(args);if(failing)throw new Error('private provider details');};
  await assert.rejects(runQueuedHistoryStage(env,batches[0][3]),/^Error: QuickBooks history followup check could not finish \(unexpected\)\.$/);
  failing=false;await runQueuedHistoryStage(env,batches[0][3]);await runQueuedHistoryStage(env,batches[0][3]);
  assert.deepEqual(calls,[['feed'],['merge'],['merge']]);
  await tick(1);assert.equal(calls.at(-1)[0],'comparison');
  await tick(7);await runQueuedHistoryStage(env,batches[0][2]);
  assert.equal(calls.filter(c=>c[0]==='reports').length,1,'an expired signal cannot replay older work after newer slots');
});

test('a history wake cannot reach the invoice queue handler and existing payment, export and automatic invoice wakes retain their routes',async()=>{
  const modules={
    './schema':'export async function ensureSchema(e){e.calls.push(["schema"])}',
    './quickbooks/historyReliability':'export async function runQueuedHistoryStage(e,s){e.calls.push(["history",s?.stage])}',
    './quickbooks/jobs':'export const machineRequest=()=>new Request("https://example.invalid");export async function processEvents(r,e,n,keys){e.calls.push(["payment",keys])}',
    './quickbooks/ledger':'export async function processExport(r,e,id){e.calls.push(["export",id])}',
    './autoInvoice':'export async function processAutoInvoice(e,id){e.calls.push(["invoice",id])}',
    './email/outbox':'export const deliverDispatchEmails=()=>{}',
    './slackOrders':'export const deliverSlackPosts=()=>{}',
  };
  const out=await build({entryPoints:['src/integrationConsumer.ts'],bundle:true,platform:'node',format:'esm',write:false,
    plugins:[{name:'integration-routes',setup(b){
      b.onResolve({filter:/^\./},args=>Object.hasOwn(modules,args.path)?{path:args.path,namespace:'queue-test'}:undefined);
      b.onLoad({filter:/.*/,namespace:'queue-test'},args=>({contents:modules[args.path]}));
    }}]});
  const {deliverIntegrationBatch}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
  const env={calls:[]};let acknowledged=0;
  for(const body of [{history:{stage:'feed'},exportId:1},{history:null},{key:'auto:order-1'},{exportId:17},{eventKeys:['old-key']},{}]){
    await deliverIntegrationBatch({queue:'strangers-quickbooks',messages:[{body,ack(){acknowledged++;},retry(){assert.fail('unexpected retry');}}]},env);
  }
  assert.equal(acknowledged,6);
  assert.deepEqual(env.calls.filter(([kind])=>kind!=='schema'),[
    ['history','feed'],['history',undefined],['invoice','order-1'],['export',17],['payment',['old-key']],['payment',undefined],
  ]);
});
