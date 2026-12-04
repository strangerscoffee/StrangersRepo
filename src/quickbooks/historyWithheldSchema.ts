// Only withheld typed document IDs survive publication. Financial values and identity
// evidence stay on the original documents and are rechecked when Admin reads them.
export const HISTORY_WITHHELD_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_publication_checks (
    run_id TEXT PRIMARY KEY REFERENCES qb_history_runs(id) ON UPDATE CASCADE ON DELETE CASCADE,
    automation_version INTEGER NOT NULL, previous_run TEXT, previous_at INTEGER, released INTEGER
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_publication_marks (
    run_id TEXT NOT NULL REFERENCES qb_history_publication_checks(run_id) ON UPDATE CASCADE ON DELETE CASCADE,
    kind TEXT NOT NULL, remote_id TEXT NOT NULL, matched_owner TEXT,
    PRIMARY KEY (run_id,kind,remote_id)
  ) WITHOUT ROWID`,
];
