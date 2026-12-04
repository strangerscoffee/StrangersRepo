import { ApiError, type Env, invalid } from '../http';
import { ukDay } from '../insightsMath';
import { historyStages, type HistoryStageSignal } from '../integrationSignals';
import { changedHistory } from './historyState';
import { historyAliasCount, discoverInvoiceAliases } from './historyAliases';
import { historyDeltaStatus, requestHistoryPeriodRecheck, runHistoryComparison, runHistoryFollowup, verifiedHistoryDeltaRun } from './historyDelta';
import { historyFeedStatus, runHistoryFeed } from './historyFeed';
import { historyReportsVerifiedForRun, historyReportStatus, runHistoryReports } from './historyReports';

type Scope = {
  realm: string;
  generation: string;
  version: number;
  mappingVersion: number;
  linkVersion: number;
  automationVersion: number;
  enabled: number;
};

function liveScope(env: Env) {
  return env.DB.prepare(`SELECT c.realm_id AS realm,c.generation,c.version,
    COALESCE(m.version,0) AS mappingVersion,COALESCE(v.version,0) AS linkVersion,
    COALESCE(a.version,0) AS automationVersion,COALESCE(a.enabled,0) AS enabled
    FROM quickbooks_connections c
    LEFT JOIN quickbooks_environment_mappings m ON m.environment=c.environment AND m.realm_id=c.realm_id
    LEFT JOIN qb_history_link_versions v ON v.realm=c.realm_id AND v.generation=c.generation
    LEFT JOIN qb_history_automation a ON a.id=1 AND a.realm=c.realm_id AND a.generation=c.generation
    WHERE c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP'
      AND c.realm_id<>'' AND c.generation<>''`).first<Scope>();
}

// Read the local evidence only. Opening Settings does not request a provider report or poll QuickBooks.
export async function historyReliability(env: Env, month: string | null) {
  if (month !== null && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month >= ukDay(Date.now()).slice(0, 7))) {
    throw invalid('Choose a completed calendar month.');
  }
  const scope = await liveScope(env);
  if (!scope) return {connected:false,realmId:'',connectionVersion:0,mappingVersion:0,linkVersion:0,
    automationEnabled:false,feed:null,shadow:null,aliases:{total:0},reports:null};

  const [feed, shadow, total, reports] = await Promise.all([
    historyFeedStatus(env, scope.realm, scope.generation),
    historyDeltaStatus(env, scope.realm, scope.generation),
    historyAliasCount(env, scope.realm, scope.generation),
    historyReportStatus(env, month),
  ]);
  // An admin can change the company, account links or automation while the separate local reads are in flight.
  const current = await liveScope(env);
  if (!current || current.realm !== scope.realm || current.generation !== scope.generation ||
      current.version !== scope.version || current.mappingVersion !== scope.mappingVersion ||
      current.linkVersion !== scope.linkVersion || current.automationVersion !== scope.automationVersion) throw changedHistory();
  return {connected:true, realmId:scope.realm, connectionVersion:scope.version, mappingVersion:scope.mappingVersion,
    linkVersion:scope.linkVersion, automationEnabled:!!scope.enabled, feed, shadow, aliases:{total}, reports};
}

const quarterHour=15*60_000;
const liveAutomation=`EXISTS(SELECT 1 FROM qb_history_automation a JOIN quickbooks_connections c
  ON c.environment='production' AND c.realm_id=a.realm AND c.generation=a.generation
  WHERE a.id=1 AND a.enabled=1 AND a.realm=?1 AND a.generation=?2 AND a.version=?3
    AND c.status='connected' AND c.country='GB' AND c.currency='GBP')`;

async function performStage(env:Env,stage:HistoryStageSignal['stage'],sequence:number) {
  switch(stage){
    case 'feed': return runHistoryFeed(env);
    case 'comparison': return runHistoryComparison(env,4);
    case 'reports': return runHistoryReports(env,undefined,requestHistoryPeriodRecheck);
    case 'followup': {
      const kind=(['merge','period','aliases'] as const)[sequence%3];
      if(kind!=='aliases')return runHistoryFollowup(env,kind);
      const run=await verifiedHistoryDeltaRun(env);
      if(run&&await historyReportsVerifiedForRun(env,run))await discoverInvoiceAliases(env,run);
    }
  }
}

