// Replace label (the owner's request, 2 Dec 2026): when an order changes after its Royal Mail label was made, staff
// (and admins, any time before it goes) cancel the old label in Click & Drop from the website and book a new one.
//
// Every booking on the order is replaced together: a single parcel, every box booked on its own, or a whole consignment.
// Each Click & Drop order is cancelled with DELETE /orders/{id} (deleteRoyalMailOrder), which Royal Mail documents as
// cancelling its label, and only once Click & Drop confirms it (or no longer has the order) is the website's booking
// removed, so the usual "Review"/"Request label" steps book a new one. Nothing is replaced once Royal Mail has scanned a
// parcel, when Click & Drop has marked it despatched, or while a postage request is still settling.
import { audit } from "./audit";
import { ApiError, type Env, readJson } from "./http";
import type { User } from "./auth";
import { deleteRoyalMailOrder, findRoyalMailOrderById, RoyalMailError } from "./royalMail";
import { bookingConnection } from "./royalMailRecovery";
import { object, version } from "./wholesaleStore";

export const REPLACING = "Replacing this label: ";

export interface ReplaceRow {
  order_id: string; state: string; operation: string; provider_id: number | null; tracking_number: string | null;
  carrier_status: string | null; carrier_event_at: number | null; review_required: number; problem: string | null;
  booking_connection: string | null; consignment_of: string | null; scanned: number;
  shipping_fingerprint: string | null; order_version: number;
}

/** Every booking row on the order: the parcel itself, its boxes and any consignment. */
export async function replacementRows(env: Env, orderId: string) {
  const { results } = await env.DB.prepare(`SELECT s.order_id, s.state, s.operation, s.provider_id, s.tracking_number, s.carrier_status,
      s.carrier_event_at, s.review_required, s.problem, s.booking_connection, s.consignment_of, s.shipping_fingerprint, s.order_version,
      EXISTS (SELECT 1 FROM wholesale_royal_mail_custody c WHERE c.shipment_id = s.order_id) AS scanned
    FROM wholesale_royal_mail_shipments s WHERE s.order_id = ? OR s.order_id GLOB ?`).bind(orderId, orderId + "-[BC]*").all<ReplaceRow>();
  return results;
}

/** Whether the order's labels can be replaced: at least one booked label, none of them gone or mid-request. */
export function replaceable(rows: ReplaceRow[]) {
  const booked = rows.filter(row => row.provider_id);
  return booked.length > 0 && rows.every(row => row.state !== "booking" && row.state !== "review" &&
    (!row.provider_id || ((row.state === "created" || row.state === "labelled") && !row.carrier_status && !row.carrier_event_at && !row.scanned)));
}

const OPEN = new Set(["New", "Preparing", "Ready"]);
const busy = () => new ApiError(409, "royal_mail_replace_unavailable",
  "This label can't be replaced now: it may already be with Royal Mail, or a postage request is still settling. Reopen the order, or ask an admin to check it in Click & Drop.");

interface Order { id: string; version: number; status?: string; skipped?: unknown; business?: string }

/** POST …/shipping/replace {ifVersion, confirmRemoved: true, reason}. `changed` says whether the order changed since
 * any of its labels; staff may only replace a changed order's labels. */
