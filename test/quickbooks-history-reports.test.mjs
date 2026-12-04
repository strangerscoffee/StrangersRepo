import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { compareReceivables, compareSales, parseHistoryReport } from '../src/quickbooks/historyReportControl.ts';
import { HISTORY_FEED_SCHEMA } from '../src/quickbooks/historyFeedSchema.ts';
import { HISTORY_REPORT_SCHEMA } from '../src/quickbooks/historyReportSchema.ts';

const period={from:'2024-11-01',to:'2024-11-30'};
const cell=(value,id)=>id===undefined?{value}:{value,id};
const currency=n=>(n/100).toFixed(2);
const section=(label,ref,rows,totals)=>({type:'Section',Header:{ColData:[cell(label,ref)]},Rows:{Row:rows},Summary:{ColData:totals}});
const summaryColumns=[{ColType:'Customer',ColTitle:''},{ColType:'Money',ColTitle:'Total'}];
function envelope(name,columns,rows) {
  const Header={ReportName:name,Currency:'GBP',Option:[{Name:'NoReportData',Value:'false'}]};
  if(name==='CustomerSales')Object.assign(Header,{ReportBasis:'Accrual',StartPeriod:period.from,EndPeriod:period.to,SummarizeColumnsBy:'Total'});
  else Header.Option.push({Name:'report_date',Value:period.to});
  return {Header,Columns:{Column:columns},Rows:{Row:rows}};
}
function summary(name,balances) {
  const rows=balances.map(([ref,amount])=>({type:'Data',ColData:[cell('Name deliberately not used',ref),cell(currency(amount))]}));
  const total=balances.reduce((n,[,amount])=>n+amount,0);
  rows.push({type:'Section',group:'GrandTotal',Summary:{ColData:[cell('TOTAL'),cell(currency(total))]}});
  return envelope(name,summaryColumns,rows);
}
const detailColumns=[
  {ColType:'tx_date',ColTitle:'Date'},{ColType:'txn_type',ColTitle:'Transaction Type'},
  {ColType:'subt_nat_amount',ColTitle:'Amount'},{ColType:'subt_nat_open_bal',ColTitle:'Open Balance'}
];
function detail(items) {
  const byCustomer=new Map();
  for(const [ref,id,kind,date,gross,open] of items) {
    const group=byCustomer.get(ref)??{rows:[],total:0};
    group.rows.push({type:'Data',ColData:[cell(date),cell(kind,id),cell(currency(gross)),cell(currency(open))]});
    group.total+=open;
    byCustomer.set(ref,group);
  }
  const total=n=>[cell('TOTAL'),cell(''),cell(''),cell(currency(n))];
  const sections=[...byCustomer].map(([ref,group])=>section('Account name',ref,group.rows,total(group.total)));
  return envelope('CustomerBalanceDetail',detailColumns,[...sections,{type:'Section',Summary:{ColData:total(items.reduce((n,row)=>n+row[5],0))}}]);
}
const parse=(name,data,multi=false)=>parseHistoryReport(name,data,period,!multi);

test('closed-month reports bind GBP, accrual and customer IDs and do not add parent or grand totals twice',()=>{
  const s=summary('CustomerSales',[['2',7000],['3',1500]]);
  const [branch,other,grand]=s.Rows.Row;
  const parent=section('Parent','1',[branch],[cell('Total parent'),cell('100.00')]);
  parent.Header.ColData.push(cell('30.00'));
  grand.Summary.ColData[1].value='115.00';
  s.Rows.Row=[parent,other,grand];
  const ledger=parse('CustomerSales',s);
  assert.deepEqual([...ledger.customers],[['2',7000],['1',3000],['3',1500]]);
  assert.equal(ledger.total,11500);
  for(const mutate of [
    r=>r.Header.Currency='EUR',r=>r.Header.ReportBasis='Cash',r=>r.Header.EndPeriod='2024-12-01',
    r=>r.Header.Customer='2',r=>r.Rows.Row[0].Summary.ColData[1].value='70.00',
    r=>r.Rows.Row.pop(),r=>r.Rows.Row.splice(1,0,branch),
    r=>r.Header.Option.push({Name:'tax_inclusive',Value:'true'}),r=>r.Rows.Row[1].ColData[1].value='15.005'
  ]) {
    const bad=structuredClone(s);mutate(bad);assert.throws(()=>parse('CustomerSales',bad));
  }
  const empty=summary('CustomerSales',[]);
  empty.Header.Option[0].Value='true';
  delete empty.Rows.Row;
  assert.equal(parse('CustomerSales',empty).total,0);
  empty.Header.Option[0].Value='false';
  assert.throws(()=>parse('CustomerSales',empty));
});

