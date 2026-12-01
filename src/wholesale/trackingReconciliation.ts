import type { User } from "../auth";
import { ApiError, type Env, invalid, json, readJson } from "../http";
import { addDays, ukDay } from "../insightsMath";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { bookingConnection } from "../royalMailRecovery";
import { royalMailCustodyJoin, royalMailCustodyTime, royalMailBookingReturnAt } from "../royalMailScanState";
import { currentRoyalMailConsignment } from "../royalMailShipmentOrder";
import { royalMailOrderChanged } from "../wholesaleRoyalMail";
import { eligibleRoyalMailParcel, monitoredRoyalMailOrders } from "./deliveryAttention";
import { readDailyTrackingBrowserUsage } from "./trackingBrowserUsage";

const table = "wholesale_royal_mail_collection_samples";
const policyGuard = "EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)";
const live = `${eligibleRoyalMailParcel} AND ${currentRoyalMailConsignment}
  AND s.booking_connection=? AND s.tracking_number=? AND s.label_downloaded_at>0 AND ${policyGuard}`;
const rolesError = () => new ApiError(403, "forbidden", "An admin account is required.");
const changed = () => new ApiError(409, "conflict", "This parcel, comparison or booking account changed. Reload and check the reference.");
const carrierStates = ["awaiting", "custody", "delivered", "exception", "unclear"] as const;
type Carrier = (typeof carrierStates)[number];
type Sample = {
  id: string; shipment_id: string; number: string; collection_day: string; reviewed_at: number | null;
  carrier_status: Carrier | null; first_scan_at: number | null; observed_status: string | null;
  observed_at: number | null; first_custody_at: number | null; check_result: string | null;
  dispatch_kind: "public" | "official" | "manual" | "other" | "ready" | null; confirmed_false: number;
};
type Booking = { shipment_id: string; booking_operation: string; provider_id: number; number: string; version: number;
  order_data: string; order_version: number; shipping_fingerprint: string | null; label_downloaded_at: number; booking_start: number; carrier_status: string | null; carrier_event_at: string | null };
const columns = "id,shipment_id,number,collection_day,reviewed_at,carrier_status,first_scan_at,observed_status,observed_at,first_custody_at,check_result,dispatch_kind,confirmed_false";
const dispatchKind = `CASE WHEN json_extract(o.data,'$.status')='Ready' THEN 'ready'
  WHEN json_extract(o.data,'$.manualDispatch.at')>0 THEN 'manual'
  WHEN json_extract(o.data,'$.dispatchSource')='royal_mail_scan' AND e.event_kind='public_tracking_page' THEN 'public'
  WHEN json_extract(o.data,'$.dispatchSource')='royal_mail_scan' AND e.event_kind IS NOT NULL THEN 'official'
  ELSE 'other' END`;

function describe(row: Sample) {
  const physical = row.carrier_status === "custody" || row.carrier_status === "delivered";
  // A generic transit icon can update the displayed status without qualifying as possession.
  // For a Ready order the durable receipt tells us whether the monitor actually recognised custody.
  const pageHasPhysical = row.first_custody_at !== null || (row.dispatch_kind !== "ready" &&
    ["in-transit","out-for-delivery","delivered"].includes(row.observed_status || ""));
  const dispatchConflict = row.dispatch_kind === "public" && row.carrier_status === "awaiting";
  const delay = row.first_custody_at !== null && row.first_scan_at !== null && row.first_custody_at >= row.first_scan_at
    ? row.first_custody_at - row.first_scan_at : null;
  return {
    id: row.id, number: row.number, box: row.shipment_id.includes("-B") ? Number(row.shipment_id.slice(37)) : null,
    collectionDay: row.collection_day, reviewedAt: row.reviewed_at, carrier: row.carrier_status,
    observed: row.observed_status, observedAt: row.observed_at, checkResult: row.check_result, dispatch: row.dispatch_kind,
    missedCustody: physical && !pageHasPhysical, missedDelivery: row.carrier_status === "delivered" && row.observed_status !== "delivered",
    dispatchConflict, confirmedFalse: !!row.confirmed_false, delay,
  };
}