export async function replaceRoyalMailLabels(req: Request, env: Env, ctx: { order: Order; actor: User; staff: boolean; key: string | null; changed: boolean }) {
  const { order, actor, staff, key } = ctx;
  const body = object(await readJson(req, 4 * 1024));
  if (version(body.ifVersion) !== order.version) throw new ApiError(409, "conflict", "The order changed. Reopen it before replacing the label.");
  if (body.confirmRemoved !== true) throw new ApiError(400, "invalid_argument", "Confirm the old label hasn't been handed to Royal Mail and is off the box.");
  const reason = typeof body.reason === "string" ? body.reason.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  if (!reason) throw new ApiError(400, "invalid_argument", "Say briefly why the label is being replaced.");
  if (!OPEN.has(order.status ?? "") || order.skipped) throw busy();
  if (staff && !ctx.changed) throw new ApiError(409, "royal_mail_replace_needs_admin", "Staff can replace a label once the order has changed since it was made. Ask an admin to replace it otherwise.");
  if (!key) throw new ApiError(503, "royal_mail_not_configured", "Configure the Click & Drop key first.");
  const rows = await replacementRows(env, order.id);
  if (!replaceable(rows)) throw busy();
  const connection = await bookingConnection(key);
  const booked = rows.filter(row => row.provider_id);
  if (booked.some(row => row.booking_connection && row.booking_connection !== connection)) {
    throw new ApiError(409, "royal_mail_replace_unavailable", "This label was booked through a different Click & Drop connection. Ask an admin to cancel it in Click & Drop.");
  }

  // Hold every row first so nothing downloads, hands over or rebooks it while Click & Drop is asked.
  const note = REPLACING + reason;
  const hold = await env.DB.batch(booked.map(row => env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET review_required = 1, problem = ?
      WHERE order_id = ? AND operation = ? AND provider_id = ? AND state IN ('created','labelled') AND carrier_status IS NULL AND carrier_event_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_custody WHERE shipment_id = ?)
        AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?)`)
    .bind(note, row.order_id, row.operation, row.provider_id, row.order_id, order.id, order.version)));
  const release = (list: ReplaceRow[]) => list.length ? env.DB.batch(list.map(row => env.DB.prepare(
    "UPDATE wholesale_royal_mail_shipments SET review_required = ?, problem = ? WHERE order_id = ? AND operation = ? AND problem = ?")
    .bind(row.review_required, row.problem, row.order_id, row.operation, note))) : Promise.resolve([]);
  if (hold.some(result => !result.meta.changes)) {
    await release(booked.filter((_, i) => hold[i].meta.changes));
    throw busy();
  }

  // One cancellation per Click & Drop order: a consignment's boxes share their booking's order.
  const bookings = booked.filter(row => !row.consignment_of);
  const cancelled: ReplaceRow[] = [], refused: { row: ReplaceRow; message: string }[] = [], unsure: { row: ReplaceRow; message: string }[] = [];
  for (const row of bookings) {
    let result: Awaited<ReturnType<typeof deleteRoyalMailOrder>>;
    try { result = await deleteRoyalMailOrder(key, row.provider_id!, row.order_id); }
    catch (error) { result = { outcome: "unknown", message: error instanceof RoyalMailError ? error.message : "Click & Drop didn't answer the cancellation." }; }
    if (result.outcome === "deleted") { cancelled.push(row); continue; }
    if (result.outcome === "refused") { refused.push({ row, message: result.message }); continue; }
    // No clear answer: the order is cancelled only if Click & Drop no longer has it.
    try {
      const still = await findRoyalMailOrderById(key, row.provider_id!, row.order_id);
      if (still) refused.push({ row, message: result.message + " Click & Drop still has the order, so its label wasn't cancelled." });
      else cancelled.push(row);
    } catch {
      unsure.push({ row, message: result.message });
    }
  }

  const ids = new Set(cancelled.map(row => row.order_id));
  const gone = booked.filter(row => ids.has(row.order_id) || (row.consignment_of && ids.has(row.consignment_of)));
  if (gone.length) {
    // The cancelled bookings, and any failed attempts beside them, leave the order so a new label can be requested.
    const clear = rows.filter(row => gone.includes(row) || (!row.provider_id && refused.length + unsure.length === 0));
    await env.DB.batch(clear.flatMap(row => [
      env.DB.prepare("DELETE FROM wholesale_royal_mail_shipments WHERE order_id = ? AND operation = ?").bind(row.order_id, row.operation),
      env.DB.prepare("DELETE FROM wholesale_royal_mail_scan_checks WHERE shipment_id = ?").bind(row.order_id),
    ]));
  }
  const kept = booked.filter(row => !gone.includes(row));
  const refusedRows = kept.filter(row => !unsure.some(item => item.row.order_id === (row.consignment_of ?? row.order_id)));
  await release(refusedRows);
  const unsureRows = kept.filter(row => !refusedRows.includes(row));
  if (unsureRows.length) {
    await env.DB.batch(unsureRows.map(row => env.DB.prepare("UPDATE wholesale_royal_mail_shipments SET problem = ? WHERE order_id = ? AND operation = ? AND problem = ?")
      .bind("Replacing this label wasn't confirmed by Click & Drop. Check the order in Click & Drop before using or replacing the label.", row.order_id, row.operation, note)));
  }

  const numbers = (list: ReplaceRow[]) => list.map(row => "Click & Drop order " + row.provider_id).filter((v, i, all) => all.indexOf(v) === i).join(", ");
  const tracking = gone.map(row => row.tracking_number).filter((n): n is string => !!n);
  const who = actor.name + (staff ? " (staff)" : "");
  if (cancelled.length) {
    await audit(env, "royal_mail_label_replaced", actor.name, `${who} replaced the Royal Mail label for ${order.business || "a business"} (${order.id}): ` +
      `cancelled ${numbers(cancelled)}${tracking.length ? " (tracking " + tracking.join(", ") + ")" : ""}. Reason: ${reason}`);
  }
  if (refused.length || unsure.length) {
    await audit(env, "royal_mail_replace_failed", actor.name, `${who} couldn't replace the Royal Mail label for ${order.business || "a business"} (${order.id}): ` +
      [...refused, ...unsure].map(item => numbers([item.row]) + ": " + item.message).join(" ") + ` Reason given: ${reason}`);
  }
  return {
    replaced: cancelled.length > 0 && !refused.length && !unsure.length,
    cancelled: cancelled.map(row => row.provider_id), tracking,
    ...(refused.length || unsure.length ? { problem: [...refused, ...unsure].map(item => item.message).join(" ") } : {}),
    reason, who, numbers: numbers(cancelled),
  };
}

