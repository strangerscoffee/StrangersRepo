import type { Env } from '../http';
export const legacyAllocationReview = 'The original QuickBooks allocation was not recorded for this reservation. Review the receipt in QuickBooks and release the hold before reserving it again.';

const activeReservationIndex = `CREATE UNIQUE INDEX IF NOT EXISTS qb_payment_reservation_active_evidence ON qb_payment_reservations(environment,realm_id,payment_id,order_id)
  WHERE status='reserved' OR (status='review' AND allocation_baseline IS NOT NULL AND amount_pence>0)`;

// A saved order amount is the early-payment ceiling. Older orders have the item total
// and delivery stored separately. The provider invoice adds a further ceiling once linked.
export const ORDER_PAYMENT_CEILING = `COALESCE(json_extract(o.data,'$.totalPence'),
  json_extract(o.data,'$.pence')+COALESCE(json_extract(o.data,'$.deliveryPence'),0),0)`;
export const PAYABLE_ORDER = `json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL
  AND json_extract(o.data,'$.status') IS NOT 'Cancelled' AND substr(o.id,1,3)='WS-'`;

const releaseIneligibleHolds = (order: string, actor: string) => `UPDATE qb_payment_reservations SET
  status=CASE WHEN applied_pence>0 THEN 'review' ELSE 'released' END,
  amount_pence=0,reason='The reserved order was cancelled, deleted or moved to another business.',
  version=version+1,updated_at=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER),updated_by='${actor}'
  WHERE ${order} AND (status IN ('reserved','applied') OR (status='review' AND amount_pence>0))
    AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=qb_payment_reservations.id
      AND a.status IN ('sending','uncertain'))`;

// Order writes and reservation releases share the same transaction.
const orderCancellationTrigger = `CREATE TRIGGER IF NOT EXISTS qb_payment_order_cancelled AFTER UPDATE OF data ON wholesale_preview
  WHEN new.kind='order' AND (json_extract(new.data,'$.deletedAt') IS NOT NULL OR json_extract(new.data,'$.status')='Cancelled'
    OR json_extract(new.data,'$.preview') IS NOT 0 OR json_extract(new.data,'$.customerId') IS NOT json_extract(old.data,'$.customerId'))
  BEGIN ${releaseIneligibleHolds('order_id=new.id', 'Order update')}; END`;

export const PAYMENT_RESERVATION_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_payment_reservations (
    id TEXT PRIMARY KEY, environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL,
    order_id TEXT NOT NULL, local_customer_id TEXT NOT NULL, customer_id TEXT NOT NULL, currency TEXT NOT NULL,
    amount_pence INTEGER NOT NULL CHECK(amount_pence>=0), requested_pence INTEGER NOT NULL CHECK(requested_pence>0),
    applied_pence INTEGER NOT NULL DEFAULT 0 CHECK(applied_pence>=0), status TEXT NOT NULL
      CHECK(status IN ('reserved','released','applied','review')), reason TEXT NOT NULL DEFAULT '',
    invoice_id INTEGER, provider_invoice_id TEXT, version INTEGER NOT NULL DEFAULT 1,
    allocation_baseline TEXT, allocation_claims TEXT NOT NULL DEFAULT '[]',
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
  orderCancellationTrigger,
];

export async function migratePaymentReservations(env: Env) {
  await env.DB.batch(PAYMENT_RESERVATION_SCHEMA.map(sql => env.DB.prepare(sql)));
}

export async function migratePaymentCancellationHolds(env: Env) {
  await env.DB.batch([
    env.DB.prepare('DROP TRIGGER IF EXISTS qb_payment_order_cancelled'),
    env.DB.prepare(orderCancellationTrigger),
    // Earlier rows without an allocation baseline still need provider evidence if the order record is missing.
    env.DB.prepare(releaseIneligibleHolds(`(EXISTS(SELECT 1 FROM wholesale_preview o
      WHERE o.kind='order' AND o.id=qb_payment_reservations.order_id
        AND ((${PAYABLE_ORDER}) IS NOT TRUE OR json_extract(o.data,'$.customerId') IS NOT qb_payment_reservations.local_customer_id))
      OR (allocation_baseline IS NOT NULL AND NOT EXISTS(SELECT 1 FROM wholesale_preview o
        WHERE o.kind='order' AND o.id=qb_payment_reservations.order_id)))`, 'Order eligibility migration')),
  ]);
}


