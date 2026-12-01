import type { Env } from "../http";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { observeRoyalMailPublicPage, type PublicTrackingObservation } from "../royalMailPublicPage";
import { bookingConnection } from "../royalMailRecovery";
import { royalMailCustodyJoin } from "../royalMailScanState";
import { royalMailOrderChanged } from "../wholesaleRoyalMail";
import { eligibleRoyalMailParcel, monitoredRoyalMailOrders } from "./deliveryAttention";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BATCH_SIZE = 3;
// Allow some stale fingerprints in the shortlist without spending a browser lookup on them.
const CANDIDATE_LIMIT = BATCH_SIZE * 2;
const TICK = 15 * MINUTE;
const RETRY = 2 * HOUR;
const checks = "wholesale_royal_mail_public_tracking";
const monitor = "wholesale_royal_mail_public_monitor";
const gate = `EXISTS (SELECT 1 FROM ${monitor} WHERE id=1 AND lease=?)`;
const publicNumber = `length(s.tracking_number) IN (9,11,13,14,16,21) AND s.tracking_number NOT GLOB '*[^0-9A-Z]*'
  AND (s.tracking_number GLOB '*[0-9]*' OR (length(s.tracking_number)=21 AND s.tracking_number NOT GLOB '*[^A-F]*'))`;
// A consignment parent has its first box's reference. Only its current individual box
// rows can be checked; stop using a child as soon as the parent is changed or retired.
const currentConsignment = `(s.consignment_of IS NULL OR EXISTS (
  SELECT 1 FROM wholesale_royal_mail_shipments parent JOIN wholesale_royal_mail_box_plans p ON p.order_id=o.id
  WHERE parent.order_id=s.consignment_of AND parent.order_id=o.id||'-C'||json_array_length(p.weights)
    AND parent.consignment_of IS NULL AND parent.state IN ('labelled','dispatched') AND parent.review_required=0
    AND parent.operation=s.operation AND parent.booking_connection=s.booking_connection AND parent.provider_id=s.provider_id
    AND parent.shipping_fingerprint=s.shipping_fingerprint AND parent.package_weights=p.weights
    AND json_valid(parent.package_numbers) AND json_array_length(parent.package_numbers)=json_array_length(p.weights)
    AND json_extract(parent.package_numbers,'$['||(CAST(substr(s.order_id,38) AS INTEGER)-1)||']')=s.tracking_number
    AND (SELECT count(*) FROM json_each(parent.package_numbers) WHERE value=s.tracking_number)=1))`;
