import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { build } from "esbuild";
import { startEditorFixture } from "./editor-integration-fixture.mjs";

const now = Date.parse("2026-08-02T10:00:00Z");
const june = Date.parse("2025-06-30T23:30:00Z");
const december = Date.parse("2024-12-31T23:59:59Z");
const line = { productId: "blend", title: "House", grams: 250, quantity: 2, price: 990 };
let fixture, db, read;

before(async () => {
  const { outputFiles: [bundle] } = await build({ entryPoints: ["src/crmOrderCoffeeHistory.ts"], bundle: true,
    write: false, format: "esm", platform: "node" });
  const { orderCoffeeHistory } = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));
  fixture = await startEditorFixture();
  db = await fixture.runtime.getD1Database("DB");
  read = (account = null, year) => orderCoffeeHistory({ DB: db }, account, now, year);
  const insert = (kind, id, data) => db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)")
    .bind(kind, id, JSON.stringify(data), now);
  const customer = (id, extra = {}) => insert("customer", id, { business: "Private Cafe", status: "Active", ...extra });
  const order = (id, extra = {}) => insert("order", id, {
    customerId: "one", preview: false, status: "Dispatched", createdAt: june, dispatchedAt: june + 1000,
    lines: [line], totalPence: 123456, notes: "Private notes", ...extra,
  });
  await db.batch([
    customer("one"), customer("two"), customer("shop", { hidePrices: true }), customer("deleted", { deletedAt: now }),
    order("year-end", { createdAt: december, dispatchedAt: december + 1000, lines: [
      { ...line, title: "Former name" }, { productId: "blend", title: "Former name", quantity: 1, pack: "half" },
    ] }),
    order("summer", { lines: [line, { productId: "decaf", title: "House", pack: "quarter", quantity: 1 }] }),
    order("partial", { lines: [{ productId: "blend", title: "House", quantity: 3, pack: "kilo" },
      { ...line, productId: "" }, { ...line, grams: -5 }, { ...line, quantity: 0.5 }, { ...line, quantity: "2" }] }),
    order("empty", { lines: [] }),
    order("missing-date", { createdAt: null }), order("bad-date", { createdAt: "unknown" }),
    order("second", { customerId: "two", lines: [{ ...line, productId: "different", quantity: 2, grams: 350 }] }),
    order("preview", { preview: true }), order("draft", { status: "Ready" }), order("cancelled", { status: "Cancelled" }),
    order("deleted-order", { deletedAt: now }), order("skip", { skipped: { reason: "closed" } }),
    order("deleted-customer", { customerId: "deleted" }), order("internal", { customerId: "shop" }),
    order("unknown", { customerId: "missing" }), order("unassigned", { customerId: null }),
    order("future-order", { createdAt: now + 1 }), order("future-dispatch", { dispatchedAt: now + 1 }),
  ]);
});
after(async () => { await fixture?.stop(); });

test("dispatched website coffee is grouped by product ID with exact line weights and order coverage", async () => {
  const data = await read("one");
  assert.deepEqual([data.from, data.to], ["2024-12-31", "2025-07-01"]);
  assert.deepEqual([data.documents, data.mappedDocuments, data.unmappedDocuments, data.partialDocuments, data.undatedDocuments],
    [4, 3, 2, 1, 2]);
  assert.deepEqual([data.productCount, data.bags, data.grams], [2, 9, 4750]);
  assert.deepEqual(data.products, [
    { productId: "blend", name: "House", grams: 4500, bags: 8, documents: 3, lastDay: "2025-07-01" },
    { productId: "decaf", name: "House", grams: 250, bags: 1, documents: 1, lastDay: "2025-07-01" },
  ]);
  assert.deepEqual(data.years.map(y => [y.year, y.grams, y.documents]), [[2024, 1000, 1], [2025, 3750, 3]]);
  assert.doesNotMatch(JSON.stringify(data), /Private|Pence|price|notes|customerId|year-end/i);
});

test("calendar years follow London placement, not shipment, and unowned or internal orders are excluded", async () => {
  const first = await read("one", 2024);
  assert.equal(first.products[0].name, "Former name");
  assert.equal(first.undatedDocuments, 0);
  assert.deepEqual(first.years.map(y => y.year), [2024]);
  const second = await read(null, 2025);
  assert.deepEqual([second.documents, second.grams, second.bags, second.productCount], [4, 4450, 8, 3]);
  const all = await read();
  assert.deepEqual([all.documents, all.grams, all.bags, all.undatedDocuments], [5, 5450, 11, 2]);
  for (const data of [await read("shop"), await read("missing"), await read("one", 2026)]) {
    assert.deepEqual([data.from, data.to, data.documents, data.grams, data.products, data.years], [null, null, 0, 0, [], []]);
  }
});

test("the top 20 include no raw order payload and retain whole-history totals beyond the ranked list", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => ({ ...line, productId: "coffee-" + i, quantity: i + 1 }));
  await db.batch([
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer','many','{}',1,?)").bind(now),
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order','many-order',?,1,?)")
      .bind(JSON.stringify({ customerId: "many", preview: false, createdAt: june, status: "Dispatched", lines }), now),
  ]);
  const result = await read("many");
  assert.deepEqual([result.documents, result.productCount, result.products.length, result.grams, result.bags], [1, 30, 20, 116250, 465]);
  assert.equal(result.products[0].productId, "coffee-29");
  assert.equal(result.products[19].productId, "coffee-10");
});
