import { allSearchWordsSql, searchWords } from "./adminSearchQuery";
import { confirmedLinks, currentIdentity, identityDirectory, liveCompany, liveReceipts, verifiedAliases } from "./quickbooks/customerSearch";
import { crmDisabled, crmFeatureSQL, requireCrmFeatures } from "./crmFeatures";
import { crmExternalId } from "./crmRetail";
import { crmView, parseCrmCustomer } from "./crmScope";
import type { CrmMode, CrmSource } from "./crmTypes";
import { cleanEmail } from "./email/address";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { ukDay } from "./insightsMath";
import { INVOICE_REVIEW_SQL, LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, PAYMENT_DUE_SQL } from "./quickbooks/observations";
import { manageWholesaleAccount } from "./wholesaleAccounts";

type AccessStatus = "pending" | "active" | "disabled" | "declined" | "none";
type AccountAccess = {
  username: string;
  accessStatus: Exclude<AccessStatus, "none">;
  mustChange: number;
  version: number;
  appliedAt: number;
  lastLoginAt: number | null;
};
type ApplicationContact = { contact: string | null; phone: string | null };
export type CrmDirectoryProfile = {
  source: CrmSource; mode: CrmMode; external_id: string; name: string; sort_name: string; email: string | null;
  status: string; order_count: number; last_order_at: number | null; net_paid_pence: number | null;
  outstanding_pence: number | null; orders_json: string; synced: number; access_status: AccessStatus | null;
  overdue: number | null;
};

const pageSize = 30;
const accessStatuses = ["pending", "active", "disabled", "declined", "none"];
const accessLabel = { pending: "Pending approval", active: "Active", disabled: "Portal disabled", declined: "Declined", none: "No sign-in" };
const accessStatus = `CASE a.approval_status WHEN 'pending' THEN 'pending' WHEN 'rejected' THEN 'declined'
  WHEN 'approved' THEN CASE WHEN a.active=1 THEN 'active' ELSE 'disabled' END ELSE 'none' END`;
const liveBusinessName = `COALESCE(NULLIF(trim(CASE WHEN json_type(c.data,'$.business')='text' THEN json_extract(c.data,'$.business') END),''),'Wholesale account')`;
const liveBusinessEmail = `CASE WHEN json_type(c.data,'$.email')='text' THEN trim(json_extract(c.data,'$.email')) END`;
const missing = () => new ApiError(404, "not_found", "This wholesale account is unavailable.");
const changed = () => new ApiError(409, "conflict", "This sign-in changed. Reload it before continuing.");

// Keep the completed import as the source of order history. A live account can be
// reviewed before that import, and joins with its snapshot by canonical business ID.
function directory(env: Env) {
  const accessGate = crmFeatureSQL("account.access");
  return `WITH directory AS (
    SELECT p.source,s.mode,p.external_id,
      CASE WHEN c.id IS NULL THEN p.name ELSE ${liveBusinessName} END AS name,
      CASE WHEN c.id IS NULL THEN p.sort_name ELSE lower(${liveBusinessName}) END AS sort_name,
      CASE WHEN c.id IS NULL THEN p.email ELSE ${liveBusinessEmail} END AS email,
      COALESCE(c.data->>'$.status',p.status) AS status,p.order_count,
      p.last_order_at,p.net_paid_pence,p.outstanding_pence,p.orders_json,1 AS synced,
      CASE WHEN c.id IS NOT NULL THEN ${accessStatus} END AS access_status, a.username
    ${crmView(env)}
    LEFT JOIN wholesale_preview c ON p.source='wholesale' AND c.kind='customer' AND c.id=p.external_id AND ${accessGate}
    LEFT JOIN wholesale_accounts a ON a.customer_id=c.id
    UNION ALL
    SELECT 'wholesale','live',c.id,${liveBusinessName},lower(${liveBusinessName}),${liveBusinessEmail},
      COALESCE(json_extract(c.data,'$.status'),'Unknown'),0,NULL,NULL,NULL,'[]',0,${accessStatus},a.username
    FROM wholesale_preview c LEFT JOIN wholesale_accounts a ON a.customer_id=c.id
    WHERE c.kind='customer' AND ${accessGate} AND NOT EXISTS (
      SELECT 1 FROM crm_sources s JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation
      WHERE s.id='wholesale' AND p.external_id=c.id)
  ), with_context AS (
    SELECT d.*,CASE WHEN d.source='wholesale' AND d.mode='live' AND ${crmFeatureSQL("account.billing")} THEN EXISTS (
      SELECT 1 FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
      LEFT JOIN wholesale_preview ord ON ord.kind='order' AND ord.id=i.order_id
      WHERE i.customer_id=d.external_id AND ${PAYMENT_DUE_SQL}<?1 AND date(${PAYMENT_DUE_SQL},'+0 days')=${PAYMENT_DUE_SQL}
        AND (ord.id IS NULL OR (json_extract(ord.data,'$.customerId')=i.customer_id
          AND json_extract(ord.data,'$.preview')=0 AND json_extract(ord.data,'$.deletedAt') IS NULL))
        AND (${OUTSTANDING_BALANCE_SQL})>0 AND NOT ${INVOICE_REVIEW_SQL}
    ) END AS overdue FROM directory d
  )`;
}

