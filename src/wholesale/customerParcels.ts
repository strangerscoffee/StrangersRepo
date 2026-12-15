import { isPostalDelivery } from "../../public/wholesale/shipping.js";
import type { Env } from "../http";
import { readRoyalMailPolicy, loadRoyalMailConnections } from "../royalMailAppSettings";
import { packingBasis } from "../royalMailBoxContents";
import { bookingConnection } from "../royalMailRecovery";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailCustodyTime, royalMailDeliveredFields,
  royalMailParcelStage, royalMailScanState, type RoyalMailDeliveryEvidence } from "../royalMailScanState";
import { currentRoyalMailConsignment } from "../royalMailShipmentOrder";
import { shippingFingerprint } from "../wholesaleRoyalMail";
import { publicTrackingEnabled } from "./royalMailDispatchView";
import { savedRoyalMailTrackingLinkMatchesSql } from "./royalMailTrackingLink";

type OrderRef = { id: string; version: number; status: string };
type Order = OrderRef & Parameters<typeof shippingFingerprint>[0] & {
  preview?: boolean; skipped?: unknown; trackingUrl?: string; pence: number; deliveryPence?: number; totalPence?: number;
};

type ParcelStatus = "handed_over" | "awaiting_scan" | "in_transit" | "exception" | "returned" | "delivered" | "unknown";
interface CustomerParcel { number: number; count: number; trackingNumber: string | null; trackingUrl: string | null; status: ParcelStatus }
type DeliveryProgress = { delivered: number; total: number };

interface Row extends RoyalMailDeliveryEvidence {
  order_id: string; box_number: number; box_count: number; fingerprint: string | null;
  destination: string | null; packing_basis: string | null; shared_handover: number | null;
  order_data: string | null; provider_id: number | null; tracking_number: string | null;
  dispatched_by_scan: number | null;
}

function customerStage(row: Row, now: number): ParcelStatus {
  if (!row.provider_id) return "unknown";
  const stage = royalMailParcelStage(row, now);
  if (stage) return stage;
  const manual = royalMailScanState(row.carrier_status);
  if (row.dispatched_by_scan) return "in_transit";
  if (manual === "awaiting" || row.public_status === "awaiting" && !!row.label_printed && !!row.public_observed && !!row.public_checked &&
      row.public_observed >= row.label_printed && row.public_observed <= row.public_checked && row.public_checked <= now && !row.carrier_status) return "awaiting_scan";
  return row.carrier_status ? "unknown" : "handed_over";
}

function deliveryProgress(parcels: CustomerParcel[] | undefined): DeliveryProgress | undefined {
  if (!parcels?.length || parcels.length !== parcels[0].count) return;
  const delivered = parcels.filter(parcel => parcel.status === "delivered").length;
  if (delivered) return { delivered, total: parcels.length };
}

export function customerDeliveryFields(parcels: CustomerParcel[] | undefined) {
  const progress = deliveryProgress(parcels);
  return { ...(parcels && parcels.length > 1 ? { trackingUrl: "", trackingNumbers: parcels.flatMap(parcel => parcel.trackingNumber ? [parcel.trackingNumber] : []), deliveryParcels: parcels } : {}),
    ...(parcels?.length === 1 && parcels[0].count === 1 && parcels[0].status === "returned" && { deliveryIssue: "returned" }),
    ...(progress && { deliveryProgress: progress }) };
}

/** Match the same version, delivery method, current parcel plan and booking. A
 * multi-box plan retains its full denominator even when one label is under review. */
