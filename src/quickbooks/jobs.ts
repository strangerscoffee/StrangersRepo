// A bounded D1 inbox and scheduled reconciliation recover missed/out-of-order notifications.
import {ApiError,type Env} from '../http';
import {decimalPence,isVoided,type Environment,type TransactionStatus} from './preview';
import {connection,configuration,ProviderError,resourceReader,type Connection} from './connection';
import {processExport} from './ledger';
import {refreshObservation} from './observations';
import {observeMatched} from './matchedObservations';
import {settings} from './settings';
import type {ExportOperation} from './operationTypes';
import {confirmPaymentVoid,paymentInvoiceIds,rememberPaymentInvoices} from './paymentLinks';
interface Event {event_key:string;environment:Environment;realm_id:string;entity:string;entity_id:string;operation:string;event_at:number;state:string;attempts:number;retry_at:number;lease_owner:string|null;lease_until:number;created_at:number}
interface ReconcileState {environment:Environment;realm_id:string;checkpoint:string;cursor:number;updated_at:number;last_error:string;retry_at:number;lease_owner:string|null;lease_until:number}
// Retain notices received during a point read, but don't let another notice for
// that same record bypass a live lease or the provider's retry delay.
const readyEvent = `e.state IN ('queued','processing') AND e.lease_until<=?1
  AND e.retry_at<=?1 AND NOT EXISTS (
    SELECT 1 FROM quickbooks_events other WHERE other.environment=e.environment AND other.realm_id=e.realm_id
      AND other.entity=e.entity AND other.entity_id=e.entity_id AND other.event_key<>e.event_key
      AND other.state IN ('queued','processing')
      AND ((other.state='queued' AND other.retry_at>?1) OR (other.state='processing' AND other.lease_until>?1))
  )`;
