import { readToken, signToken, type User } from "./auth";
import { requireCrmFeatures } from "./crmFeatures";
import type { AccountScope } from "./crmAccountWorkspace";
import { appLinks } from "./hosts";
import { ApiError, invalid, json, type Env } from "./http";
import { CANCELLATION_REVIEW_SQL } from "./invoiceCancellation";
import { accountDetails, handleBillingAccounts, type AccountStatement } from "./invoicing/accounts";
import { day, DISPATCHED, UNBILLED_ORDERS } from "./invoicing/billingData";
import { branchCoverage, branchVisibility, orderLocation } from "./invoicing/branchScope";
import { digest } from "./quickbooks/crypto";
import { readCustomerQuickBooksHistory } from "./quickbooks/historyCustomer";
import { incomingAccountReceipt } from "./quickbooks/incomingInvoiceReceipt";
import { LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, PAYMENT_DUE_SQL, UNCONFIRMED_BALANCE_SQL } from "./quickbooks/observations";
import { accountStatementPdf } from "./wholesaleInvoicePdf";
import { handleInvoiceReminders } from "./wholesaleInvoiceReminders";
import { handleInvoiceAdmin } from "./wholesaleInvoices";
import { customerLocations, type CustomerLocation } from "./wholesaleCustomers";
import type { CustomerRecord } from "./wholesaleAccounts";

type BillingScope = { customer: CustomerRecord; location: CustomerLocation | null };
type Actor = Pick<User, "id" | "name">;
type Visibility = "account" | "branch" | "shared";
type Invoice = {
  id: number; number: string; invoiceDate: string | null; dueDate: string | null;
  totalPence: number | null; balancePence: number | null; checkedAt: number | null;
  source: "QuickBooks" | "Strangers"; voided: number; cancellationReview: number; visibility: Visibility;
};
type Balance = { balancePence: number; overduePence: number; invoiceCount: number; unconfirmed: number; sharedCount: number };
type Unbilled = { id: string; reference: string | null; dispatchedAt: number | null; branch: string; tab: number };

const PAGE = 25;
const STATEMENT_SCOPE = "crm-branch-statement:";
const accountId = /^[A-Za-z0-9_-]{1,100}$/;
const missing = () => new ApiError(404, "not_found", "This billing record is unavailable.");
const stale = () => new ApiError(409, "statement_changed", "Review the current statement before downloading its PDF.");
const billingPolicy = (customer: CustomerRecord) => customer.noInvoice ? "never-invoice" : customer.hidePrices ? "prices-hidden" : "invoice";
const branchId = (scope: BillingScope) => scope.location?.id || "all";

function requestScope(scope: AccountScope, params: URLSearchParams): BillingScope {
  const customer = scope.business;
  if (scope.source !== "wholesale" || scope.mode !== "live" || !customer || customer.id !== scope.externalId || !accountId.test(customer.id)) throw missing();
  const branch = params.get("branch") ?? "all";
  const location = branch === "all" ? null : customerLocations(customer).find(item => item.id === branch);
  if (location === undefined || params.getAll("branch").length > 1) throw invalid("Choose a location belonging to this account.");
  return { customer, location };
}

const columns = `i.seq AS id,i.invoice_number AS number,json_extract(i.data,'$.invoiceDate') AS invoiceDate,
  ${PAYMENT_DUE_SQL} AS dueDate,
  CASE WHEN o.status='voided' THEN 0
    WHEN e.id IS NOT NULL AND o.paid_pence IS NOT NULL AND o.outstanding_pence IS NOT NULL THEN o.paid_pence+o.outstanding_pence
    ELSE json_extract(i.data,'$.totals.grossPence') END AS totalPence,
  CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN NULL ELSE ${OUTSTANDING_BALANCE_SQL} END AS balancePence,
  CASE WHEN e.id IS NULL THEN 'Strangers' ELSE 'QuickBooks' END AS source,
  ${CANCELLATION_REVIEW_SQL} AS cancellationReview,
  o.observed_at AS checkedAt,CASE WHEN o.status='voided' THEN 1 ELSE 0 END AS voided`;

