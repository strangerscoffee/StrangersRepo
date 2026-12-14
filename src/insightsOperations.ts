import { addDays, daysBetween, forecastSeries, mondayOf, type Pack, type WeekPoint } from "./insightsMath";

export interface OrderCoffee { coffee: string; title: string; grams: number; pack: Pack; bags: number; pence: number; packed: boolean }
export interface DispatchOrder {
  id: string; reference: string; placed: string; promised: string | null; dispatched: string | null;
  status: string; account: string | null; business: string; location: string; locationName: string;
  standing: boolean; standingIssue: boolean; skipped: boolean; lines: OrderCoffee[];
}
export interface InventoryCount { coffee: string; grams: number; countedDay: string; updatedAt: number; version: number }
export interface DispatchCoffee { id: string; title: string; active: boolean; inStock: boolean }

export function dispatchEvidence(today: string, orders: DispatchOrder[], catalogue: DispatchCoffee[]) {
  const thisWeek = mondayOf(today), nextWeek = addDays(thisWeek, 7), last = addDays(today, 6);
  const factorFrom = addDays(thisWeek, -56);
  const weekly = new Map<string, Map<string, number>>();
  const weekdays = new Map<string, number[]>(), first = new Map<string, string>();
  const confirmed = new Map<string, Map<string, number>>();
  const products = new Map(catalogue.map(coffee => [coffee.id, coffee]));
  const open: { id: string; reference: string; day: string | null; business: string; standing: boolean; lines: Pick<OrderCoffee, "coffee" | "grams" | "pack" | "bags" | "packed">[] }[] = [];
  for (const order of orders) {
    if (order.status === "Cancelled") continue;
    const packing = ["New", "Preparing", "Ready"].includes(order.status);
    const planningDate = order.promised || order.dispatched || (packing && order.placed >= thisWeek ? order.placed : null);
    for (const line of order.lines) {
      if (!(line.grams > 0)) continue;
      if (!products.has(line.coffee)) products.set(line.coffee, { id: line.coffee, title: line.title, active: false, inStock: false });
      if (order.dispatched && order.dispatched < thisWeek && planningDate && planningDate < thisWeek) {
        const week = mondayOf(planningDate);
        const volumes = weekly.get(line.coffee) || new Map();
        volumes.set(week, (volumes.get(week) || 0) + line.grams);
        weekly.set(line.coffee, volumes);
        if (!first.has(line.coffee) || first.get(line.coffee)! > planningDate) first.set(line.coffee, planningDate);
        if (planningDate >= factorFrom) {
          const weight = weekdays.get(line.coffee) || Array(7).fill(0);
          weight[daysBetween(week, planningDate)] += line.grams;
          weekdays.set(line.coffee, weight);
        }
      }
      if (planningDate && planningDate >= thisWeek && planningDate < addDays(nextWeek, 7)) {
        const volumes = confirmed.get(line.coffee) || new Map();
        const week = mondayOf(planningDate);
        volumes.set(week, (volumes.get(week) || 0) + line.grams);
        confirmed.set(line.coffee, volumes);
      }
    }
    if (packing && (!order.promised || order.promised <= last)) {
      open.push({ id: order.id, reference: order.reference, day: order.promised, business: order.business,
        standing: order.standing, lines: order.lines.map(({ coffee, grams, packed, pack, bags }) => ({ coffee, grams, pack, bags, packed })) });
    }
  }
  const coffees = [...products.values()].flatMap(coffee => {
    const start = first.get(coffee.id), volumes = weekly.get(coffee.id);
    const booked = confirmed.get(coffee.id), dayWeights = weekdays.get(coffee.id);
    const series = [];
    if (start) {
      for (let week = mondayOf(start) < addDays(thisWeek, -728) ? addDays(thisWeek, -728) : mondayOf(start);
        week < thisWeek; week = addDays(week, 7)) series.push({ week, grams: volumes?.get(week) || 0 });
    }
    const canForecast = coffee.active && series.length >= 2;
    const points = canForecast ? forecastSeries(series, thisWeek, 2).weeks : [];
    const capture = points[1];
    const nextBooked = booked?.get(nextWeek) || 0;
    const baseline = series.length >= 4 ? Math.round(series.slice(-4).reduce((total, row) => total + row.grams, 0) / 4) : null;
    const weeks = [thisWeek, nextWeek].map((week, i) => {
      const point = points[i] || { week, grams: 0, low: 0, high: 0 };
      const known = booked?.get(week) || 0;
      const allocate = (forecast: number) => {
        const split = dayWeights?.some(Boolean) ? dayWeights : [1, 1, 1, 1, 1, 0, 0];
        let weights = split.map((weight, offset) => addDays(week, offset) < today ? 0 : weight);
        if (weights.every(weight => !weight)) weights = weights.map((_, offset) => Number(addDays(week, offset) >= today));
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        const extra = coffee.inStock ? Math.max(0, forecast - known) : 0;
        let accumulated = 0, allocated = 0;
        return weights.map(weight => {
          accumulated += weight;
          const next = Math.round(extra * accumulated / total);
          const share = next - allocated;
          allocated = next;
          return share;
        });
      };
      const expected = allocate(point.grams), high = allocate(point.high);
      return expected.map((grams, offset) => ({ day: addDays(week, offset), grams, high: high[offset] }));
    }).flat().filter(point => point.day >= today && point.day <= last);
    const hasOpen = open.some(order => order.lines.some(line => line.coffee === coffee.id));
    if (!capture && !hasOpen && !nextBooked) return [];
    return [{ ...coffee, weightsFrom: dayWeights ? "dispatched" as const : "weekdays" as const, days: weeks,
      forecast: capture || nextBooked ? {
        week: nextWeek, grams: Math.max(nextBooked, coffee.inStock ? capture?.grams || 0 : 0),
        low: Math.max(nextBooked, coffee.inStock ? capture?.low || 0 : 0),
        high: Math.max(nextBooked, coffee.inStock ? capture?.high || 0 : 0),
        baseline, available: coffee.inStock && coffee.active,
      } : null }];
  });
  return { start: today, end: last, nextWeek, coffees, orders: open };
}

