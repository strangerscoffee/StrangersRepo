import type { Env } from "../http";
import { royalMailTrackingNumber, royalMailTrackingV2Number } from "../royalMail";
import type { loadRoyalMailConnections } from "../royalMailAppSettings";
import { bookingConnection } from "../royalMailRecovery";
import { readRoyalMailTrackingRejection, royalMailScanScope } from "../royalMailScanScope";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailCustodyTime, royalMailDeliveredFields, royalMailParcelDelivered, type RoyalMailDeliveryEvidence } from "../royalMailScanState";
import { currentRoyalMailConsignment } from "../royalMailShipmentOrder";

type ScanParcelState = "preparing" | "review" | "received" | "unavailable" | "overdue" | "awaiting";
type ParcelEvidence = {
  providerId: number | null; trackingNumber: string | null; bookingConnection: string | null;
  labelDownloadedAt: number | null; receivedAt: number | null; changed?: boolean;
  ambiguous?: boolean; unavailableSince?: number | null; publicResult?: string | null;
};

export function publicTrackingEnabled(env: Env) {
  return env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING === "yes" && !!env.ROYAL_MAIL_BROWSER;
}

export function parcelScanStage(piece: ParcelEvidence, account: string | null, trackingEnabled: boolean, publicEnabled: boolean, now = Date.now()): ScanParcelState {
  if (piece.changed || piece.ambiguous) return "review";
  if (!piece.providerId) return "preparing";
  if (piece.receivedAt && piece.receivedAt > 0 && piece.receivedAt <= now) return "received";
  if (!piece.labelDownloadedAt) return "preparing";
  if (!account || piece.bookingConnection !== account || !piece.trackingNumber) return "unavailable";
  const apiAvailable = trackingEnabled && !piece.unavailableSince && royalMailTrackingV2Number(piece.trackingNumber) === piece.trackingNumber;
  const publicAvailable = publicEnabled && (piece.publicResult == null || piece.publicResult === "observed") &&
    royalMailTrackingNumber(piece.trackingNumber) === piece.trackingNumber;
  if (!apiAvailable && !publicAvailable) return "unavailable";
  return now - piece.labelDownloadedAt >= 86_400_000 ? "overdue" : "awaiting";
}

// Aliases come from fixed application queries. The scan-check placeholder is scoped to the current credentials.
export function joinRoyalMailDispatchEvidence(shipment: string, custody: string, checks: string) {
  return `LEFT JOIN wholesale_royal_mail_custody ${custody} ON ${royalMailCustodyJoin(shipment,custody)}
      AND ${royalMailCustodyTime(shipment,custody)}
      LEFT JOIN wholesale_royal_mail_scan_checks ${checks} ON ${checks}.shipment_id=${shipment}.order_id
      AND ${checks}.booking_operation=${shipment}.operation AND ${checks}.provider_id=${shipment}.provider_id
      AND ${checks}.number=${shipment}.tracking_number AND ${checks}.connection_scope=?`;
}

type ViewOrder = { status: string; dispatchSource?: string; dispatchedAt?: number; lastCarrierDispatchAt?: number; trackingUrl?: string };
type ViewShipment = {
  operation: string; state: string; provider_id: number | null; booking_connection: string | null;
  tracking_number: string | null; label_downloaded_at: number | null; destination_address: string | null; destination_postcode: string | null;
};
type RequestedPiece = { id: string; number: number; shipment: ViewShipment | null; changed: boolean };
type EvidenceRow = RoyalMailDeliveryEvidence & {
  id: string; operation: string; provider: number; connection: string | null; number: string | null; verified: number;
  received: number | null; unavailable: number | null; ambiguous: number;
  current_consignment: number; public_reason?: string | null; public_result?: string | null;
};