async function readDispatchedParcels(env: Env, requested: OrderRef[], owner?: { id: string; orders: Map<string, Order> }) {
  const deliveries = new Map<string, CustomerParcel[]>();
  const versions = Object.fromEntries(requested.filter(order => order.status === "Dispatched").map(order => [order.id, order.version]));
  if (!Object.keys(versions).length) return deliveries;

  const policy = await readRoyalMailPolicy(env);
  const connections = await loadRoyalMailConnections(env, policy);
  const account = connections.booking.key ? await bookingConnection(connections.booking.key) : null;
  const usePublic = !!account && publicTrackingEnabled(env);
  const publicJoin = usePublic ? `LEFT JOIN wholesale_royal_mail_public_tracking page ON active.account IS NOT NULL AND ${royalMailCustodyJoin("s", "page")}` : "";
  const now = Date.now();
  const { results } = await env.DB.prepare(`WITH active(account) AS (SELECT ? FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)
    SELECT o.id AS order_id, coalesce(plan.shipping_fingerprint,s.shipping_fingerprint) fingerprint,
    CASE WHEN plan.order_id IS NOT NULL AND s.provider_id IS NOT NULL THEN json_array(lower(trim(s.destination_address)),s.destination_postcode) END destination,
    json_extract(plan.contents,'$.basis') packing_basis, ((coalesce(json_extract(o.data,'$.dispatchSource'),'')<>'royal_mail_scan' AND s.label_downloaded_at IS NOT NULL)
        OR (json_extract(o.data,'$.dispatchSource')='royal_mail_scan' AND EXISTS(
        SELECT 1 FROM wholesale_royal_mail_custody c WHERE ${royalMailCustodyJoin("s","c")} AND ${royalMailCustodyTime("s","c")}))) shared_handover,
    coalesce(box.key+1,1) box_number, coalesce(json_array_length(plan.weights),1) box_count,
    ${owner ? "NULL" : "CASE WHEN coalesce(box.key,0)=0 THEN o.data END"} order_data, s.provider_id, s.tracking_number,
    ${royalMailDeliveredFields("s",usePublic ? "page" : undefined)},
    json_extract(o.data,'$.dispatchSource')='royal_mail_scan' AS dispatched_by_scan
    FROM json_each(?) requested JOIN wholesale_preview o ON o.kind='order' AND o.id=requested.key AND o.version=requested.value
    LEFT JOIN wholesale_royal_mail_box_plans plan ON plan.order_id=o.id LEFT JOIN json_each(plan.weights) box
    LEFT JOIN wholesale_royal_mail_shipments s ON s.order_id=CASE WHEN plan.order_id IS NULL THEN o.id ELSE o.id||'-B'||(box.key+1) END
      AND s.provider_id>0 AND s.review_required=0 AND s.state IN ('labelled','dispatched')
      AND (plan.order_id IS NULL OR (s.weight_grams=box.value AND s.shipping_fingerprint=plan.shipping_fingerprint))
      AND ${currentRoyalMailConsignment} AND NOT ${ambiguousRoyalMailBooking("s")}
    LEFT JOIN active ON s.booking_connection=active.account
    ${publicJoin}
    WHERE ${owner ? "json_extract(o.data,'$.customerId')=? AND" : "coalesce(json_extract(o.data,'$.customerId'),'')<>'' AND"}
      json_extract(o.data,'$.status')='Dispatched' AND json_type(o.data,'$.preview')='false'
      AND json_extract(o.data,'$.deletedAt') IS NULL AND coalesce(json_extract(o.data,'$.skipped'),0)=0
      AND lower(trim(json_extract(o.data,'$.delivery'))) IN ('delivery','courier')
      AND ((plan.order_id IS NOT NULL AND json_array_length(plan.weights) BETWEEN 2 AND 50 AND coalesce(json_extract(o.data,'$.trackingUrl'),'')='')
        OR (plan.order_id IS NULL AND ${savedRoyalMailTrackingLinkMatchesSql("json_extract(o.data,'$.trackingUrl')", "s.tracking_number")}))
    ORDER BY o.id, box.key`).bind(account, policy.version, JSON.stringify(versions), ...(owner ? [owner.id] : [])).all<Row>();

  const fingerprints = new Map<string, string>();
  const destinations = new Map<string, string>();
  for (const row of results) {
    const tracking = globalThis.SCWholesalePreparation.royalMailTrackingUrl(row.tracking_number);
    const observed = tracking ? customerStage(row, now) : "unknown";
    // A dated delivery or return event can confirm an externally printed label. A
    // pending box still needs the existing handover evidence before sharing its link.
    const share = !!row.shared_handover || observed === "delivered" || observed === "returned";
    const trackingUrl = share ? tracking : null;
    const status = share ? observed : "unknown";
    if (row.box_count === 1 && status !== "delivered" && status !== "returned") continue;
    if (!fingerprints.has(row.order_id)) {
      const order = owner?.orders.get(row.order_id) ?? (row.order_data && JSON.parse(row.order_data));
      if (!order) continue;
      fingerprints.set(row.order_id, row.packing_basis && row.packing_basis !== packingBasis(order) ? "" : await shippingFingerprint(order));
    }
    if (!row.fingerprint || row.fingerprint !== fingerprints.get(row.order_id)) continue;
    if (row.destination) {
      if (destinations.has(row.order_id) && destinations.get(row.order_id) !== row.destination) {
        // The current boxes disagree about their destination. Suppress the entire plan.
        fingerprints.set(row.order_id, "");
        deliveries.delete(row.order_id);
        continue;
      }
      destinations.set(row.order_id, row.destination);
    }
    const parcels = deliveries.get(row.order_id) ?? [];
    parcels.push({ number: row.box_number, count: row.box_count, trackingNumber: trackingUrl ? row.tracking_number : null, trackingUrl, status });
    deliveries.set(row.order_id, parcels);
  }
  return deliveries;
}

export function customerParcelDeliveries(env: Env, customerId: string, orders: Order[]) {
  const eligible = orders.filter(order => order.customerId === customerId && order.preview === false &&
    order.status === "Dispatched" && !order.skipped && isPostalDelivery(order.delivery));
  return readDispatchedParcels(env, eligible, { id: customerId, orders: new Map(eligible.map(order => [order.id, order])) });
}

/** Internal list callers have already authorized these exact orders. Resolve the
 * full order snapshot in the version-matched read, even for summary projections. */
export async function wholesaleDeliveryProgress(env: Env, orders: OrderRef[]) {
  const result = new Map<string, DeliveryProgress>();
  for (const [id, parcels] of await readDispatchedParcels(env, orders)) {
    const progress = deliveryProgress(parcels);
    if (progress) result.set(id, progress);
  }
  return result;
}