/** Invoice money belongs to its issued document. A document covering several or partly unknown
 * locations is counted as shared for the matching branch. Its amount is available in Whole account. */
function invoices(scope: BillingScope, invoiceId?: number) {
  const customerId = scope.customer.id;
  const selected = invoiceId === undefined ? [] : [invoiceId];
  const onlyInvoice = selected.length ? " AND i.seq=?" : "";
  if (!scope.location) {
    return {
      query: `WITH scoped AS (SELECT ${columns},'account' AS visibility FROM wholesale_invoices i
        ${LIVE_ACCOUNTING_JOIN} WHERE i.customer_id=?${onlyInvoice})`,
      args: [customerId, ...selected],
    };
  }
  const locationId = scope.location.id;
  return {
    query: `WITH coverage AS (${branchCoverage(selected.length > 0)}), scoped AS (
      SELECT ${columns},${branchVisibility} AS visibility
      FROM wholesale_invoices i LEFT JOIN coverage c ON c.invoice_id=i.seq
      ${LIVE_ACCOUNTING_JOIN} WHERE i.customer_id=?${onlyInvoice}
    )`,
    args: [locationId, customerId, ...selected, locationId, customerId, ...selected],
  };
}

const statusFilters = {
  all: "visibility IN ('account','branch')",
  outstanding: "visibility IN ('account','branch') AND balancePence>0",
  overdue: "visibility IN ('account','branch') AND balancePence>0 AND dueDate<?",
  review: "visibility IN ('account','branch') AND (balancePence IS NULL OR cancellationReview)",
  "follow-ups": "visibility IN ('account','branch') AND id IN (SELECT invoice_id FROM wholesale_invoice_reminder_holds WHERE collection_case IS NOT NULL)",
} as const;
type LedgerStatus = keyof typeof statusFilters;

function positiveId(value: string) {
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value)<1) throw invalid("Choose a valid invoice or page.");
  return Number(value);
}