function validSignal(input:unknown):input is HistoryStageSignal {
  if(!input||typeof input!=='object')return false;
  const v=input as HistoryStageSignal;
  return historyStages.includes(v.stage)&&typeof v.realm==='string'&&/^\d{1,32}$/.test(v.realm)&&
    typeof v.generation==='string'&&/^[\w-]{1,128}$/.test(v.generation)&&
    Number.isSafeInteger(v.automationVersion)&&v.automationVersion>=0&&Number.isSafeInteger(v.slot)&&v.slot>=0;
}

export async function runQueuedHistoryStage(env:Env,signal:unknown) {
  if(!validSignal(signal))return;
  const {realm,generation,automationVersion,stage,slot}=signal;
  const owner=crypto.randomUUID(),now=Date.now(),args=[realm,generation,automationVersion,stage,slot,owner] as const;
  // A delivery can race a duplicate, a later quarter-hour or a reconnect. Only issued
  // recent slots of this exact company and automation version are allowed to do work.
  const claim=await env.DB.prepare(`INSERT INTO qb_history_scheduler_stages(realm,generation,automation_version,stage,slot,lease,lease_until)
    SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE ${liveAutomation} AND EXISTS(SELECT 1 FROM qb_history_scheduler
      WHERE realm=?1 AND generation=?2 AND automation_version=?3 AND last_slot BETWEEN ?5 AND ?5+3
        AND (recent_slots & (1 << (last_slot-?5)))<>0)
    ON CONFLICT(realm,generation,automation_version,stage) DO UPDATE SET slot=excluded.slot,
      sequence=sequence+CASE WHEN excluded.slot>slot THEN 1 ELSE 0 END,lease=excluded.lease,lease_until=excluded.lease_until,done=0
      WHERE lease_until<=?8 AND (slot<excluded.slot OR (slot=excluded.slot AND done=0)) RETURNING sequence`)
    .bind(...args,now+4*60_000,now).first<{sequence:number}>();
  if(!claim)return;
  const finish=(done:number)=>env.DB.prepare(`UPDATE qb_history_scheduler_stages SET done=?7,lease='',lease_until=0
    WHERE realm=?1 AND generation=?2 AND automation_version=?3 AND stage=?4 AND slot=?5 AND lease=?6`).bind(...args,done).run();
  try{await performStage(env,stage,claim.sequence);}
  catch(error){
    await finish(0);
    const code=error instanceof ApiError?error.code:String(error).includes('D1_ERROR')?'database':'unexpected';
    throw new Error(`QuickBooks history ${stage} check could not finish (${code}).`);
  }
  await finish(1);
}

export async function runHistoryReliability(env:Env,scheduledTime=Date.now()) {
  const scope=await liveScope(env);
  if(!scope?.enabled)return;
  const {realm,generation,automationVersion}=scope,slot=Math.floor(scheduledTime/quarterHour);
  if(!Number.isSafeInteger(slot)||slot<0)return;
  // Keep four issued quarter-hours in a bit mask so a delayed queue delivery can be
  // validated without retaining a row per tick. Missed quarters leave an unset bit.
  const cursor=await env.DB.prepare(`INSERT INTO qb_history_scheduler(realm,generation,automation_version,last_slot,next_stage)
    SELECT ?1,?2,?3,?4,1 WHERE ${liveAutomation}
    ON CONFLICT(realm,generation,automation_version) DO UPDATE SET
      recent_slots=CASE WHEN excluded.last_slot-last_slot>=4 THEN 1 ELSE ((recent_slots << (excluded.last_slot-last_slot)) & 15) | 1 END,
      last_slot=excluded.last_slot,next_stage=(next_stage+1)%4
      WHERE last_slot<excluded.last_slot RETURNING (next_stage+3)%4 AS chosen`)
    .bind(realm,generation,automationVersion,slot).first<{chosen:number}>();
  if(!cursor)return;
  const signal=(stage:HistoryStageSignal['stage']):HistoryStageSignal=>({realm,generation,automationVersion,stage,slot});
  if(env.QUICKBOOKS_QUEUE){
    try{
      await env.QUICKBOOKS_QUEUE.sendBatch(historyStages.map(stage=>({body:{history:signal(stage)}})));
      return;
    }catch{
      console.warn('QuickBooks history queue unavailable. Running the scheduled fallback.');
    }
  }
  // The deployment may have queues disabled. One rotating stage keeps each invocation
  // bounded and gives monthly and ownership checks a turn even during a sales backlog.
  await runQueuedHistoryStage(env,signal(historyStages[cursor.chosen]));
}
