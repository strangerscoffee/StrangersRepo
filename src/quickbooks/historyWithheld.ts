import { invalid, type Env } from '../http';
import { HISTORY_MAX_PENCE } from './historyProvider';
import { HISTORY_ROUTING_CTE } from './historyRouting';
import { activePublication, changedHistory, reviewPageSize } from './historyState';

// An account name is shown only for decisions reached after the routing engine
// has ruled out conflicting identity evidence. An uncertain owner stays unnamed.
const heldRows = `, held AS MATERIALIZED (
  SELECT h.kind,h.remote_id AS id,h.doc_number AS number,h.day,h.reason,
    CASE WHEN length(h.customer_ref) BETWEEN 1 AND 32 AND h.customer_ref NOT GLOB '*[^0-9]*'
      THEN h.customer_ref ELSE '' END AS customerRef,
    h.verified_business AS businessId,
    CASE WHEN h.reason_code='unsupported' AND h.issue<>'' THEN 'unsupported:'||substr(h.issue,1,180)
      ELSE h.reason_code END AS reasonCode,
    CASE WHEN (h.issue='' OR h.issue='Voided in QuickBooks') AND h.reason_code<>'source-changed'
      AND typeof(h.net)='integer' AND typeof(h.gross)='integer'
      AND ((h.kind IN ('Invoice','SalesReceipt') AND h.net BETWEEN 0 AND h.gross AND h.gross<=${HISTORY_MAX_PENCE})
        OR (h.kind IN ('CreditMemo','RefundReceipt') AND h.net BETWEEN h.gross AND 0 AND h.gross>=-${HISTORY_MAX_PENCE}))
      THEN h.net END AS netPence
  FROM routed h WHERE h.disposition IN ('unmatched','conflict','unsupported')
)`;
const stats = 'COUNT(*) AS withheldCount,SUM(netPence) AS knownNetPence,COUNT(*)-COUNT(netPence) AS unknownAmounts';
const groups = `, grouped AS MATERIALIZED (
    SELECT businessId,CASE WHEN MIN(customerRef)=MAX(customerRef) THEN MIN(customerRef) ELSE '' END AS customerRef,
      reasonCode,MIN(reason) AS reason,COUNT(*) AS count,SUM(netPence) AS knownNetPence,COUNT(*)-COUNT(netPence) AS unknownAmounts
    FROM held GROUP BY businessId,CASE WHEN businessId IS NULL THEN customerRef END,reasonCode
  ), page AS (
    SELECT g.*,c.data->>'$.business' AS business,
      COALESCE(NULLIF(q.qualified_name,''),NULLIF(q.display_name,''),NULLIF(q.company_name,'')) AS customerName
    FROM grouped g LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=g.businessId
    LEFT JOIN qb_history_identities q ON q.run_id=?1 AND q.remote_id=g.customerRef
    ORDER BY count DESC,business COLLATE NOCASE,customerName COLLATE NOCASE,businessId,customerRef,reasonCode LIMIT ?2 OFFSET ?3
  ), totals AS (SELECT COUNT(*) AS pageTotal,COALESCE(SUM(count),0) AS withheldCount,SUM(knownNetPence) AS knownNetPence,
    COALESCE(SUM(unknownAmounts),0) AS unknownAmounts FROM grouped)`;
const documents = `, selected AS MATERIALIZED (SELECT * FROM held WHERE reasonCode=?4 AND
    ((?5<>'' AND businessId=?5) OR (?5='' AND businessId IS NULL AND customerRef=?6))),
  page AS (SELECT kind,id,number,day,reason,customerRef,netPence FROM selected ORDER BY day DESC,kind,id LIMIT ?2 OFFSET ?3),
  totals AS (SELECT COUNT(*) AS pageTotal,${stats} FROM selected)`;

export async function withheldPage(env:Env,id:string,params:URLSearchParams) {
  const offset=Number(params.get('offset')??0);
  if (!Number.isSafeInteger(offset)||offset<0) throw invalid('Choose a valid history page.');
  const view=params.get('view')??'groups';
  if (view!=='groups'&&view!=='documents') throw invalid('Choose accounts or documents.');
  const details=view==='documents';
  const reason=params.get('reasonCode')??'',business=params.get('businessId')??'',customer=params.get('customerRef')??'';
  if (details && ((!reason || reason.length>200 || /[\u0000-\u001f\u007f]/.test(reason)) ||
    (business && !/^[A-Za-z0-9:._-]{1,120}$/.test(business)) || !/^\d{0,32}$/.test(customer))) {
    throw invalid('Choose a customer and reason from the withheld list.');
  }
  const order=details ? 'day DESC,kind,id' : 'count DESC,business COLLATE NOCASE,customerName COLLATE NOCASE,businessId,customerRef,reasonCode';
  const {results}=await env.DB.prepare(HISTORY_ROUTING_CTE+heldRows+(details?documents:groups)+`
    SELECT t.pageTotal,t.withheldCount,t.knownNetPence AS totalNet,t.unknownAmounts AS totalUnknown,
      p.previous_at AS previousAt,p.released,page.*
    FROM run_scope r CROSS JOIN totals t LEFT JOIN qb_history_publication_checks p ON p.run_id=r.id
    LEFT JOIN page ON true WHERE r.current_scope AND ${activePublication} ORDER BY ${order}`)
    .bind(id,reviewPageSize,offset,...(details?[reason,business,customer]:[])).all<Record<string,unknown>>();
  if (!results.length) throw changedHistory();
  const first=results[0],total=Number(first.pageTotal);
  const rows=results.filter(row=>row[details?'id':'reasonCode']!=null).map(
    ({pageTotal,withheldCount,totalNet,totalUnknown,previousAt,released,...row})=>row);
  return {total,nextOffset:offset+rows.length<total ? offset+rows.length : null,
    withheldCount:Number(first.withheldCount),knownNetPence:first.totalNet,unknownAmounts:Number(first.totalUnknown),
    release:{count:first.released,previousPublishedAt:first.previousAt},...(details?{documents:rows}:{groups:rows})};
}
