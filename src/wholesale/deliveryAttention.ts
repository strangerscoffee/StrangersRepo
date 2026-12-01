import { type Env, invalid, json } from "../http";
import { addDays, ukDay } from "../insightsMath";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { DECLINED_POSTAGE, HELD_FAILED_SHIPMENT, RETIRED_POSTAGE_TEST } from "../royalMailBookingState";
import { bookingConnection } from "../royalMailRecovery";
import { royalMailCollectionCutoff } from "../royalMailSetupChecks";
import { consignmentPackages, fetchRoyalMailTracking } from "../royalMail";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailCustodyTime, royalMailPhysicalScan, royalMailScanState } from "../royalMailScanState";
import { isRoyalMailTrackingRejection, readRoyalMailTrackingRejection, recordRoyalMailTrackingAccess, royalMailScanScope } from "../royalMailScanScope";
import { WHOLESALE_SHIPMENT_REFERENCE } from "../royalMailShipmentOrder";
import { completeScannedRoyalMailOrder, retryScannedRoyalMailOrders } from "./carrierDispatch";

const DAY = 86_400_000;
const SCAN_BATCH_LIMIT = 20;
const TRACKING_ACCESS_RETRY = 6 * 3600_000;
const clock = new Intl.DateTimeFormat("en-GB", { timeZone:"Europe/London", hour:"2-digit", minute:"2-digit", hourCycle:"h23" });
const kinds = ["booking","collection","no_scan","exception"] as const;
const cursorPattern = new RegExp(`^(all|${kinds.join("|")}):(${WHOLESALE_SHIPMENT_REFERENCE})$`);
type Kind = typeof kinds[number];
const parent = "substr(s.order_id,1,35)";
const joinOrder = `JOIN wholesale_preview o ON o.kind='order' AND o.id=${parent}`;
const realDelivery = `json_type(o.data,'$.preview')='false' AND json_extract(o.data,'$.deletedAt') IS NULL
  AND COALESCE(json_extract(o.data,'$.skipped'),0)=0 AND COALESCE(json_extract(o.data,'$.customerId'),'')<>''
  AND lower(trim(json_extract(o.data,'$.delivery'))) IN ('delivery','courier')`;
const status = "json_extract(o.data,'$.status')";
const handover = "json_extract(o.data,'$.dispatchedAt')";
const dispatchDay = "json_extract(o.data,'$.dispatchDate')";
const joinChecks = `LEFT JOIN wholesale_royal_mail_scan_checks c ON c.shipment_id=s.order_id AND c.booking_operation=s.operation
  AND c.number=s.tracking_number AND c.provider_id=s.provider_id AND c.connection_scope=?`;
