// A reviewed snapshot is local reporting data. It has no foreign key to the export queue.
export const HISTORY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_links (
    realm TEXT NOT NULL, generation TEXT NOT NULL, local_id TEXT NOT NULL, remote_id TEXT NOT NULL,
    confirmed_at INTEGER NOT NULL, PRIMARY KEY(realm,generation,local_id), UNIQUE(realm,generation,remote_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_link_versions (
    realm TEXT NOT NULL, generation TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(realm,generation)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_runs (
    id TEXT PRIMARY KEY, realm TEXT NOT NULL, generation TEXT NOT NULL,
    connection_version INTEGER NOT NULL, mapping_version INTEGER NOT NULL, link_version INTEGER NOT NULL DEFAULT 0,
    from_day TEXT NOT NULL, to_day TEXT NOT NULL, created_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'reading' CHECK(state IN ('reading','ready','published')),
    stage INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 1,
    counts TEXT NOT NULL DEFAULT '{}', checked INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0, page_token TEXT NOT NULL DEFAULT '', published_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS qb_history_single_draft ON qb_history_runs((1))
    WHERE state IN ('reading','ready')`,
  `CREATE TABLE IF NOT EXISTS qb_history_docs (
    run_id TEXT NOT NULL REFERENCES qb_history_runs(id) ON DELETE CASCADE ON UPDATE CASCADE,
    kind TEXT NOT NULL, remote_id TEXT NOT NULL, day TEXT NOT NULL,
    customer_ref TEXT NOT NULL, doc_number TEXT NOT NULL, net INTEGER, gross INTEGER, balance INTEGER,
    issue TEXT NOT NULL, lines TEXT NOT NULL, approved_owner TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(run_id,kind,remote_id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS qb_history_account ON qb_history_docs(run_id,customer_ref,day)`,
  `CREATE INDEX IF NOT EXISTS qb_history_reviewed_owner ON qb_history_docs(run_id,approved_owner,day)`,
  `CREATE TABLE IF NOT EXISTS qb_history_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), active_run TEXT NOT NULL DEFAULT '',
    insights INTEGER NOT NULL DEFAULT 0 CHECK(insights IN (0,1)),
    customers INTEGER NOT NULL DEFAULT 0 CHECK(customers IN (0,1)), version INTEGER NOT NULL DEFAULT 0
  )`,
  'INSERT OR IGNORE INTO qb_history_settings(id) VALUES(1)',
];
