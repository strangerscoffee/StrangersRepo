// Signed merge hints can immediately quarantine old-account sales. A hint never grants an account an alias.
// Keep this work local and indexed so the webhook can acknowledge without contacting Intuit.
import type {Env} from '../http';
import {ukDay} from '../insightsMath';
import {HISTORY_SCOPE_VALID} from './historyRouting';
import type {FeedNotice} from './historyFeedTypes';

type Company={realm:string;generation:string};
type Receipt=Pick<FeedNotice,'entity'|'entityId'|'operation'|'key'|'at'|'mergedId'>;
const id=(value:unknown):value is string=>typeof value==='string'&&/^\d{1,32}$/.test(value);
const live=`EXISTS(SELECT 1 FROM qb_history_automation a JOIN quickbooks_connections c ON c.environment='production'
  AND c.realm_id=a.realm AND c.generation=a.generation AND c.status='connected' AND c.country='GB' AND c.currency='GBP'
  WHERE a.id=1 AND a.enabled=1 AND a.realm=?1 AND a.generation=?2)`;
const cohort=`WITH received AS (SELECT j.value->>'$.key' AS event_key,j.value->>'$.source' AS source_id,
  j.value->>'$.survivor' AS survivor_id,j.value->>'$.at' AS occurred_at,j.value->>'$.day' AS event_day FROM json_each(?3) j JOIN qb_history_feed_events f ON f.realm=?1 AND f.generation=?2
    AND f.source='webhook' AND f.entity='Customer' AND f.operation='merge' AND f.event_key=j.value->>'$.key'
    AND f.merged_id=j.value->>'$.source' AND f.entity_id=j.value->>'$.survivor' AND (j.value->>'$.lease'='' OR
      (f.state='queued' AND f.lease_owner=j.value->>'$.lease' AND f.lease_until>MAX(j.value->>'$.now',CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))))),
  current_run AS (SELECT r.id,r.published_at FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
    JOIN qb_history_directory q ON q.run_id=r.id AND q.complete=1 WHERE s.id=1 AND r.realm=?1 AND r.generation=?2
      AND r.state='published' AND r.stage=4 AND ${HISTORY_SCOPE_VALID})`;
export function historyMergeIntake(env:Env,scope:Company,notices:Receipt[],receivedAt:number,lease=''):D1PreparedStatement[] {
  const rows=notices.filter(n=>n.entity==='Customer'&&n.operation==='merge'&&id(n.mergedId)&&id(n.entityId)&&n.mergedId!==n.entityId)
    .map(n=>{
      // Webhook normalization supplies the absorbed ID only with a verified provider
      // time and a pair that occurred during this connection. Do not grant pre-event
      // precedence to a timestamp from the future, even within permitted clock skew.
      const at=Number.isSafeInteger(n.at)&&n.at>0&&n.at<=receivedAt?n.at:0;
      return {key:n.key,source:n.mergedId,survivor:n.entityId,at,day:ukDay(at||receivedAt),lease,now:receivedAt};
    });
  if(!rows.length)return [];
  const args=[scope.realm,scope.generation,JSON.stringify(rows)] as const;
  return [
    env.DB.prepare(cohort+` INSERT OR IGNORE INTO qb_history_delta_merges
      (realm,generation,event_key,source_id,survivor_id,source_child,seen_at,source_run,state,event_at,event_day)
      SELECT ?1,?2,h.event_key,h.source_id,h.survivor_id,COALESCE(CASE WHEN i.eligible=1 AND r.published_at>0
        AND r.published_at<h.occurred_at THEN i.child END,-1),?4,COALESCE(r.id,''),'observed',h.occurred_at,h.event_day
      FROM received h LEFT JOIN current_run r ON 1 LEFT JOIN qb_history_identities i ON i.run_id=r.id AND i.remote_id=h.source_id
      WHERE ${live}`).bind(...args,receivedAt),
    env.DB.prepare(cohort+`, parties(ref) AS (SELECT source_id FROM received UNION SELECT survivor_id FROM received)
      INSERT INTO qb_history_delta_associations(realm,generation,entity,remote_id,customer_ref,first_seen)
      SELECT ?1,?2,d.kind,d.remote_id,d.customer_ref,r.published_at FROM current_run r JOIN parties p
        JOIN qb_history_docs d ON d.run_id=r.id AND d.customer_ref=p.ref
      WHERE r.published_at>0 AND ${live}
      ON CONFLICT(realm,generation,entity,remote_id,customer_ref) DO UPDATE SET first_seen=excluded.first_seen WHERE first_seen>excluded.first_seen`)
      .bind(...args),
    env.DB.prepare(cohort+` INSERT OR IGNORE INTO qb_history_delta_merge_docs(realm,generation,event_key,entity,remote_id)
      SELECT ?1,?2,m.event_key,a.entity,a.remote_id FROM received h JOIN qb_history_delta_merges m
        ON m.realm=?1 AND m.generation=?2 AND m.source_id=h.source_id AND m.survivor_id=h.survivor_id AND m.state<>'confirmed'
        JOIN qb_history_delta_associations a ON a.realm=m.realm AND a.generation=m.generation AND a.customer_ref=m.source_id
      WHERE ${live}`).bind(...args),
  ];
}
