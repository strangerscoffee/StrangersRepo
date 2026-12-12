// A bounded D1 inbox and scheduled reconciliation recover missed/out-of-order notifications.
import {ApiError,type Env} from '../http';
import {decimalPence,type Environment} from './preview';
import {activeCompany,companyScope,connection,configuration,current,ProviderError,resourceReader,type Connection} from './connection';
import {processExport} from './ledger';
import {refreshObservation} from './observations';
import {observeMatched} from './matchedObservations';
import {settings} from './settings';
import type {ExportOperation} from './operationTypes';
import {confirmPaymentVoid,paymentInvoiceIds,rememberPaymentInvoices} from './paymentLinks';
import {confirmedPaymentVoid,projectPayment,readPayment,readSnapshotPayment} from './paymentReceipts';
interface Event {event_key:string;environment:Environment;realm_id:string;entity:string;entity_id:string;operation:string;event_at:number;state:string;attempts:number;retry_at:number;lease_owner:string|null;lease_until:number;created_at:number}
interface ClaimedEvent extends Event {connection_generation:string;connection_version:number}
interface ReconcileState {environment:Environment;realm_id:string;checkpoint:string;cursor:number;updated_at:number;last_full_at:number;last_error:string;retry_at:number;lease_owner:string|null;lease_until:number}
// Retain notices received during a point read, but don't let another notice for
// that same record bypass a live lease or the provider's retry delay.
const readyEvent = `e.state IN ('queued','processing') AND e.lease_until<=?1
  AND e.retry_at<=?1 AND NOT EXISTS (
    SELECT 1 FROM quickbooks_events other WHERE other.environment=e.environment AND other.realm_id=e.realm_id
      AND other.entity=e.entity AND other.entity_id=e.entity_id AND other.event_key<>e.event_key
      AND other.state IN ('queued','processing')
      AND ((other.state='queued' AND other.retry_at>?1
        AND NOT (e.entity='Payment' AND e.operation='delete' AND other.operation='snapshot' AND other.event_at<=e.event_at+2000)) OR (other.state='processing' AND other.lease_until>?1))
  ) AND (e.entity<>'Payment' OR NOT EXISTS(SELECT 1 FROM qb_payment_sync s
    WHERE s.environment=c.environment AND s.realm_id=c.realm_id
      AND s.connection_generation=c.generation AND s.connection_version=c.version AND s.retry_at>?1))`;
