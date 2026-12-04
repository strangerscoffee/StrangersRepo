// Balances of QuickBooks invoices matched to orders by hand (Admin → Invoicing → Match with QuickBooks;
// wholesale_invoiced_elsewhere). They're read through the same refresh queue as the website's own invoices
// (src/quickbooks/jobs.ts), so staff label checks can tell paid, not yet due and overdue apart (the owner's
// request, 30 Nov 2026) instead of asking for every matched account to be reviewed.
import type {Env} from '../http';
import type {Connection} from './connection';
import {decimalPence,isVoided,type RemoteInvoice} from './preview';

export type MatchedStatus = {status:'unpaid'|'part-paid'|'paid'|'settled'|'voided'|'review';outstandingPence:number|null;dueDate:string|null;syncToken:string};
const DAY=/^\d{4}-\d{2}-\d{2}$/;

export function matchedStatus(remote:RemoteInvoice|null,remoteId:string):MatchedStatus{
  const syncToken=remote?.Id===remoteId && typeof remote.SyncToken==='string'&&/^\d{1,32}$/.test(remote.SyncToken)?remote.SyncToken:'';
  const review:MatchedStatus={status:'review',outstandingPence:null,dueDate:null,syncToken};
  if(!remote||[remote.status,remote.TxnStatus].some(s=>String(s||'').trim().toLowerCase()==='deleted'))return review;
  if(String(remote.Id)!==remoteId||remote.CurrencyRef?.value!==undefined&&remote.CurrencyRef.value!=='GBP')return review;
  const total=decimalPence(remote.TotalAmt),balance=decimalPence(remote.Balance);
  if(isVoided(remote))return total===0&&balance===0?{status:'voided',outstandingPence:0,dueDate:null,syncToken}:review;
  if(total===null||balance===null||balance<0||balance>total)return review;
  const dueDate=typeof remote.DueDate==='string'&&DAY.test(remote.DueDate)?remote.DueDate:null;
  return {status:total===0?'settled':balance===0?'paid':balance===total?'unpaid':'part-paid',outstandingPence:balance,dueDate,syncToken};
}

const companyScope = `EXISTS(SELECT 1 FROM quickbooks_connections c WHERE c.environment=?1 AND c.realm_id=?2
  AND c.generation=?3 AND c.version=?4 AND c.status='connected' AND c.country='GB' AND c.currency='GBP')`;
const matchScope = 'environment=?1 AND realm_id=?2 AND remote_id=?5';

// SyncToken is a decimal revision and can exceed SQLite's signed 64-bit range.
const revisionKey = (value:string) => `substr('00000000000000000000000000000000'||${value},-32)`;
const oldRevision = revisionKey('quickbooks_matched_observations.sync_token'), newRevision = revisionKey('excluded.sync_token');

