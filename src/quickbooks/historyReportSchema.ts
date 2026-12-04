// Private accounting controls. Month-end totals never create a customer link or an invoice.
export const HISTORY_REPORT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_report_months (
    realm TEXT NOT NULL, generation TEXT NOT NULL, month TEXT NOT NULL,
    connection_version INTEGER NOT NULL, mapping_version INTEGER NOT NULL, link_version INTEGER NOT NULL,
    run_id TEXT NOT NULL DEFAULT '', source_at INTEGER NOT NULL DEFAULT 0,
    checked_at INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
    lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
    source_hash TEXT NOT NULL DEFAULT '', item_keys TEXT NOT NULL DEFAULT '[]',
    verified_run TEXT NOT NULL DEFAULT '', verified INTEGER NOT NULL DEFAULT 0,
    result TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(realm,generation,month)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_report_rechecks (
    realm TEXT NOT NULL, generation TEXT NOT NULL, month TEXT NOT NULL, customer_ref TEXT NOT NULL,
    connection_version INTEGER NOT NULL, mapping_version INTEGER NOT NULL, link_version INTEGER NOT NULL,
    requested_at INTEGER NOT NULL, processed_at INTEGER NOT NULL DEFAULT 0, evidence_hash TEXT NOT NULL,
    PRIMARY KEY(realm,generation,month,customer_ref),
    FOREIGN KEY(realm,generation,month) REFERENCES qb_history_report_months(realm,generation,month) ON DELETE CASCADE
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS qb_history_report_days ON qb_history_docs(run_id,day,kind,remote_id)`,
  `CREATE INDEX IF NOT EXISTS qb_history_report_pending ON qb_history_report_rechecks(realm,generation,requested_at)
    WHERE processed_at=0`,
];
