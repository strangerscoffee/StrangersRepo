// Shop sales from Zettle: the pure sums (src/shopSalesMath.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateDay, defaultRole, productName, ukMidnight, addDays, packOf, wholesaleBagPrice, espressoGrams, drinkGrams, paymentsOfDay, feesOfDay, looksLikeCoffee, shopName } from "../src/shopSalesMath.ts";

test("UK midnight is 00:00 GMT in winter and 23:00 UTC the day before in summer", () => {
  assert.equal(new Date(ukMidnight("2025-01-15")).toISOString(), "2025-01-15T00:00:00.000Z");
  assert.equal(new Date(ukMidnight("2025-07-15")).toISOString(), "2025-07-14T23:00:00.000Z");
  assert.equal(new Date(ukMidnight("2025-03-30")).toISOString(), "2025-03-30T00:00:00.000Z"); // clocks go forward at 1am
  assert.equal(new Date(ukMidnight("2025-10-26")).toISOString(), "2025-10-25T23:00:00.000Z"); // clocks go back at 2am
  assert.equal(addDays("2025-12-31", 1), "2026-01-01");
});

test("each shop starts as the owner decided: Dove Street demand, the trade-ordering shops view only, Ber Street and Jarrolds out", () => {
  assert.equal(defaultRole("Dove Street"), "demand");
  assert.equal(defaultRole("Pottergate"), "view");
  assert.equal(defaultRole("All Saints Green"), "view");
  assert.equal(defaultRole("Ber Street"), "off");
  assert.equal(defaultRole("Jarrolds"), "off");
});

test("a day's receipts add up per shop and product, options name the bag, refunds take sales back", () => {
  assert.equal(productName({ name: "Bom Jesus", variantName: "250g" }), "Bom Jesus – 250g");
  assert.equal(productName({ name: "Flat White", variantName: "Flat White" }), "Flat White");
  assert.equal(productName({}), "Custom amount");
  const dove = { uuid: "dove", displayName: "Dove Street" }, pot = { uuid: "pot", displayName: "Pottergate" };
  const { rows, sites } = aggregateDay([
    { site: dove, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "2", unitPrice: 900 }, { name: "Flat White", quantity: "1", unitPrice: 350 }] },
    { site: dove, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "1", unitPrice: 900 }] },
    { site: dove, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "-1", unitPrice: 900 }] }, // a refund
    { site: pot, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "3", unitPrice: 900 }] },
    { products: [{ name: "Bom Jesus 500g", quantity: "1", unitPrice: 1600 }] },
  ]);
  const get = (site, product) => rows.find(r => r.site === site && r.product === product);
  assert.deepEqual(get("dove", "Bom Jesus – 250g"), { site: "dove", product: "Bom Jesus – 250g", qty: 2, pence: 1800, discount: 0 });
  assert.equal(get("pot", "Bom Jesus – 250g").qty, 3);
  assert.equal(get("none", "Bom Jesus 500g").qty, 1);
  assert.deepEqual(sites.map(s => s.name).sort(), ["Dove Street", "No shop recorded", "Pottergate"]);
  assert.equal(packOf(500), "half");
});

test("wholesale bag prices: the coffee's own price, 500 g pro rata, past coffees at the range's average per kg", () => {
  const price = wholesaleBagPrice([
    { id: "a", prices: { quarter: 600, kilo: 2000 } },
    { id: "b", prices: { quarter: 700, kilo: 2400 } },
    { id: "mine", prices: { quarter: 9900, kilo: 9900 }, whiteLabel: ["x"] },
  ]);
  assert.equal(price("a", 250), 600);
  assert.equal(price("a", 1000), 2000);
  assert.equal(price("a", 500), 1000);
  assert.equal(price(null, 1000), 2200, "average 1 kg price, white labels left out");
  assert.equal(price("gone", 250), (600 * 4 + 700 * 4) / 2 / 4, "average 250 g price per kg, back to a bag");
});

test("espresso in drinks: 19 g each espresso drink, nothing for filter, tea, plain chai or extras", () => {
  for (const d of ["Latte", "Flat White", "Cappucino", "Cortardo", "Mocha", "Espresso", "Espresso – Macchiato", "Long Black", "Bam", "Wam", "Iced Coffee – Iced Latte", "Iced Coffee – Espresso & Tonic", "Dirty Chai", "+1 SHOT"])
    assert.equal(espressoGrams(d), 19, d);
  for (const d of ["Filter – Small", "Tea", "Chai Latte", "Iced Coffee – Iced Chai", "Hot Chocolate", "OAT", "Syrup – Caramel", "Babychino", "Kids HC", "Bom Jesus – 250g", "Pastry", "Bamboo cup"])
    assert.equal(espressoGrams(d), 0, d);
});

