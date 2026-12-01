// Historical shipment events can describe pre-advice before a physical parcel scan.
export type RoyalMailScanState = "awaiting" | "in_transit" | "exception" | "returned" | "delivered" | "unknown";

export function royalMailScanState(description: string | null): RoyalMailScanState {
  const normalise = (text: string | null | undefined) => (text || "").trim().toLowerCase().replace(/[_-]/g, " ");
  const text = normalise(description);
  if (/^(?:(?:your |the )?item (?:has been |was )?)?(?:returned to (?:the )?sender|delivered (?:back )?to (?:the )?sender)[.!]?$/.test(text)) return "returned";
  if (/^forwarded\s+mis sort$/.test(text)) return "exception";
  if (/\b(?:delivery attempted|attempted delivery|delivery exception|unable to deliver|could not deliver|couldn't deliver|not (?:yet )?delivered|delivery not successful|tried to deliver|delivered (?:back |returned )?to (?:the )?sender|delivery refused|address (?:incomplete|inaccessible)|returned to sender|returning to sender|delivery failed|addressee gone away|no answer)\b/.test(text)) return "exception";
  if (/^(?:item )?delivered[.!]?$|^(?:item )?delivered (?:to (?:recipient|addressee|neighbou?r|a? ?safe ?place)|and signed for)(?:\b|$)/.test(text)) return "delivered";
  if (/\b(?:sender (?:has |is )?(?:prepar\w*|dispatched|despatched|dispatching|despatching)|we.re expecting|we.re waiting|pre advice|advised|label (?:created|generated)|electronic notification|information received)\b/.test(text)) return "awaiting";
  if (/\b(?:accepted at|received at|item received|(?:accepted|collected) by royal mail|arrived at|in transit|out for delivery|due to be delivered today|ready for collection)\b/.test(text)) return "in_transit";
  return "unknown";
}

export function royalMailBookingReturnAt(status: string | null, event: string | null, bookingStart: number, now: number) {
  if (bookingStart <= 0 || royalMailScanState(status) !== "returned") return null;
  const at = Date.parse(event ?? "");
  return at >= bookingStart && at <= now ? at : null;
}

export interface RoyalMailDeliveryEvidence {
  booking_start: number | null; label_printed: number | null;
  carrier_status: string | null; carrier_event_at: string | null;
  public_returned?: number | null;
  public_status: string | null; public_since: number | null; public_observed: number | null; public_checked: number | null;
}

// The caller joins only observations for the current booking and tracking reference.
export function royalMailDeliveredFields(shipment: string, page?: string, asJson = false) {
  const fields: Record<keyof RoyalMailDeliveryEvidence, string> = {
    booking_start: `coalesce(nullif(${shipment}.requested_at,0),${shipment}.label_downloaded_at)`,
    label_printed: `${shipment}.label_downloaded_at`,
    carrier_status: `${shipment}.carrier_status`,
    carrier_event_at: `${shipment}.carrier_event_at`,
    public_returned: page ? `${page}.returned_at` : "NULL",
    public_status: page ? `${page}.status` : "NULL",
    public_since: page ? `${page}.status_since_at` : "NULL",
    public_observed: page ? `${page}.observed_at` : "NULL",
    public_checked: page ? `${page}.checked_at` : "NULL",
  };
  const entries = Object.entries(fields);
  return asJson ? `json_object(${entries.map(([key,sql]) => `'${key}',${sql}`).join(",")})` :
    entries.map(([key,sql]) => `${sql} AS ${key}`).join(",");
}

type ParcelProgressStage = "delivered" | "in_transit" | "exception" | "returned";
const stagePriority = { delivered: 1, in_transit: 2, exception: 3, returned: 4 };

type ProgressEvidence = { stage: ParcelProgressStage; at: number; source: "booking" | "public" };

export function royalMailParcelEvidence(row: RoyalMailDeliveryEvidence, now = Date.now()): ProgressEvidence | null {
  const start = row.booking_start ?? 0;
  if (start <= 0 || start > now) return null;
  function eligible(status: string | null, at: number, checked: number | null, source: ProgressEvidence["source"]): ProgressEvidence | null {
    if (!checked || checked > now || !(at >= start && at <= checked)) return null;
    const stage = status === "in-transit" || status === "out-for-delivery" ? "in_transit" : status;
    return stage === "delivered" || stage === "in_transit" || stage === "exception" || stage === "returned" ? { stage, at, source } : null;
  }
  const booking = eligible(royalMailScanState(row.carrier_status), Date.parse(row.carrier_event_at ?? ""), now, "booking");
  // The public page gives no destination or event time for its generic Delivered icon.
  // It cannot overturn a timestamped return on this booking.
  if (booking?.stage === "returned") return booking;
  // Rereading ordinary progress cannot overturn a dated delivery.
  if (booking?.stage === "delivered" && !row.public_returned && (row.public_status === "in-transit" || row.public_status === "out-for-delivery")) return booking;
  const since = row.public_since ?? row.public_observed;
  if (!row.label_printed || row.label_printed < start || !since || since < row.label_printed || !row.public_observed ||
      since > row.public_observed || !row.public_checked || row.public_observed > row.public_checked) return booking;
  if (row.public_returned && row.public_returned >= start && row.public_returned <= row.public_observed) {
    return { stage: "returned", at: row.public_returned, source: "public" };
  }
  const page = eligible(row.public_status, since, row.public_checked, "public");
  if (!page) return booking;
  if (!booking || page.at > booking.at || page.at === booking.at && stagePriority[page.stage] > stagePriority[booking.stage]) return page;
  return booking;
}

export function royalMailParcelStage(row: RoyalMailDeliveryEvidence, now = Date.now()) {
  return royalMailParcelEvidence(row, now)?.stage ?? null;
}

export function royalMailParcelDelivered(row: RoyalMailDeliveryEvidence, now = Date.now()) {
  return royalMailParcelStage(row, now) === "delivered";
}

// SQL aliases passed by the application's fixed queries. Changing any booking identity
// field invalidates the old evidence, including a new provider ID for the same number.
export function royalMailCustodyJoin(shipment: string, custody: string) {
  return `${custody}.shipment_id=${shipment}.order_id AND ${custody}.booking_operation=${shipment}.operation
    AND ${custody}.provider_id=${shipment}.provider_id AND ${custody}.number=${shipment}.tracking_number
    AND ${custody}.booking_connection=${shipment}.booking_connection`;
}

// The index starts with the barcode. Finding a second distinct assignment is sufficient.
export function reusedRoyalMailReference(shipment: string) {
  return `EXISTS(SELECT 1 FROM wholesale_royal_mail_reference_bookings WHERE number=${shipment}.tracking_number LIMIT 1 OFFSET 1)`;
}

// Carrier order IDs are unique within one Click & Drop account. A consignment
// parent and its mirrored boxes share that order ID and the first box's barcode.
export function ambiguousRoyalMailBooking(shipment: string) {
  const other = `duplicate.order_id<>${shipment}.order_id AND duplicate.provider_id>0
    AND coalesce(duplicate.consignment_of,duplicate.order_id)<>coalesce(${shipment}.consignment_of,${shipment}.order_id)`;
  return `(EXISTS(SELECT 1 FROM wholesale_royal_mail_shipments duplicate WHERE ${other}
      AND duplicate.tracking_number=${shipment}.tracking_number)
    OR EXISTS(SELECT 1 FROM wholesale_royal_mail_shipments duplicate WHERE ${other}
      AND duplicate.booking_connection=${shipment}.booking_connection AND duplicate.provider_id=${shipment}.provider_id)
    OR ${reusedRoyalMailReference(shipment)})`;
}

export function royalMailCustodyTime(shipment: string, custody: string) {
  const start = `coalesce(nullif(${shipment}.requested_at,0),${shipment}.label_downloaded_at)`;
  return `${start}>0 AND ${custody}.event_at BETWEEN ${start} AND ${custody}.observed_at`;
}
