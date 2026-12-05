// The five-minute Worker resumes a bounded slice. The previous complete capture
// stays available while a replacement is being checked.
import { audit } from '../audit';
import type { User } from '../auth';
import { ApiError, invalid, type Env } from '../http';
import { ukDay } from '../insightsMath';
import { version } from '../wholesaleStore';
import { connection, ProviderError } from './connection';
import { advance, companyReader, historyDay, publish } from './history';
import { closedHistorySecond, queueCaptureRepair, repairCapture } from './historyCaptureRepair';
import { HISTORY_SCOPE_VALID } from './historyRouting';
import { rememberHistoryReadBackoff } from './historyReadBackoff';
import { changedHistory, type HistoryRun } from './historyState';
import { machineRequest } from './jobs';

const minute = 60_000;
const connected = `EXISTS(SELECT 1 FROM quickbooks_connections c WHERE c.environment='production'
  AND c.status='connected' AND c.country='GB' AND c.currency='GBP' AND c.realm_id=a.realm AND c.generation=a.generation)`;
const ownsLease = `EXISTS(SELECT 1 FROM qb_history_automation a WHERE a.id=1 AND a.enabled=1 AND a.lease=?1
  AND a.lease_until>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AND ${connected})`;
type Automation = {realm:string;generation:string;from_day:string;failures:number;failure_kind:string};

export async function setAutomation(env:Env,body:Record<string,unknown>,user:User) {
  if(typeof body.enabled!=='boolean')throw invalid('Choose whether to check history automatically.');
  const company=await connection(env,'production');
  if(body.connectionVersion!==company.version || ((body.enabled || body.realmId) && body.realmId!==company.realm_id))throw changedHistory();
  const expected=version(body.ifVersion);
  if(!body.enabled) {
    const [change]=await env.DB.batch([
      env.DB.prepare(`UPDATE qb_history_automation SET enabled=0,lease='',lease_until=0,version=version+1
        WHERE id=1 AND realm=? AND generation=? AND version=?`).bind(company.realm_id,company.generation,expected),
      env.DB.prepare(`UPDATE qb_history_runs SET id=?,revision=revision+1 WHERE changes()=1 AND realm=? AND generation=?
        AND state IN ('reading','ready') AND EXISTS(SELECT 1 FROM qb_history_directory WHERE run_id=qb_history_runs.id)`)
        .bind(crypto.randomUUID(),company.realm_id,company.generation),
    ]);
    if(!change.meta.changes)throw changedHistory();
  }else{
    const from=historyDay(body.from);
    if(from>ukDay(Date.now()))throw invalid('Choose a start date on or before today.');
    // A new or reconfigured check is due now. Persist that due time so the
    // status can distinguish its grace period from a missed older check.
    const change=await env.DB.prepare(`UPDATE qb_history_automation SET enabled=1,realm=?1,generation=?2,from_day=?3,
      next_at=?6,lease='',lease_until=0,failures=0,failure_kind='',last_error='',last_success=0,last_attempt=0,last_progress=0,version=version+1
      WHERE id=1 AND version=?4 AND EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment='production'
        AND status='connected' AND country='GB' AND currency='GBP' AND realm_id=?1 AND generation=?2 AND version=?5)
      AND NOT EXISTS(SELECT 1 FROM qb_history_runs r WHERE r.state IN ('reading','ready') AND ${HISTORY_SCOPE_VALID} AND r.from_day<>?3)`)
      .bind(company.realm_id,company.generation,from,expected,company.version,Date.now()).run();
    if(!change.meta.changes)throw changedHistory();
  }
  await audit(env,'quickbooks_history_automation',user.name,body.enabled?'Enabled automatic Live customer history checks.':'Stopped automatic Live customer history checks.');
}

