import { type Env, invalid, json } from "../http";
import { ukDay } from "../insightsMath";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { DECLINED_POSTAGE, HELD_FAILED_SHIPMENT, RETIRED_POSTAGE_TEST } from "../royalMailBookingState";
import { bookingConnection } from "../royalMailRecovery";
import { royalMailCollectionCutoff } from "../royalMailSetupChecks";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailCustodyTime, royalMailDeliveredFields, type RoyalMailDeliveryEvidence } from "../royalMailScanState";
import { dispatchIssue, publicTrackingEnabled } from "./royalMailDispatchView";
import { royalMailOrderChanged } from "../wholesaleRoyalMail";
import { currentRoyalMailConsignment, WHOLESALE_SHIPMENT_REFERENCE } from "../royalMailShipmentOrder";
import { elapsedCutoff } from "./collectionCutoff";

const DAY = 86_400_000;
const kinds = ["booking","collection","no_scan","exception","returned","delivery_review"] as const;
const cursorPattern = new RegExp(`^(all|${kinds.join("|")}):(${WHOLESALE_SHIPMENT_REFERENCE})$`);
type Kind = typeof kinds[number];
const parent = "substr(s.order_id,1,35)";
const joinOrder = `JOIN wholesale_preview o ON o.kind='order' AND o.id=${parent}`;
const realDelivery = `json_type(o.data,'$.preview')='false' AND json_extract(o.data,'$.deletedAt') IS NULL
  AND COALESCE(json_extract(o.data,'$.skipped'),0)=0 AND COALESCE(json_extract(o.data,'$.customerId'),'')<>''
  AND lower(trim(json_extract(o.data,'$.delivery'))) IN ('delivery','courier')`;
const status = "json_extract(o.data,'$.status')";
const bookingStart = "coalesce(nullif(s.requested_at,0),s.label_downloaded_at)";
const handover = "json_extract(o.data,'$.dispatchedAt')";
const dispatchDay = "json_extract(o.data,'$.dispatchDate')";
const confirmed = "s.provider_id>0 AND s.review_required=0 AND s.state IN ('labelled','dispatched')";
const unambiguous = `NOT ${ambiguousRoyalMailBooking("s")}`;
const joinCustody = `LEFT JOIN wholesale_royal_mail_custody e ON ${royalMailCustodyJoin("s","e")}
  AND ${royalMailCustodyTime("s","e")} AND ${unambiguous}`;
const currentParcel = `((s.order_id=o.id AND NOT EXISTS(SELECT 1 FROM wholesale_royal_mail_box_plans p WHERE p.order_id=o.id))
  OR EXISTS(SELECT 1 FROM wholesale_royal_mail_box_plans p JOIN json_each(p.weights) box
    WHERE p.order_id=o.id AND s.order_id=o.id||'-B'||(box.key+1) AND s.weight_grams=box.value
    AND s.shipping_fingerprint=p.shipping_fingerprint))`;
// A manually dispatched order may use a different carrier even after a Royal Mail label was booked.
const handedToRoyalMail = `(${currentParcel} AND ((s.order_id=o.id AND json_extract(o.data,'$.trackingUrl')=
    'https://www.royalmail.com/track-your-item#/tracking-results/'||s.tracking_number)
  OR (s.order_id<>o.id AND coalesce(json_extract(o.data,'$.trackingUrl'),'')='')))`;
const ready = `(${status}='Ready' AND ${currentParcel} AND (coalesce(json_extract(o.data,'$.trackingUrl'),'')=''
  OR (s.order_id=o.id AND json_extract(o.data,'$.trackingUrl')='https://www.royalmail.com/track-your-item#/tracking-results/'||s.tracking_number)))`;
const monitored = `(${ready} OR (${status}='Dispatched' AND ${handedToRoyalMail}))`;
// The monitor and review queue use the same live order, booking and parcel identity.
export const monitoredRoyalMailOrders = `wholesale_royal_mail_shipments s ${joinOrder}`;
export const eligibleRoyalMailParcel = `${confirmed} AND ${realDelivery} AND ${monitored} AND ${unambiguous}`;
export const publicTrackingNumberSql = `length(s.tracking_number) IN (9,11,13,14,16,21) AND s.tracking_number NOT GLOB '*[^0-9A-Z]*'
  AND (s.tracking_number GLOB '*[0-9]*' OR (length(s.tracking_number)=21 AND s.tracking_number NOT GLOB '*[^A-F]*'))`;
const scanProblem = `CASE
  WHEN ${ambiguousRoyalMailBooking("s")} THEN 'duplicate'
  WHEN inputs.enabled=0 OR s.booking_connection IS NOT inputs.account THEN 'connection'
  WHEN coalesce((${publicTrackingNumberSql}),0)=0 THEN 'number'
  WHEN pt.last_result IS NOT NULL AND pt.last_result<>'observed' THEN 'outage' END`;