export function crmDirectoryCustomerSummary(row: CrmDirectoryProfile) {
  // Live access is authoritative even if the last completed import predates a decision.
  const status = row.access_status && row.access_status !== "none" &&
    !(row.access_status === "active" && row.status === "On hold") ? accessLabel[row.access_status] : row.status;
  return { id: row.source + ":" + row.external_id, source: row.source, mode: row.mode, name: row.name,
    email: cleanEmail(row.email) || null, status, orderCount: row.order_count, lastOrderAt: row.last_order_at,
    netPaidPence: row.net_paid_pence, outstandingPence: row.outstanding_pence, synced: !!row.synced,
    accessStatus: row.access_status, overdue: row.overdue === null ? null : !!row.overdue };
}

type Cursor = { name: string; source: CrmSource | "quickbooks"; id: string };
type AccountingRecord = {
  source: "quickbooks"; name: string; sort_name: string; external_id: string; realm: string;
  company: string; display: string; refreshed: number; latest_payment: string | null;
};
type DirectoryHit = AccountingRecord | (CrmDirectoryProfile & { matched_name?: string | null });
const directoryFields = `source,mode,external_id,name,sort_name,email,status,order_count,last_order_at,net_paid_pence,outstanding_pence,
  synced,access_status,overdue`;

// Use the same completed snapshot and conflict checks as Admin search. Verified
// links find one local profile. An unlinked accounting ID stays a separate row
// even if the display names match. No synthetic profile is saved or import run.
function accountMatches(includeUnlinked: boolean) {
  const matches = (field: string) => `(instr(lower(${field}),?2)>0 OR
    (json_array_length(?3)>1 AND ${allSearchWordsSql(field,"?3")}))`;
  const billing = crmFeatureSQL("account.billing");
  return `, ${liveCompany},${identityDirectory},${confirmedLinks},${verifiedAliases},
    accounting AS MATERIALIZED (
      SELECT i.remote_id,i.display_name,i.company_name,COALESCE(NULLIF(i.qualified_name,''),i.display_name) AS label,
        d.captured_at,l.realm,u.local_id,
        CASE WHEN ${matches("a.display_name")} THEN a.display_name WHEN ${matches("i.company_name")} THEN i.company_name
          WHEN ${matches("i.display_name")} THEN i.display_name ELSE i.qualified_name END AS matched_name
      FROM qb_directory d CROSS JOIN qb_history_identities i ON i.run_id=d.id CROSS JOIN live l
      LEFT JOIN unambiguous_links u ON u.remote_id=i.remote_id
      LEFT JOIN verified_aliases a ON a.remote_id=i.remote_id AND a.local_id=u.local_id
      WHERE ${billing} AND ${currentIdentity}
        AND (i.remote_id=?2 OR '#'||i.remote_id=?2 OR ${matches("i.display_name")} OR ${matches("i.company_name")}
          OR ${matches("i.qualified_name")} OR ${matches("a.display_name")})
    ), alternate_names AS MATERIALIZED (
      SELECT local_id,MIN(matched_name) AS matched_name FROM (
        SELECT local_id,matched_name FROM accounting WHERE local_id IS NOT NULL
        UNION ALL SELECT c.id,c.data->>'$.quickbooksName' FROM wholesale_preview c
          WHERE ${billing} AND c.kind='customer' AND ${matches("c.data->>'$.quickbooksName'")}
      ) GROUP BY local_id
    ), matches AS (
      SELECT ${directoryFields},a.matched_name,NULL AS realm,NULL AS company,NULL AS display,NULL AS refreshed
      FROM with_context w LEFT JOIN alternate_names a ON w.source='wholesale' AND w.mode='live' AND a.local_id=w.external_id
      WHERE instr(sort_name,?2)>0 OR instr(lower(email),?2)>0 OR instr(lower(external_id),?2)>0
        OR instr(lower(username),?2)>0 OR a.local_id IS NOT NULL
      ${includeUnlinked ? `UNION ALL SELECT 'quickbooks','live',remote_id,label,lower(label),NULL,NULL,NULL,NULL,NULL,NULL,
        NULL,NULL,NULL,NULL,realm,company_name,display_name,captured_at FROM accounting WHERE local_id IS NULL` : ""}
    )`;
}
function directoryHit(row: DirectoryHit) {
  if (row.source === "quickbooks") {
    return { id: "quickbooks:" + row.external_id, source: row.source, name: row.name, company: row.company,
      displayName: row.display, customerId: row.external_id, refreshedAt: row.refreshed,
      latestReceipt: row.latest_payment ? { payment: row.latest_payment, realmId: row.realm, env: "production" } : null };
  }
  return { ...crmDirectoryCustomerSummary(row), ...(row.matched_name && row.matched_name !== row.name
    ? { matchedName: row.matched_name } : {}) };
}

