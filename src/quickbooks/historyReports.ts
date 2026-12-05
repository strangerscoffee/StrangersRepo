import { type Env, ApiError, invalid } from '../http';
import { ukDay } from '../insightsMath';
import { monthOf, latestHistoryReportMonth } from './historyReportPeriod';
import { REPORT_LEASE_MS, pendingReportNotice } from './historyReportRefreshSchema';
import { nextReportMonth, dirtyReport } from './historyReportRefresh';
import { connection, ProviderError, resourceReader } from './connection';
import { digest } from './crypto';
import { historyReadsPaused, rememberHistoryReadBackoff } from './historyReadBackoff';
import { HISTORY_FROZEN_CUSTOMER_REF, HISTORY_ROUTING_CTE, HISTORY_SCOPE_VALID } from './historyRouting';
import { machineRequest } from './jobs';
import { compareSales, compareReceivables, incomplete, numericId, parseHistoryReport, reportDocumentKeys,
  type Comparison, type Difference, type ReportMonth, type ReportName, type SourceItem, type SourceSale } from './historyReportControl';

const dayMs=86_400_000, limit=4000;
const invoiceJson=`(CASE WHEN json_valid(i.data) THEN i.data ELSE '{}' END)`;
const scope=`FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
  JOIN qb_history_automation a ON a.id=1 AND a.realm=r.realm AND a.generation=r.generation
  WHERE s.id=1 AND a.enabled=1 AND r.state='published' AND ${HISTORY_SCOPE_VALID}`;
type Baseline={id:string;realm:string;generation:string;from_day:string;to_day:string;created_at:number;
  connection_version:number;mapping_version:number;link_version:number;revision:number;automation_version:number};
const fields='r.id,r.realm,r.generation,r.from_day,r.to_day,r.created_at,r.connection_version,r.mapping_version,r.link_version,r.revision,a.version AS automation_version';
const activeRun=(env:Env,id='')=>env.DB.prepare(`SELECT ${fields} ${scope} AND (?1='' OR r.id=?1)`).bind(id).first<Baseline>();
const ownsScope=`EXISTS(SELECT 1 ${scope} AND r.id=?5 AND r.revision=?6 AND a.version=?7)`;
const noNotice=`NOT EXISTS(${pendingReportNotice('?1','?2','?3')})`;
const cleanMonth=`${noNotice} AND NOT EXISTS(${dirtyReport('?1','?2','?3')})`;
const owns=`realm=?1 AND generation=?2 AND month=?3 AND lease=?4 AND lease_until>CAST(strftime('%s','now') AS INTEGER)*1000 AND ${ownsScope}`;
type Doc=SourceItem & {net:number|null; local:string|null; owner:string;issue:string};
type ReportKey={kind:string;id:string};
async function evidence(env:Env, run:Baseline, period:ReportMonth, keys:ReportKey[]) {
  if(keys.length>limit)throw new ApiError(503,'quickbooks_report_capacity','The report exceeds the verification limit.');
  const count=await env.DB.prepare(`SELECT COUNT(*) AS n FROM
    (SELECT 1 FROM qb_history_docs WHERE run_id=? AND day BETWEEN ? AND ? LIMIT ?)`)
    .bind(run.id,period.from,period.to,limit+1).first<{n:number}>();
  if(!count || count.n>limit)throw new ApiError(503,'quickbooks_report_capacity','The month exceeds the verification limit.');
  const rows=await env.DB.prepare(`${HISTORY_ROUTING_CTE}, report_ids(kind,id) AS MATERIALIZED (
      SELECT kind,remote_id FROM qb_history_docs WHERE run_id=?1 AND day BETWEEN ?2 AND ?3
      UNION SELECT value->>'$.kind',value->>'$.id' FROM json_each(?4)
    )
    SELECT h.kind,h.remote_id AS id,h.customer_ref AS customer,h.day,h.disposition,h.local_id AS local,h.approved_owner AS owner,
      h.issue,COALESCE(h.net,${invoiceJson}->>'$.totals.netPence') AS net,COALESCE(h.gross,${invoiceJson}->>'$.totals.grossPence') AS gross
    FROM report_ids wanted CROSS JOIN routed h CROSS JOIN run_scope r
    LEFT JOIN quickbooks_exports e ON h.kind='Invoice' AND h.disposition='duplicate' AND h.issue='Strangers invoice reference needs review'
      AND e.environment='production' AND e.realm_id=r.realm AND e.remote_id=h.remote_id AND e.state='linked'
      AND ${HISTORY_FROZEN_CUSTOMER_REF}=h.customer_ref
    LEFT JOIN wholesale_invoices i ON i.seq=e.invoice_id AND ${invoiceJson}->>'$.invoiceDate'=h.day
    WHERE r.current_scope AND r.state='published' AND r.id=(SELECT active_run FROM qb_history_settings WHERE id=1)
      AND h.run_id=?1 AND h.kind=wanted.kind AND h.remote_id=wanted.id
    ORDER BY h.kind,h.remote_id LIMIT ?5`).bind(run.id,period.from,period.to,JSON.stringify(keys),limit+1).all<Doc>();
  if(rows.results.length>limit)throw new ApiError(503,'quickbooks_report_capacity','The month exceeds the verification limit.');
  const sales=new Map<string,SourceSale>();
  for(const doc of rows.results) {
    if(doc.day<period.from || doc.day>period.to)continue;
    const v=sales.get(doc.customer) || {customer:doc.customer,included:0,excluded:0,unknown:0};
    if(doc.net===null || !Number.isSafeInteger(doc.net) || !numericId(doc.customer))v.unknown++;
    else if(doc.disposition==='matched')v.included+=doc.net;
    else v.excluded+=doc.net;
    sales.set(doc.customer,v);
  }
  return {docs:rows.results, sales:[...sales.values()],hash:await digest(JSON.stringify(rows.results))};
}
type Stored={realm:string;generation:string;month:string;checked_at:number;next_at:number;failures:number;
  last_error:string;lease_until:number;result:string;source_hash:string;item_keys:string;verified_run:string;verified:number};
