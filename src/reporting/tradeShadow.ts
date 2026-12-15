import { ApiError, json, type Env } from "../http";
import { ukDay } from "../invoicing/quickbooksMatchMath";
import { isDay } from "../rota/util";
import { wholesaleOrderTotal } from "../wholesale/orderAmounts";

// This scope is used only by the Admin verification route. Operational readers use their existing sources.
const scope = "trade-active-orders-shadow-v2";
const maxOrders = 5000;
const maxSourceOrders = 50000;
const revision = "SELECT revision FROM reporting_revision WHERE id = 1";
const snapshotIsCurrent = `EXISTS (SELECT 1 FROM reporting_insights snapshot JOIN reporting_revision source
  ON source.id = 1 AND source.revision = snapshot.revision WHERE snapshot.scope = ?)`;

type OrderAmounts = Parameters<typeof wholesaleOrderTotal>[0] & {
  createdAt?: unknown; date?: unknown; packs?: unknown; grams?: unknown;
};
type DispatchGroup = { status: string; dispatchDay: string };
type OperationalOrder = DispatchGroup & { id: string; grams: number };
type OperationalTotal = DispatchGroup & { orders: number; grams: number | null };
type SourceRow = DispatchGroup & { id: string; data: string; operationalGrams: number };
type TradeRow = { id: string; creationDay: string | null; bags: number | null; grams: number | null; pence: number | null };
type Shadow = { generatedAt: number; orders: TradeRow[] };
type Revision = { source: number; snapshot: number | null; data: string | null };

const nonnegativeInteger = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

function project({ id, data }: SourceRow): TradeRow {
  const order: OrderAmounts = JSON.parse(data);
  const timestamp = nonnegativeInteger(order.createdAt);
  const localDay = timestamp !== null && timestamp <= 8.64e15 ? ukDay(timestamp) : null;
  const creationDay = isDay(localDay) ? localDay : isDay(order.date) ? order.date : null;
  return { id, creationDay, bags: nonnegativeInteger(order.packs), grams: nonnegativeInteger(order.grams), pence: wholesaleOrderTotal(order) };
}

function shadowState(env: Env) {
  return env.DB.prepare(`SELECT source.revision AS source, snapshot.revision AS snapshot, snapshot.data
    FROM reporting_revision source LEFT JOIN reporting_insights snapshot ON snapshot.scope = ? WHERE source.id = 1`).bind(scope);
}

function readSource(env: Env, currentOnly: boolean) {
  // Bound the raw scan even when few historical orders qualify for the active report.
  const statement = env.DB.prepare(`WITH coverage AS MATERIALIZED (
    SELECT CASE WHEN ${currentOnly ? snapshotIsCurrent : "1"} THEN NOT EXISTS (
      SELECT 1 FROM wholesale_preview WHERE kind = 'order' LIMIT 1 OFFSET ${maxSourceOrders}
    ) END AS withinLimit
  ) SELECT id, json_object(
      'createdAt', data->'$.createdAt', 'date', data->'$.date', 'packs', data->'$.packs',
      'grams', data->'$.grams', 'pence', data->'$.pence', 'deliveryPence', data->'$.deliveryPence',
      'totalPence', data->'$.totalPence'
    ) AS data, json_extract(data, '$.status') AS status,
      CAST(COALESCE(json_extract(data, '$.dispatchDate'), '') AS TEXT) AS dispatchDay,
      COALESCE(json_extract(data, '$.grams'), 0) AS operationalGrams
    FROM coverage CROSS JOIN wholesale_preview WHERE coverage.withinLimit = 1
      AND kind = 'order' AND json_extract(data, '$.preview') = 0
      AND json_extract(data, '$.deletedAt') IS NULL AND json_extract(data, '$.status') IN ('New', 'Preparing', 'Ready')
    UNION ALL SELECT NULL, NULL, NULL, NULL, NULL FROM coverage WHERE coverage.withinLimit = 0
    ORDER BY id LIMIT ${maxOrders + 1}`);
  return currentOnly ? statement.bind(scope) : statement;
}

function bounded<Row>(rows: unknown[]) {
  if (rows.length > maxOrders) throw new ApiError(409, "shadow_limit", `This verification supports up to ${maxOrders} rows from each reporting source.`);
  return rows as Row[];
}

function checkedSource(rows: unknown[]) {
  const source = bounded<SourceRow | { id: null }>(rows);
  if (!source.every((row): row is SourceRow => row.id !== null)) {
    throw new ApiError(409, "shadow_limit", `This verification supports histories of up to ${maxSourceOrders} orders.`);
  }
  return source;
}

async function rebuild(env: Env) {
  const [state, source] = await env.DB.batch([env.DB.prepare(revision), readSource(env, false)]);
  const { revision: sourceRevision } = state.results[0] as { revision: number };
  const snapshot: Shadow = { generatedAt: Date.now(), orders: checkedSource(source.results).map(project) };
  const data = JSON.stringify(snapshot);
  if (new TextEncoder().encode(data).byteLength > 1_500_000) throw new ApiError(409, "shadow_limit", "The verification snapshot is too large to store.");
  const saved = await env.DB.prepare(`INSERT INTO reporting_insights (scope, revision, report_day, data)
    SELECT ?, revision, ?, ? FROM reporting_revision WHERE id = 1 AND revision = ?
    ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision, report_day = excluded.report_day, data = excluded.data`)
    .bind(scope, ukDay(snapshot.generatedAt), data, sourceRevision).run();
  if (!saved.meta.changes) throw new ApiError(409, "shadow_source_changed", "The reporting source changed during the rebuild. Retry to capture its current revision.");
  return json({ status: "rebuilt", sourceRevision, generatedAt: snapshot.generatedAt, orderCount: snapshot.orders.length });
}

