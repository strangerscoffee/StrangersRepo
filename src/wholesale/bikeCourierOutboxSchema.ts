export const BIKE_OUTBOX_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bike_courier_notifications (
    order_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('ready','dispatched')),
    recipient TEXT NOT NULL, parameters TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, claim TEXT,
    provider_id TEXT, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(order_id,kind)
  )`,
  "CREATE INDEX IF NOT EXISTS bike_courier_due ON bike_courier_notifications(state,next_at)",
];
