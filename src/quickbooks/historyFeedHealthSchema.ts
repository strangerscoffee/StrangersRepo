// Keep delivery and successful catch-up evidence after processed inbox rows expire.
// Each connection generation owns its own observations, including after a reconnect.
const watch = `INSERT INTO qb_history_feed_watch(realm,generation,enabled_since)
  VALUES(NEW.realm,NEW.generation,unixepoch()*1000)
  ON CONFLICT(realm,generation) DO UPDATE SET enabled_since=excluded.enabled_since;`;
const enabled = "NEW.id=1 AND NEW.enabled=1 AND NEW.realm<>'' AND NEW.generation<>''";

export const HISTORY_FEED_HEALTH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_feed_health (
    realm TEXT NOT NULL, generation TEXT NOT NULL, entity TEXT NOT NULL,
    signed_received_at INTEGER NOT NULL DEFAULT 0, catchup_at INTEGER NOT NULL DEFAULT 0,
    catchup_through INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(realm,generation,entity)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_feed_watch (
    realm TEXT NOT NULL, generation TEXT NOT NULL, enabled_since INTEGER NOT NULL,
    PRIMARY KEY(realm,generation)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS qb_feed_pending_by_entity ON qb_history_feed_events
    (realm,generation,entity,created_at,state,retry_at) WHERE state IN ('queued','capture')`,
  `CREATE TRIGGER IF NOT EXISTS qb_feed_watch_insert AFTER INSERT ON qb_history_automation
    WHEN ${enabled} BEGIN ${watch} END`,
  `CREATE TRIGGER IF NOT EXISTS qb_feed_watch_enable AFTER UPDATE OF enabled,realm,generation ON qb_history_automation
    WHEN ${enabled} AND (OLD.enabled<>1 OR OLD.realm<>NEW.realm OR OLD.generation<>NEW.generation)
    BEGIN ${watch} END`,
  `INSERT OR IGNORE INTO qb_history_feed_watch(realm,generation,enabled_since)
    SELECT realm,generation,unixepoch()*1000 FROM qb_history_automation
    WHERE id=1 AND enabled=1 AND realm<>'' AND generation<>''`,
  // Only the current company can be queried. It already has a scope/source index
  // for retained notices. Older, pruned deliveries have no reliable local timestamp.
  `INSERT INTO qb_history_feed_health(realm,generation,entity,signed_received_at)
    SELECT f.realm,f.generation,f.entity,MAX(f.created_at) FROM quickbooks_connections c
    JOIN qb_history_feed_events f ON f.realm=c.realm_id AND f.generation=c.generation AND f.source='webhook'
    WHERE c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP'
    GROUP BY f.realm,f.generation,f.entity
    ON CONFLICT(realm,generation,entity) DO UPDATE SET signed_received_at=excluded.signed_received_at
    WHERE excluded.signed_received_at>signed_received_at`,
  // Before this migration, only a successful CDC read set the next attempt to
  // exactly 24 hours after the local check. Baselines, failed reads and retries
  // cannot supply evidence of a successful independent catch-up.
  `INSERT INTO qb_history_feed_health(realm,generation,entity,catchup_at,catchup_through)
    SELECT realm,generation,entity,last_checked_at,through_at FROM qb_history_feed_cursors
    WHERE last_checked_at>0 AND through_at>0 AND attempts=0 AND capture_after=0 AND retry_at=last_checked_at+86400000
    ON CONFLICT(realm,generation,entity) DO UPDATE SET catchup_at=excluded.catchup_at,catchup_through=excluded.catchup_through
    WHERE excluded.catchup_at>catchup_at`,
];
