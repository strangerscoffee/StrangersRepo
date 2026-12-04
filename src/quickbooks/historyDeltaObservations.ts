import { ApiError, type Env } from '../http';
import { ukDay } from '../insightsMath';
import { connection, resourceReader, ProviderError } from './connection';
import { HISTORY_TYPES, historyHomeCurrency, normalizeHistoryDocument, type HistoryKind } from './historyProvider';
import { historyIdentity } from './historyDirectory';
import { paymentInvoiceIds } from './paymentLinks';
import type { HistoryFeedChange } from './historyFeedTypes';
import { absentProjection, activeDeltaCapture, deltaScope, documentProjection, identityProjection, storedPage, verifiedHistoryDeltaRun,
  type Capture, type MirrorEntity, type Projection } from './historyDeltaCompare';

const numeric=(id:unknown):id is string=>typeof id==='string'&&/^\d{1,32}$/.test(id);
const validDay=(d:unknown):d is string=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d)
  &&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const invalidReply=()=>new ApiError(503,'quickbooks_history_incomplete','QuickBooks did not confirm the requested historical record.');
const stale=()=>new ApiError(409,'quickbooks_history_changed','The Live company or history check changed.');
export type Read=(path:string)=>Promise<any>;
export type Guard={sql:string;args:(string|number)[]};
type Observation={projection:Projection;sourceAt:number;unavailable:boolean;voided:boolean};
export const feedGuard=(run:Capture,change:HistoryFeedChange):Guard=>({
  sql:`${deltaScope} AND EXISTS(SELECT 1 FROM qb_history_feed_events f WHERE f.realm=?1 AND f.generation=?2
    AND f.event_key=?3 AND f.lease_owner=?4 AND f.lease_until>?5 AND f.state='queued')
    AND EXISTS(SELECT 1 FROM qb_history_settings WHERE active_run=?6)`,
  args:[run.realm,run.generation,change.key,change.lease,Date.now(),run.id],
});
export async function deltaReader(req:Request,env:Env,run:Capture){
  const company=await connection(env,'production');
  if(company.status!=='connected'||company.realm_id!==run.realm||company.generation!==run.generation||company.version!==run.connection_version)throw stale();
  return resourceReader(req,env,company,'production');
}

