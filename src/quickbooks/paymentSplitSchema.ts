import type { Env } from '../http';

export const pendingSplit = "status IN ('sending','uncertain')";
export const splitReceiptBusy = (receipt: string, environment = `${receipt}.environment`, realm = `${receipt}.realm_id`, id = `${receipt}.payment_id`) =>
  `EXISTS(SELECT 1 FROM qb_payment_splits s
    WHERE s.environment=${environment} AND s.realm_id=${realm} AND s.payment_id=${id} AND s.${pendingSplit})`;
export const splitInvoiceBusy = (environment: string, realm: string, invoice: string) => `EXISTS(
  SELECT 1 FROM qb_payment_splits split_operation, json_each(split_operation.targets) split_target
  WHERE split_operation.environment=${environment} AND split_operation.realm_id=${realm}
    AND split_operation.${pendingSplit} AND split_target.value->>'$.invoiceId'=${invoice})`;
export const receiptEvidenceHeld = (receipt: string) => `EXISTS(SELECT 1 FROM qb_payment_evidence_holds h
  WHERE h.environment=${receipt}.environment AND h.realm_id=${receipt}.realm_id AND h.payment_id=${receipt}.payment_id
    AND h.customer_id=${receipt}.customer_id AND h.active=1)`;

export async function migratePaymentSplit(env: Env) {
  await env.DB.batch([
    `CREATE TABLE IF NOT EXISTS qb_payment_evidence_holds (
      environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL,
      customer_id TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)), version INTEGER NOT NULL,
      changed_at INTEGER NOT NULL, changed_by TEXT NOT NULL, PRIMARY KEY(environment,realm_id,payment_id))`,
    `CREATE TABLE IF NOT EXISTS qb_payment_splits (
      id TEXT PRIMARY KEY, environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL,
      customer_id TEXT NOT NULL, local_customer_id TEXT NOT NULL, total_pence INTEGER NOT NULL,
      receipt_version INTEGER NOT NULL, payment_token TEXT NOT NULL, before_pence INTEGER NOT NULL,
      after_pence INTEGER NOT NULL, baseline TEXT NOT NULL, targets TEXT NOT NULL, provider TEXT NOT NULL,
      generation TEXT NOT NULL, connection_version INTEGER NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('sending','uncertain','confirmed','refused')),
      reason TEXT NOT NULL DEFAULT '', submitted_at INTEGER NOT NULL DEFAULT 0, checked_at INTEGER NOT NULL DEFAULT 0)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS qb_split_payment_pending ON qb_payment_splits(environment,realm_id,payment_id)
      WHERE ${pendingSplit}`,
  ].map(statement => env.DB.prepare(statement)));
  const splitProofColumn = () => env.DB.prepare(`SELECT 1 FROM pragma_table_info('qb_payment_live_approval') WHERE name='split_proof_id'`).first();
  if (await splitProofColumn()) return;
  try {
    await env.DB.prepare(`ALTER TABLE qb_payment_live_approval ADD COLUMN split_proof_id TEXT REFERENCES qb_payment_splits(id)`).run();
  } catch (error) {
    if (!await splitProofColumn()) throw error;
  }
}
