// Repair only revisions of documents already in this fixed creation cohort.
// Newly created sales remain with CDC/the next capture. The original creation
// cutoff continues to govern feed coverage, directory evidence and ownership.
import { ApiError, type Env } from '../http';
import { ProviderError } from './connection';
import { currentHistoryObject } from './historyCurrentObject';
import { readHistoryCdc } from './historyFeedCdc';
import { HISTORY_TYPES, historyHomeCurrency, historyRevision, normalizeHistoryDocument, readHistoryCount, readHistoryEdits, verifyHistoryMemberIds, type HistoryKind, type HistoryDocument } from './historyProvider';
import { HISTORY_SCOPE_VALID } from './historyRouting';
import { changedHistory, type HistoryRun } from './historyState';

const limit = 12;
const maxMembership = 4_000;
const maxRepairReads = 42;
const overlap = 2_000;
const cdcWindow = 30 * 86_400_000;
const freshCapture = () => new ApiError(409, 'quickbooks_history_source_changed', 'A full read is needed to verify the changed QuickBooks sales.');
const racing = () => new ApiError(503, 'quickbooks_history_repair_race', 'A QuickBooks document changed again while it was being verified.');
const activeLease = `EXISTS(SELECT 1 FROM qb_history_automation a JOIN qb_history_directory q ON q.run_id=r.id
  WHERE a.id=1 AND a.enabled=1 AND a.realm=r.realm AND a.generation=r.generation AND a.lease=?3
  AND a.lease_until>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AND q.complete=1)`;
const currentDraft = `r.id=?1 AND r.revision=?2 AND r.state='ready' AND r.stage=4 AND ${HISTORY_SCOPE_VALID} AND ${activeLease}`;
type Read = (url:string) => Promise<any>;
type DocumentKey = {kind:HistoryKind; id:string};
type Edit = {kind:HistoryKind; document:HistoryDocument};
type Notice = DocumentKey & {at:number; token:unknown};
type Cohort = Pick<HistoryRun,'counts'|'created_at'|'from_day'|'to_day'>;

// Some Intuit companies round LastUpdatedTime to seconds. Only advance beyond
// whole, closed seconds so another revision within the same second stays due.
export const closedHistorySecond = (time:number) => Math.floor(time/1000)*1000-1;

export async function queueCaptureRepair(env:Env,run:HistoryRun,lease:string) {
  const result = await env.DB.prepare(`UPDATE qb_history_runs AS r SET counts=json_set(counts,'$.needsRepair',1),
    revision=revision+1 WHERE ${currentDraft}`).bind(run.id,run.revision,lease).run();
  if (!result.meta.changes) throw changedHistory();
}

async function changedSince(read:Read,since:number,started:number) {
  const urlSince = encodeURIComponent(new Date(since).toISOString());
  const notices:Notice[] = [];
  let through=started;
  for (const kind of HISTORY_TYPES) {
    const response=await read('/cdc?entities='+kind+'&changedSince='+urlSince+'&minorversion=75');
    const result=readHistoryCdc(response,kind,since,started);
    // A tombstone lacks its old TxnDate. Never infer that it was outside this period.
    if (!result.complete || result.notices.some(item=>item.operation==='delete')) throw freshCapture();
    through=Math.min(through,result.through);
    const rows=response.CDCResponse[0].QueryResponse[0][kind] ?? [];
    const tokens=new Map<string,unknown>(rows.map((row:any)=>[row.Id,row.SyncToken]));
    for (const item of result.notices) {
      if(item.at>=since)notices.push({kind,id:item.entityId,at:item.at,token:tokens.get(item.entityId)});
    }
    if(notices.length>limit)throw freshCapture();
  }
  return {notices,through:closedHistorySecond(through)};
}

async function confirmEditsForType(read:Read,kind:HistoryKind,run:Cohort,asOf:string,since:number,through:number,touched:Notice[],staged:Set<string>) {
  const edits:Edit[]=[];
  const rows=await readHistoryEdits(read,kind,run.from_day,run.to_day,asOf,since,limit);
  const listed=new Map<string,any>();
  for(const row of rows) {
    const rev=historyRevision(row);
    if(rev.updated>through)throw racing();
    if(rev.created>run.created_at || rev.updated<since || row.TxnDate<run.from_day || row.TxnDate>run.to_day ||
        listed.has(row.Id) || !touched.some(item=>item.id===row.Id))throw freshCapture();
    listed.set(row.Id,row);
  }
  const home=await historyHomeCurrency(read,kind,rows);
  for(const notice of touched) {
    const row=await currentHistoryObject(read,kind,notice.id);
    if(!row || [row.status,row.TxnStatus].some(s=>typeof s==='string'&&s.toLowerCase()==='deleted'))throw freshCapture();
    const current=historyRevision(row);
    if(current.updated>through || current.updated>notice.at)throw racing();
    if(current.updated!==notice.at || (notice.token!==undefined && notice.token!==current.token))throw freshCapture();
    const belongs=current.created<=run.created_at && row.TxnDate>=run.from_day && row.TxnDate<=run.to_day;
    if(belongs!==staged.has(kind+':'+notice.id) || belongs!==listed.has(notice.id))throw freshCapture();
    if(!belongs)continue;
    const candidate=listed.get(notice.id), proposed=normalizeHistoryDocument(kind,row,home);
    const listedRevision=historyRevision(candidate);
    if(current.token!==listedRevision.token || current.created!==listedRevision.created || current.updated!==listedRevision.updated ||
        JSON.stringify(proposed)!==JSON.stringify(normalizeHistoryDocument(kind,candidate,home)))throw freshCapture();
    edits.push({kind,document:proposed});
  }
  return edits;
}

