import { ApiError, invalid, json, readJson, type Env } from "./http";
import { crmChannels, crmOccasions } from "./crmMessages";

export const CRM_FEATURE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_features (
    id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    changed_at INTEGER NOT NULL, revision INTEGER NOT NULL)`,
];

interface Definition { id: string; label: string; group: string; description: string; requires: string[] }
const feature = (id: string, label: string, group: string, description: string, ...requires: string[]): Definition =>
  ({ id, label, group, description, requires });

const definitions: Definition[] = [
  feature("workspace", "Customers", "Workspace", "Allow the Customers workspace to run the features you have switched on."),
  feature("sources.consumer", "Consumer accounts", "Customer data", "Import registered shop accounts from the signed consumer source.", "workspace"),
  feature("sources.wholesale", "Wholesale accounts", "Customer data", "Import wholesale businesses and their order history.", "workspace"),
  feature("sync.schedule", "Scheduled refresh", "Customer data", "Refresh enabled sources every 15 minutes.", "workspace"),
  feature("overview", "Today", "Workspace", "Show customer counts and recent activity from enabled sources.", "workspace"),
  feature("customers", "Customer directory", "Workspace", "Search customer profiles and read their recent orders.", "workspace"),
  feature("account.tasks", "Account tasks", "Account management", "Assign work to a person and location and surface due items in Admin Overview.", "customers"),
  feature("account.prices", "Coffee range and pricing", "Account management", "Review approved coffees and set future wholesale bag prices.", "customers", "sources.wholesale"),
  feature("account.standing", "Standing-order changes", "Account management", "Review and confirm one-off changes, skips and holiday pauses.", "customers", "sources.wholesale"),
  feature("account.billing", "Billing and delivery", "Account management", "Review invoices, payment terms and branch delivery instructions.", "customers", "sources.wholesale"),
  feature("account.people", "Account contacts", "Account management", "Record purchasing, billing, delivery and management responsibilities.", "customers", "sources.wholesale"),
  feature("account.access", "Business sign-in and applications", "Account management", "Review new applications and manage the shared wholesale sign-in.", "account.people"),
  feature("account.ledger", "Statements and billing actions", "Account management", "Review balances and unbilled orders, prepare statements and review invoice reminders.", "account.billing"),
  feature("account.shipping", "Account parcel tracking", "Account management", "Review the booked destination, parcel scans and the business’s Royal Mail service.", "account.billing"),
  feature("account.tab", "Wholesale order tabs", "Account management", "Review open tabs and select orders to clear for a wholesale business.", "customers", "sources.wholesale"),
  feature("account.rules", "Ordering rules and private labels", "Account management", "Manage the business’s ordering minimum, portal price visibility and private-label assignments.", "customers", "sources.wholesale"),
  feature("account.buying", "Wholesale buying patterns", "Account management", "Open Customer intelligence for wholesale order trends and review coffee volumes, mix and intervals by location.", "customers", "sources.wholesale", "insights"),
  feature("account.support", "Linked consumer enquiries", "Account management", "Review and resolve enquiries verified against the signed-in consumer account.", "customers", "sources.consumer"),
  feature("account.onboarding", "Wholesale onboarding", "Account management", "Follow samples, tastings, agreed pricing and first orders.", "customers", "sources.wholesale"),
  feature("account.service", "Service and training", "Account management", "Record branch equipment, service dates and team training.", "customers", "sources.wholesale"),
  feature("account.preferences", "Consumer coffee preferences", "Account management", "Record favourite coffees and review fulfilled shop orders.", "customers", "sources.consumer"),
  feature("insights", "Purchase insights", "Workspace", "Show purchase intervals, forecasts and the paid second-order cohort.", "workspace"),
  feature("followups", "Customer follow-ups", "Workspace", "Review reorder and invoice decisions, log calls and manage contact holds.", "workspace"),
  feature("activity", "Activity history", "Workspace", "Read the Admin CRM change history.", "workspace"),
  feature("segments", "Audiences", "Campaigns", "Create and review saved groups of customers.", "workspace"),
  feature("drafts", "Campaign drafts", "Campaigns", "Write and save campaign copy for later review.", "workspace"),
  feature("drafts.assist", "Approved copy suggestions", "Campaigns", "Start a draft with editable Strangers wording for the selected channel.", "drafts", "messages"),
  feature("messages", "Message studio", "Campaigns", "Review branded contact templates and prepare messages.", "workspace"),
  feature("delivery", "Customer message delivery", "Campaigns", "Allow reviewed messages to be queued and delivered on enabled channels.", "messages"),
  feature("campaigns", "Audience campaign delivery", "Campaigns", "Review and queue a saved campaign for eligible customers in an audience.", "drafts","segments","delivery"),
  feature("automations", "Automatic contact", "Campaigns", "Send enabled email occasions after a new, verified order event qualifies.", "delivery"),
  ...crmChannels.map(c => feature("channel." + c.id, c.label, "Contact channels", "Use " + c.label + " for supported contact occasions.", "messages")),
  ...crmOccasions.map(o => feature("occasion." + o.id, o.label, "Contact occasions", o.description, "messages")),
];
const known = new Map(definitions.map(def => [def.id, def]));
type Row = { id: string; enabled: number; changed_at: number; revision: number };

function dependencies(ids: string[]): string[] {
  if (!ids.length) throw new Error("A CRM feature is required.");
  const required = new Set<string>();
  function add(id: string) {
    const def = known.get(id);
    if (!def) throw new Error("Unknown CRM feature.");
    if (required.has(id)) return;
    required.add(id);
    def.requires.forEach(add);
  }
  ids.forEach(add);
  return [...required];
}

// Only IDs from the server catalogue enter these fragments. A missing row grants nothing.
export function crmFeatureSQL(...ids: string[]): string {
  const required = dependencies(ids);
  const keys = required.map(id => "'" + id + "'").join(",");
  return `((SELECT COUNT(*) FROM crm_features WHERE enabled=1 AND id IN (${keys}))=${required.length})`;
}

export async function crmEnabledSince(env: Env, ...ids: string[]): Promise<number | null> {
  const required = dependencies(ids);
  return env.DB.prepare(`SELECT MAX(changed_at) AS enabled_since FROM crm_features WHERE enabled=1
    AND id IN (${required.map(() => "?").join(",")}) HAVING COUNT(*)=?`)
    .bind(...required, required.length).first<number>("enabled_since");
}

export async function crmFeaturesEnabled(env: Env, ...ids: string[]): Promise<boolean> {
  return (await crmEnabledSince(env, ...ids)) !== null;
}

export function crmDisabled() {
  return new ApiError(409, "crm_feature_off", "This CRM feature is off. An administrator can enable it in Customer settings.");
}

export async function requireCrmFeatures(env: Env, ...ids: string[]) {
  if (!await crmFeaturesEnabled(env, ...ids)) throw crmDisabled();
}

export async function getCrmFeatures(env: Env) {
  const { results } = await env.DB.prepare("SELECT id,enabled,changed_at,revision FROM crm_features").all<Row>();
  const rows = new Map(results.map(row => [row.id, row]));
  return { features: definitions.map(def => ({
    ...def, enabled: rows.get(def.id)?.enabled === 1,
    effective: dependencies([def.id]).every(id => rows.get(id)?.enabled === 1),
    revision: rows.get(def.id)?.revision ?? 0, changedAt: rows.get(def.id)?.changed_at ?? null,
  })) };
}

export async function updateCrmFeature(req: Request, env: Env, id: string, actor: {id:string; name:string}) {
  const def = known.get(id);
  if (!def) throw new ApiError(404, "not_found", "Unknown CRM feature.");
  const body = await readJson<{enabled?: unknown; revision?: number}>(req, 512);
  if (!body || typeof body.enabled !== "boolean" || Object.keys(body).some(k => k !== "enabled" && k !== "revision") ||
      (body.revision !== undefined && (!Number.isSafeInteger(body.revision) || body.revision < 0))) throw invalid("Choose an on or off state.");
  const enabled = Number(body.enabled), revision = body.revision ?? null;
  const now = Date.now();
  const statements = [
    env.DB.prepare(`INSERT INTO crm_features (id,enabled,changed_at,revision)
      SELECT ?,?,?,1 WHERE (? IS NULL OR ?=COALESCE((SELECT revision FROM crm_features WHERE id=?),0))
      AND ?<>COALESCE((SELECT enabled FROM crm_features WHERE id=?),0)
      ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,changed_at=MAX(crm_features.changed_at+1,excluded.changed_at),
      revision=crm_features.revision+1`).bind(id,enabled,now,revision,revision,id,enabled,id),
    env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text) SELECT ?,'crm',?,? WHERE changes()=1`)
      .bind(now,actor.name,`${def.label} switched ${body.enabled ? "on" : "off"}`),
  ];
  // Revoke an in-flight import before committing its new generation. The last completed one is retained.
  if (!enabled && ["workspace","sources.consumer","sources.wholesale","sync.schedule"].includes(id)) {
    statements.push(env.DB.prepare(`UPDATE crm_sources SET lease_token=NULL,lease_until=0,cursor=NULL,pending_mode=NULL
      WHERE changes()>0 AND (? NOT LIKE 'sources.%' OR id=substr(?,9))`).bind(id,id));
  }
  const [write] = await env.DB.batch(statements);
  const result = await getCrmFeatures(env);
  if (!write.meta.changes && result.features.find(f => f.id === id)?.enabled !== body.enabled) {
    throw new ApiError(409, "crm_feature_changed", "This setting changed in another session. Reload its current state.");
  }
  return json(result);
}
