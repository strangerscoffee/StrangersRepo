// The order, stock, and roast records share the same D1 authority. An amended
// packing list calls for a physical check. It cannot prove what left the shelf.
type Side = "OLD" | "NEW";

// NULL means no packed coffee. Moving a completely packed order from Ready
// to Dispatched preserves the same footprint, even without line checkmarks.
function packing(side: Side) {
  return `CASE WHEN ${side}.kind='order'
      AND json_extract(${side}.data,'$.preview')=0
      AND json_extract(${side}.data,'$.deletedAt') IS NULL
      AND COALESCE(json_extract(${side}.data,'$.skipped'),0)=0
    THEN CASE
      WHEN json_extract(${side}.data,'$.status') IN ('Ready','Dispatched') THEN 'all'
      WHEN json_extract(${side}.data,'$.status') IN ('New','Preparing')
        AND json_array_length(${side}.data,'$.packedLines')>0 THEN ${side}.data -> '$.packedLines'
    END END`;
}

function packed(side: Side) {
  // Preserve repeated coffees and different bag sizes until the net weight
  // per coffee has been calculated across both versions of this order.
  return `SELECT json_extract(l.value,'$.productId') AS coffee,
      CASE WHEN json_type(l.value,'$.grams')='integer' AND json_extract(l.value,'$.grams') BETWEEN 1 AND 5000000
        AND json_type(l.value,'$.quantity')='integer' AND json_extract(l.value,'$.quantity') BETWEEN 1 AND 999
        AND json_extract(l.value,'$.grams') * json_extract(l.value,'$.quantity') <= 5000000
      THEN ${side === "OLD" ? "-" : ""}json_extract(l.value,'$.grams') * json_extract(l.value,'$.quantity') END AS grams
    FROM (SELECT ${packing(side)} AS marks) p, json_each(${side}.data,'$.lines') l
    WHERE p.marks IS NOT NULL AND l.type='object'
      AND (p.marks='all' OR l.key IN (
        SELECT value FROM json_each(${side}.data,'$.packedLines') WHERE type='integer'
      ))`;
}

function stockMovement(operation: "INSERT" | "UPDATE" | "DELETE") {
  const sides: Side[] = operation === "INSERT" ? ["NEW"] : operation === "DELETE" ? ["OLD"] : ["NEW", "OLD"];
  // Unknown packed weights require a recount even when the known lines net to zero.
  // Avoid expanding line JSON for unrelated edits, even on large orders.
  const changed = operation === "UPDATE" ? `(
    SELECT prior IS NOT current_marks OR
      (current_marks IS NOT NULL AND OLD.data -> '$.lines' IS NOT NEW.data -> '$.lines')
    FROM (SELECT ${packing("OLD")} AS prior, ${packing("NEW")} AS current_marks)
  )` : `${packing(sides[0])} IS NOT NULL`;
  return `CREATE TRIGGER IF NOT EXISTS roast_packing_${operation} AFTER ${operation} ON wholesale_preview
    WHEN ${changed}
    BEGIN
      INSERT INTO roasting_stock_state(coffee,revision,dirty)
        SELECT coffee,1,1 FROM (${sides.map(packed).join(" UNION ALL ")})
        WHERE typeof(coffee)='text' AND coffee<>''
        GROUP BY coffee HAVING COUNT(*)<>COUNT(grams) OR SUM(grams)<>0
        ON CONFLICT(coffee) DO UPDATE SET revision=revision+1,dirty=1;
    END`;
}

export async function migrateRoasting(db: D1Database) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS roasting_events (
      request_id TEXT PRIMARY KEY, attempt TEXT UNIQUE NOT NULL, action TEXT NOT NULL, actor_id TEXT NOT NULL,
      actor TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS roasting_lots (
      id TEXT PRIMARY KEY, coffee TEXT NOT NULL, title TEXT NOT NULL, code TEXT NOT NULL COLLATE NOCASE,
      supplier TEXT NOT NULL, grams INTEGER NOT NULL CHECK(grams>=0), version INTEGER NOT NULL,
      UNIQUE(coffee,code))`,
    `CREATE TABLE IF NOT EXISTS roasting_batches (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, lot_id TEXT NOT NULL REFERENCES roasting_lots(id),
      day TEXT NOT NULL, at INTEGER NOT NULL, operator TEXT NOT NULL, note TEXT NOT NULL,
      green INTEGER NOT NULL CHECK(green>0), roasted INTEGER NOT NULL CHECK(roasted>0 AND roasted<=green),
      released_at INTEGER, released_by TEXT, released_day TEXT)`,
    'CREATE INDEX IF NOT EXISTS roasting_recent ON roasting_batches(at DESC,id DESC)',
    'CREATE INDEX IF NOT EXISTS roasting_day ON roasting_batches(day,lot_id)',
    'CREATE INDEX IF NOT EXISTS roasting_released ON roasting_batches(released_day,lot_id)',
    'CREATE INDEX IF NOT EXISTS roasting_held ON roasting_batches(lot_id) WHERE released_at IS NULL',
    `CREATE TABLE IF NOT EXISTS roasting_stock_state (
      coffee TEXT PRIMARY KEY, revision INTEGER NOT NULL, dirty INTEGER NOT NULL)`,
    // Earlier physical counts predate the packing guard. Never assume they are still free stock.
    'INSERT OR IGNORE INTO roasting_stock_state SELECT coffee,1,1 FROM insights_stock_counts',
    ...["INSERT","UPDATE"].map(kind => `CREATE TRIGGER IF NOT EXISTS roast_count_${kind} AFTER ${kind} ON insights_stock_counts
      BEGIN
        INSERT INTO roasting_stock_state(coffee,revision,dirty) VALUES(NEW.coffee,1,0)
          ON CONFLICT(coffee) DO UPDATE SET revision=revision+1,dirty=0;
      END`),
    ...(["INSERT", "UPDATE", "DELETE"] as const).map(stockMovement),
  ];
  await db.batch(statements.map(sql => db.prepare(sql)));
}
