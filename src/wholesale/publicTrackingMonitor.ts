import { currentRoyalMailConsignment } from "../royalMailShipmentOrder";
import type { Env } from "../http";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { observeRoyalMailPublicPage, type PublicTrackingObservation } from "../royalMailPublicPage";
import { royalMailCollectionCutoff } from "../royalMailSetupChecks";
import { boundedPublicTrackingCandidates, createPublicTrackingQueue, recentPublicTrackingCollection } from "./publicTrackingQueue";
import { bookingConnection } from "../royalMailRecovery";
import { royalMailCustodyJoin, royalMailCustodyTime, royalMailBookingReturnAt } from "../royalMailScanState";
import { royalMailOrderChanged } from "../wholesaleRoyalMail";
import { completeScannedRoyalMailOrder } from "./carrierDispatch";
import { eligibleRoyalMailParcel, monitoredRoyalMailOrders, publicTrackingNumberSql } from "./deliveryAttention";
import { trackingBrowserUsageTable, trackingUsageUtcDay } from "./trackingBrowserUsage";
import { nextPublicTrackingSlot, publicTrackingSchedule } from "./publicTrackingSchedule";
import { publicTrackingAvailable, readPrivateTracking } from "../workers/royalMailTrackingClient";

export { publicTrackingSchedule } from "./publicTrackingSchedule";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RETRY = 2 * HOUR;
const CLAIM = 2 * MINUTE;
const LOOKUP_BUDGET = 55_000;
const LOOKUP_SPACING = 10_000;
const SESSION_LOOKUP_SPACING = 21_000;
const FAILURE_WINDOW = HOUR;
const OUTAGE_RETRY = 30 * MINUTE;
const UNREADABLE_LIMIT = 3;
const checks = "wholesale_royal_mail_public_tracking";
const monitor = "wholesale_royal_mail_public_monitor";
const gate = `EXISTS (SELECT 1 FROM ${monitor} WHERE id=1 AND lease=?)`;
const eligible = `${eligibleRoyalMailParcel} AND ${publicTrackingNumberSql} AND ${currentRoyalMailConsignment}
  AND s.booking_connection=? AND s.label_downloaded_at BETWEEN ? AND ?
  AND EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)`;
const identity = `s.order_id=? AND s.operation=? AND s.provider_id=? AND s.tracking_number=? AND o.version=?
  AND s.shipping_fingerprint IS ? AND s.order_version=?`;
const sameCheck = `booking_operation=excluded.booking_operation AND provider_id=excluded.provider_id
  AND number=excluded.number AND booking_connection=excluded.booking_connection`;

interface Candidate {
  shipment: string;
  operation: string;
  provider_id: number;
  tracking_number: string;
  version: number;
  order_version: number;
  shipping_fingerprint: string | null;
  order_data: string;
  has_custody: number;
  due_at: number;
  label_downloaded_at: number;
  ready_for_dispatch: number;
  booking_start: number;
  carrier_status: string | null;
  carrier_event_at: string | null;
}

type FailureControl = {
  failure_signature: string | null;
  failure_parcels: string;
  failure_window_at: number;
  pause_reason: string | null;
};

function failureSource(reading: PublicTrackingObservation) {
  if (reading.kind === "observed") return null;
  if (reading.kind === "blocked" || reading.kind === "rate-limited") return reading.source ?? null;
  return reading.source ?? (reading.kind === "unavailable" && reading.reason === "reference-mismatch" ? "parcel" : "carrier");
}

