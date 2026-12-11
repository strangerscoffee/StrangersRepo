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
// A valid empty page still returns its exact total. A missing or retired run returns no
// row at all. Counts, pages, and the connection fence all see the same SQLite snapshot.
export const activePublication = `r.state='published' AND EXISTS (
  SELECT 1 FROM qb_history_settings s WHERE s.id=1 AND s.active_run=r.id
)`;
const reviewFields='kind,doc_number AS number,day,customer_ref AS remoteCustomer,reason,disposition';
const reviewOrder='day DESC,kind,documentId';
const matchName="COALESCE(NULLIF(TRIM(json_extract(c.data,'$.business')),''),c.id)";
const matchRows=`SELECT h.kind,h.doc_number AS number,h.remote_id AS documentId,h.day,h.customer_ref AS remoteCustomer,
    h.local_id AS localId,${matchName} AS business,h.net AS netPence,h.method,h.uploaded_report AS uploadedReport
  FROM routed h JOIN wholesale_preview c ON c.kind='customer' AND c.id=h.approved_owner
  WHERE h.disposition='matched' AND h.approved_owner=h.local_id AND (?4='' OR h.customer_ref=?4 OR h.approved_owner=?4
    OR h.remote_id=?4 OR instr(lower(h.doc_number),lower(?4))>0 OR instr(lower(${matchName}),lower(?4))>0)`;
const reviewRows=`SELECT ${reviewFields},remote_id AS documentId FROM routed WHERE disposition<>'matched'`;

async function readReviewPage(env:Env,id:string,offset:number,selection:string,...filters:string[]) {
  const {results}=await env.DB.prepare(HISTORY_ROUTING_CTE+`, filtered AS MATERIALIZED (${selection}),
    page AS (SELECT * FROM filtered ORDER BY ${reviewOrder} LIMIT ?2 OFFSET ?3),
    total AS (SELECT COUNT(*) AS count FROM filtered)
    SELECT total.count AS pageTotal,page.* FROM run_scope r CROSS JOIN total LEFT JOIN page ON true
    WHERE r.current_scope AND ((r.state='ready' AND COALESCE(json_extract(r.counts,'$.needsRepair'),0)=0) OR (${activePublication}))
    ORDER BY page.day DESC,page.kind,page.documentId`)
    .bind(id,reviewPageSize,offset,...filters).all<Record<string,unknown>>();
  if(!results.length)throw changedHistory();
  const total=Number(results[0].pageTotal);
  const rows=results.filter(row=>row.kind!==null).map(({pageTotal,...row})=>row);
  return {rows,total,nextOffset:offset+rows.length<total?offset+rows.length:null};
}

export async function reviewPage(env:Env,id:string,offset:number) {
  const {rows,total,nextOffset}=await readReviewPage(env,id,offset,reviewRows);
  return {review:rows.map(({documentId,...row})=>row),reviewTotal:total,nextOffset};
}

export async function matchedPage(env:Env,id:string,offset:number,query:string) {
  // approved_owner gives the customer join a concrete indexed key. The live routing
  // check independently rules out changed ownership, duplicate sales and lost evidence.
  const {rows,total,nextOffset}=await readReviewPage(env,id,offset,matchRows,query);
  return {matches:rows,total,nextOffset};
}

const dispositions=['matched','unmatched','conflict','duplicate','unsupported'] as const;
const dispositionCounts=dispositions.map(key=>`COUNT(*) FILTER (WHERE disposition='${key}') AS ${key}`).join(',');

