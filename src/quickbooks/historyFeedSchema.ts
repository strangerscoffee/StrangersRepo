export const HISTORY_FEED_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_feed_state (
    realm TEXT NOT NULL, generation TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(realm,generation)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_feed_events (
    realm TEXT NOT NULL, generation TEXT NOT NULL, event_key TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
    operation TEXT NOT NULL, event_at INTEGER NOT NULL, merged_id TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL CHECK(source IN ('webhook','cdc','recheck')), state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','capture','done')),
    created_at INTEGER NOT NULL, processed_at INTEGER NOT NULL DEFAULT 0, capture_after INTEGER NOT NULL DEFAULT 0,
    replay_after_capture INTEGER NOT NULL DEFAULT 0 CHECK(replay_after_capture IN (0,1)),
    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, lease_owner TEXT NOT NULL DEFAULT '',
    lease_until INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(realm,generation,event_key)
  ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS qb_feed_due ON qb_history_feed_events(realm,generation,state,retry_at,created_at,event_key)',
  `CREATE INDEX IF NOT EXISTS qb_feed_oldest ON qb_history_feed_events(realm,generation,created_at,event_key) WHERE state='queued'`,
  `CREATE INDEX IF NOT EXISTS qb_feed_sales_burst ON qb_history_feed_events(realm,generation,created_at,event_key)
    WHERE state='queued' AND source IN ('webhook','cdc') AND operation='create'
      AND entity IN ('Invoice','SalesReceipt','CreditMemo','RefundReceipt')`,
  'CREATE INDEX IF NOT EXISTS qb_feed_capture ON qb_history_feed_events(realm,generation,state,capture_after)',
  'CREATE INDEX IF NOT EXISTS qb_feed_received ON qb_history_feed_events(realm,generation,source,event_at DESC)',
  'CREATE INDEX IF NOT EXISTS qb_feed_processed ON qb_history_feed_events(realm,generation,processed_at DESC)',
  `CREATE INDEX IF NOT EXISTS qb_feed_retention ON qb_history_feed_events(processed_at) WHERE state='done'`,
  `CREATE TABLE IF NOT EXISTS qb_history_feed_cursors (
    realm TEXT NOT NULL, generation TEXT NOT NULL, entity TEXT NOT NULL, through_at INTEGER NOT NULL DEFAULT 0,
    last_checked_at INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
    capture_after INTEGER NOT NULL DEFAULT 0, lease_owner TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(realm,generation,entity)
  ) WITHOUT ROWID`,
];
