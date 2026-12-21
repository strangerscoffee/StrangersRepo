// Email orders (src/emailOrders/match.ts): matching what Workers AI read to the catalogue, filling gaps from previous
// orders (always marked), duplicates, the trial comparison and reading the email itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addressOf, buildDraft, coffeesForEmail, compareBags, fit, grindOf, htmlText, newPart, packOf, parseReading, possibleDuplicates, senderVerified, whiteLabelFits } from "../src/emailOrders/match.ts";

const grinds = [{ id: "beans", label: "Beans" }, { id: "fine", label: "Fine", hint: "Commercial espresso machine" }, { id: "medium", label: "Medium", hint: "Filter" }, { id: "coarse", label: "Coarse", hint: "Cafetiere and batch brewers" }];
const products = [
  { id: "brazil", title: "Brazil Fazenda Bom Jesus Natural", packs: ["quarter", "kilo"], grinds, inStock: true },
  { id: "fine-city", title: "Fine City Espresso", packs: ["kilo"], grinds, inStock: true },
  { id: "decaf", title: "Colombia Decaf", packs: ["quarter", "kilo"], grinds, inStock: false },
];
const reading = (fields) => ({ isOrder: true, usual: false, items: [], delivery: "", location: "", reference: "", notes: "", summary: "", ...fields });
const past = [{ id: "WS-" + "A".repeat(32), createdAt: Date.parse("2026-12-14T10:00:00Z"), delivery: "Delivery", locationId: "shop2", lines: [{ productId: "brazil", pack: "kilo", grind: "fine", quantity: 3, title: "Brazil Fazenda Bom Jesus Natural" }] }];
const locations = [{ id: "primary", name: "Main" }, { id: "shop2", name: "Riverside", postcode: "NR1 1AA" }];

test("names, sizes and grinds are matched the way people write them", () => {
  assert.ok(fit("brazil", "Brazil Fazenda Bom Jesus Natural") >= 0.5);
  assert.equal(packOf("1kg"), "kilo"); assert.equal(packOf("250g"), "quarter"); assert.equal(packOf(""), null);
  assert.equal(grindOf("espresso", grinds), "fine"); assert.equal(grindOf("whole bean", grinds), "beans");
  assert.equal(grindOf("cafetiere", grinds), "coarse"); assert.equal(grindOf("", grinds), null);
});

test("what the email doesn't say comes from previous orders, and says so", () => {
  const d = buildDraft(reading({ items: [{ coffee: "Brazil", size: "", grind: "", quantity: 2 }] }), products, past, locations, { locationId: "primary", localBike: false });
  assert.deepEqual(d.lines.map(l => [l.productId, l.pack, l.grind, l.quantity, l.packFrom, l.grindFrom]), [["brazil", "kilo", "fine", 2, "previous", "previous"]]);
  assert.equal(d.delivery, "Delivery"); assert.equal(d.deliveryFrom, "previous");
  assert.equal(d.locationId, "shop2"); assert.equal(d.locationFrom, "previous");
  assert.ok(d.fromPrevious.length >= 3);
  assert.deepEqual(d.problems, []);
});

