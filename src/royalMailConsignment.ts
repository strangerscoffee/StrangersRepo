// A multi-box order booked as one Parcelforce consignment (the owner's request, 30 Nov 2026): one Click & Drop order with
// a package per box, one consignment number and a tracking number for each box, instead of a separate order per box.
//
// The booking is an ordinary shipment row, `WS-…-C<boxes>` (its Click & Drop reference; consignmentPackages in
// royalMail.ts reads the box count back from it), booked, recovered, refreshed and labelled like any other. Once Click &
// Drop has given each box its tracking number, every box gets a row of its own (`WS-…-B<k>`, consignment_of naming the
// booking) copying the booking with that box's weight and number, so scans, dispatch and delivery tracking work box by
// box exactly as for boxes booked one at a time.
import type { Env } from "./http";
import { HELD_ROYAL_MAIL_OPERATION } from "./royalMailBookingState";

/** Parcelforce express24 (the usual service): Click & Drop takes several packages on one order only for Parcelforce. */
const CONSIGNMENT_SERVICES = new Set(["NDA", "NDB"]);

export function consignmentService(serviceCode: string | null | undefined) {
  return !!serviceCode && CONSIGNMENT_SERVICES.has(serviceCode.toUpperCase());
}

export function consignmentReference(orderId: string, boxes: number) {
  return orderId + "-C" + boxes;
}

export async function readRoyalMailBoxBooking(env: Env, orderId: string, configuredService: string | null) {
  const { results } = await env.DB.prepare(`SELECT order_id, service_code FROM wholesale_royal_mail_shipments
    WHERE (order_id GLOB ? OR order_id GLOB ?) AND consignment_of IS NULL AND ${HELD_ROYAL_MAIL_OPERATION}
    ORDER BY COALESCE(NULLIF(requested_at,0), updated_at), order_id`)
    .bind(orderId + "-B*", orderId + "-C*").all<{ order_id: string; service_code: string | null }>();
  const independent = results.filter(shipment => shipment.order_id.startsWith(orderId + "-B"));
  const combined = results.filter(shipment => shipment.order_id.startsWith(orderId + "-C"));
  const consignment = combined.length > 0 || !independent.length && consignmentService(configuredService);
  const pinnedService = (consignment ? combined : independent).find(shipment => shipment.service_code)?.service_code;
  return { consignment, serviceCode: pinnedService ?? configuredService, hasIndependent: independent.length > 0, hasConsignment: combined.length > 0 };
}

export function settingsForBoxBooking<T extends { serviceCode: string | null; serviceRegisterCode?: string }>(
  configured: T, mode: Awaited<ReturnType<typeof readRoyalMailBoxBooking>> | null,
): T {
  if (!mode || mode.serviceCode === configured.serviceCode) return configured;
  // The register belongs to the configured service. A pre-existing booking may pin a different service.
  return { ...configured, serviceCode: mode.serviceCode, serviceRegisterCode: undefined };
}

/** Fence both booking and linking against concurrent operations of the opposite kind. */
export function boxBookingModeGuard(orderId: string, consignment: boolean, serviceCode?: string) {
  const sql = ` AND NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments
    WHERE order_id GLOB ? AND consignment_of IS NULL AND ${HELD_ROYAL_MAIL_OPERATION})`;
  const args = [orderId + (consignment ? "-B*" : "-C*")];
  // A second box may be reviewed before the first one reserves its service.
  if (!serviceCode) return { sql, args };
  return {
    sql: sql + ` AND COALESCE((SELECT service_code FROM wholesale_royal_mail_shipments
      WHERE order_id GLOB ? AND consignment_of IS NULL AND service_code IS NOT NULL AND ${HELD_ROYAL_MAIL_OPERATION}
      ORDER BY COALESCE(NULLIF(requested_at,0), updated_at), order_id LIMIT 1), ?) = ?`,
    args: [...args, orderId + (consignment ? "-C*" : "-B*"), serviceCode, serviceCode],
  };
}

const MIRRORED = ["state", "operation", "order_version", "shipping_fingerprint", "provider_id", "booking_connection",
  "booking_account_scope", "label_downloaded_at", "review_required", "requested_at", "checked_at", "destination_address",
  "destination_postcode", "service_code", "label_order_created_at", "updated_at"] as const;

