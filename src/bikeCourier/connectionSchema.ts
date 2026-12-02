// Connection credentials and pending OAuth state stay out of ordinary JSON backups.
export const BIKE_CONNECTION_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bike_courier_connection (
    id INTEGER PRIMARY KEY CHECK (id=1), version INTEGER NOT NULL DEFAULT 1,
    courier_number TEXT NOT NULL DEFAULT '', opted_in INTEGER NOT NULL DEFAULT 0,
    consent_by TEXT, consent_at INTEGER,
    ready_template TEXT NOT NULL DEFAULT 'strangers_bike_ready',
    dispatch_template TEXT NOT NULL DEFAULT 'strangers_bike_dispatched', language TEXT NOT NULL DEFAULT 'en_GB',
    templates_verified INTEGER NOT NULL DEFAULT 0,
    token_data TEXT, token_context TEXT, generation TEXT, sender TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL DEFAULT 0,
    state_hash TEXT, session_hash TEXT, state_admin TEXT, state_expires INTEGER, state_context TEXT
  )`,
  'INSERT OR IGNORE INTO bike_courier_connection(id) VALUES(1)',
];
