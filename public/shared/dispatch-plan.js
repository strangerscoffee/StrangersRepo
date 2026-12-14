const toDay = (day, offset) => new Date(Date.parse(day + "T12:00:00Z") + offset * 864e5).toISOString().slice(0, 10);
export const dispatchScenarios = {
  expected: "Expected demand",
  high: "Upper demand estimate",
  light: "10% lower roast yield",
  standing: "Move one standing delivery",
};

export function planDispatch(input, counts, batch, scenario = {}) {
  const known = new Map(counts.map(count => [count.coffee, count]));
  const days = Array.from({ length: 7 }, (_, offset) => ({
    day: toDay(input.start, offset), rows: [],
  }));
  const yieldGrams = Math.max(1, Math.round(batch.yieldKg * 1000));
  const trialYield = scenario.kind === "light" ? Math.max(1, Math.round(yieldGrams * 0.9)) : yieldGrams;
  const allocated = new Map();
  for (const order of input.orders) {
    const planned = scenario.kind === "standing" && scenario.order === order.id && order.standing && scenario.day ? scenario.day : order.day;
    const isBacklog = planned && planned < input.start;
    const dispatch = !planned || isBacklog ? input.start : planned;
    if (dispatch > input.end) continue;
    for (const line of order.lines) {
      const key = dispatch + "\n" + line.coffee;
      const row = allocated.get(key) || { booked: 0, packed: 0, undated: 0, backlog: 0, orders: new Map(), bags: {} };
      row.booked += line.grams;
      if (line.packed) row.packed += line.grams;
      else {
        row.bags[line.pack] = (row.bags[line.pack] || 0) + line.bags;
        if (isBacklog) row.backlog += line.grams;
        if (!planned) row.undated += line.grams;
      }
      const current = row.orders.get(order.id) || { id: order.id, reference: order.reference, business: order.business,
        originalDay: order.day, day: planned, grams: 0, packed: 0, standing: order.standing };
      current.grams += line.grams;
      if (line.packed) current.packed += line.grams;
      row.orders.set(order.id, current);
      allocated.set(key, row);
    }
  }
  for (const coffee of input.coffees) {
    const count = known.get(coffee.id);
    const stockStatus = !count ? "unknown" : count.countedDay === input.start ? "counted" : "stale";
    let stock = stockStatus === "counted" ? count.grams : 0;
    let trial = stock;
    for (const current of days) {
      const orders = allocated.get(current.day + "\n" + coffee.id);
      const booked = orders?.booked || 0, packed = orders?.packed || 0;
      const estimate = coffee.days.find(point => point.day === current.day);
      const extra = estimate?.grams || 0, upper = estimate?.high || extra;
      if (!booked && !extra && (scenario.kind !== "high" || !upper) && trial >= 0 && stock >= 0) continue;
      const unpacked = Math.max(0, booked - packed);
      const need = Math.max(0, unpacked + extra - stock);
      const batches = Math.ceil(need / yieldGrams);
      const trialDemand = unpacked + (scenario.kind === "high" ? upper : extra);
      const trialStart = trial;
      trial += batches * trialYield - trialDemand;
      const opening = stock;
      stock += batches * yieldGrams - unpacked - extra;
      current.rows.push({
        coffee: coffee.id, title: coffee.title, active: coffee.active, available: coffee.inStock, stockStatus, count,
        booked, packed, backlog: orders?.backlog || 0, undated: orders?.undated || 0, bags: orders?.bags || {},
        orders: [...(orders?.orders.values() || [])], extra, upper, opening, stock, need, batches,
        greenKg: batches * batch.batchKg, roasted: batches * yieldGrams, trialYield, trialDemand, trial,
        short: Math.max(0, -trial), moreBatches: Math.ceil(Math.max(0, -trial) / trialYield), trialStart,
      });
    }
  }
  for (const value of days) {
    value.rows.sort((a, b) => b.short - a.short || b.need - a.need || b.backlog - a.backlog || a.title.localeCompare(b.title));
  }
  return { days, yieldGrams, trialYield };
}