/** Emails every other active admin (their "requests" emails) that a label was replaced. Best effort. */
export async function tellAdminsLabelReplaced(env: Env, req: Request, actor: User, order: Order, done: { numbers: string; reason: string; who: string }) {
  try {
    const { emailReady, linksFor, prefsOf, recipients, send } = await import("./email/send");
    const { labelReplacedEmail } = await import("./email/templates");
    const { appLinks } = await import("./hosts");
    if (!emailReady(env)) return;
    const url = new URL(req.url);
    const app = appLinks(url, env.ROTA_HOST, env.ADMIN_HOST, env.PREVIEW_HOST, env.LEGACY_PREVIEW_HOST);
    const base = { rota: new URL(app.rota, url.origin).href, diary: new URL(app.diary, url.origin).href };
    const orderUrl = base.diary.replace(/\/?$/, "/") + "orders#" + order.id;
    const ids = (await env.DB.prepare("SELECT id FROM users WHERE active = 1 AND role = 'admin' AND id <> ?").bind(actor.id).all<{ id: string }>()).results.map(r => r.id);
    const people = await recipients(env, ids);
    for (const id of ids) {
      const r = people.get(id);
      if (!r || !r.active || !r.email || !prefsOf(r.email_prefs).requests) continue;
      const links = await linksFor(env, base, id, "requests");
      await send(env, { to: r as typeof r & { email: string }, kind: "requests", links, about: `Royal Mail label replaced by ${actor.name}`,
        mail: labelReplacedEmail({ name: r.name, who: done.who, business: order.business || "a business", orderId: order.id, cancelled: done.numbers, reason: done.reason, orderUrl, links }) });
    }
  } catch { /* the audit line is the record; email is a courtesy */ }
}
