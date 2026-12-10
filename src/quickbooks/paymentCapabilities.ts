import type { StaffWritePermission } from '../access';
import type { User } from '../auth';
import { type Env, ApiError, invalid, json, readJson } from '../http';
import { object, version } from '../wholesaleStore';
import { activeCompany, companyScope, configuration, type Connection } from './connection';

const lookup = 'SELECT * FROM qb_payment_capabilities WHERE environment=? AND realm_id=? AND generation=?';
const capabilityScope = (company: Connection) => [company.environment, company.realm_id, company.generation] as const;
const realScope = (company: Connection) => company.status === 'connected' && company.country === 'GB' && company.currency === 'GBP' && !!company.realm_id;
interface Capability { version: number; auto_reserve: number; sandbox_apply: number }
const priorDecisions = 'SELECT 1 FROM qb_payment_capabilities WHERE environment=? AND realm_id=? LIMIT 1';
const fallback = `CASE WHEN EXISTS(${priorDecisions}) THEN 0 ELSE ? END`;
export const automaticReservationGate = `COALESCE((${lookup.replace('SELECT *', 'SELECT auto_reserve')}),${fallback})=1`;
export const sandboxApplicationGate = `COALESCE((${lookup.replace('SELECT *', 'SELECT sandbox_apply')}),${fallback})=1
  AND COALESCE((${lookup.replace('SELECT *', 'SELECT version')}),0)=?`;
const automaticFallback = (env: Env, company: Connection) => env.QUICKBOOKS_AUTO_RESERVE_COMPANY === `${company.environment}:${company.realm_id}`;
export const automaticReservationScope = (env: Env, company: Connection) => [...capabilityScope(company),
  company.environment, company.realm_id, Number(automaticFallback(env, company))] as const;
const sandboxFallback = (env: Env, company: Connection) => company.environment === 'sandbox' &&
  env.QUICKBOOKS_PAYMENT_APPLICATION_SANDBOX_REALM === company.realm_id;
export const sandboxApplicationScope = (env: Env, company: Connection, revision: number) => [...capabilityScope(company),
  company.environment, company.realm_id, Number(sandboxFallback(env, company)), ...capabilityScope(company), revision] as const;

export async function paymentCapabilities(env: Env, company: Connection) {
  const connected = realScope(company);
  const saved = connected ? await env.DB.prepare(lookup).bind(...capabilityScope(company)).first<Capability>() : null;
  const wantsFallback = !saved && (automaticFallback(env, company) || sandboxFallback(env, company));
  // An earlier company review, including a pause, needs fresh consent after reconnect.
  const legacy = connected && wantsFallback && !await env.DB.prepare(priorDecisions).bind(company.environment, company.realm_id).first();
  return {
    version: saved?.version ?? 0, connectionVersion: company.version,
    autoReserve: saved ? saved.auto_reserve === 1 : legacy && automaticFallback(env, company),
    sandboxApply: company.environment === 'sandbox' && (saved ? saved.sandbox_apply === 1 : legacy && sandboxFallback(env, company)),
  };
}

export async function realPaymentProvider(req: Request, env: Env, company: Connection) {
  const { config } = await configuration(req, env, company.environment);
  switch (config?.api) {
    case 'https://sandbox-quickbooks.api.intuit.com': return 'intuit-sandbox';
    case 'https://quickbooks.api.intuit.com': return 'intuit-live';
    default: return 'fixture';
  }
}

export async function handlePaymentCapabilities(req: Request, env: Env, company: Connection, actor: User, permission: StaffWritePermission) {
  const canEnable = await realPaymentProvider(req, env, company) !== 'fixture';
  if (req.method === 'POST') {
    const body = object(await readJson(req, 4096));
    if (body.confirmed !== true || typeof body.autoReserve !== 'boolean' ||
        (company.environment === 'sandbox' ? typeof body.sandboxApply !== 'boolean' : Boolean(body.sandboxApply))) {
      throw invalid('Review and confirm the payment settings for this company.');
    }
    const expected = version(body.version), expectedConnection = version(body.connectionVersion);
    if (expectedConnection !== company.version) throw new ApiError(409, 'payment_changed', 'The QuickBooks company changed. Open its current payment settings.');
    const current = await paymentCapabilities(env, company);
    if ((body.autoReserve && !current.autoReserve || body.sandboxApply && !current.sandboxApply) && !canEnable) throw new ApiError(409, 'payment_review_required', 'Verify the real UK QuickBooks company before enabling these settings.');
    const saved = await env.DB.prepare(`INSERT INTO qb_payment_capabilities(environment,realm_id,generation,auto_reserve,sandbox_apply,actor,updated_at)
      SELECT ?,?,?,?,?,?,? WHERE ${activeCompany} AND COALESCE((${lookup.replace('SELECT *', 'SELECT version')}),0)=?${permission.sql}
      ON CONFLICT(environment,realm_id,generation) DO UPDATE SET auto_reserve=excluded.auto_reserve,sandbox_apply=excluded.sandbox_apply,
        actor=excluded.actor,updated_at=excluded.updated_at,version=qb_payment_capabilities.version+1 RETURNING version`)
      .bind(...capabilityScope(company), Number(body.autoReserve), Number(body.sandboxApply === true), actor.id, Date.now(),
        ...companyScope(company), ...capabilityScope(company), expected, ...permission.args).first();
    if (!saved) await permission.check(env);
    if (!saved) throw new ApiError(409, 'payment_changed', 'The payment settings changed. Open the latest settings to review them again.');
  }
  return json({ ...await paymentCapabilities(env, company), canEnable });
}
