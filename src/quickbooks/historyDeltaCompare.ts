// Private comparison of an independently maintained change mirror against a complete Live capture.
// Each page reads by (run, type, ID). No full financial routing query or upstream request is needed.
import type { Env } from '../http';
import { ukDay } from '../insightsMath';
import { HISTORY_TYPES, type HistoryDocument, type HistoryKind } from './historyProvider';
import { HISTORY_SCOPE_VALID } from './historyRouting';
import { historyIdentity } from './historyDirectory';
import { eligibleMonthEnd } from './historyDeltaPeriod';
export {eligibleMonthEnd} from './historyDeltaPeriod';

export type MirrorEntity = HistoryKind | 'Customer';
export type Scope = {realm:string; generation:string};
export type Capture = Scope & {id:string; from_day:string; to_day:string; published_at:number; created_at:number; directory_at:number; connection_version:number;revision:number;mapping_version:number;link_version:number;automation_version:number};
export const deltaScope = `EXISTS(SELECT 1 FROM qb_history_automation a JOIN quickbooks_connections c
  ON c.environment='production' AND c.realm_id=a.realm AND c.generation=a.generation
  WHERE a.id=1 AND a.enabled=1 AND c.status='connected' AND c.country='GB' AND c.currency='GBP'
    AND a.realm=?1 AND a.generation=?2)`;
const captureFrom = `FROM qb_history_settings s JOIN qb_history_runs r ON r.id=s.active_run
  JOIN qb_history_directory q ON q.run_id=r.id AND q.complete=1
  JOIN qb_history_automation a ON a.id=1 AND a.enabled=1 AND a.realm=r.realm AND a.generation=r.generation AND a.from_day=r.from_day
  WHERE s.id=1 AND r.state='published' AND r.stage=4 AND ${HISTORY_SCOPE_VALID}`;
export async function activeDeltaCapture(env:Env) {
  const run=await env.DB.prepare(`SELECT r.id,r.realm,r.generation,r.created_at,r.published_at,r.connection_version,r.revision,r.mapping_version,r.link_version,a.version AS automation_version,q.captured_at AS directory_at,
    r.from_day,r.to_day ${captureFrom}`).first<Capture>();
  return run&&run.to_day>=ukDay(run.created_at)?run:null;
}
export function scopeProof(run:Capture){
  return JSON.stringify([run.id,run.revision,run.connection_version,run.mapping_version,run.link_version,run.automation_version]);
}
export const observationScope=`EXISTS(SELECT 1 ${captureFrom} AND r.realm=?1 AND r.generation=?2
  AND r.id=(?6->>0) AND r.revision=(?6->>1) AND r.connection_version=(?6->>2)
  AND r.mapping_version=(?6->>3) AND r.link_version=(?6->>4) AND a.version=(?6->>5))`;
export type Projection = {id:string;facts:string;ref:string;owner:string;present:number};
export type Mirror = Projection & {source_at:number;seen_at:number;pending:number;provider_conflict:number;provider_at:number;held:number};
type StoredDoc = {remote_id:string;customer_ref:string;doc_number:string;approved_owner:string;
  day:string;net:number|null;gross:number|null;balance:number|null;issue:string;lines:string};
type StoredIdentity = {remote_id:string;display_name:string;company_name:string;qualified_name:string;email:string;child:number;eligible:number};
type DeltaState = Scope & {from_day:string;run_id:string;complete_run:string;automation_version:number;stage:number;cursor:string;revision:number;checked:number;
  different:number;deferred:number;baseline_at:number;clean_from:number;checked_at:number;last_checked:number;last_different:number;last_deferred:number};