function encodeCursor(value: Cursor) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function decodeCursor(value: string | null): Cursor | null {
  if (!value) return null;
  if (/^[A-Za-z0-9_-]{1,2400}$/.test(value)) {
    try {
      const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
      const row = JSON.parse(new TextDecoder().decode(bytes));
      if (row && typeof row.name === "string" && row.name.length <= 480 &&
        (row.source === "consumer" || row.source === "wholesale" || row.source === "quickbooks") && typeof row.id === "string" && crmExternalId.test(row.id)) return row;
    } catch { /* An unreadable cursor is a bad request. */ }
  }
  throw invalid("Check the customer list cursor.");
}

export async function crmAccountDirectory(env: Env, query: URLSearchParams) {
  const source = query.get("source") || "all";
  const q = (query.get("q") || "").trim().toLowerCase();
  const status = query.get("status") || query.get("access") || "all";
  if (!["all", "consumer", "wholesale"].includes(source) || q.length > 120 || /[\u0000-\u001f\u007f]/.test(q) ||
    !["all", "overdue", ...accessStatuses].includes(status)) throw invalid("Check the customer search filters.");
  const cursor = decodeCursor(query.get("cursor"));
  const where: string[] = [];
  const values: (string | number)[] = [ukDay(Date.now())];
  // Only the directory opts into read-only QuickBooks results. Pickers and
  // consumer-only searches retain their original customer-only contract.
  const accounting = query.get("includeQuickBooks") === "1" && (q.length >= 2 || /^\d$/.test(q)) && source !== "consumer";
  const includeUnlinked = accounting && source === "all" && status === "all";
  if (accounting) values.push(q, searchWords(q));
  if (source !== "all") { where.push("source=?"); values.push(source); }
  if (q && !accounting) {
    where.push("(instr(sort_name,?)>0 OR instr(lower(email),?)>0 OR instr(lower(external_id),?)>0 OR instr(lower(username),?)>0)");
    values.push(q, q, q, q);
  }
  if (status === "overdue") where.push("overdue=1");
  else if (status !== "all") { where.push("access_status=?"); values.push(status); }
  if (cursor) { where.push("(sort_name,source,external_id)>(?,?,?)"); values.push(cursor.name, cursor.source, cursor.id); }
  const page = `SELECT ${directoryFields}${accounting ? ",matched_name,realm,company,display,refreshed" : ""}
    FROM ${accounting ? "matches" : "with_context"} WHERE ${crmFeatureSQL("customers")} ${where.map(item => "AND " + item).join(" ")}
    ORDER BY sort_name,source,external_id LIMIT ?`;
  // Look up a receipt only for visible QuickBooks records, after pagination.
  const select = includeUnlinked ? `, page AS MATERIALIZED (${page})
    SELECT page.*,CASE WHEN page.source='quickbooks' THEN (
      SELECT p.payment_id FROM live l CROSS JOIN qb_payment_receipts p
      WHERE ${liveReceipts} AND p.customer_id=page.external_id AND p.status NOT IN ('void','deleted')
      ORDER BY p.txn_date DESC,p.payment_id DESC LIMIT 1
    ) END AS latest_payment FROM page ORDER BY sort_name,source,external_id` : page;
  const { results } = await env.DB.prepare(`${directory(env)}${accounting ? accountMatches(includeUnlinked) : ""} ${select}`)
    .bind(...values, pageSize + 1).all<DirectoryHit>();
  const visible = results.slice(0, pageSize);
  const last = visible.at(-1);
  return { customers: visible.map(directoryHit), nextCursor: results.length > pageSize && last
    ? encodeCursor({ name: last.sort_name, source: last.source, id: last.external_id }) : null };
}

export function crmDirectoryProfile(env: Env, source: CrmSource, externalId: string) {
  return env.DB.prepare(`${directory(env)} SELECT * FROM with_context
    WHERE source=? AND external_id=? AND ${crmFeatureSQL("customers")}`).bind(ukDay(Date.now()), source, externalId).first<CrmDirectoryProfile>();
}