export async function confirmedCaptureEdits(read:Read,run:Cohort,
    stagedKeys:()=>Promise<Set<string>>, started=Date.now()) {
  const counts = JSON.parse(run.counts);
  const previous = counts.verifiedThrough ?? run.created_at;
  const since = previous-overlap;
  if (!Number.isSafeInteger(previous) || previous<run.created_at || since<=started-cdcWindow) throw freshCapture();
  const asOf = new Date(run.created_at).toISOString();
  const {through,notices}=await changedSince(read,since,started);
  if(through<=previous || notices.some(item=>item.at>through))throw racing();
  if(!notices.length)throw freshCapture();
  const staged=await stagedKeys();
  if(staged.size>maxMembership)throw freshCapture();
  const edits:Edit[]=[];
  // COUNT and SELECT on each sales type cover changes CDC might have missed.
  // The type-qualified keys distinguish invoices and credits sharing a numeric ID.
  for(const kind of HISTORY_TYPES) {
    const touched=notices.filter(item=>item.kind===kind);
    edits.push(...await confirmEditsForType(read,kind,run,asOf,since,through,touched,staged));
  }
  if(!edits.length)throw freshCapture();
  const verifiedAt=new Date(through).toISOString();
  // Reserve CDC, edit queries, distinct current reads, preferences, control
  // counts and a token renewal inside resourceReader’s 45-request ceiling.
  const fixedReads=4*HISTORY_TYPES.length+1; // CDC, edit counts, two period controls per type; one Preferences read
  let budget=maxRepairReads-fixedReads-notices.length-new Set(notices.map(n=>n.kind)).size;
  let verifiedIds=0;
  for(const kind of HISTORY_TYPES) {
    let total:number;
    try {
      total=await readHistoryCount(read,kind,run.from_day,run.to_day,asOf,verifiedAt);
    }catch(error){
      if(error instanceof ApiError && error.code==='quickbooks_history_source_changed')throw racing();
      throw error;
    }
    const prefix=kind+':';
    const ids=[...staged].filter(key=>key.startsWith(prefix)).map(key=>key.slice(prefix.length));
    if(total!==counts[kind] || total!==ids.length)throw freshCapture();
    budget-=await verifyHistoryMemberIds(read,kind,run.from_day,run.to_day,asOf,verifiedAt,ids,budget);
    verifiedIds+=ids.length;
  }
  if(verifiedIds!==staged.size)throw freshCapture();
  return {through,edits};
}

export async function repairCapture(env:Env,run:HistoryRun,lease:string,reader:{read:Read;check():Promise<void>}) {
  let verified;
  try {
    verified=await confirmedCaptureEdits(reader.read,run,async()=>{
      const result=await env.DB.prepare(`SELECT kind,remote_id FROM qb_history_docs WHERE run_id=?1
        ORDER BY kind,remote_id LIMIT ?2`).bind(run.id,maxMembership+1).all<{kind:string;remote_id:string}>();
      return new Set(result.results.map(row=>row.kind+':'+row.remote_id));
    });
  }catch(error){
    // Structurally incomplete/oversized evidence cannot certify a partial repair.
    // Intuit outages and rate limits leave the draft intact for the normal retry.
    if(error instanceof ProviderError && (error.providerStatus===414 || (error.providerStatus===400 && error.code==='quickbooks_validation')))throw freshCapture();
    if(error instanceof ApiError && ['quickbooks_history_cdc_incomplete','quickbooks_read_too_large','quickbooks_history_incomplete'].includes(error.code))throw freshCapture();
    throw error;
  }
  await reader.check();
  const token=crypto.randomUUID(), keys=JSON.stringify(verified.edits.map(({kind,document})=>({kind,id:document.id})));
  const [saved]=await env.DB.batch([
    env.DB.prepare(`UPDATE qb_history_runs AS r SET state='reading',revision=revision+1,page_token=?4,
      counts=json_remove(json_set(counts,'$.verifiedThrough',?5),'$.needsRepair') WHERE ${currentDraft}
      AND (SELECT COUNT(*) FROM json_each(?6) e CROSS JOIN qb_history_docs d ON d.run_id=?1 AND d.kind=e.value->>'$.kind'
        AND d.remote_id=e.value->>'$.id')=json_array_length(?6)`)
      .bind(run.id,run.revision,lease,token,verified.through,keys),
    ...verified.edits.map(({kind,document:d})=>env.DB.prepare(`UPDATE qb_history_docs SET day=?5,customer_ref=?6,doc_number=?7,
      net=?8,gross=?9,balance=?10,issue=?11,lines=?12,approved_owner='' WHERE run_id=?1 AND kind=?3 AND remote_id=?4
      AND EXISTS(SELECT 1 FROM qb_history_runs WHERE id=?1 AND page_token=?2)`)
      .bind(run.id,token,kind,d.id,d.day,d.customerRef,d.number,d.net,d.gross,d.balance,d.issue,JSON.stringify(d.lines))),
  ]);
  if(!saved.meta.changes)throw changedHistory();
}