export type CapturedCoffee = WeekPoint & { coffee: string; title: string; baseline: number | null; available: boolean };

export interface SavedForecast { week: string; at: number; rows: CapturedCoffee[] }
export interface ForecastObservation {
  week: string; coffee: string; condition: "observed" | "stockout" | "paused";
  topUps: number | null; leftoverGrams: number | null; version: number; updatedAt: number;
}
export function dispatchAccuracy(today: string, orders: DispatchOrder[], saved: SavedForecast[], notes: ForecastObservation[] = []) {
  const reviews = new Map(notes.map(note => [note.week + "\n" + note.coffee, note]));
  const actual = new Map<string, { grams: number; late: Set<string>; outstanding: Set<string>; orders: Map<string, { id: string; reference: string; day: string }> }>();
  for (const order of orders) {
    if (order.status === "Cancelled") continue;
    const planDay = order.promised || order.dispatched;
    if (!planDay) continue;
    const week = mondayOf(planDay);
    for (const line of order.lines) {
      const key = week + "\n" + line.coffee;
      const outcome = actual.get(key) || { grams: 0, late: new Set<string>(), outstanding: new Set<string>(), orders: new Map() };
      if (order.dispatched && order.dispatched <= today) {
        outcome.grams += line.grams;
        if (order.promised && order.dispatched > order.promised) outcome.late.add(order.id);
        outcome.orders.set(order.id, { id: order.id, reference: order.reference, day: order.dispatched });
      } else outcome.outstanding.add(order.id);
      actual.set(key, outcome);
    }
  }
  const weeks = saved.map(({ week, at, rows }) => ({ week, at, closed: addDays(week, 7) <= today, rows: rows.map(row => {
    const outcome = actual.get(week + "\n" + row.coffee);
    const closed = addDays(week, 7) <= today;
    return { ...row, actual: closed ? outcome?.grams || 0 : null, late: closed ? outcome?.late.size || 0 : null,
      outstanding: closed ? outcome?.outstanding.size || 0 : null, orders: closed ? [...(outcome?.orders.values() || [])] : [], observation: reviews.get(week + "\n" + row.coffee) || null };
  }) }));
  const rows = weeks.flatMap(week => week.rows).filter(row => row.actual !== null && row.available && !row.outstanding && (!row.observation || row.observation.condition === "observed"));
  const aggregate = (values: typeof rows) => {
    const mae = values.length ? Math.round(values.reduce((sum, row) => sum + Math.abs(row.grams - row.actual!), 0) / values.length) : null;
    const bias = values.length ? Math.round(values.reduce((sum, row) => sum + row.grams - row.actual!, 0) / values.length) : null;
    const inside = values.filter(row => row.actual! >= row.low && row.actual! <= row.high).length;
    const compared = values.filter(row => row.baseline !== null);
    const comparison = compared.length ? {
      size: compared.length,
      forecast: Math.round(compared.reduce((sum, row) => sum + Math.abs(row.grams - row.actual!), 0) / compared.length),
      baseline: Math.round(compared.reduce((sum, row) => sum + Math.abs(row.baseline! - row.actual!), 0) / compared.length),
    } : null;
    return { n: values.length, mae, bias, inside, comparison };
  };
  const coffees = [...new Map(rows.map(row => [row.coffee, row.title]))].map(([coffee, title]) =>
    ({ coffee, title, ...aggregate(rows.filter(row => row.coffee === coffee)) }));
  return { weeks, stats: aggregate(rows), coffees };
}
