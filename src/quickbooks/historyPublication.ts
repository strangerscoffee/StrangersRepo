import type { Env } from '../http';
import { HISTORY_ROUTING_CTE, HISTORY_SCOPE_VALID } from './historyRouting';

const smartMethod = "h.method IN ('name','email','name-email')";
const held = "h.disposition IN ('unmatched','conflict','unsupported')";

// Called inside the successful publication transaction, after the pointer changes
// and before the previous run is deleted. Reuse the existing routing pass that
// pins new owners. Only typed withheld keys remain after the transaction commits.
export function publicationEvidence(env:Env,id:string,at:number,lease:string) {
  if (!lease) return [env.DB.prepare(HISTORY_ROUTING_CTE+` INSERT OR IGNORE INTO qb_history_auto_owners(realm,generation,remote_id,local_id)
    SELECT DISTINCT r.realm,r.generation,h.customer_ref,h.local_id FROM run_scope r JOIN routed h ON h.run_id=r.id
    WHERE r.state='published' AND h.disposition='matched' AND ${smartMethod}
      AND EXISTS(SELECT 1 FROM qb_history_settings s WHERE s.active_run=r.id)`).bind(id)];

  const winner = `FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
    JOIN qb_history_automation a ON a.id=1 AND a.enabled=1 AND a.realm=r.realm AND a.generation=r.generation
    WHERE s.id=1 AND r.id=?1 AND r.state='published' AND r.published_at=?2 AND a.lease=?3 AND ${HISTORY_SCOPE_VALID}`;
  const guarded = (sql:string) => env.DB.prepare(sql).bind(id,at,lease);
  return [
    guarded(`WITH fresh AS (SELECT r.*,a.version AS automation_version,a.last_success ${winner}),
      previous AS (SELECT p.id,p.published_at FROM fresh f JOIN qb_history_runs p ON p.realm=f.realm
        AND p.generation=f.generation AND p.connection_version=f.connection_version AND p.from_day=f.from_day
        AND p.to_day<=f.to_day AND p.published_at=f.last_success AND p.id<>f.id AND p.state='published'
        JOIN qb_history_publication_checks b ON b.run_id=p.id AND b.automation_version=f.automation_version)
      INSERT OR IGNORE INTO qb_history_publication_checks(run_id,automation_version,previous_run,previous_at)
      SELECT f.id,f.automation_version,p.id,p.published_at FROM fresh f LEFT JOIN previous p ON true`),
    guarded(HISTORY_ROUTING_CTE+` INSERT OR IGNORE INTO qb_history_publication_marks(run_id,kind,remote_id,matched_owner)
      SELECT h.run_id,h.kind,h.remote_id,CASE WHEN h.disposition='matched' THEN CASE WHEN ${smartMethod} THEN h.local_id ELSE '' END END
      FROM routed h JOIN qb_history_publication_checks p ON p.run_id=h.run_id
      WHERE EXISTS(SELECT 1 ${winner}) AND (${held} OR (h.disposition='matched' AND (${smartMethod} OR EXISTS(
        SELECT 1 FROM qb_history_publication_marks old WHERE old.run_id=p.previous_run AND old.kind=h.kind AND old.remote_id=h.remote_id))))`),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_auto_owners(realm,generation,remote_id,local_id)
      SELECT DISTINCT r.realm,r.generation,d.customer_ref,m.matched_owner FROM qb_history_publication_marks m
      JOIN qb_history_docs d ON d.run_id=m.run_id AND d.kind=m.kind AND d.remote_id=m.remote_id
      JOIN qb_history_runs r ON r.id=m.run_id WHERE m.run_id=?1 AND m.matched_owner<>''`).bind(id),
    env.DB.prepare(`UPDATE qb_history_publication_checks AS p SET released=(
        SELECT COUNT(*) FROM qb_history_publication_marks old
        JOIN qb_history_publication_marks fresh ON fresh.run_id=p.run_id AND fresh.kind=old.kind AND fresh.remote_id=old.remote_id
        WHERE old.run_id=p.previous_run AND fresh.matched_owner IS NOT NULL)
      WHERE p.run_id=?1 AND p.previous_run IS NOT NULL AND p.released IS NULL`).bind(id),
    env.DB.prepare('DELETE FROM qb_history_publication_marks WHERE run_id=? AND matched_owner IS NOT NULL').bind(id),
  ];
}
