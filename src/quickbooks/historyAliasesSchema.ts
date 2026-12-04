// Historical ownership is scoped to one Live connection. An explicit withdrawal also blocks later automatic learning.
export const HISTORY_ALIAS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_aliases (
    realm TEXT NOT NULL, generation TEXT NOT NULL, remote_id TEXT NOT NULL, local_id TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), source TEXT NOT NULL CHECK(source IN ('reviewed','merge','invoice')),
    display_name TEXT NOT NULL, evidence_id TEXT NOT NULL, verified_at INTEGER NOT NULL, mutation TEXT NOT NULL,
    PRIMARY KEY(realm,generation,remote_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_alias_checks (
    run_id TEXT PRIMARY KEY REFERENCES qb_history_runs(id) ON UPDATE CASCADE ON DELETE CASCADE
  ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS qb_history_alias_business ON qb_history_aliases(realm,generation,local_id,remote_id)',
  "CREATE INDEX IF NOT EXISTS qb_history_alias_invoice_proof ON wholesale_invoiced_elsewhere(environment,realm_id,remote_customer_id,customer_id) WHERE remote_customer_id<>''",
  "CREATE INDEX IF NOT EXISTS qb_history_alias_document_ref ON qb_history_docs(run_id,kind,doc_number,day,gross) WHERE doc_number<>''",
  'CREATE INDEX IF NOT EXISTS qb_history_alias_mutation ON qb_history_aliases(realm,generation,mutation)',
];
