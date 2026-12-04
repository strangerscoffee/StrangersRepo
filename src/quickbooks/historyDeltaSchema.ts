// Private evidence for one Live connection. None of these tables is an outbound billing mapping.
export const HISTORY_DELTA_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_delta_mirror (
    realm TEXT NOT NULL,generation TEXT NOT NULL,entity TEXT NOT NULL,remote_id TEXT NOT NULL,
    facts TEXT NOT NULL,customer_ref TEXT NOT NULL,owner TEXT NOT NULL,present INTEGER NOT NULL,
    source_at INTEGER NOT NULL,seen_at INTEGER NOT NULL,pending INTEGER NOT NULL,
    provider_at INTEGER NOT NULL DEFAULT 0,provider_versioned INTEGER NOT NULL DEFAULT 0,provider_seq INTEGER NOT NULL DEFAULT -1,
    provider_present INTEGER NOT NULL DEFAULT 0,provider_ref TEXT NOT NULL DEFAULT '',provider_void INTEGER NOT NULL DEFAULT 0,
    provider_facts TEXT NOT NULL DEFAULT '',provider_conflict INTEGER NOT NULL DEFAULT 0,provider_token TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(realm,generation,entity,remote_id)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS qb_history_delta_pending ON qb_history_delta_mirror(realm,generation)
    WHERE pending=1`,
  `CREATE TABLE IF NOT EXISTS qb_history_delta_holds (
    realm TEXT NOT NULL,generation TEXT NOT NULL,entity TEXT NOT NULL,remote_id TEXT NOT NULL,observed_at INTEGER NOT NULL,
    PRIMARY KEY(realm,generation,entity,remote_id)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_delta_state (
    realm TEXT NOT NULL,generation TEXT NOT NULL,from_day TEXT NOT NULL,run_id TEXT NOT NULL,
    automation_version INTEGER NOT NULL,complete_run TEXT NOT NULL DEFAULT '',stage INTEGER NOT NULL DEFAULT 0,cursor TEXT NOT NULL DEFAULT '',
    checked INTEGER NOT NULL DEFAULT 0,different INTEGER NOT NULL DEFAULT 0,deferred INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,batch_token TEXT NOT NULL DEFAULT '',baseline_at INTEGER NOT NULL DEFAULT 0,
    clean_from INTEGER NOT NULL DEFAULT 0,checked_at INTEGER NOT NULL DEFAULT 0,
    last_checked INTEGER NOT NULL DEFAULT 0,last_different INTEGER NOT NULL DEFAULT 0,last_deferred INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(realm,generation)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_delta_audits (
    realm TEXT NOT NULL,generation TEXT NOT NULL,run_id TEXT NOT NULL,as_of INTEGER NOT NULL,
    checked INTEGER NOT NULL,different INTEGER NOT NULL,deferred INTEGER NOT NULL,outcome TEXT NOT NULL,
    PRIMARY KEY(realm,generation,run_id)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_delta_differences (
    realm TEXT NOT NULL,generation TEXT NOT NULL,run_id TEXT NOT NULL,entity TEXT NOT NULL,remote_id TEXT NOT NULL,reason TEXT NOT NULL,
    PRIMARY KEY(realm,generation,run_id,entity,remote_id)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_delta_periods (
    realm TEXT NOT NULL,generation TEXT NOT NULL,customer_ref TEXT NOT NULL,from_day TEXT NOT NULL,to_day TEXT NOT NULL,
    requested INTEGER NOT NULL,stage INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 1,lease TEXT NOT NULL DEFAULT '',
    next_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(realm,generation,customer_ref,from_day,to_day)) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS qb_history_delta_due_periods ON qb_history_delta_periods(realm,generation,next_at,requested) WHERE stage<4',
  `CREATE TABLE IF NOT EXISTS qb_history_delta_payments (
    realm TEXT NOT NULL,generation TEXT NOT NULL,payment_id TEXT NOT NULL,invoice_id TEXT NOT NULL,
    PRIMARY KEY(realm,generation,payment_id,invoice_id)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_delta_associations (
    realm TEXT NOT NULL,generation TEXT NOT NULL,entity TEXT NOT NULL,remote_id TEXT NOT NULL,customer_ref TEXT NOT NULL,first_seen INTEGER NOT NULL,
    PRIMARY KEY(realm,generation,entity,remote_id,customer_ref)) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS qb_history_delta_association_customer ON qb_history_delta_associations(realm,generation,customer_ref,entity,remote_id)',
  `CREATE TABLE IF NOT EXISTS qb_history_delta_merges (
    realm TEXT NOT NULL,generation TEXT NOT NULL,event_key TEXT NOT NULL,source_id TEXT NOT NULL,survivor_id TEXT NOT NULL,
    source_child INTEGER NOT NULL,seen_at INTEGER NOT NULL,source_run TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',
    event_at INTEGER NOT NULL DEFAULT 0,event_day TEXT NOT NULL DEFAULT '',
    last_run TEXT NOT NULL DEFAULT '',next_at INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,lease TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(realm,generation,event_key)) WITHOUT ROWID`,
  'CREATE UNIQUE INDEX IF NOT EXISTS qb_history_delta_merge_pair ON qb_history_delta_merges(realm,generation,source_id,survivor_id)',
  "CREATE INDEX IF NOT EXISTS qb_history_delta_open_source ON qb_history_delta_merges(realm,generation,source_id,event_key) WHERE state<>'confirmed'",
  "CREATE INDEX IF NOT EXISTS qb_history_delta_open_survivor ON qb_history_delta_merges(realm,generation,survivor_id,event_day,event_at) WHERE state<>'confirmed'",
  `CREATE TABLE IF NOT EXISTS qb_history_delta_merge_docs (
    realm TEXT NOT NULL,generation TEXT NOT NULL,event_key TEXT NOT NULL,entity TEXT NOT NULL,remote_id TEXT NOT NULL,
    PRIMARY KEY(realm,generation,event_key,entity,remote_id),
    FOREIGN KEY(realm,generation,event_key) REFERENCES qb_history_delta_merges(realm,generation,event_key) ON DELETE CASCADE) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS qb_history_delta_merged_document ON qb_history_delta_merge_docs(realm,generation,entity,remote_id,event_key)',
];