test("sales count at what was charged: the receipt's total shared over its lines, the rest is discount", () => {
  const dove = { uuid: "dove", displayName: "Dove Street" };
  const { rows } = aggregateDay([
    // 10% off the whole receipt: £12.50 of full price, £11.25 charged.
    { site: dove, amount: 1125, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "1", unitPrice: 900 }, { name: "Flat White", quantity: "1", unitPrice: 350 }] },
    { site: dove, amount: 350, products: [{ name: "Flat White", quantity: "1", unitPrice: 350 }] },
    { site: dove, amount: 400, products: [{ name: "Flat White", quantity: "1", unitPrice: 350 }] }, // a tip on top isn't a sale
    { site: dove, amount: -810, products: [{ name: "Bom Jesus", variantName: "250g", quantity: "-1", unitPrice: 900 }] }, // refund of a discounted bag
  ]);
  const get = product => rows.find(r => r.product === product);
  assert.equal(get("Bom Jesus – 250g"), undefined, "sold at £8.10 after 10% off, then refunded at £8.10: nothing left");
  assert.deepEqual(get("Flat White"), { site: "dove", product: "Flat White", qty: 3, pence: 315 + 350 + 350, discount: 35 });
  assert.equal(rows.reduce((t, r) => t + r.pence, 0), 1125 + 350 + 350 - 810);
});


test("payments by shop and Zettle's fees, settled record first, each fee once", () => {
  const { rows, payments } = paymentsOfDay([
    { site: { uuid: "a" }, payments: [{ uuid: "P1", type: "IZETTLE_CARD", amount: 1000 }, { uuid: "p2", type: "IZETTLE_CASH", amount: 500 }] },
    { site: { uuid: "a" }, payments: [{ uuid: "p3", type: "PAYPAL_QRC", amount: 300 }, { uuid: "p4", type: "GIFTCARD", amount: 200 }] },
    { site: { uuid: "b" }, payments: [{ uuid: "p5", type: "IZETTLE_CARD", amount: -400 }] }, // a refund
  ]);
  assert.deepEqual(rows, [{ site: "a", card: 1300, cash: 500, other: 200, cardCount: 2 }, { site: "b", card: -400, cash: 0, other: 0, cardCount: 1 }]);
  const fees = feesOfDay(payments,
    [{ originatorTransactionUuid: "p1", amount: -17 }],
    [{ originatorTransactionUuid: "p1", amount: -17 }, { originatingTransactionUuid: "p3", amount: "-5" }, { originatorTransactionUuid: "p5", amount: 7 }, { originatorTransactionUuid: "other", amount: -50 }]);
  assert.deepEqual(Object.fromEntries(fees), { a: { fees: 22, count: 2 }, b: { fees: -7, count: 1 } }, "refunded fee comes back; another day's fee left out");
});

test("a coffee nobody has matched is asked about, even when the website doesn't know it; shops use the site's names", () => {
  assert.equal(looksLikeCoffee("Buture – 250g", "Roasted Coffee", { coffee: null }), true);
  assert.equal(looksLikeCoffee("Tatama Mountains – 1kg", null, { coffee: null }), true, "a past coffee no longer in the Zettle library");
  assert.equal(looksLikeCoffee("Campo Santo", null, { coffee: "campo" }), true);
  assert.equal(looksLikeCoffee("Flat White", "Hot and Iced Drinks", { coffee: null }), false);
  assert.equal(looksLikeCoffee("Reusable Cup 12oz", "Equipment", { coffee: null }), false);
  assert.deepEqual(["Dove Street", "Pottergate", "All Saints Green", "Ber Street", "Jarrolds"].map(shopName), ["Roastery", "Cafe", "ASG", "Factory", "Jarrolds"]);
});

test("coffee in drinks: filter by cup size beside espresso, never filter papers", () => {
  assert.deepEqual(["Flat White", "Filter – Small", "Filter – Large", "Filter – Iced", "Filter papers – Large", "Tea"].map(drinkGrams), [19, 12, 19, 19, 0, 0]);
});
