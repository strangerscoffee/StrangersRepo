import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {HISTORY_REPORT_REFRESH_SCHEMA} from '../src/quickbooks/historyReportRefreshSchema.ts';
import {startEditorFixture} from './editor-integration-fixture.mjs';
import {accountA,accountB,seedAccountingInsights} from './quickbooks-history-insights-fixture.mjs';

const bundle=await build({stdin:{contents:"export * from './src/quickbooks/historyAliases'; export {latestHistoryReportMonth} from './src/quickbooks/historyReportPeriod';",
  resolveDir:new URL('..',import.meta.url).pathname,loader:'ts'},bundle:true,write:false,format:'esm',platform:'browser'});
const {discoverInvoiceAliases,historyAliasCount,rememberVerifiedCustomerMerge,latestHistoryReportMonth}=await import('data:text/javascript;base64,'+
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const realm='701',generation='verified-live-generation',runId='insights-history-run';
const company={realm_id:realm,generation,version:3};
const amountDay='2025-06-13';

async function setup(t){
  const fixture=await startEditorFixture();t.after(()=>fixture.stop());
  const db=await fixture.runtime.getD1Database('DB'),env={DB:db};
  await seedAccountingInsights(db);
  await db.batch(HISTORY_REPORT_REFRESH_SCHEMA.map(sql=>db.prepare(sql)));
  const now=Date.now(),cutoff=now-300_000;
  const through=new Date(cutoff).toISOString().slice(0,10);
  const priorMonth=latestHistoryReportMonth({from_day:'2023-03-15',to_day:through,created_at:cutoff},now).from.slice(0,7);
  const write=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const first=(sql,...args)=>db.prepare(sql).bind(...args).first();
  await db.batch([
    db.prepare('UPDATE qb_history_runs SET stage=4,created_at=?,to_day=? WHERE id=?').bind(cutoff,through,runId),
    db.prepare('INSERT INTO qb_history_directory(run_id,complete,captured_at) VALUES(?,1,?)').bind(runId,cutoff),
    db.prepare("UPDATE qb_history_automation SET enabled=1,realm=?,generation=?,version=3,from_day='2023-03-15'").bind(realm,generation),
    db.prepare(`INSERT INTO qb_history_delta_state(realm,generation,from_day,run_id,complete_run,checked_at,clean_from,baseline_at,automation_version)
      VALUES(?,?,'2023-03-15',?,?,?,?,?,3)`).bind(realm,generation,runId,runId,cutoff,cutoff-90*86400000,cutoff-90*86400000),
    db.prepare(`INSERT INTO qb_history_report_months(realm,generation,month,connection_version,mapping_version,link_version,
      checked_at,next_at,verified_run,verified) VALUES(?,?,?,3,2,0,?,?,?,1)`).bind(realm,generation,priorMonth,cutoff,now+3600000,runId),
    ...['Customer','Invoice','SalesReceipt','CreditMemo','RefundReceipt','Payment'].map(entity=>db.prepare(`INSERT INTO qb_history_feed_cursors
      (realm,generation,entity,through_at,last_checked_at) VALUES(?,?,?,?,?)`).bind(realm,generation,entity,now,now))
  ]);
  const remote=(id,{child=0,eligible=1}={})=>write(`INSERT INTO qb_history_identities(run_id,remote_id,display_name,
    company_name,qualified_name,email,child,eligible) VALUES(?,?,'Historical coffee id','','','',?,?)`,runId,id,child,eligible);
  const invoice=(id,ref)=>write(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines)
    VALUES(?,'Invoice',?,?,?, ?,1000,1200,0,'','[]')`,runId,id,amountDay,ref,'OLD-'+id);
  const localExport=async(seq,id,ref)=>{
    await write(`INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,?,?,? ,?,0,'fixture')`,seq,'OLD-'+id,'order-'+id,accountA,id,JSON.stringify({invoiceDate:amountDay,totals:{netPence:1000,grossPence:1200}}));
    await write(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
      VALUES('production',?,'Fixture','',?,?,'',?,'','','fixture','{}','{}',?,2,'linked',?,0,0)`,realm,seq,id,
      JSON.stringify({CustomerRef:{value:ref}}),generation,id);
  };
  const manual=(id,ref,local=accountA,gross=1200)=>write(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,
    realm_id,remote_id,remote_customer_id,doc_number,txn_date,total_pence,order_total_pence,actor,created_at)
    VALUES(?,?,'production',?,?,?,?,?,?,?,'fixture',0)`,'manual-'+id,local,realm,id,ref,'OLD-'+id,amountDay,gross,gross);
  const links=()=>db.prepare('SELECT remote_id,local_id,source,enabled FROM qb_history_aliases ORDER BY remote_id').all().then(r=>r.results);
  return {db,env,write,first,remote,invoice,localExport,manual,links,cutoff,priorMonth};
}

test('complete source and accounting checks recover distinct frozen and manually recorded invoice IDs once',async t=>{
  const f=await setup(t);
  const before=(await f.first("SELECT data FROM quickbooks_environment_mappings WHERE environment='production'")).data;
  for(const id of ['70','71','72','73','74','75','76'])await f.remote(id,{child:Number(id==='74')});
  for(const id of ['70','71','72','73','74','75','76'])await f.invoice('9'+id,id);
  await f.localExport(901,'970','70');await f.manual('971','71');await f.manual('973','73',accountA,1100);
  await f.manual('974','74');
  await f.write('INSERT INTO qb_history_aliases VALUES(?,?,?,?,0,\'reviewed\',\'withdrawn\',\'\',1,\'old\')',realm,generation,'75',accountA);
  await f.manual('975','75');await f.manual('976','76');
  await f.write(`INSERT INTO qb_history_delta_merges(realm,generation,event_key,source_id,survivor_id,source_child,seen_at,source_run,event_at,event_day,state)
    VALUES(?,?,'late-merge','80','76',0,1,'earlier',2,?,'proved')`,realm,generation,amountDay);
  await f.write('UPDATE qb_history_report_months SET verified=0');
  assert.equal(await discoverInvoiceAliases(f.env,runId),0,'disagreement in report controls defers learning');
  assert.equal(await f.first('SELECT 1 AS done FROM qb_history_alias_checks'),null,'an unverified capture remains eligible for a retry');
  await f.write('UPDATE qb_history_report_months SET verified=1');
  await f.write('UPDATE qb_history_delta_state SET clean_from=?',f.cutoff-86400000);
  assert.equal(await discoverInvoiceAliases(f.env,runId),0,'one day of good measurements cannot prove a full accounting month');
  await f.write('UPDATE qb_history_delta_state SET clean_from=?',f.cutoff-90*86400000);
  await f.write('INSERT INTO qb_history_report_dirty VALUES(?,?,?,?)',realm,generation,f.priorMonth,Date.now());
  // A retiring Worker may have cached a positive answer using the pre-upgrade schema.
  await f.write('UPDATE qb_history_report_months SET verified_run=?,verified=1,next_at=?',runId,Date.now()+3600000);
  assert.equal(await discoverInvoiceAliases(f.env,runId),0,'a pending correction fences the actual alias grant');
  await f.write('DELETE FROM qb_history_report_dirty');
  await f.write('UPDATE qb_history_report_months SET verified_run=?,verified=1,next_at=?',runId,Date.now()+3600000);
  assert.equal(await discoverInvoiceAliases(f.env,runId),2);
  assert.deepEqual(await f.links(),[
    {remote_id:'70',local_id:accountA,source:'invoice',enabled:1},
    {remote_id:'71',local_id:accountA,source:'invoice',enabled:1},
    {remote_id:'75',local_id:accountA,source:'reviewed',enabled:0}]);
  assert.equal(await historyAliasCount(f.env,realm,generation),4,'two earlier explicit and two additional IDs');
  assert.equal(await historyAliasCount(f.env,realm,'previous-generation'),0);
  assert.equal((await f.first("SELECT 1 FROM qb_history_aliases WHERE remote_id='76'")),null,'an ambiguous historical transfer cannot prove a new alias');
  const touched=[];
  const spy={DB:{prepare(sql){touched.push(sql);return f.db.prepare(sql);}}};
  assert.equal(await discoverInvoiceAliases(spy,runId),0);
  assert.equal(touched.length,1,'completed discovery takes one indexed read');
  assert.deepEqual((await f.first("SELECT data FROM quickbooks_environment_mappings WHERE environment='production'")).data,before);
});

test('a signed merge needs exact transferred documents, current approval and uncontested branch ownership',async t=>{
  const f=await setup(t);
  await f.remote('51',{eligible:0});await f.remote('81');await f.invoice('981','81');
  await f.write(`INSERT INTO qb_history_delta_merges(realm,generation,event_key,source_id,survivor_id,source_child,seen_at,source_run,lease,next_at)
    VALUES(?,?,'verified-merge','51','81',0,?,'earlier-capture','merge-lease',?)`,realm,generation,f.cutoff-2000,Date.now()+600000);
  const proof={eventId:'verified-merge',sourceId:'51',survivorId:'81',survivorName:'Current premises',sourceChild:false,survivorChild:false,
    runId,runRevision:0,mappingVersion:2,linkVersion:0,automationVersion:3,reportMonth:f.priorMonth,lease:'merge-lease'};
  const apply=(change={})=>rememberVerifiedCustomerMerge(f.env,company,{...proof,...change});
  assert.equal(await apply(),false,'a rename or signed notification alone cannot transfer ownership');
  await f.write("INSERT INTO qb_history_delta_merge_docs VALUES(?,?,'verified-merge','Invoice','981')",realm,generation);
  assert.equal(await apply({sourceChild:true}),false);
  assert.equal(await apply({survivorName:'Walk-in customer'}),false);
  assert.equal(await apply({survivorId:'51'}),false);
  assert.equal(await apply({linkVersion:1}),false);
  assert.equal(await apply({runRevision:1}),false);
  assert.equal(await apply({automationVersion:4}),false);
  assert.equal(await apply({lease:'expired-lease'}),false);
  assert.equal(await apply({reportMonth:'2020-02'}),false);
  await f.write('UPDATE qb_history_automation SET enabled=0');
  assert.equal(await apply(),false);await f.write('UPDATE qb_history_automation SET enabled=1');
  await f.write("UPDATE qb_history_docs SET customer_ref='52' WHERE remote_id='981'");
  assert.equal(await apply(),false);await f.write("UPDATE qb_history_docs SET customer_ref='81' WHERE remote_id='981'");
  await f.write("INSERT INTO qb_history_auto_owners VALUES(?,?,'81',?)",realm,generation,accountB);
  assert.equal(await apply(),false,'a conflicting other business holds both IDs');
  await f.write("DELETE FROM qb_history_auto_owners WHERE remote_id='81'");
  await f.write("UPDATE qb_history_identities SET email='shared@example.test' WHERE remote_id='81'");
  await f.write("UPDATE wholesale_preview SET data=json_set(data,'$.email','shared@example.test') WHERE kind='customer' AND id=?",accountB);
  assert.equal(await apply(),false,'another business owns the surviving billing inbox');
  await f.write("UPDATE qb_history_identities SET email='' WHERE remote_id='81'");
  assert.equal(await apply(),true);
  assert.deepEqual((await f.links()).map(row=>[row.remote_id,row.local_id,row.source]),[['51',accountA,'merge'],['81',accountA,'merge']]);
  assert.equal(await historyAliasCount(f.env,realm,generation),3,'a legacy ID counted once');
  await f.write('UPDATE qb_history_report_months SET link_version=1');
  assert.equal(await apply({linkVersion:1,runRevision:1}),true,'repeat confirmation of identical facts is idempotent');
  assert.equal((await f.first('SELECT version FROM qb_history_link_versions')).version,1);
  await f.write("UPDATE qb_history_aliases SET enabled=0 WHERE remote_id='81'");
  assert.equal(await apply({linkVersion:1,runRevision:1}),false,'a withdrawal blocks even a valid replayed merge');
});

test('a bounded discovery pass resumes after revalidation and remembers a spent or empty capture',async t=>{
  const f=await setup(t);
  const docs=[];
  for(let i=0;i<31;i++){
    const customer=String(1000+i),invoice='1'+customer,number='OLD-'+invoice;
    docs.push(
      f.db.prepare(`INSERT INTO qb_history_identities(run_id,remote_id,display_name,company_name,qualified_name,email,child,eligible)
        VALUES(?,?,'Former city address','','','',0,1)`).bind(runId,customer),
      f.db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines)
        VALUES(?,'Invoice',?,?,?,?,1000,1200,0,'','[]')`).bind(runId,invoice,amountDay,customer,number),
      f.db.prepare(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,remote_customer_id,
        doc_number,txn_date,total_pence,order_total_pence,actor,created_at) VALUES(?,?,'production',?,?,?,?,?,1200,1200,'fixture',0)`)
        .bind('manual-'+invoice,accountA,realm,invoice,customer,number,amountDay));
  }
  await f.db.batch(docs);
  assert.equal(await discoverInvoiceAliases(f.env,runId),30);
  assert.equal(await f.first('SELECT 1 FROM qb_history_alias_checks'),null,'more evidence can still arrive in the next bounded pass');
  assert.equal(await discoverInvoiceAliases(f.env,runId),0,'the accounting control must validate the new link version first');
  await f.write('UPDATE qb_history_report_months SET link_version=1');
  assert.equal(await discoverInvoiceAliases(f.env,runId),1);
  assert.equal((await f.links()).length,31);
  assert.equal((await f.first('SELECT run_id FROM qb_history_alias_checks')).run_id,runId);
  await f.write('DELETE FROM qb_history_alias_checks');
  await f.write('UPDATE qb_history_report_months SET link_version=2');
  assert.equal(await discoverInvoiceAliases(f.env,runId),0,'a capture with no remaining eligible candidates ends normally');
  assert.equal((await f.first('SELECT run_id FROM qb_history_alias_checks')).run_id,runId,'zero discoveries also record completion');
});
