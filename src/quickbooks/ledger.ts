// A durable frozen operation is recorded before any Accounting API create.
import {staffWritePermission,type StaffWritePermission} from '../access';
import type {StaffSession,User} from '../auth';
import {audit} from '../audit';
import {ApiError,type Env,invalid} from '../http';
import {version} from '../wholesaleStore';
import {issuedInvoice,issuedInvoiceSnapshot,type InvoiceDocument} from '../wholesaleInvoices';
import {activeCompany,companyScope,connection,ProviderError,qbError,RefusedWriteRecoveryError,resourceReader,writeWasRefused,type Connection} from './connection';
import {mapping,mappingStillMatches,productLinks,verifiedMapping,verifyFrozenReferences,changed} from './mappings';
import {buildPayload,matchesInvoice,vatKey,withOnlinePayment} from './payload';
import {decimalPence,previewInvoice,type Environment,type ExportPreview} from './preview';
import {requireExportMode,settings} from './settings';
import {digest} from './crypto';
import {observe,refreshObservation,observation} from './observations';
import {isPrewriteNumberConflict,operationDTO,sourceHash,type ExportOperation,type Observation} from './operationTypes';
import {automaticAllowed} from './autoPolicy';
import {wakeIntegration} from '../integrationSignals';
import {BILLING_EXPORT_HOLD,billingMatchApproved,isBillingIssue,reviewedAccountAddress,reviewedAddress} from './billingReviews';
import {billingAddressIdentity,invoiceAddressDifference,quickBooksBillingAddress} from './invoiceAddresses';
import {PLAIN_NUMBER,SHARED_FORMS,salesFormsWithNumber,type SalesForm} from './sharedNumber';
import {hasRefusalProof,needsRecovery,originalRetryCompany,recoveryDTO,refusalProof,savedChecks,type RecoveryCheck} from './recoveryState';
const autoPermission=automaticAllowed('quickbooks_exports.invoice_id','quickbooks_exports.created_by');
export async function operation(env:Env,id:number){const row=await env.DB.prepare('SELECT * FROM quickbooks_exports WHERE id=?').bind(id).first<ExportOperation>();if(!row)throw new ApiError(404,'not_found','QuickBooks export not found.');return row;}
export async function operationResult(env:Env,row:ExportOperation){return{...operationDTO(row),observation:await observation(env,row.id)};}
function paidReviewVersion(invoice: InvoiceDocument, review: { paidInvoiceConfirmed?: unknown; paidInvoiceVersion?: unknown }): number {
  const { payment } = invoice;
  if (!payment.paid) return 0;
  if (review.paidInvoiceConfirmed !== true) throw new ApiError(409, 'quickbooks_paid_invoice', 'This invoice is recorded paid on the website. Review how the payment will be reconciled in QuickBooks.');
  if (review.paidInvoiceVersion !== undefined && version(review.paidInvoiceVersion) !== payment.version) {
    throw new ApiError(409, 'quickbooks_payment_changed', 'The website payment changed. Review the current payment before sending.');
  }
  return payment.version;
}

