// Company-scoped read models. A reconnect must reverify receipts before they can be used.
import type { Env } from '../http';
import { frozenCustomerRef } from './historyRouting';

export const PAYMENT_RECEIPT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_payment_receipts (
    environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL,
    connection_generation TEXT NOT NULL, connection_version INTEGER NOT NULL,
    customer_id TEXT NOT NULL, customer_name TEXT NOT NULL, reference TEXT NOT NULL, txn_date TEXT NOT NULL,
    currency TEXT NOT NULL, total_pence INTEGER, unapplied_pence INTEGER, effect TEXT NOT NULL, status TEXT NOT NULL,
    reason TEXT NOT NULL, sync_token INTEGER NOT NULL DEFAULT -1, provider_updated_at INTEGER NOT NULL,
    read_started_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, evidence_key TEXT NOT NULL, write_key TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(environment,realm_id,payment_id))`,
  `CREATE INDEX IF NOT EXISTS qb_payment_receipts_date ON qb_payment_receipts(environment,realm_id,txn_date DESC,payment_id DESC)`,
  `CREATE INDEX IF NOT EXISTS qb_payment_receipts_customer ON qb_payment_receipts(environment,realm_id,customer_id,txn_date DESC)`,
  `CREATE TABLE IF NOT EXISTS qb_payment_allocations (
    environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL,
    line_number INTEGER NOT NULL, link_number INTEGER NOT NULL, txn_type TEXT NOT NULL, txn_id TEXT NOT NULL,
    amount_pence INTEGER, reversed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(environment,realm_id,payment_id,line_number,link_number),
    FOREIGN KEY(environment,realm_id,payment_id) REFERENCES qb_payment_receipts(environment,realm_id,payment_id))`,
  `CREATE INDEX IF NOT EXISTS qb_payment_allocations_txn ON qb_payment_allocations(environment,realm_id,txn_type,txn_id,payment_id)`,
  `CREATE TABLE IF NOT EXISTS qb_payment_sync (
    environment TEXT NOT NULL, realm_id TEXT NOT NULL, connection_generation TEXT NOT NULL,
    connection_version INTEGER NOT NULL, phase TEXT NOT NULL DEFAULT 'snapshot',
    scan_started_at INTEGER NOT NULL, snapshot_count INTEGER NOT NULL DEFAULT -1, page_size INTEGER NOT NULL DEFAULT 20,
    position INTEGER NOT NULL DEFAULT 1, sweep_cursor TEXT NOT NULL DEFAULT '',
    batch_prefix TEXT NOT NULL DEFAULT '', pending_through INTEGER NOT NULL DEFAULT 0,
    covered_from TEXT NOT NULL DEFAULT '', covered_through INTEGER NOT NULL DEFAULT 0,
    last_success_at INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
    next_at INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(environment,realm_id))`,
  `CREATE INDEX IF NOT EXISTS qb_payment_event_state ON quickbooks_events(environment,realm_id,entity,entity_id,state,created_at)
    WHERE entity='Payment' AND state<>'done'`,
  `CREATE INDEX IF NOT EXISTS qb_payment_export_customer ON quickbooks_exports(environment,realm_id,${frozenCustomerRef('payload')},invoice_id)
    WHERE state='linked' AND remote_id<>''`,
  `CREATE INDEX IF NOT EXISTS qb_payment_matched_customer ON wholesale_invoiced_elsewhere(environment,realm_id,remote_customer_id,customer_id)
    WHERE remote_customer_id<>''`,
];

export async function migratePaymentReceipts(env: Env) {
  await env.DB.batch(PAYMENT_RECEIPT_SCHEMA.map(statement => env.DB.prepare(statement)));
}

export const PAYMENT_RECEIPT_SPEED_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_payment_sync_recent (
    environment TEXT NOT NULL, realm_id TEXT NOT NULL, connection_generation TEXT NOT NULL, connection_version INTEGER NOT NULL,
    from_day TEXT NOT NULL, scan_started_at INTEGER NOT NULL, snapshot_count INTEGER NOT NULL DEFAULT -1,
    page_size INTEGER NOT NULL DEFAULT 20, position INTEGER NOT NULL DEFAULT 1, complete INTEGER NOT NULL DEFAULT 0,
    batch_prefix TEXT NOT NULL DEFAULT '', PRIMARY KEY(environment,realm_id))`,
  `CREATE TABLE IF NOT EXISTS qb_payment_snapshot_reads (
    event_key TEXT PRIMARY KEY, connection_generation TEXT NOT NULL, connection_version INTEGER NOT NULL,
    read_started_at INTEGER NOT NULL, provider_updated_at INTEGER NOT NULL, sync_token INTEGER NOT NULL, payment TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS qb_payment_snapshot_reads_age ON qb_payment_snapshot_reads(read_started_at)`,
];

export async function migratePaymentReceiptSpeed(env: Env) {
  await env.DB.batch(PAYMENT_RECEIPT_SPEED_SCHEMA.map(statement => env.DB.prepare(statement)));
}
