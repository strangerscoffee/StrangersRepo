import { type Env, ApiError } from '../http';
import type { Connection } from './connection';
import { HISTORY_TYPES } from './historyProvider';
import { HISTORY_SCOPE_VALID, HISTORY_ROUTING_CTE } from './historyRouting';

export type HistorySurface = 'insights' | 'customers';
export type HistorySettings = {active_run:string;insights:number;customers:number;version:number};
export type HistoryRun = {
  id:string; realm:string; generation:string; connection_version:number; mapping_version:number; link_version:number;
  from_day:string; to_day:string; created_at:number; published_at:number;
  state:'reading'|'ready'|'published'; stage:number; cursor:number; counts:string; checked:number; revision:number;
};

export function publishedHistoryPredicate(surface:HistorySurface) {
  // The only interpolated token comes from this fixed pair; the run ID is always bound.
  const column = surface === 'insights' ? 'insights' : 'customers';
  return `EXISTS (SELECT 1 FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
    WHERE s.id=1 AND s.${column}=1 AND r.id=?1 AND r.state='published' AND ${HISTORY_SCOPE_VALID})`;
}

export async function publishedHistory(env:Env, surface:HistorySurface) {
  const column = surface === 'insights' ? 'insights' : 'customers';
  return env.DB.prepare(`SELECT r.id,r.realm,r.from_day,r.to_day,r.published_at,r.created_at FROM qb_history_settings s
    JOIN qb_history_runs r ON r.id=s.active_run WHERE s.id=1 AND s.${column}=1 AND r.state='published'
    AND ${HISTORY_SCOPE_VALID}`).first<Pick<HistoryRun,'id'|'realm'|'from_day'|'to_day'|'published_at'|'created_at'>>();
}

export const changedHistory = () => new ApiError(409,'quickbooks_history_changed',
  'The history review or its Live account links changed. Open the current review and try again.');

export async function scopedRun(env:Env,id:string) {
  return env.DB.prepare(`SELECT r.* FROM qb_history_runs r WHERE r.id=? AND ${HISTORY_SCOPE_VALID}`).bind(id).first<HistoryRun>();
}

export const reviewPageSize = 30;
const reviewRows = `SELECT kind,doc_number AS number,day,customer_ref AS remoteCustomer,reason,disposition FROM routed
  WHERE disposition<>'matched' ORDER BY day DESC,kind,remote_id LIMIT ?2 OFFSET ?3`;

export async function reviewPage(env:Env, id:string, offset:number) {
  const results=await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(HISTORY_ROUTING_CTE+' '+reviewRows).bind(id,reviewPageSize,offset),
    env.DB.prepare(HISTORY_ROUTING_CTE+" SELECT COUNT(*) AS n FROM routed WHERE disposition<>'matched'").bind(id),
    env.DB.prepare(`SELECT 1 FROM qb_history_runs r WHERE r.id=? AND r.state IN ('ready','published') AND ${HISTORY_SCOPE_VALID}`).bind(id),
  ]);
  if(!results[2].results.length)throw changedHistory();
  const total=Number(results[1].results[0].n);
  return {review:results[0].results,reviewTotal:total,nextOffset:offset+reviewPageSize<total?offset+reviewPageSize:null};
}

export async function matchedPage(env:Env,id:string,offset:number,query:string) {
  const name="COALESCE(NULLIF(TRIM(json_extract(c.data,'$.business')),''),c.id)";
  const filtered=HISTORY_ROUTING_CTE+`, matched AS (
    SELECT h.kind,h.doc_number AS number,h.remote_id AS documentId,h.day,h.customer_ref AS remoteCustomer,
      h.local_id AS localId,${name} AS business,h.net AS netPence,h.method,h.uploaded_report AS uploadedReport
    FROM routed h JOIN wholesale_preview c ON c.kind='customer' AND c.id=h.local_id
    WHERE h.disposition='matched' AND h.approved_owner=h.local_id AND (?2='' OR h.customer_ref=?2 OR h.local_id=?2
      OR h.remote_id=?2 OR instr(lower(h.doc_number),lower(?2))>0 OR instr(lower(${name}),lower(?2))>0)
  )`;
  const results=await env.DB.batch<Record<string,unknown>>([
    env.DB.prepare(filtered+' SELECT * FROM matched ORDER BY day DESC,kind,documentId LIMIT ?3 OFFSET ?4')
      .bind(id,query,reviewPageSize,offset),
    env.DB.prepare(filtered+' SELECT COUNT(*) AS n FROM matched').bind(id,query),
    env.DB.prepare(`SELECT 1 FROM qb_history_runs r WHERE r.id=? AND r.state IN ('ready','published') AND ${HISTORY_SCOPE_VALID}`).bind(id),
  ]);
  if(!results[2].results.length)throw changedHistory();
  const total=Number(results[1].results[0].n);
  return {matches:results[0].results,total,nextOffset:offset+reviewPageSize<total?offset+reviewPageSize:null};
}

