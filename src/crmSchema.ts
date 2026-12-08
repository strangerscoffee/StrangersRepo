export const SEGMENT_RETRY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_deleted_segment_ids (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID`,
  // A request can still arrive after another tab deletes the saved segment.
  `CREATE TRIGGER IF NOT EXISTS crm_remember_deleted_segment
    AFTER DELETE ON crm_segments BEGIN
      INSERT OR IGNORE INTO crm_deleted_segment_ids (id) VALUES (OLD.id);
    END`,
];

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

export const ACCOUNT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_account_records (
    source TEXT NOT NULL, mode TEXT NOT NULL, customer TEXT NOT NULL, id TEXT NOT NULL,
    branch TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, owner TEXT NOT NULL,
    due TEXT NOT NULL, complete INTEGER NOT NULL, detail TEXT NOT NULL,
    extra TEXT NOT NULL, revision INTEGER NOT NULL, changed_at INTEGER NOT NULL,
    PRIMARY KEY(source,mode,customer,id))`,
  "CREATE INDEX IF NOT EXISTS crm_account_due ON crm_account_records(complete,due,source,mode,customer) WHERE due<>''",
];