export async function readRoyalMailDispatchView(env: Env, order: ViewOrder, pieces: RequestedPiece[],
  connections: Awaited<ReturnType<typeof loadRoyalMailConnections>>, allowPublicTracking = false) {
  const booked = new Set(pieces.flatMap(({id,shipment}) => shipment?.provider_id && ["labelled","dispatched"].includes(shipment.state) ? [id] : []));
  const [scope,account] = booked.size ? await Promise.all([royalMailScanScope(connections),
    connections.booking.key ? bookingConnection(connections.booking.key) : null]) : [null,null];
  const tracking = !!scope && await readRoyalMailTrackingRejection(env, scope) === null;
  const evidence = new Map<string,EvidenceRow>();
  const publicTracking = allowPublicTracking && publicTrackingEnabled(env) && !!account;
  if (booked.size) {
    const publicFields = publicTracking ? ", p.last_result public_result, p.unavailable_reason public_reason" : "";
    const publicJoin = publicTracking ? `LEFT JOIN wholesale_royal_mail_public_tracking p
      ON ${royalMailCustodyJoin("s","p")} AND s.booking_connection=?` : "";
    const { results } = await env.DB.prepare(`SELECT s.order_id id,s.operation,s.provider_id provider,s.tracking_number number,
      s.booking_connection connection,(s.review_required=0 AND s.state IN ('labelled','dispatched')) verified,
      e.event_at received,c.unavailable_at unavailable,${ambiguousRoyalMailBooking("s")} ambiguous,
      ${currentRoyalMailConsignment} current_consignment,${royalMailDeliveredFields("s","c",publicTracking ? "p" : undefined)}${publicFields}
      FROM wholesale_royal_mail_shipments s ${joinRoyalMailDispatchEvidence("s","e","c")} AND s.booking_connection=? ${publicJoin}
      WHERE s.order_id IN (SELECT value FROM json_each(?))`).bind(scope,account,...(publicTracking ? [account] : []),JSON.stringify([...booked])).all<EvidenceRow>();
    for (const row of results) evidence.set(row.id,row);
  }
  const destinations = new Set(pieces.flatMap(({shipment}) => shipment?.provider_id ? [
    JSON.stringify([shipment.destination_address?.trim().toLowerCase(),shipment.destination_postcode])
  ] : []));
  const conflictingLink = order.status === "Ready" && !!order.trackingUrl && (pieces.length !== 1 ||
    order.trackingUrl !== globalThis.SCWholesalePreparation.royalMailTrackingUrl(pieces[0]?.shipment?.tracking_number));
  const parcels = pieces.map(({id,number,shipment,changed}) => {
    const row = evidence.get(id);
    const same = !!shipment && !!row?.verified && row.operation === shipment.operation && row.provider === shipment.provider_id &&
      row.connection === shipment.booking_connection && row.number === shipment.tracking_number;
    const receivedAt = same ? row.received : null;
    const state = parcelScanStage({
      changed: changed || conflictingLink || destinations.size > 1 || booked.has(id) && !same,
      providerId: same ? row.provider : null, bookingConnection: shipment?.booking_connection ?? null,
      trackingNumber: shipment?.tracking_number ?? null, labelDownloadedAt: shipment?.label_downloaded_at ?? null,
      receivedAt, ambiguous: !!row?.ambiguous, unavailableSince: row?.unavailable, publicResult: row?.public_result,
    },account,tracking,publicTracking);
    const currentDelivery = order.status === "Ready" || order.status === "Dispatched" && (pieces.length > 1
      ? !order.trackingUrl
      : !!row?.number && order.trackingUrl === globalThis.SCWholesalePreparation.royalMailTrackingUrl(row.number));
    const currentBooking = currentDelivery && allowPublicTracking && same &&
      state !== "review" && !!row.current_consignment && !!row.number && royalMailTrackingNumber(row.number) === row.number &&
      !(order.status === "Ready" && order.lastCarrierDispatchAt && row.booking_start && order.lastCarrierDispatchAt >= row.booking_start);
    const delivered = currentBooking && royalMailParcelDelivered(row);
    const publicObservation = currentBooking && row.public_checked && row.public_result
      ? { status: row.public_status ?? null, observedAt: row.public_observed ?? null, checkedAt: row.public_checked, result: row.public_result,
          ...(row.public_reason ? { reason: row.public_reason } : {}) }
      : null;
    return { number, state, receivedAt: state === "received" ? receivedAt : null,
      ...(delivered && { delivered: true }), ...(publicObservation && { publicTracking: publicObservation }) };
  });
  const confirmed = parcels.filter(piece => piece.state === "received").length;
  const delivered = parcels.filter(piece => piece.delivered).length;
  const has = (state: ScanParcelState) => parcels.some(piece => piece.state === state);
  const previouslyDispatched = !!order.lastCarrierDispatchAt && confirmed === parcels.length &&
    parcels.every(piece => piece.receivedAt && piece.receivedAt <= order.lastCarrierDispatchAt!);
  const state = order.status === "Dispatched" ? "dispatched" : has("review") || previouslyDispatched ? "review" :
    has("preparing") ? "preparing" : confirmed === parcels.length ? "confirming" : confirmed ? "partial" :
    has("unavailable") ? "unavailable" : has("overdue") ? "overdue" : "awaiting";
  return { state, confirmed, total: parcels.length, parcels, ...(delivered && { deliveryProgress: { delivered, total: parcels.length } }), ...(order.status === "Dispatched" ? {
    source: order.dispatchSource === "royal_mail_scan" ? "royal_mail_scan" : "recorded", dispatchedAt: order.dispatchedAt ?? null,
  } : {}) };
}
