// The same live wholesale orders and coffee IDs as Packing and Insights. Keep a
// dispatch promise separate from a placement date, a forecast or a repeat rule.
import type { Env } from "./http";
import { isDay } from "./rota/util";
import { MAX_QUANTITY } from "../public/wholesale/limits.js";

// Start with the transactionally maintained open-order index. Cross join keeps
// SQLite from walking years of order JSON. Recheck eligibility on the source
// order itself and return only the fields used for production and traceability.
export function roastingDemandStatement(env: Env): D1PreparedStatement {
  return env.DB.prepare(`SELECT o.id, o.version,
    json_extract(o.data,'$.reference') AS reference, json_extract(o.data,'$.business') AS business,
    json_extract(o.data,'$.delivery') AS delivery, json_extract(o.data,'$.dispatchDate') AS dispatchDate,
    o.data -> '$.packedLines' AS packed,
    CASE WHEN json_type(o.data,'$.lines')='array' THEN (
      SELECT json_group_array(CASE WHEN l.type='object' THEN json_object(
        'index',l.key, 'coffee',json_extract(l.value,'$.productId'), 'title',json_extract(l.value,'$.title'),
        'grams',l.value -> '$.grams', 'bags',l.value -> '$.quantity'
      ) END) FROM json_each(o.data,'$.lines') l
    ) END AS lines
    FROM reporting_open_orders r CROSS JOIN wholesale_preview o
    WHERE r.status IN ('New','Preparing') AND o.kind='order' AND o.id=r.id
      AND json_extract(o.data,'$.status') IN ('New','Preparing')
      AND json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL
      AND COALESCE(json_extract(o.data,'$.skipped'),0)=0
    ORDER BY o.id`);
}

interface RoastOrder {
  id: string;
  version: number;
  reference: string;
  business: string;
  delivery: string;
  dispatchDate: string | null;
  grams: number;
  bags: number;
  lines: { index: number; unitGrams: number; grams: number; bags: number }[];
}

interface CoffeeDemand {
  coffee: string;
  title: string;
  dueDay: string | null;
  demandGrams: number;
  overdueGrams: number;
  undatedGrams: number;
  futureGrams: number;
  bags: number;
  orders: RoastOrder[];
}
interface DemandIssue { id: string; reference: string; line: number | null; reason: string }
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

function makeRow(coffee: string, title: string): CoffeeDemand {
  return { coffee, title, dueDay: null, demandGrams: 0, overdueGrams: 0, undatedGrams: 0, futureGrams: 0, bags: 0, orders: [] };
}

// 'today' is the London civil day from the request's clock. 'through' is
// inclusive. Undated orders never acquire an artificial dispatch date, even
// when a planner chooses to include them. Each returned order is scoped to
// one coffee; only the top-level counts deduplicate orders across coffees.
export function buildRoastingDemand(records: readonly unknown[], today: string, through = today, includeUndated = false) {
  if (!isDay(today) || !isDay(through) || through < today || typeof includeUndated !== "boolean") {
    throw new RangeError("Choose a valid roast horizon from today onwards.");
  }
  const coffees = new Map<string, CoffeeDemand>(), issues: DemandIssue[] = [];
  let orderCount = 0, futureCount = 0, undatedCount = 0, overdueCount = 0;
  let demandGrams = 0, futureGrams = 0, undatedGrams = 0, overdueGrams = 0, bags = 0;
  for (const record of records) {
    const source = record as Record<string, unknown>;
    const { id, version } = source;
    if (typeof id !== "string" || !id || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      throw new Error("Cannot identify a wholesale order for roast planning.");
    }
    const reference = text(source.reference) || id;
    const issue = (reason: string, line: number | null = null) => issues.push({ id, reference, reason, line });
    const lines = typeof source.lines === "string" ? JSON.parse(source.lines) : null;
    if (!Array.isArray(lines) || !lines.length) {
      issue("No readable coffee lines. Order excluded.");
      continue;
    }
    // Only complete lines can be marked packed. Preserve the original indices
    // even when a neighbouring coffee is already packed or needs review.
    const marks = typeof source.packed === "string" ? JSON.parse(source.packed) ?? [] : [];
    if (!Array.isArray(marks) || marks.some(i => !Number.isInteger(i) || i < 0 || i >= lines.length)) {
      issue("Check packing marks. Order excluded.");
      continue;
    }
    const packed = new Set(marks);
    const dispatchDate = isDay(source.dispatchDate) ? source.dispatchDate : null;
    const planned = dispatchDate ? dispatchDate <= through : includeUndated;
    const perCoffee = new Map<string, RoastOrder>();
    for (const [index, line] of lines.entries()) {
      if (packed.has(index)) continue;
      if (!line || line.index !== index || typeof line.coffee !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(line.coffee)) {
        issue("Missing coffee identifier. Line excluded.", index);
        continue;
      }
      const { coffee, bags: quantity, grams: unitGrams } = line;
      // Snapshot grams are per bag. Never substitute a current catalogue weight
      // for missing or damaged evidence from the time the order was placed.
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY ||
          !Number.isSafeInteger(unitGrams) || unitGrams <= 0 || unitGrams * quantity > 5_000_000) {
        issue("Check bag quantity and weight. Line excluded.", index);
        continue;
      }
      const grams = unitGrams * quantity;
      const row = coffees.get(coffee) ?? makeRow(coffee, text(line.title) || coffee);
      coffees.set(coffee, row);
      let order = perCoffee.get(coffee);
      if (!order) {
        order = { id, version, reference, business: text(source.business), delivery: text(source.delivery),
          dispatchDate, grams: 0, bags: 0, lines: [] };
        perCoffee.set(coffee, order);
        row.orders.push(order);
      }
      order.grams += grams;
      order.bags += quantity;
      order.lines.push({ index, grams, bags: quantity, unitGrams });
      if (!dispatchDate) {
        row.undatedGrams += grams;
        undatedGrams += grams;
      } else {
        if (!row.dueDay || dispatchDate < row.dueDay) row.dueDay = dispatchDate;
        if (dispatchDate < today) { row.overdueGrams += grams; overdueGrams += grams; }
        if (dispatchDate > through) { row.futureGrams += grams; futureGrams += grams; }
      }
      if (planned) {
        row.demandGrams += grams;
        demandGrams += grams;
        row.bags += quantity;
        bags += quantity;
      }
    }
    if (!perCoffee.size) continue;
    if (planned) orderCount++;
    if (!dispatchDate) {
      undatedCount++;
      if (source.dispatchDate != null && source.dispatchDate !== "") issue("Invalid dispatch date. Treated as undated.");
    } else if (dispatchDate < today) overdueCount++;
    else if (dispatchDate > through) futureCount++;
  }

  // Show the most pressing committed work first. Keep the rest visible for
  // planning, including unscheduled orders that need a dispatch decision.
  const rows = [...coffees.values()];
  const byDay = (a: string | null, b: string | null) => a === b ? 0 : !b || a && a < b ? -1 : 1;
  for (const row of rows) row.orders.sort((a, b) => byDay(a.dispatchDate, b.dispatchDate) || a.id.localeCompare(b.id));
  rows.sort((a, b) => Number(b.demandGrams > 0) - Number(a.demandGrams > 0)
    || byDay(a.dueDay, b.dueDay) || b.demandGrams - a.demandGrams || a.coffee.localeCompare(b.coffee));
  return { rows, issues, orderCount, futureCount, undatedCount, overdueCount, demandGrams, bags, futureGrams, undatedGrams, overdueGrams };
}