export async function crmPendingWholesale(env: Env) {
  const { results } = await env.DB.prepare(`SELECT 'wholesale' AS source,'live' AS mode,c.id AS external_id,
    ${liveBusinessName} AS name,${liveBusinessEmail} AS email,'Pending approval' AS status,
    COALESCE(p.order_count,0) AS order_count,p.last_order_at,p.net_paid_pence,p.outstanding_pence,
    p.external_id IS NOT NULL AS synced,'pending' AS access_status,NULL AS overdue,a.created_at AS appliedAt,
    COUNT(*) OVER() AS total
    FROM wholesale_accounts a JOIN wholesale_preview c ON c.kind='customer' AND c.id=a.customer_id
    LEFT JOIN crm_sources s ON s.id='wholesale'
    LEFT JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation AND p.external_id=c.id
    WHERE a.approval_status='pending' AND ${crmFeatureSQL("account.access")}
    ORDER BY a.created_at DESC,c.id LIMIT 8`).all<CrmDirectoryProfile & { appliedAt: number; total: number }>();
  return { count: results[0]?.total ?? 0, items: results.map(row => ({ ...crmDirectoryCustomerSummary(row), appliedAt: row.appliedAt })) };
}

function lookupAccess(env: Env, externalId: string) {
  return env.DB.prepare(`SELECT a.username,${accessStatus} AS accessStatus,a.must_change AS mustChange,
    a.version,a.created_at AS appliedAt,a.last_login_at AS lastLoginAt,
    CASE WHEN a.approval_status='pending' AND json_type(c.data,'$.contact')='text' THEN json_extract(c.data,'$.contact') END AS contact,
    CASE WHEN a.approval_status='pending' AND json_type(c.data,'$.phone')='text' THEN json_extract(c.data,'$.phone') END AS phone
    FROM wholesale_preview c JOIN wholesale_accounts a ON a.customer_id=c.id
    WHERE c.kind='customer' AND c.id=? AND ${crmFeatureSQL("account.access")}`).bind(externalId).first<AccountAccess & ApplicationContact>();
}

export async function handleWholesaleCrmAccess(req: Request, env: Env, encodedCustomer: string,
  action: "access" | "reset-password", actor: string) {
  const { source, externalId } = parseCrmCustomer(encodedCustomer);
  if (source !== "wholesale") throw missing();
  const reset = action === "reset-password";
  const reading = !reset && req.method === "GET";
  if (!reading && req.method !== (reset ? "POST" : "PUT")) throw missing();
  if (!reading && req.headers.get("origin") !== new URL(req.url).origin) throw new ApiError(403, "bad_origin", "Manage access from the Admin site.");
  await requireCrmFeatures(env, "account.access");
  const account = await lookupAccess(env, externalId);
  if (reading) {
    if (!account) {
      const customer = await env.DB.prepare(`SELECT 1 FROM wholesale_preview
        WHERE kind='customer' AND id=? AND ${crmFeatureSQL("account.access")}`).bind(externalId).first();
      if (!customer) throw missing();
      return json({ account: null, application: null });
    }
    const { contact, phone, ...status } = account;
    return json({ account: { ...status, mustChange: !!status.mustChange },
      application: status.accessStatus === "pending" ? { contact, phone } : null });
  }
  if (!account) throw missing();
  const body = await readJson<Record<string, unknown>>(req, 512);
  if (!body || typeof body !== "object" || Array.isArray(body) || !Number.isSafeInteger(body.ifVersion) ||
    Object.keys(body).some(key => key !== "ifVersion" && (reset || key !== "decision"))) throw invalid("Check the shared sign-in form details.");
  if (account.version !== body.ifVersion) throw changed();

  let details: Record<string, unknown> = { ifVersion: body.ifVersion };
  if (reset) {
    if (!["active", "disabled"].includes(account.accessStatus)) throw invalid("Approve the wholesale sign-in before resetting its password.");
  } else {
    const pending = account.accessStatus === "pending";
    const decision = body.decision;
    if ((pending && decision !== "approve" && decision !== "decline") || (!pending &&
      !(decision === "enable" && account.accessStatus === "disabled") && !(decision === "disable" && account.accessStatus === "active"))) {
      throw invalid("Choose an available change for this sign-in.");
    }
    details = { ...details, username: account.username, approvalStatus: decision === "decline" ? "rejected" : "approved",
      active: decision === "approve" || decision === "enable" };
  }
  const request = new Request(req.url, { method: req.method, headers: { "content-type": "application/json" }, body: JSON.stringify(details) });
  const result = await manageWholesaleAccount(request, env, externalId, reset, actor, {
    sql: crmFeatureSQL("account.access"), unavailable: crmDisabled,
  });
  // Return only the one-time secret from the existing reset path. Its normal GET
  // projection is deliberately narrower than the legacy account manager response.
  if (reset) {
    const { temporaryPassword } = await result.json<{ temporaryPassword: string }>();
    return json({ temporaryPassword });
  }
  return json({ saved: true });
}