const byId = ({ id }: { id: string }) => ({ id });
const byDispatch = ({ status, dispatchDay }: DispatchGroup) => ({ status, dispatchDay });

function compare<Row, Key extends object>(actual: Row[], source: Row[], identify: (row: Row) => Key, fields: (keyof Row)[]) {
  const key = (row: Row) => JSON.stringify(identify(row));
  const remaining = new Map(source.map(row => [key(row), row]));
  const differences = { missing: 0, extra: 0, changed: 0 };
  const examples: (Key & { difference: keyof typeof differences; fields?: (keyof Row)[] })[] = [];
  const record = (row: Row, difference: keyof typeof differences, changedFields?: (keyof Row)[]) => {
    differences[difference]++;
    if (examples.length < 20) examples.push({ ...identify(row), difference, ...(changedFields ? { fields: changedFields } : {}) });
  };
  for (const row of actual) {
    const id = key(row);
    const expected = remaining.get(id);
    if (!expected) record(row, "extra");
    else {
      const changed = fields.filter(field => row[field] !== expected[field]);
      if (changed.length) record(row, "changed", changed);
      remaining.delete(id);
    }
  }
  for (const row of remaining.values()) record(row, "missing");
  return { differences, examples };
}

function creationTotals(orders: TradeRow[]) {
  type Total = Omit<TradeRow, "id"> & { orders: number };
  const groups = new Map<string | null, Total>();
  for (const order of orders) {
    const total = groups.get(order.creationDay) ?? { creationDay: order.creationDay, orders: 0, bags: 0, grams: 0, pence: 0 };
    total.orders++;
    for (const field of ["bags", "grams", "pence"] as const) {
      const sum = total[field], value = order[field];
      total[field] = sum === null || value === null ? null : nonnegativeInteger(sum + value);
    }
    groups.set(order.creationDay, total);
  }
  return [...groups.values()].sort((a, b) => (a.creationDay ?? "").localeCompare(b.creationDay ?? ""));
}

function dispatchTotals(orders: OperationalOrder[]) {
  const groups = new Map<string, OperationalTotal>();
  for (const order of orders) {
    const group = byDispatch(order);
    const key = JSON.stringify(group);
    const total = groups.get(key) ?? { ...group, orders: 0, grams: 0 };
    total.orders++;
    const sum = total.grams === null ? null : total.grams + order.grams;
    total.grams = typeof sum === "number" && Number.isSafeInteger(sum) ? sum : null;
    groups.set(key, total);
  }
  return [...groups.values()];
}

async function verify(env: Env) {
  // Read the source and both reports in the same D1 snapshot. Skip comparison for stale snapshots.
  const [state, rawOrders, operationalOrders, operationalTotals] = await env.DB.batch([
    shadowState(env),
    readSource(env, true),
    env.DB.prepare(`SELECT id, status, day AS dispatchDay, grams FROM reporting_open_orders
      WHERE ${snapshotIsCurrent} ORDER BY id LIMIT ${maxOrders + 1}`).bind(scope),
    env.DB.prepare(`SELECT status, day AS dispatchDay, orders, grams FROM reporting_order_totals
      WHERE ${snapshotIsCurrent} ORDER BY status, day LIMIT ${maxOrders + 1}`).bind(scope),
  ]);
  const row = state.results[0] as Revision;
  const versions = { sourceRevision: row.source, snapshotRevision: row.snapshot };
  if (row.data === null) return json({ status: "unbuilt", ...versions });
  const snapshot: Shadow = JSON.parse(row.data);
  if (row.snapshot !== row.source) return json({ status: "stale", ...versions, generatedAt: snapshot.generatedAt });

  const raw = checkedSource(rawOrders.results);
  const source = raw.map(project);
  const { differences, examples } = compare(snapshot.orders, source, byId, ["creationDay", "bags", "grams", "pence"]);
  // Derive the expected operational rows and totals directly from Trade. Reading the actual reporting rows
  // separately also exposes orphan or missing orders and errors in the aggregates maintained by triggers.
  const expectedOrders = raw.map(({ id, status, dispatchDay, operationalGrams: grams }) => ({ id, status, dispatchDay, grams }));
  const orders = compare(bounded<OperationalOrder>(operationalOrders.results), expectedOrders, byId, ["status", "dispatchDay", "grams"]);
  const totals = compare(bounded<OperationalTotal>(operationalTotals.results), dispatchTotals(expectedOrders), byDispatch, ["orders", "grams"]);
  const status = examples.length || orders.examples.length || totals.examples.length ? "mismatch" : "matching";
  return json({ status, ...versions, generatedAt: snapshot.generatedAt, differences, creationDays: creationTotals(snapshot.orders),
    ...(examples.length ? { examples, sourceCreationDays: creationTotals(source) } : {}),
    operational: { orders, statusDispatchTotals: totals },
  });
}

export function handleTradeShadow(req: Request, env: Env): Promise<Response> {
  return req.method === "POST" ? rebuild(env) : verify(env);
}