interface Issue {
  progress_evidence: string | null; progress_order: string | null; order_version: number; shipping_fingerprint: string | null;
  exception_text?: string; custody_at: number | null; box_count: number | null;
  shipment_id: string; id: string; business: string; version: number; kind: Kind; at: number; checked: number | null;
  tracking_number: string | null; carrier_status: string | null; state: string; problem: string | null;
  scan_problem: string | null; order_status: string; dispatch_day: string | null; request_problem:string | null; review_required: number;
}
export async function listDeliveryAttention(req: Request, env: Env) {
  if (req.method !== "GET") return json({code:"method_not_allowed", message:"Use GET to read delivery issues."},405,{Allow:"GET"});
  const params = new URL(req.url).searchParams;
  const kind = params.get("kind") || "all";
  const limit = params.get("limit") ?? "40";
  if (kind !== "all" && !kinds.includes(kind as Kind)) throw invalid("Choose a delivery issue.");
  if (!/^\d{1,2}$/.test(limit) || +limit < 1 || +limit > 80) throw invalid("Choose between 1 and 80 deliveries.");
  const cursor = params.get("cursor");
  const after = cursor && cursorPattern.exec(cursor);
  if (cursor !== null && (!after || after[1] !== kind)) throw invalid("Reload the delivery issues before loading more.");
  const policy = await readRoyalMailPolicy(env);
  const connections = await loadRoyalMailConnections(env, policy);
  const [cutoff, account] = await Promise.all([royalMailCollectionCutoff(env,policy,connections),
    connections.booking.key ? bookingConnection(connections.booking.key) : null]);
  const now = Date.now();
  const due = cutoff && elapsedCutoff(cutoff,now);
  const publicEnabled = !!account && publicTrackingEnabled(env);
  const inspectProgress = `s.booking_connection=inputs.account AND ${publicTrackingNumberSql}
    AND (s.carrier_event_at IS NOT NULL OR pt.status='exception' OR pt.returned_at IS NOT NULL OR (pt.status='delivered' AND ${status}='Ready' AND e.shipment_id IS NULL))
    AND ${confirmed} AND ${monitored} AND ${currentRoyalMailConsignment} AND ${unambiguous}
    AND (${status}<>'Ready' OR coalesce(json_extract(o.data,'$.lastCarrierDispatchAt'),0)<${bookingStart})`;
  // Keyset by immutable parcel reference. SQL filters before limiting, across both original and box bookings.
  const selection = env.DB.prepare(`WITH inputs AS (SELECT ? account, ? enabled), issues AS (
    SELECT s.order_id shipment_id,o.id,o.version,json_extract(o.data,'$.business') business,
      s.state,s.review_required,s.problem,s.request_problem,s.tracking_number,s.carrier_status,pt.checked_at scan_checked,
      s.order_version,s.shipping_fingerprint,e.event_at custody_at,
      CASE WHEN ${inspectProgress} THEN ${royalMailDeliveredFields("s","pt",true)} END progress_evidence,
      CASE WHEN ${inspectProgress} THEN o.data END progress_order,
      (SELECT json_array_length(weights) FROM wholesale_royal_mail_box_plans WHERE order_id=o.id) box_count,
      s.checked_at booking_checked,${status} order_status, ${scanProblem} scan_problem,
      ${dispatchDay} dispatch_day,s.requested_at,s.updated_at,s.label_downloaded_at,${handover} handover,
      CASE
      WHEN s.consignment_of IS NULL AND (s.state='review' OR (s.state='booking' AND s.requested_at>0) OR ${HELD_FAILED_SHIPMENT.replace(/\bprovider_id\b/g,"s.provider_id")}
        OR (s.state='failed' AND ${status}='Ready' AND instr(s.problem,?)=1)
        OR s.review_required=1 OR (s.state='created' AND coalesce(s.problem,'')<>'')) THEN 'booking'
      WHEN ${confirmed} AND ${ready} AND e.shipment_id IS NULL AND s.label_downloaded_at>0 AND (${scanProblem}) IS NOT NULL THEN 'no_scan'
      WHEN ${confirmed} AND ${ready} AND e.shipment_id IS NULL AND s.label_downloaded_at>0 AND ?<>''
        AND (CASE WHEN ${dispatchDay} GLOB '????-??-??' THEN ${dispatchDay}<=? ELSE s.label_downloaded_at<=? END) THEN 'collection'
      WHEN ${confirmed} AND ${ready} AND e.shipment_id IS NULL AND s.label_downloaded_at>0
        AND s.label_downloaded_at<=? AND coalesce(${dispatchDay},'')<=? THEN 'no_scan'
      WHEN ${confirmed} AND ${status}='Dispatched' AND ${handedToRoyalMail} AND ${handover}>0 AND pt.status='awaiting'
        AND pt.observed_at>=${handover}+? AND pt.observed_at<=? THEN 'no_scan' END kind
    FROM wholesale_royal_mail_shipments s ${joinOrder} ${joinCustody} CROSS JOIN inputs
    LEFT JOIN wholesale_royal_mail_public_tracking pt ON ${royalMailCustodyJoin("s","pt")} AND inputs.enabled=1 AND s.booking_connection=inputs.account
    WHERE s.order_id>? AND ${realDelivery} AND ${status} IN ('Ready','Dispatched') AND NOT ${RETIRED_POSTAGE_TEST.replace(/\bprovider_id\b/g,"s.provider_id")})
    SELECT *,CASE kind WHEN 'booking' THEN coalesce(nullif(requested_at,0),updated_at)
      WHEN 'collection' THEN label_downloaded_at
      ELSE coalesce(handover,label_downloaded_at) END at, CASE WHEN kind='booking' THEN booking_checked ELSE scan_checked END checked
      FROM issues WHERE (kind IS NOT NULL AND (?='all' OR kind=?)) OR progress_evidence IS NOT NULL ORDER BY shipment_id LIMIT ?`);
  const matches: Issue[] = [];
  let position = after ? after[2] : "";
  const batchSize = Math.max(+limit+1,40);
  while (matches.length <= +limit) {
    const {results} = await selection.bind(account,publicEnabled ? 1 : 0,DECLINED_POSTAGE,cutoff || "",due ? due.day : "",due ? due.at : 0,
      now-DAY,ukDay(now),DAY,now,position,kind,kind,batchSize).all<Issue>();
    for (const row of results) {
      if (row.kind !== "booking" && row.progress_evidence && row.progress_order &&
          !await royalMailOrderChanged(row,{...JSON.parse(row.progress_order), version:row.version})) {
        const entry: RoyalMailDeliveryEvidence = JSON.parse(row.progress_evidence);
        const issue = dispatchIssue(entry, row.order_status !== "Ready" || !!row.custody_at, now);
        if (issue) {
          row.kind = issue.kind;
          row.at = issue.event.at;
          row.checked = issue.event.source === "public" ? entry.public_checked : null;
          if (issue.event.source === "booking" && entry.carrier_status) row.exception_text = entry.carrier_status;
        }
      }
      if (row.kind && (kind === "all" || kind === row.kind || kind === "exception" && row.kind === "returned")) matches.push(row);
      if (matches.length > +limit) break;
    }
    if (results.length < batchSize) break;
    position = results[results.length-1].shipment_id;
  }
  const page = matches.slice(0,+limit);
  const orders = page.map(row => {
    const piece = row.shipment_id.slice(row.id.length);
    const box = piece.startsWith("-B") ? Number(piece.slice(2)) : null;
    const consignment = piece.startsWith("-C") ? {isConsignment: true, boxCount: Number(piece.slice(2))} : {};
    const evidence: Record<Kind,string> = {
      booking: row.state==="failed" && row.problem?.startsWith(DECLINED_POSTAGE) ? row.problem.slice(DECLINED_POSTAGE.length) || "Royal Mail declined the postage request. Review the parcel details." :
        row.review_required ? "The saved shipment needs verification." : row.state === "created" ?
        "Royal Mail accepted the booking and reported a label problem." : row.request_problem || "The original postage request needs confirmation.",
      collection: "Label downloaded. The confirmed " + cutoff + " UK collection cutoff has passed" +
        (row.dispatch_day ? " for the planned dispatch on " + row.dispatch_day : "") + ".",
      no_scan: row.order_status === "Dispatched" ? "Royal Mail still showed no physical scan at least 24 hours after dispatch." :
        row.scan_problem === "connection" ? "Automatic tracking is unavailable for this booking. Check its Click & Drop account and tracking setup." :
        row.scan_problem === "number" ? "This label has no supported Royal Mail tracking reference. Review the booking." :
        row.scan_problem === "duplicate" ? "A Royal Mail reference is linked to more than one booking. Verify which label is on the parcel." :
        row.scan_problem === "outage" ? "The latest tracking check was unavailable. The system will retry automatically." :
        "The label was downloaded at least 24 hours ago. Royal Mail has yet to confirm a physical scan.",
      delivery_review: globalThis.SCWholesalePreparation.royalMailReviewText("delivery_review", [box || 1], row.box_count || 1),
      returned: row.exception_text || "Royal Mail reports that the parcel was returned to the sender.",
      exception: row.exception_text || "The Royal Mail tracking page reports a delivery issue. Check the tracking details.",
    };
    return { id:row.id, version:row.version, business:row.business, box, ...consignment, kind:row.kind, at:row.at,
      evidence:evidence[row.kind], checkedAt:row.checked, trackingUrl:["returned","exception","no_scan"].includes(row.kind) ?
        globalThis.SCWholesalePreparation.royalMailTrackingUrl(row.tracking_number) : null,
      actionLabel: row.kind === "delivery_review" ? "Review dispatch" : row.kind === "collection" || row.kind === "no_scan" && row.order_status==="Ready" ? "Review scan" : row.kind === "booking" ? "Review booking" : "Track parcel" };
  });
  return json({orders,trackingEnabled:publicEnabled,cutoff,
    nextCursor:matches.length>+limit ? kind + ":" + page[page.length-1].shipment_id : null});
}