type Result={sales:Comparison;receivables:Comparison;differences:Difference[];differenceCount:number};
const partial=(e:unknown)=>e instanceof ApiError && ['quickbooks_read_too_large','quickbooks_report_capacity'].includes(e.code) ||
  e instanceof ProviderError && [400,403,404,422].includes(e.providerStatus);
async function report(reader:{read(path:string):Promise<any>},name:ReportName,period:ReportMonth,singleCurrency:boolean) {
  const params=name==='CustomerSales'?{start_date:period.from,end_date:period.to,accounting_method:'Accrual',summarize_column_by:'Total'}:
    {report_date:period.to,aging_method:'Report_Date'};
  const qs=new URLSearchParams(Object.entries(params).filter((pair):pair is [string,string]=>typeof pair[1]==='string'));
  qs.set('minorversion','75');
  let raw;
  try {raw=await reader.read('/reports/'+name+'?'+qs);}catch(e){if(partial(e))return null;throw e;}
  try {return parseHistoryReport(name,raw,period,singleCurrency);}catch{return null;}
}
async function combined(sales:Comparison, ar:Comparison,diffs:Difference[],recheck:Map<string,string[]>) {
  const all=diffs.sort((a,b)=>Math.abs(b.differencePence)-Math.abs(a.differencePence)||a.customerRef.localeCompare(b.customerRef));
  const result:Result={sales,receivables:ar,differenceCount:all.length,differences:all.slice(0,30)};
  for(const gap of all) {
    if(gap.metric==='receivablesControl')continue;
    const reasons=recheck.get(gap.customerRef)??[];
    reasons.push(gap.metric+'/'+gap.differencePence);
    recheck.set(gap.customerRef,reasons);
  }
  const refs=await Promise.all([...recheck].map(async ([ref,reasons])=>{
    const signature=JSON.stringify(reasons.sort());
    return {ref,hash:signature.length<=160 ? signature : await digest(signature)};
  }));
  return {result,refs};
}
async function compare(env:Env,req:Request,run:Baseline,period:ReportMonth) {
  const company=await connection(env,'production');
  if(company.realm_id!==run.realm || company.generation!==run.generation || company.version!==run.connection_version)
    throw new ApiError(409,'quickbooks_changed','The QuickBooks company changed.');
  const reader=await resourceReader(req,env,company,'production');
  let singleCurrency=false;
  try {
    const currency=(await reader.read('/preferences?minorversion=75'))?.Preferences?.CurrencyPrefs;
    singleCurrency=currency?.HomeCurrency?.value==='GBP' && currency.MultiCurrencyEnabled===false;
  } catch(error) {if(!partial(error))throw error;}
  const sales=await report(reader,'CustomerSales',period,singleCurrency);
  const balance=await report(reader,'CustomerBalance',period,singleCurrency);
  const ageing=await report(reader,'AgedReceivables',period,singleCurrency);
  const detail=await report(reader,'CustomerBalanceDetail',period,singleCurrency);
  await reader.check();
  const keys=detail?reportDocumentKeys(detail):[];
  let source;
  let sourceLimit='';
  try {source=await evidence(env,run,period,keys);}catch(error){
    if(!partial(error))throw error;
    sourceLimit='This comparison exceeds the verification limit of 4,000 source documents.';
  }
  const diff:Difference[]=[];
  const recheck=new Map<string,string[]>();
  let sale=incomplete(sourceLimit || 'A complete GBP accrual sales report and a comparable closed month are needed.',sales?.total??null);
  if(sales && source) {
    const c=compareSales(sales,source.sales);sale=c.result;diff.push(...c.differences);
  }
  const primary=balance || ageing;
  let ar=incomplete(sourceLimit || 'Dated closing controls and verified open-item detail are needed. Today’s invoice balances cannot establish the month-end amount.',primary?.total??null);
  if(primary) {
    const c=compareReceivables(primary,balance && ageing?ageing:null,source?detail:null,source?.docs??[],run.from_day,period.from);
    ar=c.result;
    if(!source && sourceLimit)ar.explanation=sourceLimit;
    diff.push(...c.differences);
    for(const [ref,reasons] of c.recheck)recheck.set(ref,reasons);
  }
  const hasMatched=source?.docs.some(doc=>doc.disposition==='matched' && Number.isSafeInteger(doc.net) && doc.net!==0 &&
    doc.day>=period.from && doc.day<=period.to);
  return {...await combined(sale,ar,diff,recheck),hash:source?.hash??'',hasMatched,keys,
    hasSource:!!source,hasDetail:!!detail};
}

