import { CANCELLATION_REASON, CANCELLATION_REVIEW_SQL } from "../invoiceCancellation";
import { audit } from "../audit";
import type { User } from "../auth";
import { ApiError, type Env, invalid, json, readJson } from "../http";
import {
  accountingSummary, INVOICE_REVIEW_SQL, INVOICE_WORK_REVIEW_SQL, LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, PAYMENT_DUE_SQL, POSTING_REVIEW_SQL, UNCONFIRMED_BALANCE_SQL,
} from "../quickbooks/observations";
import { numberConflictMessage, type ExportOperation } from "../quickbooks/operationTypes";
import { originalRetryCompany, recoveryDTO, recoveryPending } from "../quickbooks/recoveryState";
import { digest } from "../quickbooks/crypto";
import { object, text } from "../wholesaleStore";
import { wholesaleOrderTotalSql } from "../wholesale/orderAmounts";
import type { InvoiceDocument } from "../wholesaleInvoices";
import { day, DISPATCHED, midnight, month, OUTSIDE_TAB, periodOf, UNBILLED_ORDERS } from "./billingData";

const searchInvoices = `(instr(lower(i.invoice_number),?)>0 OR instr(lower(json_extract(i.data,'$.billTo.name')),?)>0
  OR instr(lower(json_extract(i.data,'$.orderReference')),?)>0 OR instr(lower(i.order_id),?)>0 OR instr(lower(i.payment_reference),?)>0)`;
const matches = (q: string, count: number) => q ? Array<string>(count).fill(q) : [];
const issuedOn = "json_extract(i.data,'$.invoiceDate')";
const checklist = ["dispatches", "monthly", "posting", "verification", "overdue"];
const revisions = (counts: object, due: object, unbilled: object, exceptions: unknown[]) =>
  digest(JSON.stringify([counts, due, unbilled, exceptions]));

async function reviewQueue(env: Env, before?: string, separatePostingRecovery = false, q = "") {
  const { results } = await env.DB.prepare(`SELECT i.seq AS id,i.invoice_number AS number,json_extract(i.data,'$.billTo.name') AS business,
      ${issuedOn} AS invoiceDate,e.id AS exportId,o.observed_at AS checkedAt,
      CASE WHEN i.paid=1 THEN 0 WHEN i.payment_version>0 THEN json_extract(i.data,'$.totals.grossPence') END AS savedBalancePence,
      CASE WHEN o.status<>'review' THEN o.outstanding_pence END AS latestBalancePence,
      COALESCE(CASE WHEN ${CANCELLATION_REVIEW_SQL} THEN '${CANCELLATION_REASON}' END,
        NULLIF(o.invoice_issue,''),NULLIF(o.reason,''),
        (SELECT NULLIF(p.last_error,'') FROM quickbooks_exports p WHERE p.invoice_id=i.seq AND p.state='review' ORDER BY p.id DESC LIMIT 1),
        'QuickBooks balance needs a check') AS reason
    FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} WHERE ${INVOICE_REVIEW_SQL}
      ${separatePostingRecovery ? `AND NOT ${POSTING_REVIEW_SQL}` : ""}
      ${before ? "AND " + issuedOn + "<?" : ""} ${q ? `AND ${searchInvoices}` : ""} ORDER BY i.seq DESC LIMIT 8`)
    .bind(...(before ? [before] : []), ...matches(q, 5)).all();
  return results;
}

async function postingRecovery(env: Env, after: number | null, now: number, q: string, focus: number | null) {
  type RecoveryRow = ExportOperation & { number: string; data: string; paid: number; retry_company: number };
  const selection = `SELECT p.*,i.invoice_number AS number,i.data,i.paid,${originalRetryCompany('p')} AS retry_company
    FROM quickbooks_exports p JOIN wholesale_invoices i ON i.seq=p.invoice_id`;
  const [pending, resolved] = await Promise.all([
    env.DB.prepare(`${selection} WHERE ${recoveryPending('p')} ${after ? "AND p.id<?" : ""} ${q ? `AND ${searchInvoices}` : ""}
      ORDER BY ${focus ? "(p.id=?) DESC," : ""} p.id DESC LIMIT 9`)
      .bind(...(after ? [after] : []), ...matches(q, 5), ...(focus ? [focus] : [])).all<RecoveryRow>(),
    env.DB.prepare(`${selection} WHERE p.environment='production' AND p.state='linked' AND p.recovery_resolved_at>0 AND p.recovery_resolved_at>=?
      ${q ? `AND ${searchInvoices}` : ""} ORDER BY p.recovery_resolved_at DESC,p.id DESC LIMIT 8`).bind(now, ...matches(q, 5)).all<RecoveryRow>(),
  ]);
  const item = (row: RecoveryRow) => {
    const invoice = JSON.parse(row.data) as InvoiceDocument;
    return { id: row.invoice_id, number: row.number, business: invoice.billTo.name, reason: row.last_error,
      recovery: recoveryDTO(row, invoice, !!row.paid, !!row.retry_company) };
  };
  return { issues: pending.results.slice(0,8).map(item), resolved: resolved.results.map(item),
    next: pending.results.length > 8 ? String(pending.results[7].id) : null };
}