// Only the same failure affecting distinct parcels in a recent window can open the
// circuit. IDs stay in D1; no reference, page content or address goes to diagnostics.
function updateFailureControl(state: FailureControl, reading: PublicTrackingObservation, shipment: string, at: number) {
  const source = failureSource(reading);
  let pause = 0;
  let signature: string | null = null;
  let parcels: string[] = [];
  if (reading.kind === "rate-limited" || reading.kind === "blocked") {
    const usual = reading.kind === "blocked" && source !== "browser" ? DAY :
      reading.kind === "rate-limited" && source === "browser" ? 5 * MINUTE : HOUR;
    // Unknown restrictions get the same conservative cooldown as carrier restrictions.
    pause = source === "browser" && reading.kind === "rate-limited" ? reading.retryAfterMs ?? usual : Math.max(usual, reading.retryAfterMs ?? 0);
    state.pause_reason = (source ?? "unknown") + "-" + reading.kind;
  } else if (reading.kind === "observed") {
    state.pause_reason = null;
  } else if (reading.kind === "unavailable" && source !== "parcel") {
    signature = source + "-" + (reading.reason ?? "page-unavailable");
    if (state.failure_signature === signature && at - state.failure_window_at < FAILURE_WINDOW) {
      parcels = JSON.parse(state.failure_parcels);
    } else {
      state.failure_window_at = at;
    }
    if (!parcels.includes(shipment) && parcels.length < UNREADABLE_LIMIT) parcels.push(shipment);
    if (parcels.length === UNREADABLE_LIMIT || state.pause_reason === signature) {
      pause = OUTAGE_RETRY;
      state.pause_reason = signature;
    }
  } else {
    // A parcel-specific problem proves nothing about other lookups.
    return { pause, count: (JSON.parse(state.failure_parcels) as string[]).length };
  }
  state.failure_signature = signature;
  state.failure_parcels = JSON.stringify(parcels);
  return { pause, count: parcels.length };
}

function parcelFailureDelay(count: number, provider: number) {
  // A small stable spread keeps parcels from repeatedly becoming due together.
  return 15 * MINUTE * 2 ** Math.min(4, count - 1) + provider % 91 * 1000;
}

type TrackingDelayReason = "recent-check" | "failed-check" | "carrier-pause" | "browser-pause" | "tracking-pause" | "waiting";
type TrackingDelay = { count: number; reason: TrackingDelayReason; retryAt: number };
type TrackingRequest = "scheduled" | "unavailable" | "ineligible" | {
  queued: number;
  checking: number;
  delay?: TrackingDelay;
};
type RequestParcel = Pick<Candidate, "shipment" | "operation" | "provider_id" | "tracking_number" |
  "order_version" | "shipping_fingerprint" | "version" | "order_data">;

interface RequestedCheck {
  next_at: number | null;
  last_result: string | null;
  lease_until: number | null;
  pause_until: number;
  pause_reason: string | null;
  label_downloaded_at: number;
}

function pauseDelayReason(reason: string): TrackingDelayReason {
  if (reason.startsWith("browser-")) return "browser-pause";
  if (reason === "carrier-blocked" || reason === "carrier-rate-limited") return "carrier-pause";
  return "tracking-pause";
}