const pollLeaseCurrent = `lease_until>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)`;
export const machineRequest=(env:Env)=>new Request(env.QUICKBOOKS_REDIRECT_URI||'https://'+(env.ADMIN_HOST||env.COOKIE_DOMAIN||'staffstrangerscoffee.com')+'/api/admin/wholesale/quickbooks/status');
async function enqueueInvoices(env:Env,mode:Environment,realm:string,prefix:string,ids?:string[],fence?:{pollOwner:string}|{company:Connection}){
  const filtered=ids?.filter(id=>/^\d{1,32}$/.test(id));
  const pollOwner=fence&&'pollOwner' in fence?fence.pollOwner:undefined;
  const company=fence&&'company' in fence?fence.company:undefined;
  const write=env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    SELECT ?||':'||e.remote_id,e.environment,e.realm_id,'Invoice',e.remote_id,'refresh',?,? FROM (
      SELECT environment,realm_id,remote_id FROM quickbooks_exports WHERE state='linked'
      UNION SELECT environment,realm_id,remote_id FROM wholesale_invoiced_elsewhere) e
    WHERE e.environment=? AND e.realm_id=?
      ${filtered?'AND e.remote_id IN (SELECT value FROM json_each(?))':''}
      ${pollOwner?`AND EXISTS(SELECT 1 FROM quickbooks_reconciliation r WHERE r.environment=e.environment AND r.realm_id=e.realm_id
        AND r.lease_owner=? AND ${pollLeaseCurrent})`:''}
      ${company?`AND ${activeCompany}`:''}
      AND NOT EXISTS(SELECT 1 FROM quickbooks_events q WHERE q.environment=e.environment AND q.realm_id=e.realm_id
        AND q.entity='Invoice' AND q.entity_id=e.remote_id AND q.state='queued' AND q.retry_at<=?)
    ON CONFLICT(event_key) DO NOTHING`)
    .bind(prefix,Date.now(),Date.now(),mode,realm,...(filtered?[JSON.stringify(filtered)]:[]),
      ...(pollOwner?[pollOwner]:[]),...(company?companyScope(company):[]),Date.now());
  const [, count] = await env.DB.batch<{queued: number}>([write, env.DB.prepare('SELECT changes() AS queued')]);
  return count.results[0]?.queued ?? 0;
}
export async function requestReconciliation(env:Env,mode:Environment){
  const company=await connection(env,mode);if(company.status!=='connected')throw new ApiError(409,'quickbooks_reconnect','Connect this company before refreshing its payments.');
  await env.DB.prepare("UPDATE quickbooks_events SET state='queued',attempts=0,retry_at=0,last_error='' WHERE environment=? AND realm_id=? AND state IN ('review','paused')").bind(mode,company.realm_id).run();
  return enqueueInvoices(env,mode,company.realm_id,'manual:'+mode+':'+company.realm_id+':'+Math.floor(Date.now()/60000));
}
function finishEvent(env:Env,row:Event,owner:string,state='done',error='',retryAt=0){
  return env.DB.prepare('UPDATE quickbooks_events SET state=?,last_error=?,retry_at=?,lease_owner=NULL,lease_until=0 WHERE event_key=? AND lease_owner=? AND lease_until>?').bind(state,error,retryAt,row.event_key,owner,Date.now());
}
async function completeEvent(env:Env,row:Event,owner:string,state='done',error='',retryAt=0){
  await finishEvent(env,row,owner,state,error,retryAt).run();
}
async function paymentEventInvoices(req: Request, env: Env, company: Connection, row: Event, owner: string,
  pointRead: { startedAt?: number }): Promise<string[] | undefined> {
  if (!['create','update','void','delete','check','snapshot','sweep'].includes(row.operation)) return undefined;
  const staged = await readSnapshotPayment(env, company, row);
  const cdcToken = /^receipt-sync:[^:]+:cdc:Payment:\d+:\d+:(?:create|update):([^:]*)$/.exec(row.event_key)?.[1];
  const notice = { operation: row.operation, at: row.event_at, cdcToken, lease: { key: row.event_key, owner } };
  let authoritative = !staged;
  let observation = staged || await readPayment(req, env, company, row.entity_id);
  let result = await projectPayment(env, company, row.entity_id, observation.payment, observation.startedAt, notice).catch(error => {
    if (staged && error instanceof ProviderError && error.providerStatus === 503) return undefined;
    throw error;
  });
  if (!result || (staged && !result.saved)) {
    authoritative = true;
    observation = await readPayment(req, env, company, row.entity_id);
    result = await projectPayment(env, company, row.entity_id, observation.payment, observation.startedAt, notice);
  }
  const { payment } = observation;
  const { saved, previousInvoiceIds } = result;
  if (saved) {
    if (authoritative && payment && ['create', 'update'].includes(row.operation)) pointRead.startedAt = observation.startedAt;
    const { maybeAutoReservePayment, revalidatePaymentReservations, savedPaymentReceipt } = await import('./paymentReservations');
    await revalidatePaymentReservations(env, company, row.entity_id);
    const receipt = await savedPaymentReceipt(env, company, row.entity_id);
    if (receipt && !row.event_key.startsWith('payment-integrity:')) await maybeAutoReservePayment(env, company, receipt);
  }
  if (!payment) return row.operation==='check' ? [] : previousInvoiceIds.length ? previousInvoiceIds : undefined;

  const ids = [...new Set([...paymentInvoiceIds(payment), ...previousInvoiceIds])];
  await rememberPaymentInvoices(env,company,row.entity_id,ids);
  if (confirmedPaymentVoid(payment)) {
    const affected = [...new Set([...ids, ...await confirmPaymentVoid(env,company,row.entity_id)])];
    return affected.length || row.operation==='check' ? affected : undefined;
  }
  if (row.operation==='check') return [];
  if (ids.length || ['create','snapshot','sweep'].includes(row.operation) && Array.isArray(payment.Line)) return ids;
  // A period scan of an unapplied receipt need not re-read every linked invoice.
  if (['snapshot','sweep'].includes(row.operation) && decimalPence(payment.TotalAmt)===decimalPence(payment.UnappliedAmt)) return [];
  return undefined;
}
// Each five-minute run reads up to this many invoices whose payments changed (the owner's request,
// 10 Dec 2026: one payment edited in QuickBooks can touch a hundred invoices, and staff labels for
// those customers wait until each is read), within a time budget, well inside QuickBooks' rate limit.
export const REREADS_PER_RUN=25;
const REREAD_BUDGET_MS=90_000;
const receiptEvent = "e.event_key GLOB 'receipt-sync:*'";
type ReceiptSelection = {
  company: Connection;
  prefix?: string;
  excludedPrefixes?: string[];
  urgent?: boolean;
  budget?: { mayStart(): boolean; simpleOnly(): boolean };
};

function finishCoveredChanges(env: Env, company: Connection, row: Event, owner: string, startedAt: number) {
  // A later arrival can refer to a change made while QuickBooks was serving
  // this read. Likewise, a same-second CDC notice can carry a newer token.
  const token = "substr(e.event_key,instr(e.event_key,':cdc:Payment:')+length(':cdc:Payment:'||e.entity_id||':'||e.event_at||':'||e.operation||':'))";
  return env.DB.prepare(`UPDATE quickbooks_events AS e SET state='done',retry_at=0,last_error='',lease_owner=NULL,lease_until=0
    WHERE e.environment=? AND e.realm_id=? AND e.entity='Payment' AND e.entity_id=?
      AND e.operation IN ('create','update') AND e.state='queued' AND e.attempts=0 AND e.created_at<?
      AND EXISTS(SELECT 1 FROM quickbooks_events WHERE event_key=? AND lease_owner=? AND lease_until>?)
      AND ${activeCompany}
      AND EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=e.environment AND p.realm_id=e.realm_id
        AND p.payment_id=e.entity_id AND p.connection_generation=? AND p.connection_version=? AND p.read_started_at=?
        AND p.status IN ('applied','available') AND p.sync_token>=0 AND p.provider_updated_at>=e.event_at
        AND (e.event_key NOT GLOB 'receipt-sync:*' OR (e.event_key GLOB 'receipt-sync:*:cdc:Payment:*'
          AND (${token}='' OR (length(${token})<=16 AND ${token} NOT GLOB '*[^0-9]*' AND CAST(${token} AS INTEGER)<=p.sync_token)))))`)
    .bind(company.environment, company.realm_id, row.entity_id, startedAt, row.event_key, owner, Date.now(),
      ...companyScope(company), company.generation, company.version, startedAt);
}
type EventSelection = 'financial' | ReceiptSelection;
export async function processEvents(req:Request,env:Env,limit=2,preferredKeys?:string[],until=Infinity,selection?:EventSelection){
  const receipt = typeof selection === 'object' ? selection : undefined;
  const overduePage = receipt?.urgent && receipt.prefix ? `AND NOT EXISTS(SELECT 1 FROM quickbooks_events e
    WHERE e.event_key>=? AND e.event_key<? AND e.created_at<=?1-20000 AND ${readyEvent})` : '';
  const receiptFilter = receipt ? `AND ${receipt.urgent ? "(NOT (" + receiptEvent + ") AND e.entity='Payment')" : receiptEvent} AND c.environment=? AND c.realm_id=? AND c.generation=? AND c.version=?
    ${receipt.urgent ? overduePage : receipt.prefix ? 'AND e.event_key>=? AND e.event_key<?' : `AND NOT EXISTS (
      SELECT 1 FROM json_each(?) p WHERE e.event_key>=p.value AND e.event_key<p.value||char(65535)
    )`}` : selection === 'financial' ? `AND NOT (${receiptEvent})` : '';
  const receiptArgs = receipt ? [...companyScope(receipt.company),
    ...(receipt.prefix ? [receipt.prefix, receipt.prefix + '\uffff'] : receipt.urgent ? [] : [JSON.stringify(receipt.excludedPrefixes || [])])] : [];
  const eventPriority = receipt?.urgent ? "CASE WHEN e.created_at<=?1-60000 OR e.operation IN ('void','delete','check') THEN 0 ELSE 1 END," :
    receipt?.prefix ? `CASE WHEN e.operation IN ('snapshot','sweep') AND EXISTS(
      SELECT 1 FROM qb_payment_receipts p WHERE p.environment=e.environment AND p.realm_id=e.realm_id
        AND p.payment_id=e.entity_id AND p.status='available') THEN 0 ELSE 1 END,` : '';
  // Revalidating multiple holds has a variable number of D1 queries. Give
  // that work a whole turn and only claim simple receipts later in a turn.
  const budgetFilter = receipt?.budget ? `AND (?=0 OR NOT EXISTS(SELECT 1 FROM qb_payment_reservations r
    WHERE r.environment=e.environment AND r.realm_id=e.realm_id AND r.payment_id=e.entity_id
      AND r.status IN ('reserved','review','applied')))` : '';
  let processed = false;
  for(let count=0;count<limit&&Date.now()<until;count++){
    if (receipt?.budget && !receipt.budget.mayStart()) break;
    const owner=crypto.randomUUID(),now=Date.now();
    const row=await env.DB.prepare(`UPDATE quickbooks_events SET state='processing',attempts=attempts+1,lease_owner=?2,lease_until=?3
      WHERE event_key=(SELECT e.event_key FROM quickbooks_events e JOIN quickbooks_connections c
        ON c.environment=e.environment AND c.realm_id=e.realm_id AND c.status='connected'
        WHERE ${readyEvent} ${preferredKeys?'AND e.event_key IN (SELECT value FROM json_each(?4))':''} ${receiptFilter} ${budgetFilter}
        ORDER BY ${eventPriority}e.created_at,e.event_key LIMIT 1) RETURNING *,
        (SELECT generation FROM quickbooks_connections WHERE environment=quickbooks_events.environment) AS connection_generation,
        (SELECT version FROM quickbooks_connections WHERE environment=quickbooks_events.environment) AS connection_version`)
      .bind(now,owner,now+90000,...(preferredKeys?[JSON.stringify(preferredKeys)]:[]),...receiptArgs,...(receipt?.budget?[Number(receipt.budget.simpleOnly())]:[])).first<ClaimedEvent>();
    if(!row)return processed;
    processed=true;
    try{
      if(row.attempts>8){await completeEvent(env,row,owner,'review','Repeated payment refresh attempts need review.');continue;}
      // Older notices in this realm can still wake a fresh read. An in-flight claim
      // must finish with the same authorisation under which it was selected.
      const company=await connection(env,row.environment);
      if(company.status!=='connected'||company.realm_id!==row.realm_id||company.generation!==row.connection_generation||company.version!==row.connection_version){
        throw new ApiError(409,'quickbooks_changed','The QuickBooks connection changed before the payment check.');
      }
      const pointRead: { startedAt?: number } = {};
      if(row.entity==='Invoice'){
        const linked=await env.DB.prepare("SELECT * FROM quickbooks_exports WHERE environment=? AND realm_id=? AND remote_id=? AND state='linked'").bind(row.environment,row.realm_id,row.entity_id).first<ExportOperation>();if(linked)await refreshObservation(req,env,linked,company);
        else if(await env.DB.prepare('SELECT 1 FROM wholesale_invoiced_elsewhere WHERE environment=? AND realm_id=? AND remote_id=?').bind(row.environment,row.realm_id,row.entity_id).first()){
          // An invoice raised by hand in QuickBooks and matched to an order: only its balance is kept.
          const resources=await resourceReader(req,env,company),startedAt=Date.now();let remote:any=null;
          try{remote=(await resources.read('/invoice/'+row.entity_id+'?minorversion=75')).Invoice;}catch(error){if(!(error instanceof ProviderError&&error.providerStatus===404))throw error;}
          await resources.check();await observeMatched(env,company,row.entity_id,remote,startedAt);
        }
      }else if(row.entity==='Payment'){
        const ids=await paymentEventInvoices(req,env,company,row,owner,pointRead);
        // Unknown allocations still need the existing company-wide balance recheck.
        const prefix='payment:'+row.event_key;
        if(ids?.length!==0)await enqueueInvoices(env,row.environment,row.realm_id,prefix,ids,{company});
        if(preferredKeys&&ids?.length!==0){
          // Spend the remaining notification budget on its authoritative invoice reads.
          const children=(await env.DB.prepare(`SELECT q.event_key FROM quickbooks_events q
            JOIN quickbooks_exports e ON e.environment=q.environment AND e.realm_id=q.realm_id AND e.remote_id=q.entity_id AND e.state='linked'
            WHERE q.environment=? AND q.realm_id=? AND q.entity='Invoice' AND q.state='queued' AND q.retry_at<=?
            ${ids?'AND q.entity_id IN (SELECT value FROM json_each(?))':''}
            ORDER BY e.id,q.created_at,q.event_key LIMIT ?`).bind(row.environment,row.realm_id,Date.now(),...(ids?[JSON.stringify(ids)]:[]),Math.max(1,limit-count-1)).all<{event_key:string}>()).results;
          preferredKeys=[...preferredKeys,...children.map(child=>child.event_key)];
        }
      }
      await current(env,company);
      if (pointRead.startedAt !== undefined) {
        await env.DB.batch([finishCoveredChanges(env, company, row, owner, pointRead.startedAt), finishEvent(env, row, owner)]);
      } else await completeEvent(env,row,owner);
    }catch(error){
      const retryable=!(error instanceof ApiError)||error instanceof ProviderError&&(error.providerStatus===429||error.providerStatus>=500)||['quickbooks_busy','quickbooks_changed'].includes(error.code);
      const message=error instanceof ApiError?error.message:'The payment check could not be saved. It will retry automatically.';
      const retryAt=retryable?Math.max(Date.now()+Math.min(21600000,60000*2**Math.min(row.attempts-1,8)),error instanceof ProviderError?error.retryAt:0):0;
      const outcome=finishEvent(env,row,owner,retryable?'queued':'paused',message,retryAt);
      if(row.entity==='Payment'&&error instanceof ProviderError&&(error.providerStatus===429||error.providerStatus>=500&&error.retryAt>Date.now())){
        // Persist the company receipt delay and event retry together so a failed alarm
        // or another wake cannot start the next receipt before Retry-After.
        await env.DB.batch([
          env.DB.prepare(`UPDATE qb_payment_sync SET retry_at=MAX(retry_at,?)
            WHERE environment=? AND realm_id=? AND connection_generation=? AND connection_version=?
            AND EXISTS (SELECT 1 FROM quickbooks_events WHERE event_key=? AND lease_owner=? AND lease_until>?)`)
            .bind(retryAt,row.environment,row.realm_id,row.connection_generation,row.connection_version,row.event_key,owner,Date.now()),
          outcome,
        ]);
        return processed;
      }
      await outcome.run();
      // QuickBooks asked us to slow down: leave the rest for a later run.
      if(error instanceof ProviderError&&error.providerStatus===429)return processed;
    }
  }
  return processed;
}
export async function health(env:Env,mode:Environment,realm:string){
  const [queue,events,sync,ownership]=await Promise.all([
    env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN state IN ('queued','sending','uncertain') THEN 1 ELSE 0 END),0) AS pending,COALESCE(SUM(CASE WHEN state IN ('review','paused') THEN 1 ELSE 0 END),0) AS review FROM quickbooks_exports WHERE environment=? AND realm_id=?").bind(mode,realm).first(),
    env.DB.prepare("SELECT COUNT(*) AS pending FROM quickbooks_events WHERE environment=? AND realm_id=? AND state<>'done'").bind(mode,realm).first(),
    env.DB.prepare('SELECT updated_at,last_error,checkpoint FROM quickbooks_reconciliation WHERE environment=? AND realm_id=?').bind(mode,realm).first(),
    env.DB.prepare(`SELECT x.order_id AS orderId,x.doc_number AS invoiceNumber,m.ownership_issue AS reason
      FROM wholesale_invoiced_elsewhere x JOIN quickbooks_matched_observations m
        ON m.environment=x.environment AND m.realm_id=x.realm_id AND m.remote_id=x.remote_id
      WHERE x.environment=? AND x.realm_id=? AND m.ownership_issue<>''
      ORDER BY m.observed_at DESC,x.order_id LIMIT 6`).bind(mode,realm).all(),
  ]);return{exports:queue,events,sync,ownership:ownership.results};
}

async function pollChanges(req:Request,env:Env){
  const companies=(await env.DB.prepare("SELECT environment,realm_id FROM quickbooks_connections WHERE status='connected' ORDER BY environment").all<{environment:Environment;realm_id:string}>()).results;
  const candidates:ReconcileState[]=[];
  for(const company of companies){
    if(!(await configuration(req,env,company.environment)).config)continue;
    await env.DB.prepare('INSERT OR IGNORE INTO quickbooks_reconciliation(environment,realm_id) VALUES(?,?)').bind(company.environment,company.realm_id).run();
    const row=await env.DB.prepare('SELECT * FROM quickbooks_reconciliation WHERE environment=? AND realm_id=?').bind(company.environment,company.realm_id).first<ReconcileState>();
    if(row&&row.lease_until<=Date.now()&&row.retry_at<=Date.now()&&row.updated_at<Date.now()-240000)candidates.push(row);
  }
  const row=candidates.sort((a,b)=>a.updated_at-b.updated_at)[0];if(!row)return false;
  const owner=crypto.randomUUID(),now=Date.now(),locked=await env.DB.prepare(`UPDATE quickbooks_reconciliation SET lease_owner=?1,lease_until=?2
    WHERE environment=?3 AND realm_id=?4 AND lease_until<=?5 AND retry_at<=?5 AND updated_at<?6 RETURNING *`)
    .bind(owner,now+90000,row.environment,row.realm_id,now,now-240000).first<ReconcileState>();if(!locked)return false;
  let checkpoint=locked.checkpoint,lastError='',retryAt=0,fullAt=locked.last_full_at,requiresSweep=false;
  try{
    const company=await connection(env,row.environment);
    if(company.realm_id!==row.realm_id)throw new ApiError(409,'quickbooks_company_changed','Reconciliation is waiting for the original QuickBooks company.');
    const resources=await resourceReader(req,env,company),since=Date.parse(locked.checkpoint),startedAt=Date.now();
    const oldest=startedAt-29*86400000;
    const start=new Date(Number.isFinite(since)?Math.max(oldest,since-120000):startedAt-3600000).toISOString();
    const changed=await resources.read('/cdc?entities=Invoice&changedSince='+encodeURIComponent(start)+'&minorversion=75');await resources.check();
    const earliest=Number.isFinite(since)?Math.max(since,Date.parse(start)):Date.parse(start);
    const page=invoiceChanges(changed,startedAt,earliest);
    const through=new Date(page.through).toISOString();
    // A capped response is recovered by the point-read sweep before the cursor advances.
    requiresSweep=page.capped||!Number.isFinite(since)||since<oldest;
    if(!requiresSweep)await enqueueInvoices(env,row.environment,row.realm_id,'cdc:'+row.environment+':'+row.realm_id+':'+through,page.ids,{pollOwner:owner});
    checkpoint=through;
  }catch(error){lastError=error instanceof ApiError?error.message:'QuickBooks change reconciliation needs review.';retryAt=error instanceof ProviderError?Math.max(Date.now()+60000,error.retryAt):Date.now()+300000;}
  try{
    if(requiresSweep||fullAt<Date.now()-86400000){
      // Two capped windows on the same day can affect different invoices. A previous
      // completed sweep must not collide with the work keys needed for this window.
      const key=requiresSweep?owner:Math.floor(Date.now()/86400000);
      await enqueueInvoices(env,row.environment,row.realm_id,'sweep:'+row.environment+':'+row.realm_id+':'+key,undefined,{pollOwner:owner});
      fullAt=Date.now();
    }
    // Invoices matched by hand that haven't been read yet (new matches, and those made before their balances were kept).
    const unseen=(await env.DB.prepare(`SELECT DISTINCT x.remote_id FROM wholesale_invoiced_elsewhere x LEFT JOIN quickbooks_matched_observations m
      ON m.environment=x.environment AND m.realm_id=x.realm_id AND m.remote_id=x.remote_id
      WHERE x.environment=? AND x.realm_id=? AND (m.remote_id IS NULL OR m.observed_at=0) LIMIT 100`).bind(row.environment,row.realm_id).all<{remote_id:string}>()).results.map(r=>r.remote_id);
    if(unseen.length)await enqueueInvoices(env,row.environment,row.realm_id,'matched:'+row.environment+':'+row.realm_id+':'+Math.floor(Date.now()/60000),unseen,{pollOwner:owner});
    await env.DB.prepare(`UPDATE quickbooks_reconciliation SET checkpoint=?,updated_at=?,last_full_at=?,last_error=?,retry_at=?,lease_owner=NULL,lease_until=0
      WHERE environment=? AND realm_id=? AND lease_owner=? AND ${pollLeaseCurrent}`)
      .bind(checkpoint,Date.now(),fullAt,lastError,retryAt,row.environment,row.realm_id,owner).run();
  }catch(error){await env.DB.prepare('UPDATE quickbooks_reconciliation SET lease_owner=NULL,lease_until=0 WHERE environment=? AND realm_id=? AND lease_owner=?').bind(row.environment,row.realm_id,owner).run();throw error;}
  return true;
}

function invoiceChanges(value:unknown,startedAt:number,checkpoint:number){
  const incomplete=()=>new ApiError(503,'quickbooks_unavailable','QuickBooks change reconciliation returned an incomplete response. It will retry from the last confirmed check.');
  const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
  if(!record(value)||Object.hasOwn(value,'Fault')||!Array.isArray(value.CDCResponse)||value.CDCResponse.length!==1)throw incomplete();
  const envelope=value.CDCResponse[0],time=typeof value.time==='string'?Date.parse(value.time):NaN;
  const through=Math.min(time,startedAt);
  if(!record(envelope)||Object.hasOwn(envelope,'Fault')||!Number.isFinite(time)||time>startedAt+120000||through<checkpoint)throw incomplete();
  const pages=envelope.QueryResponse;
  const page=Array.isArray(pages)?(pages.length===1?pages[0]:null):pages;
  if(!record(page))throw incomplete();
  if(Object.keys(page).some(key=>!['Invoice','startPosition','maxResults','totalCount','domain','time','sparse'].includes(key))||
    (page.domain!==undefined&&page.domain!=='QBO')||(page.sparse!==undefined&&page.sparse!==false)||
    (page.time!==undefined&&(typeof page.time!=='string'||!Number.isFinite(Date.parse(page.time))))||
    (page.startPosition!==undefined&&page.startPosition!==1&&page.startPosition!==0))throw incomplete();
  // Intuit's documented unchanged response is an empty object. Accept an explicit
  // zero-count reply with ordinary metadata as well, but not omitted nonzero rows.
  if(!Object.hasOwn(page,'Invoice')){
    if((page.maxResults===undefined||page.maxResults===0)&&(page.totalCount===undefined||page.totalCount===0))
      return {through,capped:false,ids:[] as string[]};
    throw incomplete();
  }
  if(!Array.isArray(page.Invoice)||(page.startPosition===0&&page.Invoice.length>0))throw incomplete();
  const invoices=page.Invoice;
  for(const field of ['maxResults','totalCount']){
    if(page[field]!==undefined&&(!Number.isSafeInteger(page[field])||Number(page[field])<invoices.length))throw incomplete();
  }
  if(invoices.length>=1000||Number(page.maxResults)>=1000||Number(page.totalCount)>invoices.length)
    return {through,capped:true,ids:[] as string[]};
  if(page.maxResults!==undefined&&page.maxResults!==invoices.length)throw incomplete();
  const ids=new Set<string>();
  for(const invoice of invoices){
    if(!record(invoice)||typeof invoice.Id!=='string'||!/^\d{1,32}$/.test(invoice.Id)||ids.has(invoice.Id))throw incomplete();
    ids.add(invoice.Id);
  }
  return {through,capped:false,ids:[...ids]};
}
export async function runQuickBooksJobs(env:Env){
  const req=machineRequest(env),state=await settings(env);
  const { queuePaymentIntegrityRechecks } = await import('./paymentHealth');
  try {
    await queuePaymentIntegrityRechecks(env, await connection(env, state.active_environment));
  } catch (error) {
    console.warn('QuickBooks payment integrity sweep will retry', error instanceof Error ? error.name : 'Unknown error');
  }
  // Incoming notifications must not starve missed-event recovery indefinitely.
  const overdue=await env.DB.prepare("SELECT c.environment FROM quickbooks_connections c LEFT JOIN quickbooks_reconciliation r ON r.environment=c.environment AND r.realm_id=c.realm_id WHERE c.status='connected' AND COALESCE(r.updated_at,0)<? AND COALESCE(r.retry_at,0)<=? AND COALESCE(r.lease_until,0)<=? LIMIT 1").bind(Date.now()-900000,Date.now(),Date.now()).first();
  if(overdue&&await pollChanges(req,env))return;
  const queued=await env.DB.prepare("SELECT id FROM quickbooks_exports WHERE environment=? AND (state IN ('queued','uncertain') OR (state='sending' AND lease_until<=?)) AND retry_at<=? ORDER BY created_at,id LIMIT 1").bind(state.active_environment,Date.now(),Date.now()).first<{id:number}>();
  if(queued)await processExport(req,env,queued.id);
  const event=await env.DB.prepare(`SELECT e.event_key FROM quickbooks_events e JOIN quickbooks_connections c
    ON c.environment=e.environment AND c.realm_id=e.realm_id AND c.status='connected' WHERE ${readyEvent} AND NOT (${receiptEvent}) LIMIT 1`).bind(Date.now()).first();
  if(event){await processEvents(req,env,REREADS_PER_RUN,undefined,Date.now()+REREAD_BUDGET_MS,'financial');return;}
  if(queued)return;
  await pollChanges(req,env);
}

export async function pruneQuickBooksPaymentEvents(env:Env,now=Date.now()){
  await env.DB.prepare(`DELETE FROM quickbooks_events WHERE event_key IN (
    SELECT event_key FROM quickbooks_events WHERE state='done' AND created_at<? ORDER BY created_at,event_key LIMIT 1000
  )`).bind(now-30*86400000).run();
}
