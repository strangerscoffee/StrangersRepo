import { CANCELLATION_REVIEW_SQL } from "../invoiceCancellation";
import { audit } from "../audit";
import { readToken, signToken, type User } from "../auth";
import { crmFeatureSQL } from "../crmFeatures";
import { ApiError, type Env, invalid, json, readJson } from "../http";
import { chosenBilling } from "./billingAddress";
import { digest } from "../quickbooks/crypto";
import { incomingAccountReceipt } from "../quickbooks/incomingInvoiceReceipt";
import { LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, PAYMENT_DUE_SQL, UNCONFIRMED_BALANCE_SQL } from "../quickbooks/observations";
import { paymentTermsFor, type Customer, type WholesaleUser } from "../wholesaleAccounts";
import { accountStatementPdf } from "../wholesaleInvoicePdf";
import { get, object, text, version } from "../wholesaleStore";
import { tidyPostalAddress } from "../wholesaleCustomers";
import { accountsEmail, day, DISPATCHED, month, UNBILLED_ORDERS } from "./billingData";

type Schedule = { cadence: "dispatch" | "monthly"; version: number };
export interface StatementLine {
  id: number; number: string; invoiceDate: string; dueDate: string | null; totalPence: number; balancePence: number | null;
  appliedPence: number | null; source: "QuickBooks" | "Strangers"; checkedAt: number | null; voided: number; orderId: string; cancellationReview?: number;
}
export interface AccountStatement {
  business: string; address: string; postcode: string; recipient: string; seller: string; asAt: number;
  periodStart: string; balancePence: number; unconfirmed: number; lines: StatementLine[];
}
// An unconfirmed QuickBooks observation may still contain amounts and dates.
// A buyer can only see the original invoice values in that case.
const selectLedger = (buyer: boolean) => `SELECT i.seq AS id,i.invoice_number AS number,i.order_id AS orderId,json_extract(i.data,'$.invoiceDate') AS invoiceDate,
  ${buyer ? `CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN json_extract(i.data,'$.dueDate') ELSE ${PAYMENT_DUE_SQL} END` : PAYMENT_DUE_SQL} AS dueDate,
  CASE ${buyer ? `WHEN ${UNCONFIRMED_BALANCE_SQL} THEN json_extract(i.data,'$.totals.grossPence')` : ""}
    WHEN o.status='voided' THEN 0
    WHEN e.id IS NOT NULL AND o.paid_pence IS NOT NULL AND o.outstanding_pence IS NOT NULL THEN o.paid_pence+o.outstanding_pence
    ELSE COALESCE(json_extract(i.data,'$.totals.grossPence'),0) END AS totalPence,
  CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN NULL ELSE ${OUTSTANDING_BALANCE_SQL} END AS balancePence,
  CASE WHEN e.id IS NULL THEN 'Strangers' ELSE 'QuickBooks' END AS source,
  o.observed_at AS checkedAt,CASE WHEN o.status='voided' THEN 1 ELSE 0 END AS voided,
  ${CANCELLATION_REVIEW_SQL} AS cancellationReview
  FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}`;
async function ledger(env: Env, customerId: string, statement?: { periodStart: string; buyer: boolean }) {
  const scope = statement ? `AND (${UNCONFIRMED_BALANCE_SQL} OR ${OUTSTANDING_BALANCE_SQL}>0 OR json_extract(i.data,'$.invoiceDate')>=? OR ${CANCELLATION_REVIEW_SQL})` : "";
  const { results } = await env.DB.prepare(selectLedger(!!statement?.buyer) + " WHERE i.customer_id=? " + scope + " ORDER BY i.seq DESC" + (statement ? "" : " LIMIT 30"))
    .bind(customerId, ...(statement ? [statement.periodStart] : [])).all<Omit<StatementLine, "appliedPence">>();
  return results.map(line => ({ ...line, appliedPence: line.balancePence === null ? null : line.totalPence - line.balancePence }));
}
async function customerAccount(env: Env, id: string) {
  const customer = await get<Customer>(env, "customer", id);
  if (!customer || customer.hidePrices || customer.noInvoice) throw new ApiError(404, "not_found", "Billing account not found.");
  return customer;
}
export async function accountDetails(env: Env, id: string) {
  const customer = await customerAccount(env, id);
  const [address, cadence] = await Promise.all([
    chosenBilling(env, id, customer),
    env.DB.prepare("SELECT cadence,version FROM wholesale_invoice_accounts WHERE customer_id=?").bind(id).first<Schedule>(),
  ]);
  return { id, business: customer.business, contact: customer.contact, recipient: accountsEmail(customer),
    recipientKind: customer.accountsEmail ? "Accounts email" : "Order email", terms: paymentTermsFor(customer),
    address: address?.address || tidyPostalAddress(customer.address || ""), postcode: address?.postcode || customer.postcode || "",
    confirmed: !!address, addressSource: address?.source ?? "main", schedule: cadence || { cadence: "dispatch", version: 0 } satisfies Schedule };
}

