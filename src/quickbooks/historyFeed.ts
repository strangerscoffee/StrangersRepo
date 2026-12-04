import { ApiError, type Env } from '../http';
import { connection, ProviderError, resourceReader } from './connection';
import { machineRequest } from './jobs';
import { applyHistoryChange } from './historyDelta';
import { readHistoryCdc } from './historyFeedCdc';
import { rememberHistoryReadBackoff } from './historyReadBackoff';
import { ACTIVE_FEED, DAY, EVENT_RETENTION, MINUTE, activeHistoryFeed, feedInserts, scheduleHistoryCapture, settleHistoryCaptures, type FeedScope } from './historyFeedStore';
import type { HistoryFeedChange, HistoryFeedEntity, HistoryOperation } from './historyFeedTypes';
export { historyFeedStatus } from './historyFeedStore';

const leaseFor = 3*MINUTE;
const cooldown = (error:unknown, attempts:number, now:number) => Math.max(
  error instanceof ProviderError && (error.providerStatus === 429 || error.providerStatus >= 500) ? error.retryAt : 0,
  now + Math.min(4*60*MINUTE, 5*MINUTE*2**Math.min(attempts-1,6)),
);

interface Pending {
  event_key:string; entity:HistoryFeedEntity; entity_id:string; event_at:number; merged_id:string;
  operation:HistoryOperation; source:HistoryFeedChange['source']; attempts:number;
}
async function processNotice(env:Env, req:Request, scope:FeedScope) {
  const start=Date.now(), lease=crypto.randomUUID(), due=`realm=?1 AND generation=?2 AND state='queued' AND retry_at<=?3 AND lease_until<=?3`;
  const row=await env.DB.prepare(`UPDATE qb_history_feed_events SET lease_owner=?4,lease_until=?5,attempts=attempts+1
    WHERE realm=?1 AND generation=?2 AND event_key=(SELECT event_key FROM qb_history_feed_events WHERE ${due}
      ORDER BY created_at,event_key LIMIT 1) AND ${due} AND ${ACTIVE_FEED}
      AND EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at<=?3)
    RETURNING event_key,entity,entity_id,event_at,merged_id,operation,source,attempts`)
    .bind(scope.realm,scope.generation,start,lease,start+leaseFor).first<Pending>();
  if (!row) return false;
  const owned=`realm=?1 AND generation=?2 AND event_key=?3 AND lease_owner=?4 AND lease_until>?5 AND ${ACTIVE_FEED}`;
  const args=[scope.realm,scope.generation,row.event_key,lease] as const;
  const change:HistoryFeedChange={...scope, key:row.event_key,lease,entity:row.entity,id:row.entity_id,
    eventAt:row.event_at,operation:row.operation,source:row.source,...(row.merged_id?{mergedId:row.merged_id}:{})};
  try {
    const outcome=await applyHistoryChange(req,env,change), now=Date.now();
    const replay=outcome==='retry-after-capture',waiting=replay||outcome==='full-capture';
    // A signed merge carries relationship evidence absent from a broad inventory. If the
    // baseline is unavailable, keep that original event for an independent point read.
    const delay=replay&&row.attempts>1?Math.min(DAY,60*MINUTE*2**Math.min(row.attempts-2,5)):0;
    await env.DB.prepare(`UPDATE qb_history_feed_events SET state=?6,capture_after=?7,processed_at=?8,
      replay_after_capture=?9,lease_owner='',lease_until=0,retry_at=0 WHERE ${owned}`)
      .bind(...args,now,waiting?'capture':'done',waiting?now+delay:0,waiting?0:now,Number(replay)).run();
  } catch(error) {
    const now=Date.now(), retry=cooldown(error,row.attempts,now);
    await rememberHistoryReadBackoff(env,scope.realm,scope.generation,error);
    await env.DB.prepare(`UPDATE qb_history_feed_events SET retry_at=?6,lease_owner='',lease_until=0 WHERE ${owned}`).bind(...args,now,retry).run();
    return !(error instanceof ProviderError && (error.providerStatus===429 || error.providerStatus>=500));
  }
  return true;
}

async function drain(env:Env,req:Request,scope:FeedScope,limit:number) {
  const now=Date.now(), lease=crypto.randomUUID();
  const locked=await env.DB.prepare(`INSERT INTO qb_history_feed_state(realm,generation,lease_owner,lease_until)
    SELECT ?1,?2,?3,?4 WHERE ${ACTIVE_FEED} ON CONFLICT(realm,generation) DO UPDATE SET
      lease_owner=excluded.lease_owner,lease_until=excluded.lease_until
    WHERE qb_history_feed_state.lease_until<=?5 AND qb_history_feed_state.retry_at<=?5
    RETURNING lease_owner`).bind(scope.realm,scope.generation,lease,now+leaseFor,now).first();
  if (!locked) return;
  try {
    // Imported new sales can share a full capture. Any possible change to a known sale,
    // and every independent discrepancy check, still needs its own verified point read.
    const bulk=`realm=?1 AND generation=?2 AND state='queued' AND lease_until<=?3 AND retry_at<=?3 AND event_at>=?4
      AND source IN ('webhook','cdc') AND operation='create' AND entity IN ('Invoice','SalesReceipt','CreditMemo','RefundReceipt')
      AND NOT EXISTS(SELECT 1 FROM qb_history_docs d WHERE d.run_id=(SELECT active_run FROM qb_history_settings WHERE id=1)
        AND d.kind=qb_history_feed_events.entity AND d.remote_id=qb_history_feed_events.entity_id)`;
    await env.DB.prepare(`UPDATE qb_history_feed_events SET state='capture',capture_after=?3,lease_owner='',lease_until=0
      WHERE realm=?1 AND generation=?2 AND event_key IN (SELECT event_key FROM qb_history_feed_events WHERE ${bulk}
        ORDER BY created_at,event_key LIMIT 200)
      AND EXISTS(SELECT 1 FROM qb_history_feed_events WHERE ${bulk} LIMIT 1 OFFSET 31) AND ${ACTIVE_FEED}`)
      .bind(scope.realm,scope.generation,now,now-EVENT_RETENTION).run();
    for(let n=0;n<limit;n++) if(!await processNotice(env,req,scope)) break;
    await scheduleHistoryCapture(env,scope,Date.now());
  } finally {
    await env.DB.prepare(`UPDATE qb_history_feed_state SET lease_owner='',lease_until=0
      WHERE realm=? AND generation=? AND lease_owner=?`).bind(scope.realm,scope.generation,lease).run();
  }
}

