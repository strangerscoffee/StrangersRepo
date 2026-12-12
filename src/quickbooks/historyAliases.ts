// An alias identifies the owner of read-only history. Invoice export mappings stay in their own table.
import { audit } from '../audit';
import type { User } from '../auth';
import { cleanEmail } from '../email/address';
import { ApiError, type Env, invalid, json, readJson } from '../http';
import { object, version } from '../wholesaleStore';
import { connection, id, ProviderError, resourceReader, type Connection } from './connection';
import { HISTORY_FROZEN_CUSTOMER_REF, HISTORY_ROUTING_CTE, HISTORY_SCOPE_VALID, historyNameKey, historyPointContradiction, historySpecificName, historyUnverifiedMerge } from './historyRouting';
import { eligibleMonthEnd } from './historyDeltaPeriod';
import { latestHistoryReportMonth } from './historyReportPeriod';
import { changedHistory } from './historyState';

type Scope = { realm:string; generation:string; connectionVersion:number; mappingVersion:number; linkVersion:number };
type Customer = {quickbooksId:string;displayName:string;active:boolean;child:boolean;email:string};
type Kind = 'reviewed'|'legacy'|'merge'|'invoice';
type Row = {localId:string;business:string;quickbooksId:string;source:Kind;verifiedAt:number;displayName:string};
const PAGE = 25;
const conflict = () => new ApiError(409, 'quickbooks_history_alias_conflict',
  'The billing ID has conflicting business ownership. Check the verified business and QuickBooks customer before linking them.');
