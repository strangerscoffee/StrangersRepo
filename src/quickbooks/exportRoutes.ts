import type {StaffSession,User} from '../auth';
import {audit} from '../audit';
import {ApiError,type Env,invalid,json,readJson} from '../http';
import {object} from '../wholesaleStore';
import {connection, id as providerId} from './connection';
import type {Environment} from './preview';
import {adoptExisting,checkRecovery,exportList,operation,operationResult,processExport,queueInvoice,recoveryResult,retryExport,retryRecovery} from './ledger';
import {refreshObservation} from './observations';
import { wakeIntegration } from '../integrationSignals';
import { issuedInvoice } from '../wholesaleInvoices';
import { loadBillingReview,saveBillingReview } from './billingReviews';
import { settings } from './settings';
import { canCorrectInvoiceNumber, correctInvoiceNumber, reviewInvoiceNumberCorrection } from './numberCorrection';
export async function handleExportRoutes(req:Request,env:Env,action:string,mode:Environment,user:User,ctx?:ExecutionContext,session?:StaffSession):Promise<Response|null>{
  const url=new URL(req.url);
  if(action==='/exports'&&req.method==='GET'){
    const invoice=url.searchParams.get('invoiceId'),invoiceId=invoice?Number(invoice):undefined;if(invoiceId!==undefined&&(!Number.isSafeInteger(invoiceId)||invoiceId<1))throw invalid('Choose a valid invoice.');
    const rawCursor=url.searchParams.get('cursor'),cursor=rawCursor?Number(rawCursor):undefined;
    if(cursor!==undefined&&(!/^\d+$/.test(rawCursor!)||!Number.isSafeInteger(cursor)||cursor<1))throw invalid('Choose a valid export page.');
    if (!url.searchParams.has('realmId')) return json(await exportList(env,mode,invoiceId,cursor));
    const realm = providerId(url.searchParams.get('realmId'));
    const company = await connection(env, mode);
    const changed = () => new ApiError(409, 'quickbooks_company_changed', 'The QuickBooks company changed. Reopen the activity log.');
    if (company.status !== 'connected' || company.realm_id !== realm) throw changed();
    const page = await exportList(env, mode, invoiceId, cursor, realm);
    const latest = await connection(env, mode);
    if (latest.status !== 'connected' || latest.realm_id !== realm || latest.version !== company.version || latest.generation !== company.generation) throw changed();
    return json(page);
  }
  const send=/^\/invoices\/(\d+)\/export$/.exec(action);
  if(send&&req.method==='POST'){
    const row=await queueInvoice(req,env,mode,Number(send[1]),object(await readJson(req,8192)),user,session);
    // The browser starts processing in a separate invocation after this durable acknowledgement.
    // Scheduled recovery also picks it up if that follow-up request never arrives.
    if (env.QUICKBOOKS_QUEUE && row.state !== 'linked') {
      const delivery = wakeIntegration(env.QUICKBOOKS_QUEUE, { exportId: row.id }, () => processExport(req, env, row.id));
      if (ctx) ctx.waitUntil(delivery); else await delivery;
    }
    return json({export:await operationResult(env,await operation(env,row.id))},row.state==='linked'?200:202);
  }
  const found=/^\/exports\/(\d+)(?:\/(retry|refresh|link-existing|review|process|billing-review|correct-number|recovery|recovery-check|recovery-retry))?$/.exec(action);if(!found)return null;
  const id=Number(found[1]);if(!Number.isSafeInteger(id)||id<1)throw invalid('Choose a valid export.');
  const saved=await operation(env,id);if(saved.environment!==mode)throw new ApiError(404,'not_found','QuickBooks export not found in this environment.');
  if(mode==='production'&&found[2]==='recovery'&&req.method==='GET')return json(await recoveryResult(env,saved));
  if(mode==='production'&&found[2]==='recovery-check'&&req.method==='POST'){
    const row=await checkRecovery(req,env,saved,object(await readJson(req,2048)),user,session);
    return json(await recoveryResult(env,row));
  }
  if(mode==='production'&&found[2]==='recovery-retry'&&req.method==='POST'){
    await retryRecovery(req,env,saved,object(await readJson(req,2048)),user,session);
    const delivery=wakeIntegration(env.QUICKBOOKS_QUEUE,{exportId:id},()=>processExport(req,env,id));
    if(ctx)ctx.waitUntil(delivery);else await delivery;
    return json(await recoveryResult(env,await operation(env,id)),202);
  }
  if(found[2]==='billing-review'&&(req.method==='GET'||req.method==='POST')){
    const body=req.method==='POST'?object(await readJson(req,2048)):null;
    const review=await loadBillingReview(req,env,saved,await issuedInvoice(env,saved.invoice_id));
    if(!body)return json(review.public);
    if(body.choice!=='strangers'&&body.choice!=='quickbooks')throw invalid('Choose the billing address to confirm.');
    if(body.token!==review.public.token)throw new ApiError(409,'billing_review_changed','Billing details changed. Open the latest comparison before confirming.');
    const confirmed=await saveBillingReview(env,review,user,body.choice);
    let retryQueued=false, followUp='';
    try{
      if(review.public.retry){
        const state=await settings(env);
        await retryExport(req,env,id,{ifVersion:saved.version,modeVersion:state.version,reviewed:true},user);
        retryQueued=true;
        const work=wakeIntegration(env.QUICKBOOKS_QUEUE,{exportId:id},()=>processExport(req,env,id));
        if(ctx)ctx.waitUntil(work);else await work;
      }else if(saved.state==='linked'){
        await refreshObservation(req,env,saved);
      }
    }catch(error){
      followUp=error instanceof ApiError?error.message:'Check the export in QuickBooks to continue.';
    }
    return json({confirmed,retryQueued,followUp});
  }
  if(!found[2]&&req.method==='GET')return json({export:await operationResult(env,saved)});
  if(found[2]==='review'&&req.method==='GET'){
    if(url.searchParams.has('realmId')||url.searchParams.has('remoteId')){
      const realm=providerId(url.searchParams.get('realmId')),remote=providerId(url.searchParams.get('remoteId'));
      if(saved.realm_id!==realm||saved.remote_id!==remote||saved.state!=='linked')throw new ApiError(404,'not_found','The linked QuickBooks export is unavailable.');
    }
    const source=saved.auto||saved.environment==='production'
      ?await env.DB.prepare('SELECT paid,payment_version FROM wholesale_invoices WHERE seq=?').bind(saved.invoice_id).first<{paid:number;payment_version:number}>()
      :null;
    return json({export:await operationResult(env,saved),preview:JSON.parse(saved.preview),paidLocally:!!source?.paid,paidInvoiceVersion:source?.paid?source.payment_version:null,automatic:!!saved.auto,canCorrectNumber:await canCorrectInvoiceNumber(env,saved)});
  }
  if(found[2]==='correct-number'&&req.method==='GET'){
    return json(await reviewInvoiceNumberCorrection(req,env,saved));
  }
  if(found[2]==='correct-number'&&req.method==='POST'){
    const correction=await correctInvoiceNumber(req,env,saved,object(await readJson(req,2048)),user);
    if(!correction.repeated&&env.QUICKBOOKS_QUEUE){
      const delivery=wakeIntegration(env.QUICKBOOKS_QUEUE,{exportId:id},()=>processExport(req,env,id));
      if(ctx)ctx.waitUntil(delivery);else await delivery;
    }
    return json({correction,export:await operationResult(env,await operation(env,id))},202);
  }
  if(found[2]==='process'&&req.method==='POST'){
    await readJson(req,4096);const delivery=wakeIntegration(env.QUICKBOOKS_QUEUE, { exportId:id }, () => processExport(req,env,id));if(ctx)ctx.waitUntil(delivery);else await delivery;
    return json({export:await operationResult(env,await operation(env,id))},202);
  }
  if(found[2]==='retry'&&req.method==='POST'){
    const row=await retryExport(req,env,id,object(await readJson(req,4096)),user);return json({export:await operationResult(env,row)},202);
  }
  if(found[2]==='refresh'&&req.method==='POST'){
    await readJson(req,4096);await refreshObservation(req,env,saved);return json({export:await operationResult(env,await operation(env,id))});
  }
  if(found[2]==='link-existing'&&req.method==='POST'){
    const row=await adoptExisting(req,env,id,object(await readJson(req,4096)),user);return json({export:await operationResult(env,row)});
  }
  return null;
}
