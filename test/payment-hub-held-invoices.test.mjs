import assert from "node:assert/strict";
import { test } from "node:test";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

test("Today shows only additional automatic invoice holds and opens a matching hold beyond the first 60", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const get = async path => {
    const response = await fixture.request(admin, "/api/admin/wholesale/" + path, "GET", undefined, fixture.cookie);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const today = (q = "") => get("invoicing/today?q=" + encodeURIComponent(q));
  const automatic = source => get("auto-invoicing" + (source ? "?focus=" + encodeURIComponent(source) : ""));
  assert.deepEqual((await today()).held, { count: 0, overdueCount: 0, matches: 0, items: [] });

  const now = Date.now();
  const invoice = (number, id) => db.prepare(`INSERT INTO wholesale_invoices
      (invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(?,?,'fixture',?,?,?,'Fixture') RETURNING seq`)
    .bind(number, id, "test-" + id, JSON.stringify({ billTo: { name: "Legal name" }, orderReference: "Reference " + id,
      invoiceDate: "2026-12-10", dueDate: "2030-01-01", totals: { grossPence: 1234 } }), now).first("seq");
  const issued = await invoice("INV-900", "dispatch-a");
  const unconfirmed = await invoice("INV-901", "dispatch-b");
  const recovering = await invoice("INV-902", "dispatch-c");
  const exportRow = (id, state, started) => db.prepare(`INSERT INTO quickbooks_exports
      (environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,source_hash,
       created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at,write_started_at)
      VALUES ('production','fixture','Fixture','',?,?,'hash','{}','hash','hash','fixture','{}','[]','test',1,?,?,?,?,?)`)
    .bind(id, "test-" + id, state, state === "linked" ? "remote" : "", now, now, started);
  const job = (source, business, age, id = null, reason = "Check billing", state = "held") =>
    db.prepare(`INSERT INTO wholesale_auto_invoices
      (source,customer_id,business,invoice_id,state,reason,retry_at,created_at,updated_at)
      VALUES(?,'fixture',?,?,?,?,?,?,?)`).bind(source, business, id, state, reason, now + 86400000, now - age, now - age);
  await db.batch([
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('customer','fixture',?,1,?)")
      .bind(JSON.stringify({ business: "Green Hall" }), now),
    exportRow(unconfirmed, "linked", 0),
    exportRow(recovering, "review", now),
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES ('order','old-order',?,1,?)")
      .bind(JSON.stringify({ reference: "Summer wedding", customerId: "fixture", status: "Dispatched", dispatchedAt: now, preview: false }), now),
    job("order:old-order", "Green Hall", 1000, null, "Missing postcode"),
    job("batch:88", "Coffee Cart", 0, issued, "Missing VAT code"),
    job("order:dispatch-b", "In review", 1, unconfirmed),
    job("order:dispatch-c", "Needs recovery", 2, recovering),
    job("order:done", "Complete", 3, null, "", "done"),
    ...Array.from({ length: 61 }, (_, i) => job("tab:" + i, "Coffee Festival", 4 + i)),
  ]);

  const work = await today();
  assert.equal(work.dispatched, 0);
  assert.deepEqual(work.ready, []);
  assert.equal(work.summary.count, 3);
  assert.equal(work.summary.reviewCount, 2);
  assert.deepEqual(work.issues.map(item => item.id).sort(), [unconfirmed, recovering].sort());
  assert.equal(work.held.count, 63);
  assert.equal(work.held.matches, 63);
  assert.deepEqual(work.held.items.map(x => x.source), ["batch:88", ...Array.from({ length: 7 }, (_, i) => "tab:" + i)]);
  assert.deepEqual(work.held.items[0], { source: "batch:88", business: "Coffee Cart", invoiceId: issued,
    invoiceNumber: "INV-900", orderReference: "Reference dispatch-a", reason: "Missing VAT code" });
  for (const q of ["Inv-900", "VAT code", "legal NAME", "Reference dispatch-a", "batch:88"]) {
    assert.deepEqual((await today(q)).held, { count: 63, overdueCount: 0, matches: 1, items: [work.held.items[0]] }, q);
  }
  for (const q of [" POSTCODE ", "green hall", "wedding", "old-order"]) {
    assert.deepEqual((await today(q)).held, { count: 63, overdueCount: 0, matches: 1, items: [{ source: "order:old-order",
      business: "Green Hall", invoiceId: null, invoiceNumber: null, orderReference: "Summer wedding", reason: "Missing postcode" }] }, q);
  }
  assert.equal((await today("coffee")).held.matches, 62);
  for (const q of ["INV-901", "INV-902", "Complete", "%"]) {
    assert.deepEqual((await today(q)).held, { count: 63, overdueCount: 0, matches: 0, items: [] }, q);
  }

  const ordinary = await automatic();
  assert.equal(ordinary.items.length, 60);
  assert.equal(ordinary.counts.held, 65);
  assert.ok(!ordinary.items.some(row => row.source === "order:old-order"));
  const focused = await automatic("order:old-order");
  assert.equal(focused.items[0].source, "order:old-order");
  assert.deepEqual(focused.items.slice(1), ordinary.items.slice(0, 59));
  assert.deepEqual(focused.counts, ordinary.counts);
  for (const source of ["order:done", "order:old", "order:OLD-ORDER", "tab:0%"]) {
    assert.deepEqual(await automatic(source), ordinary, source);
  }
  assert.deepEqual(await automatic(), ordinary);
  await db.prepare("UPDATE wholesale_auto_invoices SET state='pending' WHERE source='order:old-order'").run();
  await db.prepare("UPDATE wholesale_invoices SET data=json_set(data,'$.dueDate','2020-01-01') WHERE seq=?").bind(issued).run();
  const changed = await today();
  assert.equal(changed.dispatched, 1);
  assert.equal(changed.ready[0].id, "old-order");
  assert.equal(changed.held.overdueCount, 1);
  assert.equal(changed.held.items[0].overdue, true);
  assert.equal(changed.summary.overduePence, 1234);
});
