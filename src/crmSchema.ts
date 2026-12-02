// An account keeps its source ID through checkout upgrades. Readers see the last
// completed generation until every page in the next refresh has been copied.
export const CRM_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_sources (
    id TEXT PRIMARY KEY CHECK(id IN ('consumer','wholesale')),
    mode TEXT NOT NULL CHECK(mode IN ('preview','live')),
    active_generation INTEGER NOT NULL DEFAULT 0,
    generation INTEGER NOT NULL DEFAULT 0,
    cursor TEXT,
    pending_mode TEXT CHECK(pending_mode IN ('preview','live')),
    lease_token TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    last_sync_at INTEGER,
    error TEXT
  )`,
  `INSERT OR IGNORE INTO crm_sources (id,mode) VALUES ('consumer','preview'), ('wholesale','live')`,
  `CREATE TABLE IF NOT EXISTS crm_profiles (
    source TEXT NOT NULL,
    generation INTEGER NOT NULL,
    external_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_name TEXT NOT NULL,
    email TEXT,
    status TEXT NOT NULL,
    order_count INTEGER NOT NULL,
    last_order_at INTEGER,
    net_paid_pence INTEGER,
    outstanding_pence INTEGER,
    orders_json TEXT NOT NULL,
    PRIMARY KEY (source,generation,external_id)
  )`,
  `CREATE INDEX IF NOT EXISTS crm_profiles_directory
    ON crm_profiles (source,generation,sort_name,external_id)`,
  `CREATE INDEX IF NOT EXISTS crm_profiles_activity
    ON crm_profiles (source,generation,last_order_at)`,
  `CREATE TABLE IF NOT EXISTS crm_segments (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL, rule TEXT NOT NULL,
    created_at INTEGER NOT NULL, created_by TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS crm_drafts (
    id TEXT PRIMARY KEY, segment_id TEXT NOT NULL, segment_name TEXT NOT NULL,
    subject TEXT NOT NULL, body TEXT NOT NULL, matched_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL, created_by TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS crm_drafts_recent ON crm_drafts (created_at DESC,id)`,
];
