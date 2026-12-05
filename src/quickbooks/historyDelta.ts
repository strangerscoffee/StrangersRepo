import { type Env } from '../http';
import { machineRequest } from './jobs';
import { HISTORY_TYPES } from './historyProvider';
import { ProviderError } from './connection';
import {historyReadsPaused,rememberHistoryReadBackoff} from './historyReadBackoff';
import { activeDeltaCapture, deltaScope, observationScope, scopeProof, reconcileHistoryDelta, type Capture, type Scope } from './historyDeltaCompare';
import { deltaReader, numeric, validDay, verifyMerge, type Guard } from './historyDeltaObservations';

export {historyDeltaStatus,reconcileHistoryDelta,verifiedHistoryDeltaRun} from './historyDeltaCompare';
export {applyHistoryChange} from './historyDeltaObservations';
const minute=60_000;
type Period=Scope&{customerRef:string;from:string;to:string};
type Task=Period&{requested:number;stage:number;cursor:number;attempts:number;lease:string};

export async function requestHistoryPeriodRecheck(env:Env,period:Period,requestedAt:number) {
  const {realm,generation,customerRef,from,to}=period;
  if(!numeric(customerRef)||!validDay(from)||!validDay(to)||from>to||Date.parse(to)-Date.parse(from)>31*86_400_000
    ||!Number.isSafeInteger(requestedAt)||requestedAt<=0)return false;
  // A newer request cannot interrupt an in-flight scan. Confirm that this
  // request (or a newer one) actually reached the durable scan table.
  const [,accepted]=await env.DB.batch([
    env.DB.prepare(`INSERT INTO qb_history_delta_periods(realm,generation,customer_ref,from_day,to_day,requested)
    SELECT ?1,?2,?3,?4,?5,?6 WHERE ${deltaScope}
    ON CONFLICT(realm,generation,customer_ref,from_day,to_day) DO UPDATE SET stage=0,cursor=1,requested=excluded.requested,
      next_at=0,lease='',attempts=0 WHERE stage=4 AND excluded.requested>requested`)
      .bind(realm,generation,customerRef,from,to,requestedAt),
    env.DB.prepare(`SELECT 1 FROM qb_history_delta_periods WHERE realm=?1 AND generation=?2
      AND customer_ref=?3 AND from_day=?4 AND to_day=?5 AND requested>=?6`)
      .bind(realm,generation,customerRef,from,to,requestedAt),
  ]);
  return accepted.results.length>0;
}
async function periodCheck(env:Env,req:Request,run:Capture){
  const now=Date.now(),lease=crypto.randomUUID();
  const task=await env.DB.prepare(`UPDATE qb_history_delta_periods SET lease=?3,next_at=?4 WHERE (realm,generation,customer_ref,from_day,to_day)=
    (SELECT realm,generation,customer_ref,from_day,to_day FROM qb_history_delta_periods
      WHERE realm=?1 AND generation=?2 AND stage<4 AND next_at<=?5 AND ${deltaScope}
        AND NOT EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at>?5) ORDER BY next_at,requested LIMIT 1)
    RETURNING realm,generation,customer_ref AS customerRef,from_day AS "from",to_day AS "to",requested,stage,cursor,attempts,lease`)
    .bind(run.realm,run.generation,lease,now+3*minute,now).first<Task>();
  if(!task)return;
  const owner=`realm=?1 AND generation=?2 AND customer_ref=?3 AND from_day=?4 AND to_day=?5 AND lease=?6`;
  const args=[task.realm,task.generation,task.customerRef,task.from,task.to,task.lease];
  try{
    const reader=await deltaReader(req,env,run),kind=HISTORY_TYPES[task.stage],size=12;
    // This is a targeted second look prompted by a report total. No page or missing row
    // here establishes a deletion; the full, independently verified inventory controls that.
    const query=`SELECT * FROM ${kind} WHERE CustomerRef = '${task.customerRef}' AND TxnDate >= '${task.from}' AND TxnDate <= '${task.to}' ORDERBY MetaData.CreateTime STARTPOSITION ${task.cursor} MAXRESULTS ${size}`;
    const reply=await reader.read('/query?minorversion=75&query='+encodeURIComponent(query));
    const page=reply?.QueryResponse,rows=page?.[kind]??[];
    const envelope=page&&typeof page==='object'&&!Array.isArray(page)&&[false,'false',undefined].includes(page.sparse)
      &&Object.keys(page).every(key=>key===kind||['sparse','startPosition','maxResults','totalCount','time','domain'].includes(key));
    if(reply?.Fault||!envelope||!Array.isArray(rows)||rows.length>size||
      (page.startPosition!==undefined&&Number(page.startPosition)!==task.cursor&&!(Number(page.startPosition)===0&&!rows.length))||
      (page.maxResults!==undefined&&(!Number.isSafeInteger(Number(page.maxResults))||Number(page.maxResults)<rows.length))||
      new Set(rows.map(row=>row?.Id)).size!==rows.length||rows.some(row=>!numeric(row?.Id)||![false,'false',undefined].includes(row.sparse)||
        row.CustomerRef?.value!==task.customerRef||!validDay(row.TxnDate)||row.TxnDate<task.from||row.TxnDate>task.to))
      throw new Error('Incomplete scoped QuickBooks query');
    await reader.check();
    const guard:Guard={sql:`${deltaScope} AND EXISTS(SELECT 1 FROM qb_history_delta_periods
      WHERE realm=?1 AND generation=?2 AND lease=?3 AND customer_ref=?4 AND next_at>MAX(?5,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)))
      AND ${observationScope}`,
      args:[task.realm,task.generation,task.lease,task.customerRef,Date.now(),scopeProof(run)]};
    // A filtered list nominates IDs. Only independent point reads can change ownership evidence.
    const ids=JSON.stringify([...new Set(rows.map(row=>row.Id))]);
    await env.DB.prepare(`INSERT OR IGNORE INTO qb_history_feed_events
      (realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at)
      SELECT ?1,?2,'period:'||?7||':'||?8||':'||?9||':'||value,?9,value,'update',?5,'recheck',?5
      FROM json_each(?10) WHERE ${guard.sql}`).bind(...guard.args,task.from,task.requested,kind,ids).run();
    // Always request one more page after a nonempty one; some provider pages are shorter than MAXRESULTS.
    const done=rows.length===0,stage=task.stage+Number(done);
    await env.DB.batch([
      env.DB.prepare(`UPDATE qb_history_delta_periods SET stage=?7,cursor=?8,attempts=0,lease='',next_at=0
        WHERE ${owner} AND ${deltaScope}`).bind(...args,stage,done?1:task.cursor+rows.length),
      env.DB.prepare(`UPDATE qb_history_automation SET next_at=MAX(?3,last_success+3600000) WHERE realm=?1 AND generation=?2 AND enabled=1
        AND lease_until<=?3 AND next_at>MAX(?3,last_success+3600000) AND ${deltaScope}
        AND NOT EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at>?3)
        AND failures=0 AND changes()=1 AND ?4=4`).bind(run.realm,run.generation,now,stage),
    ]);
  }catch(error){
    await rememberHistoryReadBackoff(env,run.realm,run.generation,error);
    const retry=Date.now()+Math.min(24*60*minute,15*minute*2**Math.min(7,task.attempts));
    await env.DB.batch([
      env.DB.prepare(`UPDATE qb_history_delta_periods SET attempts=attempts+1,lease='',next_at=?7 WHERE ${owner}`)
        .bind(...args,Math.max(retry,error instanceof ProviderError?error.retryAt:0)),
      // A provider can decline a filter for an entity or UK configuration. The full capture remains authoritative.
      env.DB.prepare(`UPDATE qb_history_automation SET next_at=MAX(?3,last_success+3600000) WHERE realm=?1 AND generation=?2 AND enabled=1
        AND lease_until<=?3 AND next_at>MAX(?3,last_success+3600000) AND ${deltaScope}
        AND NOT EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at>?3)
        AND failures=0 AND changes()=1 AND ?4=0`).bind(run.realm,run.generation,now,task.attempts),
    ]);
  }
}
/** Scheduled invocations share a conservative budget with queue receipt and acknowledgement. */
export function runHistoryComparison(env:Env,maxPages=4){
  const limit=Number.isSafeInteger(maxPages)?Math.max(1,Math.min(4,maxPages)):4;
  return reconcileHistoryDelta(env,undefined,limit,34);
}
export async function runHistoryFollowup(env:Env,kind:'merge'|'period',req=machineRequest(env)){
  const run=await activeDeltaCapture(env);
  if(!run||await historyReadsPaused(env,run.realm,run.generation))return;
  if(kind==='merge')await verifyMerge(env,req,run);
  else await periodCheck(env,req,run);
}
export async function runHistoryDelta(env:Env,req=machineRequest(env)){
  await reconcileHistoryDelta(env);
  try{await runHistoryFollowup(env,'merge',req);}
  finally{await runHistoryFollowup(env,'period',req);}
}