async function currentObject(read:Read,entity:HistoryFeedChange['entity'],id:string) {
  try{
    const reply=await read('/'+entity.toLowerCase()+'/'+id+'?minorversion=75');
    const row=reply?.[entity];
    if(reply?.Fault||!row||typeof row!=='object'||Array.isArray(row)||row.Id!==id||!(!('sparse' in row)||row.sparse===false||row.sparse==='false'))throw invalidReply();
    return row;
  }catch(error){
    // Intuit fault 610 is the confirmed object-not-found response. Plain 404s, permissions
    // errors, missing bodies and oversized payloads do not prove a financial document was deleted.
    if(error instanceof ProviderError&&[400,404].includes(error.providerStatus)&&error.faultCode==='610')return null;
    throw error;
  }
}
export async function observeSource(read:Read,run:Capture,entity:MirrorEntity,id:string,row:any,now:number):Promise<Observation>{
  const time=Date.parse(row?.MetaData?.LastUpdatedTime);
  const sourceAt=Number.isFinite(time)&&time>0?time:now;
  if(!row||['deleted'].includes(String(row.status||row.TxnStatus||'').trim().toLowerCase()))
    return {projection:absentProjection(id),sourceAt:now,unavailable:true,voided:false};
  if(row.Id!==id||(![false,'false',undefined].includes(row.sparse)))throw invalidReply();
  if(entity==='Customer')return {projection:await identityProjection(historyIdentity(row)),sourceAt,unavailable:false,voided:false};
  if(!validDay(row.TxnDate))throw invalidReply();
  if(row.TxnDate<run.from_day||row.TxnDate>ukDay(now))
    return {projection:absentProjection(id),sourceAt,unavailable:true,voided:false};
  const doc=normalizeHistoryDocument(entity,row,await historyHomeCurrency(read,entity,[row]));
  return {projection:await documentProjection(doc,''),sourceAt,unavailable:false,voided:!!doc.voided};
}
export async function saveObservation(env:Env,run:Capture,entity:MirrorEntity,item:Observation,guard:Guard,started:number){
  const p=item.projection, baseline=(await storedPage(env,run.id,entity,p.id,true))[0];
  if(entity!=='Customer'&&p.present&&p.ref){
    // Only a previously proven owner on this exact object can survive an event read.
    // New owners are resolved by full routing, including duplicates and current branch evidence.
    if(baseline?.ref===p.ref)p.owner=baseline.owner;
    else if(!baseline){
      const owner=await env.DB.prepare(`SELECT MIN(approved_owner) AS owner FROM qb_history_docs
        WHERE run_id=? AND customer_ref=? AND approved_owner<>'' HAVING MIN(approved_owner)=MAX(approved_owner)`)
        .bind(run.id,p.ref).first<{owner:string}>();
      p.owner=owner?.owner||'';
    }
  }
  const changed=baseline?(!p.present||p.facts!==baseline.facts):!!p.present;
  const hold=!!baseline&&changed&&(entity==='Customer'||item.unavailable||item.voided||baseline.ref!==p.ref);
  const records=[
    env.DB.prepare(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending)
      SELECT ?1,?2,?7,?8,?9,?10,?11,?12,?13,?14,?15 WHERE ${guard.sql}
      ON CONFLICT(realm,generation,entity,remote_id) DO UPDATE SET facts=excluded.facts,customer_ref=excluded.customer_ref,
        owner=excluded.owner,present=excluded.present,source_at=excluded.source_at,seen_at=excluded.seen_at,pending=excluded.pending
      WHERE excluded.seen_at>=seen_at AND excluded.source_at>=CASE WHEN pending=1 THEN source_at ELSE 0 END`)
      .bind(...guard.args,entity,p.id,p.facts,p.ref,p.owner,p.present,item.sourceAt,started,Number(changed||item.unavailable)),
    env.DB.prepare(`UPDATE qb_history_delta_state SET revision=revision+1 WHERE realm=?1 AND generation=?2 AND changes()=1`).bind(run.realm,run.generation),
  ];
  if(hold)records.push(holdStatement(env,guard,entity,p.id,started));
  const [result]=await env.DB.batch(records);
  if(!result.meta.changes){
    const valid=await env.DB.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.args).first();
    if(!valid)throw stale();
  }
  return changed||item.unavailable;
}
function holdStatement(env:Env,guard:Guard,entity:MirrorEntity,id:string,at:number){
  return env.DB.prepare(`INSERT INTO qb_history_delta_holds(realm,generation,entity,remote_id,observed_at)
    SELECT ?1,?2,?7,?8,?9 WHERE ${guard.sql} ON CONFLICT(realm,generation,entity,remote_id)
    DO UPDATE SET observed_at=MAX(observed_at,excluded.observed_at)`).bind(...guard.args,entity,id,at);
}

async function payment(env:Env,run:Capture,change:HistoryFeedChange,row:any,guard:Guard){
  const linked=paymentInvoiceIds(row||{});
  if(linked.length>1000)return 'full-capture' as const;
  const ids=JSON.stringify(linked);
  // Remember previously linked invoices too: a payment void, deletion or edit can remove its Line.LinkedTxn.
  const [known]=await env.DB.batch<{invoice_id:string}>([
    env.DB.prepare(`SELECT invoice_id FROM qb_history_delta_payments WHERE realm=? AND generation=? AND payment_id=? LIMIT 1001`)
      .bind(run.realm,run.generation,change.id),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_payments(realm,generation,payment_id,invoice_id)
      SELECT ?1,?2,?7,value FROM json_each(?8) WHERE ${guard.sql}`).bind(...guard.args,change.id,ids),
  ]);
  const all=[...new Set([...linked,...known.results.map(r=>String(r.invoice_id))])];
  if(all.length>1000||!all.length)return 'full-capture' as const;
  await env.DB.prepare(`INSERT OR IGNORE INTO qb_history_feed_events
    (realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at)
    SELECT ?1,?2,?3||':invoice:'||value,'Invoice',value,'update',?7,'recheck',?5 FROM json_each(?8) WHERE ${guard.sql}`)
    .bind(...guard.args,change.eventAt,JSON.stringify(all)).run();
  // If the first observation was after a relationship had already disappeared, the historical
  // invoice is known only to a complete capture. Payments never create revenue in history.
  if(!row||change.operation==='delete'||change.operation==='void'||!known.results.length)return 'full-capture' as const;
}
async function recordMerge(env:Env,run:Capture,change:HistoryFeedChange,row:any,guard:Guard,started:number) {
  const old=change.mergedId;
  if(!numeric(old)||old===change.id||!row)return;
  const survivor=historyIdentity(row);
  // Both the signed pair and a current survivor must be present. Branches require independent ownership.
  if(change.source!=='webhook'||!survivor.eligible||survivor.child)return;
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_merges(realm,generation,event_key,source_id,survivor_id,source_child,seen_at,source_run)
      SELECT ?1,?2,?3,?7,?8,i.child,?9,?6 FROM qb_history_identities i WHERE i.run_id=?6 AND i.remote_id=?7 AND ${guard.sql}`)
      .bind(...guard.args,old,change.id,started),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_merge_docs(realm,generation,event_key,entity,remote_id)
      SELECT ?1,?2,?3,d.kind,d.remote_id FROM qb_history_docs d JOIN qb_history_delta_merges m ON m.realm=?1 AND m.generation=?2
        AND m.event_key=?3 AND m.source_run=d.run_id AND m.state='pending'
      WHERE d.run_id=?6 AND d.customer_ref=?7 AND ${guard.sql}`).bind(...guard.args,old),
    holdStatement(env,guard,'Customer',old,started),holdStatement(env,guard,'Customer',change.id,started),
  ]);
}
export async function applyHistoryChange(req:Request,env:Env,change:HistoryFeedChange):Promise<void|'full-capture'> {
  if(!numeric(change.id)||!['Customer','Payment',...HISTORY_TYPES].includes(change.entity))throw invalidReply();
  const run=await activeDeltaCapture(env);
  if(!run||run.realm!==change.realm||run.generation!==change.generation)return 'full-capture';
  const reader=await deltaReader(req,env,run),started=Date.now();
  let row:any,oldRow:any;
  try{
    row=await currentObject(reader.read,change.entity,change.id);
    if(change.entity==='Customer'&&change.operation==='merge'&&change.source==='webhook'&&numeric(change.mergedId)&&change.mergedId!==change.id)
      oldRow=await currentObject(reader.read,'Customer',change.mergedId);
  }catch(error){
    if(error instanceof ProviderError&&error.providerStatus===404)return 'full-capture';
    throw error;
  }
  const item=change.entity==='Payment'?null:await observeSource(reader.read,run,change.entity,change.id,row,started);
  await reader.check();
  const guard=feedGuard(run,change);
  const modified=Date.parse(row?.MetaData?.LastUpdatedTime);
  const behind=change.source!=='recheck'&&row&&change.operation!=='merge'&&
    (!Number.isFinite(modified)||modified+(change.source==='cdc'?2000:60_000)<change.eventAt);
  if(change.entity==='Payment'&&behind)return 'full-capture';
  if(change.entity==='Payment')return payment(env,run,change,row,guard);
  const changed=await saveObservation(env,run,change.entity,item!,guard,started);
  if(change.entity==='Customer'&&change.operation==='merge'){
    if(oldRow!==undefined&&change.mergedId){
      const absorbed=await observeSource(reader.read,run,'Customer',change.mergedId,oldRow,started);
      await saveObservation(env,run,'Customer',absorbed,guard,started);
      await recordMerge(env,run,change,row,guard,started);
    }
    return 'full-capture';
  }
  // A delete hint followed by an existing item never establishes deletion by itself.
  if(changed||behind||change.operation==='delete'||(change.operation==='void'&&!item?.voided))return 'full-capture';
}