async function capture(env:Env,settings:Automation,lease:string) {
  const now=Date.now();
  // Rotate an existing manual preview once. A stale tab cannot approve a set
  // of owners calculated after it opened. Its staged documents follow the ID.
  const id=crypto.randomUUID();
  const results=await env.DB.batch([
    env.DB.prepare(`DELETE FROM qb_history_runs AS r WHERE state IN ('reading','ready') AND NOT ${HISTORY_SCOPE_VALID} AND ${ownsLease}`).bind(lease),
    env.DB.prepare(`UPDATE qb_history_runs AS r SET id=?2,state='reading',revision=revision+1
      WHERE state IN ('reading','ready') AND from_day=?3 AND ${HISTORY_SCOPE_VALID} AND ${ownsLease}
      AND NOT EXISTS(SELECT 1 FROM qb_history_directory q WHERE q.run_id=r.id)`).bind(lease,id,settings.from_day),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,link_version,from_day,to_day,created_at)
      SELECT ?2,c.realm_id,c.generation,c.version,COALESCE(m.version,0),COALESCE(v.version,0),?3,?4,?5
      FROM quickbooks_connections c
      LEFT JOIN quickbooks_environment_mappings m ON m.environment=c.environment AND m.realm_id=c.realm_id
      LEFT JOIN qb_history_link_versions v ON v.realm=c.realm_id AND v.generation=c.generation
      WHERE c.environment='production' AND c.realm_id=?6 AND c.generation=?7 AND ${ownsLease}`)
      .bind(lease,id,settings.from_day,ukDay(now),closedHistorySecond(now),settings.realm,settings.generation),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_directory(run_id,captured_at)
      SELECT id,?2 FROM qb_history_runs AS r WHERE state IN ('reading','ready') AND from_day=?3 AND ${HISTORY_SCOPE_VALID} AND ${ownsLease}`)
      .bind(lease,now,settings.from_day),
    env.DB.prepare(`SELECT r.* FROM qb_history_runs r JOIN qb_history_directory q ON q.run_id=r.id
      WHERE state IN ('reading','ready') AND from_day=?2 AND ${HISTORY_SCOPE_VALID} AND ${ownsLease}`).bind(lease,settings.from_day),
  ]);
  return results[4].results[0] as unknown as HistoryRun | undefined;
}

