// A multi-box order booked as one Parcelforce consignment (the owner's request, 30 Nov 2026): one Click & Drop order with
// a package per box, one consignment number and a tracking number for each box, instead of a separate order per box.
//
// The booking is an ordinary shipment row, `WS-…-C<boxes>` (its Click & Drop reference; consignmentPackages in
// royalMail.ts reads the box count back from it), booked, recovered, refreshed and labelled like any other. Once Click &
// Drop has given each box its tracking number, every box gets a row of its own (`WS-…-B<k>`, consignment_of naming the
// booking) copying the booking with that box's weight and number, so scans, dispatch and delivery tracking work box by
// box exactly as for boxes booked one at a time.
import type { Env } from "./http";

/** Parcelforce express24 (the usual service): Click & Drop takes several packages on one order only for Parcelforce. */
const CONSIGNMENT_SERVICES = new Set(["NDA", "NDB"]);

export function consignmentService(serviceCode: string | null | undefined) {
  return !!serviceCode && CONSIGNMENT_SERVICES.has(serviceCode.toUpperCase());
}

export function consignmentReference(orderId: string, boxes: number) {
  return orderId + "-C" + boxes;
}

const MIRRORED = ["state", "operation", "order_version", "shipping_fingerprint", "provider_id", "booking_connection",
  "booking_account_scope", "label_downloaded_at", "review_required", "requested_at", "checked_at", "destination_address",
  "destination_postcode", "service_code", "label_order_created_at", "updated_at"] as const;

/** Give each box of a booked consignment its own row. Never touches a box row booked on its own (consignment_of NULL). */
export async function syncConsignment(env: Env, orderId: string) {
  const { results } = await env.DB.prepare(`SELECT order_id, package_weights, package_numbers FROM wholesale_royal_mail_shipments
    WHERE order_id GLOB ? AND provider_id>0 AND package_numbers IS NOT NULL AND package_weights IS NOT NULL
      AND state IN ('created','labelled','dispatched')`).bind(orderId + "-C*").all<{ order_id: string; package_weights: string; package_numbers: string }>();
  for (const booking of results) {
    const weights: unknown = JSON.parse(booking.package_weights), numbers: unknown = JSON.parse(booking.package_numbers);
    if (!Array.isArray(weights) || !Array.isArray(numbers) || weights.length !== numbers.length || weights.length < 2) continue;
    const fields = MIRRORED.join(",");
    await env.DB.batch(weights.map((grams, i) => env.DB.prepare(`INSERT INTO wholesale_royal_mail_shipments
        (order_id, ${fields}, weight_grams, tracking_number, consignment_of)
      SELECT ?, ${fields}, ?, ?, order_id FROM wholesale_royal_mail_shipments WHERE order_id=?
      ON CONFLICT(order_id) DO UPDATE SET ${MIRRORED.map(field => `${field}=excluded.${field}`).join(",")},
        weight_grams=excluded.weight_grams, tracking_number=excluded.tracking_number
      WHERE wholesale_royal_mail_shipments.consignment_of=excluded.consignment_of`)
      .bind(orderId + "-B" + (i + 1), grams, numbers[i], booking.order_id)));
  }
}