// The invoice summary already counts accounting and recovery issues. A hold can
// also predate issuance, so start with the job and exclude any existing review.
async function heldInvoices(env: Env, q: string) {
  type Held = { source: string; business: string; invoiceId: number | null; invoiceNumber: string | null;
    orderReference: string | null; reason: string };
  const { results } = await env.DB.prepare(`WITH held AS (
      SELECT a.source, a.updated_at, a.reason, i.seq AS invoiceId, i.invoice_number AS invoiceNumber,
        (${PAYMENT_DUE_SQL}<?1 AND ${OUTSTANDING_BALANCE_SQL}>0) AS overdue,
        i.order_id AS orderId, json_extract(i.data,'$.billTo.name') AS billTo,
        COALESCE(NULLIF(a.business,''),json_extract(i.data,'$.billTo.name'),json_extract(ord.data,'$.business'),'') AS business,
        COALESCE(NULLIF(json_extract(i.data,'$.orderReference'),''),NULLIF(json_extract(ord.data,'$.reference'),''),
          i.order_id,CASE WHEN substr(a.source,1,6)='order:' THEN substr(a.source,7) END) AS orderReference
      FROM wholesale_auto_invoices a
      LEFT JOIN wholesale_invoices i ON i.seq=a.invoice_id
      ${LIVE_ACCOUNTING_JOIN}
      LEFT JOIN wholesale_preview ord ON ord.kind='order' AND substr(a.source,1,6)='order:' AND ord.id=substr(a.source,7)
      WHERE a.state='held' AND (i.seq IS NULL OR NOT ${INVOICE_WORK_REVIEW_SQL})
    ), page AS (
      SELECT source, business, invoiceId, invoiceNumber, orderReference, reason, overdue, updated_at, COUNT(*) OVER() AS matches
      FROM held
      ${q ? `WHERE instr(lower(business),?2)>0 OR instr(lower(billTo),?2)>0 OR instr(lower(invoiceNumber),?2)>0
        OR instr(lower(orderReference),?2)>0 OR instr(lower(orderId),?2)>0 OR instr(lower(source),?2)>0 OR instr(lower(reason),?2)>0` : ""}
      ORDER BY updated_at DESC, source LIMIT 8
    )
    SELECT totals.*, page.* FROM (SELECT COUNT(*) AS count, COUNT(*) FILTER (WHERE overdue) AS overdueCount FROM held) totals
    LEFT JOIN page ON 1 ORDER BY page.updated_at DESC, page.source`)
    .bind(day(), ...matches(q, 1)).all<{ count: number; overdue: number | null; overdueCount: number; matches: number | null; updated_at: number | null } & Held>();
  return { count: results[0].count, overdueCount: results[0].overdueCount, matches: results[0].matches ?? 0,
    items: results.filter(row => row.source).map(({ source, business, invoiceId, invoiceNumber, orderReference, reason, overdue }) =>
      ({ source, business, invoiceId, invoiceNumber, orderReference, ...(overdue ? { overdue: true } : {}), reason: numberConflictMessage(reason) })) };
}

// A held order belongs in the review queue until its automatic invoice can proceed.
const readyForToday = `${UNBILLED_ORDERS} AND ${OUTSIDE_TAB} AND NOT EXISTS (
  SELECT 1 FROM wholesale_auto_invoices h WHERE h.source='order:' || o.id AND h.state='held')`;