test('opposite customer sales residuals remain visible; an unpriced withheld record cannot become a known difference',()=>{
  const control=parse('CustomerSales',summary('CustomerSales',[['1',5500],['2',4500],['3',950]]));
  const captured=[{customer:'1',included:5000,excluded:0,unknown:0},{customer:'2',included:5000,excluded:0,unknown:0},
    {customer:'3',included:0,excluded:950,unknown:0}];
  const {result,differences}=compareSales(control,captured);
  assert.equal(result.status,'difference');
  assert.equal(result.differencePence,0);
  assert.equal(result.absoluteDifferencePence,1000);
  assert.equal(result.excludedPence,950);
  assert.deepEqual(differences.map(d=>[d.customerRef,d.differencePence]),[['1',500],['2',-500]]);
  captured[1].unknown=1;
  const partial=compareSales(control,captured);
  assert.equal(partial.result.status,'incomplete');
  assert.equal(partial.result.differencePence,null);
  assert.deepEqual(partial.differences.map(d=>d.customerRef),['1']);
});

test('dated open applications use matched local gross, distinguish protected scopes and retain independent ageing differences',()=>{
  const details=parse('CustomerBalanceDetail',detail([
    ['1','101','Invoice','2024-10-01',12000,8000],['1','103','Credit Note','2024-10-10',-1000,-700],
    ['2','104','Invoice','2024-03-03',6000,4900],['2','105','Payment','2024-10-12',-1000,-1000]
  ]));
  const primary=parse('CustomerBalance',summary('CustomerBalance',[['1',7300],['2',3900]]));
  const ageing=parse('AgedReceivables',summary('AgedReceivables',[['1',7300],['2',3900]]));
  const local=[
    {kind:'Invoice',id:'101',customer:'1',day:'2024-10-01',gross:12000,disposition:'matched',balance:0},
    {kind:'CreditMemo',id:'103',customer:'1',day:'2024-10-10',gross:-1000,disposition:'matched'}
  ];
  const {result}=compareReceivables(primary,ageing,details,local,'2024-09-01');
  assert.equal(result.status,'balanced');
  assert.equal(result.providerPence,11200);
  assert.equal(result.comparedPence,7300);
  assert.equal(result.excludedPence,3900);
  assert.equal(result.providerControl.status,'balanced');
  local[0].gross=12300;
  const changed=compareReceivables(primary,ageing,details,local,'2024-09-01');
  assert.equal(changed.result.status,'difference');
  assert.equal(changed.differences[0].differencePence,-300);
  local[0].customer='2';
  const wrong=compareReceivables(primary,ageing,details,local,'2024-09-01');
  assert.equal(wrong.result.status,'incomplete');
  assert.equal(wrong.result.unknownDocuments,1);
  assert(wrong.recheck.has('1'));
  local[0].customer='1';local[0].gross=12000;
  const other=parse('AgedReceivables',summary('AgedReceivables',[['1',7200],['2',4000]]));
  const conflict=compareReceivables(primary,other,details,local,'2024-09-01');
  assert.equal(conflict.result.status,'incomplete');
  assert.equal(conflict.result.providerControl.absoluteDifferencePence,200);
  assert.deepEqual(conflict.differences.map(d=>d.metric),['receivablesControl','receivablesControl']);
});

