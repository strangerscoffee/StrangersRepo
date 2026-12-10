import type { Env } from '../http';

// A saved order amount is the early-payment ceiling. Older orders have the item total
// and delivery stored separately. The provider invoice adds a further ceiling once linked.
export const ORDER_PAYMENT_CEILING = `COALESCE(json_extract(o.data,'$.totalPence'),
  json_extract(o.data,'$.pence')+COALESCE(json_extract(o.data,'$.deliveryPence'),0),0)`;
export const PAYABLE_ORDER = `json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL
  AND json_extract(o.data,'$.status') IS NOT 'Cancelled' AND substr(o.id,1,3)='WS-'`;

export const PAYMENT_RESERVATION_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_payment_reservations (
    id TEXT PRIMARY KEY, environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL,
    order_id TEXT NOT NULL, local_customer_id TEXT NOT NULL, customer_id TEXT NOT NULL, currency TEXT NOT NULL,
    amount_pence INTEGER NOT NULL CHECK(amount_pence>=0), requested_pence INTEGER NOT NULL CHECK(requested_pence>0),
    applied_pence INTEGER NOT NULL DEFAULT 0 CHECK(applied_pence>=0), status TEXT NOT NULL
      CHECK(status IN ('reserved','released','applied','review')), reason TEXT NOT NULL DEFAULT '',
    invoice_id INTEGER, provider_invoice_id TEXT, version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL,
    CHECK(amount_pence+applied_pence<=requested_pence)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS qb_payment_reservation_active ON qb_payment_reservations(environment,realm_id,payment_id,order_id)
    WHERE status IN ('reserved','review')`,
  `CREATE INDEX IF NOT EXISTS qb_payment_reservation_order ON qb_payment_reservations(order_id,environment,realm_id,status)`,
  `CREATE INDEX IF NOT EXISTS qb_payment_reservation_receipt ON qb_payment_reservations(environment,realm_id,payment_id,updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS qb_payment_order_reference ON wholesale_preview(json_extract(data,'$.customerId'),json_extract(data,'$.reference'))
    WHERE kind='order'`,
  `CREATE TABLE IF NOT EXISTS qb_payment_reservation_audit (
    reservation_id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, amount_pence INTEGER NOT NULL,
    applied_pence INTEGER NOT NULL, reason TEXT NOT NULL, invoice_id INTEGER, provider_invoice_id TEXT,
    actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(reservation_id,version)
  ) WITHOUT ROWID`,
  ...['INSERT','UPDATE'].map(event => `CREATE TRIGGER IF NOT EXISTS qb_payment_reservation_audit_${event.toLowerCase()}
    AFTER ${event} ON qb_payment_reservations BEGIN
      INSERT INTO qb_payment_reservation_audit VALUES(new.id,new.version,new.status,new.amount_pence,new.applied_pence,
        new.reason,new.invoice_id,new.provider_invoice_id,new.updated_by,new.updated_at);
    END`),
  `CREATE TABLE IF NOT EXISTS qb_payment_applications (
    id TEXT PRIMARY KEY, reservation_id TEXT NOT NULL REFERENCES qb_payment_reservations(id),
    environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL, invoice_id INTEGER NOT NULL,
    provider_invoice_id TEXT NOT NULL, connection_generation TEXT NOT NULL, connection_version INTEGER NOT NULL,
    receipt_version INTEGER NOT NULL, reservation_version INTEGER NOT NULL, export_id INTEGER NOT NULL,
    export_version INTEGER NOT NULL, order_version INTEGER NOT NULL, payment_token TEXT NOT NULL,
    amount_pence INTEGER NOT NULL CHECK(amount_pence>0), payment_before_pence INTEGER NOT NULL,
    invoice_before_pence INTEGER NOT NULL, baseline_links TEXT NOT NULL, payload TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('intuit-sandbox','intuit-live','fixture')),
    status TEXT NOT NULL CHECK(status IN ('sending','uncertain','confirmed','refused')),
    reason TEXT NOT NULL DEFAULT '', submitted_at INTEGER NOT NULL DEFAULT 0, checked_at INTEGER NOT NULL DEFAULT 0,
    actor TEXT NOT NULL, created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS qb_payment_application_payment ON qb_payment_applications(environment,realm_id,payment_id)
    WHERE status IN ('sending','uncertain')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS qb_payment_application_invoice ON qb_payment_applications(environment,realm_id,provider_invoice_id)
    WHERE status IN ('sending','uncertain')`,
  `CREATE INDEX IF NOT EXISTS qb_payment_application_reservation ON qb_payment_applications(reservation_id,created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS qb_payment_application_evidence ON qb_payment_applications(provider,status,checked_at DESC)`,
  `CREATE TABLE IF NOT EXISTS qb_payment_capabilities (
    environment TEXT NOT NULL,realm_id TEXT NOT NULL,generation TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,
    auto_reserve INTEGER NOT NULL CHECK(auto_reserve IN (0,1)),sandbox_apply INTEGER NOT NULL CHECK(sandbox_apply IN (0,1)),
    actor TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(environment,realm_id,generation)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_payment_capability_audit (
    environment TEXT NOT NULL,realm_id TEXT NOT NULL,generation TEXT NOT NULL,version INTEGER NOT NULL,
    auto_reserve INTEGER NOT NULL,sandbox_apply INTEGER NOT NULL,actor TEXT NOT NULL,updated_at INTEGER NOT NULL,
    PRIMARY KEY(environment,realm_id,generation,version)
  ) WITHOUT ROWID`,
  ...['INSERT', 'UPDATE'].map(event => `CREATE TRIGGER IF NOT EXISTS qb_payment_capability_audit_${event.toLowerCase()}
    AFTER ${event} ON qb_payment_capabilities BEGIN
      INSERT INTO qb_payment_capability_audit VALUES(new.environment,new.realm_id,new.generation,new.version,
        new.auto_reserve,new.sandbox_apply,new.actor,new.updated_at);
    END`),
  `CREATE TABLE IF NOT EXISTS qb_payment_live_approval (
    realm_id TEXT NOT NULL, generation TEXT NOT NULL, connection_version INTEGER NOT NULL, settings_version INTEGER NOT NULL,
    sandbox_application_id TEXT NOT NULL REFERENCES qb_payment_applications(id), reviewer TEXT NOT NULL, approved_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, paused_at INTEGER NOT NULL DEFAULT 0, paused_by TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(realm_id,generation,connection_version)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_payment_live_approval_audit (
    realm_id TEXT NOT NULL, generation TEXT NOT NULL, connection_version INTEGER NOT NULL, version INTEGER NOT NULL,
    sandbox_application_id TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('approved','paused')),
    actor TEXT NOT NULL, happened_at INTEGER NOT NULL, PRIMARY KEY(realm_id,generation,connection_version,version)
  ) WITHOUT ROWID`,
  ...['INSERT', 'UPDATE'].map(event => `CREATE TRIGGER IF NOT EXISTS qb_payment_live_approval_audit_${event.toLowerCase()}
    AFTER ${event} ON qb_payment_live_approval BEGIN
      INSERT INTO qb_payment_live_approval_audit VALUES(new.realm_id,new.generation,new.connection_version,new.version,
        new.sandbox_application_id,CASE WHEN new.paused_at>0 THEN 'paused' ELSE 'approved' END,
        CASE WHEN new.paused_at>0 THEN new.paused_by ELSE new.reviewer END,
        CASE WHEN new.paused_at>0 THEN new.paused_at ELSE new.approved_at END);
    END`),
  `CREATE TRIGGER IF NOT EXISTS qb_payment_order_amount_fell AFTER UPDATE OF data ON wholesale_preview
    WHEN new.kind='order' AND COALESCE(json_extract(new.data,'$.totalPence'),json_extract(new.data,'$.pence')+COALESCE(json_extract(new.data,'$.deliveryPence'),0),0)
      < COALESCE(json_extract(old.data,'$.totalPence'),json_extract(old.data,'$.pence')+COALESCE(json_extract(old.data,'$.deliveryPence'),0),0)
    BEGIN
      UPDATE qb_payment_reservations SET amount_pence=amounts.cap,
        status=CASE WHEN amounts.cap>0 THEN qb_payment_reservations.status WHEN qb_payment_reservations.applied_pence>0 THEN 'review' ELSE 'released' END,
        reason='The saved order total fell.',version=qb_payment_reservations.version+1,
        updated_at=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),updated_by='Order update'
      FROM (
        WITH holds AS MATERIALIZED (
          SELECT r.id,r.amount_pence,${ORDER_PAYMENT_CEILING} AS total,
            SUM(r.applied_pence) OVER (PARTITION BY r.environment,r.realm_id) AS applied,
            SUM(r.amount_pence) OVER (PARTITION BY r.environment,r.realm_id ORDER BY r.created_at,r.id) AS held
          FROM qb_payment_reservations r JOIN wholesale_preview o ON o.kind='order' AND o.id=r.order_id
          WHERE r.order_id=new.id AND r.status<>'released'
        ) SELECT id,MAX(0,MIN(amount_pence,total-applied-held+amount_pence)) AS cap FROM holds
      ) amounts
      WHERE qb_payment_reservations.id=amounts.id AND qb_payment_reservations.amount_pence>amounts.cap
        AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=qb_payment_reservations.id AND a.status IN ('sending','uncertain'));
    END`,
  // Order writes and reservation releases share the same transaction, including cancellations by another Admin.
  `CREATE TRIGGER IF NOT EXISTS qb_payment_order_cancelled AFTER UPDATE OF data ON wholesale_preview
    WHEN new.kind='order' AND (json_extract(new.data,'$.deletedAt') IS NOT NULL OR json_extract(new.data,'$.status')='Cancelled'
      OR json_extract(new.data,'$.preview')<>0 OR json_extract(new.data,'$.customerId') IS NOT json_extract(old.data,'$.customerId'))
    BEGIN
      UPDATE qb_payment_reservations SET status=CASE WHEN applied_pence>0 THEN 'review' ELSE 'released' END,
        amount_pence=0, reason='The reserved order was cancelled, deleted or moved to another business.',
        version=version+1,updated_at=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),updated_by='Order update'
      WHERE order_id=new.id AND status IN ('reserved','applied')
        AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=qb_payment_reservations.id
          AND a.status IN ('sending','uncertain'));
    END`,
];

export async function migratePaymentReservations(env: Env) {
  await env.DB.batch(PAYMENT_RESERVATION_SCHEMA.map(sql => env.DB.prepare(sql)));
}