const types:MirrorEntity[] = [...HISTORY_TYPES,'Customer'];
const dayMs = 86_400_000;
const pageSize = 160;
const encoder = new TextEncoder();
async function hash(fields:unknown[]) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(fields))));
  return Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
}
export async function documentProjection(d:HistoryDocument,owner:string):Promise<Projection> {
  // Keep only a fingerprint in the private mirror. Quantities are canonical numbers on both read paths.
  const facts=await hash([d.day,d.customerRef,d.number,d.net,d.gross,d.balance,d.issue,d.lines.map(l=>[l.item,l.qty,l.net])]);
  return {id:d.id,ref:d.customerRef,owner,facts,present:1};
}
export async function identityProjection(d:ReturnType<typeof historyIdentity>):Promise<Projection> {
  return {id:d.id,ref:d.id,owner:'',present:1,facts:await hash([d.display,d.company,d.qualified,d.email,d.child,d.eligible])};
}
export const absentProjection=(id:string):Projection=>({id,present:0,ref:'',owner:'',facts:''});
const equal=(a:Projection,b:Projection)=>a.present===b.present&&a.facts===b.facts&&a.ref===b.ref&&a.owner===b.owner;
export async function storedPage(env:Env,runId:string,entity:MirrorEntity,id:string,exact:boolean):Promise<Projection[]> {
  const where=exact?'=':'>';
  if(entity==='Customer'){
    const {results}=await env.DB.prepare(`SELECT * FROM qb_history_identities WHERE run_id=? AND remote_id${where}? ORDER BY remote_id LIMIT ?`)
      .bind(runId,id,exact?1:pageSize).all<StoredIdentity>();
    return Promise.all(results.map(d=>identityProjection({id:d.remote_id,display:d.display_name,company:d.company_name,
      qualified:d.qualified_name,email:d.email,child:d.child,eligible:d.eligible})));
  }
  const {results}=await env.DB.prepare(`SELECT * FROM qb_history_docs WHERE run_id=? AND kind=? AND remote_id${where}?
    ORDER BY remote_id LIMIT ?`).bind(runId,entity,id,exact?1:pageSize).all<StoredDoc>();
  return Promise.all(results.map(d=>documentProjection({id:d.remote_id,day:d.day,customerRef:d.customer_ref,
    number:d.doc_number,net:d.net,gross:d.gross,balance:d.balance,issue:d.issue,lines:JSON.parse(d.lines)},d.approved_owner)));
}
async function feedCovered(env:Env,realm:string,generation:string,cutoff:number) {
  // The baseline can be complete even when push/CDC stopped. Require each of the six
  // independent change streams to have been read within one daily interval plus scheduling slack.
  const row=await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM qb_history_feed_cursors WHERE realm=?1 AND generation=?2 AND entity IN
        ('Customer','Invoice','SalesReceipt','CreditMemo','RefundReceipt','Payment')
        AND last_checked_at>0 AND through_at>=?3 AND capture_after=0 AND attempts=0)=6
      AND NOT EXISTS(SELECT 1 FROM qb_history_feed_events WHERE realm=?1 AND generation=?2 AND state IN ('queued','capture') AND event_at<=?4)
      AND NOT EXISTS(SELECT 1 FROM qb_history_feed_state WHERE realm=?1 AND generation=?2 AND retry_at>?5) AS healthy`)
    .bind(realm,generation,cutoff-36*3_600_000,cutoff,Date.now()).first<{healthy:number}>();
  return row?.healthy===1;
}
export async function historyDeltaStatus(env:Env,realm:string,generation:string) {
  const row=await env.DB.prepare(`SELECT d.*,s.active_run,
    (SELECT COUNT(*) FROM qb_history_delta_mirror m WHERE m.realm=?1 AND m.generation=?2 AND pending=1) AS pending,
    (SELECT COUNT(*) FROM qb_history_delta_merges m WHERE m.realm=?1 AND m.generation=?2 AND m.state<>'confirmed') AS mergeCases,
    (SELECT COUNT(*) FROM (SELECT x.entity,x.remote_id FROM qb_history_delta_merge_docs x
      JOIN qb_history_delta_merges m USING(realm,generation,event_key)
      WHERE x.realm=?1 AND x.generation=?2 AND m.state<>'confirmed' GROUP BY x.entity,x.remote_id)) AS mergeDocuments
    FROM qb_history_delta_state d JOIN qb_history_settings s ON s.id=1
    WHERE d.realm=?1 AND d.generation=?2 AND EXISTS(SELECT 1 ${captureFrom} AND r.realm=?1 AND r.generation=?2 AND a.version=d.automation_version)`).bind(realm,generation).first<DeltaState & {pending:number;mergeCases:number;mergeDocuments:number;active_run:string}>();
  const due=row?.clean_from?eligibleMonthEnd(row.clean_from):null;
  const ready=!!(row&&due&&row.checked_at>=due&&row.complete_run===row.active_run&&row.clean_from>0&&
    Date.now()-row.checked_at<=2*dayMs&&await feedCovered(env,realm,generation,Date.now()));
  const phase=!row?.baseline_at?'waiting':row.run_id!==row.complete_run||row.active_run!==row.complete_run?'checking':
    row.last_different||row.last_deferred||row.pending?'difference':
    ready?'verified':'observing';
  return {phase,checkedAt:row?.checked_at||null,baselineAt:row?.baseline_at||null,cleanFrom:row?.clean_from||null,
    eligibleAt:due,checked:row?.last_checked||0,different:row?.last_different||0,deferred:row?.last_deferred||0,pending:row?.pending||0,mergeCases:row?.mergeCases||0,mergeDocuments:row?.mergeDocuments||0};
}
export async function verifiedHistoryDeltaRun(env:Env) {
  const run=await activeDeltaCapture(env);
  if(!run)return null;
  const state=await historyDeltaStatus(env,run.realm,run.generation);
  return state.phase==='verified'&&state.checkedAt===run.created_at&&Date.now()-run.created_at<=2*dayMs?run.id:null;
}

const currentRun=`${captureFrom} AND r.id=?3 AND r.realm=?1 AND r.generation=?2`;
const runGuard=`EXISTS(SELECT 1 ${currentRun} AND a.version=qb_history_delta_state.automation_version)`;
// If automation is disabled, the company changes, or a newer capture replaces this one in flight,
// a stale worker cannot write an audit or grant data visibility for its old capture.
async function startComparison(env:Env,run:Capture) {
  await env.DB.prepare(`INSERT INTO qb_history_delta_state(realm,generation,from_day,run_id,automation_version)
    SELECT ?1,?2,?4,?3,?5 WHERE EXISTS(SELECT 1 ${currentRun} AND a.version=?5)
    ON CONFLICT(realm,generation) DO UPDATE SET run_id=excluded.run_id,complete_run=CASE WHEN automation_version=excluded.automation_version THEN complete_run ELSE '' END,stage=0,cursor='',checked=0,different=0,deferred=0,
      baseline_at=CASE WHEN from_day=excluded.from_day AND automation_version=excluded.automation_version THEN baseline_at ELSE 0 END,
      clean_from=CASE WHEN from_day=excluded.from_day AND automation_version=excluded.automation_version AND complete_run=run_id THEN clean_from ELSE 0 END,
      from_day=excluded.from_day,automation_version=excluded.automation_version,revision=revision+1,batch_token=''
      WHERE qb_history_delta_state.run_id<>excluded.run_id OR qb_history_delta_state.automation_version<>excluded.automation_version`).bind(run.realm,run.generation,run.id,run.from_day,run.automation_version).run();
}
async function comparePage(env:Env,run:Capture,state:DeltaState) {
  const entity=types[state.stage];
  const {realm,generation}=run;
  const [source, mirror]=await Promise.all([storedPage(env,run.id,entity,state.cursor,false),
    env.DB.prepare(`SELECT remote_id AS id,customer_ref AS ref,owner,facts,present,source_at,seen_at,pending,provider_conflict,provider_at,
      EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=m.realm AND h.generation=m.generation AND h.entity=m.entity
        AND h.remote_id=m.remote_id) AS held FROM qb_history_delta_mirror m WHERE realm=? AND generation=? AND entity=? AND remote_id>? ORDER BY remote_id LIMIT ?`)
      .bind(realm,generation,entity,state.cursor,pageSize).all<Mirror>()]);
  const captured=new Map(source.map(d=>[d.id,d]));
  const observed=new Map(mirror.results.map(d=>[d.id,d]));
  const ids=[...new Set([...captured.keys(),...observed.keys()])].sort().slice(0,pageSize);
  const cutoff=entity==='Customer'?run.directory_at:run.created_at;
  let different=0,deferred=0,checked=0;
  const update:Projection[]=[],converged:string[]=[],recheck:string[]=[],differences:{id:string;reason:string}[]=[];
  for(const id of ids){
    const expected=captured.get(id)||absentProjection(id), shadow=observed.get(id);
    if(expected.present||shadow?.present||shadow?.pending)checked++;
    if(shadow?.provider_conflict){
      different++;
      differences.push({id,reason:'conflicting-provider-revision'});recheck.push(id);
      continue;
    }
    const matches=shadow?equal(shadow,expected):!expected.present;
    // A change read after this capture's watermark belongs to the next comparison.
    if(!matches&&shadow&&shadow.source_at>cutoff){deferred++;continue;}
    const sourceAgrees=shadow&&shadow.present===expected.present&&shadow.ref===expected.ref&&shadow.facts===expected.facts;
    if(!matches&&state.baseline_at){
      different++;
      const reason=!shadow?.present?'new-object':!expected.present?'missing-object':
        shadow.ref!==expected.ref?'customer-reference':shadow.facts!==expected.facts?'source-values':'reviewed-owner';
      differences.push({id,reason});
    }
    if(!sourceAgrees&&((state.baseline_at&&!matches)||shadow?.pending||shadow?.provider_at)){
      // Keep independent evidence. A stale full query must never overwrite a verified point
      // read and then "agree" with its own previous result on the next daily capture.
      if(!shadow||shadow.source_at<=cutoff)recheck.push(id);
      continue;
    }
    if(sourceAgrees&&(shadow.pending||shadow.held))converged.push(id);
    if(!matches||shadow?.pending)update.push(expected);
  }
  const associations=JSON.stringify(entity==='Customer'?[]:source.filter(d=>d.ref&&d.id<=ids[ids.length-1]).map(d=>[d.id,d.ref]));
  const more=ids.length===pageSize;
  const token=crypto.randomUUID();
  const writeIf=(needed:number|boolean,stmt:D1PreparedStatement)=>needed?[stmt]:[];
  const statements=[
    env.DB.prepare(`UPDATE qb_history_delta_state SET stage=?5,cursor=?6,checked=checked+?7,different=different+?8,
      deferred=deferred+?9,revision=revision+1,batch_token=?10 WHERE realm=?1 AND generation=?2 AND run_id=?3
      AND revision=?4 AND ${runGuard}`).bind(realm,generation,run.id,state.revision,
      state.stage+Number(!more),more?ids[ids.length-1]:'',checked,different,deferred,token),
    ...writeIf(update.some(d=>d.present),env.DB.prepare(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending)
      SELECT ?1,?2,?4,j.value->>'$.id',j.value->>'$.facts',j.value->>'$.ref',j.value->>'$.owner',1,?5,?5,0
      FROM json_each(?6) j WHERE j.value->>'$.present'=1 AND EXISTS(
        SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)
      ON CONFLICT(realm,generation,entity,remote_id) DO UPDATE SET facts=excluded.facts,customer_ref=excluded.customer_ref,owner=excluded.owner,
        present=1,source_at=MAX(source_at,excluded.source_at),seen_at=MAX(seen_at,excluded.seen_at),pending=0`)
      .bind(realm,generation,token,entity,cutoff,JSON.stringify(update))),
    // Retain previously seen typed CustomerRef associations for late signed merge quarantine.
    // This is evidence for withholding only; it can never grant a local business an identity.
    ...writeIf(associations!=='[]',env.DB.prepare(`INSERT INTO qb_history_delta_associations(realm,generation,entity,remote_id,customer_ref,first_seen)
      SELECT ?1,?2,?4,j.value->>0,j.value->>1,?5 FROM json_each(?6) j WHERE ?4<>'Customer' AND EXISTS(
        SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)
      ON CONFLICT(realm,generation,entity,remote_id,customer_ref) DO UPDATE SET first_seen=excluded.first_seen WHERE first_seen>excluded.first_seen`)
      .bind(realm,generation,token,entity,Math.max(run.published_at,run.created_at),associations)),
    ...writeIf(associations!=='[]',env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_merge_docs(realm,generation,event_key,entity,remote_id)
      SELECT ?1,?2,m.event_key,?4,j.value->>0 FROM json_each(?5) j JOIN qb_history_delta_merges m ON m.realm=?1 AND m.generation=?2
        AND m.source_id=j.value->>1 AND m.state<>'confirmed' WHERE ?4<>'Customer' AND EXISTS(
          SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)`)
      .bind(realm,generation,token,entity,associations)),
    ...writeIf(update.some(d=>!d.present),env.DB.prepare(`DELETE FROM qb_history_delta_mirror WHERE realm=?1 AND generation=?2 AND entity=?4 AND provider_at=0
      AND remote_id IN(SELECT value->>'$.id' FROM json_each(?5) WHERE value->>'$.present'=0)
      AND NOT EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=?1 AND h.generation=?2
        AND h.entity=?4 AND h.remote_id=qb_history_delta_mirror.remote_id)
      AND EXISTS(SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)`)
      .bind(realm,generation,token,entity,JSON.stringify(update))),
    ...writeIf(converged.length,env.DB.prepare(`DELETE FROM qb_history_delta_holds AS h WHERE h.realm=?1 AND h.generation=?2 AND h.entity=?4
      AND h.observed_at<?5 AND h.remote_id IN(SELECT value FROM json_each(?6))
      AND EXISTS(SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)
      AND NOT EXISTS(SELECT 1 FROM qb_history_delta_merges m WHERE h.entity='Customer' AND m.realm=h.realm
        AND m.generation=h.generation AND (m.source_id=h.remote_id OR m.survivor_id=h.remote_id) AND m.state='pending')`)
      .bind(realm,generation,token,entity,cutoff,JSON.stringify(converged))),
    ...writeIf(converged.length,env.DB.prepare(`UPDATE qb_history_delta_mirror SET pending=0 WHERE realm=?1 AND generation=?2 AND entity=?4 AND present=0
      AND remote_id IN(SELECT value FROM json_each(?5)) AND EXISTS(SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)`)
      .bind(realm,generation,token,entity,JSON.stringify(converged))),
    ...writeIf(differences.length,env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_differences(realm,generation,run_id,entity,remote_id,reason)
      SELECT ?1,?2,?4,?5,j.value->>'$.id',j.value->>'$.reason' FROM json_each(?6) j
      WHERE EXISTS(SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)`)
      .bind(realm,generation,token,run.id,entity,JSON.stringify(differences))),
    ...writeIf(recheck.length,env.DB.prepare(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending)
      SELECT ?1,?2,?4,value,'','','',0,0,0,1 FROM json_each(?5) WHERE EXISTS(
        SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)
      ON CONFLICT(realm,generation,entity,remote_id) DO UPDATE SET pending=1`)
      .bind(realm,generation,token,entity,JSON.stringify(recheck))),
    ...writeIf(recheck.length,env.DB.prepare(`INSERT OR IGNORE INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at)
      SELECT ?1,?2,'check:'||?4||':'||?5||':'||value,?5,value,'update',?6,'recheck',?7 FROM json_each(?8)
      WHERE EXISTS(SELECT 1 FROM qb_history_delta_state WHERE realm=?1 AND generation=?2 AND batch_token=?3)`)
      .bind(realm,generation,token,run.id,entity,cutoff,Date.now(),JSON.stringify(recheck))),
  ];
  const [claim]=await env.DB.batch(statements);
  return {advanced:Boolean(claim.meta.changes),queries:2+statements.length};
}
async function finishComparison(env:Env,run:Capture,s:DeltaState) {
  const healthy=await feedCovered(env,run.realm,run.generation,run.created_at);
  const outcome=!s.baseline_at?'baseline':s.different?'difference':s.deferred?'deferred':healthy?'aligned':'feed-pending';
  const gap=Date.parse(ukDay(run.created_at))-Date.parse(ukDay(s.checked_at));
  const continuous=s.checked_at>0&&run.created_at>=s.checked_at&&gap<=dayMs;
  // A pre-existing published snapshot remains usable after activation, but it cannot
  // backdate the first real comparison for this configuration across a reporting boundary.
  const baseline=s.baseline_at||Date.now();
  const start=healthy&&s.checked>0&&(outcome==='baseline'||outcome==='aligned')?(continuous&&s.clean_from||Math.max(baseline,run.created_at)):0;
  const token=crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`UPDATE qb_history_delta_state SET complete_run=?3,checked_at=?5,baseline_at=?8,
       clean_from=?6,last_checked=checked,last_different=different,last_deferred=deferred,revision=revision+1,batch_token=?7
       WHERE realm=?1 AND generation=?2 AND run_id=?3 AND revision=?4 AND complete_run<>?3 AND ${runGuard}`)
      .bind(run.realm,run.generation,run.id,s.revision,run.created_at,start,token,baseline),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_audits(realm,generation,run_id,as_of,checked,different,deferred,outcome)
      SELECT realm,generation,run_id,checked_at,last_checked,last_different,last_deferred,?4 FROM qb_history_delta_state
      WHERE realm=?1 AND generation=?2 AND batch_token=?3`).bind(run.realm,run.generation,token,outcome),
  ]);
}
export async function reconcileHistoryDelta(env:Env,runId?:string,maxPages=8,queryBudget=Infinity) {
  const run=await activeDeltaCapture(env);
  if(!run||(runId&&run.id!==runId))return;
  let used=1; // active capture. Include individual D1 statements in batches in the conservative scheduled budget.
  for(let page=0;page<maxPages;page++){
    if(used+15>queryBudget)return;
    used++;
    const state=await env.DB.prepare('SELECT * FROM qb_history_delta_state WHERE realm=? AND generation=?')
      .bind(run.realm,run.generation).first<DeltaState>();
    if(!state||state.run_id!==run.id||state.automation_version!==run.automation_version){await startComparison(env,run);used++;continue;}
    if(state.complete_run===run.id)return;
    if(state.stage===types.length){await finishComparison(env,run,state);return;}
    const result=await comparePage(env,run,state);
    used+=result.queries;
    if(!result.advanced)return;
  }
}