async function ledger(env: Env, scope: BillingScope, url: URL) {
  const params = url.searchParams;
  const status = params.get("status") || "all";
  if (!Object.hasOwn(statusFilters, status)) throw invalid("Choose a listed invoice status.");
  const before = params.get("before");
  const cursor = before === null ? null : positiveId(before);
  const { query, args } = invoices(scope);
  const due = day();
  const policy = billingPolicy(scope.customer);
  if (policy !== "invoice" && status === "follow-ups") throw missing();
  const summaryOnly = params.get("summary") === "1";
  const unbilledScope = UNBILLED_ORDERS + " AND c.id=?" + (scope.location ? ` AND ${orderLocation("o")}=?` : "");
  const unbilledArgs = scope.location ? [scope.customer.id, scope.location.id] : [scope.customer.id];
  const [totals, page, unbilled, count, account, followUps] = await Promise.all([
    env.DB.prepare(`${query} SELECT COALESCE(SUM(balancePence) FILTER (WHERE visibility IN ('account','branch')),0) AS balancePence,
      COALESCE(SUM(balancePence) FILTER (WHERE visibility IN ('account','branch') AND dueDate<?),0) AS overduePence,
      COUNT(*) FILTER (WHERE visibility IN ('account','branch')) AS invoiceCount,
      COUNT(*) FILTER (WHERE visibility IN ('account','branch') AND balancePence IS NULL) AS unconfirmed,
      COUNT(*) FILTER (WHERE visibility='shared') AS sharedCount FROM scoped`).bind(...args, due).first<Balance>(),
    summaryOnly ? {results:[]} : env.DB.prepare(`${query} SELECT * FROM scoped WHERE ${cursor === null ? "" : "id<? AND "}${statusFilters[status as LedgerStatus]} ORDER BY id DESC LIMIT ?`)
      .bind(...args, ...(cursor === null ? [] : [cursor]), ...(status === "overdue" ? [due] : []), PAGE + 1).all<Invoice>(),
    summaryOnly ? {results:[]} : env.DB.prepare(`SELECT o.id,json_extract(o.data,'$.reference') AS reference,${DISPATCHED} AS dispatchedAt,
      ${orderLocation("o")} AS branch,
      CASE WHEN json_extract(o.data,'$.tab') IS NOT NULL OR json_extract(o.data,'$.tabClearedId') IS NOT NULL THEN 1 ELSE 0 END AS tab
      ${unbilledScope} ORDER BY dispatchedAt DESC,o.id LIMIT 15`).bind(...unbilledArgs).all<Unbilled>(),
    summaryOnly ? null : env.DB.prepare("SELECT COUNT(*) AS n " + unbilledScope).bind(...unbilledArgs).first<{ n: number }>(),
    policy === "invoice" ? accountDetails(env, scope.customer.id) : null,
    policy !== "invoice" ? { results: [] } : env.DB.prepare(`${query}
      SELECT id,number,json_extract(h.collection_case,'$.kind') AS kind,json_extract(h.collection_case,'$.reviewOn') AS reviewOn,
        json_extract(h.collection_case,'$.owner') AS owner
      FROM scoped JOIN wholesale_invoice_reminder_holds h ON h.invoice_id=scoped.id
      WHERE visibility IN ('account','branch') AND h.collection_case IS NOT NULL ORDER BY reviewOn,id LIMIT 4`)
      .bind(...args).all(),
  ]);
  const rows = page.results.slice(0, PAGE);
  const diary = appLinks(url, env.ROTA_HOST, env.ADMIN_HOST, env.PREVIEW_HOST, env.LEGACY_PREVIEW_HOST).diary;
  return {
    scope: { branch: branchId(scope), label: scope.location?.name || "Whole account" },
    policy,
    billing: account && { schedule: account.schedule, recipient: account.recipient, recipientKind: account.recipientKind },
    balance: totals,
    ...(followUps.results.length ? { followUps: followUps.results.slice(0, 3), moreFollowUps: followUps.results.length > 3 } : {}),
    invoices: rows.map(item => ({
      ...item,
      overdue: !!item.dueDate && item.dueDate < due && (item.balancePence || 0) > 0,
      canReviewReminder: policy === "invoice" && item.source === "QuickBooks" && !item.voided && !item.cancellationReview &&
        (item.balancePence === null || (!!item.dueDate && item.dueDate < due && item.balancePence > 0)),
    })),
    next: page.results.length > PAGE ? String(rows.at(-1)!.id) : null,
    unbilled: { count: count?.n || 0, orders: unbilled.results.map(order => ({ ...order,
      href: /^WS-[A-F0-9]{32}$/.test(order.id) ? diary + "orders#" + order.id : null,
    })) },
  };
}

async function billingAccount(req: Request, env: Env, scope: BillingScope, path: string, user: User) {
  const response = await handleBillingAccounts(req, env, `accounts/${scope.customer.id}/${path}`, user);
  if (!response) throw missing();
  return response;
}

