import { ApiError, type Env } from '../http';
import { ukDay } from '../insightsMath';
import { connection, resourceReader, ProviderError } from './connection';
import { HISTORY_TYPES, historyHomeCurrency, normalizeHistoryDocument, type HistoryKind } from './historyProvider';
import { historyIdentity } from './historyDirectory';
import { paymentInvoiceIds } from './paymentLinks';
import {isVoided} from './preview';
import { latestHistoryReportMonth } from './historyReportPeriod';
import {historyMergeIntake} from './historyDeltaMergeIntake';
import {rememberHistoryReadBackoff} from './historyReadBackoff';
import type { HistoryFeedChange } from './historyFeedTypes';
import { absentProjection, activeDeltaCapture, deltaScope, documentProjection, identityProjection, storedPage, verifiedHistoryDeltaRun, observationScope, scopeProof,
  type Capture, type MirrorEntity, type Projection } from './historyDeltaCompare';

const numeric=(id:unknown):id is string=>typeof id==='string'&&/^\d{1,32}$/.test(id);
const validDay=(d:unknown):d is string=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d)
  &&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const invalidReply=()=>new ApiError(503,'quickbooks_history_incomplete','QuickBooks did not confirm the requested historical record.');
const stale=()=>new ApiError(409,'quickbooks_history_changed','The Live company or history check changed.');
export type Read=(path:string)=>Promise<any>;
export type Guard={sql:string;args:(string|number)[]};
type Observation={projection:Projection;sourceAt:number;providerAt:number;providerSeq:number;proof:Projection;unavailable:boolean;voided:boolean;confirmedMissing:boolean};
type PriorProof={provider_token:string;provider_at:number;provider_seq:number;provider_versioned:number;provider_facts:string;
  provider_present:number;provider_ref:string;provider_void:number;provider_conflict:number};
