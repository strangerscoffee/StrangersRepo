import assert from "node:assert/strict";
import { test } from "node:test";
import { planDispatch } from "../public/shared/dispatch-plan.js";
import { salesBridge } from "../public/shared/sales-bridge.js";

const start = "2026-12-14", next = "2026-12-15";
const line = (grams, packed = false, pack = "kilo") => ({ coffee: "espresso", grams, packed, pack, bags: grams / (pack === "half" ? 500 : 1000) });
const order = (id, day, lines, standing = false) => ({ id, day, lines, standing, reference: id, business: "Cafe" });
const input = { start, end: "2026-12-20",
  coffees: [{ id: "espresso", title: "Espresso", active: true, inStock: true,
    days: [{ day: start, grams: 7000, high: 14000 }, { day: next, grams: 3000, high: 3000 }] }],
  orders: [order("booked", start, [line(28000), line(1000, true, "half")], true),
    order("later", next, [line(2000)])],
};
const batch = { batchKg: 10, yieldKg: 8 };

test("expected, increased demand and light yield share the booked orders and fixed batch schedule", () => {
  const counts = [{ coffee: "espresso", countedDay: start, grams: 6000 }];
  const expected = planDispatch(input, counts, batch);
  const today = expected.days[0].rows[0], tomorrow = expected.days[1].rows[0];
  assert.deepEqual([today.booked, today.packed, today.extra, today.need, today.batches, today.stock], [29000, 1000, 7000, 29000, 4, 3000]);
  assert.deepEqual([tomorrow.opening, tomorrow.need, tomorrow.batches, tomorrow.stock], [3000, 2000, 1, 6000]);
  assert.equal(expected.days[2].rows.length, 0, "opening stock carries only into demand rows");
  const high = planDispatch(input, counts, batch, { kind: "high" }).days[0].rows[0];
  assert.deepEqual([high.batches, high.trialDemand, high.short, high.moreBatches], [4, 42000, 4000, 1]);
  const light = planDispatch(input, counts, batch, { kind: "light" }).days[0].rows[0];
  assert.deepEqual([light.batches, light.trialYield, light.short], [4, 7200, 200]);
});

test("stale stock is excluded and backlog and undated demand appear once", () => {
  const aged = [{ coffee: "espresso", countedDay: "2026-12-13", grams: 60000 }];
  const extraOrders = { ...input, orders: [...input.orders, order("backlog", "2026-12-12", [line(1000)]), order("undated", null, [line(1500, false, "half")])] };
  const expected = planDispatch(extraOrders, aged, batch);
  const today = expected.days[0].rows[0], tomorrow = expected.days[1].rows[0];
  assert.deepEqual([today.stockStatus, today.opening, today.backlog, today.undated, today.bags.half], ["stale", 0, 1000, 1500, 3]);
  assert.equal(tomorrow.backlog + tomorrow.undated, 0);
  const moved = planDispatch(extraOrders, [], batch, { kind: "standing", order: "booked", day: next });
  assert.deepEqual([moved.days[0].rows[0].booked, moved.days[1].rows[0].booked], [2500, 31000]);
  assert.equal(moved.days[1].rows[0].orders.find(row => row.id === "booked").originalDay, start);
  assert.equal(extraOrders.orders[0].day, start);
});

test("volume, price, mix and credit effects explain the recorded change with no rounding residual", () => {
  const sale = (day, coffee, grams, pence, adjustment = false) => ({ day, coffee, grams, pence, adjustment });
  const lines = [sale("2026-12-01", "espresso", 100000, 100000), sale(start, "espresso", 90000, 99000),
    sale(start, "espresso", -1000, -1000, true)];
  const bridge = salesBridge(lines, start);
  assert.deepEqual([bridge.change, bridge.volume, bridge.mix, bridge.price, bridge.adjustments], [-2000, -10000, 0, 9000, -1000]);
  assert.equal(bridge.current.grams, 90000, "a financial credit does not remove coffee weight");
  const mixed = salesBridge([...lines, sale(start, "filter", 20000, 60000), sale("2026-12-01", "filter", 10000, 30000)], start);
  assert.equal(mixed.change, mixed.volume + mixed.mix + mixed.price + mixed.adjustments);
  assert.ok(mixed.mix > 0, "a larger share of higher-priced filter drives mix");
  assert.equal(salesBridge(lines.slice(1), start).volume, null, "comparisons need volume in both periods");
});