export async function migratePaymentAllocationEvidence(env: Env) {
  const existing = () => env.DB.prepare('PRAGMA table_info(qb_payment_reservations)').all<{ name: string }>();
  for (const [column, definition] of [
    ['allocation_baseline', 'TEXT'],
    ['allocation_claims', "TEXT NOT NULL DEFAULT '[]'"],
  ]) {
    if ((await existing()).results.some(row => row.name === column)) continue;
    try { await env.DB.prepare(`ALTER TABLE qb_payment_reservations ADD COLUMN ${column} ${definition}`).run(); }
    catch (error) {
      if (!(await existing()).results.some(row => row.name === column)) throw error;
    }
  }
  const at = Date.now();
  // Only a completed write with exact read-back can supply a historical claim.
  // Exclude overlapping historical writes and preserve their original audit evidence.
  const exactClaims = env.DB.prepare(`WITH exact AS MATERIALIZED (
      SELECT a.id,a.reservation_id,a.environment,a.realm_id,a.payment_id,a.provider_invoice_id,a.baseline_links,a.amount_pence,
        COALESCE((SELECT json_extract(entry.value,'$[1]') FROM json_each(a.baseline_links) entry
          WHERE json_extract(entry.value,'$[0]')=a.provider_invoice_id),0) AS start
      FROM qb_payment_applications a JOIN qb_payment_reservations r ON r.id=a.reservation_id
      WHERE a.status='confirmed' AND a.submitted_at>0 AND a.checked_at>=a.submitted_at
        AND a.amount_pence<=a.payment_before_pence AND a.amount_pence<=a.invoice_before_pence
        AND a.environment=r.environment AND a.realm_id=r.realm_id AND a.payment_id=r.payment_id
        AND a.invoice_id=r.invoice_id AND a.provider_invoice_id=r.provider_invoice_id
    ), disjoint AS MATERIALIZED (
      SELECT q.* FROM exact q WHERE NOT EXISTS(SELECT 1 FROM exact other
        WHERE other.id<>q.id AND other.environment=q.environment AND other.realm_id=q.realm_id AND other.payment_id=q.payment_id
          AND other.provider_invoice_id=q.provider_invoice_id AND other.start<q.start+q.amount_pence AND q.start<other.start+other.amount_pence)
    ), proved AS (
      SELECT reservation_id,SUM(amount_pence) AS total,json_group_array(json_array(start,start+amount_pence)) AS claims
      FROM disjoint GROUP BY reservation_id
    )
    UPDATE qb_payment_reservations AS r SET allocation_claims=proved.claims,
      allocation_baseline=CASE WHEN r.status IN ('applied','released') AND r.amount_pence=0 AND r.applied_pence=proved.total
        THEN (SELECT baseline_links FROM disjoint WHERE reservation_id=r.id ORDER BY start,id LIMIT 1) END,
      amount_pence=CASE WHEN r.status='released' THEN r.amount_pence ELSE r.amount_pence+r.applied_pence-proved.total END,
      applied_pence=CASE WHEN r.status='released' THEN r.applied_pence ELSE proved.total END,
      status=CASE WHEN r.status='released' THEN 'released'
        WHEN r.status='applied' AND r.amount_pence=0 AND r.applied_pence=proved.total THEN 'applied' ELSE 'review' END,
      reason=CASE WHEN r.status='released' OR (r.status='applied' AND r.amount_pence=0 AND r.applied_pence=proved.total)
        THEN r.reason ELSE ? END,
      version=version+1,updated_at=?,updated_by='Allocation evidence migration'
    FROM proved WHERE proved.reservation_id=r.id AND proved.total<=r.applied_pence AND r.allocation_baseline IS NULL AND r.allocation_claims='[]'
      AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=r.id AND a.status IN ('sending','uncertain'))`)
    .bind(legacyAllocationReview, at);
  // Quarantine disputed pence without colliding with an existing active hold for
  // an order that also had a historical applied row. Reservation creation still
  // checks for any reserved or review row for this order and receipt atomically.
  const quarantine = env.DB.prepare(`UPDATE qb_payment_reservations AS r SET status='review',reason=?,amount_pence=amount_pence+applied_pence,
      applied_pence=0,version=version+1,updated_at=?,updated_by='Allocation evidence migration'
    WHERE r.status<>'released' AND r.allocation_baseline IS NULL AND r.allocation_claims='[]'
      AND (r.status<>'review' OR r.reason<>? OR r.applied_pence<>0)
      AND NOT EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.reservation_id=r.id AND a.status IN ('sending','uncertain'))`)
    .bind(legacyAllocationReview, at, legacyAllocationReview);
  await env.DB.batch([
    env.DB.prepare(activeReservationIndex),
    env.DB.prepare('DROP INDEX IF EXISTS qb_payment_reservation_active'),
    exactClaims,
    quarantine,
  ]);
}
