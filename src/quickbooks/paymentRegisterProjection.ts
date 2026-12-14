import type { Env } from '../http';
import type { Connection } from './connection';
import { RECEIPT_STALE_AFTER } from './paymentReceiptSync';

// These tables provide the facts used by the register's live read. Keep this
// list in sync with receipt classification, ownership and split suggestions.
const sources = [
  'qb_payment_receipts', 'qb_payment_allocations', 'quickbooks_events',
  'qb_payment_reservations', 'qb_payment_reservation_audit', 'qb_payment_applications', 'qb_payment_evidence_holds', 'qb_payment_splits',
  'qb_internal_shop_customers', 'quickbooks_connections', 'quickbooks_environment_mappings',
  'qb_history_runs', 'qb_history_directory', 'qb_history_feed_cursors', 'qb_history_feed_events',
  'qb_history_delta_mirror', 'qb_history_identities', 'qb_history_delta_merges', 'qb_history_links',
  'qb_history_aliases', 'qb_history_auto_owners', 'qb_history_delta_holds',
  'wholesale_preview', 'wholesale_accounts', 'wholesale_invoiced_elsewhere', 'wholesale_invoices',
  'wholesale_invoice_coverage', 'quickbooks_exports', 'quickbooks_observations',
];

const slots = 64;
// Earlier projections can contain ownership and zero-value decisions that have since been resolved.
const format = 3;
// The largest imports mostly write payment receipts and allocation rows. Their
// primary keys include the company. Other sources can affect multiple companies.
const companySources = new Set(['qb_payment_receipts', 'qb_payment_allocations', 'qb_internal_shop_customers']);
const revision = `(SELECT CAST(r.revision AS TEXT)||':'||COALESCE((
  SELECT revision FROM qb_payment_register_revision c WHERE c.environment=?1 AND c.realm_id=?2
),0) FROM qb_payment_register_revision r WHERE r.environment='' AND r.realm_id='' AND r.activation=2)`;
const bump = (environment: string, realm: string, condition = '1') => `INSERT INTO qb_payment_register_revision(environment,realm_id,revision)
  SELECT ${environment},${realm},1 WHERE ${condition} ON CONFLICT(environment,realm_id) DO UPDATE SET revision=revision+1;`;

export async function migratePaymentRegister(env: Env) {
  await env.DB.batch([
    `CREATE TABLE IF NOT EXISTS qb_payment_register_revision (
      environment TEXT NOT NULL, realm_id TEXT NOT NULL, revision INTEGER NOT NULL,
      activation INTEGER NOT NULL DEFAULT 0 CHECK(activation IN (0,1,2)),
      PRIMARY KEY(environment,realm_id)) WITHOUT ROWID`,
    `INSERT OR IGNORE INTO qb_payment_register_revision VALUES ('','',0,1)`,
    `CREATE TABLE IF NOT EXISTS qb_payment_register_projection (
      environment TEXT NOT NULL, slot INTEGER NOT NULL, cache_key TEXT NOT NULL,
      revision TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(environment,slot)) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS qb_payment_receipts_amount ON qb_payment_receipts
      (environment,realm_id,total_pence DESC,txn_date DESC,payment_id DESC)`,
    `CREATE INDEX IF NOT EXISTS qb_payment_register_pending ON quickbooks_events(environment,realm_id,state,lease_until,retry_at)
      WHERE entity='Payment' AND state IN ('queued','processing')`,
    `CREATE INDEX IF NOT EXISTS qb_payment_register_blocked ON quickbooks_events(environment,realm_id,state,entity_id)
      WHERE entity='Payment' AND state IN ('review','paused')`,
    ...sources.flatMap(table => ['INSERT', 'UPDATE', 'DELETE'].map(operation => {
      // Only customer rows contribute to the projected queries, which exclude
      // free text and order filters. A preview row is keyed by its kind and ID.
      const customer = operation === 'INSERT' ? "WHEN NEW.kind='customer'"
        : operation === 'DELETE' ? "WHEN OLD.kind='customer'" : "WHEN OLD.kind='customer' OR NEW.kind='customer'";
      const condition = table === 'wholesale_preview' ? customer
        : table === 'quickbooks_connections' && operation === 'UPDATE'
          ? `WHEN OLD.environment IS NOT NEW.environment OR OLD.realm_id IS NOT NEW.realm_id OR OLD.generation IS NOT NEW.generation
            OR OLD.version IS NOT NEW.version OR OLD.status IS NOT NEW.status OR OLD.country IS NOT NEW.country OR OLD.currency IS NOT NEW.currency`
          : table === 'quickbooks_events' && operation === 'UPDATE'
            ? `WHEN (OLD.entity='Payment' OR NEW.entity='Payment') AND (
              OLD.environment IS NOT NEW.environment OR OLD.realm_id IS NOT NEW.realm_id OR OLD.entity IS NOT NEW.entity
              OR OLD.entity_id IS NOT NEW.entity_id OR OLD.event_key IS NOT NEW.event_key OR OLD.operation IS NOT NEW.operation
              OR OLD.event_at IS NOT NEW.event_at OR OLD.created_at IS NOT NEW.created_at
              OR (OLD.state IS NOT NEW.state AND (OLD.state IN ('done','review','paused') OR NEW.state IN ('done','review','paused')))
            )` : '';
      const change = companySources.has(table) ? operation === 'INSERT' ? bump('NEW.environment', 'NEW.realm_id')
        : operation === 'DELETE' ? bump('OLD.environment', 'OLD.realm_id')
        : bump('NEW.environment', 'NEW.realm_id') + bump('OLD.environment', 'OLD.realm_id',
          'OLD.environment IS NOT NEW.environment OR OLD.realm_id IS NOT NEW.realm_id')
        : bump("''", "''");
      return `CREATE TRIGGER IF NOT EXISTS qb_register_${table}_${operation.toLowerCase()}
        AFTER ${operation} ON ${table} WHEN EXISTS(
          SELECT 1 FROM qb_payment_register_revision WHERE environment='' AND realm_id='' AND activation=2
        ) ${condition ? `AND (${condition.slice(5)})` : ''}
        BEGIN ${change} END`;
    })),
  ].map(sql => env.DB.prepare(sql)));
}

