import { backupFreshness, listBackups } from "./backup";
import { emailDeliveryFeedbackConfigured } from "./email/delivery";
import { emailReady } from "./email/send";
import type { Env } from "./http";
import { invoiceSyncFreshness } from "./quickbooks/paymentHealth";
import { receiptHistoryComplete, RECEIPT_STALE_AFTER, type PaymentSync } from "./quickbooks/paymentReceiptSync";
import { slackOrderDeliveryAvailable } from "./slackOrders";
import { scheduledJobChecks } from "./scheduledJobHealth";
import { providerWorkerReadiness } from "./workers/providerReadiness";

const day = 24 * 60 * 60_000;
const notificationDelay = 15 * 60_000;
const errorSampleSize = 100;

type HealthState = "current" | "attention" | "stale" | "limited" | "unknown" | "unavailable";
type Check = {
  workers?: Awaited<ReturnType<typeof providerWorkerReadiness>>;
  state: HealthState;
  detail: string;
  evidence?: { label: string; at: number };
  jobs?: Awaited<ReturnType<typeof scheduledJobChecks>>;
  needsReview?: boolean;
};

function timestamp(value: number | null | undefined, now: number) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= now ? value : null;
}

async function backups(env: Env, now: number): Promise<Check> {
  const copies = await listBackups(env);
  const at = timestamp(copies[0]?.at, now);
  if (!at) return { state: "unknown", detail: copies.length ? "The latest backup has an unverified timestamp." : "No completed backup is recorded." };
  const stale = now - at > backupFreshness;
  return {
    state: stale ? "stale" : "current",
    detail: stale ? "No completed backup in the last 36 hours." : "A completed backup is recorded within the last 36 hours.",
    evidence: { label: "Last completed", at },
  };
}

async function orders(env: Env, now: number): Promise<Check> {
  const row = await env.DB.prepare(`SELECT
    COALESCE(SUM(orders) FILTER (WHERE status IN ('New','Preparing')),0) AS preparing,
    COALESCE(SUM(orders) FILTER (WHERE status='Ready'),0) AS ready,
    (SELECT MIN(created_at) FROM reporting_open_orders WHERE status IN ('New','Preparing')) AS oldest
    FROM reporting_order_totals`).first<{ preparing: number; ready: number; oldest: number | null }>();
  if (!row) throw new Error("Order totals unavailable");
  const at = timestamp(row.oldest, now);
  const format = (count: number) => count.toLocaleString("en-GB");
  return {
    state: "limited",
    detail: `${format(row.preparing)} to prepare · ${format(row.ready)} ready. Counts cover live wholesale orders.`,
    ...(at ? { evidence: { label: "Oldest awaiting preparation", at } } : {}),
  };
}

export type QuickbooksRow = { environment: "sandbox" | "production"; status: string | null; connectedAt: number; checkpoint: string | null; retrying: number };
export const quickbooksSql = `SELECT s.active_environment AS environment, c.status, c.updated_at AS connectedAt,
    q.checkpoint, q.last_error<>'' AS retrying
    FROM quickbooks_settings s LEFT JOIN quickbooks_connections c ON c.environment=s.active_environment
    LEFT JOIN quickbooks_reconciliation q ON q.environment=c.environment AND q.realm_id=c.realm_id
    WHERE s.id=1`;

export async function quickbooks(env: Env, now: number): Promise<Check> {
  return quickbooksCheck(await env.DB.prepare(quickbooksSql).first<QuickbooksRow>(), now);
}

export function quickbooksCheck(row: QuickbooksRow | null, now: number): Check {
  if (!row) throw new Error("QuickBooks settings unavailable");
  const mode = row.environment === "production" ? "Live" : "Sandbox";
  if (row.status !== "connected") return { state: "unknown", detail: `${mode} QuickBooks has no confirmed connection.` };
  const at = timestamp(Date.parse(row.checkpoint || ""), now);
  const evidence = at && at >= row.connectedAt ? { label: "Last confirmed sync", at } : undefined;
  if (row.retrying) return { state: "attention", detail: `${mode} invoice sync is retrying after an error.`, evidence };
  if (!evidence) return { state: "unknown", detail: `No confirmed invoice sync for the current ${mode.toLowerCase()} connection.` };
  if (now - evidence.at > invoiceSyncFreshness) return { state: "stale", detail: `${mode} invoice sync has no confirmation from the last 30 minutes.`, evidence };
  return { state: row.environment === "production" ? "current" : "limited", detail: `${mode} invoice sync was confirmed within the last 30 minutes.`, evidence };
}

