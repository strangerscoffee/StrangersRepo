import type { Env } from '../http';
import { activeCompany, companyScope, type Connection } from './connection';
import { internalShopReceipt } from './internalShopPayments';
import { reservationIntegrityIssue } from './paymentIntegrity';
import { zeroNonCashObligation } from './paymentReceipts';
import { verifiedOwnerQuery } from './paymentReservations';

const SAMPLE = 100;
export const invoiceSyncFreshness = 30 * 60_000;

export async function migratePaymentHealth(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS qb_finance_oldest_event ON quickbooks_events(environment,realm_id,entity,created_at,event_key)
      WHERE state IN ('queued','processing','review','paused')`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS qb_finance_linked_invoice ON quickbooks_exports(environment,realm_id,id DESC)
      WHERE state='linked' AND remote_id<>''`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS qb_payment_integrity_sweep (
      environment TEXT NOT NULL, realm_id TEXT NOT NULL, generation TEXT NOT NULL, connection_version INTEGER NOT NULL,
      cursor TEXT NOT NULL DEFAULT '', next_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(environment,realm_id)) WITHOUT ROWID`),
  ]);
}

/** Health examines bounded samples of saved evidence and indexes into outstanding queues. */
export async function paymentHealth(env: Env, company: Connection) {
  if (company.status !== 'connected' || !company.realm_id) return null;
  const now = Date.now();
  const oldest = (entity: 'Payment' | 'Invoice') => env.DB.prepare(`SELECT e.entity_id AS id,e.created_at AS at,e.state,
    CASE WHEN e.entity='Payment' THEN EXISTS(SELECT 1 FROM qb_payment_receipts p WHERE p.environment=e.environment
      AND p.realm_id=e.realm_id AND p.payment_id=e.entity_id) ELSE 0 END AS receiptSaved
    FROM quickbooks_events e WHERE e.environment=? AND e.realm_id=? AND e.entity=? AND e.state IN ('queued','processing','review','paused')
    ORDER BY e.created_at,e.event_key LIMIT 1`).bind(company.environment, company.realm_id, entity)
    .first<{ id: string; at: number; state: string; receiptSaved: number }>();
  const [receiptRows, invoiceRows, oldestPayment, oldestInvoice, poll] = await Promise.all([
    env.DB.prepare(`WITH ${verifiedOwnerQuery()}, sampled AS MATERIALIZED (
      SELECT p.* FROM qb_payment_receipts p WHERE p.environment=?1 AND p.realm_id=?2
      ORDER BY p.txn_date DESC,p.payment_id DESC LIMIT ${SAMPLE}
    ), current_cash AS MATERIALIZED (
      SELECT p.*,${internalShopReceipt('p')} AS internal_shop FROM sampled p WHERE p.connection_generation=?3 AND p.connection_version=?5 AND p.currency=?6
        AND p.effect='cash' AND p.status IN ('available','applied')
    ), duplicate_signatures AS (
      SELECT customer_id,txn_date,total_pence,lower(trim(reference)) AS ref FROM current_cash p
      WHERE NOT internal_shop AND trim(reference)<>'' AND customer_id<>'' AND txn_date<>'' AND total_pence>0
      GROUP BY customer_id,txn_date,total_pence,ref HAVING COUNT(*)>1
    )
    SELECT p.payment_id AS id, (d.ref IS NOT NULL AND NOT p.internal_shop) AS duplicate, ${reservationIntegrityIssue} AS integrity,
      (NOT p.internal_shop AND v.remote_id IS NULL AND (p.unapplied_pence>0
        OR EXISTS(SELECT 1 FROM trusted t WHERE t.remote_id=p.customer_id))) AS owner,
      1 AS verified
    FROM current_cash p LEFT JOIN owners v ON v.remote_id=p.customer_id
    LEFT JOIN duplicate_signatures d ON d.customer_id=p.customer_id AND d.txn_date=p.txn_date
      AND d.total_pence=p.total_pence AND d.ref=lower(trim(p.reference))
    UNION ALL SELECT p.payment_id,0,
      (p.connection_generation=?3 AND p.connection_version=?5 AND p.currency=?6 AND ${zeroNonCashObligation}),0,0
    FROM sampled p WHERE NOT EXISTS(SELECT 1 FROM current_cash c WHERE c.payment_id=p.payment_id)`)
      .bind(company.environment, company.realm_id, company.generation, null, company.version, company.currency)
      .all<{ id: string; duplicate: number; integrity: number; owner: number; verified: number }>(),
    env.DB.prepare(`WITH sampled AS MATERIALIZED (
      SELECT id,invoice_id FROM quickbooks_exports WHERE environment=? AND realm_id=? AND state='linked' AND remote_id<>''
      ORDER BY id DESC LIMIT ${SAMPLE}
    )
    SELECT e.invoice_id AS id,CASE WHEN o.observed_at>=? AND (o.status='review' OR o.invoice_issue<>'' OR o.reason<>'')
        THEN 1 ELSE 0 END AS difference,
      (o.export_id IS NULL OR o.observed_at<? OR o.status='review' OR o.outstanding_pence IS NULL) AS unconfirmed
    FROM sampled e LEFT JOIN quickbooks_observations o ON o.export_id=e.id`)
      .bind(company.environment, company.realm_id, company.updated_at, company.updated_at)
      .all<{ id: number; difference: number; unconfirmed: number }>(),
    oldest('Payment'), oldest('Invoice'),
    env.DB.prepare('SELECT checkpoint,last_error FROM quickbooks_reconciliation WHERE environment=? AND realm_id=?')
      .bind(company.environment, company.realm_id).first<{ checkpoint: string; last_error: string }>(),
  ]);
  const issues = <T extends { id: string | number }>(rows: T[], test: (row: T) => boolean) => {
    const found = rows.filter(test);
    return { count: found.length, firstId: found[0]?.id ?? null };
  };
  const rows = receiptRows.results, invoices = invoiceRows.results;
  const invoiceCheckedAt = Date.parse(poll?.checkpoint || '');
  return {
    checkedAt: now, sampleLimit: SAMPLE, receiptSample: rows.length, receiptVerified: rows.filter(row => row.verified).length,
    invoiceSample: invoices.length,
    invoiceSync: {
      checkedAt: Number.isFinite(invoiceCheckedAt) && invoiceCheckedAt >= company.updated_at ? invoiceCheckedAt : null,
      stale: !Number.isFinite(invoiceCheckedAt) || invoiceCheckedAt < Math.max(company.updated_at, now - invoiceSyncFreshness),
      retrying: Boolean(poll?.last_error), oldest: oldestInvoice,
      unconfirmed: issues(invoices, row => Boolean(row.unconfirmed)),
    },
    allocation: issues(rows, row => Boolean(row.integrity)),
    duplicate: issues(rows, row => Boolean(row.duplicate)),
    ownership: issues(rows, row => Boolean(row.owner)),
    difference: issues(invoices, row => Boolean(row.difference)),
    oldestPayment,
  };
}

const sweepInterval = 15 * 60_000;
const day = 24 * 60 * 60_000;
const sweepPage = 80;
const maxRechecks = 3;

/** Queue a small number of authoritative reads in the existing payment workflow. */
export async function queuePaymentIntegrityRechecks(env: Env, company: Connection, now = Date.now()) {
  if (company.status !== 'connected' || company.currency !== 'GBP' || company.country !== 'GB') return;
  const claimed = await env.DB.prepare(`INSERT INTO qb_payment_integrity_sweep(environment,realm_id,generation,connection_version,next_at)
    SELECT ?,?,?,?,? WHERE ${activeCompany}
    ON CONFLICT(environment,realm_id) DO UPDATE SET
      cursor=CASE WHEN generation=excluded.generation AND connection_version=excluded.connection_version THEN cursor ELSE '' END,
      generation=excluded.generation,connection_version=excluded.connection_version,next_at=excluded.next_at
    WHERE next_at<=? OR generation<>excluded.generation OR connection_version<>excluded.connection_version
    RETURNING cursor`)
    .bind(...companyScope(company), now + sweepInterval, ...companyScope(company), now).first<{ cursor: string }>();
  if (!claimed) return;
  const prefix = `payment-integrity:${company.environment}:${company.realm_id}:${company.generation}:${company.version}:${Math.floor(now / day)}:`;
  const { results } = await env.DB.prepare(`WITH page AS MATERIALIZED (
      SELECT * FROM qb_payment_receipts WHERE environment=? AND realm_id=? AND payment_id>?
      ORDER BY payment_id LIMIT ${sweepPage}
    )
    SELECT p.payment_id AS id, (p.connection_generation=? AND p.connection_version=? AND ${reservationIntegrityIssue}
      AND NOT EXISTS(SELECT 1 FROM quickbooks_events e WHERE e.environment=p.environment AND e.realm_id=p.realm_id
        AND e.entity='Payment' AND e.entity_id=p.payment_id AND (e.state<>'done' OR e.event_key=?||p.payment_id))) AS recheck
    FROM page p ORDER BY p.payment_id`)
    .bind(company.environment, company.realm_id, claimed.cursor, company.generation, company.version, prefix)
    .all<{ id: string; recheck: number }>();
  const matching = results.filter(row => row.recheck && /^\d{1,32}$/.test(row.id));
  const queued = matching.slice(0, maxRechecks);
  const cursor = matching.length > maxRechecks ? queued.at(-1)!.id :
    results.length === sweepPage ? results.at(-1)!.id : '';
  const fence = `EXISTS(SELECT 1 FROM qb_payment_integrity_sweep s WHERE s.environment=? AND s.realm_id=?
    AND s.generation=? AND s.connection_version=? AND s.next_at=?)`;
  await env.DB.batch([
    ...queued.map(({ id }) => env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      SELECT ?,?,?,'Payment',?,'check',?,? WHERE ${activeCompany} AND ${fence}
      AND NOT EXISTS(SELECT 1 FROM quickbooks_events e WHERE e.environment=? AND e.realm_id=? AND e.entity='Payment' AND e.entity_id=? AND e.state<>'done')
      ON CONFLICT(event_key) DO NOTHING`)
      .bind(prefix + id, company.environment, company.realm_id, id, now, now, ...companyScope(company),
        ...companyScope(company), now + sweepInterval, company.environment, company.realm_id, id)),
    env.DB.prepare(`UPDATE qb_payment_integrity_sweep SET cursor=?
      WHERE environment=? AND realm_id=? AND generation=? AND connection_version=? AND next_at=?`)
      .bind(cursor, ...companyScope(company), now + sweepInterval),
  ]);
}