const supportedNumber = `((length(s.tracking_number)=13 AND substr(s.tracking_number,1,2) NOT GLOB '*[^A-Z]*' AND substr(s.tracking_number,3,9) NOT GLOB '*[^0-9]*' AND substr(s.tracking_number,12,2) NOT GLOB '*[^A-Z]*')
  OR (length(s.tracking_number)=21 AND s.tracking_number NOT GLOB '*[^0-9A-F]*'))`;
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
  OR json_extract(o.data,'$.trackingUrl')='https://www.royalmail.com/track-your-item#/tracking-results/'||s.tracking_number))`;
const monitored = `(${ready} OR (${status}='Dispatched' AND ${handedToRoyalMail}))`;
// Public-page observations and API scans must refer to the same live order and parcel.
export const monitoredRoyalMailOrders = `wholesale_royal_mail_shipments s ${joinOrder}`;
export const eligibleRoyalMailParcel = `${confirmed} AND ${realDelivery} AND ${monitored} AND ${unambiguous}`;
const scanProblem = `CASE
        WHEN inputs.scope IS NULL OR s.booking_connection IS NOT inputs.account THEN 'connection'
        WHEN coalesce(${supportedNumber},0)=0 THEN 'number'
        WHEN ${ambiguousRoyalMailBooking("s")} THEN 'duplicate'
        WHEN inputs.tracking_rejected_at IS NOT NULL THEN 'tracking_access'
        WHEN c.unavailable_at IS NOT NULL THEN 'outage' END`;
const bookingStart = "coalesce(nullif(s.requested_at,0),s.label_downloaded_at)";
const monitorStart = `CASE WHEN ${status}='Ready' THEN max(coalesce(${bookingStart},0),coalesce(s.label_downloaded_at,0)) ELSE ${handover} END`;

function elapsedCutoff(cutoff: string, now: number) {
  const today = ukDay(now);
  const day = clock.format(now) >= cutoff ? today : addDays(today,-1);
  const winter = Date.parse(day + "T" + cutoff + ":00Z");
  // Use the later occurrence when clocks repeat and the first available minute if the local hour was skipped.
  const at = clock.format(winter) === cutoff ? winter : clock.format(winter - 3600_000) === cutoff
    ? winter - 3600_000 : Date.parse(day + "T01:00:00Z");
  return {day, at};
}

interface Issue {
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
  const [cutoff, scope, account] = await Promise.all([royalMailCollectionCutoff(env,policy,connections), royalMailScanScope(connections),
    connections.booking.key ? bookingConnection(connections.booking.key) : null]);
  const trackingRejectedAt = await readRoyalMailTrackingRejection(env, scope);
  const now = Date.now();
  const due = cutoff && elapsedCutoff(cutoff,now);
  // Keyset by immutable parcel reference. SQL filters before limiting, across both original and box bookings.
  const results = await env.DB.prepare(`WITH inputs AS (SELECT ? scope, ? account, ? tracking_rejected_at), issues AS (
    SELECT s.order_id shipment_id,o.id,o.version,json_extract(o.data,'$.business') business,
      s.state,s.review_required,s.problem,s.request_problem,s.tracking_number,s.carrier_status,coalesce(c.unavailable_at,c.checked_at) scan_checked,
      s.checked_at booking_checked,${status} order_status, ${scanProblem} scan_problem,
      ${dispatchDay} dispatch_day,s.requested_at,s.updated_at,s.label_downloaded_at,${handover} handover,c.event_at,
      CASE
      WHEN s.consignment_of IS NULL AND (s.state='review' OR (s.state='booking' AND s.requested_at>0) OR ${HELD_FAILED_SHIPMENT.replace(/\bprovider_id\b/g,"s.provider_id")}
        OR (s.state='failed' AND ${status}='Ready' AND instr(s.problem,?)=1)
        OR s.review_required=1 OR (s.state='created' AND coalesce(s.problem,'')<>'')) THEN 'booking'
      WHEN ${confirmed} AND ${monitored} AND c.outcome='exception'
        AND (s.carrier_event_at IS NULL OR s.carrier_event_at<=c.event_at) THEN 'exception'
      WHEN ${confirmed} AND ${ready} AND e.shipment_id IS NULL AND s.label_downloaded_at>0 AND (${scanProblem}) IS NOT NULL THEN 'no_scan'
      WHEN ${confirmed} AND ${ready} AND e.shipment_id IS NULL AND s.label_downloaded_at>0 AND ?<>''
        AND (CASE WHEN ${dispatchDay} GLOB '????-??-??' THEN ${dispatchDay}<=? ELSE s.label_downloaded_at<=? END) THEN 'collection'
      WHEN ${confirmed} AND ${ready} AND e.shipment_id IS NULL AND s.label_downloaded_at>0
        AND s.label_downloaded_at<=? AND coalesce(${dispatchDay},'')<=? THEN 'no_scan'
      WHEN ${confirmed} AND ${status}='Dispatched' AND ${handedToRoyalMail} AND ${handover}>0 AND c.outcome='awaiting'
        AND c.checked_at>=${handover}+? AND (s.carrier_status IS NULL OR s.carrier_status=c.description)
        AND (s.carrier_event_at IS NULL OR s.carrier_event_at<=c.event_at) THEN 'no_scan' END kind
    FROM wholesale_royal_mail_shipments s ${joinOrder} ${joinChecks} ${joinCustody} CROSS JOIN inputs
    WHERE s.order_id>? AND ${realDelivery} AND ${status} IN ('Ready','Dispatched') AND NOT ${RETIRED_POSTAGE_TEST.replace(/\bprovider_id\b/g,"s.provider_id")})
    SELECT *,CASE kind WHEN 'booking' THEN coalesce(nullif(requested_at,0),updated_at)
      WHEN 'collection' THEN label_downloaded_at WHEN 'exception' THEN coalesce(unixepoch(event_at)*1000,scan_checked)
      ELSE coalesce(handover,label_downloaded_at) END at, CASE WHEN kind='booking' THEN booking_checked ELSE scan_checked END checked FROM issues WHERE kind IS NOT NULL AND (?='all' OR kind=?) ORDER BY shipment_id LIMIT ?`)
    .bind(scope,account,trackingRejectedAt,DECLINED_POSTAGE,cutoff || "",due ? due.day : "",due ? due.at : 0,now-DAY,ukDay(now),DAY,scope,after ? after[2] : "",kind,kind,+limit+1).all<Issue>();
  const page = results.results.slice(0,+limit);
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
        row.scan_problem === "connection" ? "Automatic scans need an active Tracking API connection for this booking." :
        row.scan_problem === "number" ? "This label has no reference supported by the Tracking API. Review the booking." :
        row.scan_problem === "duplicate" ? "This booking shares a Royal Mail order or tracking number with another parcel. Review the references." :
        row.scan_problem === "tracking_access" ? "Royal Mail rejected the Tracking API connection. Check the tracking credentials in Shipping settings." :
        row.scan_problem === "outage" ? "The latest tracking check was unavailable. The system will retry automatically." :
        "The label was downloaded at least 24 hours ago. Royal Mail has yet to confirm a physical scan.",
      exception: row.carrier_status || "Royal Mail reported a delivery exception.",
    };
    return { id:row.id, version:row.version, business:row.business, box, ...consignment, kind:row.kind, at:row.at,
      evidence:evidence[row.kind], checkedAt:row.checked, trackingUrl:["exception","no_scan"].includes(row.kind) ?
        globalThis.SCWholesalePreparation.royalMailTrackingUrl(row.tracking_number) : null,
      actionLabel: row.kind === "collection" || row.kind === "no_scan" && row.order_status==="Ready" ? "Review scan" : row.kind === "booking" ? "Review booking" : "Track parcel" };
  });
  return json({orders,trackingEnabled:!!scope && trackingRejectedAt === null,trackingRejectedAt,cutoff,
    nextCursor:results.results.length>+limit ? kind + ":" + page[page.length-1].shipment_id : null});
}

interface PollCandidate {
  shipment_id: string; booking_operation: string; number: string; provider_id: number; started_at: number;
}
const sameCheck = "booking_operation=excluded.booking_operation AND provider_id=excluded.provider_id AND number=excluded.number AND connection_scope=excluded.connection_scope";

export async function refreshDeliveryScans(env: Env, now = Date.now()) {
  // A Worker can stop between receipt and order completion. Replay durable receipts independently of carrier availability.
  try { await pollScans(env, now); }
  finally { await retryScannedRoyalMailOrders(env); }
}

type ScanResult = "checked" | "not-found" | "tracking-rejected" | null;

export async function refreshRoyalMailParcelScan(env: Env, shipmentId: string): Promise<ScanResult> {
  const now = Date.now();
  const batches = Math.ceil(consignmentPackages(shipmentId) / SCAN_BATCH_LIMIT);
  let combined: ScanResult = null;
  for (let batch = 0; batch < batches; batch++) {
    const result = await pollScans(env, now, shipmentId);
    if (result === "tracking-rejected") return result;
    if (result === null) break;
    if (combined !== "not-found") combined = result;
  }
  return combined;
}

async function pollScans(env: Env, now: number, shipmentId?: string): Promise<ScanResult> {
  const filter = shipmentId === undefined ? "" : consignmentPackages(shipmentId) > 1 ? "AND s.consignment_of=?" : "AND s.order_id=?";
  const selected = shipmentId === undefined ? [] : [shipmentId];
  const since = shipmentId === undefined ? now - 90*DAY : 1;
  const possible = await env.DB.prepare(`SELECT 1 FROM wholesale_royal_mail_shipments s ${joinOrder} WHERE ${confirmed}
    AND ${supportedNumber} AND ${realDelivery} AND ${monitored} AND ${monitorStart} BETWEEN ? AND ? ${filter} LIMIT 1`).bind(since,now,...selected).first();
  if (!possible) return null;
  const policy = await readRoyalMailPolicy(env);
  const connections = await loadRoyalMailConnections(env,policy);
  const scope = await royalMailScanScope(connections);
  if (!scope || !connections.tracking || !connections.booking.key) return null;
  const rejectedAt = await readRoyalMailTrackingRejection(env, scope);
  if (rejectedAt !== null && (shipmentId !== undefined || now < rejectedAt + TRACKING_ACCESS_RETRY)) {
    return shipmentId === undefined ? null : "tracking-rejected";
  }
  const account = await bookingConnection(connections.booking.key);
  const {results: candidates} = await env.DB.prepare(`SELECT s.order_id shipment_id,s.operation booking_operation,s.tracking_number number,
      s.provider_id,coalesce(${bookingStart},CASE WHEN ${status}='Dispatched' THEN ${handover} END) started_at
    FROM ${monitoredRoyalMailOrders} ${joinChecks} ${joinCustody}
    WHERE s.booking_connection=? AND ${supportedNumber} AND ${eligibleRoyalMailParcel} AND ${monitorStart} BETWEEN ? AND ? AND coalesce(c.next_at,0)<=? ${filter}
      AND ((${status}='Ready' AND e.shipment_id IS NULL) OR (${status}='Dispatched' AND (coalesce(c.outcome,'')<>'delivered' OR s.carrier_event_at>coalesce(c.event_at,''))))
    ORDER BY coalesce(c.next_at,0),s.order_id LIMIT ${SCAN_BATCH_LIMIT}`).bind(scope,account,since,now,now,...selected).all<PollCandidate>();
  if (!candidates.length) return null;
  const lease = crypto.randomUUID();
  const claims = await env.DB.batch(candidates.map(c => env.DB.prepare(`INSERT INTO wholesale_royal_mail_scan_checks
    (shipment_id,booking_operation,number,provider_id,connection_scope,lease,next_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(shipment_id) DO UPDATE SET booking_operation=excluded.booking_operation,number=excluded.number,provider_id=excluded.provider_id,
      connection_scope=excluded.connection_scope,lease=excluded.lease,next_at=excluded.next_at,
      outcome=CASE WHEN ${sameCheck} THEN outcome END, checked_at=CASE WHEN ${sameCheck} THEN checked_at END,
      event_at=CASE WHEN ${sameCheck} THEN event_at END, description=CASE WHEN ${sameCheck} THEN description END,
      unavailable_at=CASE WHEN ${sameCheck} THEN unavailable_at END
    WHERE next_at<=? OR NOT coalesce(${sameCheck},0)`)
    .bind(c.shipment_id,c.booking_operation,c.number,c.provider_id,scope,lease,now+1800_000,now)));
  const claimed = candidates.filter((_,i) => claims[i].meta.changes>0);
  if (!claimed.length) return null;
  let snapshots;
  try { snapshots = await fetchRoyalMailTracking(connections.tracking, claimed.map(c=>c.number)); }
  catch (error) {
    if (isRoyalMailTrackingRejection(error)) {
      await recordRoyalMailTrackingAccess(env, scope, now, true);
      // The connection-wide pause covers these parcels. Release their retry time so a verified connection can resume promptly.
      await env.DB.prepare("UPDATE wholesale_royal_mail_scan_checks SET next_at=? WHERE lease=?").bind(now,lease).run();
      return shipmentId === undefined ? null : "tracking-rejected";
    }
    await env.DB.prepare("UPDATE wholesale_royal_mail_scan_checks SET unavailable_at=? WHERE lease=?").bind(now,lease).run();
    throw error;
  }
  await recordRoyalMailTrackingAccess(env, scope, now, false);
  const byNumber = new Map(snapshots.map(s=>[s.trackingNumber,s]));
  const writes: D1PreparedStatement[] = [];
  const parents = new Set<string>();
  for (const piece of claimed) {
    const snapshot = byNumber.get(piece.number);
    if (!snapshot) continue;
    const live = `SELECT 1 FROM wholesale_royal_mail_shipments s ${joinOrder}
      WHERE s.order_id=? AND s.operation=? AND s.tracking_number=? AND s.booking_connection=? AND s.provider_id=?
        AND ${unambiguous} AND ${confirmed} AND ${realDelivery} AND ${monitored}
        AND EXISTS(SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)`;
    const identity = [piece.shipment_id,piece.booking_operation,piece.number,account,piece.provider_id] as const;
    const description = snapshot.lastEventName || snapshot.statusCategory;
    const event = snapshot.lastEventAt;
    const timestamp = event ? Date.parse(event) : NaN;
    const timely = timestamp>0 && timestamp<=now && (piece.started_at>0 && timestamp>=piece.started_at);
    const absent = snapshot.status==="not-found";
    // Advancing the retry clock is independent of accepting the event. A stale response cannot overwrite known progress.
    writes.push(env.DB.prepare(`UPDATE wholesale_royal_mail_scan_checks SET unavailable_at=NULL,next_at=?+
        CASE WHEN EXISTS(SELECT 1 FROM wholesale_preview o WHERE o.kind='order' AND o.id=substr(shipment_id,1,35) AND ${status}='Ready')
          THEN 1800000 ELSE 7200000 END WHERE shipment_id=? AND lease=?`).bind(now,piece.shipment_id,lease));
    if (absent) {
      // A "not found" following sender advice is another successful check for a physical scan.
      // Preserve the earlier event and never overwrite a confirmed carrier observation.
      writes.push(env.DB.prepare(`UPDATE wholesale_royal_mail_scan_checks SET outcome='awaiting',checked_at=?
        WHERE shipment_id=? AND lease=? AND (outcome IS NULL OR outcome IN ('awaiting','unknown'))
          AND EXISTS(${live} AND (s.carrier_status IS NULL OR s.carrier_status=wholesale_royal_mail_scan_checks.description))`)
        .bind(now,piece.shipment_id,lease,...identity,policy.version));
      continue;
    }
    if (!timely) continue;
    const outcome = royalMailScanState(description,snapshot.statusCategory);
    writes.push(env.DB.prepare(`UPDATE wholesale_royal_mail_scan_checks SET outcome=?,checked_at=?,description=?,event_at=?
      WHERE shipment_id=? AND lease=? AND (event_at IS NULL OR event_at<=?)
        AND (outcome IS NULL OR outcome<>'delivered' OR ?='delivered')
        AND (? NOT IN ('awaiting','unknown') OR outcome IS NULL OR outcome IN ('awaiting','unknown'))
        AND EXISTS(${live} AND (s.carrier_event_at IS NULL OR s.carrier_event_at<=?))`).bind(outcome,now,description,event,
          piece.shipment_id,lease,event,outcome,outcome,...identity,policy.version,event));
    if (description) writes.push(env.DB.prepare(`UPDATE wholesale_royal_mail_shipments
      SET carrier_status=?,carrier_event_at=? WHERE order_id=? AND operation=? AND tracking_number=? AND provider_id=? AND booking_connection=?
        AND EXISTS(SELECT 1 FROM wholesale_royal_mail_scan_checks WHERE shipment_id=? AND lease=? AND checked_at=? AND outcome=? AND event_at=?)`)
      .bind(description,event,piece.shipment_id,piece.booking_operation,piece.number,piece.provider_id,account,piece.shipment_id,lease,now,outcome,event));
    if (royalMailPhysicalScan(snapshot.lastEventName,snapshot.statusCategory,snapshot.lastEventCode)) {
      writes.push(env.DB.prepare(`INSERT OR IGNORE INTO wholesale_royal_mail_custody
        (shipment_id,booking_operation,number,booking_connection,provider_id,event_at,event_code,event_kind,observed_at)
        SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(${live} AND ${bookingStart} BETWEEN 1 AND ?
          AND EXISTS(SELECT 1 FROM wholesale_royal_mail_scan_checks WHERE shipment_id=s.order_id AND lease=? AND connection_scope=?)
          AND (s.carrier_event_at IS NULL OR s.carrier_event_at<=?))`)
        .bind(...identity,timestamp,snapshot.lastEventCode || "",outcome,now,...identity,policy.version,timestamp,lease,scope,event));
      parents.add(piece.shipment_id.slice(0,35));
    }
  }
  if (writes.length) await env.DB.batch(writes);
  for (const id of parents) await completeScannedRoyalMailOrder(env,id);
  return shipmentId && snapshots.some(snapshot => snapshot.status === "not-found") ? "not-found" : "checked";
}