/** Move the current booking into the ordinary bounded queue without starting a browser or altering failure backoff. */
export async function requestPublicTrackingCheck(env: Env, shipmentId: string): Promise<TrackingRequest> {
  if (!publicTrackingAvailable(env)) return "unavailable";
  const policy = await readRoyalMailPolicy(env);
  const { booking } = await loadRoyalMailConnections(env, policy);
  if (!booking.key) return "unavailable";
  const account = await bookingConnection(booking.key);
  const now = Date.now();
  const bounds = [account,now-90*DAY,now,policy.version] as const;
  const requested = "(s.order_id=? OR s.consignment_of=? OR o.id=?)";
  const requestedBounds = [shipmentId,shipmentId,shipmentId,...bounds] as const;
  const { results } = await env.DB.prepare(`SELECT s.order_id shipment,s.operation,s.provider_id,s.tracking_number,
    s.order_version,s.shipping_fingerprint,o.version,o.data order_data FROM ${monitoredRoyalMailOrders}
    LEFT JOIN ${checks} c ON ${royalMailCustodyJoin("s","c")}
    WHERE ${requested} AND ${eligible} AND c.status IS NOT 'delivered' AND c.return_delivered_at IS NULL`)
    .bind(...requestedBounds).all<RequestParcel>();
  const parcels = [];
  for (const { order_data, ...parcel } of results) {
    if (!await royalMailOrderChanged(parcel, { ...JSON.parse(order_data), version: parcel.version })) parcels.push(parcel);
  }
  if (!parcels.length) return "ineligible";

  // Revalidate each snapshot inside the write and the queue read so feedback cannot
  // count a parcel whose booking or shipping order changed during the click.
  const current = `WITH parcels AS (
    SELECT s.order_id,s.operation,s.provider_id,s.tracking_number,s.booking_connection,s.label_downloaded_at
    FROM ${monitoredRoyalMailOrders} JOIN json_each(?) r
      ON s.order_id=json_extract(r.value,'$.shipment') AND s.operation=json_extract(r.value,'$.operation')
      AND s.provider_id=json_extract(r.value,'$.provider_id') AND s.tracking_number=json_extract(r.value,'$.tracking_number')
      AND o.version=json_extract(r.value,'$.version') AND s.order_version=json_extract(r.value,'$.order_version')
      AND s.shipping_fingerprint IS json_extract(r.value,'$.shipping_fingerprint')
    WHERE ${requested} AND ${eligible}
  )`;
  const validated = [JSON.stringify(parcels),...requestedBounds] as const;
  const [, { results: states }] = await env.DB.batch<RequestedCheck>([
    env.DB.prepare(`${current}
      UPDATE ${checks} AS c SET next_at=max(?,checked_at+?)
      WHERE shipment_id IN (SELECT order_id FROM parcels) AND last_result='observed' AND next_at>max(?,checked_at+?)
        AND (lease IS NULL OR lease_until<=?) AND status IS NOT 'delivered' AND return_delivered_at IS NULL
        AND EXISTS (SELECT 1 FROM parcels s WHERE ${royalMailCustodyJoin("s","c")})`)
      .bind(...validated,now,30*MINUTE,now,30*MINUTE,now),
    env.DB.prepare(`${current}
      SELECT s.label_downloaded_at,c.next_at,c.last_result,CASE WHEN c.lease IS NOT NULL THEN c.lease_until END lease_until,
        coalesce(m.pause_until,0) pause_until,m.pause_reason
      FROM parcels s LEFT JOIN ${checks} c ON ${royalMailCustodyJoin("s","c")}
      LEFT JOIN ${monitor} m ON m.id=1
      WHERE c.status IS NOT 'delivered' AND c.return_delivered_at IS NULL`)
      .bind(...validated),
  ]);

  let queued = 0;
  let checking = 0;
  let delay: TrackingDelay | undefined;
  const nextSlot = nextPublicTrackingSlot(env,now);
  for (const state of states) {
    if ((state.lease_until ?? 0) > now) {
      checking++;
      continue;
    }
    // The monitor also reserves the next normal slot, possibly with an old reason.
    const pause = state.pause_until > nextSlot ? state.pause_reason?.trim() : null;
    const parcelDue = state.next_at ?? now;
    const retryAt = pause ? Math.max(state.pause_until, parcelDue) : parcelDue;
    if (retryAt <= now) {
      queued++;
      continue;
    }
    if (retryAt > state.label_downloaded_at + 90*DAY) continue;
    const reason = pause && state.pause_until >= parcelDue ? pauseDelayReason(pause) :
      state.last_result === "observed" ? "recent-check" : state.last_result ? "failed-check" : "waiting";
    delay = delay ? {
      count: delay.count + 1,
      reason: delay.reason === reason ? reason : "waiting",
      retryAt: Math.min(delay.retryAt, retryAt),
    } : { count: 1, reason, retryAt };
  }
  if (delay) return { queued, checking, delay };
  if (checking) return { queued, checking };
  return queued ? "scheduled" : "ineligible";
}

