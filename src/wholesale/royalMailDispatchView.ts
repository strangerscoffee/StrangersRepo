import type { Env } from "../http";
import { publicTrackingAvailable } from "../workers/royalMailTrackingClient";
import { royalMailTrackingNumber } from "../royalMail";
import type { loadRoyalMailConnections } from "../royalMailAppSettings";
import { bookingConnection } from "../royalMailRecovery";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailCustodyTime, royalMailDeliveredFields, royalMailParcelEvidence, royalMailParcelStage, type RoyalMailDeliveryEvidence } from "../royalMailScanState";
import { currentRoyalMailConsignment } from "../royalMailShipmentOrder";
import { savedRoyalMailTrackingLinkMatches } from "./royalMailTrackingLink";
import { trackingCheckFailureSource } from "./trackingCheckHistory";

type ScanParcelState = "preparing" | "review" | "received" | "unavailable" | "overdue" | "awaiting";
type ParcelEvidence = {
  providerId: number | null; trackingNumber: string | null; bookingConnection: string | null;
  labelDownloadedAt: number | null; receivedAt: number | null; changed?: boolean;
  ambiguous?: boolean; publicResult?: string | null;
};

export function publicTrackingEnabled(env: Env) {
  return publicTrackingAvailable(env);
}

// A terminal page observation alone is insufficient to record financial dispatch.
export function dispatchIssue(row: RoyalMailDeliveryEvidence, received: boolean, now = Date.now()) {
  const event = royalMailParcelEvidence(row, now);
  if (event?.stage === "returned" || event?.stage === "exception") return {kind:event.stage, event};
  if (!received && event?.source === "public" && event.stage === "delivered") return {kind:"delivery_review" as const, event};
  return null;
}

export function parcelScanStage(piece: ParcelEvidence, account: string | null, publicEnabled: boolean, now = Date.now()): ScanParcelState {
  if (piece.changed || piece.ambiguous) return "review";
  if (!piece.providerId) return "preparing";
  if (piece.receivedAt && piece.receivedAt > 0 && piece.receivedAt <= now) return "received";
  if (!piece.labelDownloadedAt) return "preparing";
  if (!account || piece.bookingConnection !== account || !piece.trackingNumber) return "unavailable";
  const publicAvailable = publicEnabled && (piece.publicResult == null || piece.publicResult === "observed") &&
    royalMailTrackingNumber(piece.trackingNumber) === piece.trackingNumber;
  if (!publicAvailable) return "unavailable";
  return now - piece.labelDownloadedAt >= 86_400_000 ? "overdue" : "awaiting";
}

export function joinRoyalMailDispatchCustody(shipment: string, custody: string) {
  return `LEFT JOIN wholesale_royal_mail_custody ${custody} ON ${royalMailCustodyJoin(shipment,custody)}
      AND ${royalMailCustodyTime(shipment,custody)}`;
}

type ViewOrder = { status: string; dispatchSource?: string; dispatchedAt?: number; lastCarrierDispatchAt?: number; trackingUrl?: string };
type ViewShipment = {
  operation: string; state: string; provider_id: number | null; booking_connection: string | null;
  tracking_number: string | null; label_downloaded_at: number | null; destination_address: string | null; destination_postcode: string | null;
};
type RequestedPiece = { id: string; number: number; shipment: ViewShipment | null; changed: boolean };
type EvidenceRow = RoyalMailDeliveryEvidence & {
  id: string; operation: string; provider: number; connection: string | null; number: string | null; verified: number;
  received: number | null; ambiguous: number;
  current_consignment: number; public_reason?: string | null; public_result?: string | null;
  public_source?: "browser" | "carrier" | "parcel" | null;
};

export async function readRoyalMailDispatchView(env: Env, order: ViewOrder, pieces: RequestedPiece[],
  connections: Awaited<ReturnType<typeof loadRoyalMailConnections>>, allowPublicTracking = false) {
  const booked = new Set(pieces.flatMap(({id,shipment}) => shipment?.provider_id && ["labelled","dispatched"].includes(shipment.state) ? [id] : []));
  const account = booked.size && connections.booking.key ? await bookingConnection(connections.booking.key) : null;
  const evidence = new Map<string,EvidenceRow>();
  const publicTracking = allowPublicTracking && publicTrackingEnabled(env) && !!account;
  if (booked.size) {
    const publicFields = publicTracking ? `, c.last_result public_result, c.unavailable_reason public_reason,
      ${trackingCheckFailureSource("c")} public_source` : "";
    const publicJoin = publicTracking ? `LEFT JOIN wholesale_royal_mail_public_tracking c
      ON ${royalMailCustodyJoin("s","c")} AND s.booking_connection=?` : "";
    const { results } = await env.DB.prepare(`SELECT s.order_id id,s.operation,s.provider_id provider,s.tracking_number number,
      s.booking_connection connection,(s.review_required=0 AND s.state IN ('labelled','dispatched')) verified,
      e.event_at received,${ambiguousRoyalMailBooking("s")} ambiguous,
      ${currentRoyalMailConsignment} current_consignment,${royalMailDeliveredFields("s",publicTracking ? "c" : undefined)}${publicFields}
      FROM wholesale_royal_mail_shipments s ${joinRoyalMailDispatchCustody("s","e")} ${publicJoin}
      WHERE s.order_id IN (SELECT value FROM json_each(?))`).bind(...(publicTracking ? [account] : []),JSON.stringify([...booked])).all<EvidenceRow>();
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
      receivedAt, ambiguous: !!row?.ambiguous, publicResult: row?.public_result,
    },account,publicTracking);
    const currentDelivery = order.status === "Ready" || order.status === "Dispatched" && (pieces.length > 1
      ? !order.trackingUrl
      : savedRoyalMailTrackingLinkMatches(order.trackingUrl, row?.number));
    const currentBooking = currentDelivery && allowPublicTracking && same &&
      state !== "review" && !!row.current_consignment && !!row.number && royalMailTrackingNumber(row.number) === row.number &&
      !(order.status === "Ready" && order.lastCarrierDispatchAt && row.booking_start && order.lastCarrierDispatchAt >= row.booking_start);
    const delivered = currentBooking && royalMailParcelStage(row) === "delivered";
    const issue = currentBooking && row.connection === account
      ? dispatchIssue(row, order.status !== "Ready" || state === "received") : null;
    // A generic page summary cannot override explicit evidence that a parcel came back.
    const pageStatus = issue?.kind === "returned"
      ? (issue.event.source === "public" ? "returned" : null) : row?.public_status;
    const publicObservation = currentBooking && row.public_checked && row.public_result
      ? { status: pageStatus ?? null, observedAt: pageStatus === "returned" ? issue?.event.at : row.public_observed ?? null, checkedAt: row.public_checked, result: row.public_result,
          ...(row.public_reason ? { reason: row.public_reason } : {}), ...(row.public_source && { source: row.public_source }) }
      : null;
    return { number, state, receivedAt: state === "received" ? receivedAt : null,
      ...(issue && { issue: issue.kind }), ...(delivered && { delivered: true }), ...(publicObservation && { publicTracking: publicObservation }) };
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