export async function verifyMerge(env:Env,req:Request,run:Capture){
  const due=await env.DB.prepare(`SELECT 1 FROM qb_history_delta_merges WHERE realm=? AND generation=? AND state IN ('pending','proved') AND seen_at<? LIMIT 1`)
    .bind(run.realm,run.generation,run.created_at).first();
  if(!due)return;
  const eligible=await verifiedHistoryDeltaRun(env);
  const merge=await env.DB.prepare(`SELECT m.* FROM qb_history_delta_merges m WHERE realm=? AND generation=?
    AND (state='pending' OR (state='proved' AND ?=1)) AND seen_at<? ORDER BY seen_at LIMIT 1`).bind(run.realm,run.generation,Number(eligible===run.id),run.created_at)
    .first<{event_key:string;source_id:string;survivor_id:string;source_child:number;state:string}>();
  if(!merge)return;
  const proofs=await env.DB.prepare(`SELECT COUNT(*) AS total,
    COUNT(*) FILTER(WHERE d.customer_ref=?5) AS transferred FROM qb_history_delta_merge_docs x LEFT JOIN qb_history_docs d
        ON d.run_id=?4 AND d.kind=x.entity AND d.remote_id=x.remote_id
      WHERE x.realm=?1 AND x.generation=?2 AND x.event_key=?3`)
    .bind(run.realm,run.generation,merge.event_key,run.id,merge.survivor_id).first<{total:number;transferred:number}>();
  const source=await env.DB.prepare('SELECT eligible,child FROM qb_history_identities WHERE run_id=? AND remote_id=?')
    .bind(run.id,merge.source_id).first<{eligible:number;child:number}>();
  let state='unproven';
  let controls=false;
  if(eligible===run.id){
    const [year,month]=run.to_day.split('-').map(Number);
    const closedMonth=new Date(Date.UTC(year,month-1,0)).toISOString().slice(0,7);
    const {historyReportsVerifiedForRun}=await import('./historyReports');
    controls=await historyReportsVerifiedForRun(env,run.id,closedMonth);
  }
  if(!merge.source_child&&!source?.child&&!source?.eligible&&proofs?.total&&proofs.total===proofs.transferred){
    const reader=await deltaReader(req,env,run);
    const row=await currentObject(reader.read,'Customer',merge.survivor_id);
    if(row){
      const survivor=historyIdentity(row);
      await reader.check();
      if(survivor.eligible&&!survivor.child){
        state='proved';
        if(controls){
          const {rememberVerifiedCustomerMerge}=await import('./historyAliases');
          const proof={eventId:merge.event_key,sourceId:merge.source_id,survivorId:merge.survivor_id,
            survivorName:survivor.display,sourceChild:false,survivorChild:false,
            runId:run.id,runRevision:run.revision,mappingVersion:run.mapping_version,linkVersion:run.link_version,automationVersion:run.automation_version};
          const linked=await rememberVerifiedCustomerMerge(env,{realm_id:run.realm,generation:run.generation,version:run.connection_version},proof);
          state=linked?'confirmed':'unproven';
        }
      }
    }
  }
  await env.DB.prepare(`UPDATE qb_history_delta_merges SET state=?4 WHERE realm=?1 AND generation=?2 AND event_key=?3
    AND state=?6 AND ${deltaScope} AND EXISTS(SELECT 1 FROM qb_history_settings WHERE active_run=?5)`)
    .bind(run.realm,run.generation,merge.event_key,state,run.id,merge.state).run();
}
export {validDay,numeric};