const billable = "c.kind='customer' AND COALESCE(json_extract(c.data,'$.hidePrices'),0)=0 AND COALESCE(json_extract(c.data,'$.noInvoice'),0)=0";
const directoryProfile = (mode = "") => `SELECT 1 FROM crm_sources s JOIN crm_profiles p
  ON p.source=s.id AND p.generation=s.active_generation WHERE s.id='wholesale' AND p.external_id=c.id${mode}`;
// Match the CRM directory: the access feature admits live businesses before sync,
// including those without portal sign-ins.
const canOpenCrm = () => `(${crmFeatureSQL("account.ledger")} AND length(c.id) BETWEEN 1 AND 100
  AND c.id NOT GLOB '*[^A-Za-z0-9_-]*' AND (EXISTS(${directoryProfile(" AND s.mode='live'")})
    OR (${crmFeatureSQL("account.access")} AND NOT EXISTS(${directoryProfile()}))))`;

async function accounts(req: Request, env: Env) {
  const params = new URL(req.url).searchParams, q = text(params.get("q") || "", "search", 120).toLowerCase();
  const after = text(params.get("after") || "", "next page", 400);
  const workspace = params.get("workspace") === "1";
  const includeDirectory = workspace && params.get("includeDirectory") === "1";
  const page = env.DB.prepare(`SELECT c.id,json_extract(c.data,'$.business') AS business,
    COALESCE(a.cadence,'dispatch') AS cadence,lower(COALESCE(json_extract(c.data,'$.business'),''))||'|'||c.id AS cursor
    FROM wholesale_preview c LEFT JOIN wholesale_invoice_accounts a ON a.customer_id=c.id
    WHERE ${billable} ${workspace && !includeDirectory ? `AND NOT ${canOpenCrm()}` : ""}
      AND (instr(lower(COALESCE(json_extract(c.data,'$.business'),'')||' '||COALESCE(json_extract(c.data,'$.accountsEmail'),'')||' '||
        COALESCE(json_extract(c.data,'$.email'),'')||' '||COALESCE(json_extract(c.data,'$.postcode'),'')),?)>0 OR ?='')
      AND (lower(COALESCE(json_extract(c.data,'$.business'),''))||'|'||c.id)>?
    ORDER BY cursor LIMIT 41`).bind(q, q, after);
  type Entry = { id: string; business: string; cadence: Schedule["cadence"]; cursor: string };
  const [list, metadata] = workspace ? await env.DB.batch([
    page, env.DB.prepare(`SELECT ${crmFeatureSQL("account.ledger")} AS customerDirectory,
      EXISTS (SELECT 1 FROM wholesale_preview c WHERE ${billable} AND NOT ${canOpenCrm()}) AS legacyAccounts`),
  ]) : [await page.all<Entry>()];
  const results = list.results as Entry[];
  const rows = results.slice(0, 40);
  const options = metadata?.results[0] as { customerDirectory: number; legacyAccounts: number } | undefined;
  interface Balance { id: string; balancePence: number; overduePence: number; openCount: number; paidCount: number; unconfirmed: number }
  const balances = new Map<string, Balance>();
  const unbilled = new Map<string, number>();
  if (includeDirectory && rows.length) {
    const ids = JSON.stringify(rows.map(entry => entry.id));
    const [balanceRows, unbilledRows] = await env.DB.batch([
      env.DB.prepare(`SELECT i.customer_id AS id,COALESCE(SUM(${OUTSTANDING_BALANCE_SQL}),0) AS balancePence,
        COALESCE(SUM(${OUTSTANDING_BALANCE_SQL}) FILTER(WHERE ${PAYMENT_DUE_SQL}<?),0) AS overduePence,
        COUNT(*) FILTER(WHERE ${OUTSTANDING_BALANCE_SQL}>0) AS openCount,
        COUNT(*) FILTER(WHERE (e.id IS NULL AND i.paid=1) OR o.status='paid') AS paidCount,
        COUNT(*) FILTER(WHERE ${UNCONFIRMED_BALANCE_SQL}) AS unconfirmed
        FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
        WHERE i.customer_id IN (SELECT value FROM json_each(?)) GROUP BY i.customer_id`).bind(day(), ids),
      env.DB.prepare(`SELECT c.id, COUNT(*) AS count ${UNBILLED_ORDERS}
        AND c.id IN (SELECT value FROM json_each(?)) GROUP BY c.id`).bind(ids),
    ]);
    for (const row of balanceRows.results as unknown as Balance[]) balances.set(row.id, row);
    for (const row of unbilledRows.results as { id: string; count: number }[]) unbilled.set(row.id, row.count);
  }
  return { accounts: rows.map(({ cursor, ...item }) => includeDirectory ? {
    ...item, balancePence: 0, overduePence: 0, openCount: 0, paidCount: 0, unconfirmed: 0,
    ...balances.get(item.id), unbilled: unbilled.get(item.id) || 0,
  } : item), next: results.length > 40 ? rows.at(-1)!.cursor : null,
    ...(options ? { customerDirectory: !!options.customerDirectory, legacyAccounts: !!options.legacyAccounts } : {}),
    ...(includeDirectory ? { includeDirectory: true } : {}),
  };
}