const stages=['Invoices','Sales receipts','Credit notes','Refund receipts','Final checks'];
type HistoryDraft = HistoryRun & {directory_cursor:number|null;directory_expected:number|null;directory_complete:number|null};
async function describe(env:Env, run:HistoryDraft, progressOnly:boolean) {
  const readingCustomers=run.state==='reading' && run.stage===4 && run.directory_complete===0;
  const phase=run.state==='ready' ? 'publish' : readingCustomers ? 'directory' : run.stage===4 ? 'verify' : 'documents';
  const savedInStage=readingCustomers ? (run.directory_cursor??1)-1 : run.cursor-1;
  const base={id:run.id,from:run.from_day,to:run.to_day,state:run.state,createdAt:run.created_at,
    publishedAt:run.published_at||null,stage:readingCustomers?`Customer directory · ${savedInStage} customers read`:
      run.state==='reading'?stages[run.stage]:'Reviewed',checked:run.checked,phase,savedInStage,
    stageTotal:readingCustomers?run.directory_expected:JSON.parse(run.counts)[HISTORY_TYPES[run.stage]]??null};
  if(progressOnly)return base;
  const emptyCounts={matched:0,unmatched:0,conflict:0,duplicate:0,unsupported:0};
  if(run.state==='reading') {
    return {...base,counts:emptyCounts,matchedAccounts:0,unmatchedAccounts:0,firstDay:null,lastDay:null,
      netPence:0,headerPence:0,linePence:0,unreconciled:0,review:[],reviewTotal:0};
  }
  const [buckets,totals,review,fence] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(HISTORY_ROUTING_CTE+' SELECT disposition,COUNT(*) AS count FROM routed GROUP BY disposition').bind(run.id),
    env.DB.prepare(HISTORY_ROUTING_CTE+` SELECT
      COUNT(DISTINCT CASE WHEN disposition='matched' THEN local_id END) AS matchedAccounts,
      COUNT(DISTINCT CASE WHEN disposition IN ('conflict','unmatched') THEN NULLIF(customer_ref,'') END) AS unmatchedAccounts,
      MIN(day) AS firstDay, MAX(day) AS lastDay,
      COALESCE(SUM(CASE WHEN disposition='matched' THEN net END),0) AS netPence,
      COALESCE(SUM(CASE WHEN issue='' THEN net END),0) AS headerPence,
      COALESCE(SUM(CASE WHEN issue='' THEN (SELECT SUM(json_extract(j.value,'$.net')) FROM json_each(lines) j) END),0) AS linePence,
      COUNT(CASE WHEN disposition='unsupported' THEN 1 END) AS unreconciled
      FROM routed`).bind(run.id),
    env.DB.prepare(HISTORY_ROUTING_CTE+' '+reviewRows).bind(run.id,reviewPageSize,0),
    env.DB.prepare(`SELECT 1 FROM qb_history_runs r WHERE r.id=? AND ${HISTORY_SCOPE_VALID}`).bind(run.id),
  ]);
  if(!fence.results.length)throw changedHistory();
  const counts={...emptyCounts};
  for(const row of buckets.results) {
    const key=String(row.disposition) as keyof typeof counts;
    if(Object.hasOwn(counts,key))counts[key]=Number(row.count);
  }
  return {...base,counts,...totals.results[0],review:review.results,
    reviewTotal:counts.unmatched+counts.conflict+counts.duplicate+counts.unsupported};
}