/** Only a reference-matched, explicitly qualifying public status can produce a custody receipt. */
export async function refreshRoyalMailPublicTracking(
  env: Env, fixedNow: number | undefined = undefined, observe: typeof observeRoyalMailPublicPage = observeRoyalMailPublicPage,
  scheduledAt?: number, wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<void> {
  const browser = env.ROYAL_MAIL_BROWSER;
  const service = env.ROYAL_MAIL_TRACKING_READ;
  if (!publicTrackingAvailable(env)) return;
  const useFormScript = env.WHOLESALE_ROYAL_MAIL_PUBLIC_FORM_LOOKUP === "yes" &&
    (!!service || (typeof browser?.script === "function" && typeof browser.closeSession === "function"));
  const read = service ? (number: string) => readPrivateTracking(service, number, useFormScript) :
    (number: string) => observe(browser!, number, { useFormScript });
  const lookupSpacing = useFormScript ? SESSION_LOOKUP_SPACING : LOOKUP_SPACING;

  const policy = await readRoyalMailPolicy(env);
  const connections = await loadRoyalMailConnections(env, policy);
  const { booking } = connections;
  if (!booking.key) return;
  const schedule = publicTrackingSchedule(env);
  const now = fixedNow ?? Date.now();
  const nextSlot = (scheduledAt ?? now) + schedule.interval;
  if (nextSlot - now < LOOKUP_BUDGET) return;
  const account = await bookingConnection(booking.key);
  const bounds = [account, now - 90 * DAY, now, policy.version] as const;
  const lease = crypto.randomUUID();
  const acquired = await env.DB.prepare(`INSERT INTO ${monitor}(id,lease,lease_until,pause_until) VALUES (1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until,pause_until=excluded.pause_until
    WHERE lease_until<=? AND pause_until<=? RETURNING failure_signature,failure_parcels,failure_window_at,pause_reason`)
    .bind(lease,nextSlot,nextSlot,now,now).first<FailureControl>();
  if (!acquired) return;

  try {
    const cutoff = await royalMailCollectionCutoff(env, policy, connections, "royalMail");
    const { results } = await env.DB.prepare(boundedPublicTrackingCandidates(`SELECT s.order_id shipment,s.operation,s.provider_id,s.tracking_number,
        s.shipping_fingerprint,s.order_version,o.version,o.data order_data,coalesce(c.next_at,s.label_downloaded_at) due_at,
        s.label_downloaded_at,coalesce(nullif(s.requested_at,0),s.label_downloaded_at) booking_start,
        s.carrier_status,s.carrier_event_at,json_extract(o.data,'$.status')='Ready' AS ready_for_dispatch,
        EXISTS (SELECT 1 FROM wholesale_royal_mail_custody e
          WHERE ${royalMailCustodyJoin("s","e")} AND ${royalMailCustodyTime("s","e")}) has_custody
      FROM ${monitoredRoyalMailOrders} LEFT JOIN ${checks} c ON ${royalMailCustodyJoin("s","c")}
      WHERE ${eligible} AND coalesce(c.next_at,0)<=? AND (c.lease IS NULL OR c.lease_until<=?) AND c.status IS NOT 'delivered' AND c.return_delivered_at IS NULL`))
      .bind(...bounds,now,now,schedule.batchSize * 2).all<Candidate>();

    const queue = createPublicTrackingQueue(results, schedule.batchSize, recentPublicTrackingCollection(cutoff,now));
    const recovering = !!acquired.pause_reason;
    let nextLookupAt = 0;
    for (let parcel = queue.next(); parcel; parcel = queue.next()) {
      const starting = fixedNow ?? Date.now();
      if (nextSlot - starting < LOOKUP_BUDGET) break;
      const unchangedCarrier = "s.carrier_status IS ? AND s.carrier_event_at IS ?";
      const match = [parcel.shipment,parcel.operation,parcel.provider_id,parcel.tracking_number,parcel.version,
        parcel.shipping_fingerprint,parcel.order_version,parcel.carrier_status,parcel.carrier_event_at] as const;
      const live = `EXISTS (SELECT 1 FROM ${monitoredRoyalMailOrders} WHERE ${eligible} AND ${identity} AND ${unchangedCarrier})`;
      const order = { ...JSON.parse(parcel.order_data), version: parcel.version };
      const retry = order.status === "Ready" && !parcel.has_custody ? schedule.awaitingRetry : RETRY;
      const claimed = await env.DB.prepare(`INSERT INTO ${checks}(shipment_id,booking_operation,booking_connection,provider_id,number,lease,lease_until,next_at)
        SELECT ?,?,?,?,?,?,?,? WHERE ${live} AND ${gate}
        ON CONFLICT(shipment_id) DO UPDATE SET booking_operation=excluded.booking_operation,booking_connection=excluded.booking_connection,
          provider_id=excluded.provider_id,number=excluded.number,lease=excluded.lease,lease_until=excluded.lease_until,next_at=excluded.next_at,
          consecutive_failures=CASE WHEN ${sameCheck} THEN consecutive_failures ELSE 0 END,
          failure_source=CASE WHEN ${sameCheck} THEN failure_source END,status_since_at=CASE WHEN ${sameCheck} THEN status_since_at END,
          checked_at=CASE WHEN ${sameCheck} THEN checked_at END, last_result=CASE WHEN ${sameCheck} THEN last_result END,
          returned_at=CASE WHEN ${sameCheck} THEN returned_at END,return_delivered_at=CASE WHEN ${sameCheck} THEN return_delivered_at END,
          status=CASE WHEN ${sameCheck} THEN status END, observed_at=CASE WHEN ${sameCheck} THEN observed_at END,
          expecting_at=CASE WHEN ${sameCheck} THEN expecting_at END, unavailable_reason=CASE WHEN ${sameCheck} THEN unavailable_reason END
        WHERE NOT (${sameCheck}) OR (next_at<=? AND (lease IS NULL OR lease_until<=?) AND status IS NOT 'delivered' AND return_delivered_at IS NULL)
        RETURNING consecutive_failures,status,returned_at`)
        .bind(parcel.shipment,parcel.operation,account,parcel.provider_id,parcel.tracking_number,lease,starting+CLAIM,parcel.due_at,
          ...bounds,...match,lease,starting,starting).first<{consecutive_failures: number; status: string | null; returned_at: number | null}>();
      if (!claimed) continue;

      if (await royalMailOrderChanged(parcel, order)) {
        await env.DB.prepare(`UPDATE ${checks} SET lease=NULL,lease_until=0,next_at=? WHERE shipment_id=? AND lease=? AND ${gate}`)
          .bind(starting+RETRY,parcel.shipment,lease,lease).run();
        continue;
      }

      const readyAt = fixedNow ?? Date.now();
      const delayBeforeRead = Math.max(0, nextLookupAt - readyAt);
      // Free Browser Run limits differ for Quick Actions and new browser sessions.
      if (nextSlot - readyAt < LOOKUP_BUDGET + delayBeforeRead) {
        await env.DB.prepare(`UPDATE ${checks} SET lease=NULL,lease_until=0 WHERE shipment_id=? AND lease=?`)
          .bind(parcel.shipment,lease).run();
        break;
      }
      if (delayBeforeRead) await wait(delayBeforeRead);
      nextLookupAt = (fixedNow ?? Date.now()) + lookupSpacing;
      queue.recordLookup(parcel);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let reading: PublicTrackingObservation;
      try {
        reading = await Promise.race([
          read(parcel.tracking_number),
          new Promise<PublicTrackingObservation>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve({ kind: "unavailable", reason: "page-unavailable", source: "browser" });
            }, LOOKUP_BUDGET);
          }),
        ]);
      } catch {
        reading = { kind: "unavailable", reason: "page-unavailable", source: "browser" };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const seenAt = fixedNow ?? Date.now();
      if (useFormScript) nextLookupAt = seenAt + lookupSpacing;
      const {pause,count} = updateFailureControl(acquired, reading, parcel.shipment, seenAt);
      const nextFailures = reading.kind === "unavailable" ? Math.min(claimed.consecutive_failures + 1, 20) : 0;
      const delay = reading.kind === "observed" ? retry : pause || parcelFailureDelay(Math.max(1,nextFailures), parcel.provider_id);
      const nextAt = Math.min(Number.MAX_SAFE_INTEGER, seenAt + delay);
      const reported = reading.kind === "observed" ? reading.status : null;
      // Stale pre-advice on the same label cannot reverse a later stage or establish
      // an awaiting-to-delivery sequence after the parcel was already seen in transit.
      const historicalReturnAt = royalMailBookingReturnAt(parcel.carrier_status,parcel.carrier_event_at,parcel.booking_start,seenAt);
      const returnedAt = claimed.returned_at ?? (reading.kind === "observed" && reported === "exception" && reading.returnedToSender ? seenAt :
        historicalReturnAt);
      // Preserve the destination of a completed return. A generic delivered icon can end
      // polling for this label but can never confirm delivery to its customer or handover.
      const returnDeliveredAt = returnedAt && reported === "delivered" ? seenAt : null;
      const status = returnedAt && reported ? "exception" : reported === "awaiting" && claimed.status && claimed.status !== "awaiting" ? null : reported;
      const write = env.DB.prepare(`UPDATE ${checks} SET last_result=?,checked_at=?,lease=NULL,lease_until=0,next_at=?,
          returned_at=?,return_delivered_at=?,consecutive_failures=?,failure_source=?,status_since_at=CASE WHEN ? IS NULL THEN status_since_at
            WHEN status IS ? THEN coalesce(status_since_at,observed_at,?) ELSE ? END,
          status=coalesce(?, status),observed_at=CASE WHEN ? IS NOT NULL THEN ? ELSE observed_at END,
          expecting_at=CASE WHEN ?='awaiting' THEN coalesce(expecting_at,?) ELSE expecting_at END, unavailable_reason=?
          WHERE shipment_id=? AND lease=? AND ${gate} AND ${live}`)
        .bind(reading.kind,seenAt,nextAt,returnedAt,returnDeliveredAt,nextFailures,failureSource(reading),status,status,seenAt,seenAt,status,status,seenAt,status,seenAt,reading.kind === "unavailable" ? reading.reason ?? null : null,
          parcel.shipment,lease,lease,...bounds,...match);

      // The tracking page has no authenticated scan timestamp. Store when we first saw
      // possession and tag the source. Subsequent polls cannot advance this receipt.
      const gotIt = reading.kind === "observed" && reading.royalMailHasParcel === true && status === "in-transit";
      const later = reading.kind === "observed" && reading.laterCustody === true && (status === "out-for-delivery" || status === "delivered");
      const custody = (gotIt || later) && order.status === "Ready" ? env.DB.prepare(`INSERT OR IGNORE INTO wholesale_royal_mail_custody
        (shipment_id,booking_operation,provider_id,number,booking_connection,event_at,event_code,event_kind,observed_at)
        SELECT s.order_id,s.operation,s.provider_id,s.tracking_number,s.booking_connection,?,?,'public_tracking_page',?
        FROM ${monitoredRoyalMailOrders} JOIN ${checks} c ON ${royalMailCustodyJoin("s","c")}
        WHERE ${eligible} AND ${identity} AND ${unchangedCarrier} AND ${gate} AND c.lease=? AND c.returned_at IS NULL AND json_extract(o.data,'$.status')='Ready'
          AND (?=1 OR c.expecting_at BETWEEN s.label_downloaded_at AND ?-1)
          AND coalesce(nullif(s.requested_at,0),s.label_downloaded_at) BETWEEN 1 AND ?
          AND NOT EXISTS(SELECT 1 FROM wholesale_royal_mail_custody previous WHERE previous.number=s.tracking_number
            AND (previous.shipment_id,previous.provider_id,previous.booking_connection) IS NOT (s.order_id,s.provider_id,s.booking_connection))
          AND coalesce(json_extract(o.data,'$.lastCarrierDispatchAt'),0)<coalesce(nullif(s.requested_at,0),s.label_downloaded_at)
        `).bind(seenAt,gotIt ? "PUBLIC_GOT_IT" : "PUBLIC_DELIVERY",seenAt,...bounds,...match,lease,lease,gotIt ? 1 : 0,seenAt,seenAt) : null;
      // Shared restrictions remain authoritative if the booking changed while the page was open.
      const matched = reading.kind === "observed" ? 1 : 0;
      const metered = reading.browserMs === undefined ? 0 : 1;
      const browserMs = reading.browserMs ?? 0;
      const control = env.DB.prepare(`UPDATE ${monitor} SET unreadable_count=?,failure_signature=?,failure_parcels=?,
        failure_window_at=?,pause_reason=?,pause_until=max(pause_until,?),lookup_count=lookup_count+1,
        matched_count=matched_count+?,browser_ms_total=browser_ms_total+?,metered_count=metered_count+? WHERE id=1 AND lease=?`)
        .bind(count,acquired.failure_signature,acquired.failure_parcels,acquired.failure_window_at,acquired.pause_reason,
          Math.min(Number.MAX_SAFE_INTEGER,seenAt+pause),matched,browserMs,metered,lease);
      const dailyUsage = env.DB.prepare(`INSERT INTO ${trackingBrowserUsageTable}
        (day,lookup_count,matched_count,browser_ms_total,metered_count)
        SELECT ?,1,?,?,? WHERE ${gate}
        ON CONFLICT(day) DO UPDATE SET lookup_count=lookup_count+1,matched_count=matched_count+excluded.matched_count,
          browser_ms_total=browser_ms_total+excluded.browser_ms_total,metered_count=metered_count+excluded.metered_count`)
        .bind(trackingUsageUtcDay(seenAt),matched,browserMs,metered,lease);
      const writes = await env.DB.batch(custody ? [custody,write,control,dailyUsage] : [write,control,dailyUsage]);
      if (custody && writes[0].meta.changes) await completeScannedRoyalMailOrder(env, parcel.shipment.slice(0,35));
      if (pause || recovering || timedOut) break;
    }
  } finally {
    await env.DB.prepare(`UPDATE ${monitor} SET lease=NULL,lease_until=0 WHERE id=1 AND lease=?`).bind(lease).run();
  }
}
