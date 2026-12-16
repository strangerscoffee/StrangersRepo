import { wholesaleOrderTotalSql } from "./wholesale/orderAmounts";

// A compact projection of real, dated customer orders. It carries neither
// customer details nor permissions, invoice status or marketing consent.
// The read decides whether a standing run is due using today's London date.
const eligible = (row: string) => `json_type(${row}.data,'$.customerId')='text'
    AND json_type(${row}.data,'$.createdAt')='integer'
    AND json_extract(${row}.data,'$.preview')=0 AND json_extract(${row}.data,'$.deletedAt') IS NULL
    AND json_extract(${row}.data,'$.status') IN ('New','Preparing','Ready','Dispatched','Cancelled')`;

function project(row: string, from: string) {
  const data = row + ".data";
  return `INSERT INTO crm_order_facts (order_id, customer, created_at, status, total_pence, skipped, due)
    SELECT ${row}.id, json_extract(${data},'$.customerId'), json_extract(${data},'$.createdAt'),
      json_extract(${data},'$.status'), ${wholesaleOrderTotalSql(data)},
      COALESCE(json_extract(${data},'$.skipped'),0)<>0,
      CASE WHEN json_extract(${data},'$.previousRunId') IS NOT NULL
        THEN COALESCE(json_extract(${data},'$.dispatchDate'),'') ELSE '' END
    ${from} WHERE ${row}.kind='order' AND ${eligible(row)}
    ON CONFLICT(order_id) DO UPDATE SET customer=excluded.customer,created_at=excluded.created_at,
      status=excluded.status,total_pence=excluded.total_pence,skipped=excluded.skipped,due=excluded.due
    WHERE (customer,created_at,status,total_pence,skipped,due) IS NOT
      (excluded.customer,excluded.created_at,excluded.status,excluded.total_pence,excluded.skipped,excluded.due)`;
}

export async function migrateCrmOrderFacts(db: D1Database) {
  // Install all triggers before the first chunk. A correction between chunks
  // also changes its fact. Replaying a chunk cannot overwrite a later edit
  // because each chunk selects the live rows in the INSERT statement itself.
  const schema = [
    `CREATE TABLE IF NOT EXISTS crm_order_facts (
      order_id TEXT PRIMARY KEY, customer TEXT NOT NULL, created_at INTEGER NOT NULL,
      status TEXT NOT NULL, total_pence INTEGER, skipped INTEGER NOT NULL, due NOT NULL
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS crm_order_facts_trends ON crm_order_facts(created_at,customer,due,total_pence)
      WHERE status='Dispatched' AND skipped=0`,
    "CREATE INDEX IF NOT EXISTS crm_order_facts_history ON crm_order_facts(customer,created_at DESC,order_id)",
    `CREATE INDEX IF NOT EXISTS crm_open_wholesale_tasks ON crm_account_records(customer,due)
      WHERE source='wholesale' AND mode='live' AND kind='task' AND complete=0`,
    `CREATE TRIGGER IF NOT EXISTS crm_order_fact_remove AFTER DELETE ON wholesale_preview
      WHEN OLD.kind='order' BEGIN DELETE FROM crm_order_facts WHERE order_id=OLD.id; END`,
    ...["INSERT", "UPDATE"].map(event => {
      const update = event === "UPDATE";
      return `CREATE TRIGGER IF NOT EXISTS crm_order_fact_${event} AFTER ${event} ON wholesale_preview
        WHEN NEW.kind='order'${update ? " OR OLD.kind='order'" : ""} BEGIN
          ${update ? `DELETE FROM crm_order_facts WHERE OLD.kind='order'
            AND (OLD.id<>NEW.id OR NEW.kind<>'order') AND order_id=OLD.id;` : ""}
          -- REPLACE does not always fire delete triggers in SQLite.
          DELETE FROM crm_order_facts WHERE order_id=NEW.id AND NEW.kind='order' AND (${eligible("NEW")}) IS NOT TRUE;
          ${project("NEW", "")};
        END`;
    }),
  ];
  await db.batch(schema.map(statement => db.prepare(statement)));
  const size = 1000;
  let after: string | null = null;
  for (;;) {
    const where: string = "kind='order'" + (after === null ? "" : " AND id>?");
    const args: string[] = after === null ? [] : [after];
    const end: { n: number; id: string | null } | null = await db.prepare(
      `SELECT COUNT(*) AS n,MAX(id) AS id FROM (SELECT id FROM wholesale_preview WHERE ${where} ORDER BY id LIMIT ${size})`
    ).bind(...args).first();
    if (!end || end.id === null) break;
    // A concurrent cold start may reach the same range. Once the triggers
    // above are installed, existing facts already track their source. Skip
    // those rows inside the write, before decoding the JSON or computing totals.
    await db.prepare(project("o", `FROM (SELECT id,kind,data FROM wholesale_preview WHERE ${where} AND id<=?
      AND NOT EXISTS (SELECT 1 FROM crm_order_facts f WHERE f.order_id=wholesale_preview.id)) o`))
      .bind(...args, end.id).run();
    if (end.n < size) break;
    after = end.id;
  }
}