export async function todayWorkspace(env: Env, recoveryAfter: number | null = null, search = "", focusRecovery: number | null = null) {
  const period = periodOf(month());
  const q = search.trim().toLowerCase();
  const [summary, issues, dues, dispatches, recovery, ready, confirmation, held] = await Promise.all([
    accountingSummary(env, undefined, true),
    reviewQueue(env, undefined, true, q),
    env.DB.prepare(`SELECT i.seq AS id,i.invoice_number AS number,json_extract(i.data,'$.billTo.name') AS business,
        ${PAYMENT_DUE_SQL} AS due,${OUTSTANDING_BALANCE_SQL} AS balancePence,CASE WHEN e.id IS NULL THEN 0 ELSE 1 END AS linked
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
      WHERE ${PAYMENT_DUE_SQL}<? AND ${OUTSTANDING_BALANCE_SQL}>0 ${q ? `AND ${searchInvoices}` : ""}
      ORDER BY due,i.seq LIMIT 5`).bind(day(), ...matches(q, 5)).all(),
    env.DB.prepare(`SELECT COUNT(*) AS count ${readyForToday} AND ${DISPATCHED}>=? AND ${DISPATCHED}<? AND COALESCE(a.cadence,'dispatch')='dispatch'`)
      .bind(period.from, period.until).first<{ count: number }>(),
    postingRecovery(env, recoveryAfter, midnight(day()), q, focusRecovery),
    env.DB.prepare(`SELECT o.id,c.id AS customerId,COALESCE(json_extract(c.data,'$.business'),json_extract(o.data,'$.business')) AS business,
      json_extract(o.data,'$.reference') AS reference,${wholesaleOrderTotalSql("o.data")} AS totalPence,
      ${DISPATCHED} AS dispatchedAt,COALESCE(a.cadence,'dispatch') AS cadence
      ${readyForToday} AND ${DISPATCHED}>0 AND ${DISPATCHED}<?
      AND (COALESCE(a.cadence,'dispatch')='dispatch' OR ${DISPATCHED}<?)
      ${q ? `AND (instr(lower(o.id),?)>0 OR instr(lower(json_extract(o.data,'$.reference')),?)>0 OR instr(lower(json_extract(c.data,'$.business')),?)>0)` : ""}
      ORDER BY ${DISPATCHED},o.id LIMIT 8`).bind(period.until, period.from, ...matches(q, 3)).all(),
    env.DB.prepare(`SELECT MAX(o.observed_at) AS lastConfirmedAt FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
      WHERE o.status<>'review' AND o.outstanding_pence IS NOT NULL`).first<{ lastConfirmedAt: number | null }>(),
    heldInvoices(env, q),
  ]);
  return { summary, held, issues: [...recovery.issues, ...issues], resolved: recovery.resolved, recoveryNext: recovery.next,
    overdue: dues.results, dispatched: dispatches?.count || 0, ready: ready.results, lastConfirmedAt: confirmation?.lastConfirmedAt || null };
}

const emptyTotals = {
  issued: 0, issuedPence: 0, posted: 0, postedPence: 0, awaiting: 0, appliedPence: 0, unconfirmed: 0, adjustments: 0,
};
const emptyDue = { outstandingPence: 0, overduePence: 0, overdue: 0, age30: 0, age60: 0, ageOlder: 0 };
const emptyOrders = { unbilled: 0, tabs: 0, monthly: 0, accruing: 0 };