async function report(env: Env, account: string | null, version: number, now: number) {
  const rows = account ? (await env.DB.prepare(`SELECT ${columns} FROM ${table} WHERE booking_connection=? AND ${policyGuard}
    AND collection_day IN (SELECT DISTINCT collection_day FROM ${table} WHERE booking_connection=? ORDER BY collection_day DESC LIMIT 5)
    ORDER BY collection_day DESC,sampled_at,id`).bind(account,version,account).all<Sample>()).results : [];
  const [monitor, dailyUsage] = await Promise.all([
    env.DB.prepare(`SELECT lookup_count lookups,matched_count matched,browser_ms_total browserMs,metered_count metered
      FROM wholesale_royal_mail_public_monitor WHERE id=1`).first(),
    readDailyTrackingBrowserUsage(env,now),
  ]);
  const samples = rows.map(describe);
  const reviews = samples.filter(sample => sample.reviewedAt !== null);
  const delays = reviews.flatMap(sample => sample.delay === null ? [] : [sample.delay]);
  const ages = reviews.flatMap(sample => sample.observedAt === null ? [] : [sample.reviewedAt! - sample.observedAt]);
  return json({ connected: !!account, today: ukDay(now), monitor: monitor ? {...monitor,dailyUsage} : null,
    days: new Set(samples.map(s => s.collectionDay)).size, samples,
    summary: { reviewed: reviews.length, missed: reviews.filter(s => s.missedCustody).length,
      missedDelivery: reviews.filter(s => s.missedDelivery).length, conflicts: reviews.filter(s => s.dispatchConflict && !s.confirmedFalse).length,
      falseDispatches: reviews.filter(s => s.confirmedFalse).length, manual: reviews.filter(s => s.dispatch === "manual").length,
      longestDelay: delays.length ? Math.max(...delays) : null, timed: delays.length,
      oldestObservation: ages.length ? Math.max(...ages) : null, neverObserved: reviews.length - ages.length } });
}