/** Only an export that has never made a write can take a newly reviewed billing address. */
async function applyBillingReview(env:Env,row:ExportOperation,preview:ExportPreview,customer:any,owner:string){
  if(row.write_started_at || row.remote_id || row.recovery_retry_at || !preview.candidate)return row;
  const {billTo}=preview.candidate;
  const observed=quickBooksBillingAddress(customer.BillAddr,billTo.name,customer.DisplayName);
  if(!observed)return row;
  const approved=await reviewedAddress(env,row,observed);
  if(row.auto&&!approved&&invoiceAddressDifference(JSON.parse(row.payload).BillAddr,customer.BillAddr,billTo.name,customer.DisplayName)
    && !await reviewedAccountAddress(env,row,preview.candidate,observed)){
    throw new ApiError(409,'billing_review_required',BILLING_EXPORT_HOLD);
  }
  if(!approved||JSON.stringify(billingAddressIdentity(billTo))===JSON.stringify(billingAddressIdentity(approved)))return row;
  preview.candidate={...preview.candidate,billTo:{...billTo,address:approved.address,postcode:approved.postcode}};
  preview.fingerprint=await digest(JSON.stringify(preview.candidate));
  const payload=JSON.stringify(buildPayload(preview).payload);
  const saved=await env.DB.prepare(`UPDATE quickbooks_exports SET payload=?,payload_hash=?,preview=?,fingerprint=?,updated_at=?,version=version+1
    WHERE id=? AND lease_owner=? AND lease_until>? AND write_started_at=0 AND remote_id='' RETURNING *`)
    .bind(payload,await digest(payload),JSON.stringify(preview),preview.fingerprint,Date.now(),row.id,owner,Date.now())
    .first<ExportOperation>();
  if(!saved)throw changed();
  return saved;
}
export async function queueInvoice(req:Request,env:Env,mode:Environment,invoiceId:number,body:Record<string,any>,user:User,session?:StaffSession){
  const permission=await staffWritePermission(req,env,user,'admin',session);
  const invoice=await issuedInvoice(env,invoiceId),row=await connection(env,mode);
  const existing=await env.DB.prepare('SELECT * FROM quickbooks_exports WHERE environment=? AND realm_id=? AND invoice_id=?').bind(mode,row.realm_id,invoiceId).first<ExportOperation>();
  if(existing){if(existing.fingerprint!==body.fingerprint)throw new ApiError(409,'quickbooks_saved_export','This invoice already has a saved export. Open its original export before continuing.');return existing;}
  const state=await settings(env);if(state.active_environment!==mode||state.version!==version(body.modeVersion))throw new ApiError(409,'quickbooks_mode_changed','The active accounting environment changed. Review the invoice again.');
  if(body.reviewed!==true)throw invalid('Review the company, invoice and export amounts before sending.');
  const paidReview=paidReviewVersion(invoice,body);
  if(mode==='production'&&await env.DB.prepare("SELECT id FROM quickbooks_exports WHERE environment='production' AND invoice_id=?").bind(invoiceId).first())throw new ApiError(409,'quickbooks_company_conflict','This invoice already has a Live export in another company. Review the original link.');
  const verified=await verifiedMapping(req,env,mode,invoice,row),preview=await previewInvoice(invoice,verified.mappings),built=buildPayload(preview);
  if(body.fingerprint!==preview.fingerprint||version(body.connectionVersion)!==row.version||version(body.mappingVersion)!==verified.mappingVersion)throw changed();
  await requireExportMode(req,env,row,built.profiles,state.version);await verified.resources.check();
  const payload=JSON.stringify(built.payload),at=Date.now();
  const saved=await env.DB.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,created_at,updated_at,paid_review_version)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
    WHERE EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment=? AND generation=? AND version=? AND status='connected')
    AND EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment=? AND version=?)
    AND EXISTS(SELECT 1 FROM quickbooks_environment_mappings WHERE environment=? AND realm_id=? AND version=?)
    AND EXISTS(SELECT 1 FROM wholesale_invoices WHERE seq=? AND (paid=0 OR payment_version=?))${permission.sql}
    ON CONFLICT DO NOTHING RETURNING *`)
    .bind(mode,row.realm_id,row.company_name,row.vat_number,invoiceId,preview.requestId,preview.fingerprint,payload,
      await digest(payload),await sourceHash(invoice),user.id,JSON.stringify(preview),JSON.stringify(built.profiles),
      row.generation,verified.mappingVersion,at,at,paidReview,mode,row.generation,row.version,mode,state.version,
      mode,row.realm_id,verified.mappingVersion,invoiceId,paidReview,...permission.args).first<ExportOperation>();
  if(!saved){
    await permission.check(env);
    const raced=await env.DB.prepare('SELECT * FROM quickbooks_exports WHERE environment=? AND realm_id=? AND invoice_id=?').bind(mode,row.realm_id,invoiceId).first<ExportOperation>();
    if(raced?.fingerprint===preview.fingerprint)return raced;
    throw changed();
  }
  await audit(env,'quickbooks_export_queued',user.name,`${user.name} queued invoice ${invoice.number} for QuickBooks ${mode==='production'?'Live':'Sandbox'}.`);return saved;
}
async function finish(env:Env,id:number,owner:string,state:string,error='',retryAt=0){
  await env.DB.prepare(`UPDATE quickbooks_exports SET state=?,last_error=?,retry_at=?,lease_owner=NULL,lease_until=0,updated_at=?,version=version+1,
    recovery_state=CASE WHEN recovery_state='retrying' AND ? IN ('review','paused','uncertain') THEN 'unconfirmed' ELSE recovery_state END
    WHERE id=? AND lease_owner=? AND lease_until>?`).bind(state,error,retryAt,Date.now(),state,id,owner,Date.now()).run();return operation(env,id);
}
async function saveRemote(env:Env,id:number,owner:string,remoteId:string){
  const other=await env.DB.prepare('SELECT id FROM quickbooks_exports WHERE environment=(SELECT environment FROM quickbooks_exports WHERE id=?) AND realm_id=(SELECT realm_id FROM quickbooks_exports WHERE id=?) AND remote_id=? AND id<>?').bind(id,id,remoteId,id).first();
  if(other)throw new ApiError(409,'quickbooks_remote_conflict','This QuickBooks invoice is already linked to another website invoice.');
  await env.DB.prepare('UPDATE quickbooks_exports SET remote_id=?,updated_at=? WHERE id=? AND lease_owner=? AND lease_until>?').bind(remoteId,Date.now(),id,owner,Date.now()).run();
}
const modeGuard = "EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment='production' AND version=?)";
const sourceGuard = 'EXISTS(SELECT 1 FROM wholesale_invoices i WHERE i.seq=quickbooks_exports.invoice_id AND i.data=? AND i.invoice_number=?)';
const savedExportGuard = 'payload=? AND payload_hash=? AND request_id=? AND preview=? AND fingerprint=? AND source_hash=? AND connection_generation=?';
const savedExportScope = (row: ExportOperation) => [row.payload,row.payload_hash,row.request_id,row.preview,row.fingerprint,row.source_hash,row.connection_generation];
const activeAuthor = "EXISTS(SELECT 1 FROM users WHERE id=quickbooks_exports.created_by AND role='admin' AND active=1)";
const availableRemote = `NOT EXISTS(SELECT 1 FROM quickbooks_exports e WHERE e.environment=quickbooks_exports.environment
    AND e.realm_id=quickbooks_exports.realm_id AND e.remote_id=? AND e.id<>quickbooks_exports.id)
  AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere m WHERE m.environment=quickbooks_exports.environment
    AND m.realm_id=quickbooks_exports.realm_id AND m.remote_id=?)`;
type RecoveryLink = { company: Connection; modeVersion: number; sourceData: string; sourceNumber: string; state: 'linked' | 'posted';
  permission?: StaffWritePermission; actor?: User };

async function link(env:Env,row:ExportOperation,owner:string|null,remote:any,created:boolean,startedAt:number,recovery?:RecoveryLink){
  const at=Date.now();
  const ownership=owner?['lease_owner=? AND lease_until>?',owner,at] as const:['version=? AND lease_until<=?',row.version,at] as const;
  const saved=await env.DB.prepare(`UPDATE quickbooks_exports SET state='linked',remote_id=?,sync_token=?,created_remote=?,last_error='',
    lease_owner=NULL,lease_until=0,updated_at=?,version=version+1
    ${recovery?`,manual_retry=CASE WHEN ? THEN auto ELSE manual_retry END,recovery_state=?,recovery_resolved_at=?,recovery_refusal='',
      recovery_checked_at=CASE WHEN ? THEN ? ELSE recovery_checked_at END`:''}
    WHERE id=? AND ${ownership[0]}
    ${recovery?`AND state<>'linked' AND ${activeCompany} AND ${modeGuard} AND ${sourceGuard} AND ${savedExportGuard} AND ${availableRemote}
      ${recovery.permission?.sql || `AND ${activeAuthor}`}`:''}
    RETURNING *`).bind(remote.Id,remote.SyncToken,created?1:0,at,...(recovery?[recovery.actor||row.recovery_retry_at?1:0,recovery.state,at,recovery.actor?1:0,at]:[]),
      row.id,ownership[1],ownership[2],...(recovery?[...companyScope(recovery.company),recovery.modeVersion,recovery.sourceData,recovery.sourceNumber,
        ...savedExportScope(row),remote.Id,remote.Id,...(recovery.permission?.args||[])]:[])).first<ExportOperation>();
  if(!saved){
    await recovery?.permission?.check(env);
    if(recovery)throw changed();
    return operation(env,row.id);
  }
  try { await observe(env,saved,remote,startedAt,recovery?.company); }
  catch(error) {
    if(!recovery||!(error instanceof ApiError)||error.code!=='quickbooks_changed')throw error;
  }
  await audit(env,'quickbooks_invoice_linked',recovery?.actor?.name||'QuickBooks',`Invoice ${JSON.parse(saved.preview).candidate.number} linked to QuickBooks ${saved.environment==='production'?'Live':'Sandbox'}.`);
  if(saved.auto&&!saved.manual_retry&&env.QUICKBOOKS_QUEUE){
    const job=await env.DB.prepare("SELECT source FROM wholesale_auto_invoices WHERE invoice_id=? AND state='exporting'").bind(saved.invoice_id).first<{source:string}>();
    if(job)await wakeIntegration(env.QUICKBOOKS_QUEUE,{key:'auto:'+job.source},async()=>{});
  }
  return saved;
}
export async function retryExport(req:Request,env:Env,id:number,body:Record<string,any>,user:User){
  const old=await operation(env,id);if(old.version!==version(body.ifVersion))throw changed();if(body.reviewed!==true)throw invalid('Review the original saved export before retrying.');
  if(old.state==='linked')return old;if(old.lease_until>Date.now())throw new ApiError(409,'quickbooks_busy','This export is already being processed.');
  if(needsRecovery(old))throw new ApiError(409,'quickbooks_recovery_required','Check the original posting in Payment Hub → Today before retrying.');
  const row=await connection(env,old.environment);if(row.status!=='connected'||row.realm_id!==old.realm_id)throw new ApiError(409,'quickbooks_company_changed','Connect the original company before retrying this export.');
  await requireExportMode(req,env,row,JSON.parse(old.profiles),version(body.modeVersion));
  const paidReview=old.environment==='production'||old.auto ? paidReviewVersion(await issuedInvoice(env,old.invoice_id),body) : 0;
  const saved=await env.DB.prepare(`UPDATE quickbooks_exports SET state='queued',retry_at=0,attempts=0,created_by=?,connection_generation=?,mapping_version=?,manual_retry=auto,paid_review_version=?,last_error='',lease_owner=NULL,lease_until=0,updated_at=?,version=version+1
    WHERE id=? AND version=? AND lease_until<=?
      AND ((environment='sandbox' AND auto=0) OR EXISTS(SELECT 1 FROM wholesale_invoices WHERE seq=quickbooks_exports.invoice_id AND (paid=0 OR payment_version=?)))
    RETURNING *`)
    .bind(user.id,row.generation,(await mapping(env,row.environment,row.realm_id)).version,paidReview,Date.now(),old.id,old.version,Date.now(),paidReview)
    .first<ExportOperation>();if(!saved)throw changed();return saved;
}

type Read = Awaited<ReturnType<typeof resourceReader>>['read'];
type NumberedForm = { kind: SalesForm; remote: any };
type ForeignNumberConflict = { kind: SalesForm; remoteId: string; customerRef: string };
const reference = (value: unknown): value is string => typeof value === 'string' && /^\d{1,32}$/.test(value);
const occupiedOnBothSides = 'More than one QuickBooks record has this number. Reconcile the duplicates before continuing.';
const unverifiedNumberOwner = 'A QuickBooks record already uses this number. Compare the website invoice with the QuickBooks record before retrying.';

async function numberedForms(read: Read, number: string, shared = PLAIN_NUMBER.test(number)) {
  const forms: readonly SalesForm[] = shared ? SHARED_FORMS : ['Invoice'];
  return (await Promise.all(forms.map(async kind =>
    (await salesFormsWithNumber(read, kind, number, 2)).map(remote => ({ kind, remote })),
  ))).flat();
}

function hasRequestMarker(remote:any,requestId:string|null){
  return !!requestId&&String(remote?.PrivateNote||'').trim().split(/\r\n?|\n/).includes('Strangers request: '+requestId);
}

function foreignNumberProof({kind,remote}:NumberedForm,expected:string|null,requestId:string|null): ForeignNumberConflict | null {
  const {Id:remoteId,CustomerRef}=remote||{},customerRef=CustomerRef?.value;
  if(!reference(expected)||!reference(remoteId)||!reference(customerRef)||customerRef===expected||hasRequestMarker(remote,requestId))return null;
  return{kind,remoteId,customerRef};
}

export async function verifyForeignNumberConflict(read:Read,preview:ExportPreview,observedRemoteId=''){
  const candidate=preview.candidate;if(!candidate)return null;
  const forms=await numberedForms(read,candidate.number,true);
  if(forms.length!==1||(observedRemoteId&&
    (forms[0].kind!=='Invoice'||forms[0].remote.Id!==observedRemoteId)))return null;
  const proof=foreignNumberProof(forms[0],candidate.customerRef,preview.requestId);
  if(!proof)return null;
  const remote=forms[0].remote;
  return{...proof,record:{number:candidate.number,remoteId:proof.remoteId,customerRef:proof.customerRef,
    customerName:typeof remote.CustomerRef?.name==='string'?remote.CustomerRef.name.slice(0,180):'',
    invoiceDate:typeof remote.TxnDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(remote.TxnDate)&&Number.isFinite(Date.parse(remote.TxnDate))?remote.TxnDate:null,
    totalPence:decimalPence(remote.TotalAmt),currency:/^[A-Z]{3}$/.test(remote.CurrencyRef?.value||'')?remote.CurrencyRef.value:null}};
}

/** A different QuickBooks ID can still represent the same wholesale business after an alias or merge.
 * Arguments are trusted SQL expressions or parameter placeholders. */
export function foreignCustomerIndependentSql(realm:string,generation:string,foreignRef:string,localId:string,expected:string){
  return `NOT (
    EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=${realm} AND a.generation=${generation} AND a.remote_id=${foreignRef} AND a.local_id=${localId})
    OR EXISTS(SELECT 1 FROM qb_history_links l WHERE l.realm=${realm} AND l.generation=${generation} AND l.remote_id=${foreignRef} AND l.local_id=${localId})
    OR EXISTS(SELECT 1 FROM qb_history_auto_owners o WHERE o.realm=${realm} AND o.generation=${generation} AND o.remote_id=${foreignRef} AND o.local_id=${localId})
    OR EXISTS(SELECT 1 FROM quickbooks_environment_mappings m WHERE m.environment='production' AND m.realm_id=${realm}
      AND json_extract(m.data,'$.customerLinks.'||json_quote(${localId}))=${foreignRef})
    OR EXISTS(SELECT 1 FROM qb_history_delta_merges d WHERE d.realm=${realm} AND d.generation=${generation} AND
      ((d.source_id=${foreignRef} AND d.survivor_id=${expected}) OR (d.source_id=${expected} AND d.survivor_id=${foreignRef}))))`;
}

export async function foreignCustomerIsIndependent(env:Env,row:ExportOperation,localId:string,foreignRef:string){
  if(row.environment!=='production')return true;
  const expected=JSON.parse(row.payload).CustomerRef?.value;
  if(!reference(expected)||!reference(foreignRef)||expected===foreignRef)return false;
  const related=await env.DB.prepare(`SELECT ${foreignCustomerIndependentSql('?1','?2','?3','?4','?5')} AS independent`)
    .bind(row.realm_id,row.connection_generation,foreignRef,localId,expected).first<{independent:number}>();
  return related?.independent===1;
}

const formLabel:Record<SalesForm,string>={Invoice:'an invoice',SalesReceipt:'a sales receipt',CreditMemo:'a credit note'};
const pounds=new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'});
function clashReason({kind,remote}:NumberedForm,number:string,business:string){
  const name=String(remote?.CustomerRef?.name||'another customer').slice(0,80),total=Number(remote?.TotalAmt),date=/^\d{4}-\d{2}-\d{2}$/.test(remote?.TxnDate||'')?new Date(remote.TxnDate+'T12:00:00Z').toLocaleDateString('en-GB',{day:'numeric',month:'short',timeZone:'UTC'}):'';
  const what=[name,remote.TotalAmt!=null&&Number.isFinite(total)?pounds.format(total):'',date].filter(Boolean).join(', ');
  return `Number taken: QuickBooks already has ${formLabel[kind]} ${number} (${what}). Compare it with the website invoice for ${business} and try again once the number is available.`;
}

function storedConflict(row:ExportOperation):ForeignNumberConflict|null{
  if(!row.number_conflict)return null;
  const proof=JSON.parse(row.number_conflict);
  if(!proof||!SHARED_FORMS.includes(proof.kind)||!reference(proof.remoteId)||!reference(proof.customerRef))return null;
  return proof;
}

async function stillForeign(env:Env,read:Read,row:ExportOperation,invoice:InvoiceDocument,proof:ForeignNumberConflict,expected:string|null,allowMissing:boolean){
  try{
    const remote=(await read('/'+proof.kind.toLowerCase()+'/'+proof.remoteId+'?minorversion=75'))[proof.kind];
    const verified=foreignNumberProof({kind:proof.kind,remote},expected,row.request_id);
    return !!verified&&verified.remoteId===proof.remoteId&&(!proof.customerRef||verified.customerRef===proof.customerRef)
      &&await foreignCustomerIsIndependent(env,row,invoice.customerId,verified.customerRef);
  }catch(error){
    if(error instanceof ProviderError&&error.providerStatus===404)return allowMissing;
    throw error;
  }
}

async function previousNumberClaimCleared(env:Env,read:Read,row:ExportOperation,invoice:InvoiceDocument,expected:string|null){
  if(row.remote_id)return stillForeign(env,read,row,invoice,{kind:'Invoice',remoteId:row.remote_id,customerRef:''},expected,false);
  const prior=storedConflict(row);
  return !!prior&&await foreignCustomerIsIndependent(env,row,invoice.customerId,prior.customerRef)
    &&await stillForeign(env,read,row,invoice,prior,expected,true);
}

async function holdNumberConflict(env:Env,row:ExportOperation,owner:string,reason:string,proof:ForeignNumberConflict,company:Connection,modeVersion:number){
  const now=Date.now();
  const saved=await env.DB.prepare(`UPDATE quickbooks_exports SET state='review',last_error=?,number_conflict=?,remote_id='',retry_at=0,
    lease_owner=NULL,lease_until=0,updated_at=?,version=version+1
    WHERE id=? AND lease_owner=? AND lease_until>? AND created_remote=0 AND write_started_at=0 AND write_attempted_at=0
      AND EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment=? AND version=?)
      AND EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment=? AND realm_id=? AND generation=? AND version=? AND status='connected')
    RETURNING *`)
    .bind(reason,JSON.stringify(proof),now,row.id,owner,now,row.environment,modeVersion,
      row.environment,row.realm_id,company.generation,company.version).first<ExportOperation>();
  return saved||finish(env,row.id,owner,'paused','The QuickBooks connection changed while checking this invoice number.');
}

/** Due automatic holds recheck the original company, with no write until the original number is confirmed free. */
export async function recheckAutomaticNumberConflict(req:Request,env:Env,row:ExportOperation,source:string,owner:string){
  if(!row.auto||row.manual_retry||!isPrewriteNumberConflict(row)||row.lease_until>Date.now())return row;
  try{
    const state=await settings(env),company=await connection(env,row.environment);
    if(state.active_environment!==row.environment||company.status!=='connected'||company.realm_id!==row.realm_id||company.generation!==row.connection_generation)return row;
    const invoice=await issuedInvoice(env,row.invoice_id),preview=JSON.parse(row.preview) as ExportPreview,candidate=preview.candidate;
    if(!candidate||invoice.payment.paid||!await frozenExportMatches(row,preview,invoice))return row;
    const resources=await resourceReader(req,env,company),forms=await numberedForms(resources.read,candidate.number);
    const occupied=forms[0];
    let proof=forms.length===1?foreignNumberProof(occupied,candidate.customerRef,row.request_id):null;
    if(proof&&((row.remote_id&&(occupied.kind!=='Invoice'||row.remote_id!==proof.remoteId))
      ||!await foreignCustomerIsIndependent(env,row,invoice.customerId,proof.customerRef)))proof=null;
    if(!occupied&&!await previousNumberClaimCleared(env,resources.read,row,invoice,candidate.customerRef))return row;
    const evidence=proof?JSON.stringify(proof):row.number_conflict;
    if(proof&&row.number_conflict===evidence&&!row.remote_id)return row;
    await resources.check();
    const now=Date.now();
    const reason=proof?clashReason(occupied,candidate.number,candidate.billTo.name)
      :forms.length>1?occupiedOnBothSides:occupied?unverifiedNumberOwner:'';
    const remoteId=occupied&&!proof?row.remote_id:'';
    const rechecked=await env.DB.prepare(`UPDATE quickbooks_exports SET state=?,last_error=?,number_conflict=?,remote_id=?,retry_at=0,updated_at=?,version=version+1
      WHERE id=? AND version=? AND state='review' AND lease_until<=? AND write_started_at=0 AND write_attempted_at=0 AND created_remote=0 AND auto=1 AND manual_retry=0
        AND EXISTS(SELECT 1 FROM wholesale_auto_invoices a WHERE a.source=? AND a.invoice_id=quickbooks_exports.invoice_id
          AND a.customer_id=? AND a.state='held' AND a.lease_owner=? AND a.lease_until>?)
        AND EXISTS(SELECT 1 FROM wholesale_invoices WHERE seq=quickbooks_exports.invoice_id AND paid=0 AND payment_version=?)
        AND EXISTS(SELECT 1 FROM users WHERE id=quickbooks_exports.created_by AND role='admin' AND active=1)
        AND EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment=? AND version=?)
        AND EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment=? AND realm_id=? AND generation=? AND version=? AND status='connected')
        AND ${autoPermission} RETURNING *`)
      .bind(occupied?'review':'queued',reason,evidence,remoteId,now,row.id,row.version,now,source,invoice.customerId,owner,now,invoice.payment.version,
        row.environment,state.version,row.environment,row.realm_id,company.generation,company.version)
      .first<ExportOperation>();
    return rechecked||await operation(env,row.id);
  }catch(error){
    if(error instanceof ApiError)return row;
    throw error;
  }
}

async function frozenExportMatches(row:ExportOperation,preview:ExportPreview,invoice:InvoiceDocument) {
  return !!preview.candidate&&await sourceHash(invoice)===row.source_hash&&await digest(row.payload)===row.payload_hash
    &&preview.fingerprint===row.fingerprint&&await digest(JSON.stringify(preview.candidate))===row.fingerprint
    &&JSON.stringify(buildPayload(preview).payload)===row.payload;
}

async function recoverySource(env: Env, row: ExportOperation) {
  const { invoice, data } = await issuedInvoiceSnapshot(env, row.invoice_id);
  const preview = JSON.parse(row.preview) as ExportPreview;
  if (preview.scope?.environment !== row.environment || preview.scope.realmId !== row.realm_id || preview.requestId !== row.request_id
    || preview.candidate?.localInvoiceId !== row.invoice_id || preview.candidate.number !== invoice.number
    || !await frozenExportMatches(row, preview, invoice)) {
    throw new ApiError(409, 'quickbooks_integrity', 'The issued invoice or saved posting changed. Review them before continuing.');
  }
  return { invoice, preview, sourceData: data, sourceNumber: invoice.number };
}

function exactRecoveryMatch(preview: ExportPreview, payload: any, remote: any, expectedId: string) {
  const validLine = (line: unknown) => !!line && typeof line === 'object' && !Array.isArray(line);
  if (!reference(expectedId) || remote?.Id !== expectedId || !reference(remote?.SyncToken)
    || !Array.isArray(remote.Line) || !remote.Line.every(validLine)
    || (Array.isArray(remote.TxnTaxDetail?.TaxLine) && !remote.TxnTaxDetail.TaxLine.every(validLine))
    || !matchesInvoice(preview, payload, remote, true).matches) return false;
  const normal = (value: unknown) => typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (normal(remote.PrivateNote) !== normal(payload.PrivateNote) || normal(remote.CustomerMemo?.value) !== normal(payload.CustomerMemo?.value)) return false;
  const extra = remote.Line.filter((line: any) => line.DetailType !== 'SalesItemLineDetail');
  return extra.length === 0 || extra.length === 1 && extra[0].DetailType === 'SubTotalLineDetail'
    && decimalPence(extra[0].Amount) === preview.candidate?.totals.netPence;
}

async function recoveryRead(read: Read, row: ExportOperation, preview: ExportPreview) {
  const readChecked: Read = async path => {
    const data = await read(path);
    if (data.Fault) throw qbError();
    return data;
  };
  let remoteId = row.remote_id;
  if (!remoteId) {
    const forms = await numberedForms(readChecked, preview.candidate!.number);
    if (forms.length === 0) return { empty: true, remote: null };
    if (forms.length !== 1 || forms[0].kind !== 'Invoice' || !reference(forms[0].remote?.Id)) return { empty: false, remote: null };
    remoteId = forms[0].remote.Id;
  }
  if (!reference(remoteId)) return { empty: false, remote: null };
  let remote: any;
  try { remote = (await readChecked('/invoice/'+remoteId+'?minorversion=75')).Invoice; }
  catch (error) {
    if (!(error instanceof ProviderError) || error.providerStatus !== 404) throw error;
    return { empty: false, remote: null };
  }
  const matches = exactRecoveryMatch(preview, JSON.parse(row.payload), remote, remoteId);
  return { empty: false, remote: matches ? remote : null };
}

const unresolvedPosting = 'QuickBooks did not confirm the original posting. Check the invoice in Payment Hub → Today.';

export async function recoveryResult(env: Env, row: ExportOperation) {
  const [invoice, scope] = await Promise.all([
    issuedInvoice(env, row.invoice_id),
    row.recovery_state === 'retryable' ? env.DB.prepare(`SELECT 1 FROM quickbooks_exports e WHERE e.id=? AND e.version=? AND ${originalRetryCompany('e')}`)
      .bind(row.id,row.version).first() : null,
  ]);
  const recovery = recoveryDTO(row, invoice, invoice.payment.paid, !!scope);
  if (!recovery) throw new ApiError(404, 'quickbooks_recovery_missing', 'This export does not need posting recovery.');
  return { recovery, export: await operationResult(env, row) };
}

export async function checkRecovery(req: Request, env: Env, row: ExportOperation, body: Record<string, unknown>, user: User, session?: StaffSession) {
  const permission = await staffWritePermission(req, env, user, 'admin', session);
  if (row.version !== version(body.ifVersion)) throw changed();
  if (row.recovery_resolved_at) return row;
  if (!needsRecovery(row)) throw new ApiError(404, 'quickbooks_recovery_missing', 'This export does not need posting recovery.');
  if (row.lease_until > Date.now() || row.recovery_state === 'retrying') throw new ApiError(409, 'quickbooks_busy', 'This export is already being processed.');
  const [{ preview, invoice, sourceData, sourceNumber }, company, mode] = await Promise.all([
    recoverySource(env, row), connection(env, 'production'), settings(env),
  ]);
  if (mode.active_environment !== 'production' || (company.realm_id && company.realm_id !== row.realm_id)) {
    throw new ApiError(409, 'quickbooks_company_changed', 'Connect the original Live QuickBooks company before checking this invoice.');
  }
  const startedAt = Date.now();
  let result: RecoveryCheck = 'unavailable';
  let remote: any;
  if (company.status === 'connected') {
    if (company.country !== 'GB' || company.currency !== 'GBP' || (row.company_vat && vatKey(row.company_vat) !== vatKey(company.vat_number))) {
      throw new ApiError(409, 'quickbooks_company_changed', 'Confirm the original UK QuickBooks company before checking this invoice.');
    }
    try {
      const resources = await resourceReader(req, env, company);
      const checked = await recoveryRead(resources.read, row, preview);
      await resources.check();
      remote = checked.remote;
      result = checked.empty && company.generation === row.connection_generation && !invoice.payment.paid && await hasRefusalProof(row) ? 'retryable' : 'unresolved';
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
    }
  }
  await permission.check(env);
  if (remote) {
    const owner = await env.DB.prepare(`SELECT 1 FROM quickbooks_exports WHERE id=? AND ${availableRemote}`).bind(row.id, remote.Id, remote.Id).first();
    if (owner) return link(env, row, null, remote, true, startedAt, { company, modeVersion: mode.version, sourceData, sourceNumber, state: 'linked', permission, actor: user });
    result = 'unresolved';
  }
  const at = Date.now();
  const latest = await connection(env, 'production');
  if (latest.realm_id !== company.realm_id || latest.generation !== company.generation || (result !== 'unavailable' && latest.version !== company.version)) throw changed();
  const checks = JSON.stringify([...savedChecks(row).slice(-5), { type: result, at }]);
  const saved = await env.DB.prepare(`UPDATE quickbooks_exports SET recovery_state=?,recovery_checks=?,recovery_checked_at=?,version=version+1
    WHERE id=? AND version=? AND lease_until<=? AND ${modeGuard} AND ${sourceGuard} AND ${savedExportGuard}
      AND EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment='production' AND realm_id=? AND generation=? AND version=?)${permission.sql} RETURNING *`)
    .bind(result, checks, at, row.id, row.version, at, mode.version, sourceData, sourceNumber, ...savedExportScope(row), latest.realm_id, latest.generation, latest.version, ...permission.args)
    .first<ExportOperation>();
  if (!saved) { await permission.check(env); throw changed(); }
  await audit(env, 'quickbooks_posting_checked', user.name, `Checked the original QuickBooks posting for invoice ${sourceNumber}: ${result}.`);
  return saved;
}

export async function retryRecovery(req: Request, env: Env, row: ExportOperation, body: Record<string, unknown>, user: User, session?: StaffSession) {
  const permission = await staffWritePermission(req, env, user, 'admin', session);
  if (body.confirmed !== true) throw invalid('Confirm retrying the same QuickBooks invoice.');
  if (row.version !== version(body.ifVersion)) throw changed();
  if (row.environment !== 'production' || row.recovery_state !== 'retryable' || row.state === 'linked'
    || !await hasRefusalProof(row)) throw new ApiError(409, 'quickbooks_retry_unverified', 'The original posting has not been verified as safe to retry.');
  const [{ invoice, sourceData, sourceNumber }, company] = await Promise.all([recoverySource(env, row), connection(env, 'production')]);
  if (invoice.payment.paid) throw new ApiError(409, 'quickbooks_paid_invoice', 'The website records this invoice as paid. Reconcile its payment before retrying.');
  if (company.status !== 'connected' || company.realm_id !== row.realm_id || company.generation !== row.connection_generation
    || company.country !== 'GB' || company.currency !== 'GBP' || (row.company_vat && vatKey(row.company_vat) !== vatKey(company.vat_number))) throw changed();
  const mode = await requireExportMode(req, env, company, JSON.parse(row.profiles));
  const at = Date.now();
  const saved = await env.DB.prepare(`UPDATE quickbooks_exports SET state='queued',retry_at=0,attempts=0,created_by=?,manual_retry=auto,
    paid_review_version=0,last_error='',lease_owner=NULL,lease_until=0,updated_at=?,version=version+1,recovery_state='retrying',recovery_retry_at=?
    WHERE id=? AND version=? AND lease_until<=? AND ${activeCompany} AND ${modeGuard} AND ${sourceGuard} AND ${savedExportGuard}
      AND EXISTS(SELECT 1 FROM wholesale_invoices WHERE seq=quickbooks_exports.invoice_id AND paid=0)${permission.sql} RETURNING *`)
    .bind(user.id, at, at, row.id, row.version, at, ...companyScope(company), mode.version, sourceData, sourceNumber, ...savedExportScope(row), ...permission.args).first<ExportOperation>();
  if (!saved) { await permission.check(env); throw changed(); }
  await audit(env, 'quickbooks_posting_retry_queued', user.name, `Confirmed retrying the saved QuickBooks posting for invoice ${sourceNumber}.`);
  return saved;
}

export async function processExport(req:Request,env:Env,id:number){
  let row=await operation(env,id);if(!['queued','uncertain','sending'].includes(row.state)||row.lease_until>Date.now()||row.retry_at>Date.now())return row;
  const modeState=await settings(env);
  if(modeState.active_environment!==row.environment){
    if(row.recovery_state==='retrying'){
      await env.DB.prepare(`UPDATE quickbooks_exports SET state='paused',recovery_state='unconfirmed',last_error='Switch back to Live QuickBooks before checking this invoice.',
        version=version+1 WHERE id=? AND version=? AND lease_until<=?`).bind(id,row.version,Date.now()).run();
      return operation(env,id);
    }
    return row;
  }
  if(row.auto&&!row.manual_retry){
    const paused=await env.DB.prepare(`UPDATE quickbooks_exports SET state='paused',last_error='Automatic export was stopped. Review the saved export before sending it by hand.',
      lease_owner=NULL,lease_until=0,updated_at=?,version=version+1 WHERE id=? AND version=? AND lease_until<=? AND NOT ${autoPermission} RETURNING *`)
      .bind(Date.now(),id,row.version,Date.now()).first<ExportOperation>();
    if(paused)return paused;
  }
  const ownerRecord=await env.DB.prepare('SELECT role,active FROM users WHERE id=?').bind(row.created_by).first<{role:string;active:number}>();
  if(ownerRecord?.role!=='admin'||!ownerRecord.active){await env.DB.prepare(`UPDATE quickbooks_exports SET state='review',last_error='A current admin must review this export.',
    recovery_state=CASE WHEN recovery_state='retrying' THEN 'unconfirmed' ELSE recovery_state END,version=version+1
    WHERE id=? AND version=? AND lease_until<=?`).bind(id,row.version,Date.now()).run();return operation(env,id);}
  const owner=crypto.randomUUID(),locked=await env.DB.prepare(`UPDATE quickbooks_exports SET state='sending',attempts=attempts+1,lease_owner=?,lease_until=?,updated_at=?,version=version+1 WHERE id=? AND version=? AND state IN ('queued','uncertain','sending') AND lease_until<=? AND EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment=? AND version=?)
    AND (auto=0 OR manual_retry=1 OR ${autoPermission}) RETURNING *`).bind(owner,Date.now()+90000,Date.now(),id,row.version,Date.now(),row.environment,modeState.version).first<ExportOperation>();
  if(!locked)return operation(env,id);
  row=locked;
  const hadWriteStarted=!!row.write_started_at;
  const firstWrite=!row.write_attempted_at&&!hadWriteStarted;
  const recovering=needsRecovery(row), confirmedRecovery=row.recovery_state==='retrying';
  let writeStarted=false;
  try{
    if(row.attempts>8)return finish(env,id,owner,'review','Repeated attempts need an admin review before retrying.');
    const recoveryDetails=recovering?await recoverySource(env,row):null;
    const invoice=recoveryDetails?.invoice||await issuedInvoice(env,row.invoice_id),preview=recoveryDetails?.preview||JSON.parse(row.preview) as ExportPreview;
    if(!preview.candidate||!await frozenExportMatches(row,preview,invoice))throw new ApiError(409,'quickbooks_integrity','The invoice or saved export changed. Review it before sending.');
    const company=await connection(env,row.environment);if(company.status!=='connected'||company.realm_id!==row.realm_id||company.generation!==row.connection_generation)throw new ApiError(409,'quickbooks_connection_changed','The company connection changed. Review the original export before retrying.');
    const recoveryLink=recoveryDetails&&{company,modeVersion:modeState.version,sourceData:recoveryDetails.sourceData,sourceNumber:recoveryDetails.sourceNumber};
    const recoveryResources=recoveryLink?await resourceReader(req,env,company):null;
    if(recoveryLink&&recoveryResources){
      const startedAt=Date.now();
      const checked=await recoveryRead(recoveryResources.read,row,preview);
      await recoveryResources.check();
      if(checked.remote)return await link(env,row,owner,checked.remote,true,startedAt,{...recoveryLink,state:'linked'});
      // A missed reply is ambiguous even if this complete provider query is empty.
      if(!checked.empty||!confirmedRecovery||!await hasRefusalProof(row))return finish(env,id,owner,'review',unresolvedPosting);
    }
    const currentMap=await mapping(env,row.environment,row.realm_id),products=await productLinks(env,row.environment,row.realm_id,preview.candidate.lines.flatMap(line=>line.productKey?[line.productKey]:[]));if(!mappingStillMatches(currentMap.data,preview.candidate,products)&&(currentMap.version!==row.mapping_version||preview.candidate.lines.some(line=>line.productKey)))throw new ApiError(409,'quickbooks_mapping_changed','Mappings changed after this export was queued. Review the original export.');
    await requireExportMode(req,env,company,JSON.parse(row.profiles),modeState.version);
    const resources=recoveryResources||await resourceReader(req,env,company),startedAt=Date.now();
    let remote:any=null,occupied:NumberedForm|undefined;
    // A clashing invoice found by its number before we wrote anything isn't ours: look the number up again on retry, so renumbering it
    // in QuickBooks lets ours be created (25 Nov 2026). Our own (created or attempted) invoice is always read by its saved ID.
    if(row.remote_id&&(row.created_remote||row.write_started_at)){
      try{remote=(await resources.read('/invoice/'+row.remote_id+'?minorversion=75')).Invoice;}catch(error){if(error instanceof ProviderError&&error.providerStatus===404)return finish(env,id,owner,'review','The linked QuickBooks invoice was removed. It will not be recreated automatically.');throw error;}
    }else{
      const forms=row.write_started_at
        ? (await salesFormsWithNumber(resources.read,'Invoice',preview.candidate.number,2)).map(remote=>({kind:'Invoice' as const,remote}))
        : await numberedForms(resources.read,preview.candidate.number);
      if(forms.length>1)return finish(env,id,owner,'review',occupiedOnBothSides);
      occupied=forms[0];
      if(occupied?.kind==='Invoice')remote=occupied.remote;
      if(occupied&&occupied.kind!=='Invoice'){
        const proof=foreignNumberProof(occupied,preview.candidate.customerRef,row.request_id);
        if(!proof||row.remote_id||row.write_attempted_at||!await foreignCustomerIsIndependent(env,row,invoice.customerId,proof.customerRef))return finish(env,id,owner,'review',unverifiedNumberOwner);
        await resources.check();
        return holdNumberConflict(env,row,owner,clashReason(occupied,preview.candidate.number,preview.candidate.billTo.name),proof,company,modeState.version);
      }
    }
    if(remote){
      let match=matchesInvoice(preview,JSON.parse(row.payload),remote,!!row.created_remote||!!row.write_started_at);
      if(isBillingIssue(match.reason)&&await billingMatchApproved(env,row,remote,preview.candidate.billTo.name)){
        match=matchesInvoice(preview,JSON.parse(row.payload),remote,!!row.created_remote||!!row.write_started_at,true);
      }
      if(!match.matches){
        if(!row.created_remote&&!row.write_started_at&&!row.write_attempted_at&&occupied){
          const proof=foreignNumberProof(occupied,preview.candidate.customerRef,row.request_id);
          if(!proof||(row.remote_id&&row.remote_id!==proof.remoteId)||!await foreignCustomerIsIndependent(env,row,invoice.customerId,proof.customerRef))return finish(env,id,owner,'review',unverifiedNumberOwner);
          await resources.check();
          return holdNumberConflict(env,row,owner,clashReason(occupied,preview.candidate.number,preview.candidate.billTo.name),proof,company,modeState.version);
        }
        if(row.write_started_at)await env.DB.prepare('UPDATE quickbooks_exports SET sandbox_eligible=0 WHERE id=? AND lease_owner=?').bind(id,owner).run();
        if(reference(remote.Id)&&hasRequestMarker(remote,row.request_id))await saveRemote(env,id,owner,remote.Id);
        return finish(env,id,owner,'review',match.reason);
      }
      // A matching record found before any create is adopted only after explicit review.
      if(!row.write_started_at&&!row.created_remote){await saveRemote(env,id,owner,remote.Id);return finish(env,id,owner,'review','A matching QuickBooks invoice exists. Review it and choose Link existing invoice.');}
      await resources.check();return link(env,row,owner,remote,true,startedAt);
    }
    if(!hadWriteStarted&&(row.remote_id||row.number_conflict)){
      if(!await previousNumberClaimCleared(env,resources.read,row,invoice,preview.candidate.customerRef))return finish(env,id,owner,'review',unverifiedNumberOwner);
      if(row.remote_id){
        await resources.check();
        const cleared=await env.DB.prepare("UPDATE quickbooks_exports SET remote_id='',updated_at=?,version=version+1 WHERE id=? AND lease_owner=? AND lease_until>? AND write_started_at=0 AND created_remote=0 RETURNING *")
          .bind(Date.now(),id,owner,Date.now()).first<ExportOperation>();
        if(!cleared)throw changed();
        row=cleared;
      }
    }
    const prefs=(await resources.read('/preferences?minorversion=75')).Preferences;
    if(prefs?.SalesFormsPrefs?.CustomTxnNumbers!==true||prefs?.SalesFormsPrefs?.AllowServiceDate!==true)throw new ApiError(409,'quickbooks_preferences','Enable custom invoice numbers and service dates in QuickBooks before exporting.');
    const verifiedCustomer=await verifyFrozenReferences(resources.read,preview.candidate);
    row=await applyBillingReview(env,row,preview,verifiedCustomer,owner);
    await resources.check();await requireExportMode(req,env,company,JSON.parse(row.profiles),modeState.version);
    remote=(await resources.write('/invoice?minorversion=75&requestid='+encodeURIComponent(row.request_id),withOnlinePayment(row.payload),'application/json',async()=>{
      // Automatic invoicing links new customers and coffees as it goes, which bumps the mappings version. Another order's link added
      // while this one was being checked mustn't stop it (25 Nov 2026): look again, and send only if this invoice's references still match.
      const latestMap=await mapping(env,row.environment,row.realm_id),latestProducts=await productLinks(env,row.environment,row.realm_id,preview.candidate!.lines.flatMap(line=>line.productKey?[line.productKey]:[]));
      if(latestMap.version!==currentMap.version&&!mappingStillMatches(latestMap.data,preview.candidate!,latestProducts))throw new ApiError(409,'quickbooks_mapping_changed','Mappings changed after this export was queued. Review the original export.');
      const at=Date.now();
      const noted=await env.DB.prepare(`UPDATE quickbooks_exports SET write_started_at=CASE WHEN write_started_at=0 THEN ? ELSE write_started_at END,
          write_attempted_at=CASE WHEN write_attempted_at=0 THEN ? ELSE write_attempted_at END,
          recovery_refusal=CASE WHEN recovery_state='retrying' THEN '' ELSE recovery_refusal END
        WHERE id=? AND lease_owner=? AND lease_until>? AND state='sending'
          AND ${activeAuthor}
          AND EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment=? AND generation=? AND version=? AND status='connected')
          AND EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment=? AND version=?)
          AND EXISTS(SELECT 1 FROM quickbooks_environment_mappings WHERE environment=? AND realm_id=? AND version=?)
          AND (auto=0 OR manual_retry=1 OR (${autoPermission} AND EXISTS(SELECT 1 FROM wholesale_invoices WHERE seq=quickbooks_exports.invoice_id AND paid=0)))
          AND (environment<>'production' OR EXISTS(SELECT 1 FROM wholesale_invoices WHERE seq=quickbooks_exports.invoice_id
            AND (paid=0 OR payment_version=quickbooks_exports.paid_review_version)))
          ${recoveryLink?`AND recovery_state='retrying' AND write_started_at=0 AND recovery_refusal<>'' AND recovery_refusal=?
            AND ${savedExportGuard} AND ${sourceGuard}`:"AND (environment<>'production' OR (write_started_at=0 AND recovery_state='' AND recovery_refusal=''))"}
        RETURNING write_started_at,write_attempted_at`)
        .bind(at,at,id,owner,at,row.environment,company.generation,company.version,row.environment,modeState.version,row.environment,row.realm_id,latestMap.version,
          ...(recoveryLink?[row.recovery_refusal,...savedExportScope(row),recoveryLink.sourceData,recoveryLink.sourceNumber]:[]))
        .first<{write_started_at:number;write_attempted_at:number}>();
      if(!noted){
        if(row.environment==='production'){
          const {payment}=await issuedInvoice(env,row.invoice_id);
          if(payment.paid&&payment.version!==row.paid_review_version)throw new ApiError(409,'quickbooks_paid_invoice','This invoice was marked paid or its payment was updated. Review the payment before retrying the export.');
        }
        throw new ApiError(409,'quickbooks_permission_changed','Administrator access changed or the invoice is no longer approved for sending. Review the export and its payment and accounting settings.');
      }
      writeStarted=true;row.write_started_at=noted.write_started_at;row.write_attempted_at=noted.write_attempted_at;
    })).Invoice;
    if(/^\d{1,32}$/.test(remote?.Id||''))await saveRemote(env,id,owner,remote.Id);
    const match=matchesInvoice(preview,JSON.parse(row.payload),remote,true);if(!match.matches){await env.DB.prepare('UPDATE quickbooks_exports SET sandbox_eligible=0 WHERE id=? AND lease_owner=?').bind(id,owner).run();return finish(env,id,owner,'review',match.reason);}
    if(recoveryLink&&!exactRecoveryMatch(preview,JSON.parse(row.payload),remote,remote.Id))return finish(env,id,owner,'review',unresolvedPosting);
    return await link(env,row,owner,remote,true,startedAt,recoveryLink?{...recoveryLink,state:'posted'}:undefined);
  }catch(failure){
    const error=failure instanceof RefusedWriteRecoveryError?failure.recovery:failure;
    const known=error instanceof ApiError,message=known?error.message:'The saved export needs review. Try refreshing its status.';
    // The actual first invoice POST was refused before processing, and this company session was renewed.
    if(row.environment==='production'&&writeStarted&&firstWrite&&failure instanceof ProviderError
      &&failure.providerStatus===401&&failure.accessRenewed){
      const at=Date.now();
      const saved=await env.DB.prepare(`UPDATE quickbooks_exports SET state='review',write_started_at=0,retry_at=0,
        recovery_refusal=?,last_error=?,lease_owner=NULL,lease_until=0,updated_at=?,version=version+1
        WHERE id=? AND lease_owner=? AND lease_until>? AND state='sending' AND write_attempted_at=? RETURNING *`)
        .bind(await refusalProof(row,row.write_attempted_at),'QuickBooks rejected the original posting. Check it in Payment Hub → Today.',at,id,owner,at,row.write_attempted_at).first<ExportOperation>();
      if(saved)return saved;
      return operation(env,id);
    }
    // Unlock local payment only if Live definitively rejected its first create. Older attempts could still have succeeded.
    if(row.environment==='production'&&writeStarted&&!hadWriteStarted&&!confirmedRecovery&&writeWasRefused(failure)
      &&!(failure instanceof ProviderError&&failure.code==='quickbooks_duplicate')){
      await env.DB.prepare('UPDATE quickbooks_exports SET write_started_at=0 WHERE id=? AND lease_owner=? AND lease_until>?').bind(id,owner,Date.now()).run();
      writeStarted=false;row.write_started_at=0;
    }
    if(error instanceof ProviderError&&(error.accessRenewed||error.providerStatus===429||error.providerStatus>=500||error.code==='quickbooks_duplicate')){
      const delay=Math.min(21600000,60000*2**Math.min(row.attempts-1,8));return finish(env,id,owner,writeStarted||row.write_started_at?'uncertain':'queued',message,Math.max(Date.now()+delay,error.retryAt||0));
    }
    if(known&&error.code==='quickbooks_busy')return finish(env,id,owner,'queued',message,Date.now()+5000);
    return finish(env,id,owner,known&&['quickbooks_authorisation','quickbooks_reconnect','quickbooks_connection_changed','quickbooks_mode_changed','quickbooks_not_ready'].includes(error.code)?'paused':'review',message);
  }
}

export async function adoptExisting(req:Request,env:Env,id:number,body:Record<string,any>,user:User){
  const old=await operation(env,id);if(old.version!==version(body.ifVersion))throw changed();if(body.reviewed!==true)throw invalid('Review the existing invoice and its financial details before linking.');
  if(old.state==='linked')return old;if(old.lease_until>Date.now())throw new ApiError(409,'quickbooks_busy','This export is already being processed.');
  if(needsRecovery(old))throw new ApiError(409,'quickbooks_recovery_required','Check the original posting in Payment Hub → Today before linking.');
  const preview=JSON.parse(old.preview) as ExportPreview,remoteId=String(body.remoteId||'');if(!/^\d{1,32}$/.test(remoteId))throw invalid('Choose the existing QuickBooks invoice ID.');
  const company=await connection(env,old.environment);if(company.realm_id!==old.realm_id)throw new ApiError(409,'quickbooks_company_changed','Connect the original company before linking.');
  const modeState=await requireExportMode(req,env,company,JSON.parse(old.profiles),version(body.modeVersion));
  const resources=await resourceReader(req,env,company),startedAt=Date.now(),remote=(await resources.read('/invoice/'+remoteId+'?minorversion=75')).Invoice;
  const match=matchesInvoice(preview,JSON.parse(old.payload),remote,false);if(!match.matches)throw new ApiError(409,'quickbooks_invoice_mismatch',match.reason);
  if(await sourceHash(await issuedInvoice(env,old.invoice_id))!==old.source_hash)throw new ApiError(409,'quickbooks_integrity','The website invoice differs from the saved review.');await resources.check();
  const other=await env.DB.prepare('SELECT id FROM quickbooks_exports WHERE environment=? AND realm_id=? AND remote_id=? AND id<>?').bind(old.environment,old.realm_id,remoteId,id).first();if(other)throw new ApiError(409,'quickbooks_remote_conflict','This QuickBooks invoice is already linked to another website invoice.');
  const saved=await env.DB.prepare(`UPDATE quickbooks_exports SET state='linked',remote_id=?,sync_token=?,created_remote=0,lease_owner=NULL,lease_until=0,last_error='',updated_at=?,version=version+1
    WHERE id=? AND version=? AND lease_until<=?
      AND EXISTS(SELECT 1 FROM quickbooks_settings WHERE id=1 AND active_environment=? AND version=?)
      AND EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment=? AND generation=? AND version=? AND status='connected')
      AND EXISTS(SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1) RETURNING *`)
    .bind(remoteId,remote.SyncToken,Date.now(),id,old.version,Date.now(),old.environment,modeState.version,old.environment,company.generation,company.version,user.id)
    .first<ExportOperation>();if(!saved)throw changed();
  await observe(env,saved,remote,startedAt);await audit(env,'quickbooks_invoice_adopted',user.name,`${user.name} linked an existing QuickBooks invoice to ${preview.candidate!.number}.`);return saved;
}
export async function exportList(env:Env,mode:Environment,invoiceId?:number,cursor?:number,realm?:string){
  // History survives reconnecting a different company; every row retains its original scope.
  const rows=(await env.DB.prepare(`SELECT * FROM quickbooks_exports WHERE environment=?${realm?' AND realm_id=?':''}${invoiceId?' AND invoice_id=?':''}${cursor?' AND id<?':''} ORDER BY id DESC LIMIT 51`).bind(mode,...(realm?[realm]:[]),...(invoiceId?[invoiceId]:[]),...(cursor?[cursor]:[])).all<ExportOperation>()).results;
  const page=rows.slice(0,50);
  const balances=page.length?(await env.DB.prepare('SELECT * FROM quickbooks_observations WHERE export_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(page.map(row=>row.id))).all<Observation>()).results:[];
  const lookup=new Map(balances.map(row=>[row.export_id,row]));
  return{exports:page.map(row=>({...operationDTO(row),observation:lookup.get(row.id)||null})),nextCursor:rows.length>50?String(page[page.length-1].id):null};
}
export async function processPendingExports(req:Request,env:Env,limit=1){
  const state=await settings(env),rows=(await env.DB.prepare("SELECT id FROM quickbooks_exports WHERE environment=? AND (state IN ('queued','uncertain') OR (state='sending' AND lease_until<=?)) AND retry_at<=? ORDER BY created_at,id LIMIT ?").bind(state.active_environment,Date.now(),Date.now(),limit).all<{id:number}>()).results;
  for(const row of rows)await processExport(req,env,row.id);
}