const stages=['Invoices','Sales receipts','Credit notes','Refund receipts','Final checks'];
type HistoryDraft = HistoryRun & {directory_cursor:number|null;directory_expected:number|null;directory_complete:number|null};
async function describe(env:Env, run:HistoryDraft, progressOnly:boolean) {
  const readingCustomers=run.state==='reading' && run.stage===4 && run.directory_complete===0;
  const countsByType=JSON.parse(run.counts);
  const phase=run.state==='ready' ? (countsByType.needsRepair ? 'repair' : 'publish') : readingCustomers ? 'directory' : run.stage===4 ? 'verify' : 'documents';
  const savedInStage=readingCustomers ? (run.directory_cursor??1)-1 : run.cursor-1;
  const base={id:run.id,from:run.from_day,to:run.to_day,state:run.state,createdAt:run.created_at,
    publishedAt:run.published_at||null,stage:readingCustomers?`Customer directory · ${savedInStage} customers read`:
      run.state==='reading'?stages[run.stage]:'Reviewed',checked:run.checked,phase,savedInStage,
    stageTotal:readingCustomers?run.directory_expected:countsByType[HISTORY_TYPES[run.stage]]??null};
  if(progressOnly)return base;
  const emptyCounts={matched:0,unmatched:0,conflict:0,duplicate:0,unsupported:0};
  if(run.state==='reading' || phase==='repair') {
    return {...base,counts:emptyCounts,matchedAccounts:0,unmatchedAccounts:0,firstDay:null,lastDay:null,
      netPence:0,headerPence:0,linePence:0,unreconciled:0,review:[],reviewTotal:0};
  }
  const result=await env.DB.prepare(HISTORY_ROUTING_CTE+`, reviewed AS MATERIALIZED (
      SELECT kind,remote_id,doc_number,day,customer_ref,disposition,reason,local_id,net,issue,
        CASE WHEN issue='' THEN (SELECT SUM(json_extract(j.value,'$.net')) FILTER (WHERE j.type='object')
          FROM json_each(CASE WHEN json_valid(lines) THEN lines ELSE '[]' END) j) END AS lineNet
      FROM routed
    ), page AS (
      SELECT ${reviewFields} FROM reviewed WHERE disposition<>'matched' ORDER BY day DESC,kind,remote_id LIMIT ?2
    ), totals AS (
      SELECT ${dispositionCounts},
        COUNT(DISTINCT CASE WHEN disposition='matched' THEN local_id END) AS matchedAccounts,
        COUNT(DISTINCT CASE WHEN disposition IN ('conflict','unmatched') THEN NULLIF(customer_ref,'') END) AS unmatchedAccounts,
        MIN(day) AS firstDay,MAX(day) AS lastDay,
        COALESCE(SUM(net) FILTER (WHERE disposition='matched'),0) AS netPence,
        COALESCE(SUM(net) FILTER (WHERE issue=''),0) AS headerPence,COALESCE(SUM(lineNet),0) AS linePence FROM reviewed
    )
    SELECT totals.*,(SELECT json_group_array(json_object('kind',kind,'documents',documents,'matched',matched,'netPence',netPence)) FROM (
      SELECT kind,COUNT(*) AS documents,COUNT(*) FILTER (WHERE disposition='matched') AS matched,
        COALESCE(SUM(net) FILTER (WHERE disposition='matched'),0) AS netPence FROM reviewed GROUP BY kind
      )) AS documentTotals,(SELECT json_group_array(json_object('kind',kind,'number',number,'day',day,
      'remoteCustomer',remoteCustomer,'reason',reason,'disposition',disposition)) FROM page) AS review
    FROM run_scope r CROSS JOIN totals WHERE r.current_scope AND r.state='ready'`).bind(run.id,reviewPageSize)
    .first<Record<string,unknown>>();
  if(!result)throw changedHistory();
  const {matched,unmatched,conflict,duplicate,unsupported,review,documentTotals,...totals}=result;
  const counts={matched:Number(matched),unmatched:Number(unmatched),conflict:Number(conflict),
    duplicate:Number(duplicate),unsupported:Number(unsupported)};
  return {...base,counts,...totals,unreconciled:counts.unsupported,review:JSON.parse(String(review)),documentTotals:JSON.parse(String(documentTotals)),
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
    env.DB.prepare(`SELECT a.*,w.enabled_since AS enabled_since FROM qb_history_automation a
      LEFT JOIN qb_history_feed_watch w ON w.realm=a.realm AND w.generation=a.generation WHERE a.id=1`),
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
  // Only fall back to the enable window when no scheduler timing exists. A newer
  // feed-watch start must not hide an overdue scheduler attempt or retry.
  const scheduledSince=Math.max(Number(config.next_at),Number(config.last_attempt),Number(config.last_progress),draft?.created_at||0);
  const dueSince=scheduledSince || Number(config.enabled_since) || 0;
  const overdue=!!(enabled && connected && dueSince && Date.now()-dueSince >= 15*60_000);
  const showSummary=!progressOnly && active && enabled;
  const outcomes=showSummary ? await env.DB.prepare(HISTORY_ROUTING_CTE+`, reviewed AS MATERIALIZED (
      SELECT disposition,uploaded_report FROM routed
    ), totals AS (
      SELECT COUNT(*) AS checked,${dispositionCounts},
        COUNT(*) FILTER (WHERE disposition='matched' AND uploaded_report=1) AS uploaded FROM reviewed
    )
    SELECT totals.*,unmatched+conflict+unsupported AS withheld,p.released AS autoReleased,p.previous_at AS previousPublishedAt
    FROM run_scope r CROSS JOIN totals LEFT JOIN qb_history_publication_checks p ON p.run_id=r.id
    WHERE r.current_scope AND ${activePublication}`).bind(active.id).first<Record<string,number|null>>() : null;
  if(showSummary && !outcomes)throw changedHistory();
  const {autoReleased,previousPublishedAt,...counts}=outcomes??{};
  const release=outcomes?{count:autoReleased,previousPublishedAt}:null;
  return {automation:{enabled,version:Number(config.version),from:same?config.from_day:null,
      nextAt:enabled?Number(config.next_at):null,lastSuccess:same?Number(config.last_success):null,
      lastAttempt:enabled?Number(config.last_attempt):null,lastProgress:enabled?Number(config.last_progress):null,
      overdue,error:enabled?config.last_error:'',summary:outcomes?counts:null,release},
    company:company?.company_name||'',realmId:connected?company.realm_id:'',connected,
    connectionVersion:company?.version||0,mappingVersion:Number(answers[3].results[0]?.version||0),linkVersion:Number(answers[4].results[0]?.version||0),version:settings.version,
    insights:!!active&&!!settings.insights,customers:!!active&&!!settings.customers,
    active:active?{id:active.id,from:active.from_day,to:active.to_day,createdAt:active.created_at,publishedAt:active.published_at}:null,
    draft:draft?await describe(env,draft,progressOnly):null};
}
