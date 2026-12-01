// Tracking V2 summaries can describe pre-advice before a physical parcel scan.
export type RoyalMailScanState = "awaiting" | "in_transit" | "exception" | "delivered" | "unknown";

export function royalMailScanState(description: string | null, category?: string | null): RoyalMailScanState {
  const normalise = (text: string | null | undefined) => (text || "").trim().toLowerCase().replace(/[_-]/g, " ");
  const text = normalise(description);
  const group = normalise(category);
  if (/^forwarded\s+mis sort$/.test(text)) return "exception";
  if (/\b(?:delivery attempted|attempted delivery|delivery exception|unable to deliver|could not deliver|couldn't deliver|not (?:yet )?delivered|delivery not successful|tried to deliver|delivered (?:back |returned )?to (?:the )?sender|delivery refused|address (?:incomplete|inaccessible)|returned to sender|returning to sender|delivery failed|addressee gone away|no answer)\b/.test(text)) return "exception";
  if (/^(?:item )?delivered[.!]?$|^(?:item )?delivered (?:to (?:recipient|addressee|neighbou?r|a? ?safe ?place)|and signed for)(?:\b|$)/.test(text)) return "delivered";
  if (/\b(?:sender (?:has |is )?(?:prepar\w*|dispatched|despatched|dispatching|despatching)|we.re expecting|we.re waiting|pre advice|advised|label (?:created|generated)|electronic notification|information received)\b/.test(text)) return "awaiting";
  if (group === "delivered") return "delivered";
  if (["exception", "delivery exception", "delivery attempted", "attempted delivery", "undeliverable", "returned to sender"].includes(group)) return "exception";
  if (["pre advice", "pre transit", "advised", "label created"].includes(group)) return "awaiting";
  if (["in transit", "out for delivery", "ready for collection"].includes(group) ||
      /\b(?:accepted at|received at|item received|(?:accepted|collected) by royal mail|arrived at|in transit|out for delivery|due to be delivered today|ready for collection)\b/.test(text)) return "in_transit";
  return "unknown";
}

export interface RoyalMailDeliveryEvidence {
  booking_start: number | null; label_printed: number | null;
  carrier_status: string | null; carrier_event_at: string | null;
  scan_status: string | null; scan_description: string | null; scan_event: string | null; scan_checked: number | null;
  public_status: string | null; public_observed: number | null; public_checked: number | null;
}

// The caller joins only observations for the current booking and tracking reference.
export function royalMailDeliveredFields(shipment: string, scan: string, page?: string) {
  return `coalesce(nullif(${shipment}.requested_at,0),${shipment}.label_downloaded_at) booking_start,
    ${shipment}.label_downloaded_at label_printed, ${shipment}.carrier_status, ${shipment}.carrier_event_at,
    ${scan}.outcome scan_status, ${scan}.description scan_description, ${scan}.event_at scan_event, ${scan}.checked_at scan_checked,
    ${page ? page + ".status" : "NULL"} public_status, ${page ? page + ".observed_at" : "NULL"} public_observed,
    ${page ? page + ".checked_at" : "NULL"} public_checked`;
}

type ParcelProgressStage = "delivered" | "in_transit" | "exception";
const stagePriority = { delivered: 1, in_transit: 2, exception: 3 };

export function royalMailParcelStage(row: RoyalMailDeliveryEvidence, now = Date.now()): ParcelProgressStage | null {
  const start = row.booking_start ?? 0;
  if (start <= 0 || start > now) return null;
  let latestTime = 0, latestStage: ParcelProgressStage | null = null;
  function consider(status: string | null, time: number, checked: number | null) {
    if (!checked || checked > now || !(time >= start && time <= checked)) return;
    const stage = status === "in-transit" || status === "out-for-delivery" ? "in_transit" : status;
    if (stage !== "delivered" && stage !== "in_transit" && stage !== "exception") return;
    // Simultaneous contradictory events cannot confirm delivery.
    if (time > latestTime || time === latestTime && stagePriority[stage] > (latestStage ? stagePriority[latestStage] : 0)) {
      latestTime = time;
      latestStage = stage;
    }
  }
  consider(royalMailScanState(row.carrier_status), Date.parse(row.carrier_event_at ?? ""), now);
  const description = royalMailScanState(row.scan_description);
  // A broad DELIVERED category can accompany an attempted delivery or an
  // unrecognised event. Require the actual event to describe delivery.
  const scan = row.scan_status === "delivered" ? description : row.scan_status;
  consider(scan, Date.parse(row.scan_event ?? ""), row.scan_checked);
  if (row.label_printed && row.label_printed >= start && row.public_observed && row.public_observed >= row.label_printed) {
    consider(row.public_status, row.public_observed, row.public_checked);
  }
  return latestStage;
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

// Carrier order IDs are unique within one Click & Drop account. A tracking number
// shared by two parcels cannot identify which one Royal Mail scanned.
// A consignment's booking row and its boxes' rows (consignment_of) share one booking and the first box's number:
// they are one booking, not a duplicate.
export function ambiguousRoyalMailBooking(shipment: string) {
  const other = `duplicate.order_id<>${shipment}.order_id AND duplicate.provider_id>0
    AND coalesce(duplicate.consignment_of,duplicate.order_id)<>coalesce(${shipment}.consignment_of,${shipment}.order_id)`;
  return `(EXISTS(SELECT 1 FROM wholesale_royal_mail_shipments duplicate WHERE ${other}
      AND duplicate.tracking_number=${shipment}.tracking_number)
    OR EXISTS(SELECT 1 FROM wholesale_royal_mail_shipments duplicate WHERE ${other}
      AND duplicate.booking_connection=${shipment}.booking_connection AND duplicate.provider_id=${shipment}.provider_id))`;
}

export function royalMailCustodyTime(shipment: string, custody: string) {
  const start = `coalesce(nullif(${shipment}.requested_at,0),${shipment}.label_downloaded_at)`;
  return `${start}>0 AND ${custody}.event_at BETWEEN ${start} AND ${custody}.observed_at`;
}

// Categories describe the whole journey and can say IN_TRANSIT for sender pre-advice.
// Only explicit descriptions of completed carrier events prove physical possession.
export function royalMailPhysicalScan(description: string | null, category: string | null, code: string | null) {
  const name = (description ?? "").trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").replace(/[.!]$/, "");
  const group = (category ?? "").trim().toLowerCase().replace(/[_-]/g, " ");
  if (!name || /\b(?:not|no|never|awaiting|expect(?:ed|ing)?|wait(?:ing)?|will|scheduled|due|sender|advi[cs]e?d?|notification|information|electronic|partner|label|manifest)\b/.test(name) ||
    /\b(?:pre transit|pre advice|advised|awaiting|expected|label created|exception|undeliverable|returned)\b/.test(group) ||
    (code && !/^[A-Z0-9_-]{1,20}$/.test(code))) return false;
  // Royal Mail Tracking V2 documents EVNMI / "Forwarded - Mis-sort" as an in-network event.
  if (code === "EVNMI" || name === "forwarded - mis-sort") return code === "EVNMI" && name === "forwarded - mis-sort" && group === "in transit";
  const delivered = /^(?:item )?delivered(?: to (?:recipient|addressee|neighbou?r|(?:a )?safe ?place)| and signed for)?$/.test(name);
  if (delivered || group === "delivered" || code === "EVNDL") return delivered && (!group || group === "delivered");
  if (group && !["in transit","out for delivery","accepted","collected"].includes(group)) return false;
  if (name === "item received" || name === "out for delivery" || /^(?:item )?(?:accepted|collected) by royal mail$/.test(name)) return true;
  return /^(?:item )?(?:received|accepted|arrived) at (?:(?:a |the )?post office|(?:the )?depot|(?:[a-z0-9 &'-]+ )?(?:mail centre|delivery office|mc|do))$/.test(name);
}
