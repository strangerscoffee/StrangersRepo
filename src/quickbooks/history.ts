// Live accounting history is fetched through the existing read-only provider client.
// Cursor changes, source verification and approved ownership are fenced in D1.
import { type User } from '../auth';
import { audit } from '../audit';
import { ApiError, type Env, invalid, json, readJson } from '../http';
import { ukDay } from '../insightsMath';
import { object, version } from '../wholesaleStore';
import { connection, resourceReader } from './connection';
import { confirmHistoryCustomerLink } from './mappings';
import { readDirectoryPage, verifyDirectory, type Directory } from './historyDirectory';
import { HISTORY_TYPES, readHistoryCount, readHistoryPage } from './historyProvider';
import { HISTORY_ROUTING_CTE, HISTORY_SCOPE_VALID } from './historyRouting';
import { changedHistory, historyState, matchedPage, reviewPage, scopedRun, type HistoryRun } from './historyState';

const replaced = () => new ApiError(409,'quickbooks_history_source_changed',
  'The QuickBooks documents changed during this review. Discard it and read the period again.');
const draftState = "state IN ('reading','ready')";
const captureId = (value:unknown) => {
  if(typeof value!=='string'||!/^[-0-9a-f]{36}$/.test(value))throw invalid('Choose a current history review.');
  return value;
};
export function historyDay(value:unknown) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw invalid('Choose valid dates for the history review.');
  const parsed=Date.parse(value+'T00:00:00Z');
  if(!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==value)throw invalid('Choose a valid calendar date.');
  return value;
}

async function start(env:Env,body:Record<string,unknown>) {
  const from=historyDay(body.from),to=historyDay(body.to);
  if(from>to||to>ukDay(Date.now()))throw invalid('Choose a period ending on or before today.');
  const company=await connection(env,'production');
  if(company.status!=='connected'||company.country!=='GB'||company.currency!=='GBP') {
    throw new ApiError(409,'quickbooks_history_live','Confirm your Live UK QuickBooks company before reading transaction history.');
  }
  const result=await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`DELETE FROM qb_history_runs AS r WHERE ${draftState} AND NOT ${HISTORY_SCOPE_VALID}`),
    env.DB.prepare(`INSERT OR IGNORE INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,link_version,from_day,to_day,created_at)
      SELECT ?1,c.realm_id,c.generation,c.version,COALESCE(m.version,0),COALESCE(v.version,0),?2,?3,?4 FROM quickbooks_connections c
      LEFT JOIN quickbooks_environment_mappings m ON m.environment=c.environment AND m.realm_id=c.realm_id
      LEFT JOIN qb_history_link_versions v ON v.realm=c.realm_id AND v.generation=c.generation
      WHERE c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP'
        AND c.realm_id=?5 AND c.generation=?6 AND c.version=?7
        AND NOT EXISTS(SELECT 1 FROM qb_history_automation a WHERE a.enabled=1 AND a.realm=c.realm_id AND a.generation=c.generation)`)
      .bind(crypto.randomUUID(),from,to,Date.now(),company.realm_id,company.generation,company.version),
    env.DB.prepare(`SELECT r.from_day,r.to_day FROM qb_history_runs r WHERE ${draftState} AND ${HISTORY_SCOPE_VALID}`),
  ]);
  const current=result[2].results[0];
  if(!current)throw changedHistory();
  if(current.from_day!==from||current.to_day!==to)throw new ApiError(409,'quickbooks_history_in_progress','Finish or discard the current review before choosing another date range.');
  return !!result[1].meta.changes;
}

export async function companyReader(req:Request,env:Env,run:HistoryRun) {
  const company=await connection(env,'production');
  if(company.realm_id!==run.realm||company.generation!==run.generation||company.version!==run.connection_version)throw changedHistory();
  return resourceReader(req,env,company,'production');
}