async function accountView(env: Env, id: string) {
  const account = await accountDetails(env, id);
  const [invoices, orders, orderCount, exception, balance] = await Promise.all([
    ledger(env, id),
    env.DB.prepare(`SELECT o.id AS id,${DISPATCHED} AS dispatchedAt,json_extract(o.data,'$.reference') AS reference,
      CASE WHEN json_extract(o.data,'$.tab') IS NOT NULL OR json_extract(o.data,'$.tabClearedId') IS NOT NULL THEN 1 ELSE 0 END AS tab
      ${UNBILLED_ORDERS} AND c.id=? ORDER BY dispatchedAt DESC,o.id LIMIT 15`).bind(id).all(),
    env.DB.prepare("SELECT COUNT(*) AS count " + UNBILLED_ORDERS + " AND c.id=?").bind(id).first<{ count: number }>(),
    env.DB.prepare(`SELECT i.seq AS id,i.invoice_number AS number,o.invoice_issue AS reason FROM wholesale_invoices i
      ${LIVE_ACCOUNTING_JOIN} WHERE i.customer_id=? AND o.invoice_issue IN
        ('The QuickBooks billing address differs from the issued invoice.','The QuickBooks billing postcode differs from the issued invoice.')
      ORDER BY i.seq DESC LIMIT 1`).bind(id).first(),
    env.DB.prepare(`SELECT COALESCE(SUM(${OUTSTANDING_BALANCE_SQL}),0) AS balancePence,
      COALESCE(SUM(CASE WHEN ${PAYMENT_DUE_SQL}<? THEN ${OUTSTANDING_BALANCE_SQL} ELSE 0 END),0) AS overduePence,
      COUNT(*) FILTER(WHERE ${UNCONFIRMED_BALANCE_SQL}) AS unconfirmed, COUNT(*) AS invoiceCount
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} WHERE i.customer_id=?`).bind(day(), id).first(),
  ]);
  return { ...account, invoices, orders: orders.results, unbilled: orderCount?.count || 0, exception, balance };
}

async function statement(env: Env, id: string, buyer = false): Promise<AccountStatement> {
  const asAt = Date.now(), periodStart = month() + "-01";
  const [account, lines, config] = await Promise.all([
    // The current billing override, QuickBooks address and delivery recipient are internal settings.
    buyer ? customerAccount(env, id).then(({ business }) => ({ business, address: "", postcode: "", recipient: "" }))
      : accountDetails(env, id),
    ledger(env, id, { periodStart, buyer }),
    env.DB.prepare(`SELECT json_extract(data,'$.seller.legalName') AS seller, json_extract(data,'$.confirmed') AS confirmed
      FROM wholesale_invoice_settings WHERE id=1`).first<{ seller: string; confirmed: number }>(),
  ]);
  return {
    business: account.business, address: account.address, postcode: account.postcode, recipient: account.recipient,
    seller: (buyer && !config?.confirmed ? "" : config?.seller) || "Strangers Coffee Company", asAt, periodStart,
    balancePence: lines.reduce((sum, line) => sum + (line.cancellationReview ? 0 : line.balancePence ?? 0), 0),
    unconfirmed: lines.filter(line => line.cancellationReview || line.balancePence === null).length, lines,
  };
}

