import { ApiError, type Env, invalid } from '../http';
import { ukDay } from '../insightsMath';
import { changedHistory } from './historyState';
import { historyAliasCount, discoverInvoiceAliases } from './historyAliases';
import { historyDeltaStatus, requestHistoryPeriodRecheck, runHistoryDelta, verifiedHistoryDeltaRun } from './historyDelta';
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

// Share one inexpensive off-switch check. Each job owns its own durable cursor and rechecks the company at commit.
export async function runHistoryReliability(env: Env) {
  const scope = await liveScope(env);
  if (!scope?.enabled) return;
  const failures: string[] = [];
  const tasks = [
    ['change feed', () => runHistoryFeed(env)],
    ['shadow comparison', () => runHistoryDelta(env)],
    ['monthly reports', () => runHistoryReports(env, undefined, requestHistoryPeriodRecheck)],
    ['historical customer links', async () => {
      const run = await verifiedHistoryDeltaRun(env);
      if (run && await historyReportsVerifiedForRun(env, run)) await discoverInvoiceAliases(env, run);
    }],
  ] as const;
  for (const [name, work] of tasks) {
    try { await work(); }
    catch (error) {
      // Keep scheduler diagnostics actionable without logging financial data or a provider response.
      const code = error instanceof ApiError ? error.code : String(error).includes('D1_ERROR') ? 'database' : 'unexpected';
      failures.push(name + ' (' + code + ')');
    }
  }
  if (failures.length) throw new Error('QuickBooks history checks could not finish: ' + failures.join(', '));
}
