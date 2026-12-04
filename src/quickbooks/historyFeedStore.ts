import type { Env } from '../http';
import { ukDay } from '../insightsMath';
import { HISTORY_SCOPE_VALID } from './historyRouting';
import { historyMergeIntake } from './historyDeltaMergeIntake';
import { HISTORY_FEED_ENTITIES, type FeedNotice, type HistoryFeedEntity } from './historyFeedTypes';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const EVENT_RETENTION = 90 * DAY;
export interface FeedScope { realm:string; generation:string }
// Recheck this condition at commit time as well as before any remote read.
export const ACTIVE_FEED = `EXISTS(SELECT 1 FROM qb_history_automation a JOIN quickbooks_connections c
  ON c.environment='production' AND c.realm_id=a.realm AND c.generation=a.generation AND c.status='connected'
  AND c.country='GB' AND c.currency='GBP' WHERE a.id=1 AND a.enabled=1 AND a.realm=?1 AND a.generation=?2)`;

export async function activeHistoryFeed(env:Env) {
  return env.DB.prepare(`SELECT a.realm,a.generation FROM qb_history_automation a JOIN quickbooks_connections c
    ON c.environment='production' AND c.realm_id=a.realm AND c.generation=a.generation
    WHERE a.id=1 AND a.enabled=1 AND c.status='connected' AND c.country='GB' AND c.currency='GBP'`).first<FeedScope>();
}

export function feedInserts(env:Env, scope:FeedScope, notices:FeedNotice[], source:'webhook'|'cdc', now:number,
  fence?:{entity:string; lease:string}) {
  const result:D1PreparedStatement[] = [];
  for (let i=0;i<notices.length;i+=200) {
    const segment=notices.slice(i,i+200);
    result.push(env.DB.prepare(`INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,merged_id,source,created_at)
      SELECT ?1,?2,json_extract(n.value,'$.key'),json_extract(n.value,'$.entity'),json_extract(n.value,'$.entityId'),json_extract(n.value,'$.operation'),
        json_extract(n.value,'$.at'),COALESCE(json_extract(n.value,'$.mergedId'),''),?3,?4 FROM json_each(?5) n
      WHERE ${ACTIVE_FEED} ${fence ? `AND EXISTS(SELECT 1 FROM qb_history_feed_cursors WHERE realm=?1 AND generation=?2
        AND entity=?6 AND lease_owner=?7 AND lease_until>?4)` : ''} ON CONFLICT(realm,generation,event_key) DO NOTHING`)
      .bind(scope.realm,scope.generation,source,now,JSON.stringify(segment),...(fence?[fence.entity,fence.lease]:[])));
    if(source==='webhook')result.push(...historyMergeIntake(env,scope,segment,now));
  }
  return result;
}

export async function settleHistoryCaptures(env:Env,scope:FeedScope,now:number) {
  const args = [scope.realm,scope.generation] as const;
  const inventory = `FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
    JOIN qb_history_directory dir ON dir.run_id=r.id AND dir.complete=1
    JOIN qb_history_automation a ON a.id=1 AND a.enabled=1 AND a.from_day=r.from_day AND a.realm=r.realm AND a.generation=r.generation
    WHERE s.id=1 AND r.state='published' AND r.stage=4 AND r.realm=?1 AND r.generation=?2 AND ${HISTORY_SCOPE_VALID}`;
  const snapshot=await env.DB.prepare(`SELECT r.created_at,r.to_day ${inventory}`).bind(...args).first<{created_at:number;to_day:string}>();
  const validCutoff=!!snapshot && Number.isSafeInteger(snapshot.created_at) && snapshot.created_at>0 && snapshot.created_at<=now;
  const cutoffDay=validCutoff ? ukDay(snapshot.created_at) : '';
  // An existing shorter manual preview can be adopted by automation. It covers only
  // its chosen dates and cannot close a later gap or certify absent transactions.
  const baseline=validCutoff && snapshot.to_day>=cutoffDay ? snapshot.created_at : 0;
  const verified=`SELECT r.created_at ${inventory} AND r.to_day>=?5`;
  const statements = [
    env.DB.prepare(`INSERT INTO qb_history_feed_cursors(realm,generation,entity,through_at,capture_after)
      SELECT ?1,?2,j.value,?3,CASE WHEN ?3=0 THEN 1 ELSE 0 END FROM json_each(?4) j WHERE ${ACTIVE_FEED} AND (?3=0 OR ?3=(${verified}))
      ON CONFLICT(realm,generation,entity) DO NOTHING`).bind(...args,baseline,JSON.stringify(HISTORY_FEED_ENTITIES),cutoffDay),
  ];
  if (baseline) {
    statements.push(
      env.DB.prepare(`UPDATE qb_history_feed_events SET state=CASE replay_after_capture WHEN 1 THEN 'queued' ELSE 'done' END,
        processed_at=CASE replay_after_capture WHEN 1 THEN 0 ELSE ?3 END,capture_after=0,replay_after_capture=0,
        lease_owner='',lease_until=0,retry_at=0
        WHERE realm=?1 AND generation=?2 AND event_key IN (SELECT event_key FROM qb_history_feed_events
          WHERE realm=?1 AND generation=?2 AND state='capture' AND capture_after<=?4 ORDER BY capture_after LIMIT 300) AND ?4=(${verified})`).bind(...args,now,baseline,cutoffDay),
      env.DB.prepare(`UPDATE qb_history_feed_cursors SET through_at=MAX(through_at,?3),capture_after=0,retry_at=0,attempts=0
        WHERE realm=?1 AND generation=?2 AND capture_after BETWEEN 1 AND ?3 AND lease_until<=?4 AND ?3=(${verified})`).bind(...args,baseline,now,cutoffDay),
    );
  }
  await env.DB.batch(statements);
}

