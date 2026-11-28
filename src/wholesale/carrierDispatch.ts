import { isWholesaleDelivery } from "../../public/wholesale/shipping.js";
import { ApiError, type Env } from "../http";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailCustodyTime } from "../royalMailScanState";
import { updateOrderStatus, customerOrdersUrl } from "../wholesale";
import { awaitingRoyalMailScan, resolveWholesaleHandover, shippingFingerprint } from "../wholesaleRoyalMail";

type ShippingOrder = Parameters<typeof resolveWholesaleHandover>[1] & { trackingUrl?: string; lastCarrierDispatchAt?: number };
const matchingCustody = royalMailCustodyJoin("s", "c");
const currentBooking = `s.state IN ('labelled','dispatched') AND s.review_required=0 AND s.provider_id>0 AND ${royalMailCustodyTime("s", "c")}`;

/** Read only server-recorded physical observations. The same evidence is required
 * again inside the transaction that writes the customer email and order. */
export async function resolveScannedHandover(env: Env, order: ShippingOrder) {
  if (order.preview !== false || order.status !== "Ready" || !order.customerId || order.skipped || order.deletedAt != null ||
      !isWholesaleDelivery(order.delivery)) throw awaitingRoyalMailScan();

  const handover = await resolveWholesaleHandover(env, order, order.trackingUrl || "", false, false, true);
  const expected = handover.deliveryParcels
    ? handover.deliveryParcels.map(parcel => ({ id: order.id + "-B" + parcel.number, tracking: parcel.trackingNumber }))
    : [{ id: order.id, tracking: globalThis.SCWholesalePreparation.numberFromRoyalMailLink(handover.trackingUrl) }];
  if (!expected.length || expected.some(parcel => !parcel.tracking)) throw awaitingRoyalMailScan();

  const fingerprint = await shippingFingerprint(order);
  const binding = `FROM json_each(?) e JOIN wholesale_royal_mail_shipments s
    ON s.order_id=json_extract(e.value,'$.id') AND s.tracking_number=json_extract(e.value,'$.tracking')
    JOIN wholesale_royal_mail_custody c ON ${matchingCustody}
    WHERE ${currentBooking} AND (s.shipping_fingerprint=? OR (s.shipping_fingerprint IS NULL AND s.order_version=?))
      AND NOT ${ambiguousRoyalMailBooking("s")}`;
  const args = [JSON.stringify(expected), fingerprint, order.version];
  const proof = await env.DB.prepare(`SELECT count(*) AS parcels, max(c.event_at) AS at, count(*)-count(s.shipping_fingerprint) AS legacy ${binding}`)
    .bind(...args).first<{ parcels: number; at: number | null; legacy: number }>();
  if (proof?.parcels !== expected.length || !proof.at || proof.at <= (order.lastCarrierDispatchAt || 0)) throw awaitingRoyalMailScan();
  // The base guard pins the resolved plan, booking IDs, operations and tracking.
  const guard = {
    sql: handover.guard.sql + ` AND (SELECT count(*)=? AND max(c.event_at)=? ${binding})`,
    args: [...handover.guard.args, expected.length, proof.at, ...args],
  };
  return { ...handover, guard, custodyAt: proof.at, legacyFingerprint: proof.legacy ? fingerprint : undefined };
}

/** Internal scheduler entry point. No custody flags, parcel data or timestamps come from a request body. */
export async function completeScannedRoyalMailOrder(env: Env, orderId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT version FROM wholesale_preview WHERE kind='order' AND id=?
    AND json_extract(data,'$.status')='Ready' AND json_extract(data,'$.deletedAt') IS NULL`)
    .bind(orderId).first<{ version: number }>();
  if (!row) return false;
  const origin = "https://" + (env.COOKIE_DOMAIN || "staffstrangerscoffee.com");
  try {
    await updateOrderStatus(env, orderId, { status: "Dispatched", ifVersion: row.version }, "Royal Mail tracking", {
      customerOnly: true, carrierScan: true, notify: { ordersUrl: customerOrdersUrl(env, {}, new Request(origin)) },
    });
    return true;
  } catch (error) {
    // Partial scans, order/plan edits and another worker completing the order are normal outcomes.
    if (error instanceof ApiError && (error.status === 409 || error.status === 404)) return false;
    throw error;
  }
}

/** A tick can stop after saving observations but before committing the order. Rotate
 * unfinished orders fairly; one stale plan must not permanently block the queue. */
export async function retryScannedRoyalMailOrders(env: Env) {
  const { results } = await env.DB.prepare(`SELECT o.id FROM wholesale_royal_mail_custody c
    JOIN wholesale_royal_mail_shipments s ON ${matchingCustody}
    JOIN wholesale_preview o ON o.kind='order' AND o.id=substr(s.order_id,1,35)
    LEFT JOIN wholesale_royal_mail_box_plans p ON p.order_id=o.id
    WHERE ${currentBooking} AND json_extract(o.data,'$.status')='Ready' AND json_extract(o.data,'$.deletedAt') IS NULL
      AND ((p.order_id IS NULL AND s.order_id=o.id) OR s.order_id IN (SELECT o.id||'-B'||(box.key+1) FROM json_each(p.weights) box))
    GROUP BY o.id HAVING count(*)=coalesce(json_array_length(p.weights),1)
      AND max(c.event_at)>coalesce(json_extract(o.data,'$.lastCarrierDispatchAt'),0)
    ORDER BY min(c.completion_checked_at),o.id LIMIT 5`).all<{ id: string }>();
  let completed = 0;
  for (const { id } of results) {
    await env.DB.prepare(`UPDATE wholesale_royal_mail_custody SET completion_checked_at=? WHERE shipment_id=? OR shipment_id GLOB ?`)
      .bind(Date.now(), id, id + "-B*").run();
    if (await completeScannedRoyalMailOrder(env, id)) completed++;
  }
  return completed;
}