/** Called in waitUntil after a signed webhook's durable insert (and on cron for missed wakes). */
export async function drainHistoryEvents(env:Env,req=machineRequest(env)) {
  const scope=await activeHistoryFeed(env);
  if(scope) await drain(env,req,scope,2);
}

interface Cursor { entity:HistoryFeedEntity; through_at:number; attempts:number }
async function pollOneEntity(env:Env,req:Request,scope:FeedScope,now:number) {
  const lease=crypto.randomUUID(), due=`realm=?1 AND generation=?2 AND capture_after=0 AND retry_at<=?3 AND lease_until<=?3`;
  const cursor=await env.DB.prepare(`UPDATE qb_history_feed_cursors SET lease_owner=?4,lease_until=?5
    WHERE realm=?1 AND generation=?2 AND entity=(SELECT entity FROM qb_history_feed_cursors WHERE ${due}
      ORDER BY last_checked_at,retry_at,entity LIMIT 1) AND ${due} AND ${ACTIVE_FEED}
      AND EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at<=?3)
    RETURNING entity,through_at,attempts`).bind(scope.realm,scope.generation,now,lease,now+leaseFor).first<Cursor>();
  if(!cursor) return;
  const guard=`realm=?1 AND generation=?2 AND entity=?3 AND lease_owner=?4 AND lease_until>?5 AND ${ACTIVE_FEED}`;
  const key=[scope.realm,scope.generation,cursor.entity,lease] as const;
  const requireCapture=(at:number)=>env.DB.prepare(`UPDATE qb_history_feed_cursors SET capture_after=?5,last_checked_at=?5,
    lease_owner='',lease_until=0 WHERE ${guard}`).bind(...key,at).run();
  try {
    const from=cursor.through_at-5*MINUTE;
    if (from <= now-30*DAY) { await requireCapture(now); return; }
    const company=await connection(env,'production');
    if (company.realm_id!==scope.realm || company.generation!==scope.generation) return;
    const reader=await resourceReader(req,env,company);
    const response=await reader.read('/cdc?entities='+cursor.entity+'&changedSince='+encodeURIComponent(new Date(from).toISOString())+'&minorversion=75');
    const page=readHistoryCdc(response,cursor.entity,from,now);
    await reader.check();
    const finished=Date.now();
    if(!page.complete){await requireCapture(finished);return;}
    if (page.through < cursor.through_at) throw new ApiError(503,'quickbooks_history_cdc_incomplete','Waiting for a current QuickBooks change page.');
    // Advance the enumeration watermark only in the transaction that stores every ID.
    // Per-event leases independently acknowledge verified work; an outage cannot skip it.
    await env.DB.batch([...feedInserts(env,scope,page.notices,'cdc',finished,{entity:cursor.entity,lease}),
      env.DB.prepare(`INSERT INTO qb_history_feed_health(realm,generation,entity,catchup_at,catchup_through)
        SELECT realm,generation,entity,?5,?6 FROM qb_history_feed_cursors WHERE ${guard}
        ON CONFLICT(realm,generation,entity) DO UPDATE SET catchup_at=excluded.catchup_at,catchup_through=excluded.catchup_through
        WHERE excluded.catchup_at>=catchup_at`).bind(...key,finished,page.through),
      env.DB.prepare(`UPDATE qb_history_feed_cursors SET through_at=?6,last_checked_at=?5,retry_at=?7,attempts=0,
        lease_owner='',lease_until=0 WHERE ${guard}`).bind(...key,finished,page.through,finished+DAY)]);
  } catch(error) {
    const finished=Date.now(), retry=cooldown(error,cursor.attempts+1,finished);
    await rememberHistoryReadBackoff(env,scope.realm,scope.generation,error);
    // A large response may exceed the shared read client's byte limit before it can be
    // classified as saturated. Repeated incomplete reads recover via the paged inventory.
    const capture=error instanceof ApiError && error.code==='quickbooks_read_too_large' || cursor.attempts>=2 && (error instanceof ProviderError ? error.providerStatus>=500 : error instanceof ApiError && error.code==='quickbooks_history_cdc_incomplete');
    await env.DB.prepare(`UPDATE qb_history_feed_cursors SET retry_at=?6,attempts=attempts+1,last_checked_at=?5,
      capture_after=?7,lease_owner='',lease_until=0 WHERE ${guard}`).bind(...key,finished,retry,capture?finished:0).run();
  }
}

export async function runHistoryFeed(env:Env,req=machineRequest(env)) {
  const scope=await activeHistoryFeed(env);
  if (!scope) return;
  await settleHistoryCaptures(env,scope,Date.now());
  await drain(env,req,scope,1);
  await pollOneEntity(env,req,scope,Date.now());
  await scheduleHistoryCapture(env,scope,Date.now());
}