async function verifyTotals(req:Request,env:Env,run:HistoryRun) {
  const reader=await companyReader(req,env,run);
  const saved=JSON.parse(run.counts) as Record<string,number>;
  const cutoff=new Date(run.created_at).toISOString();
  if(saved.needsRepair)throw replaced();
  const verifiedThrough=new Date(saved.verifiedThrough??run.created_at).toISOString();
  const totals=await Promise.all(HISTORY_TYPES.map(kind=>readHistoryCount(reader.read,kind,run.from_day,run.to_day,cutoff,verifiedThrough)));
  if(totals.some((total,i)=>total!==saved[HISTORY_TYPES[i]])||totals.reduce((sum,n)=>sum+n,0)!==run.checked)throw replaced();
  const directory=await env.DB.prepare('SELECT * FROM qb_history_directory WHERE run_id=?').bind(run.id).first<Directory>();
  if(directory) {
    if(!directory.complete)throw changedHistory();
    await verifyDirectory(reader.read,directory);
  }
  await reader.check();
}

// Capture the owners presented to the reviewer. A later overlap or a deleted
// local account can hide a row. It cannot move the financial data to a new account.
function finishStatements(env:Env,id:string) {
  return [
    env.DB.prepare(HISTORY_ROUTING_CTE+` UPDATE qb_history_docs AS d SET approved_owner=COALESCE(owner.local_id,'')
      FROM routed owner WHERE d.run_id=?1 AND d.run_id=owner.run_id AND d.kind=owner.kind AND d.remote_id=owner.remote_id
        AND d.approved_owner<>COALESCE(owner.local_id,'')
        AND EXISTS(SELECT 1 FROM run_scope WHERE current_scope AND state='reading' AND stage=4)`).bind(id),
    env.DB.prepare(`UPDATE qb_history_runs AS r SET state='ready',revision=revision+1
      WHERE id=? AND state='reading' AND stage=4 AND ${HISTORY_SCOPE_VALID}`).bind(id),
  ];
}