export const machineRequest=(env:Env)=>new Request(env.QUICKBOOKS_REDIRECT_URI||'https://'+(env.ADMIN_HOST||env.COOKIE_DOMAIN||'staffstrangerscoffee.com')+'/api/admin/wholesale/quickbooks/status');
async function enqueueInvoices(env:Env,mode:Environment,realm:string,prefix:string,ids?:string[]){
  const filtered=ids?.filter(id=>/^\d{1,32}$/.test(id));
  const result=await env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
    SELECT ?||':'||e.remote_id,e.environment,e.realm_id,'Invoice',e.remote_id,'refresh',?,? FROM (
      SELECT environment,realm_id,remote_id FROM quickbooks_exports WHERE state='linked'
      UNION SELECT environment,realm_id,remote_id FROM wholesale_invoiced_elsewhere) e
    WHERE e.environment=? AND e.realm_id=?
      ${filtered?'AND e.remote_id IN (SELECT value FROM json_each(?))':''}
      AND NOT EXISTS(SELECT 1 FROM quickbooks_events q WHERE q.environment=e.environment AND q.realm_id=e.realm_id
        AND q.entity='Invoice' AND q.entity_id=e.remote_id AND q.state='queued' AND q.retry_at<=?)
    ON CONFLICT(event_key) DO NOTHING`)
    .bind(prefix,Date.now(),Date.now(),mode,realm,...(filtered?[JSON.stringify(filtered)]:[]),Date.now()).run();return result.meta.changes||0;
}
export async function requestReconciliation(env:Env,mode:Environment){
  const company=await connection(env,mode);if(company.status!=='connected')throw new ApiError(409,'quickbooks_reconnect','Connect this company before refreshing its payments.');
  await env.DB.prepare("UPDATE quickbooks_events SET state='queued',attempts=0,retry_at=0,last_error='' WHERE environment=? AND realm_id=? AND state IN ('review','paused')").bind(mode,company.realm_id).run();
  return enqueueInvoices(env,mode,company.realm_id,'manual:'+mode+':'+company.realm_id+':'+Math.floor(Date.now()/60000));
}
async function completeEvent(env:Env,row:Event,owner:string,state='done',error='',retryAt=0){
  await env.DB.prepare('UPDATE quickbooks_events SET state=?,last_error=?,retry_at=?,lease_owner=NULL,lease_until=0 WHERE event_key=? AND lease_owner=? AND lease_until>?').bind(state,error,retryAt,row.event_key,owner,Date.now()).run();
}
async function paymentEventInvoices(req: Request, env: Env, company: Connection, row: Event): Promise<string[] | undefined> {
  if (!['create','update','void','check'].includes(row.operation)) return undefined;
  const resources = await resourceReader(req,env,company);
  let payment: (TransactionStatus & { Id?: unknown; Line?: unknown }) | undefined;
  try { payment=(await resources.read('/payment/'+row.entity_id+'?minorversion=75')).Payment; }
  catch(error) { if (!(error instanceof ProviderError&&error.providerStatus===404)) throw error; }
  await resources.check();
  if (!payment || String(payment.Id)!==row.entity_id) return row.operation==='check'?[]:undefined;

  const scope = { environment: row.environment, realmId: row.realm_id };
  const ids = paymentInvoiceIds(payment);
  await rememberPaymentInvoices(env,scope,row.entity_id,ids);
  if (isVoided(payment)&&decimalPence(payment.TotalAmt)===0) {
    const affected = await confirmPaymentVoid(env,scope,row.entity_id);
    return affected.length || row.operation==='check' ? affected : undefined;
  }
  // A void notice can reach us before QuickBooks serves the revised Payment record.
  if (row.operation==='void') throw new ProviderError(503);
  if (row.operation==='check') return [];
  return row.operation==='create'&&Array.isArray(payment.Line)?ids:undefined;
}
export async function processEvents(req:Request,env:Env,limit=2,preferredKeys?:string[]){
  for(let count=0;count<limit;count++){
    const owner=crypto.randomUUID(),now=Date.now();
    const row=await env.DB.prepare(`UPDATE quickbooks_events SET state='processing',attempts=attempts+1,lease_owner=?2,lease_until=?3
      WHERE event_key=(SELECT e.event_key FROM quickbooks_events e JOIN quickbooks_connections c
        ON c.environment=e.environment AND c.realm_id=e.realm_id AND c.status='connected'
        WHERE ${readyEvent} ${preferredKeys?'AND e.event_key IN (SELECT value FROM json_each(?4))':''}
        ORDER BY e.created_at,e.event_key LIMIT 1) RETURNING *`)
      .bind(now,owner,now+90000,...(preferredKeys?[JSON.stringify(preferredKeys)]:[])).first<Event>();
    if(!row)return;
    try{
      if(row.attempts>8){await completeEvent(env,row,owner,'review','Repeated payment refresh attempts need review.');continue;}
      const company=await connection(env,row.environment);if(company.status!=='connected'||company.realm_id!==row.realm_id){await completeEvent(env,row,owner,'paused','The original company connection needs review.');continue;}
      if(row.entity==='Invoice'){
        const linked=await env.DB.prepare("SELECT * FROM quickbooks_exports WHERE environment=? AND realm_id=? AND remote_id=? AND state='linked'").bind(row.environment,row.realm_id,row.entity_id).first<ExportOperation>();if(linked)await refreshObservation(req,env,linked);
        else if(await env.DB.prepare('SELECT 1 FROM wholesale_invoiced_elsewhere WHERE environment=? AND realm_id=? AND remote_id=?').bind(row.environment,row.realm_id,row.entity_id).first()){
          // An invoice raised by hand in QuickBooks and matched to an order: only its balance is kept.
          const resources=await resourceReader(req,env,company),startedAt=Date.now();let remote:any=null;
          try{remote=(await resources.read('/invoice/'+row.entity_id+'?minorversion=75')).Invoice;}catch(error){if(!(error instanceof ProviderError&&error.providerStatus===404))throw error;}
          await resources.check();await observeMatched(env,company,row.entity_id,remote,startedAt);
        }
      }else if(row.entity==='Payment'){
        const ids=await paymentEventInvoices(req,env,company,row);
        // Unknown allocations still need the existing company-wide balance recheck.
        const prefix='payment:'+row.event_key;
        if(ids?.length!==0)await enqueueInvoices(env,row.environment,row.realm_id,prefix,ids);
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
      await completeEvent(env,row,owner);
    }catch(error){
      const retryable=!(error instanceof ApiError)||error instanceof ProviderError&&(error.providerStatus===429||error.providerStatus>=500)||error.code==='quickbooks_busy';
      const message=error instanceof ApiError?error.message:'The payment check could not be saved. It will retry automatically.';
      await completeEvent(env,row,owner,retryable?'queued':'paused',message,retryable?Math.max(Date.now()+Math.min(21600000,60000*2**Math.min(row.attempts-1,8)),error instanceof ProviderError?error.retryAt:0):0);
    }
  }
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
  const owner=crypto.randomUUID(),locked=await env.DB.prepare('UPDATE quickbooks_reconciliation SET lease_owner=?,lease_until=? WHERE environment=? AND realm_id=? AND lease_until<=? RETURNING *').bind(owner,Date.now()+90000,row.environment,row.realm_id,Date.now()).first<ReconcileState>();if(!locked)return false;
  let checkpoint=row.checkpoint,lastError='',retryAt=0,fullAt=(locked as any).last_full_at||0;
  try{
    const company=await connection(env,row.environment);
    if(company.realm_id!==row.realm_id)throw new ApiError(409,'quickbooks_company_changed','Reconciliation is waiting for the original QuickBooks company.');
    const resources=await resourceReader(req,env,company),since=Date.parse(row.checkpoint);
    const start=new Date(Number.isFinite(since)?Math.max(Date.now()-29*86400000,since-120000):Date.now()-3600000).toISOString();
    const changed=await resources.read('/cdc?entities=Invoice&changedSince='+encodeURIComponent(start)+'&minorversion=75');await resources.check();
    if(!Array.isArray(changed.CDCResponse))throw new ApiError(503,'quickbooks_unavailable','QuickBooks change reconciliation returned an unexpected response.');
    const invoices=changed.CDCResponse.flatMap((response:any)=>Array.isArray(response.QueryResponse)?response.QueryResponse:[response.QueryResponse]).flatMap((query:any)=>Array.isArray(query?.Invoice)?query.Invoice:[]);
    const ids=invoices.map((invoice:any)=>invoice.Id).filter((id:any)=>typeof id==='string'&&/^\d{1,32}$/.test(id));
    const remoteTime=Date.parse(changed.time),through=Number.isFinite(remoteTime)&&remoteTime<=Date.now()+60000?new Date(remoteTime).toISOString():new Date().toISOString();
    await enqueueInvoices(env,row.environment,row.realm_id,'cdc:'+row.environment+':'+row.realm_id+':'+through,ids);
    // CDC is capped by Intuit. A full owned-invoice sweep recovers truncation and long gaps.
    if(invoices.length>=1000||!Number.isFinite(since)||since<Date.now()-29*86400000)fullAt=0;
    checkpoint=through;
  }catch(error){lastError=error instanceof ApiError?error.message:'QuickBooks change reconciliation needs review.';retryAt=error instanceof ProviderError?Math.max(Date.now()+60000,error.retryAt):Date.now()+300000;}
  try{
    if(fullAt<Date.now()-86400000){await enqueueInvoices(env,row.environment,row.realm_id,'sweep:'+row.environment+':'+row.realm_id+':'+Math.floor(Date.now()/86400000));fullAt=Date.now();}
    // Invoices matched by hand that haven't been read yet (new matches, and those made before their balances were kept).
    const unseen=(await env.DB.prepare(`SELECT DISTINCT x.remote_id FROM wholesale_invoiced_elsewhere x LEFT JOIN quickbooks_matched_observations m
      ON m.environment=x.environment AND m.realm_id=x.realm_id AND m.remote_id=x.remote_id
      WHERE x.environment=? AND x.realm_id=? AND (m.remote_id IS NULL OR m.observed_at=0) LIMIT 100`).bind(row.environment,row.realm_id).all<{remote_id:string}>()).results.map(r=>r.remote_id);
    if(unseen.length)await enqueueInvoices(env,row.environment,row.realm_id,'matched:'+row.environment+':'+row.realm_id+':'+Math.floor(Date.now()/60000),unseen);
    await env.DB.prepare('UPDATE quickbooks_reconciliation SET checkpoint=?,updated_at=?,last_full_at=?,last_error=?,retry_at=?,lease_owner=NULL,lease_until=0 WHERE environment=? AND realm_id=? AND lease_owner=?').bind(checkpoint,Date.now(),fullAt,lastError,retryAt,row.environment,row.realm_id,owner).run();
  }catch(error){await env.DB.prepare('UPDATE quickbooks_reconciliation SET lease_owner=NULL,lease_until=0 WHERE environment=? AND realm_id=? AND lease_owner=?').bind(row.environment,row.realm_id,owner).run();throw error;}
  return true;
}
export async function runQuickBooksJobs(env:Env){
  const req=machineRequest(env),state=await settings(env);
  // Incoming notifications must not starve missed-event recovery indefinitely.
  const overdue=await env.DB.prepare("SELECT c.environment FROM quickbooks_connections c LEFT JOIN quickbooks_reconciliation r ON r.environment=c.environment AND r.realm_id=c.realm_id WHERE c.status='connected' AND COALESCE(r.updated_at,0)<? AND COALESCE(r.retry_at,0)<=? AND COALESCE(r.lease_until,0)<=? LIMIT 1").bind(Date.now()-900000,Date.now(),Date.now()).first();
  if(overdue&&await pollChanges(req,env))return;
  const queued=await env.DB.prepare("SELECT id FROM quickbooks_exports WHERE environment=? AND (state IN ('queued','uncertain') OR (state='sending' AND lease_until<=?)) AND retry_at<=? ORDER BY created_at,id LIMIT 1").bind(state.active_environment,Date.now(),Date.now()).first<{id:number}>();
  if(queued)await processExport(req,env,queued.id);
  const event=await env.DB.prepare(`SELECT e.event_key FROM quickbooks_events e JOIN quickbooks_connections c
    ON c.environment=e.environment AND c.realm_id=e.realm_id AND c.status='connected' WHERE ${readyEvent} LIMIT 1`).bind(Date.now()).first();
  if(event){await processEvents(req,env,queued?1:3);return;}
  if(queued)return;
  await pollChanges(req,env);
}

export async function pruneQuickBooksPaymentEvents(env:Env,now=Date.now()){
  await env.DB.prepare(`DELETE FROM quickbooks_events WHERE event_key IN (
    SELECT event_key FROM quickbooks_events WHERE state='done' AND created_at<? ORDER BY created_at,event_key LIMIT 1000
  )`).bind(now-30*86400000).run();
}
