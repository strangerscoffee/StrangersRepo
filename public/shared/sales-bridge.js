export function salesBridge(lines, from) {
  const periods = Array.from({ length: 2 }, () => ({ grams: 0, sales: 0, adjustments: 0, coffees: new Map() }));
  for (const line of lines) {
    const period = periods[Number(line.day >= from)];
    if (line.adjustment || line.grams <= 0) {
      period.adjustments += line.pence;
      continue;
    }
    period.grams += line.grams;
    period.sales += line.pence;
    const coffee = period.coffees.get(line.coffee) || { grams: 0, pence: 0 };
    coffee.grams += line.grams;
    coffee.pence += line.pence;
    period.coffees.set(line.coffee, coffee);
  }
  const [before, current] = periods;
  const result = {
    before: { grams: before.grams, net: before.sales + before.adjustments,
      perKg: before.grams ? before.sales * 1000 / before.grams : null },
    current: { grams: current.grams, net: current.sales + current.adjustments,
      perKg: current.grams ? current.sales * 1000 / current.grams : null },
    adjustments: current.adjustments - before.adjustments,
    change: current.sales + current.adjustments - before.sales - before.adjustments,
    volume: null, mix: null, price: null,
  };
  if (!before.grams || !current.grams) return result;
  let currentAtPriorPrices = 0;
  for (const [coffee, value] of current.coffees) {
    const prior = before.coffees.get(coffee);
    const price = prior ? prior.pence / prior.grams : value.pence / value.grams;
    currentAtPriorPrices += value.grams * price;
  }
  const atPriorMix = Math.round(before.sales / before.grams * current.grams);
  const atPriorPrice = Math.round(currentAtPriorPrices);
  result.volume = atPriorMix - before.sales;
  result.mix = atPriorPrice - atPriorMix;
  result.price = current.sales - atPriorPrice;
  return result;
}
