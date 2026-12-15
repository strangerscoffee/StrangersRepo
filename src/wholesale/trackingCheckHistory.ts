import type { Env } from "../http";

const history = "wholesale_royal_mail_tracking_checks_history";
const recordCheck = "wholesale_royal_mail_record_tracking_check";
const retentionMs = 90 * 24 * 60 * 60_000;
const recentHealthMs = 7 * 24 * 60 * 60_000;

export function readRecentTrackingChecks(env: Env, account: string, now: number) {
  // Walk the existing time index backwards and stop at the first qualifying attempt.
  const recent = `FROM ${history} INDEXED BY wholesale_royal_mail_tracking_history_age
    WHERE checked_at BETWEEN ? AND ? AND booking_connection=?`;
  const bounds = [now - recentHealthMs, now, account] as const;
  return env.DB.prepare(`SELECT
    (SELECT checked_at ${recent} ORDER BY checked_at DESC LIMIT 1) AS lastCheckedAt,
    (SELECT checked_at ${recent} AND last_result='observed' ORDER BY checked_at DESC LIMIT 1) AS lastMatchedAt`)
    .bind(...bounds, ...bounds).first<{ lastCheckedAt: number | null; lastMatchedAt: number | null }>();
}

export function pruneTrackingCheckHistory(env: Env, now = Date.now()) {
  return env.DB.prepare(`DELETE FROM ${history} WHERE checked_at<?`).bind(now - retentionMs).run();
}

export function trackingCheckFailureSource(row: "c" | "h" | "NEW") {
  return `CASE WHEN ${row}.last_result IN ('blocked','rate-limited','unavailable') AND
    (${row}.failure_source IN ('browser','carrier') OR (${row}.last_result='unavailable' AND ${row}.failure_source='parcel'))
    THEN ${row}.failure_source END`;
}

function recordTrackingCheck(withSource: boolean) {
  // Only a completed, identity-fenced Worker update releases a claimed parcel and records a result.
  return `CREATE TRIGGER IF NOT EXISTS ${recordCheck}
    AFTER UPDATE OF checked_at,last_result ON wholesale_royal_mail_public_tracking
    WHEN OLD.lease IS NOT NULL AND NEW.lease IS NULL AND NEW.checked_at>0 AND NEW.last_result IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO ${history}(booking_connection,shipment_id,booking_operation,provider_id,number,
        checked_at,last_result,status,failure_reason,returned_at,customer_id,customer_name${withSource ? ",failure_source" : ""})
      SELECT NEW.booking_connection,NEW.shipment_id,NEW.booking_operation,NEW.provider_id,NEW.number,
        NEW.checked_at,NEW.last_result,CASE WHEN NEW.last_result='observed' AND NEW.observed_at=NEW.checked_at THEN NEW.status END,
        NEW.unavailable_reason,NEW.returned_at,json_extract(o.data,'$.customerId'),json_extract(o.data,'$.business')
        ${withSource ? "," + trackingCheckFailureSource("NEW") : ""}
      FROM wholesale_preview o WHERE o.kind='order' AND o.id=substr(NEW.shipment_id,1,35);
    END`;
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
    env.DB.prepare(recordTrackingCheck(false)),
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

export async function ensureTrackingCheckHistorySources(env: Env) {
  const hasSource = async () => (await env.DB.prepare(`PRAGMA table_info(${history})`).all<{name: string}>())
    .results.some(column => column.name === "failure_source");
  if (!await hasSource()) {
    try {
      await env.DB.prepare(`ALTER TABLE ${history} ADD COLUMN failure_source TEXT
        CHECK(failure_source IN ('browser','carrier','parcel'))`).run();
    } catch (error) {
      if (!await hasSource()) throw error;
    }
  }
  await env.DB.batch([
    env.DB.prepare(`DROP TRIGGER IF EXISTS ${recordCheck}`),
    env.DB.prepare(recordTrackingCheck(true)),
    // The last observation can recover its own source. Earlier checks from the same booking stay unknown.
    env.DB.prepare(`UPDATE ${history} AS h SET failure_source=${trackingCheckFailureSource("c")}
      FROM wholesale_royal_mail_public_tracking c
      WHERE h.failure_source IS NULL AND c.failure_source IS NOT NULL
        AND h.booking_connection=c.booking_connection AND h.shipment_id=c.shipment_id
        AND h.booking_operation=c.booking_operation AND h.provider_id=c.provider_id AND h.number=c.number
        AND h.checked_at=c.checked_at AND h.last_result=c.last_result AND h.failure_reason IS c.unavailable_reason`),
  ]);
}