test('an empty ledger or a wholly excluded ledger cannot establish a local close; malformed and native-currency detail cannot supply evidence',()=>{
  for(const [amount,items] of [[0,[]],[400,[['2','104','Invoice','2023-03-03',6000,400]]]]) {
    const rows=amount?[['2',amount]]:[];
    const result=compareReceivables(parse('CustomerBalance',summary('CustomerBalance',rows)),
      parse('AgedReceivables',summary('AgedReceivables',rows)),parse('CustomerBalanceDetail',detail(items)),[],'2024-01-01').result;
    assert.equal(result.status,'incomplete');
    assert.equal(result.providerControl.status,'balanced');
    assert.equal(result.providerPence,amount);
  }
  const document=detail([['1','10','Invoice',period.from,5000,3000]]);
  assert.throws(()=>parse('CustomerBalanceDetail',document,true));
  for(const mutate of [r=>r.Header.Option[1].Value='2024-12-01',r=>r.Header.Option.push({Name:'aging_method',Value:'Current'}),
    r=>r.Columns.Column[3]={ColType:'rbal_amount',ColTitle:'Running balance'},r=>r.Rows.Row[0].Summary.ColData[3].value='49.00']) {
    const bad=structuredClone(document);mutate(bad);
    assert.throws(()=>parse('CustomerBalanceDetail',bad));
  }
  const missing=structuredClone(document);
  delete missing.Rows.Row[0].Rows.Row[0].ColData[1].id;
  assert.equal(parse('CustomerBalanceDetail',missing).unidentified,1);
});

test('offsetting wrong face amounts within one business never prove its open-item ledger',()=>{
  const data=detail([['1','10','Invoice',period.from,5000,3000],['1','11','Invoice',period.from,5000,2000]]);
  const control=parse('CustomerBalance',summary('CustomerBalance',[['1',5000]]));
  const source=[['10',5100],['11',4900]].map(([id,gross])=>({kind:'Invoice',day:period.from,customer:'1',id,gross,disposition:'matched'}));
  const comparison=compareReceivables(control,null,parse('CustomerBalanceDetail',data),source,period.from);
  assert.equal(comparison.result.status,'difference');
  assert(comparison.recheck.has('1'));
  assert.match(comparison.result.explanation,/2 captured document values differ/);
});

async function compiled(entry,plugins=[]) {
  const result=await build({entryPoints:[entry],bundle:true,format:'esm',platform:'node',target:'node22',write:false,plugins});
  return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
}
const fakeProvider={name:'report-reader',setup(build) {
  build.onResolve({filter:/^\.\/(jobs|connection)$/},args=>{
    if(args.importer.endsWith('/historyReports.ts') || args.importer.endsWith('/historyReadBackoff.ts'))return {path:args.path,namespace:'test-provider'};
  });
  build.onLoad({filter:/.*/,namespace:'test-provider'},args=>({contents:args.path==='./jobs'?
    'export const machineRequest=()=>new Request("https://internal.example");':
    `export class ProviderError extends Error {constructor(marker) {super('Unavailable');this.providerStatus=marker.status;this.retryAt=marker.retryAt;}}
    export const connection=(env)=>env.company;
    export const resourceReader=async(req,env)=>({check:async()=>{},read:async(path)=>{
      const value=await env.remote(path);
      if(value && value.status)throw new ProviderError(value);
      return value;
    }});`}));
}};
const [engine,migrations]=await Promise.all([compiled('src/quickbooks/historyReports.ts',[fakeProvider]),compiled('src/schema.ts')]);
async function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  function prepare(sql,args=[]) {
    return {
      bind(...values){return prepare(sql,values);},
      async first(){return db.prepare(sql).get(...args)??null;},
      async all(){return {results:db.prepare(sql).all(...args)};},
      async run(){return {meta:db.prepare(sql).run(...args)};}
    };
  }
  const calls=[];
  const totals={sales:10000,balance:5000,age:5000,gross:12000,open:5000};
  const env={DB:{prepare,async batch(stmts) {
    db.exec('BEGIN');
    try {const results=[];for(const stmt of stmts)results.push(await stmt.run());db.exec('COMMIT'); return results;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }},SETUP_CODE:'test-fixture',company:{realm_id:'realm',generation:'connected',version:7},async remote(path) {
    const url=new URL(path,'https://provider.example');
    const name=url.pathname.split('/').at(-1);
    calls.push({name,query:url.searchParams});
    if(env.intercept) {
      const reply=await env.intercept(name);
      if(reply!==undefined)return reply;
    }
    if(name==='preferences')return {Preferences:{CurrencyPrefs:{HomeCurrency:{value:'GBP'},MultiCurrencyEnabled:false}}};
    if(name==='CustomerBalanceDetail')return detail([['1','101','Invoice','2024-11-04',totals.gross,totals.open]]);
    const field={CustomerSales:'sales',CustomerBalance:'balance',AgedReceivables:'age'}[name];
    assert(field,'a documented report was requested');
    return summary(name,[['1',totals[field]]]);
  }};
  await migrations.ensureSchema(env);
  for(const sql of [...HISTORY_REPORT_SCHEMA,...HISTORY_FEED_SCHEMA])db.exec(sql);
  db.exec(`UPDATE quickbooks_connections SET status='connected',realm_id='realm',generation='connected',country='GB',currency='GBP',version=7
    WHERE environment='production';
    UPDATE qb_history_automation SET enabled=1,realm='realm',generation='connected',version=3,from_day='2024-01-01';
    INSERT INTO wholesale_preview(kind,id,data,updated_at) VALUES('customer','local','{"business":"Test Shop"}',1);
    INSERT INTO qb_history_links(realm,generation,local_id,remote_id,confirmed_at) VALUES('realm','connected','local','1',1);`);
  function publish(id) {
    db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,link_version,from_day,to_day,created_at,state)
      VALUES(?,'realm','connected',7,0,0,'2024-01-01','2024-11-30',?,'published')`).run(id,Date.parse('2024-12-02T12:00:00Z'));
    db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner)
      VALUES(?,'Invoice','101','2024-11-04','1','QBO-101',10000,12000,0,'','[]','local')`).run(id);
    db.prepare('UPDATE qb_history_settings SET active_run=? WHERE id=1').run(id);
  }
  publish('run-1');
  const due=()=>db.exec('UPDATE qb_history_report_months SET next_at=0');
  return {db,env,calls,totals,publish,due};
}

