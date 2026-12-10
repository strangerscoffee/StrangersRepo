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
// Replies the courier sends to the business number (the owner's request, 9 Dec 2026), from Meta's webhook.
// Keyed by WhatsApp's message ID so Meta's retries store and announce each reply once. Not in backups.
export const BIKE_REPLY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bike_courier_replies (
    message_id TEXT PRIMARY KEY, order_id TEXT, matched TEXT NOT NULL DEFAULT '' CHECK(matched IN ('','reply','only')),
    text TEXT NOT NULL, sent_at INTEGER NOT NULL, received_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS bike_courier_replies_order ON bike_courier_replies(order_id,sent_at)",
  "CREATE INDEX IF NOT EXISTS bike_courier_replies_recent ON bike_courier_replies(received_at)",
];
// Cancellations (the owner's request, 10 Dec 2026): when an order the courier was already told about is switched to
// Royal Mail, he's sent the cancellation template. One row per cancellation; not in backups.
export const BIKE_CANCEL_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bike_courier_cancellations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, recipient TEXT NOT NULL, parameters TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, claim TEXT,
    provider_id TEXT, detail TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS bike_courier_cancel_due ON bike_courier_cancellations(state,next_at)",
  "CREATE INDEX IF NOT EXISTS bike_courier_cancel_order ON bike_courier_cancellations(order_id)",
];