async function branchStatement(req: Request, env: Env, scope: BillingScope, pdf: boolean, user: User) {
  const branch = scope.location!;
  const { query, args } = invoices(scope);
  const [canonical, allowed] = await Promise.all([
    billingAccount(req, env, scope, "statement", user),
    env.DB.prepare(`${query} SELECT id FROM scoped WHERE visibility='branch'
      AND (cancellationReview OR balancePence IS NULL OR balancePence>0 OR invoiceDate>=substr(?,1,7)||'-01')`).bind(...args, day()).all<{ id: number }>(),
  ]);
  const reviewed = await canonical.json<AccountStatement & { downloadToken: string }>();
  const selected = new Set(allowed.results.map(row => row.id));
  const lines = reviewed.lines.filter(line => selected.has(line.id));
  const value: AccountStatement = {
    business: reviewed.business + " · " + branch.name,
    address: reviewed.address, postcode: reviewed.postcode, recipient: reviewed.recipient, seller: reviewed.seller,
    periodStart: reviewed.periodStart, asAt: reviewed.asAt,
    balancePence: lines.reduce((sum, line) => sum + (line.cancellationReview ? 0 : line.balancePence ?? 0), 0),
    unconfirmed: lines.filter(line => line.balancePence === null || line.cancellationReview).length, lines,
  };
  const incomingReceipt = await incomingAccountReceipt(env, scope.customer.id, lines.filter(line => !line.cancellationReview && (line.balancePence || 0) > 0));
  const fingerprint = await digest(JSON.stringify({ ...value, asAt: 0, incomingReceipt }));
  if (pdf) {
    const token = new URL(req.url).searchParams.get("review");
    const proof = token && token.length <= 1200 ? await readToken(env, STATEMENT_SCOPE, token) : null;
    if (!proof || proof.by !== user.id || proof.account !== scope.customer.id || proof.branch !== branch.id || proof.fingerprint !== fingerprint) throw stale();
    return accountStatementPdf({ ...value, asAt: proof.at }, { branch: true, incomingPayment: !!incomingReceipt });
  }
  const downloadToken = await signToken(env, STATEMENT_SCOPE,
    { account: scope.customer.id, branch: branch.id, by: user.id, at: value.asAt, fingerprint });
  return json({ ...value, downloadToken, ...(incomingReceipt ? { incomingReceipt } : {}) });
}

export async function handleAccountBilling(req: Request, env: Env, account: AccountScope, path: string, actor: Actor, _ctx?: ExecutionContext): Promise<Response> {
  await requireCrmFeatures(env, "account.ledger", "customers", "sources.wholesale");
  const url = new URL(req.url);
  if (req.method !== "GET" && req.headers.get("origin") !== url.origin) {
    throw new ApiError(403, "bad_origin", "Make billing changes from the Admin site.");
  }
  const scope = requestScope(account, url.searchParams);
  const user: User = { ...actor, role: "admin" };
  if (path === "history" && req.method === "GET") {
    if (scope.location) throw missing();
    return json(await readCustomerQuickBooksHistory(env, scope.customer.id, url.searchParams));
  }
  if (path === "" && req.method === "GET") return json(await ledger(env, scope, url));
  if ((path === "statement" || path === "statement/pdf") && req.method === "GET") {
    return scope.location ? branchStatement(req, env, scope, path === "statement/pdf", user) : billingAccount(req, env, scope, path, user);
  }
  if (path === "schedule" && req.method === "PUT") {
    if (scope.location) throw invalid("Switch to Whole account to change the billing schedule.");
    return billingAccount(req, env, scope, path, user);
  }
  const invoice = /^invoices\/(\d+)\/(pdf|reminders(?:\/(?:preview|send|hold|confirm|follow-up))?)$/.exec(path);
  if (invoice) {
    const id = positiveId(invoice[1]);
    const { query, args } = invoices(scope, id);
    const owned = await env.DB.prepare(`${query} SELECT id FROM scoped WHERE visibility IN ('account','branch')`).bind(...args).first();
    if (!owned) throw missing();
    const task = invoice[2];
    const canonicalPath = "invoices/" + id + "/" + task;
    if (task === "pdf" && req.method === "GET") {
      const invoiceUrl = new URL(req.url);
      invoiceUrl.searchParams.delete("branch");
      const pdf = await handleInvoiceAdmin(new Request(invoiceUrl, req), env, canonicalPath, actor.name);
      if (pdf) return pdf;
    }
    if (task.startsWith("reminders") && billingPolicy(scope.customer) === "invoice") {
      const response = await handleInvoiceReminders(req, env, canonicalPath, user);
      if (response) return response;
    }
  }
  throw missing();
}