test('two schedules share one read-only attempt; status costs no provider requests and equivalent daily runs reuse proven controls',async t=>{
  const {db,env,calls,publish}=await setup(t);
  assert.equal((await engine.historyReportStatus(env)).state,'waiting');
  await Promise.all([engine.runHistoryReports(env),engine.runHistoryReports(env)]);
  const status=await engine.historyReportStatus(env);
  assert.deepEqual(status.availablePeriods,['2024-11']);
  assert.equal(status.state,'ready',status.message);
  assert.equal(status.sales.status,'balanced');
  assert.equal(status.receivables.status,'balanced');
  assert.equal(status.receivables.comparedPence,5000,'current invoice balance is zero after a later payment');
  assert.deepEqual(calls.map(c=>c.name),['preferences','CustomerSales','CustomerBalance','AgedReceivables','CustomerBalanceDetail']);
  assert.equal(calls[1].query.get('accounting_method'),'Accrual');
  assert.equal(calls[1].query.get('start_date'),period.from);
  assert.equal(calls[1].query.get('end_date'),period.to);
  assert(calls.slice(2).every(c=>c.query.get('report_date')===period.to && c.query.get('aging_method')==='Report_Date'));
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-1'),true);
  publish('run-2');
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-2','2024-11'),true);
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-2','2024-10'),false);
  publish('run-3');
  db.exec("UPDATE qb_history_docs SET gross=12100 WHERE run_id='run-3'");
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-3'),false);
  await engine.runHistoryReports(env);
  assert.equal(calls.length,5);
  db.exec("UPDATE quickbooks_connections SET generation='replacement' WHERE environment='production'");
  const other=await engine.historyReportStatus(env,'2024-11');
  assert.equal(other.sales,null);
  assert.deepEqual(other.availablePeriods,[]);
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-3'),false);
  await assert.rejects(engine.historyReportStatus(env,'2024-13'));
});

test('scoped gap requests survive interruption, coalesce until their evidence changes, and are retired after a clean reading',async t=>{
  const {db,env,totals,due}=await setup(t);
  totals.sales=10600;
  const requested=[];
  const delivery=async(_env,scope,stamp)=>requested.push({scope,stamp});
  await engine.runHistoryReports(env,undefined,delivery);
  const {sales,differences,differenceCount}=await engine.historyReportStatus(env);
  assert.equal(sales.differencePence,600);
  assert.equal(differenceCount,1);
  assert.deepEqual(differences,[{customerRef:'1',metric:'sales',differencePence:600}]);
  await assert.rejects(engine.runHistoryReports(env,undefined,async()=>{throw new Error('temporary queue failure');}));
  await engine.runHistoryReports(env,undefined,delivery);
  assert.deepEqual(requested[0].scope,{realm:'realm',generation:'connected',customerRef:'1',...period});
  due();await engine.runHistoryReports(env,undefined,delivery);
  await engine.runHistoryReports(env,undefined,delivery);
  assert.equal(requested.length,1);
  totals.sales=10700;
  due();await engine.runHistoryReports(env,undefined,delivery);await engine.runHistoryReports(env,undefined,delivery);
  assert.equal(requested.length,2);
  totals.sales=10000;due();await engine.runHistoryReports(env,undefined,delivery);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qb_history_report_rechecks').get().n,0);
  assert.deepEqual((await engine.historyReportStatus(env)).differences,[]);
});

