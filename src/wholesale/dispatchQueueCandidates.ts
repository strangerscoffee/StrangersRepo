const ACTIVE_DELIVERIES = `kind='order'
  AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
  AND COALESCE(json_extract(data,'$.skipped'),0)=0
  AND COALESCE(json_extract(data,'$.customerId'),'')<>''
  AND LOWER(TRIM(json_extract(data,'$.delivery'))) IN ('delivery','courier')`;

// Keep both partial indexes usable until the preceding Worker is outside the rollback window.
export const LEGACY_DISPATCH_QUEUE_ORDERS = `${ACTIVE_DELIVERIES} AND json_extract(data,'$.status')='Ready'`;
export const DISPATCH_QUEUE_ORDERS = `${ACTIVE_DELIVERIES} AND json_extract(data,'$.status') IN ('New','Preparing','Ready')`;
export const DISPATCH_QUEUE_DATE = "CASE WHEN json_extract(data,'$.dispatchDate') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN json_extract(data,'$.dispatchDate') ELSE '9999-12-31' END";

export const DISPATCH_QUEUE_KEY = `(${DISPATCH_QUEUE_DATE} || ':' || id)`;

// SQLite may otherwise choose the general customer-order index in a recently initialized
// database and sort all orders. The queue index contains exactly this active subset.
const fields = `id,version,data,${DISPATCH_QUEUE_DATE} AS sort_day, json_extract(data,'$.customerId') AS customer`;
export const DISPATCH_QUEUE_BATCH = `SELECT ${fields}
  FROM wholesale_preview INDEXED BY wholesale_dispatch_queue_guided_orders
  WHERE ${DISPATCH_QUEUE_ORDERS} AND ${DISPATCH_QUEUE_KEY}>?
  ORDER BY ${DISPATCH_QUEUE_KEY} LIMIT ?`;

// The main order list already selected these IDs using its own filters and cursor.
export const READY_ORDER_SELECTION = `SELECT ${fields} FROM wholesale_preview
  WHERE ${LEGACY_DISPATCH_QUEUE_ORDERS} AND id IN (SELECT value FROM json_each(?))`;

export const READY_DISPATCH_BATCH = `SELECT ${fields} FROM wholesale_preview INDEXED BY wholesale_dispatch_queue_orders
  WHERE ${LEGACY_DISPATCH_QUEUE_ORDERS} AND ${DISPATCH_QUEUE_KEY}>?
  ORDER BY ${DISPATCH_QUEUE_KEY} LIMIT ?`;