export async function advance(req:Request,env:Env,run:HistoryRun,background=false) {
  if(run.state!=='reading')return;
  if(run.stage===HISTORY_TYPES.length) {
    const directory=await env.DB.prepare('SELECT * FROM qb_history_directory WHERE run_id=?').bind(run.id).first<Directory>();
    if(directory && !directory.complete) {
      await readDirectoryPage(env,run.id,directory,await companyReader(req,env,run));
      return;
    }
    // For unattended work the fresh verification in publish() is authoritative.
    // A manual preview also needs verification before an admin can review it.
    if(!background)await verifyTotals(req,env,run);
    const work=finishStatements(env,run.id);
    // A known source edit must be verified before ownership is calculated.
    // Only checkpoint here. The repair returns to this stage for normal routing.
    const pendingRepair=background && JSON.parse(run.counts).needsRepair;
    const result=await env.DB.batch(pendingRepair ? [work[1]] : work);
    if(!result.at(-1)?.meta.changes&&!(await scopedRun(env,run.id)))throw changedHistory();
    return;
  }
  const kind=HISTORY_TYPES[run.stage],reader=await companyReader(req,env,run);
  const page=await readHistoryPage(reader.read,kind,run.from_day,run.to_day,run.cursor,new Date(run.created_at).toISOString(),background?60:undefined,background);
  const counts=JSON.parse(run.counts) as Record<string,number>;
  if(counts[kind]!==undefined&&counts[kind]!==page.totalCount)throw replaced();
  counts[kind]=page.totalCount;
  if(page.needsRepair)counts.needsRepair=1;
  await reader.check();

  const token=crypto.randomUUID(),ids=JSON.stringify(page.documents.map(document=>document.id));
  const statements=[env.DB.prepare(`UPDATE qb_history_runs AS r SET cursor=?2,stage=?3,counts=?4,checked=checked+?5,
      revision=revision+1,page_token=?6 WHERE id=?1 AND revision=?7 AND state='reading' AND ${HISTORY_SCOPE_VALID}
      AND NOT EXISTS(SELECT 1 FROM json_each(?8) j JOIN qb_history_docs d ON d.run_id=?1
        AND d.kind=?9 AND d.remote_id=j.value)`)
      .bind(run.id,page.done?1:page.nextOffset,run.stage+(page.done?1:0),JSON.stringify(counts),
        page.documents.length,token,run.revision,ids,kind)];
  // A whole tied group shares one checkpoint. Bound each D1 binding even for
  // documents with the maximum line count, and commit all groups atomically.
  for(let start=0;start<page.documents.length;start+=60){
    statements.push(env.DB.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines)
      SELECT ?1,?2,j.value->>'$.id',j.value->>'$.day',j.value->>'$.customerRef',j.value->>'$.number',
        j.value->>'$.net',j.value->>'$.gross',j.value->>'$.balance',j.value->>'$.issue',j.value->'$.lines'
      FROM json_each(?3) j WHERE EXISTS(SELECT 1 FROM qb_history_runs WHERE id=?1 AND page_token=?4)`)
      .bind(run.id,kind,JSON.stringify(page.documents.slice(start,start+60)),token));
  }
  const result=await env.DB.batch<Record<string, unknown>>(statements);
  if(!result[0].meta.changes) {
    const current=await scopedRun(env,run.id);
    if(!current)throw changedHistory();
    if(current.revision===run.revision)throw replaced();
    // A concurrent admin already saved this page.
  }
}

export async function publish(req:Request,env:Env,run:HistoryRun,lease="") {
  if(run.state==='published')return false;
  if(run.state!=='ready')throw new ApiError(409,'quickbooks_history_incomplete','Finish the history review before publishing it.');
  await verifyTotals(req,env,run);
  // Automatic refresh retains the two choices only within the same Live connection.
  const keep = `?2<>'' AND EXISTS(SELECT 1 FROM qb_history_runs old JOIN qb_history_runs fresh
    ON old.realm=fresh.realm AND old.generation=fresh.generation AND old.connection_version=fresh.connection_version
    WHERE old.id=qb_history_settings.active_run AND fresh.id=?1)`;
  const publishedAt=Date.now();
  const result=await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(HISTORY_ROUTING_CTE+` UPDATE qb_history_runs AS r SET state='published',published_at=?2,revision=revision+1
      WHERE id=?1 AND state='ready' AND revision=?4 AND ${HISTORY_SCOPE_VALID} AND
        ((?3='' AND EXISTS(SELECT 1 FROM routed WHERE disposition='matched')
          AND NOT EXISTS(SELECT 1 FROM qb_history_automation a WHERE a.enabled=1 AND a.realm=r.realm AND a.generation=r.generation)) OR
        (?3<>'' AND EXISTS(SELECT 1 FROM qb_history_automation a JOIN qb_history_directory q ON q.run_id=r.id
          WHERE a.enabled=1 AND a.realm=r.realm AND a.generation=r.generation AND a.lease=?3
          AND a.lease_until>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) AND q.complete=1)))`)
      .bind(run.id,publishedAt,lease,run.revision),
    env.DB.prepare(`UPDATE qb_history_settings SET active_run=?1,insights=CASE WHEN ${keep} THEN insights ELSE 0 END,
      customers=CASE WHEN ${keep} THEN customers ELSE 0 END,version=version+1
      WHERE id=1 AND active_run<>?1 AND changes()=1`).bind(run.id,lease),
    env.DB.prepare(HISTORY_ROUTING_CTE+` INSERT OR IGNORE INTO qb_history_auto_owners(realm,generation,remote_id,local_id)
      SELECT DISTINCT r.realm,r.generation,h.customer_ref,h.local_id FROM run_scope r JOIN routed h ON h.run_id=r.id
      WHERE r.state='published' AND h.disposition='matched' AND h.method IN ('name','email','name-email')
        AND EXISTS(SELECT 1 FROM qb_history_settings s WHERE s.active_run=r.id)`).bind(run.id),
    env.DB.prepare("DELETE FROM qb_history_runs WHERE state='published' AND id<>(SELECT active_run FROM qb_history_settings WHERE id=1)"),
    ...(lease ? [env.DB.prepare(`UPDATE qb_history_automation SET lease='',lease_until=0,next_at=?1,last_success=?2,
      last_progress=?2,failures=0,failure_kind='',last_error=''
      WHERE id=1 AND enabled=1 AND lease=?3 AND EXISTS(SELECT 1 FROM qb_history_settings WHERE id=1 AND active_run=?4)`)
      .bind(run.to_day<ukDay(publishedAt)?publishedAt:publishedAt+86_400_000,publishedAt,lease,run.id)] : []),
  ]);
  if(!result[0].meta.changes&&(await scopedRun(env,run.id))?.state!=='published') {
    throw new ApiError(409,'quickbooks_history_review','Publishing requires a current review with at least one verified wholesale transaction.');
  }
  return !!result[1].meta.changes;
}

async function visibility(env:Env,body:Record<string,unknown>,id:string) {
  if(typeof body.insights!=='boolean'||typeof body.customers!=='boolean')throw invalid('Set the reporting areas to on or off.');
  const saved=await env.DB.prepare(`UPDATE qb_history_settings SET insights=?2,customers=?3,version=version+1
    WHERE id=1 AND active_run=?1 AND version=?4 AND EXISTS(SELECT 1 FROM qb_history_runs r
    WHERE r.id=?1 AND r.state='published' AND ${HISTORY_SCOPE_VALID})`)
    .bind(id,Number(body.insights),Number(body.customers),version(body.version)).run();
  if(!saved.meta.changes)throw changedHistory();
}

async function confirmLink(req:Request,env:Env,body:Record<string,any>,adminId:string) {
  const previous=await env.DB.prepare(`SELECT r.* FROM qb_history_runs r WHERE ${draftState} AND ${HISTORY_SCOPE_VALID}`).first<HistoryRun>();
  if(!previous||previous.link_version!==body.linkVersion||previous.mapping_version!==body.ifVersion||previous.connection_version!==body.connectionVersion) {
    await confirmHistoryCustomerLink(req,env,body,adminId);
    return;
  }
  const nextId=crypto.randomUUID();
  // References cascade to the same evidence. Rotate the review ID so an old tab
  // cannot publish a different set of owners. A partial read keeps its cursor.
  const rotate=env.DB.prepare(`UPDATE qb_history_runs AS r SET id=?2,link_version=?3,state='reading',revision=revision+1
    WHERE changes()=1 AND id=?1 AND ${draftState} AND link_version=?4 AND connection_version=?5 AND mapping_version=?6
      AND EXISTS(SELECT 1 FROM quickbooks_connections c WHERE c.environment='production' AND c.status='connected'
        AND c.realm_id=r.realm AND c.generation=r.generation AND c.version=r.connection_version)
      AND COALESCE((SELECT m.version FROM quickbooks_environment_mappings m WHERE m.environment='production' AND m.realm_id=r.realm),0)=?6
      AND EXISTS(SELECT 1 FROM qb_history_link_versions v WHERE v.realm=r.realm AND v.generation=r.generation AND v.version=?3)`)
    .bind(previous.id,nextId,previous.link_version+1,previous.link_version,previous.connection_version,previous.mapping_version);
  await confirmHistoryCustomerLink(req,env,body,adminId,previous.state==='ready'?[rotate,...finishStatements(env,nextId)]:[rotate]);
}

export async function handleHistory(req:Request,env:Env,action:string,user:User,ctx?:ExecutionContext) {
  const url=new URL(req.url);
  if(url.searchParams.get('environment')!=='production')throw invalid('Transaction history uses the confirmed Live QuickBooks company.');
  if(action==='/history/aliases'||action==='/history/alias-customer') {
    const { handleHistoryAliases } = await import('./historyAliases');
    return handleHistoryAliases(req,env,action,user);
  }
  if(action==='/history'&&req.method==='GET')return json(await historyState(env));
  if(action==='/history/progress'&&req.method==='GET')return json(await historyState(env,true));
  if(action==='/history/reliability'&&req.method==='GET') {
    const {historyReliability}=await import('./historyReliability');
    return json(await historyReliability(env,url.searchParams.get('month')));
  }
  if((action==='/history/review'||action==='/history/matches')&&req.method==='GET') {
    const offset=Number(url.searchParams.get('offset')||0);
    if(!Number.isSafeInteger(offset)||offset<0)throw invalid('Choose a valid review page.');
    const id=captureId(url.searchParams.get('id'));
    if(action==='/history/matches'){
      const q=(url.searchParams.get('q')||'').trim();
      if(q.length>120)throw invalid('Use a shorter account or transaction search.');
      return json(await matchedPage(env,id,offset,q));
    }
    return json(await reviewPage(env,id,offset));
  }
  if(action==='/history/customer-link'&&req.method==='PUT') {
    const body=object(await readJson(req,4096));
    await confirmLink(req,env,body,user.id);
    await audit(env,'quickbooks_history_link',user.name,`Confirmed wholesale business ${body.localId} for Live QuickBooks customer ${body.quickbooksId} in financial history.`);
  }else if(req.method==='POST'){
    const body=object(await readJson(req,4096));
    if(action==='/history/automation') {
      const {setAutomation,runHistoryAutomation}=await import('./historyAutomation');
      await setAutomation(env,body,user);
      if(body.enabled) {
        if(ctx) {
          // Capture the response before the first batch adopts and rotates a saved preview.
          const response=json(await historyState(env));
          ctx.waitUntil(runHistoryAutomation(env,req));
          return response;
        }
        await runHistoryAutomation(env,req);
      }
      return json(await historyState(env));
    }
    if(['/history/start','/history/next','/history/publish','/history/discard'].includes(action)) {
      const automatic=await env.DB.prepare(`SELECT 1 FROM qb_history_automation a JOIN quickbooks_connections c
        ON c.environment='production' AND c.realm_id=a.realm AND c.generation=a.generation WHERE a.enabled=1`).first();
      if(automatic)throw new ApiError(409,'quickbooks_history_automatic','Automatic history is running. Refresh the status or turn it off to use manual previews.');
    }
    if(action==='/history/start') {
      if(await start(env,body))await audit(env,'quickbooks_history_start',user.name,'Started a Live QuickBooks transaction history review.');
    }else{
      const id=captureId(body.id);
      const run=await scopedRun(env,id);
      if(!run)throw changedHistory();
      switch(action){
        case '/history/next': await advance(req,env,run);break;
        case '/history/publish':
          if(await publish(req,env,run))await audit(env,'quickbooks_history_publish',user.name,'Published reviewed wholesale financial history. Both reporting areas are off until enabled.');
          break;
        case '/history/visibility':
          await visibility(env,body,id);
          await audit(env,'quickbooks_history_visibility',user.name,`Set QuickBooks history visibility. Insights ${body.insights?'on':'off'}, Customers ${body.customers?'on':'off'}.`);
          break;
        case '/history/discard': {
          const discarded=await env.DB.prepare(`DELETE FROM qb_history_runs AS r WHERE id=? AND ${draftState} AND ${HISTORY_SCOPE_VALID}`).bind(id).run();
          if(!discarded.meta.changes)throw changedHistory();
          break;
        }
        default:throw new ApiError(404,'not_found','Unknown history action.');
      }
    }
  }else throw new ApiError(405,'method_not_allowed','Choose a supported history action.');
  return json(await historyState(env));
}