async function reviewMonth(env: Env, period: ReturnType<typeof periodOf>) {
  const today = day();
  const [totals, due, unbilled, issues, accounts] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS issued,COALESCE(SUM(json_extract(i.data,'$.totals.grossPence')),0) AS issuedPence,
      COUNT(e.id) AS posted,COUNT(*) FILTER(WHERE e.id IS NULL) AS awaiting,
      COALESCE(SUM(CASE WHEN e.id IS NOT NULL AND NOT ${UNCONFIRMED_BALANCE_SQL} AND o.status<>'voided' THEN o.paid_pence+o.outstanding_pence ELSE 0 END),0) AS postedPence,
      COALESCE(SUM(CASE WHEN e.id IS NOT NULL AND NOT ${UNCONFIRMED_BALANCE_SQL} THEN o.paid_pence ELSE 0 END),0) AS appliedPence,
      COUNT(*) FILTER(WHERE ${UNCONFIRMED_BALANCE_SQL}) AS unconfirmed,
      COUNT(*) FILTER(WHERE ${INVOICE_REVIEW_SQL}) AS adjustments
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} WHERE ${issuedOn}>=? AND ${issuedOn}<?`).bind(period.start, period.next).first<typeof emptyTotals>(),
    env.DB.prepare(`WITH amounts AS (SELECT ${OUTSTANDING_BALANCE_SQL} AS balance,
      julianday(?1)-julianday(${PAYMENT_DUE_SQL}) AS days FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} WHERE ${issuedOn}<?2)
      SELECT COALESCE(SUM(balance),0) AS outstandingPence,COALESCE(SUM(balance) FILTER(WHERE days>0),0) AS overduePence,
        COUNT(*) FILTER(WHERE balance>0 AND days>0) AS overdue,
        COALESCE(SUM(balance) FILTER(WHERE days BETWEEN 1 AND 30),0) AS age30,
        COALESCE(SUM(balance) FILTER(WHERE days BETWEEN 31 AND 60),0) AS age60,
        COALESCE(SUM(balance) FILTER(WHERE days>60),0) AS ageOlder FROM amounts`).bind(today, period.next).first<typeof emptyDue>(),
    env.DB.prepare(`SELECT COUNT(*) AS unbilled,COUNT(*) FILTER(WHERE NOT (${OUTSIDE_TAB})) AS tabs,
      COUNT(DISTINCT c.id) FILTER(WHERE a.cadence='monthly' AND ${OUTSIDE_TAB} AND ${DISPATCHED}>=?1) AS monthly,
      COUNT(*) FILTER(WHERE a.cadence='monthly' AND ${OUTSIDE_TAB}) AS accruing
      ${UNBILLED_ORDERS} AND ${DISPATCHED}>0 AND ${DISPATCHED}<?2`).bind(period.from, period.until).first<typeof emptyOrders>(),
    reviewQueue(env, period.next),
    env.DB.prepare(`SELECT i.customer_id AS id,COALESCE(json_extract(c.data,'$.business'),json_extract(i.data,'$.billTo.name')) AS business,
      SUM(${OUTSTANDING_BALANCE_SQL}) AS amountPence,COUNT(*) AS invoices
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=i.customer_id
      WHERE ${issuedOn}<? AND ${PAYMENT_DUE_SQL}<? AND ${OUTSTANDING_BALANCE_SQL}>0
      GROUP BY i.customer_id ORDER BY amountPence DESC,id LIMIT 12`).bind(period.next, today).all(),
  ]);
  const count = totals || emptyTotals, balances = due || emptyDue, orders = unbilled || emptyOrders;
  const revision = await revisions(count, balances, orders, [...issues, ...accounts.results]);
  return { period: period.key, closed: period.closed, asOf: today, totals: count, balances, orders, issues, accounts: accounts.results, revision };
}

async function snapshots(env: Env, period: string) {
  const { results } = await env.DB.prepare(`SELECT id,data,by_name AS by,created_at AS at FROM wholesale_invoice_closes
    WHERE period=? ORDER BY id DESC LIMIT 6`).bind(period).all<{ id: number; data: string; by: string; at: number }>();
  return results.map(row => ({ id: row.id, by: row.by, at: row.at, ...JSON.parse(row.data) as Record<string, unknown> }));
}

export async function handleReconciliation(req: Request, env: Env, route: string, user: User): Promise<Response | null> {
  if (route === "today" && req.method === "GET") {
    const query = new URL(req.url).searchParams;
    const recoveryId = (name: string) => {
      const raw = query.get(name);
      if (raw === null) return null;
      const id = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id < 1) throw invalid('Choose a valid posting recovery page.');
      return id;
    };
    return json(await todayWorkspace(env, recoveryId('recoveryAfter'), text(query.get('q') || '', 'search', 120), recoveryId('recovery')));
  }
  if (route !== "reconciliation") return null;
  const period = periodOf(new URL(req.url).searchParams.get("period") || month());
  if (req.method === "GET") {
    const account = new URL(req.url).searchParams.get("overdueAccount");
    if (account !== null) {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(account)) throw invalid("Choose an overdue billing account.");
      const { results } = await env.DB.prepare(`SELECT i.seq AS id, i.invoice_number AS number,
        ${PAYMENT_DUE_SQL} AS due, ${OUTSTANDING_BALANCE_SQL} AS balancePence
        FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
        WHERE i.customer_id=? AND ${issuedOn}<? AND ${PAYMENT_DUE_SQL}<? AND ${OUTSTANDING_BALANCE_SQL}>0
        ORDER BY due,i.seq LIMIT 25`).bind(account, period.next, day()).all();
      return json({ invoices: results });
    }
    const [review, previous] = await Promise.all([reviewMonth(env, period), snapshots(env, period.key)]);
    return json({ ...review, snapshots: previous });
  }
  if (req.method === "POST") {
    const body = object(await readJson(req, 4096));
    if (!Array.isArray(body.checked) || body.checked.length > checklist.length || !body.checked.every((key: string) => checklist.includes(key))) {
      throw invalid("Choose the checklist items you reviewed.");
    }
    const note = text(body.note || "", "close notes", 500);
    const review = await reviewMonth(env, period);
    if (body.revision !== review.revision) throw new ApiError(409, "invoice_close_changed", "The figures changed. Review the latest figures before saving a snapshot.");
    const at = Date.now();
    const snapshot = { checked: [...new Set(body.checked)], note, asOf: review.asOf, totals: review.totals, balances: review.balances, orders: review.orders,
      accounts: review.accounts, issues: review.issues };
    const saved = await env.DB.prepare(`INSERT INTO wholesale_invoice_closes(period,data,by_name,created_at)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1) RETURNING id`)
      .bind(period.key, JSON.stringify(snapshot), user.name, at, user.id).first<{ id: number }>();
    if (!saved) throw new ApiError(403, "permission_denied", "A current admin must save the reconciliation snapshot.");
    await audit(env, "wholesale_invoice_close", user.name, "Saved an invoicing reconciliation snapshot for " + period.key + ".");
    return json({ id: saved.id, ...snapshot, by: user.name, at }, 201);
  }
  return null;
}