const columns='realm,generation,month,connection_version,mapping_version,link_version';
const matchesVersion=`connection_version=?4 AND mapping_version=?5 AND link_version=?6`;
function scopeArgs(run:Baseline,month:string) {return [run.realm,run.generation,month,run.connection_version,run.mapping_version,run.link_version] as const;}
function leaseArgs(run:Baseline,month:string,lease:string) {return [run.realm,run.generation,month,lease,run.id,run.revision,run.automation_version] as const;}

export type PeriodRecheck=(env:Env,period:{realm:string;generation:string;customerRef:string;from:string;to:string},requestedAt:number)=>Promise<boolean>;
// The scheduler passes the targeted source reader. Mark the durable request delivered only after that reader has persisted it.
async function deliverRechecks(env:Env,run:Baseline,enqueue:PeriodRecheck) {
  const {results}=await env.DB.prepare(`SELECT p.month,p.customer_ref,p.requested_at FROM qb_history_report_rechecks p
    JOIN qb_history_report_months m ON m.realm=p.realm AND m.generation=p.generation AND m.month=p.month
    WHERE p.realm=?1 AND p.generation=?2 AND p.processed_at=0
      AND m.connection_version=?3 AND m.mapping_version=?4 AND m.link_version=?5
      AND NOT EXISTS(${dirtyReport('p.realm','p.generation','p.month')}) AND NOT EXISTS(${pendingReportNotice('p.realm','p.generation','p.month')})
      AND p.connection_version=m.connection_version AND p.mapping_version=m.mapping_version AND p.link_version=m.link_version
      AND NOT EXISTS(SELECT 1 FROM qb_history_delta_periods d WHERE d.realm=p.realm AND d.generation=p.generation
        AND d.customer_ref=p.customer_ref AND d.from_day=p.month||'-01'
        AND d.to_day=date(p.month||'-01','+1 month','-1 day') AND d.stage<4 AND d.requested<p.requested_at)
    ORDER BY p.requested_at,p.month,p.customer_ref LIMIT 5`)
    .bind(run.realm,run.generation,run.connection_version,run.mapping_version,run.link_version).all<{month:string;customer_ref:string;requested_at:number}>();
  for(const p of results) {
    if(!numericId(p.customer_ref))continue;
    if(!await enqueue(env,{realm:run.realm,generation:run.generation,customerRef:p.customer_ref,...monthOf(p.month)},p.requested_at))continue;
    await env.DB.prepare(`UPDATE qb_history_report_rechecks SET processed_at=? WHERE realm=? AND generation=? AND month=? AND customer_ref=? AND requested_at=? AND processed_at=0`)
      .bind(Date.now(),run.realm,run.generation,p.month,p.customer_ref,p.requested_at).run();
  }
}
export async function runHistoryReports(env:Env,req=machineRequest(env),enqueue?:PeriodRecheck) {
  const run=await activeRun(env);
  if(!run)return;
  if(enqueue)await deliverRechecks(env,run,enqueue);
  const now=Date.now(), latest=latestHistoryReportMonth(run,now);
  if(!latest)return;
  const month=await nextReportMonth(env,run,latest.from.slice(0,7),now);
  if(!month || await historyReadsPaused(env,run.realm,run.generation))return;
  const period=monthOf(month),keys=scopeArgs(run,month);
  const lease=crypto.randomUUID();
  const claim=await env.DB.prepare(`INSERT INTO qb_history_report_months(${columns},lease,lease_until)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE EXISTS(SELECT 1 ${scope} AND r.id=?9 AND r.revision=?10 AND a.version=?11)
      AND ${noNotice} AND NOT EXISTS(SELECT 1 FROM qb_history_report_months WHERE realm=?1 AND generation=?2 AND lease_until>?12)
    ON CONFLICT(realm,generation,month) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until,
      connection_version=excluded.connection_version,mapping_version=excluded.mapping_version,link_version=excluded.link_version,
      checked_at=CASE WHEN ${matchesVersion} THEN checked_at ELSE 0 END,result=CASE WHEN ${matchesVersion} THEN result ELSE '{}' END,
      verified_run='',verified=0
    WHERE lease_until<=?12 AND (next_at<=?12 OR NOT(${matchesVersion})) RETURNING failures,checked_at,result`)
    .bind(...keys,lease,now+REPORT_LEASE_MS,run.id,run.revision,run.automation_version,now).first<{failures:number;checked_at:number;result:string}>();
  if(!claim)return;
  const fence=leaseArgs(run,month,lease);
  try {
    const {result,hash,keys:open,refs,hasMatched,hasSource,hasDetail}=await compare(env,req,run,period);
    const checkedAt=Date.now();
    const canSave=`${owns} AND ${noNotice}`;
    const persistRechecks=env.DB.prepare(`INSERT INTO qb_history_report_rechecks(realm,generation,month,customer_ref,requested_at,evidence_hash,connection_version,mapping_version,link_version)
        SELECT ?1,?2,?3,j.value->>'$.ref',?8,j.value->>'$.hash',?10,?11,?12 FROM json_each(?9) j WHERE EXISTS(SELECT 1 FROM qb_history_report_months WHERE ${canSave})
        ON CONFLICT(realm,generation,month,customer_ref) DO UPDATE SET requested_at=excluded.requested_at,processed_at=0,evidence_hash=excluded.evidence_hash,
            connection_version=excluded.connection_version,mapping_version=excluded.mapping_version,link_version=excluded.link_version
          WHERE evidence_hash<>excluded.evidence_hash OR connection_version<>excluded.connection_version OR mapping_version<>excluded.mapping_version
            OR link_version<>excluded.link_version`).bind(...fence,checkedAt,JSON.stringify(refs),run.connection_version,run.mapping_version,run.link_version);
    if(claim.checked_at) {
      const previous=JSON.parse(claim.result) as Result;
      // A partial provider response cannot replace a complete saved control. Clearing
      // verification and backing off keeps its dated figures visible without promoting them.
      if((previous.sales.comparedPence!==null && !hasSource) || (previous.receivables.comparedPence!==null && (!hasDetail || !hasSource)) ||
        (previous.sales.providerPence!==null && result.sales.providerPence===null) ||
        (previous.receivables.providerPence!==null && result.receivables.providerPence===null) ||
        (previous.receivables.providerControl && !result.receivables.providerControl)) {
        if(refs.length)await persistRechecks.run();
        throw new Error('A previously available comparison is incomplete.');
      }
    }
    const verified=result.sales.status==='balanced' && result.receivables.status==='balanced' &&
      result.receivables.providerControl?.status==='balanced' && !!hash && !!hasMatched;
    const next=checkedAt+(verified?7:1)*dayMs;
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM qb_history_report_rechecks WHERE realm=?1 AND generation=?2 AND month=?3
        AND NOT EXISTS (SELECT 1 FROM json_each(?8) WHERE value->>'$.ref'=customer_ref) AND EXISTS(SELECT 1 FROM qb_history_report_months WHERE ${canSave})`)
        .bind(...fence,JSON.stringify(refs)),
      persistRechecks,
      env.DB.prepare(`DELETE FROM qb_history_report_dirty WHERE realm=?1 AND generation=?2 AND month=?3
        AND EXISTS(SELECT 1 FROM qb_history_report_months WHERE ${canSave})`).bind(...fence),
      env.DB.prepare(`UPDATE qb_history_report_months SET run_id=?5,source_at=?8,checked_at=?9,next_at=?10,
        source_hash=?11,item_keys=?12,result=?13,verified_run=?5,verified=?14,lease='',lease_until=0,failures=0,last_error='' WHERE ${canSave}`)
        .bind(...fence,run.created_at,checkedAt,next,hash,JSON.stringify(open),JSON.stringify(result),verified?1:0),
    ]);
  } catch(error) {
    const elapsed=Math.min(24*60*60_000,15*60_000*2**Math.min(claim.failures,7));
    const retryAt=Math.max(Date.now()+elapsed,error instanceof ProviderError?error.retryAt:0);
    const message=claim.checked_at?'QuickBooks could not complete the month-end check. The last completed comparison is retained.':
      'QuickBooks could not complete the first month-end check. Strangers will try again automatically.';
    await Promise.all([
      rememberHistoryReadBackoff(env,run.realm,run.generation,error),
      env.DB.prepare(`UPDATE qb_history_report_months SET lease='',lease_until=0,failures=failures+1,last_error=?8,next_at=?9
        WHERE ${owns}`).bind(...fence,message,retryAt).run(),
    ]);
  }
}

// A daily publication has a new id even when every closed-month document is identical.
// Verify the month, attribution and supporting open items against the control's original input.
// Cache that verdict only for this exact immutable publication and report generation.
export async function historyReportsVerifiedForRun(env:Env,runId:string,calendarMonth?:string) {
  const run=await activeRun(env,runId);
  if(!run)return false;
  const newest=latestHistoryReportMonth(run,Date.now());
  if(!newest || (calendarMonth!==undefined && !/^(?:19|20|21)\d\d-(0[1-9]|1[0-2])$/.test(calendarMonth)))return false;
  const month=calendarMonth??newest.from.slice(0,7);
  const period=monthOf(month);
  if(period.to>newest.to || period.from<run.from_day)return false;
  const ctrl=await env.DB.prepare(`SELECT result,checked_at,source_hash,item_keys,verified_run,verified FROM qb_history_report_months
    WHERE realm=?1 AND generation=?2 AND month=?3 AND ${matchesVersion} AND lease='' AND last_error='' AND next_at>?7 AND checked_at>0 AND ${cleanMonth}`)
    .bind(...scopeArgs(run,month),Date.now()).first<Stored>();
  if(!ctrl)return false;
  if(ctrl.verified_run===runId)return !!ctrl.verified;
  const {sales,receivables}=JSON.parse(ctrl.result) as Result;
  if(sales?.status!=='balanced' || receivables?.status!=='balanced' || receivables.providerControl?.status!=='balanced' || !ctrl.source_hash)return false;
  const local=await evidence(env,run,period,JSON.parse(ctrl.item_keys));
  const passes=local.hash===ctrl.source_hash && local.docs.some(d=>d.disposition==='matched' && d.net!==0 && d.net!==null && d.day>=period.from && d.day<=period.to);
  const saved=await env.DB.prepare(`UPDATE qb_history_report_months SET verified_run=?8,verified=?9
    WHERE realm=?1 AND generation=?2 AND month=?3 AND ${matchesVersion} AND checked_at=?7 AND lease='' AND last_error='' AND next_at>?12 AND ${cleanMonth}
    AND EXISTS(SELECT 1 ${scope} AND r.id=?8 AND r.revision=?10 AND a.version=?11)`)
    .bind(...scopeArgs(run,month),ctrl.checked_at,run.id,Number(passes),run.revision,run.automation_version,Date.now()).run();
  return !!saved.meta.changes && passes;
}
export async function historyReportStatus(env:Env,month?:string|null) {
  if(month!==undefined && month!==null && (!/^(?:19|20|21)\d\d-(0[1-9]|1[0-2])$/.test(month) || month>=ukDay(Date.now()).slice(0,7)))
    throw invalid('Choose a completed calendar month.');
  const row=await env.DB.prepare(`WITH company AS (
    SELECT c.realm_id,c.generation,c.version,COALESCE(m.version,0) AS mapping_version,COALESCE(v.version,0) AS link_version,
      r.from_day,r.to_day, EXISTS (SELECT 1 FROM qb_history_automation a WHERE a.id=1 AND a.enabled=1 AND a.realm=c.realm_id AND a.generation=c.generation) AS enabled
    FROM quickbooks_connections c LEFT JOIN quickbooks_environment_mappings m ON m.environment=c.environment AND m.realm_id=c.realm_id
    LEFT JOIN qb_history_link_versions v ON v.realm=c.realm_id AND v.generation=c.generation
    LEFT JOIN qb_history_settings app ON app.id=1 LEFT JOIN qb_history_runs r
      ON r.id=app.active_run AND r.state='published' AND r.realm=c.realm_id AND r.generation=c.generation
    WHERE c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP' AND c.realm_id<>''
  ), scoped AS MATERIALIZED (
    SELECT k.realm,k.generation,k.month,k.checked_at,d.requested_at FROM company c JOIN qb_history_report_months k ON k.realm=c.realm_id AND k.generation=c.generation
      AND k.connection_version=c.version AND k.mapping_version=c.mapping_version AND k.link_version=c.link_version
    LEFT JOIN qb_history_report_dirty d ON d.realm=k.realm AND d.generation=k.generation AND d.month=k.month
    WHERE c.from_day IS NULL OR (k.month||'-01'>=c.from_day AND date(k.month||'-01','+1 month','-1 day')<=c.to_day)
  ), options AS (
    SELECT month FROM (SELECT month FROM scoped ORDER BY month DESC LIMIT 24)
    UNION SELECT month FROM (SELECT month FROM scoped WHERE requested_at IS NOT NULL ORDER BY requested_at,month LIMIT 1)
    UNION SELECT month FROM scoped WHERE month=?1
  ), months AS MATERIALIZED (
    SELECT k.realm,k.generation,k.month,k.checked_at,k.requested_at,(${pendingReportNotice('k.realm','k.generation','k.month')}) AS pending_since
    FROM options o JOIN scoped k ON k.month=o.month ORDER BY k.month DESC
  ), selected AS (SELECT k.checked_at,k.next_at,k.lease_until,k.last_error,k.result,m.month,m.requested_at,m.pending_since
    FROM months m JOIN qb_history_report_months k ON k.realm=m.realm AND k.generation=m.generation AND k.month=m.month
    WHERE (?1='' OR m.month=?1) ORDER BY m.month DESC LIMIT 1)
  SELECT s.month,s.checked_at,s.next_at,s.lease_until,s.last_error,s.result,s.requested_at,s.pending_since,c.enabled,
    (SELECT json_group_array(month) FROM months WHERE checked_at>0) AS available,
    (SELECT json_group_array(month) FROM months WHERE requested_at IS NOT NULL OR pending_since IS NOT NULL) AS rechecking
  FROM company c LEFT JOIN selected s ON 1`).bind(month??'').first<Stored&{enabled:number;available:string;rechecking:string;requested_at:number|null;pending_since:number|null}>();
  if(!row)return null;
  const saved=row.checked_at?JSON.parse(row.result) as Result:null;
  const working=row.lease_until>Date.now(), retrying=!!row.last_error && !!row.enabled;
  const stamps=[row.requested_at,row.pending_since].filter((v):v is number=>v!=null);
  const changedAt=stamps.length?Math.min(...stamps):null;
  const state=!row.enabled?'waiting':changedAt!==null?'rechecking':working?'checking':retrying?'retrying':saved?'ready':'waiting';
  const message=!row.enabled?'Monthly checks resume when automatic history is enabled.':
    row.pending_since!=null?'Waiting for QuickBooks to confirm a transaction’s effective date or finish the updated capture.':
    state==='rechecking'?'This period needs a fresh comparison. Automatic customer links require the updated figures.':
    working?'Checking the closed month against QuickBooks reports.':retrying?row.last_error:
    saved?'Closed calendar month in GBP.':'Waiting for a complete history capture covering a closed month.';
  return {state,period:row.month?monthOf(row.month):null,availablePeriods:JSON.parse(row.available) as string[],
    recheckingPeriods:JSON.parse(row.rechecking) as string[],changedAt,checkedAt:row.checked_at||null,
    retryAt:retrying?row.next_at:null,message,
    sales:saved?.sales??null,receivables:saved?.receivables??null,differences:saved?.differences??[],differenceCount:saved?.differenceCount??0};
}
