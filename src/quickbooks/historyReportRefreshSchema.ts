// A source event's notification time is different from its posting date. While that date
// is unknown, keep every potentially affected saved comparison private to the review.
const financial = (f:string) => `${f}.source IN ('webhook','cdc')
  AND ${f}.entity IN ('Invoice','CreditMemo','Payment','SalesReceipt','RefundReceipt')
  AND ${f}.operation IN ('create','update','void','delete')`;
const receivable = (entity:string) => `${entity} IN ('Invoice','CreditMemo','Payment')`;
const captureMonth = (f:string) => `(SELECT substr(d.day,1,7) FROM qb_history_settings s JOIN qb_history_runs r
  ON r.id=s.active_run AND r.realm=${f}.realm AND r.generation=${f}.generation
  JOIN qb_history_docs d ON d.run_id=r.id AND d.kind=${f}.entity AND d.remote_id=${f}.entity_id WHERE s.id=1)`;
const oldMonth = (f:string) => `COALESCE(CASE WHEN ${f}.entity='Payment' THEN (SELECT earliest FROM qb_history_report_payments p
  WHERE p.realm=${f}.realm AND p.generation=${f}.generation AND p.payment_id=${f}.entity_id) ELSE ${captureMonth(f)} END,'')`;
const columns = 'realm,generation,event_key,entity,operation,old_month,received_at';
const noticeValues = (f:string) => `${f}.realm,${f}.generation,${f}.event_key,${f}.entity,${f}.operation,${oldMonth(f)},${f}.created_at`;

// An invoice or payment affects the closing receivable from its effective date onwards.
// A cash sale/refund affects only the original and replacement sales periods.
function affects(month:string, old:string, fresh:string, entity:string, operation:string) {
  return `((${old}='' AND ${operation}<>'create') OR (${old}='' AND ${fresh}='')
    OR ${month} IN (${old},${fresh}) OR (${receivable(entity)} AND
    ((${old}<>'' AND ${month}>=${old}) OR (${fresh}<>'' AND ${month}>=${fresh}))))`;
}
export const pendingReportNotice = (realm:string,generation:string,month:string) => `SELECT n.received_at
  FROM qb_history_report_notices n WHERE n.realm=${realm} AND n.generation=${generation}
    AND (n.read_complete=0 OR ${affects(month,'n.old_month','n.new_month','n.entity','n.operation')})
  ORDER BY n.received_at LIMIT 1`;
const updated = `ON CONFLICT(realm,generation,month) DO UPDATE SET
  requested_at=MIN(requested_at,excluded.requested_at)`;
const reset = `UPDATE qb_history_report_months SET verified=0,verified_run='',lease='',lease_until=0,
  next_at=CASE WHEN last_error='' THEN 0 ELSE next_at END
  WHERE realm=NEW.realm AND generation=NEW.generation AND month=NEW.month;`;
const terminalMonth = `CASE WHEN n.read_complete=1 THEN n.new_month ELSE COALESCE(${captureMonth('NEW')},'') END`;