export type ReceiptsRow = Pick<PaymentSync, "phase" | "covered_through" | "scan_started_at"> & { environment: "sandbox" | "production"; status: string | null; retrying: number; pending: number };
export const receiptsSql = `SELECT s.active_environment AS environment, c.status, r.phase, r.covered_through, r.scan_started_at,
    r.last_error<>'' AS retrying, EXISTS (SELECT 1 FROM quickbooks_events e WHERE e.environment=c.environment
      AND e.realm_id=c.realm_id AND e.entity='Payment' AND e.state IN ('queued','processing','review','paused')) AS pending
    FROM quickbooks_settings s LEFT JOIN quickbooks_connections c ON c.environment=s.active_environment
    LEFT JOIN qb_payment_sync r ON r.environment=c.environment AND r.realm_id=c.realm_id
      AND r.connection_generation=c.generation AND r.connection_version=c.version
    WHERE s.id=1`;

export async function receipts(env: Env, now: number): Promise<Check> {
  return receiptsCheck(await env.DB.prepare(receiptsSql).first<ReceiptsRow>(), now);
}

export function receiptsCheck(row: ReceiptsRow | null, now: number): Check {
  if (!row) throw new Error("QuickBooks settings unavailable");
  const mode = row.environment === "production" ? "Live" : "Sandbox";
  if (row.status !== "connected") return { state: "unknown", detail: `${mode} QuickBooks has no confirmed connection.` };
  const at = receiptHistoryComplete(row) ? timestamp(row.covered_through, now) : null;
  const evidence = at ? { label: "Receipt changes covered through", at } : undefined;
  if (row.retrying) return { state: "attention", detail: `${mode} receipt sync recorded an error.`, evidence };
  if (!at) return row.phase
    ? { state: "limited", detail: `${mode} receipt history is still being checked.`, needsReview: true }
    : { state: "unknown", detail: `No receipt coverage is recorded for the current ${mode.toLowerCase()} connection.` };
  if (now - at > RECEIPT_STALE_AFTER) return { state: "stale", detail: `${mode} receipt coverage is more than 30 minutes old.`, evidence };
  if (row.pending) return { state: "limited", detail: `${mode} receipt coverage is recent. Payment checks are still outstanding.`, evidence, needsReview: true };
  return { state: row.environment === "production" ? "current" : "limited", detail: `${mode} receipt coverage was confirmed within the last 30 minutes.`, evidence };
}

async function notifications(env: Env, now: number): Promise<Check> {
  const due = now - notificationDelay;
  const row = await env.DB.prepare(`SELECT
    (EXISTS (SELECT 1 FROM wholesale_email_outbox WHERE state IN ('failed','unknown','retry')) OR
     EXISTS (SELECT 1 FROM staff_email_outbox WHERE state IN ('failed','unknown','retry') AND created_at>?2)) AS emailIssue,
    EXISTS (SELECT 1 FROM slack_order_delivery WHERE state IN ('failed','unknown')) AS slackIssue,
    (EXISTS (SELECT 1 FROM wholesale_email_outbox WHERE state IN ('queued','sending') AND next_attempt_at<=?1) OR
     EXISTS (SELECT 1 FROM staff_email_outbox WHERE state IN ('queued','sending') AND next_attempt_at<=?1) OR
     EXISTS (SELECT 1 FROM slack_order_posts p LEFT JOIN slack_order_delivery d ON d.order_id=p.order_id
       WHERE p.sent_at IS NULL AND p.send_after<=?1 AND (d.state IS NULL OR d.state IN ('queued','sending')))) AS delayed,
    EXISTS (SELECT 1 FROM (SELECT kind FROM audit_log WHERE at>?3 ORDER BY at DESC LIMIT 100) recent
      WHERE recent.kind='email_delivery_problem') AS deliveryFeedback,
    (SELECT MAX(accepted_at) FROM email_delivery_messages) AS acceptedAt`).bind(due, now - 7 * day, now - day)
    .first<{ emailIssue: number; slackIssue: number; delayed: number; deliveryFeedback: number; acceptedAt: number | null }>();
  if (!row) throw new Error("Notification status unavailable");
  const at = timestamp(row.acceptedAt, now);
  const evidence = at ? { label: "Last email accepted by provider", at } : undefined;
  const findings = [
    row.emailIssue ? "Email deliveries are retrying or need review." : "",
    row.slackIssue ? "Slack order posts need review." : "",
    row.deliveryFeedback ? "Recent provider feedback recorded email delivery problems." : "",
    row.delayed ? "Notifications are still queued or sending 15 minutes after they became due." : "",
  ].filter(Boolean);
  if (findings.length) return { state: "attention", detail: findings.join(" "), evidence };
  const missing = [
    !emailReady(env) ? env.DISPATCH_EMAIL_DELIVERY ? "staff email sending" : "email sending" : "",
    !emailDeliveryFeedbackConfigured(env) ? "email delivery feedback" : "",
    !slackOrderDeliveryAvailable(env) ? "Slack order posts" : "",
  ].filter(Boolean);
  if (missing.length) return { state: "limited", detail: `Setup is incomplete for ${missing.join(", ")}.`, evidence };
  return { state: at ? "limited" : "unknown", detail: at
    ? "No current queue issues found for wholesale and staff email or wholesale Slack."
    : "No provider acceptance is recorded. The saved notification queues show no current issues.", evidence };
}

