// Order notifications are committed with the order, then delivered with bounded attempts and recoverable leases.
// The packing details are frozen at dispatch. Each attempt checks the current order and contact.
import { audit } from "../audit";
import { isWholesaleDelivery } from "../../public/wholesale/shipping.js";
import { ApiError, type Env } from "../http";
import { get } from "../wholesaleStore";
import { DEFAULT_ORDER_EMAIL, orderEmailAddress, orderEmailSettings } from "./orderSettings";
import { emailReady, sendOutcome, type Outgoing } from "./send";
import type { ShippingGuard } from "../wholesaleRoyalMail";

const LEASE = 2 * 60000, MAX_ATTEMPTS = 8, SAFE_REPLAY = 23 * 3600000;
interface Row { event_key: string; order_id: string; payload: string; state: string; attempts: number; attempted_at: number | null; lease_until: number | null; uncertain: number }
export type OrderOutboxMail = Outgoing & { deliveryKey?: string; confirmationIncludesPrices?: boolean };
export function checkoutEmailEvent(env: Env, id: string, record: string, key: string, outgoing: OrderOutboxMail, now: number) {
  return env.DB.prepare(`INSERT OR IGNORE INTO wholesale_email_outbox(event_key,order_id,payload,state,attempts,created_at,next_attempt_at)
    SELECT ?,?,?,'queued',0,?,? WHERE EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=1 AND data=?)`)
    .bind(key,id,JSON.stringify(outgoing),now,now,id,record);
}

/** Insert BEFORE the guarded order update in the same D1 batch. A failed update cannot strand an event. */
/** An order email queued with its status change: "dispatch:<id>" (shipped or collected) or "ready:<id>" (a collection
 *  order is ready to collect). Each is sent at most once per order. */
export function dispatchEvent(env: Env, id: string, reviewedVersion: number, outgoing: Outgoing, kind: "dispatch" | "ready" = "dispatch", guard?: ShippingGuard) {
  const now = Date.now();
  return env.DB.prepare(`INSERT INTO wholesale_email_outbox(event_key,order_id,payload,state,attempts,created_at,next_attempt_at)
    SELECT ?,?,?,'queued',0,?,? WHERE EXISTS(SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?
    AND json_extract(data,'$.deletedAt') IS NULL${guard?.sql ?? ""})
    ON CONFLICT(event_key) DO UPDATE SET payload=excluded.payload,state='queued',attempts=0,
      next_attempt_at=excluded.next_attempt_at,attempted_at=NULL,first_attempt_at=NULL,last_error=NULL
    WHERE excluded.event_key GLOB 'ready:*' AND wholesale_email_outbox.state='skipped'
      AND wholesale_email_outbox.uncertain=0 AND wholesale_email_outbox.sent_at IS NULL
      AND wholesale_email_outbox.last_error='the order is no longer ready to collect'`)
    .bind(kind + ":" + id, id, JSON.stringify(outgoing), now, now, id, reviewedVersion, ...(guard?.args ?? []));
}

async function reviewExpiredDispatchClaims(env: Env) {
  const now = Date.now();
  // An interrupted attempt older than the provider's idempotency window needs an explicit human review.
  const uncertain = await env.DB.prepare("UPDATE wholesale_email_outbox SET state='unknown',claim_token=NULL,lease_until=NULL,last_error='Delivery could not be verified. Review before retrying.' WHERE sent_at IS NULL AND uncertain=1 AND (COALESCE(first_attempt_at,attempted_at)<? OR (state='sending' AND attempts>=?)) AND state IN ('queued','sending','retry','failed') AND COALESCE(lease_until,0)<=? RETURNING event_key")
    .bind(now - SAFE_REPLAY, MAX_ATTEMPTS, now).all<{ event_key: string }>();
  for (const row of uncertain.results) await audit(env, "wholesale_email_failed", null, `Order email ${row.event_key} needs delivery review.`).catch(() => {});
}

