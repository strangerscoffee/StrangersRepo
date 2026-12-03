// A complete customer directory belongs to one capture of one Live company.
// Deleting or rebasing that capture also deletes or rebases its directory.
export const SMART_HISTORY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_automation (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
    realm TEXT NOT NULL DEFAULT '', generation TEXT NOT NULL DEFAULT '', from_day TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
    lease TEXT NOT NULL DEFAULT '', lease_until INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', last_success INTEGER NOT NULL DEFAULT 0
  )`,
  'INSERT OR IGNORE INTO qb_history_automation(id) VALUES(1)',
  `CREATE TABLE IF NOT EXISTS qb_history_directory (
    run_id TEXT PRIMARY KEY REFERENCES qb_history_runs(id) ON UPDATE CASCADE ON DELETE CASCADE,
    cursor INTEGER NOT NULL DEFAULT 1, expected INTEGER, complete INTEGER NOT NULL DEFAULT 0,
    captured_at INTEGER NOT NULL, page_token TEXT NOT NULL DEFAULT ''
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_identities (
    run_id TEXT NOT NULL REFERENCES qb_history_directory(run_id) ON UPDATE CASCADE ON DELETE CASCADE,
    remote_id TEXT NOT NULL, display_name TEXT NOT NULL, company_name TEXT NOT NULL, qualified_name TEXT NOT NULL,
    email TEXT NOT NULL, child INTEGER NOT NULL, eligible INTEGER NOT NULL,
    PRIMARY KEY(run_id,remote_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_auto_owners (
    realm TEXT NOT NULL, generation TEXT NOT NULL, remote_id TEXT NOT NULL, local_id TEXT NOT NULL,
    PRIMARY KEY(realm,generation,remote_id), UNIQUE(realm,generation,local_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_admin_emails (
    local_id TEXT NOT NULL, email TEXT NOT NULL, PRIMARY KEY(local_id,email)
  ) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS qb_history_forget_changed_email AFTER UPDATE OF data ON wholesale_preview
    WHEN NEW.kind='customer' AND (OLD.data->>'$.email' IS NOT NEW.data->>'$.email'
      OR OLD.data->>'$.accountsEmail' IS NOT NEW.data->>'$.accountsEmail')
    BEGIN DELETE FROM qb_history_admin_emails WHERE local_id=NEW.id AND email NOT IN
      (lower(trim(COALESCE(NEW.data->>'$.email',''))),lower(trim(COALESCE(NEW.data->>'$.accountsEmail','')))); END`,
  `CREATE TRIGGER IF NOT EXISTS qb_history_forget_deleted_email AFTER DELETE ON wholesale_preview WHEN OLD.kind='customer'
    BEGIN DELETE FROM qb_history_admin_emails WHERE local_id=OLD.id; END`,
  'CREATE INDEX IF NOT EXISTS qb_history_reference ON qb_history_docs(run_id,kind,customer_ref,doc_number)',
  'CREATE INDEX IF NOT EXISTS sales_history_document ON sales_history(date,doc,kind,customer)',
];
