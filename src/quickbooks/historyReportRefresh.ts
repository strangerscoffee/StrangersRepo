import type { Env } from '../http';
import type { Guard } from './historyDeltaObservations';
import type { HistoryFeedChange } from './historyFeedTypes';
import { pendingReportNotice } from './historyReportRefreshSchema';

// A failed/ambiguous point read leaves the original notice pending. On a complete capture
// its original posting month is still available, even if the transaction moved or vanished.
export async function recordReportPostingDate(env:Env, change:HistoryFeedChange, month:string, guard:Guard) {
  if(change.source==='recheck'||change.entity==='Customer'||change.operation==='email')return;
  const notice=env.DB.prepare(`UPDATE qb_history_report_notices SET new_month=?7,read_complete=1
    WHERE realm=?1 AND generation=?2 AND event_key=?3 AND ${guard.sql}`).bind(...guard.args,month);
  if(change.entity!=='Payment'||!month){await notice.run();return;}
  await env.DB.batch([notice,env.DB.prepare(`INSERT INTO qb_history_report_payments(realm,generation,payment_id,earliest)
    SELECT ?1,?2,?7,?8 WHERE ${guard.sql} ON CONFLICT(realm,generation,payment_id) DO UPDATE
    SET earliest=MIN(earliest,excluded.earliest)`).bind(...guard.args,change.id,month)]);
}

type Range = {realm:string;generation:string;from_day:string;connection_version:number;mapping_version:number;link_version:number};
export const dirtyReport = (realm:string, generation:string, month:string) => `SELECT requested_at FROM qb_history_report_dirty
  WHERE realm=${realm} AND generation=${generation} AND month=${month}`;

export async function nextReportMonth(env:Env,run:Range,latest:string,now:number) {
  // Only existing periods and the immediately preceding holes need inspection. One claim
  // reads four reports; ordinary historical backfill is paced to one month per hour.
  const row=await env.DB.prepare(`WITH saved AS MATERIALIZED (
      SELECT month,checked_at,next_at,lease_until,connection_version,mapping_version,link_version FROM qb_history_report_months
      WHERE realm=?1 AND generation=?2 AND month<=?3 AND month||'-01'>=?4
    ), candidates(month) AS (
      SELECT ?3 UNION SELECT month FROM saved UNION SELECT strftime('%Y-%m',date(month||'-01','-1 month')) FROM saved
    )
    SELECT c.month FROM candidates c LEFT JOIN saved m ON m.month=c.month
    LEFT JOIN qb_history_report_dirty d ON d.realm=?1 AND d.generation=?2 AND d.month=c.month
    WHERE c.month||'-01'>=?4 AND NOT EXISTS (SELECT 1 FROM saved WHERE lease_until>?5)
      AND (m.month IS NULL OR m.next_at<=?5 OR m.connection_version<>?6 OR m.mapping_version<>?7 OR m.link_version<>?8)
      AND (m.month IS NOT NULL OR c.month=?3 OR NOT EXISTS(SELECT 1 FROM qb_history_report_backfill b
        WHERE b.realm=?1 AND b.generation=?2 AND b.next_at>?5))
      AND NOT EXISTS(${pendingReportNotice('?1','?2','c.month')})
    ORDER BY CASE WHEN d.month IS NOT NULL THEN 0 WHEN c.month=?3 THEN 1 WHEN m.month IS NULL THEN 2 ELSE 3 END,
      COALESCE(d.requested_at,m.next_at,0),c.month DESC LIMIT 1`)
    .bind(run.realm,run.generation,latest,run.from_day,now,run.connection_version,run.mapping_version,run.link_version)
    .first<{month:string}>();
  return row?.month;
}