const numberPath = "'$['||piece.key||']'";
const childReference = "substr(parent.order_id,1,35)||'-B'||(piece.key+1)";
const parentNumbers = "CASE WHEN json_valid(parent.package_numbers) THEN parent.package_numbers ELSE '[]' END";
const pieces = `FROM wholesale_royal_mail_shipments parent
    JOIN json_each(CASE WHEN json_valid(parent.package_weights) THEN parent.package_weights ELSE '[]' END) piece`;
const validParent = `parent.provider_id>0 AND parent.consignment_of IS NULL AND parent.state IN ('created','labelled','dispatched')
    AND json_array_length(${parentNumbers})=json_array_length(CASE WHEN json_valid(parent.package_weights) THEN parent.package_weights ELSE '[]' END)
    AND json_array_length(${parentNumbers}) BETWEEN 2 AND 50 AND piece.type='integer' AND piece.value BETWEEN 1 AND 30000
    AND json_type(${parentNumbers},${numberPath})='text'
    AND NOT EXISTS (SELECT 1 FROM json_each(${parentNumbers}) number WHERE number.type<>'text')`;
const failedIndependent = `consignment_of IS NULL AND NOT ${HELD_ROYAL_MAIL_OPERATION}`;
const identityChanged = `operation IS NOT excluded.operation OR tracking_number IS NOT excluded.tracking_number
  OR provider_id IS NOT excluded.provider_id OR booking_connection IS NOT excluded.booking_connection`;

/** Mirror the committed carrier identities. A definitively unsent/refused independent draft may be replaced. */
export function syncConsignmentStatement(env: Env, orderId: string) {
  return env.DB.prepare(`INSERT INTO wholesale_royal_mail_shipments
    (order_id,${MIRRORED.join(",")},weight_grams,tracking_number,consignment_of)
    SELECT ${childReference},${MIRRORED.map(field => "parent." + field).join(",")},piece.value,
      json_extract(${parentNumbers},${numberPath}),parent.order_id ${pieces}
    WHERE parent.order_id GLOB ? AND ${validParent}
    ON CONFLICT(order_id) DO UPDATE SET ${MIRRORED.map(field => field + "=excluded." + field).join(",")},
      weight_grams=excluded.weight_grams,tracking_number=excluded.tracking_number,consignment_of=excluded.consignment_of,
      candidate_provider_id=NULL,recovery_due_at=NULL,refresh_after=NULL,request_problem=NULL,problem=NULL,retired_operation=NULL,
      carrier_status=CASE WHEN ${identityChanged} THEN NULL ELSE carrier_status END,
      carrier_event_at=CASE WHEN ${identityChanged} THEN NULL ELSE carrier_event_at END
    WHERE consignment_of=excluded.consignment_of OR (${failedIndependent})`).bind(orderId + "-C*");
}

export async function syncConsignment(env: Env, orderId: string) {
  await syncConsignmentStatement(env, orderId).run();
}

/** Repair parents saved by older Workers without box rows, or interrupted immediately after changing a label. */
export async function repairConsignmentMirrors(env: Env) {
  const { results } = await env.DB.prepare(`SELECT DISTINCT substr(parent.order_id,1,35) AS order_id ${pieces}
    WHERE parent.order_id GLOB 'WS-*-C*' AND ${validParent}
      AND NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments WHERE order_id=${childReference}
        AND NOT (${failedIndependent}) AND (consignment_of IS NOT parent.order_id OR (
          operation=parent.operation AND tracking_number IS json_extract(${parentNumbers},${numberPath})
          AND provider_id IS parent.provider_id AND booking_connection IS parent.booking_connection
          AND label_downloaded_at IS parent.label_downloaded_at AND review_required=parent.review_required
          AND state=parent.state AND weight_grams=piece.value AND shipping_fingerprint IS parent.shipping_fingerprint
          AND destination_address IS parent.destination_address AND destination_postcode IS parent.destination_postcode)))
    ORDER BY order_id LIMIT 4`).all<{ order_id: string }>();
  if (results.length) await env.DB.batch(results.map(({ order_id }) => syncConsignmentStatement(env, order_id)));
}