test('temporary Intuit limits retain the saved figures and respect Retry-After; a scope change during a read cannot publish',async t=>{
  const {db,env,calls,due}=await setup(t);
  await engine.runHistoryReports(env);
  const completed=await engine.historyReportStatus(env);
  const after=Date.now()+45*60_000;
  env.intercept=name=>name==='CustomerBalance'?{status:429,retryAt:after}:undefined;
  due();await engine.runHistoryReports(env);
  const blocked=await engine.historyReportStatus(env);
  assert.equal(blocked.state,'retrying');
  assert.equal(blocked.retryAt,after);
  assert.equal(blocked.checkedAt,completed.checkedAt);
  assert.deepEqual(blocked.sales,completed.sales);
  assert.equal(db.prepare("SELECT retry_at FROM qb_history_feed_state WHERE realm='realm' AND generation='connected'").get().retry_at,after);
  const reads=calls.length;
  due();
  await engine.runHistoryReports(env);
  assert.equal(calls.length,reads);
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-1'),false);
  db.exec("UPDATE qb_history_feed_state SET retry_at=0 WHERE realm='realm' AND generation='connected'");
  env.intercept=name=>{
    if(name==='CustomerBalance')db.exec("UPDATE quickbooks_connections SET version=8 WHERE environment='production'");
  };
  due();await engine.runHistoryReports(env);
  const changed=await engine.historyReportStatus(env);
  assert.deepEqual(changed.availablePeriods,[]);
  assert.equal(changed.checkedAt,null);
  assert.equal(db.prepare('SELECT checked_at FROM qb_history_report_months').get().checked_at,completed.checkedAt);
});

test('an unreadable detail report retains an earlier dated local comparison and the first failure has no implied previous close',async t=>{
  const {env,due}=await setup(t);
  env.intercept=name=>name==='CustomerSales'?{status:503,retryAt:0}:undefined;
  await engine.runHistoryReports(env);
  const first=await engine.historyReportStatus(env);
  assert.equal(first.checkedAt,null);
  assert.equal(first.state,'retrying');
  assert.match(first.message,/first month-end check/);
  assert.doesNotMatch(first.message,/retained/);
  env.intercept=undefined;
  due();await engine.runHistoryReports(env);
  const saved=await engine.historyReportStatus(env);
  assert.equal(saved.receivables.status,'balanced');
  env.intercept=name=>name==='CustomerBalanceDetail'?{Header:{Currency:'GBP'}}:undefined;
  due();await engine.runHistoryReports(env);
  const retained=await engine.historyReportStatus(env);
  assert.equal(retained.state,'retrying');
  assert.deepEqual(retained.receivables,saved.receivables);
  assert.equal(retained.checkedAt,saved.checkedAt);
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-1'),false);
});

test('a month above the local document limit shows independent QuickBooks controls without accepting a sample',async t=>{
  const {db,env}=await setup(t);
  db.exec(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines)
    WITH RECURSIVE serial(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM serial WHERE n<4000)
    SELECT 'run-1','SalesReceipt',CAST(n AS TEXT),'2024-11-05','1','',1,1,NULL,'','[]' FROM serial`);
  await engine.runHistoryReports(env);
  const {sales,receivables}=await engine.historyReportStatus(env);
  assert.equal(sales.status,'incomplete');
  assert.equal(sales.providerPence,10000);
  assert.equal(sales.comparedPence,null);
  assert.match(sales.explanation,/4,000/);
  assert.equal(receivables.status,'incomplete');
  assert.equal(receivables.providerControl.status,'balanced');
  assert.equal(await engine.historyReportsVerifiedForRun(env,'run-1'),false);
});