const localId = (s:unknown) => {
  if (typeof s!=='string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/.test(s)) throw invalid('Choose a saved wholesale business.');
  return s;
};
const activeAdmin = (arg:string) => `EXISTS(SELECT 1 FROM users WHERE id=${arg} AND role='admin' AND active=1 AND must_change=0)`;
const live = `c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP' AND c.realm_id<>''`;
const versions = `SELECT c.realm_id AS realm,c.generation,c.version AS connectionVersion,
    COALESCE(m.version,0) AS mappingVersion,COALESCE(v.version,0) AS linkVersion FROM quickbooks_connections c
    LEFT JOIN quickbooks_environment_mappings m ON m.environment=c.environment AND m.realm_id=c.realm_id
    LEFT JOIN qb_history_link_versions v ON v.realm=c.realm_id AND v.generation=c.generation WHERE ${live}`;
const scope = `scope AS (SELECT * FROM (${versions}) WHERE realm=?1 AND generation=?2 AND connectionVersion=?3
  AND mappingVersion=?4 AND linkVersion=?5)`;
const scopeValues = (s:Scope) => [s.realm,s.generation,s.connectionVersion,s.mappingVersion,s.linkVersion] as const;
async function scopeNow(env:Env):Promise<Scope> {
  const s=await env.DB.prepare(versions).first<Scope>();
  if(!s)throw changedHistory();
  return s;
}
async function liveCompany(env:Env) {
  const company=await connection(env,'production');
  if(company?.status!=='connected'||company.country!=='GB'||company.currency!=='GBP'||!company.realm_id)throw changedHistory();
  return company;
}
async function lookup(req:Request,env:Env,company:Connection,quickbooksId:string):Promise<Customer>{
  const {read,check}=await resourceReader(req,env,company,'production');
  let result;
  try{result=await read('/customer/'+quickbooksId+'?minorversion=75');}
  catch(e){if(e instanceof ProviderError&&e.providerStatus===404)throw invalid('QuickBooks could not find this customer ID.');throw e;}
  await check();
  const q=result?.Customer;
  if(result?.Fault||q?.Id!==quickbooksId||typeof q.Active!=='boolean'||
    !(q.sparse==null||q.sparse===false||q.sparse==='false')||typeof q.DisplayName!=='string'||!q.DisplayName.trim()||
    (q.CurrencyRef!=null&&q.CurrencyRef.value!=='GBP'))throw invalid('Choose a verified QuickBooks customer using GBP.');
  const qualified=typeof q.FullyQualifiedName==='string'?q.FullyQualifiedName.trim():'';
  if((q.Job!=null&&typeof q.Job!=='boolean')||(q.ParentRef!=null&&
    (typeof q.ParentRef.value!=='string'||!/^\d{1,32}$/.test(q.ParentRef.value))))throw invalid('QuickBooks did not confirm this customer’s branch identity.');
  const child=!!q.ParentRef?.value||q.Job===true||qualified.includes(':')||q.DisplayName.includes(':');
  if(child&&!qualified.includes(':'))throw invalid('QuickBooks did not confirm the full customer and branch name.');
  const displayName=qualified||q.DisplayName.trim();
  if(displayName.length>600)throw invalid('The QuickBooks customer name could not be verified.');
  return {quickbooksId,displayName,active:q.Active,child,email:cleanEmail(q.PrimaryEmailAddr?.Address)||''};
}

// A withdrawn ID shadows its old confirmation, including any name or email that could match it again.
const listed = `listed AS (
  SELECT a.local_id,a.remote_id,a.source,a.verified_at,a.display_name FROM scope s JOIN qb_history_aliases a
    ON a.realm=s.realm AND a.generation=s.generation WHERE a.enabled=1
  UNION ALL SELECT l.local_id,l.remote_id,'legacy',l.confirmed_at,'' FROM scope s JOIN qb_history_links l
    ON l.realm=s.realm AND l.generation=s.generation WHERE NOT EXISTS(SELECT 1 FROM qb_history_aliases a
    WHERE a.realm=s.realm AND a.generation=s.generation AND a.remote_id=l.remote_id)
)`;
export async function historyAliasCount(env:Env,realm:string,generation:string) {
  return Number(await env.DB.prepare(`WITH scope AS (SELECT realm_id AS realm,generation FROM quickbooks_connections c
    WHERE ${live} AND c.realm_id=? AND c.generation=?), ${listed} SELECT COUNT(*) AS n FROM listed`)
    .bind(realm,generation).first<number>('n'));
}

async function list(env:Env,url:URL) {
  const offset=Number(url.searchParams.get('offset')||0);
  if(!Number.isSafeInteger(offset)||offset<0||offset>1_000_000)throw invalid('Choose a valid billing ID page.');
  const filter=url.searchParams.has('localId')?localId(url.searchParams.get('localId')):'';
  const s=await scopeNow(env);
  const rows=(await env.DB.prepare(`WITH ${scope},${listed} SELECT l.local_id AS localId,
    COALESCE(NULLIF(c.data->>'$.business',''),l.local_id) AS business,l.remote_id AS quickbooksId,l.source,
    l.verified_at AS verifiedAt,COALESCE(NULLIF(l.display_name,''),NULLIF(d.qualified_name,''),d.display_name,'') AS displayName
    FROM listed l CROSS JOIN scope s LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=l.local_id
    LEFT JOIN qb_history_runs r ON r.id=(SELECT active_run FROM qb_history_settings WHERE id=1)
      AND r.realm=s.realm AND r.generation=s.generation
    LEFT JOIN qb_history_identities d ON d.run_id=r.id AND d.remote_id=l.remote_id
    WHERE ?6='' OR l.local_id=?6 ORDER BY business COLLATE NOCASE,l.local_id,l.remote_id LIMIT ?7 OFFSET ?8`)
    .bind(...scopeValues(s),filter,PAGE+1,offset).all<Row>()).results;
  if(!rows.length&&!(await env.DB.prepare(`WITH ${scope} SELECT 1 FROM scope`).bind(...scopeValues(s)).first()))throw changedHistory();
  return {rows:rows.slice(0,PAGE),previousOffset:offset>0?Math.max(0,offset-PAGE):null,nextOffset:rows.length>PAGE?offset+PAGE:null,realmId:s.realm,
    connectionVersion:s.connectionVersion,mappingVersion:s.mappingVersion,linkVersion:s.linkVersion};
}

// Only an earlier explicit confirmation or an invoice posted on this connection can establish a merge owner.
// Other sources can reveal contradictions, even when they cannot establish ownership on their own.
const ownership = `local_proof(local_id,remote_id,strong) AS MATERIALIZED (
  SELECT a.local_id,a.remote_id,1 FROM scope s JOIN wanted w JOIN qb_history_aliases a ON a.realm=s.realm
    AND a.generation=s.generation AND a.remote_id=w.id AND a.enabled=1
  UNION ALL SELECT h.local_id,h.remote_id,1 FROM scope s JOIN wanted w JOIN qb_history_links h
    ON h.realm=s.realm AND h.generation=s.generation AND h.remote_id=w.id
  UNION ALL SELECT h.local_id,h.remote_id,0 FROM scope s JOIN wanted w JOIN qb_history_auto_owners h
    ON h.realm=s.realm AND h.generation=s.generation AND h.remote_id=w.id
), proof(local_id,remote_id,strong) AS (
  SELECT local_id,remote_id,strong FROM local_proof
  UNION ALL SELECT j.key,j.value,0 FROM scope s JOIN quickbooks_environment_mappings m
    ON m.environment='production' AND m.realm_id=s.realm JOIN json_each(m.data,'$.customerLinks') j
    JOIN wanted w ON w.id=j.value WHERE j.type='text'
  UNION ALL SELECT i.customer_id,w.id,e.connection_generation=s.generation FROM scope s JOIN quickbooks_exports e
    ON e.environment='production' AND e.realm_id=s.realm AND e.state='linked' AND e.remote_id<>''
    JOIN wanted w ON w.id=${HISTORY_FROZEN_CUSTOMER_REF} JOIN wholesale_invoices i ON i.seq=e.invoice_id
  UNION ALL SELECT x.customer_id,w.id,0 FROM scope s JOIN wanted w JOIN wholesale_invoiced_elsewhere x
    ON x.environment='production' AND x.realm_id=s.realm AND x.remote_customer_id=w.id AND x.remote_customer_id<>''
)`;

function updateSnapshots(env:Env,s:Scope,mutation:string) {
  const written=`EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=?1 AND a.generation=?2 AND a.mutation=?3)`;
  const bound=[s.realm,s.generation,mutation] as const;
  const fresh=`realm=?1 AND generation=?2 AND link_version=?4 AND connection_version=?5 AND mapping_version=?6 AND ${written}`;
  const baselines=[...bound,s.linkVersion,s.connectionVersion,s.mappingVersion] as const;
  return [
    env.DB.prepare(`INSERT INTO qb_history_link_versions(realm,generation,version) SELECT ?1,?2,?4+1 WHERE ${written}
      ON CONFLICT(realm,generation) DO UPDATE SET version=excluded.version WHERE qb_history_link_versions.version=?4`)
      .bind(...bound,s.linkVersion),
    // The live routing still checks each approved owner: removals apply immediately, new owners require a review.
    env.DB.prepare(`UPDATE qb_history_runs SET link_version=?4+1,revision=revision+1 WHERE ${fresh}
      AND state='published' AND id=(SELECT active_run FROM qb_history_settings WHERE id=1)`).bind(...baselines),
    // A stale tab cannot approve a different set of customers. Keep the captured source documents and cursor.
    env.DB.prepare(`UPDATE qb_history_runs SET id=?7,link_version=?4+1,state='reading',revision=revision+1 WHERE ${fresh}
      AND state IN ('reading','ready')`).bind(...baselines,crypto.randomUUID()),
    env.DB.prepare(`UPDATE qb_history_automation SET next_at=0,lease='',lease_until=0
      WHERE enabled=1 AND realm=?1 AND generation=?2 AND ${written}`).bind(...bound),
  ];
}

const eligibleLocal = (alias:string) => `NOT EXISTS(SELECT 1 FROM wholesale_accounts account
  WHERE account.customer_id=${alias}.id AND account.approval_status<>'approved')`;
const noOtherStrongDirectoryIdentity = (business:string,name:string,email:string,child:string) => `NOT EXISTS(SELECT 1 FROM wholesale_preview other
  WHERE other.kind='customer' AND other.id<>${business} AND ${eligibleLocal('other')} AND (
    ${historyNameKey("other.data->>'$.business'")}=${historyNameKey(name)}
    OR ${historyNameKey("other.data->>'$.quickbooksName'")}=${historyNameKey(name)}
    OR (${child}=0 AND ${email}<>'' AND EXISTS(
      SELECT 1 FROM (SELECT lower(trim(other.data->>'$.email')) AS email UNION SELECT lower(trim(other.data->>'$.accountsEmail'))) em
      WHERE em.email=${email} AND (NOT EXISTS(SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=other.id)
      OR EXISTS(SELECT 1 FROM qb_history_admin_emails a WHERE a.local_id=other.id AND a.email=${email})
      OR EXISTS(SELECT 1 FROM wholesale_invites i WHERE i.customer_id=other.id AND i.used_at IS NOT NULL AND lower(trim(i.email))=${email}))))
  ))`;

async function edit(req:Request,env:Env,user:User,remove:boolean) {
  const b=object(await readJson(req,4096));
  if(b.confirmed!==true||Object.keys(b).some(k=>!['localId','quickbooksId','realmId','connectionVersion','ifVersion','linkVersion','confirmed'].includes(k)))
    throw invalid('Confirm the exact wholesale business and historical billing ID.');
  const business=localId(b.localId),remote=id(b.quickbooksId),s=await scopeNow(env);
  if(b.realmId!==s.realm||version(b.connectionVersion)!==s.connectionVersion||version(b.ifVersion)!==s.mappingVersion||
    version(b.linkVersion)!==s.linkVersion)throw changedHistory();
  const token=crypto.randomUUID(),at=Date.now();
  let write:D1PreparedStatement;
  if(remove) {
    write=env.DB.prepare(`WITH ${scope},${listed} INSERT INTO qb_history_aliases
      (realm,generation,remote_id,local_id,enabled,source,display_name,evidence_id,verified_at,mutation)
      SELECT s.realm,s.generation,l.remote_id,l.local_id,0,'reviewed',l.display_name,'',?8,?9 FROM scope s JOIN listed l
      WHERE l.remote_id=?6 AND l.local_id=?7 AND ${activeAdmin('?10')} ON CONFLICT(realm,generation,remote_id) DO UPDATE SET enabled=0,
        source='reviewed',evidence_id='',verified_at=excluded.verified_at,mutation=excluded.mutation`)
      .bind(...scopeValues(s),remote,business,at,token,user.id);
  }else{
    const company=await liveCompany(env);
    if(company.realm_id!==s.realm||company.generation!==s.generation||company.version!==s.connectionVersion)throw changedHistory();
    const info=await lookup(req,env,company,remote);
    write=env.DB.prepare(`WITH ${scope},wanted(id) AS (VALUES(?6)),${ownership}
      INSERT INTO qb_history_aliases(realm,generation,remote_id,local_id,enabled,source,display_name,evidence_id,verified_at,mutation)
      SELECT s.realm,s.generation,?6,c.id,1,'reviewed',?8,'',?11,?12 FROM scope s JOIN wholesale_preview c
      WHERE c.kind='customer' AND c.id=?7 AND ${eligibleLocal('c')} AND ${activeAdmin('?13')}
        AND NOT EXISTS(SELECT 1 FROM proof WHERE local_id<>?7) AND ${noOtherStrongDirectoryIdentity('?7','?8','?9','?10')}
        AND (?10=0 OR ${historyNameKey('?8')} IN (${historyNameKey("c.data->>'$.business'")},${historyNameKey("c.data->>'$.quickbooksName'")})
          OR EXISTS(SELECT 1 FROM proof WHERE local_id=?7 AND strong=1))
      ON CONFLICT(realm,generation,remote_id) DO UPDATE SET local_id=excluded.local_id,enabled=1,
        source='reviewed',display_name=excluded.display_name,evidence_id='',verified_at=excluded.verified_at,mutation=excluded.mutation`)
      .bind(...scopeValues(s),remote,business,info.displayName,info.email,Number(info.child),at,token,user.id);
  }
  const results=await env.DB.batch([write,...updateSnapshots(env,s,token)]);
  if(!results[0].meta.changes)throw conflict();
  await audit(env, 'quickbooks_history_alias',user.name,`${remove?'Withdrew':'Verified'} historical QuickBooks customer ${remote} for wholesale business ${business}.`);
  return {localId:business,quickbooksId:remote,linkVersion:s.linkVersion+1};
}

export async function handleHistoryAliases(req:Request,env:Env,action:string,user:User):Promise<Response> {
  const url=new URL(req.url);
  if(action==='/history/alias-customer'&&req.method==='GET'){
    const company=await liveCompany(env),remote=id(url.searchParams.get('quickbooksId'));
    const {email:_,...customer}=await lookup(req,env,company,remote);
    if(!await env.DB.prepare(`SELECT 1 WHERE ${activeAdmin('?1')}`).bind(user.id).first())throw new ApiError(403,'forbidden','Admin access is required.');
    return json({...customer,realmId:company.realm_id,connectionVersion:company.version});
  }
  if(action==='/history/aliases'){
    if(req.method==='GET')return json(await list(env,url));
    if(req.method==='PUT'||req.method==='DELETE')return json(await edit(req,env,user,req.method==='DELETE'));
  }
  throw new ApiError(405,'method_not_allowed','Choose a supported billing identity action.');
}

type ConfirmedMerge = {
  eventId:string;sourceId:string;survivorId:string;sourceChild:boolean;survivorChild:boolean;survivorName:string;
  runId:string;runRevision:number;mappingVersion:number;linkVersion:number;automationVersion:number;reportMonth:string;lease:string;
};
type MergeCompany = Pick<Connection,'realm_id'|'generation'|'version'>;

// The orchestration verifies a whole accounting cycle. Recheck its mutable conditions atomically with the grant.
const readyForAliases = (month:string,now:string,cleanFrom:string,eligibleAt:string,automationVersion:string) => `r.state='published' AND r.stage=4
  AND EXISTS(SELECT 1 FROM qb_history_directory q WHERE q.run_id=r.id AND q.complete=1)
  AND EXISTS(SELECT 1 FROM qb_history_delta_state d WHERE d.realm=r.realm AND d.generation=r.generation
    AND d.run_id=r.id AND d.complete_run=r.id AND d.checked_at=r.created_at AND d.checked_at>=${now}-172800000
    AND d.clean_from=${cleanFrom} AND d.checked_at>=${eligibleAt} AND d.from_day=r.from_day
    AND d.automation_version=${automationVersion} AND d.last_different=0 AND d.last_deferred=0)
  AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=r.realm AND h.generation=r.generation AND h.pending=1)
  AND NOT EXISTS(SELECT 1 FROM qb_history_feed_events f WHERE f.realm=r.realm AND f.generation=r.generation
    AND f.state IN ('queued','capture'))
  AND NOT EXISTS(SELECT 1 FROM qb_history_feed_state f WHERE f.realm=r.realm AND f.generation=r.generation AND f.retry_at>${now})
  AND (SELECT COUNT(*) FROM qb_history_feed_cursors f WHERE f.realm=r.realm AND f.generation=r.generation
    AND f.entity IN ('Customer','Invoice','SalesReceipt','CreditMemo','RefundReceipt','Payment') AND f.last_checked_at>0
    AND f.through_at>=${now}-129600000 AND f.capture_after=0 AND f.attempts=0)=6
  AND EXISTS(SELECT 1 FROM qb_history_report_months m WHERE m.realm=r.realm AND m.generation=r.generation AND m.month=${month}
    AND m.verified_run=r.id AND m.verified=1 AND m.connection_version=r.connection_version
    AND m.mapping_version=r.mapping_version AND m.link_version=r.link_version AND m.checked_at>0 AND m.next_at>${now}
    AND m.lease='' AND m.last_error='' AND NOT EXISTS(SELECT 1 FROM qb_history_report_dirty affected
      WHERE affected.realm=m.realm AND affected.generation=m.generation AND affected.month=m.month))`;

/** The caller has re-read the surviving Customer and the affected transactions after a signed merge notification. */
export async function rememberVerifiedCustomerMerge(env:Env,company:MergeCompany,change:ConfirmedMerge):Promise<boolean> {
  if(change.sourceChild!==false||change.survivorChild!==false||!/^\d{1,32}$/.test(change.sourceId)||
    !/^\d{1,32}$/.test(change.survivorId)||change.sourceId===change.survivorId||typeof change.eventId!=='string'||
    !change.eventId||change.eventId.length>255||typeof change.lease!=='string'||!change.lease||change.lease.length>128||typeof change.survivorName!=='string'||!change.survivorName.trim()||
    change.survivorName.length>600||change.survivorName.includes(':')||
    !/^(?:19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(change.reportMonth))return false;
  const s:Scope={realm:company.realm_id,generation:company.generation,connectionVersion:company.version,
    mappingVersion:change.mappingVersion,linkVersion:change.linkVersion};
  const token=crypto.randomUUID(),at=Date.now();
  const cleanFrom=await env.DB.prepare(`SELECT clean_from FROM qb_history_delta_state WHERE realm=? AND generation=?
    AND run_id=? AND complete_run=? AND automation_version=?`)
    .bind(s.realm,s.generation,change.runId,change.runId,change.automationVersion).first<number>('clean_from');
  if(!cleanFrom||at<eligibleMonthEnd(cleanFrom))return false;
  const eligibility=`WITH ${scope},wanted(id) AS (VALUES(?6),(?7)),${ownership},
    owner AS (SELECT MIN(local_id) AS business FROM proof HAVING COUNT(DISTINCT local_id)=1 AND MAX(strong)=1),
    receipt AS MATERIALIZED (SELECT r.id FROM scope s JOIN qb_history_settings app ON app.id=1 JOIN qb_history_runs r ON r.id=app.active_run
      JOIN qb_history_automation a ON a.id=1 AND a.realm=s.realm AND a.generation=s.generation AND a.enabled=1
      JOIN qb_history_delta_merges m ON m.realm=s.realm AND m.generation=s.generation AND m.event_key=?9 AND m.source_id=?6 AND m.survivor_id=?7
      WHERE r.realm=s.realm AND r.generation=s.generation AND r.connection_version=s.connectionVersion AND r.mapping_version=s.mappingVersion
        AND r.link_version=s.linkVersion AND r.id=?12 AND r.revision=?13 AND a.version=?14 AND a.from_day=r.from_day AND ${readyForAliases('?15','?10','?16','?17','?14')}
        AND m.source_child=0 AND m.lease=?18 AND m.next_at>?10 AND m.state IN ('pending','proved') AND m.seen_at<r.created_at
        AND EXISTS(SELECT 1 FROM qb_history_delta_merge_docs d WHERE d.realm=s.realm AND d.generation=s.generation AND d.event_key=m.event_key)
        AND NOT EXISTS(SELECT 1 FROM qb_history_delta_merge_docs d LEFT JOIN qb_history_docs seen
          ON seen.run_id=r.id AND seen.kind=d.entity AND seen.remote_id=d.remote_id
          WHERE d.realm=s.realm AND d.generation=s.generation AND d.event_key=m.event_key AND
            (seen.customer_ref IS NOT m.survivor_id OR ${historyPointContradiction('d.entity','d.remote_id','m.survivor_id')}))),
    inventory AS MATERIALIZED (SELECT d.* FROM receipt r JOIN qb_history_identities d ON d.run_id=r.id JOIN wanted w ON w.id=d.remote_id),
    permitted AS (SELECT r.id AS capture,s.realm,s.generation,c.id AS owner FROM scope s JOIN receipt r JOIN owner o
      JOIN wholesale_preview c ON c.kind='customer' AND c.id=o.business
      JOIN inventory survivor ON survivor.remote_id=?7 AND survivor.eligible=1
      WHERE ${eligibleLocal('c')} AND ${historySpecificName(historyNameKey('?8'))}
        AND NOT EXISTS(SELECT 1 FROM inventory WHERE child<>0 OR (remote_id=?6 AND eligible<>0))
        AND NOT EXISTS(SELECT 1 FROM wanted v JOIN qb_history_aliases a ON a.realm=s.realm AND a.generation=s.generation
          AND a.remote_id=v.id WHERE a.enabled=0)
        AND ${noOtherStrongDirectoryIdentity('c.id','?8','survivor.email','0')})`;
  const args=[...scopeValues(s),change.sourceId,change.survivorId,change.survivorName,change.eventId,at,token,
    change.runId,change.runRevision,change.automationVersion,change.reportMonth,cleanFrom,eligibleMonthEnd(cleanFrom),change.lease] as const;
  const write=env.DB.prepare(eligibility+` INSERT OR IGNORE INTO qb_history_aliases(realm,generation,remote_id,local_id,enabled,source,display_name,evidence_id,verified_at,mutation)
    SELECT p.realm,p.generation,w.id,p.owner,1,'merge',CASE WHEN w.id=?7 THEN ?8 ELSE COALESCE(
        (SELECT COALESCE(NULLIF(qualified_name,''),display_name) FROM inventory WHERE remote_id=w.id),'') END,?9,?10,?11
      FROM permitted p CROSS JOIN wanted w`).bind(...args);
  const confirm=env.DB.prepare(eligibility+` SELECT COUNT(*) AS confirmed FROM permitted p CROSS JOIN wanted w
    JOIN qb_history_aliases a ON a.realm=p.realm AND a.generation=p.generation AND a.remote_id=w.id AND a.local_id=p.owner AND a.enabled=1`).bind(...args);
  const [,verified]=await env.DB.batch<{confirmed:number}>([write,confirm,...updateSnapshots(env,s,token)]);
  return verified.results[0]?.confirmed===2;
}

/** Recover extra billing IDs only from an exact local/provider invoice pair in a complete, current, verified capture.
 * The scheduler calls this after an independently checked shadow cycle. An ordinary name match cannot make an alias. */
export async function discoverInvoiceAliases(env:Env,runId:string):Promise<number> {
  if(await env.DB.prepare('SELECT 1 FROM qb_history_alias_checks WHERE run_id=?').bind(runId).first())return 0;
  const s=await env.DB.prepare(`SELECT v.*,r.revision,r.from_day,r.to_day,r.created_at,a.version AS automationVersion,d.clean_from AS cleanFrom
    FROM (${versions}) v JOIN qb_history_settings app ON app.id=1 JOIN qb_history_runs r ON r.id=app.active_run AND r.id=?1
    JOIN qb_history_automation a ON a.id=1 AND a.enabled=1 AND a.realm=v.realm AND a.generation=v.generation AND a.from_day=r.from_day
    JOIN qb_history_delta_state d ON d.realm=v.realm AND d.generation=v.generation AND d.run_id=r.id AND d.automation_version=a.version
    WHERE r.state='published' AND r.realm=v.realm AND r.generation=v.generation AND r.connection_version=v.connectionVersion
      AND r.mapping_version=v.mappingVersion AND r.link_version=v.linkVersion`)
    .bind(runId).first<Scope & {cleanFrom:number;revision:number;from_day:string;to_day:string;created_at:number;automationVersion:number}>();
  if(!s)return 0;
  const at=Date.now(),period=latestHistoryReportMonth(s,at);
  if(!period||!s.cleanFrom||at<eligibleMonthEnd(s.cleanFrom))return 0;
  const token=crypto.randomUUID();
  const canLearn=`r.realm=?2 AND r.generation=?3 AND r.connection_version=?4 AND r.mapping_version=?5 AND r.link_version=?6
    AND r.revision=?10 AND EXISTS(SELECT 1 FROM qb_history_automation a WHERE a.id=1 AND a.enabled=1
      AND a.realm=r.realm AND a.generation=r.generation AND a.version=?11 AND a.from_day=r.from_day) AND ${readyForAliases('?9','?7','?12','?13','?11')}`;
  const args=[runId,...scopeValues(s),at,token,period.from.slice(0,7),s.revision,s.automationVersion,s.cleanFrom,eligibleMonthEnd(s.cleanFrom)] as const;
  const invoiceEvidence=`SELECT i.customer_id AS business,d.customer_ref AS ref,d.remote_id AS invoice,d.day
    FROM run_scope r JOIN qb_history_docs d ON d.run_id=r.id AND d.kind='Invoice'
    JOIN quickbooks_exports e ON e.environment='production' AND e.realm_id=r.realm AND e.connection_generation=r.generation
      AND e.remote_id=d.remote_id AND e.remote_id<>'' AND e.state='linked' AND ${HISTORY_FROZEN_CUSTOMER_REF}=d.customer_ref
    JOIN wholesale_invoices i ON i.seq=e.invoice_id AND i.invoice_number=d.doc_number
      AND i.data->>'$.invoiceDate'=d.day AND i.data->>'$.totals.grossPence'=d.gross AND i.data->>'$.totals.netPence'=d.net
    WHERE d.issue IN ('','Strangers invoice reference needs review')
    UNION ALL SELECT x.customer_id,d.customer_ref,d.remote_id,d.day FROM run_scope r JOIN qb_history_docs d ON d.run_id=r.id AND d.kind='Invoice'
    JOIN wholesale_invoiced_elsewhere x ON x.environment='production' AND x.realm_id=r.realm AND x.remote_id=d.remote_id
      AND x.remote_customer_id=d.customer_ref AND x.remote_customer_id<>'' AND x.doc_number=d.doc_number AND x.txn_date=d.day AND x.total_pence=d.gross
    WHERE d.issue IN ('','Strangers invoice reference needs review')`;
  const write=env.DB.prepare(HISTORY_ROUTING_CTE+`, invoice_proof AS (${invoiceEvidence})
    INSERT OR IGNORE INTO qb_history_aliases(realm,generation,remote_id,local_id,enabled,source,display_name,evidence_id,verified_at,mutation)
    SELECT r.realm,r.generation,p.ref,p.business,1,'invoice',COALESCE(NULLIF(dir.qualified_name,''),dir.display_name),
        MIN(p.invoice),?7,?8 FROM run_scope r JOIN qb_history_settings app ON app.id=1 AND app.active_run=r.id
      JOIN smart_capture complete ON complete.id=r.id JOIN invoice_proof p
      JOIN ownership o ON o.remote_id=p.ref AND o.owners=1 AND o.first_owner=p.business
      JOIN directory dir ON dir.remote_id=p.ref AND dir.child=0 AND dir.eligible=1
      JOIN wholesale_preview c ON c.kind='customer' AND c.id=p.business
    WHERE r.current_scope AND ${canLearn} AND ${eligibleLocal('c')}
      AND ${historySpecificName(historyNameKey("COALESCE(NULLIF(dir.qualified_name,''),dir.display_name)"))}
      AND EXISTS(SELECT 1 FROM recorded prior WHERE prior.local_id=p.business AND prior.remote_id<>p.ref)
      AND NOT EXISTS(SELECT 1 FROM outbound cur WHERE cur.local_id=p.business AND cur.remote_id=p.ref)
      AND NOT EXISTS(SELECT 1 FROM explicit_history e WHERE e.remote_id=p.ref)
      AND NOT EXISTS(SELECT 1 FROM historical_aliases a WHERE a.remote_id=p.ref)
      AND NOT EXISTS(SELECT 1 FROM candidates x WHERE x.remote_id=p.ref AND (x.local_id<>p.business OR x.last_local<>p.business))
      AND NOT EXISTS(SELECT 1 FROM qb_history_auto_owners h WHERE h.realm=r.realm AND h.generation=r.generation
        AND h.remote_id=p.ref AND h.local_id<>p.business)
      AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=r.realm
        AND x.remote_customer_id=p.ref AND x.remote_customer_id<>'' AND x.customer_id<>p.business)
      AND NOT EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=r.realm AND h.generation=r.generation
        AND ((h.entity='Invoice' AND h.remote_id=p.invoice) OR (h.entity='Customer' AND h.remote_id=p.ref)))
      AND NOT (${historyPointContradiction("'Invoice'",'p.invoice','p.ref')})
      AND NOT (${historyUnverifiedMerge("'Invoice'",'p.invoice','p.ref','p.day')})
    GROUP BY p.ref,p.business ORDER BY p.ref LIMIT 30 RETURNING remote_id`)
    .bind(...args);
  // A complete, unchanged capture is checked once. A full batch leaves the cursor open for another pass.
  const finished=env.DB.prepare(`INSERT OR IGNORE INTO qb_history_alias_checks(run_id) SELECT r.id FROM qb_history_runs r
    JOIN qb_history_settings app ON app.id=1 AND app.active_run=r.id
    WHERE r.id=?1 AND changes()<30 AND ${HISTORY_SCOPE_VALID} AND ${canLearn}`).bind(...args);
  const [affected]=await env.DB.batch([write,finished,...updateSnapshots(env,s,token)]);
  return affected.results.length;
}