export const feedGuard=(run:Capture,change:HistoryFeedChange):Guard=>({
  sql:`${deltaScope} AND EXISTS(SELECT 1 FROM qb_history_feed_events f WHERE f.realm=?1 AND f.generation=?2
    AND f.event_key=?3 AND f.lease_owner=?4 AND f.lease_until>MAX(?5,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)) AND f.state='queued')
    AND ${observationScope}`,
  args:[run.realm,run.generation,change.key,change.lease,Date.now(),scopeProof(run)],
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
  const providerAt=Number.isFinite(time)&&time>0&&time<=now+300_000?time:0;
  const seq=typeof row?.SyncToken==='string'&&/^\d{1,15}$/.test(row.SyncToken)?Number(row.SyncToken):-1;
  const provenance={sourceAt:providerAt||now,providerAt,providerSeq:seq};
  if(!row||[row.status,row.TxnStatus].some(status=>String(status||'').trim().toLowerCase()==='deleted')){
    const proof=absentProjection(id);
    return {...provenance,sourceAt:now,proof,projection:proof,unavailable:true,voided:false,confirmedMissing:true};
  }
  if(row.Id!==id||(![false,'false',undefined].includes(row.sparse)))throw invalidReply();
  if(entity==='Customer'){
    const identity=historyIdentity(row),proof=await identityProjection(identity);
    return {...provenance,proof,projection:proof,unavailable:false,voided:!identity.eligible,confirmedMissing:false};
  }
  if(!validDay(row.TxnDate))throw invalidReply();
  const doc=normalizeHistoryDocument(entity,row,await historyHomeCurrency(read,entity,[row]));
  const proof=await documentProjection(doc,'');
  const outside=row.TxnDate<run.from_day||row.TxnDate>ukDay(now);
  return {...provenance,proof,projection:outside?absentProjection(id):proof,unavailable:outside,voided:isVoided(row),confirmedMissing:false};
}
// Keep the provider's version separately from capture, event and local read times. After a
// convergence, delayed notifications can still see an older replica. Equal modification times
// are ordered only if both responses supply a monotonic Intuit SyncToken.
function compareProof(prior:PriorProof,item:Observation,started:number){
  const at=item.providerAt,seq=item.providerSeq;
  const same=prior.provider_present===item.proof.present&&prior.provider_ref===item.proof.ref&&
    prior.provider_facts===item.proof.facts&&prior.provider_void===Number(item.voided);
  if(!prior.provider_at)return 'new';
  if(item.confirmedMissing&&!at&&started>prior.provider_at)return 'new';
  const bothSeq=seq>=0&&prior.provider_seq>=0;
  if(at&&prior.provider_versioned){
    if(at<prior.provider_at||(bothSeq&&seq<prior.provider_seq))return 'older';
    if(at>prior.provider_at||(bothSeq&&seq>prior.provider_seq))return 'new';
  }else if(at>prior.provider_at||(bothSeq&&seq>prior.provider_seq))return 'new';
  else if(bothSeq&&seq<prior.provider_seq)return 'older';
  if(same)return 'same';
  if(at&&!prior.provider_versioned&&at<prior.provider_at)return 'older';
  return 'ambiguous';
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
  const prior=await env.DB.prepare(`SELECT provider_token,provider_at,provider_seq,provider_versioned,provider_facts,
    provider_present,provider_ref,provider_void,provider_conflict FROM qb_history_delta_mirror WHERE realm=? AND generation=? AND entity=? AND remote_id=?`)
    .bind(run.realm,run.generation,entity,p.id).first<PriorProof>();
  const order=prior?compareProof(prior,item,started):'new';
  if(order==='older')return true;
  const claimed=crypto.randomUUID(),token=prior?.provider_token||'';
  const versioned=Math.max(0,item.providerAt)||0;
  const same=order==='same'&&!!prior?.provider_at;
  const conflict=order==='ambiguous'||(same&&!!prior?.provider_conflict);
  const upsert=conflict?
    env.DB.prepare(`UPDATE qb_history_delta_mirror SET provider_conflict=1,pending=1,provider_token=?9
      WHERE realm=?1 AND generation=?2 AND entity=?7 AND remote_id=?8 AND provider_token=?10 AND ${guard.sql}`)
      .bind(...guard.args,entity,p.id,claimed,token):
    env.DB.prepare(`INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending,
      provider_at,provider_seq,provider_versioned,provider_present,provider_ref,provider_void,provider_facts,provider_conflict,provider_token)
      SELECT ?1,?2,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,0,?23 WHERE ${guard.sql}
      ON CONFLICT(realm,generation,entity,remote_id) DO UPDATE SET facts=excluded.facts,customer_ref=excluded.customer_ref,
        owner=excluded.owner,present=excluded.present,source_at=excluded.source_at,seen_at=excluded.seen_at,pending=excluded.pending,
        provider_at=excluded.provider_at,provider_seq=excluded.provider_seq,provider_versioned=excluded.provider_versioned,
        provider_present=excluded.provider_present,provider_ref=excluded.provider_ref,provider_void=excluded.provider_void,
        provider_facts=excluded.provider_facts,provider_conflict=0,provider_token=excluded.provider_token
      WHERE provider_token=?24`)
      .bind(...guard.args,entity,p.id,p.facts,p.ref,p.owner,p.present,item.sourceAt,started,Number(changed||item.unavailable),
        same&&prior!.provider_versioned?prior!.provider_at:versioned||(same?prior!.provider_at:started),
        same?Math.max(prior!.provider_seq,item.providerSeq):item.providerSeq,
        Number(!!versioned||(same&&prior!.provider_versioned)),item.proof.present,item.proof.ref,Number(item.voided),item.proof.facts,claimed,token);
  const records=[
    upsert,
    env.DB.prepare(`UPDATE qb_history_delta_state SET revision=revision+1 WHERE realm=?1 AND generation=?2 AND changes()=1`).bind(run.realm,run.generation),
  ];
  if(entity!=='Customer'&&!conflict&&item.proof.ref){
    records.push(
      env.DB.prepare(`INSERT INTO qb_history_delta_associations(realm,generation,entity,remote_id,customer_ref,first_seen)
        SELECT ?1,?2,?3,?4,?5,?6 WHERE EXISTS(SELECT 1 FROM qb_history_delta_mirror WHERE realm=?1 AND generation=?2 AND entity=?3
          AND remote_id=?4 AND provider_token=?7) ON CONFLICT(realm,generation,entity,remote_id,customer_ref)
        DO UPDATE SET first_seen=excluded.first_seen WHERE first_seen>excluded.first_seen`).bind(run.realm,run.generation,entity,p.id,item.proof.ref,started,claimed),
      env.DB.prepare(`INSERT OR IGNORE INTO qb_history_delta_merge_docs(realm,generation,event_key,entity,remote_id)
        SELECT ?1,?2,m.event_key,?3,?4 FROM qb_history_delta_merges m WHERE m.realm=?1 AND m.generation=?2 AND m.source_id=?5
          AND m.state<>'confirmed' AND EXISTS(SELECT 1 FROM qb_history_delta_mirror WHERE realm=?1 AND generation=?2 AND entity=?3
          AND remote_id=?4 AND provider_token=?6)`).bind(run.realm,run.generation,entity,p.id,item.proof.ref,claimed)
    );
  }
  if(hold&&!conflict)records.push(holdStatement(env,guard,entity,p.id,started,claimed));
  const [result]=await env.DB.batch(records);
  if(!result.meta.changes)throw stale();
  return changed||item.unavailable||conflict;
}
function holdStatement(env:Env,guard:Guard,entity:MirrorEntity,id:string,at:number,claim=''){
  return env.DB.prepare(`INSERT INTO qb_history_delta_holds(realm,generation,entity,remote_id,observed_at)
    SELECT ?1,?2,?7,?8,?9 WHERE ${guard.sql} AND (?10='' OR EXISTS(SELECT 1 FROM qb_history_delta_mirror
      WHERE realm=?1 AND generation=?2 AND entity=?7 AND remote_id=?8 AND provider_token=?10)) ON CONFLICT(realm,generation,entity,remote_id)
    DO UPDATE SET observed_at=MAX(observed_at,excluded.observed_at)`).bind(...guard.args,entity,id,at,claim);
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
async function mergeHomeCustomer(read:Read,row:any){
  const identity=historyIdentity(row);
  if(!identity.eligible||identity.child)return false;
  if(row.CurrencyRef?.value==='GBP')return true;
  if(row.CurrencyRef)return false;
  const reply=await read('/preferences?minorversion=75');
  const p=reply?.Preferences?.CurrencyPrefs;
  return !reply?.Fault&&p?.MultiCurrencyEnabled===false&&p?.HomeCurrency?.value==='GBP';
}
async function validateMergeReceipt(env:Env,change:HistoryFeedChange,guard:Guard,home:boolean){
  await env.DB.prepare(`UPDATE qb_history_delta_merges SET state=?9 WHERE realm=?1 AND generation=?2 AND source_id=?7 AND survivor_id=?8
    AND state='observed' AND ${guard.sql}`).bind(...guard.args,change.mergedId!,change.id,home?'pending':'unproven').run();
}
export async function applyHistoryChange(req:Request,env:Env,change:HistoryFeedChange):Promise<void|'full-capture'|'retry-after-capture'> {
  if(!numeric(change.id)||!['Customer','Payment',...HISTORY_TYPES].includes(change.entity))throw invalidReply();
  const run=await activeDeltaCapture(env);
  const signedMerge=change.entity==='Customer'&&change.operation==='merge'&&change.source==='webhook'&&numeric(change.mergedId)&&change.mergedId!==change.id;
  if(signedMerge){
    // Safe to replay after a deployment or an earlier capture: dedup by the signed source/survivor pair.
    const evidence=historyMergeIntake(env,change,[{entity:'Customer',entityId:change.id,operation:'merge',key:change.key,at:change.eventAt,
      mergedId:change.mergedId}],Date.now(),change.lease);
    await env.DB.batch(evidence);
  }
  if(!run||run.realm!==change.realm||run.generation!==change.generation)
    return signedMerge||change.entity==='Payment'?'retry-after-capture':'full-capture';
  const reader=await deltaReader(req,env,run),started=Date.now();
  let row:any,oldRow:any;
  try{
    row=await currentObject(reader.read,change.entity,change.id);
    if(change.entity==='Customer'&&change.operation==='merge'&&change.source==='webhook'&&numeric(change.mergedId)&&change.mergedId!==change.id)
      oldRow=await currentObject(reader.read,'Customer',change.mergedId);
  }catch(error){
    if(error instanceof ProviderError&&error.providerStatus===404)return signedMerge?'retry-after-capture':'full-capture';
    throw error;
  }
  const item=change.entity==='Payment'?null:await observeSource(reader.read,run,change.entity,change.id,row,started);
  await reader.check();
  const guard=feedGuard(run,change);
  const modified=Date.parse(row?.MetaData?.LastUpdatedTime);
  const behind=change.source!=='recheck'&&row&&change.operation!=='merge'&&
    (!Number.isFinite(modified)||modified+(change.source==='cdc'?2000:60_000)<change.eventAt);
  // CDC carries Intuit's actual object update time. An older point response is an
  // eventually consistent replica: retain the original hint for a later independent read.
  // A webhook's delivery time can legitimately postdate a change.
  if(change.source==='cdc'&&behind&&Number.isFinite(modified))return 'retry-after-capture';
  if(change.entity==='Payment'&&behind)return 'retry-after-capture';
  if(change.entity==='Payment')return payment(env,run,change,row,guard);
  const changed=await saveObservation(env,run,change.entity,item!,guard,started);
  if(change.entity==='Customer'&&change.operation==='merge'){
    if(oldRow!==undefined&&change.mergedId){
      const absorbed=await observeSource(reader.read,run,'Customer',change.mergedId,oldRow,started);
      await saveObservation(env,run,'Customer',absorbed,guard,started);
      const eligible=row&&await mergeHomeCustomer(reader.read,row);
      await reader.check();
      await validateMergeReceipt(env,change,guard,!!eligible);
    }
    return 'full-capture';
  }
  // A delete hint followed by an existing item never establishes deletion by itself.
  if(changed||behind||change.operation==='delete'||(change.operation==='void'&&!item?.voided))return 'full-capture';
}

export async function verifyMerge(env:Env,req:Request,run:Capture){
  const now=Date.now();
  const due=await env.DB.prepare(`SELECT 1 FROM qb_history_delta_merges WHERE realm=? AND generation=? AND state IN ('pending','proved')
    AND last_run<>? AND seen_at<? AND next_at<=? LIMIT 1`).bind(run.realm,run.generation,run.id,run.created_at,now).first();
  if(!due)return;
  const lease=crypto.randomUUID();
  const merge=await env.DB.prepare(`UPDATE qb_history_delta_merges SET lease=?4,next_at=?5 WHERE realm=?1 AND generation=?2
    AND event_key=(SELECT event_key FROM qb_history_delta_merges WHERE realm=?1 AND generation=?2 AND state IN ('pending','proved')
      AND last_run<>?3 AND seen_at<?6 AND next_at<=?7 AND ${deltaScope}
      ORDER BY CASE WHEN state='pending' THEN 0 ELSE 1 END,seen_at LIMIT 1)
    RETURNING event_key,source_id,survivor_id,source_child,state,attempts`)
    .bind(run.realm,run.generation,run.id,lease,now+10*60_000,run.created_at,now)
    .first<{event_key:string;source_id:string;survivor_id:string;source_child:number;state:string;attempts:number}>();
  if(!merge)return;
  const ownership=`realm=?1 AND generation=?2 AND event_key=?3 AND lease=?4`;
  const keys=[run.realm,run.generation,merge.event_key,lease] as const;
  try{
    const proofs=await env.DB.prepare(`SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE d.customer_ref=?5) AS transferred
      FROM qb_history_delta_merge_docs x LEFT JOIN qb_history_docs d ON d.run_id=?4 AND d.kind=x.entity AND d.remote_id=x.remote_id
      WHERE x.realm=?1 AND x.generation=?2 AND x.event_key=?3`)
      .bind(run.realm,run.generation,merge.event_key,run.id,merge.survivor_id).first<{total:number;transferred:number}>();
    const source=await env.DB.prepare('SELECT eligible,child FROM qb_history_identities WHERE run_id=? AND remote_id=?')
      .bind(run.id,merge.source_id).first<{eligible:number;child:number}>();
    let state='pending';
    if(merge.source_child||source?.child||!proofs?.total)state='unproven';
    else if(!source?.eligible&&proofs.total===proofs.transferred){
      state='proved';
      const month=latestHistoryReportMonth(run,now)?.from.slice(0,7);
      if(month&&await verifiedHistoryDeltaRun(env)===run.id){
        const {historyReportsVerifiedForRun}=await import('./historyReports');
        if(await historyReportsVerifiedForRun(env,run.id,month)){
          const reader=await deltaReader(req,env,run);
          const row=await currentObject(reader.read,'Customer',merge.survivor_id);
          const home=row&&await mergeHomeCustomer(reader.read,row);
          await reader.check();
          if(home){
            const {rememberVerifiedCustomerMerge}=await import('./historyAliases');
            const proof={eventId:merge.event_key,sourceId:merge.source_id,survivorId:merge.survivor_id,
              survivorName:historyIdentity(row).display,sourceChild:false,survivorChild:false,reportMonth:month,lease,
              runId:run.id,runRevision:run.revision,mappingVersion:run.mapping_version,linkVersion:run.link_version,automationVersion:run.automation_version};
            const linked=await rememberVerifiedCustomerMerge(env,{realm_id:run.realm,generation:run.generation,version:run.connection_version},proof);
            if(linked)state='confirmed';
          }
        }
      }
    }
    await env.DB.prepare(`UPDATE qb_history_delta_merges SET lease='',state=?5,last_run=?6,next_at=0,attempts=0
      WHERE ${ownership} AND ${deltaScope} AND EXISTS(SELECT 1 FROM qb_history_settings WHERE active_run=?6)`).bind(...keys,state,run.id).run();
  }catch(error){
    await rememberHistoryReadBackoff(env,run.realm,run.generation,error);
    const retry=now+Math.min(86_400_000,15*60_000*2**Math.min(7,merge.attempts));
    await env.DB.prepare(`UPDATE qb_history_delta_merges SET lease='',attempts=attempts+1,next_at=?5 WHERE ${ownership}`)
      .bind(...keys,Math.max(retry,error instanceof ProviderError?error.retryAt:0)).run();
    throw error;
  }
}
export {validDay,numeric};