test("what the email says wins, and problems are listed for a person to check", () => {
  const d = buildDraft(reading({ items: [{ coffee: "Fine City", size: "250g", grind: "beans", quantity: 1 }, { coffee: "Colombia Decaf", size: "1kg", grind: "filter", quantity: 1 }, { coffee: "Mystery Blend", size: "", grind: "", quantity: 4 }], delivery: "we'll collect", location: "riverside" }),
    products, past, locations, { locationId: "primary", localBike: false });
  const fine = d.lines.find(l => l.productId === "fine-city");
  assert.equal(fine.pack, "kilo", "sold in 1 kg only, so not 250 g");
  assert.equal(d.delivery, "Roastery collection"); assert.equal(d.deliveryFrom, "email");
  assert.equal(d.locationId, "shop2"); assert.equal(d.locationFrom, "email");
  assert.ok(d.problems.some(p => /isn't sold in 250 g/.test(p)));
  assert.ok(d.problems.some(p => /out of stock/.test(p)));
  assert.ok(d.problems.some(p => /Mystery Blend/.test(p)));
  assert.equal(d.unmatched[0].quantity, 4);
});

test("“the usual” copies their last order, marked; something that isn't an order is flagged", () => {
  const d = buildDraft(reading({ usual: true }), products, past, locations, { locationId: "primary", localBike: false });
  assert.equal(d.lines[0].coffee, "previous"); assert.equal(d.lines[0].quantity, 3);
  assert.match(d.fromPrevious[0], /same as their last order/);
  const q = buildDraft(reading({ isOrder: false }), products, past, locations, { locationId: "primary", localBike: false });
  assert.ok(q.problems.some(p => /may not be an order/.test(p)));
});

test("duplicates and the trial comparison", () => {
  const d = buildDraft(reading({ items: [{ coffee: "Brazil", size: "1kg", grind: "espresso", quantity: 3 }] }), products, past, locations, { locationId: "primary", localBike: false });
  assert.equal(possibleDuplicates(d.lines, past, past[0].createdAt + 864e5).length, 1);
  assert.equal(possibleDuplicates(d.lines, past, past[0].createdAt + 5 * 864e5).length, 0);
  assert.equal(compareBags(d.lines, past[0].lines, id => id).same, true);
  const other = compareBags(d.lines, [{ productId: "brazil", pack: "kilo", grind: "fine", quantity: 2 }], id => id);
  assert.equal(other.same, false); assert.match(other.differences[0], /draft 3, entered 2/);
});

test("the AI's reply, the sender and the email text", () => {
  assert.equal(parseReading("Sure! ```json\n{\"isOrder\":true,\"items\":[{\"coffee\":\"Brazil\",\"quantity\":\"2\"}]}\n```").items[0].quantity, 2);
  assert.equal(parseReading("no json here"), null);
  assert.equal(addressOf("Dee Door <Dee@Door.Example>"), "dee@door.example");
  assert.equal(senderVerified([{ key: "arc-authentication-results", value: "i=1; mx.google.com; dkim=pass header.i=@door.example; spf=pass; dmarc=pass (p=NONE) header.from=door.example" }], "dee@door.example"), true);
  assert.equal(senderVerified([{ key: "authentication-results", value: "mx.google.com; spf=softfail; dmarc=fail header.from=door.example" }], "dee@door.example"), false);
  assert.equal(newPart("Two bags of Brazil please\n\nOn Mon, 14 Dec 2026, Sales wrote:\n> Thanks for your order"), "Two bags of Brazil please");
  assert.match(htmlText("<p>Two bags</p><div>Brazil &amp; Fine City</div>"), /Two bags\nBrazil & Fine City/);
});

test("white labels are only used when their name matches the customer's business or email address", () => {
  const general = ["Brazil Fazenda Bom Jesus", "Fine City Espresso", "Ethiopia Rocko Mountain Natural"];
  assert.equal(whiteLabelFits("Unthank Kitchen Bom Jesus", general, { business: "Unthank Kitchen", emails: ["hello@gmail.com"] }), true);
  assert.equal(whiteLabelFits("Unthank Kitchen Bom Jesus", general, { business: "The Kitchen Shop", emails: ["orders@unthankkitchen.co.uk"] }), true, "the email address names it");
  assert.equal(whiteLabelFits("Unthank Kitchen Bom Jesus", general, { business: "Test", emails: ["williamaddocks@gmail.com"] }), false);
  assert.equal(whiteLabelFits("Jarrolds Own Brand Brazil", general, { business: "Jarrold & Sons", emails: [] }), true, "Jarrold matches Jarrolds");
  assert.equal(whiteLabelFits("Cross Street Union Bom Jesus", general, { business: "Pottergate Street Cafe", emails: ["a@b.example"] }), false, "one shared word of three isn't enough");
  const bom = { packs: ["kilo"], grinds, inStock: true };
  const products = [{ id: "bom", title: "Brazil Fazenda Bom Jesus", ...bom }, { id: "uk", title: "Unthank Kitchen Bom Jesus", yours: true, ...bom }, { id: "csu", title: "Cross Street Union Bom Jesus", yours: true, ...bom }];
  const forTest = coffeesForEmail(products, { business: "Test", emails: ["williamaddocks@gmail.com"] });
  assert.deepEqual(forTest.map((p) => p.id), ["bom"], "a business allowed every white label still gets the general coffee");
  const forUnthank = coffeesForEmail(products, { business: "Unthank Kitchen", emails: ["orders@unthank.example"] });
  assert.deepEqual(forUnthank.map((p) => p.id), ["bom", "uk"]);
  const said = (list, who) => buildDraft(reading({ items: [{ coffee: "Bom Jesus", size: "1kg", grind: "", quantity: 1 }] }), list, [], [], { locationId: "primary", localBike: false }).lines[0].productId;
  assert.equal(said(forTest), "bom");
  assert.equal(said(forUnthank), "uk", "their own coffee is preferred when it's theirs");
  assert.deepEqual(coffeesForEmail(products, null).map((p) => p.id), ["bom"]);
});