const eligible = `${eligibleRoyalMailParcel} AND ${publicNumber} AND ${currentConsignment}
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
}

/** This observer writes only its own polling records. Public page headings have no carrier event timestamp. */
export async function refreshRoyalMailPublicTracking(
  env: Env, now = Date.now(), observe: typeof observeRoyalMailPublicPage = observeRoyalMailPublicPage,
): Promise<void> {
  const browser = env.ROYAL_MAIL_BROWSER;
  if (env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING !== "yes" || !browser) return;

  const policy = await readRoyalMailPolicy(env);
  const { booking } = await loadRoyalMailConnections(env, policy);
  if (!booking.key) return;
  const account = await bookingConnection(booking.key);
  const bounds = [account, now - 90 * DAY, now, policy.version] as const;
  const lease = crypto.randomUUID();
  const acquired = await env.DB.prepare(`INSERT INTO ${monitor}(id,lease,lease_until,pause_until) VALUES (1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until,pause_until=excluded.pause_until
    WHERE lease_until<=? AND pause_until<=?`).bind(lease,now+TICK,now+TICK,now,now).run();
  if (!acquired.meta.changes) return;

  try {
    const { results } = await env.DB.prepare(`SELECT s.order_id shipment,s.operation,s.provider_id,s.tracking_number,
        s.shipping_fingerprint,s.order_version,o.version,o.data order_data
      FROM ${monitoredRoyalMailOrders} LEFT JOIN ${checks} c ON ${royalMailCustodyJoin("s","c")}
      WHERE ${eligible} AND coalesce(c.next_at,0)<=? AND c.status IS NOT 'delivered'
      ORDER BY coalesce(c.next_at,0),s.order_id LIMIT ?`).bind(...bounds,now,CANDIDATE_LIMIT).all<Candidate>();

    let lookups = 0;
    let unavailable = 0;
    for (const parcel of results) {
      if (lookups === BATCH_SIZE) break;
      const match = [parcel.shipment,parcel.operation,parcel.provider_id,parcel.tracking_number,parcel.version,
        parcel.shipping_fingerprint,parcel.order_version] as const;
      const live = `EXISTS (SELECT 1 FROM ${monitoredRoyalMailOrders} WHERE ${eligible} AND ${identity})`;
      const claimed = await env.DB.prepare(`INSERT INTO ${checks}(shipment_id,booking_operation,booking_connection,provider_id,number,lease,next_at)
        SELECT ?,?,?,?,?,?,? WHERE ${live} AND ${gate}
        ON CONFLICT(shipment_id) DO UPDATE SET booking_operation=excluded.booking_operation,booking_connection=excluded.booking_connection,
          provider_id=excluded.provider_id,number=excluded.number,lease=excluded.lease,next_at=excluded.next_at,
          checked_at=CASE WHEN ${sameCheck} THEN checked_at END, last_result=CASE WHEN ${sameCheck} THEN last_result END,
          status=CASE WHEN ${sameCheck} THEN status END, observed_at=CASE WHEN ${sameCheck} THEN observed_at END
        WHERE NOT (${sameCheck}) OR (next_at<=? AND status IS NOT 'delivered')`)
        .bind(parcel.shipment,parcel.operation,account,parcel.provider_id,parcel.tracking_number,lease,now+RETRY,
          ...bounds,...match,lease,now).run();
      if (!claimed.meta.changes) continue;

      const order = { ...JSON.parse(parcel.order_data), version: parcel.version };
      if (await royalMailOrderChanged(parcel, order)) continue;

      lookups++;
      let reading: PublicTrackingObservation;
      try { reading = await observe(browser, parcel.tracking_number); }
      catch { reading = { kind: "unavailable" }; }
      const status = reading.kind === "observed" ? reading.status : null;
      const write = env.DB.prepare(`UPDATE ${checks} SET last_result=?,checked_at=?,lease=NULL,
          status=coalesce(?, status),observed_at=CASE WHEN ? IS NOT NULL THEN ? ELSE observed_at END
          WHERE shipment_id=? AND lease=? AND ${gate} AND ${live}`)
        .bind(reading.kind,now,status,status,now,parcel.shipment,lease,lease,...bounds,...match);
      if (reading.kind === "unavailable") unavailable++;
      let backoff = 0;
      if (reading.kind === "blocked" || reading.kind === "rate-limited") {
        backoff = Math.max(reading.kind === "blocked" ? DAY : HOUR, reading.retryAfterMs ?? 0);
      } else if (unavailable === BATCH_SIZE) {
        // Every page in a full batch was unreadable, which can indicate a site outage or layout change.
        backoff = 6 * HOUR;
      }
      if (backoff) {
        // Stop the entire monitor, even if the particular booking was replaced during the check.
        await env.DB.batch([write, env.DB.prepare(`UPDATE ${monitor} SET pause_until=max(pause_until,?) WHERE id=1 AND lease=?`)
          .bind(Math.min(Number.MAX_SAFE_INTEGER, now + backoff),lease)]);
        break;
      }
      await write.run();
    }
  } finally {
    await env.DB.prepare(`UPDATE ${monitor} SET lease=NULL,lease_until=0 WHERE id=1 AND lease=?`).bind(lease).run();
  }
}