async function background(env: Env, now: number): Promise<Check> {
  const [jobs, workers, row] = await Promise.all([scheduledJobChecks(env, now), providerWorkerReadiness(env), env.DB.prepare(`WITH recent AS (
    SELECT source,app,page,last_at FROM errors WHERE last_at>? ORDER BY last_at DESC LIMIT ?
  )
  SELECT COUNT(*) AS sampled, COUNT(*) FILTER (WHERE source='server' AND app='worker' AND page LIKE 'scheduled / %') AS reports,
    MAX(last_at) FILTER (WHERE source='server' AND app='worker' AND page LIKE 'scheduled / %') AS lastAt
  FROM recent`).bind(now - day, errorSampleSize).first<{ sampled: number; reports: number; lastAt: number | null }>()]);
  if (!row) throw new Error("Background errors unavailable");
  const at = timestamp(row.lastAt, now);
  const window = row.sampled === errorSampleSize ? "among the latest 100 error records" : "in the last 24 hours";
  const failures = jobs.filter(job => job.state === "attention").length;
  const stale = jobs.filter(job => job.state === "stale").length;
  const overdue = jobs.filter(job => job.state === "overdue").length;
  const missing = jobs.filter(job => job.state === "missing").length;
  const findings = [
    failures ? `${failures} job${failures === 1 ? "" : "s"} failed on the latest recorded run.` : "",
    stale ? `${stale} job${stale === 1 ? " is" : "s are"} past the expected run interval.` : "",
    overdue ? `${overdue} job${overdue === 1 ? " has" : "s have"} passed the first expected run interval without a record.` : "",
    missing ? `${missing} job${missing === 1 ? " has" : "s have"} no observed run yet.` : "",
  ].filter(Boolean);
  const unready = workers.filter(worker => !worker.ready).length;
  return {
    state: failures || row.reports || unready ? "attention" : stale || overdue ? "stale" : missing ? "limited" : "current",
    detail: [
      ...findings,
      row.reports ? `${row.reports} distinct scheduled error ${row.reports === 1 ? "report" : "reports"} ${window}.` : "",
      unready ? `${unready} private provider worker${unready === 1 ? " is" : "s are"} unavailable or missing configuration.` : "",
      findings.length || row.reports || unready ? "" : "All expected jobs have recent completion or skip evidence.",
    ].filter(Boolean).join(" "),
    jobs,
    ...(workers.length ? { workers } : {}),
    ...(at ? { evidence: { label: "Last recorded error", at } } : {}),
  };
}

async function shipping(env: Env, now: number): Promise<Check> {
  const row = await env.DB.prepare(`SELECT m.pause_reason<>'' AND m.pause_until>? AS paused,
    h.checked_at AS checkedAt, h.last_result AS result, h.status
    FROM wholesale_royal_mail_public_monitor m
    LEFT JOIN (SELECT checked_at, last_result, status FROM wholesale_royal_mail_tracking_checks_history
      ORDER BY checked_at DESC LIMIT 1) h ON 1=1
    WHERE m.id=1`).bind(now).first<{ paused: number | null; checkedAt: number | null; result: string | null; status: string | null }>();
  if (!row) throw new Error("Royal Mail tracking monitor unavailable");
  const at = timestamp(row.checkedAt, now);
  const evidence = at ? { label: "Last recorded lookup", at } : undefined;
  if (row.paused) return { state: "attention", detail: "Public parcel tracking is paused after lookup problems.", evidence };
  if (!at) return { state: "unknown", detail: "No public parcel lookup is recorded." };
  if (now - at > day) return { state: "stale", detail: "No public parcel lookup is recorded in the last 24 hours. Checks depend on parcels being eligible.", evidence };
  if (row.result !== "observed" || row.status === "exception") {
    return { state: "attention", detail: row.status === "exception"
      ? "The latest public lookup found a parcel exception."
      : "The latest public lookup could not confirm a parcel update.", evidence };
  }
  return { state: "limited", detail: "The latest public lookup returned a parcel update. Booking and handover have separate checks.", evidence };
}

export async function systemHealth(env: Env, now = Date.now()) {
  const sources = { backups, orders, quickbooks, receipts, notifications, background, shipping };
  const checks = Object.fromEntries(await Promise.all(Object.entries(sources).map(async ([key, read]) => {
    try { return [key, await read(env, now)] as const; }
    catch { return [key, { state: "unavailable", detail: "Saved evidence could not be loaded. Refresh or open the source to try again." }] as const; }
  }))) as Record<keyof typeof sources, Check>;
  return { checkedAt: now, checks };
}