export async function deliverDispatchEmails(env: Env, eventKey?: string) {
  await reviewExpiredDispatchClaims(env);
  if (!emailReady(env)) return;
  const now = Date.now();
  const rows = await env.DB.prepare("SELECT event_key,order_id,payload,state,attempts,attempted_at,lease_until,uncertain FROM wholesale_email_outbox WHERE sent_at IS NULL AND attempts<? AND state IN ('queued','retry','sending') AND next_attempt_at<=? AND COALESCE(lease_until,0)<=? AND (? IS NULL OR event_key=?) ORDER BY next_attempt_at,event_key LIMIT 10")
    .bind(MAX_ATTEMPTS, now, now, eventKey || null, eventKey || null).all<Row>();
  for (const row of rows.results) {
    const token = crypto.randomUUID(), at = Date.now();
    const claimed = await env.DB.prepare("UPDATE wholesale_email_outbox SET state='sending',attempts=attempts+1,attempted_at=?,first_attempt_at=COALESCE(first_attempt_at,?),lease_until=?,claim_token=?,uncertain=1 WHERE event_key=? AND sent_at IS NULL AND attempts=? AND state IN ('queued','retry','sending') AND COALESCE(lease_until,0)<=?")
      .bind(at, at, at + LEASE, token, row.event_key, row.attempts, at).run();
    if (!claimed.meta.changes) continue;
    let outcome: Awaited<ReturnType<typeof sendOutcome>>;
    try {
      const payload = JSON.parse(row.payload) as OrderOutboxMail;
      if (!payload?.mail?.subject || !payload.to?.email) throw new Error("Invalid stored notification.");
      const key = payload.deliveryKey || row.event_key;
      if (row.attempted_at && await env.DB.prepare("SELECT 1 FROM email_delivery_messages WHERE id = ?").bind(key).first()) {
        outcome = { status: "sent" };
      } else {
        const order = await get<{ status: string; customerId?: string | null; preview?: boolean; deletedAt?: number; delivery?: string }>(env, "order", row.order_id);
        const internal = row.event_key.startsWith("created:");
        const confirmation = row.event_key.startsWith("confirmation:");
        const ownerId = order?.customerId;
        const [settings, email, owner] = await Promise.all([orderEmailSettings(env),
          orderEmailAddress(env, ownerId),
          confirmation && ownerId ? get<{hidePrices?: boolean}>(env, "customer", ownerId) : null]);
        // A ready-to-collect email only goes while the order is still Ready (and still a collection).
        const ready = row.event_key.startsWith("ready:");
        const unavailable = !order || order.preview !== false || order.deletedAt != null;
        const reason = internal ? unavailable || order.status === "Cancelled" ? "the order is no longer open to notifications"
          : !settings.enabled ? "internal order alerts were turned off" : !settings.to.includes(payload.to.email) ? "this internal address no longer receives new order alerts" : ""
          : confirmation && (unavailable || order.status === "Cancelled") ? "the order is no longer open to notifications"
          : confirmation && payload.confirmationIncludesPrices && owner?.hidePrices ? "prices are now hidden for this business"
          : ready && (!order || order.status !== "Ready" || order.preview !== false || order.deletedAt != null || isWholesaleDelivery(order.delivery))
          ? "the order is no longer ready to collect"
          : !ready && !confirmation && (unavailable || order.status !== "Dispatched")
          ? "the order is no longer dispatched" : !settings.confirmCustomers ? "customer emails are switched off" : !email ? "the business has no order email" : "";
        if (reason) {
          await env.DB.prepare("UPDATE wholesale_email_outbox SET state=?,lease_until=NULL,claim_token=NULL,uncertain=?,last_error=? WHERE event_key=? AND claim_token=?")
            .bind(row.uncertain ? 'unknown' : 'skipped', row.uncertain, reason, row.event_key, token).run();
          await audit(env, "wholesale_email_skipped", null, `${internal ? "New order alert" : confirmation ? "Order confirmation" : ready ? "Ready to collect" : "Dispatch"} email for ${row.order_id} skipped because ${reason}.${row.uncertain ? " The previous attempt may have reached the recipient." : ""}`);
          continue;
        }
        const replyTo = internal ? email || undefined : confirmation ? settings.to[0] || DEFAULT_ORDER_EMAIL : payload.replyTo;
        const addressChanged = !internal && !!email && payload.to.email !== email;
        if (addressChanged || replyTo !== payload.replyTo) {
          if (row.uncertain) {
            const reason = "The order email routing changed after an unconfirmed attempt. Check delivery before retrying.";
            await env.DB.prepare("UPDATE wholesale_email_outbox SET state='unknown',lease_until=NULL,claim_token=NULL,last_error=? WHERE event_key=? AND claim_token=?")
              .bind(reason, row.event_key, token).run();
            await audit(env, "wholesale_email_failed", null, `Order email for ${row.order_id} needs review. ${reason}`);
            continue;
          }
          if (addressChanged && email) payload.to.email = email;
          payload.replyTo = replyTo;
          // A changed envelope needs its own provider key. Store it before making the request.
          payload.deliveryKey = `${row.event_key}:${crypto.randomUUID()}`;
          const updated = await env.DB.prepare("UPDATE wholesale_email_outbox SET payload=?,first_attempt_at=? WHERE event_key=? AND claim_token=?")
            .bind(JSON.stringify(payload), at, row.event_key, token).run();
          if (!updated.meta.changes) continue;
        }
        outcome = await sendOutcome(env, payload, payload.deliveryKey || row.event_key);
        // A timeout or provider error response need not prove non-acceptance.
        // Retry only the same provider key and envelope until a human reviews it.
        if (outcome.status !== "sent" && (outcome.providerStatus === 408 || (outcome.providerStatus ?? 0) >= 500)) {
          outcome = { ...outcome, uncertain: true };
        }
      }
    } catch {
      // Retain the claim as uncertain if a send or its acknowledgement could have started.
      outcome = { status: "failed", uncertain: true };
    }
    if (outcome.status === "sent") {
      await env.DB.prepare("UPDATE wholesale_email_outbox SET state='sent',sent_at=?,lease_until=NULL,claim_token=NULL,uncertain=0,last_error=NULL WHERE event_key=? AND claim_token=?")
        .bind(Date.now(), row.event_key, token).run();
    } else {
      const failed = !!outcome.permanent || row.attempts + 1 >= MAX_ATTEMPTS, uncertain = !!outcome.uncertain || !!row.uncertain;
      await env.DB.prepare("UPDATE wholesale_email_outbox SET state=?,next_attempt_at=?,lease_until=NULL,claim_token=NULL,uncertain=?,last_error=? WHERE event_key=? AND claim_token=?")
        .bind(failed ? (uncertain ? "unknown" : "failed") : "retry", Date.now() + Math.min(3600000, 60000 * 2 ** row.attempts), uncertain ? 1 : 0, outcome.status === "limit" ? "Daily email limit reached." : outcome.status === "off" ? "Email is not configured." : "Provider delivery was not confirmed.", row.event_key, token).run();
    }
  }
}