type SavedRegister = {activation: number; revision: string | null; page: string | null; summary: string | null};

function registerSlot(key: string) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = Math.imul(31, hash) + key.charCodeAt(i) | 0;
  return (hash >>> 0) % slots;
}

export function paymentRegisterProjection(env: Env, company: Connection, filterKey: unknown, pageKey: unknown) {
  const key = [format, company.realm_id, company.generation, company.version, company.status, filterKey];
  const summary = JSON.stringify(key);
  const page = JSON.stringify([...key, pageKey]);
  const pageSlot = registerSlot(page), summarySlot = slots + registerSlot(summary);
  const save = (slot: number, key: string, observedRevision: string, data: unknown) => env.DB.prepare(`
    INSERT INTO qb_payment_register_projection(environment,slot,cache_key,revision,value)
    SELECT ?1,?3,?4,?5,?6 WHERE ${revision}=?5
    ON CONFLICT(environment,slot) DO UPDATE SET cache_key=excluded.cache_key,
      revision=excluded.revision,value=excluded.value`)
    .bind(company.environment, company.realm_id, slot, key, observedRevision, JSON.stringify(data));
  return {
    load: () => env.DB.prepare(`WITH current AS (
        SELECT activation, ${revision} AS revision FROM qb_payment_register_revision WHERE environment='' AND realm_id=''
      )
      SELECT r.activation, r.revision, p.value AS page, s.value AS summary FROM current r
      LEFT JOIN qb_payment_register_projection p ON p.environment=?1 AND p.slot=?3 AND p.cache_key=?4 AND p.revision=r.revision
      LEFT JOIN qb_payment_register_projection s ON s.environment=?1 AND s.slot=?5 AND s.cache_key=?6 AND s.revision=r.revision
      WHERE EXISTS(SELECT 1 FROM qb_payment_sync sync WHERE sync.environment=?1 AND sync.realm_id=?2
        AND sync.connection_generation=?7 AND sync.connection_version=?8 AND sync.phase='cdc'
        AND sync.covered_through>=sync.scan_started_at AND sync.covered_through>=?9)`)
      .bind(company.environment, company.realm_id, pageSlot, page, summarySlot, summary,
        company.generation, company.version, Date.now() - RECEIPT_STALE_AFTER).first<SavedRegister>(),
    // A migration can run while the previous Worker still serves traffic.
    // Begin invalidating only when a register request uses this projection.
    activate: () => env.DB.prepare(`UPDATE qb_payment_register_revision SET activation=2,revision=revision+1
      WHERE environment='' AND realm_id='' AND activation=1`).run(),
    readRevision: () => env.DB.prepare(`SELECT ${revision} AS revision`).bind(company.environment, company.realm_id),
    save: (observedRevision: string, rows: unknown, totals?: unknown) => env.DB.batch([
      save(pageSlot, page, observedRevision, rows),
      ...(totals === undefined ? [] : [save(summarySlot, summary, observedRevision, totals)]),
    ]),
  };
}