export async function runHistoryAutomation(env:Env,req=machineRequest(env)) {
  const now=Date.now(),lease=crypto.randomUUID();
  const settings=await env.DB.prepare(`UPDATE qb_history_automation AS a SET lease=?1,lease_until=?2,last_attempt=?3
    WHERE id=1 AND enabled=1 AND lease_until<=?3 AND ${connected}
      AND NOT EXISTS(SELECT 1 FROM qb_history_feed_state b WHERE b.realm=a.realm AND b.generation=a.generation AND b.retry_at>?3)
      AND (next_at<=?3 OR (last_success>0 AND failures=0 AND NOT EXISTS (
        SELECT 1 FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
        WHERE s.id=1 AND r.state='published' AND ${HISTORY_SCOPE_VALID})))
    RETURNING realm,generation,from_day,failures,failure_kind`)
    .bind(lease,now+4*minute,now).first<Automation>();
  if(!settings)return;
  let runId:string|undefined,runRevision:number|undefined;
  let advanced=false;
  try {
    const initial=await capture(env,settings,lease);
    if(!initial)throw changedHistory();
    runId=initial.id;
    runRevision=initial.revision;
    let run:HistoryRun=initial;
    for(let step=0;step<3;step++) {
      if(run.state==='ready') {
        if(JSON.parse(run.counts).needsRepair) {
          // Use a separate provider budget for the bounded recheck.
          if(step===0)await repairCapture(env,run,lease,await companyReader(req,env,run));
          break;
        }
        try {
          await publish(req,env,run,lease);
          return;
        }catch(error){
          if(!(error instanceof ApiError) || error.code!=='quickbooks_history_source_changed')throw error;
          await queueCaptureRepair(env,run,lease);
          break;
        }
      }
      await advance(req,env,run,true);
      const [,checkpoint]=await env.DB.batch([
        env.DB.prepare(`UPDATE qb_history_automation SET last_progress=?,failures=0,failure_kind='',last_error=''
          WHERE id=1 AND enabled=1 AND lease=?`).bind(Date.now(),lease),
        env.DB.prepare(`SELECT r.*,EXISTS(SELECT 1 FROM qb_history_feed_state b WHERE b.realm=r.realm AND b.generation=r.generation
          AND b.retry_at>?3) AS read_paused FROM qb_history_runs r WHERE id=?2 AND ${HISTORY_SCOPE_VALID} AND ${ownsLease}`).bind(lease,run.id,Date.now()),
      ]);
      const latest=checkpoint.results[0] as unknown as (HistoryRun & {read_paused:number})|undefined;
      if(!latest)throw changedHistory();
      advanced=true;
      run=latest;
      runRevision=latest.revision;
      if(latest.read_paused)break;
    }
    await env.DB.prepare(`UPDATE qb_history_automation AS a SET lease='',lease_until=0,next_at=COALESCE((SELECT retry_at
      FROM qb_history_feed_state b WHERE b.realm=a.realm AND b.generation=a.generation AND b.retry_at>?2),0),last_error=''
      WHERE id=1 AND lease=?1`).bind(lease,Date.now()).run();
  }catch(error){
    await rememberHistoryReadBackoff(env,settings.realm,settings.generation,error);
    const kind=error instanceof ApiError ? error.code : 'unavailable';
    const limited=error instanceof ProviderError && error.providerStatus===429;
    const attempts=!advanced && settings.failure_kind===kind ? Math.min(8,settings.failures+1) : 1;
    const providerRetryAt=error instanceof ProviderError && (limited || error.providerStatus>=500) ? error.retryAt : 0;
    const next=Math.max(providerRetryAt, Date.now()+Math.min(4*60*minute,5*minute*2**(attempts-1)));
    const needsFresh=kind==='quickbooks_history_source_changed' || (kind==='quickbooks_history_repair_race' && attempts>=3);
    const message=limited?'QuickBooks limited this check. It will retry automatically.':
      kind==='quickbooks_directory_changed'?'Rechecking the QuickBooks customer directory. Saved sales are retained.':
      needsFresh?'A fresh read is scheduled to verify changed QuickBooks sales.':
      kind==='quickbooks_history_repair_race'?'Sales changed again during verification. Saved sales are retained for the next check.':
      kind==='quickbooks_history_incomplete'?'QuickBooks returned an incomplete sales page. It will retry from the saved position.':
      'QuickBooks history could not finish this check. It will retry automatically.';
    const updates=[];
    if(kind==='quickbooks_directory_changed' && attempts>=2 && runId) {
      // Rotate the draft ID to fence any late reader of the previous directory.
      // The staged documents follow it by foreign key; only customer evidence is reread.
      const replacement=crypto.randomUUID();
      updates.push(env.DB.prepare(`UPDATE qb_history_runs AS r SET id=?3,state='reading',revision=revision+1
        WHERE id=?2 AND stage=4 AND state IN ('reading','ready') AND ${HISTORY_SCOPE_VALID} AND ${ownsLease}`)
        .bind(lease,runId,replacement),
        env.DB.prepare('DELETE FROM qb_history_directory WHERE run_id=?').bind(replacement),
        env.DB.prepare(`INSERT INTO qb_history_directory(run_id,captured_at)
          SELECT id,?2 FROM qb_history_runs WHERE id=?1`).bind(replacement,Date.now()));
    }else if(needsFresh && runId && runRevision!==undefined) {
      // Changed membership, a missing revision or an incomplete change history
      // requires a new capture. Never discard a newer worker’s checkpoint.
      updates.push(env.DB.prepare(`DELETE FROM qb_history_runs AS r WHERE r.id=?2 AND r.revision=?3 AND r.state IN ('reading','ready') AND ${HISTORY_SCOPE_VALID}
        AND EXISTS(SELECT 1 FROM qb_history_directory WHERE run_id=r.id) AND ${ownsLease}`).bind(lease,runId,runRevision));
    }
    updates.push(env.DB.prepare(`UPDATE qb_history_automation SET lease='',lease_until=0,next_at=?,failures=?,failure_kind=?,last_error=?
      WHERE id=1 AND lease=?`).bind(next,attempts,kind,message,lease));
    await env.DB.batch(updates);
  }
}