export async function retryDispatchEmails(env: Env, actor: string, acknowledgeUnknown = false) {
  await reviewExpiredDispatchClaims(env);
  const rows = await env.DB.prepare("SELECT event_key,state FROM wholesale_email_outbox WHERE sent_at IS NULL AND ((?=0 AND state IN ('retry','failed')) OR (?=1 AND state='unknown')) AND COALESCE(lease_until,0)<=? ORDER BY created_at LIMIT 25")
    .bind(acknowledgeUnknown ? 1 : 0, acknowledgeUnknown ? 1 : 0, Date.now()).all<{ event_key: string; state: string }>();
  if (!acknowledgeUnknown && !rows.results.length) {
    const unknown = await env.DB.prepare("SELECT 1 FROM wholesale_email_outbox WHERE state='unknown' LIMIT 1").first();
    if (unknown) throw new ApiError(409, "delivery_unknown", "Check delivery first, then explicitly confirm the retry. It may duplicate a previously delivered email.");
  }
  let queued = 0;
  for (const row of rows.results) {
    const r = await env.DB.prepare("UPDATE wholesale_email_outbox SET state='queued',attempts=0,next_attempt_at=?,first_attempt_at=CASE WHEN state='unknown' THEN NULL ELSE first_attempt_at END,claim_token=NULL,lease_until=NULL,uncertain=CASE WHEN state='unknown' THEN 0 ELSE uncertain END,last_error=NULL WHERE event_key=? AND state=? AND sent_at IS NULL AND COALESCE(lease_until,0)<=?")
      .bind(Date.now(), row.event_key, row.state, Date.now()).run();
    queued += r.meta.changes;
  }
  if (queued) await audit(env, "wholesale_email_retry", actor, `${actor} queued ${queued} order emails for retry${acknowledgeUnknown ? " after reviewing uncertain delivery" : ""}.`);
  return queued;
}
