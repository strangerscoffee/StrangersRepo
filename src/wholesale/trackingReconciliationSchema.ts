import type { Env } from "../http";

export async function ensureTrackingReconciliationSchema(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_collection_samples (
      id TEXT PRIMARY KEY, booking_connection TEXT NOT NULL, shipment_id TEXT NOT NULL,
      booking_operation TEXT NOT NULL, provider_id INTEGER NOT NULL, number TEXT NOT NULL,
      collection_day TEXT NOT NULL, sampled_at INTEGER NOT NULL, sampled_by TEXT NOT NULL,
      reviewed_at INTEGER, reviewed_by TEXT, carrier_status TEXT, first_scan_at INTEGER,
      observed_status TEXT, observed_at INTEGER, first_custody_at INTEGER,
      check_result TEXT, dispatch_kind TEXT, confirmed_false INTEGER NOT NULL DEFAULT 0,
      UNIQUE(booking_connection, shipment_id, booking_operation, provider_id, number)
    )`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_royal_mail_collection_days ON wholesale_royal_mail_collection_samples(booking_connection,collection_day DESC)"),
  ]);
}