export async function historyState(env:Env,progressOnly=false) {
  try { return await readHistoryState(env,progressOnly); }
  catch(error) {
    // A scheduled batch can replace the draft between the settings and reconciliation reads.
    if(!(error instanceof ApiError) || error.code!=='quickbooks_history_changed')throw error;
    return readHistoryState(env,progressOnly);
  }
}

async function readHistoryState(env:Env,progressOnly:boolean) {
  const answers=await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare('SELECT * FROM qb_history_settings WHERE id=1'),
    env.DB.prepare(`SELECT r.*,q.cursor AS directory_cursor,q.expected AS directory_expected,q.complete AS directory_complete
      FROM qb_history_runs r LEFT JOIN qb_history_directory q ON q.run_id=r.id
      WHERE r.state IN ('reading','ready') AND ${HISTORY_SCOPE_VALID}`),
    env.DB.prepare(`SELECT r.* FROM qb_history_runs r JOIN qb_history_settings s ON s.active_run=r.id
       WHERE s.id=1 AND r.state='published' AND ${HISTORY_SCOPE_VALID}`),
    env.DB.prepare(`SELECT m.version FROM quickbooks_environment_mappings m JOIN quickbooks_connections c
      ON c.environment=m.environment AND c.realm_id=m.realm_id WHERE c.environment='production' AND c.status='connected'`),
    env.DB.prepare(`SELECT v.version FROM qb_history_link_versions v JOIN quickbooks_connections c
      ON c.realm_id=v.realm AND c.generation=v.generation WHERE c.environment='production' AND c.status='connected'`),
    env.DB.prepare('SELECT * FROM qb_history_automation WHERE id=1'),
    env.DB.prepare(`SELECT status,country,currency,realm_id,generation,version,company_name FROM quickbooks_connections
      WHERE environment='production'`),
  ]);
  const company=answers[6].results[0] as Pick<Connection,'status'|'country'|'currency'|'realm_id'|'generation'|'version'|'company_name'>|undefined;
  const settings=answers[0].results[0] as unknown as HistorySettings;
  const draft=answers[1].results[0] as unknown as HistoryDraft|undefined;
  const active=answers[2].results[0] as unknown as HistoryRun|undefined;
  const connected=company?.status==='connected'&&company.country==='GB'&&company.currency==='GBP';
  const config=answers[5].results[0];
  const same=!!company && config.realm===company.realm_id && config.generation===company.generation;
  const enabled=same && !!config.enabled;
  const dueSince=Math.max(Number(config.next_at),Number(config.last_attempt),Number(config.last_progress),draft?.created_at||0);
  const overdue=!!(enabled && connected && dueSince && Date.now()-dueSince >= 15*60_000);
  const summary=!progressOnly && active && enabled ? await env.DB.prepare(HISTORY_ROUTING_CTE+` SELECT COUNT(*) AS checked,
    COUNT(*) FILTER (WHERE disposition='matched') AS matched,COUNT(*) FILTER (WHERE disposition='duplicate') AS duplicate,
    COUNT(*) FILTER (WHERE disposition NOT IN ('matched','duplicate')) AS withheld,
    COUNT(*) FILTER (WHERE disposition='matched' AND uploaded_report=1) AS uploaded FROM routed`).bind(active.id).first() : null;
  return {automation:{enabled,version:Number(config.version),from:same?config.from_day:null,
      nextAt:enabled?Number(config.next_at):null,lastSuccess:same?Number(config.last_success):null,
      lastAttempt:enabled?Number(config.last_attempt):null,lastProgress:enabled?Number(config.last_progress):null,
      overdue,error:enabled?config.last_error:'',summary},
    company:company?.company_name||'',realmId:connected?company.realm_id:'',connected,
    connectionVersion:company?.version||0,mappingVersion:Number(answers[3].results[0]?.version||0),linkVersion:Number(answers[4].results[0]?.version||0),version:settings.version,
    insights:!!active&&!!settings.insights,customers:!!active&&!!settings.customers,
    active:active?{id:active.id,from:active.from_day,to:active.to_day,createdAt:active.created_at,publishedAt:active.published_at}:null,
    draft:draft?await describe(env,draft,progressOnly):null};
}