export const REPORT_LEASE_MS=4*60_000;
const BACKFILL_INTERVAL_MS=60*60_000;
export const HISTORY_REPORT_REFRESH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_report_backfill (
    realm TEXT NOT NULL,generation TEXT NOT NULL,next_at INTEGER NOT NULL,PRIMARY KEY(realm,generation)
  ) WITHOUT ROWID`,
  // A long provider retry on one never-checked period must leave other months a turn.
  `CREATE TRIGGER IF NOT EXISTS qb_report_backfill_clock AFTER INSERT ON qb_history_report_months
    WHEN NEW.lease<>'' BEGIN
      INSERT INTO qb_history_report_backfill(realm,generation,next_at)
      VALUES(NEW.realm,NEW.generation,NEW.lease_until+${BACKFILL_INTERVAL_MS-REPORT_LEASE_MS})
      ON CONFLICT(realm,generation) DO UPDATE SET next_at=MAX(next_at,excluded.next_at);
    END`,
  `CREATE TABLE IF NOT EXISTS qb_history_report_dirty (
    realm TEXT NOT NULL,generation TEXT NOT NULL,month TEXT NOT NULL,requested_at INTEGER NOT NULL,
    PRIMARY KEY(realm,generation,month),
    FOREIGN KEY(realm,generation,month) REFERENCES qb_history_report_months(realm,generation,month) ON DELETE CASCADE
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_report_notices (
    realm TEXT NOT NULL,generation TEXT NOT NULL,event_key TEXT NOT NULL,entity TEXT NOT NULL,operation TEXT NOT NULL,
    old_month TEXT NOT NULL,new_month TEXT NOT NULL DEFAULT '',read_complete INTEGER NOT NULL DEFAULT 0,received_at INTEGER NOT NULL,
    PRIMARY KEY(realm,generation,event_key),
    FOREIGN KEY(realm,generation,event_key) REFERENCES qb_history_feed_events(realm,generation,event_key) ON DELETE CASCADE
  ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS qb_report_notice_age ON qb_history_report_notices(realm,generation,received_at)',
  `CREATE TABLE IF NOT EXISTS qb_history_report_payments (
    realm TEXT NOT NULL,generation TEXT NOT NULL,payment_id TEXT NOT NULL,earliest TEXT NOT NULL,
    PRIMARY KEY(realm,generation,payment_id)
  ) WITHOUT ROWID`,
  ...['INSERT','UPDATE'].map(op=>`CREATE TRIGGER IF NOT EXISTS qb_report_dirty_${op.toLowerCase()}
    AFTER ${op} ON qb_history_report_dirty BEGIN ${reset} END`),
  `CREATE TRIGGER IF NOT EXISTS qb_report_notice_received AFTER INSERT ON qb_history_feed_events
   WHEN NEW.state<>'done' AND ${financial('NEW')} BEGIN
     INSERT OR IGNORE INTO qb_history_report_notices(${columns}) SELECT ${noticeValues('NEW')};
   END`,
  `CREATE TRIGGER IF NOT EXISTS qb_report_notice_finished AFTER UPDATE OF state ON qb_history_feed_events
    WHEN NEW.state='done' AND OLD.state<>'done' AND ${financial('NEW')} BEGIN
      INSERT INTO qb_history_report_dirty(realm,generation,month,requested_at)
        WITH resolved AS MATERIALIZED (SELECT n.*,${terminalMonth} AS effective_month FROM qb_history_report_notices n
          WHERE n.realm=NEW.realm AND n.generation=NEW.generation AND n.event_key=NEW.event_key)
        SELECT m.realm,m.generation,m.month,n.received_at FROM resolved n
        JOIN qb_history_report_months m ON m.realm=n.realm AND m.generation=n.generation
        WHERE ${affects('m.month','n.old_month','n.effective_month','n.entity','n.operation')}
        ${updated};
      DELETE FROM qb_history_report_notices WHERE realm=NEW.realm AND generation=NEW.generation AND event_key=NEW.event_key;
    END`,
  // During a rolling deploy an earlier Worker can still finish a previously claimed
  // comparison. Only the new fenced comparison clears a request before verifying.
  `CREATE TRIGGER IF NOT EXISTS qb_report_legacy_verification AFTER UPDATE OF verified ON qb_history_report_months
    WHEN NEW.verified=1 AND EXISTS(SELECT 1 FROM qb_history_report_dirty d
      WHERE d.realm=NEW.realm AND d.generation=NEW.generation AND d.month=NEW.month) BEGIN
      UPDATE qb_history_report_months SET verified=0,verified_run='',next_at=0
      WHERE realm=NEW.realm AND generation=NEW.generation AND month=NEW.month;
    END`,
  // Compare the old and new indexed typed IDs inside the publication transaction, before
  // the superseded snapshot is removed. This also detects missed notifications and moves.
  `CREATE TRIGGER IF NOT EXISTS qb_report_capture_changed AFTER UPDATE OF active_run ON qb_history_settings
    WHEN NEW.active_run<>OLD.active_run AND EXISTS(SELECT 1 FROM qb_history_runs r JOIN qb_history_report_months m
      ON m.realm=r.realm AND m.generation=r.generation WHERE r.id=NEW.active_run) BEGIN
      INSERT INTO qb_history_report_dirty(realm,generation,month,requested_at)
      WITH fresh AS MATERIALIZED (SELECT * FROM qb_history_runs WHERE id=NEW.active_run),
      prior AS MATERIALIZED (SELECT p.id FROM fresh r JOIN qb_history_runs p ON p.realm=r.realm
        AND p.generation=r.generation AND p.id=OLD.active_run),
      changed(kind,old_month,new_month) AS MATERIALIZED (
        SELECT d.kind,substr(d.day,1,7),substr(n.day,1,7) FROM qb_history_docs d
        LEFT JOIN qb_history_docs n ON n.run_id=NEW.active_run AND n.kind=d.kind AND n.remote_id=d.remote_id
        WHERE d.run_id=OLD.active_run AND (n.remote_id IS NULL OR d.day IS NOT n.day OR d.customer_ref IS NOT n.customer_ref OR d.net IS NOT n.net
          OR d.gross IS NOT n.gross OR d.balance IS NOT n.balance OR d.issue IS NOT n.issue
          OR d.approved_owner IS NOT n.approved_owner OR d.doc_number IS NOT n.doc_number OR d.lines IS NOT n.lines)
        UNION ALL
        SELECT n.kind,NULL,substr(n.day,1,7) FROM qb_history_docs n
        WHERE n.run_id=NEW.active_run AND NOT EXISTS(SELECT 1 FROM qb_history_docs d WHERE d.run_id=OLD.active_run
          AND d.kind=n.kind AND d.remote_id=n.remote_id)
      ), affected(kind,period) AS MATERIALIZED (
        SELECT kind,old_month FROM changed WHERE old_month IS NOT NULL
        UNION SELECT kind,new_month FROM changed WHERE new_month IS NOT NULL
      )
      SELECT m.realm,m.generation,m.month,MAX(1,f.published_at,f.created_at) FROM fresh f
      JOIN qb_history_report_months m ON m.realm=f.realm AND m.generation=f.generation
      WHERE NOT EXISTS(SELECT 1 FROM prior) OR m.month IN (SELECT period FROM affected)
        OR m.month>=(SELECT MIN(period) FROM affected WHERE kind IN ('Invoice','CreditMemo'))
      ${updated};
    END`,
  // Revisit pre-upgrade evidence once. Old publications did not track corrections to earlier controls.
  `CREATE TABLE IF NOT EXISTS qb_history_report_upgrade (id INTEGER PRIMARY KEY CHECK(id=1))`,
  `INSERT INTO qb_history_report_dirty(realm,generation,month,requested_at)
    SELECT realm,generation,month,CAST(strftime('%s','now') AS INTEGER)*1000 FROM qb_history_report_months
    WHERE NOT EXISTS(SELECT 1 FROM qb_history_report_upgrade) ${updated}`,
  `INSERT OR IGNORE INTO qb_history_report_notices(${columns}) SELECT ${noticeValues('f')} FROM qb_history_feed_events f
    WHERE f.state IN ('queued','capture') AND ${financial('f')} AND NOT EXISTS(SELECT 1 FROM qb_history_report_upgrade)`,
  'INSERT OR IGNORE INTO qb_history_report_upgrade(id) VALUES(1)',
];