export async function handleTrackingReconciliation(req: Request, env: Env, user: User, now = Date.now()) {
  if (user.role !== "admin") throw rolesError();
  if (req.method !== "GET" && req.method !== "POST") return json({message:"Use GET or POST."},405,{Allow:"GET, POST"});
  const policy = await readRoyalMailPolicy(env);
  const { booking } = await loadRoyalMailConnections(env,policy);
  const account = booking.key ? await bookingConnection(booking.key) : null;
  if (req.method === "GET") return report(env,account,policy.version,now);
  if (!account) throw changed();
  const body = await readJson(req,1500);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Choose a collection check.");
  let number: string;
  let sample: (Sample & {booking_operation: string; provider_id: number}) | null = null;
  if (body.action === "sample") {
    if (typeof body.number !== "string" || !/^[A-Z0-9]{9,21}$/.test(body.number.trim().toUpperCase())) throw invalid("Enter the tracking reference printed on the sampled box.");
    number = body.number.trim().toUpperCase();
    const day = body.day;
    const midnight = typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + "T12:00:00Z") : NaN;
    if (!Number.isFinite(midnight) || ukDay(midnight) !== day || day > ukDay(now) || day < addDays(ukDay(now),-90)) throw invalid("Enter an actual collection date within the last 90 days.");
  } else if (body.action === "review") {
    if (typeof body.id !== "string" || !/^[0-9a-f-]{36}$/.test(body.id) || !carrierStates.includes(body.status) ||
        typeof body.confirmedFalse !== "boolean") throw invalid("Choose the status verified in Click & Drop Tracking.");
    sample = await env.DB.prepare(`SELECT ${columns},booking_operation,provider_id FROM ${table} WHERE id=? AND booking_connection=? AND ${policyGuard}`)
      .bind(body.id,account,policy.version).first();
    if (!sample) throw changed();
    if (sample.reviewed_at) {
      if (sample.carrier_status === body.status && sample.first_scan_at === (body.firstScanAt ?? null) && !!sample.confirmed_false === body.confirmedFalse)
        return report(env,account,policy.version,now);
      throw changed();
    }
    number = sample.number;
  } else throw invalid("Choose a collection check.");
  const parcel = await env.DB.prepare(`SELECT s.order_id shipment_id,s.operation booking_operation,s.provider_id,s.tracking_number number,
    s.order_version,s.shipping_fingerprint,s.label_downloaded_at,coalesce(nullif(s.requested_at,0),s.label_downloaded_at) booking_start,
    s.carrier_status,s.carrier_event_at,o.version,o.data order_data FROM ${monitoredRoyalMailOrders} WHERE ${live}`)
    .bind(account,number,policy.version).first<Booking>();
  if (!parcel || parcel.label_downloaded_at > now || await royalMailOrderChanged(parcel,{...JSON.parse(parcel.order_data),version:parcel.version})) throw changed();
  const identity = "s.order_id=? AND s.operation=? AND s.provider_id=? AND o.version=? AND s.shipping_fingerprint IS ? AND s.order_version=?";
  const match = [account,number,policy.version,parcel.shipment_id,parcel.booking_operation,parcel.provider_id,parcel.version,parcel.shipping_fingerprint,parcel.order_version] as const;
  if (!sample) {
    if (body.day < ukDay(parcel.label_downloaded_at)) throw invalid("The collection date precedes this box’s label.");
    const wrote = await env.DB.prepare(`INSERT OR IGNORE INTO ${table}
      (id,collection_day,sampled_at,sampled_by,booking_connection,shipment_id,booking_operation,provider_id,number)
      SELECT ?,?,?,?,s.booking_connection,s.order_id,s.operation,s.provider_id,s.tracking_number FROM ${monitoredRoyalMailOrders}
      WHERE ${live} AND ${identity} AND (SELECT count(*) FROM ${table} WHERE booking_connection=? AND collection_day=?)<12`)
      .bind(crypto.randomUUID(),body.day,now,user.id,...match,account,body.day).run();
    if (!wrote.meta.changes) {
      const existing = await env.DB.prepare(`SELECT collection_day FROM ${table} WHERE booking_connection=? AND shipment_id=? AND booking_operation=? AND provider_id=? AND number=?`)
        .bind(account,parcel.shipment_id,parcel.booking_operation,parcel.provider_id,number).first("collection_day");
      if (existing !== body.day) throw new ApiError(409,"conflict","Reload the check. Each collection allows up to 12 boxes and each booking can belong to one day.");
    }
  } else {
    if (sample.shipment_id !== parcel.shipment_id || sample.booking_operation !== parcel.booking_operation || sample.provider_id !== parcel.provider_id) throw changed();
    const scan = body.firstScanAt ?? null;
    if (scan !== null && (!Number.isSafeInteger(scan) || scan < parcel.label_downloaded_at || scan > now ||
      ukDay(scan) < sample.collection_day || !["custody","delivered"].includes(body.status))) throw invalid("Use the first physical scan time shown in Tracking, after collection and before now.");
    if (body.confirmedFalse && body.status !== "awaiting") throw invalid("An incorrect automatic dispatch requires a confirmed absence of carrier custody.");
    const historicReturn = royalMailBookingReturnAt(parcel.carrier_status,parcel.carrier_event_at,parcel.booking_start,now);
    const wrote = await env.DB.prepare(`UPDATE ${table} AS r SET reviewed_at=?,reviewed_by=?,carrier_status=?,first_scan_at=?,confirmed_false=?,
      observed_status=evidence.status,observed_at=evidence.observed_at,first_custody_at=evidence.first_custody_at,
      check_result=evidence.last_result,dispatch_kind=evidence.dispatch_kind
      FROM (SELECT CASE WHEN c.returned_at IS NOT NULL THEN 'returned'
        WHEN ?=1 AND c.status='delivered' THEN 'return-delivery-review' ELSE c.status END status,c.observed_at,c.last_result,
        CASE WHEN e.event_kind='public_tracking_page' THEN e.observed_at END first_custody_at,${dispatchKind} dispatch_kind
        FROM ${monitoredRoyalMailOrders} LEFT JOIN wholesale_royal_mail_public_tracking c ON ${royalMailCustodyJoin("s","c")}
        LEFT JOIN wholesale_royal_mail_custody e ON ${royalMailCustodyJoin("s","e")} AND ${royalMailCustodyTime("s","e")}
        WHERE ${live} AND ${identity} AND s.carrier_status IS ? AND s.carrier_event_at IS ?) evidence
      WHERE r.id=? AND r.booking_connection=? AND r.reviewed_at IS NULL AND (?=0 OR evidence.dispatch_kind='public')`)
      .bind(now,user.id,body.status,scan,Number(body.confirmedFalse),historicReturn === null ? 0 : 1,...match,parcel.carrier_status,parcel.carrier_event_at,sample.id,account,Number(body.confirmedFalse)).run();
    if (!wrote.meta.changes) throw changed();
  }
  return report(env,account,policy.version,now);
}
