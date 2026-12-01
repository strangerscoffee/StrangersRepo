import type { Env } from "../http";

const history = "wholesale_royal_mail_tracking_checks_history";
const retentionMs = 90 * 24 * 60 * 60_000;

export function pruneTrackingCheckHistory(env: Env, now = Date.now()) {
  return env.DB.prepare(`DELETE FROM ${history} WHERE checked_at<?`).bind(now - retentionMs).run();
}

export async function ensureTrackingCheckHistory(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${history} (
      booking_connection TEXT NOT NULL, shipment_id TEXT NOT NULL, booking_operation TEXT NOT NULL,
      provider_id INTEGER NOT NULL, number TEXT NOT NULL, checked_at INTEGER NOT NULL,
      last_result TEXT NOT NULL, status TEXT, failure_reason TEXT, returned_at INTEGER,
      customer_id TEXT, customer_name TEXT,
      PRIMARY KEY (booking_connection,shipment_id,booking_operation,provider_id,number,checked_at)
    ) WITHOUT ROWID`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_tracking_history_age ON ${history}(checked_at)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_tracked_parcels
      ON wholesale_royal_mail_shipments(booking_connection,label_downloaded_at DESC,order_id DESC)
      WHERE provider_id>0 AND review_required=0 AND state IN ('labelled','dispatched')`),
    // Only the completed, identity-fenced Worker update releases a claimed parcel and assigns a new result.
    // A lease acquisition, a click to schedule a check, or a stale Worker cannot produce a history entry.
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_royal_mail_record_tracking_check
      AFTER UPDATE OF checked_at,last_result ON wholesale_royal_mail_public_tracking
      WHEN OLD.lease IS NOT NULL AND NEW.lease IS NULL AND NEW.checked_at>0 AND NEW.last_result IS NOT NULL
      BEGIN
        INSERT OR IGNORE INTO ${history}(booking_connection,shipment_id,booking_operation,provider_id,number,
          checked_at,last_result,status,failure_reason,returned_at,customer_id,customer_name)
        SELECT NEW.booking_connection,NEW.shipment_id,NEW.booking_operation,NEW.provider_id,NEW.number,
          NEW.checked_at,NEW.last_result,CASE WHEN NEW.last_result='observed' AND NEW.observed_at=NEW.checked_at THEN NEW.status END,
          NEW.unavailable_reason,NEW.returned_at,json_extract(o.data,'$.customerId'),json_extract(o.data,'$.business')
        FROM wholesale_preview o WHERE o.kind='order' AND o.id=substr(NEW.shipment_id,1,35);
      END`),
    // Older Workers retained only their latest attempt. Keep its actual time and result.
    // The order's current name cannot establish which name it had when the old check ran.
    env.DB.prepare(`INSERT OR IGNORE INTO ${history}(booking_connection,shipment_id,booking_operation,provider_id,number,
        checked_at,last_result,status,failure_reason,returned_at)
      SELECT booking_connection,shipment_id,booking_operation,provider_id,number,checked_at,last_result,
        CASE WHEN last_result='observed' AND observed_at=checked_at THEN status END,unavailable_reason,returned_at
      FROM wholesale_royal_mail_public_tracking WHERE last_result IS NOT NULL AND checked_at BETWEEN ? AND ?`)
      .bind(Date.now()-retentionMs,Date.now()),
  ]);
}
