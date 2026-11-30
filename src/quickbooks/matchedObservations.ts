// Balances of QuickBooks invoices matched to orders by hand (Admin → Invoicing → Match with QuickBooks;
// wholesale_invoiced_elsewhere). They're read through the same refresh queue as the website's own invoices
// (src/quickbooks/jobs.ts), so staff label checks can tell paid, not yet due and overdue apart (the owner's
// request, 30 Nov 2026) instead of asking for every matched account to be reviewed.
import type {Env} from '../http';
import {decimalPence,isVoided,type RemoteInvoice} from './preview';

export type MatchedStatus = {status:'unpaid'|'part-paid'|'paid'|'settled'|'voided'|'review';outstandingPence:number|null;dueDate:string|null;syncToken:string};
const DAY=/^\d{4}-\d{2}-\d{2}$/;

export function matchedStatus(remote:RemoteInvoice|null,remoteId:string):MatchedStatus{
  const review:MatchedStatus={status:'review',outstandingPence:null,dueDate:null,syncToken:''};
  if(!remote||[remote.status,remote.TxnStatus].some(s=>String(s||'').trim().toLowerCase()==='deleted'))return review;
  if(String(remote.Id)!==remoteId||remote.CurrencyRef?.value!==undefined&&remote.CurrencyRef.value!=='GBP')return review;
  const syncToken=typeof remote.SyncToken==='string'&&/^\d{1,32}$/.test(remote.SyncToken)?remote.SyncToken:'';
  const total=decimalPence(remote.TotalAmt),balance=decimalPence(remote.Balance);
  if(isVoided(remote))return total===0&&balance===0?{status:'voided',outstandingPence:0,dueDate:null,syncToken}:review;
  if(total===null||balance===null||balance<0||balance>total)return review;
  const dueDate=typeof remote.DueDate==='string'&&DAY.test(remote.DueDate)?remote.DueDate:null;
  return {status:total===0?'settled':balance===0?'paid':balance===total?'unpaid':'part-paid',outstandingPence:balance,dueDate,syncToken};
}

/** Saves what QuickBooks said, unless a newer read has already been saved. */
export async function observeMatched(env:Env,scope:{environment:string;realmId:string},remoteId:string,remote:RemoteInvoice|null,startedAt:number){
  const seen=matchedStatus(remote,remoteId);
  await env.DB.prepare(`INSERT INTO quickbooks_matched_observations(environment,realm_id,remote_id,status,outstanding_pence,due_date,sync_token,read_started_at,observed_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(environment,realm_id,remote_id) DO UPDATE SET status=excluded.status,
      outstanding_pence=excluded.outstanding_pence,due_date=excluded.due_date,sync_token=excluded.sync_token,
      read_started_at=excluded.read_started_at,observed_at=excluded.observed_at
    WHERE excluded.read_started_at>=quickbooks_matched_observations.read_started_at`)
    .bind(scope.environment,scope.realmId,remoteId,seen.status,seen.outstandingPence,seen.dueDate,seen.syncToken,startedAt,Date.now()).run();
  return seen;
}
