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