export async function scheduleHistoryCapture(env:Env,scope:FeedScope,now:number) {
  // Share the existing verified capture. Bursts coalesce, and a failed provider or work
  // already holding the automation lease keeps its own retry time.
  await env.DB.prepare(`UPDATE qb_history_automation SET next_at=MAX(?3,last_success+?4) WHERE id=1 AND enabled=1
    AND realm=?1 AND generation=?2 AND lease_until<=?3 AND failures=0 AND next_at>MAX(?3,last_success+?4)
    AND EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at<=?3)
    AND (EXISTS(SELECT 1 FROM qb_history_feed_events WHERE realm=?1 AND generation=?2 AND state='capture' AND capture_after<=?3)
      OR EXISTS(SELECT 1 FROM qb_history_feed_cursors WHERE realm=?1 AND generation=?2 AND capture_after>0))
    AND ${ACTIVE_FEED}`).bind(scope.realm,scope.generation,now,60*MINUTE).run();
}

export async function pruneHistoryEvents(env:Env,now:number) {
  // The partial index covers this bounded sweep for retired companies as well as the
  // active one. Identity and merge evidence have their own durable, scoped records.
  await env.DB.prepare(`DELETE FROM qb_history_feed_events WHERE (realm,generation,event_key) IN (
    SELECT realm,generation,event_key FROM qb_history_feed_events WHERE state='done' AND processed_at>0 AND processed_at<?1
      ORDER BY processed_at LIMIT 500) AND state='done' AND processed_at<?1`).bind(now-EVENT_RETENTION).run();
}

interface Checkpoint { entity:HistoryFeedEntity; through_at:number; last_checked_at:number; capture_after:number; retry_at:number; attempts:number }
export async function historyFeedStatus(env:Env,realm:string,generation:string) {
  const bind = [realm,generation] as const;
  const company=`EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment='production' AND status='connected'
    AND country='GB' AND currency='GBP' AND realm_id=?1 AND generation=?2)`;
  const [summary,cursors] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM qb_history_feed_events WHERE realm=?1 AND generation=?2 AND state IN ('queued','capture')) AS pending,
      (SELECT MAX(event_at) FROM qb_history_feed_events WHERE realm=?1 AND generation=?2 AND source='webhook') AS lastEventAt,
      (SELECT MAX(processed_at) FROM qb_history_feed_events WHERE realm=?1 AND generation=?2) AS lastProcessedAt,
      EXISTS(SELECT 1 FROM qb_history_feed_events WHERE realm=?1 AND generation=?2 AND state='capture') AS waiting,
      (SELECT retry_at FROM qb_history_feed_state WHERE realm=?1 AND generation=?2) AS retryAt WHERE ${company}`).bind(...bind),
    env.DB.prepare(`SELECT entity,through_at,last_checked_at,capture_after,retry_at,attempts FROM qb_history_feed_cursors
      WHERE realm=?1 AND generation=?2 AND ${company} ORDER BY entity`).bind(...bind),
  ]);
  const item=summary.results[0], now=Date.now(), millis=(v:unknown)=>typeof v==='number' && v>0 ? v : null;
  const checkpoints=(cursors.results as unknown as Checkpoint[]).map(check=>({
    entity:check.entity,checkedThrough:millis(check.through_at),lastCheckedAt:millis(check.last_checked_at),
    awaitingCapture:!!check.capture_after,retryAt:check.attempts && check.retry_at>now ? millis(check.retry_at) : null,
  }));
  return {pending:Number(item?.pending)||0,lastEventAt:millis(item?.lastEventAt),lastProcessedAt:millis(item?.lastProcessedAt),
    waitingForCapture:!!item?.waiting||checkpoints.some(check=>check.awaitingCapture),
    retryAt:Number(item?.retryAt)>now ? millis(item?.retryAt) : null, checkpoints};
}