/** A fresh copy for the signed-in business only, without Admin review links or receipt identifiers. */
export async function customerStatementPdf(env: Env, user: WholesaleUser) {
  const saved = await statement(env, user.customerId, true);
  const incoming = await incomingAccountReceipt(env, user.customerId, saved.lines.filter(line => !line.cancellationReview && (line.balancePence || 0) > 0));
  return accountStatementPdf(saved, { incomingPayment: !!incoming });
}

export async function handleBillingAccounts(req: Request, env: Env, route: string, user: User): Promise<Response | null> {
  if (route === "accounts" && req.method === "GET") return json(await accounts(req, env));
  const match = /^accounts\/([A-Za-z0-9_-]{1,100})(?:\/(schedule|statement)(\/pdf)?)?$/.exec(route);
  if (!match) return null;
  const [, id, screen, pdf] = match;
  if (!screen && req.method === "GET") {
    if (new URL(req.url).searchParams.get("workspace") === "1") {
      const handoff = await env.DB.prepare(`SELECT ${canOpenCrm()} AS crmBilling FROM wholesale_preview c WHERE ${billable} AND c.id=?`)
        .bind(id).first<{ crmBilling: number }>();
      if (handoff?.crmBilling) return json({ id, crmBilling: true });
    }
    return json(await accountView(env, id));
  }
  if (screen === "statement" && req.method === "GET") {
    const saved = await statement(env, id);
    const incomingReceipt = await incomingAccountReceipt(env, id, saved.lines.filter(line => !line.cancellationReview && (line.balancePence || 0) > 0));
    const fingerprint = await digest(JSON.stringify({ ...saved, asAt: 0, incomingReceipt }));
    const purpose = "wholesale-statement:";
    if (pdf) {
      const review = await readToken(env, purpose, new URL(req.url).searchParams.get("review"));
      if (!review || review.account !== id || review.by !== user.id || review.fingerprint !== fingerprint) {
        throw new ApiError(409, "statement_changed", "Open the current account statement before downloading its PDF.");
      }
      return accountStatementPdf({ ...saved, asAt: review.at }, { incomingPayment: !!incomingReceipt });
    }
    const downloadToken = await signToken(env, purpose, { account: id, by: user.id, at: saved.asAt, fingerprint });
    return json({ ...saved, downloadToken, ...(incomingReceipt ? { incomingReceipt } : {}) });
  }
  if (screen === "schedule" && !pdf && req.method === "PUT") {
    await customerAccount(env, id);
    const body = object(await readJson(req, 1024)), expected = version(body.ifVersion), at = Date.now();
    if (body.cadence !== "dispatch" && body.cadence !== "monthly") throw invalid("Choose when to invoice this account.");
    const saved = await env.DB.prepare(`INSERT INTO wholesale_invoice_accounts(customer_id,cadence,version,updated_at,updated_by)
      SELECT ?,?,1,?,? WHERE COALESCE((SELECT version FROM wholesale_invoice_accounts WHERE customer_id=?),0)=?
        AND EXISTS(SELECT 1 FROM users WHERE id=? AND active=1 AND role='admin')
      ON CONFLICT(customer_id) DO UPDATE SET cadence=excluded.cadence,version=version+1,
        updated_at=excluded.updated_at,updated_by=excluded.updated_by WHERE version=? RETURNING cadence,version`)
      .bind(id, body.cadence, at, user.name, id, expected, user.id, expected).first<Schedule>();
    if (!saved) throw new ApiError(409, "conflict", "The billing schedule changed. Reload the account.");
    await audit(env, "wholesale_invoice_schedule", user.name, "Set " + (saved.cadence === "monthly" ? "monthly" : "on-dispatch") + " invoicing for billing account " + id + ".");
    return json(saved);
  }
  return null;
}