export async function observeMatched(env:Env,company:Connection,remoteId:string,
    remote:(RemoteInvoice & {TxnDate?:unknown;sparse?:unknown})|null,startedAt:number) {
  const complete=remote && remote.Id===remoteId && (remote.sparse==null || remote.sparse===false || remote.sparse==='false') ? remote : null;
  const customer=complete?.CustomerRef?.value;
  const ref=typeof customer==='string' && /^\d{1,32}$/.test(customer) ? customer : '';
  const seen=matchedStatus(complete,remoteId);
  const scope=[company.environment,company.realm_id,company.generation,company.version,remoteId];
  const statements=[];
  if(ref && seen.status!=='review'){
    // Legacy matches never recorded the provider customer. Require the frozen invoice
    // fingerprint and one independently verified owner in both directions before pinning.
    statements.push(env.DB.prepare(`WITH proof(local_id,remote_id) AS (
      SELECT j.key,j.value FROM quickbooks_environment_mappings m,json_each(m.data,'$.customerLinks') j
      WHERE m.environment=?1 AND m.realm_id=?2 AND j.type='text'
      UNION SELECT local_id,remote_id FROM qb_history_links WHERE realm=?2 AND generation=?3
      UNION SELECT local_id,remote_id FROM qb_history_auto_owners WHERE realm=?2 AND generation=?3
      UNION SELECT i.customer_id,e.payload->>'$.CustomerRef.value' FROM quickbooks_exports e
        JOIN wholesale_invoices i ON i.seq=e.invoice_id WHERE e.environment=?1 AND e.realm_id=?2
        AND e.connection_generation=?3 AND e.state='linked' AND json_valid(e.payload)
    ) UPDATE wholesale_invoiced_elsewhere AS x SET remote_customer_id=?6
      WHERE ${matchScope} AND remote_customer_id='' AND created_at<=?7 AND ${companyScope}
        AND doc_number=?8 AND txn_date=?9 AND total_pence=?10
        AND EXISTS(SELECT 1 FROM wholesale_preview c WHERE c.kind='customer' AND c.id=x.customer_id)
        AND EXISTS(SELECT 1 FROM proof WHERE local_id=x.customer_id AND remote_id=?6)
        AND NOT EXISTS(SELECT 1 FROM proof WHERE (remote_id=?6 AND local_id<>x.customer_id)
          OR (local_id=x.customer_id AND remote_id<>?6))`)
      .bind(...scope,ref,startedAt,complete?.DocNumber??'',typeof complete?.TxnDate==='string'?complete.TxnDate:'',decimalPence(complete?.TotalAmt)));
  }
  // A hold keeps both the highest known provider revision and the latest read start, even from a rejected result.
  // A positive result must satisfy both and must have started strictly after the hold.
  statements.push(env.DB.prepare(`WITH owners AS (
      SELECT count(*) AS matches,max(created_at) AS newest,count(DISTINCT customer_id) AS businesses,
        count(DISTINCT NULLIF(remote_customer_id,'')) AS pins,min(remote_customer_id) AS pin
      FROM wholesale_invoiced_elsewhere WHERE ${matchScope}
    ), checked AS (
      SELECT CASE WHEN businesses<>1 OR pins>1 THEN 'ambiguous' WHEN pin='' OR ?6='' THEN 'unverified'
        WHEN pin<>?6 THEN 'changed' ELSE '' END AS issue
      FROM owners WHERE matches>0 AND newest<=?7 AND ${companyScope}
    ) INSERT INTO quickbooks_matched_observations(environment,realm_id,remote_id,status,outstanding_pence,due_date,sync_token,
          read_started_at,observed_at,ownership_issue,observed_customer_id,read_floor_at)
      SELECT ?1,?2,?5,CASE WHEN issue='' THEN ?8 ELSE 'review' END,
        CASE WHEN issue='' THEN ?9 END,CASE WHEN issue='' THEN ?10 END,?11,?7,?12,issue,?6,?7 FROM checked WHERE 1
      ON CONFLICT(environment,realm_id,remote_id) DO UPDATE SET status=excluded.status,outstanding_pence=excluded.outstanding_pence,
        due_date=excluded.due_date,sync_token=COALESCE(NULLIF(excluded.sync_token,''),quickbooks_matched_observations.sync_token),
        read_started_at=excluded.read_started_at,
        observed_at=CASE WHEN quickbooks_matched_observations.status='review' AND quickbooks_matched_observations.observed_at=0
          AND excluded.status='review' AND excluded.read_started_at<=quickbooks_matched_observations.read_floor_at
          THEN 0 ELSE excluded.observed_at END,ownership_issue=excluded.ownership_issue,
        observed_customer_id=excluded.observed_customer_id
      WHERE (quickbooks_matched_observations.status<>'review' OR excluded.status='review'
             OR excluded.read_started_at>quickbooks_matched_observations.read_floor_at)
        AND ((excluded.sync_token<>'' AND quickbooks_matched_observations.sync_token<>'' AND ${newRevision}>${oldRevision})
         OR ((quickbooks_matched_observations.sync_token='' OR (excluded.sync_token='' AND excluded.status='review')
               OR (excluded.sync_token<>'' AND ${newRevision}=${oldRevision}))
              AND excluded.read_started_at>=quickbooks_matched_observations.read_started_at))`)
    .bind(...scope,ref,startedAt,seen.status,seen.outstandingPence,seen.dueDate,seen.syncToken,Date.now()));
  // A read can be too early to release a hold but still prove a newer revision; a later stale revision can likewise
  // raise the time floor. Neither is allowed to update a balance or make an old confirmed payment appear fresh.
  statements.push(env.DB.prepare(`UPDATE quickbooks_matched_observations SET read_floor_at=MAX(read_floor_at,?7),
    sync_token=CASE WHEN ?6<>'' AND (sync_token='' OR ${revisionKey('?6')}>${revisionKey('sync_token')}) THEN ?6 ELSE sync_token END,
    observed_at=CASE WHEN changes()=0 AND status='review' THEN 0 ELSE observed_at END
    WHERE ${matchScope} AND ${companyScope}
      AND (SELECT MAX(created_at) FROM wholesale_invoiced_elsewhere WHERE ${matchScope})<=?7`)
    .bind(...scope,seen.syncToken,startedAt));
  await env.DB.batch(statements);
}
