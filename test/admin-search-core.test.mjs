import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { handleAdminSearch } from './src/adminSearch';
      export { parseAdminSearch, londonSearchBounds } from './src/adminSearchQuery';
      export { applySchema } from './src/schema';
    `,
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { handleAdminSearch, parseAdminSearch, londonSearchBounds, applySchema } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const links = { diary: "https://diary.example.test/", rota: "https://rota.example.test/" };
const request = (q, options) => new Request("https://admin.example.test/api/admin/search", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ q, ...options }),
});

async function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const queries = [];
  const DB = remoteDatabase("0".repeat(32), "00000000-0000-0000-0000-000000000000", "fixture", async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    queries.push(...batch);
    sqlite.exec("BEGIN");
    try {
      const result = batch.map(({ sql, params }) => ({ success: true, results: sqlite.prepare(sql).all(...params) }));
      sqlite.exec("COMMIT");
      return Response.json({ success: true, result });
    } catch (error) {
      sqlite.exec("ROLLBACK");
      return Response.json({ success: false, errors: [{ message: error.message }] }, { status: 400 });
    }
  });
  await applySchema({ DB });
  const search = async (q, options) => {
    queries.length = 0;
    return (await handleAdminSearch(request(q, options), { DB }, links)).json();
  };
  return { sqlite, queries, search };
}

test("London day bounds include the full local date across both clock changes", () => {
  for (const [date, start, end] of [
    ["2026-03-29", "2026-03-29T00:00:00Z", "2026-03-29T23:00:00Z"],
    ["2026-10-25", "2026-10-24T23:00:00Z", "2026-10-26T00:00:00Z"],
  ]) {
    const from = Date.parse(start), until = Date.parse(end);
    assert.deepEqual(londonSearchBounds({ dateFrom: date, dateTo: date }), { from, until });
    assert.deepEqual(londonSearchBounds({ dateFrom: date }), { from, until: null });
    assert.deepEqual(londonSearchBounds({ dateTo: date }), { from: null, until });
  }
});

test("relative searches use Monday weeks and inclusive dates across New Year and leap days", () => {
  for (const [text, dateFrom, dateTo] of [
    ["yesterday", "2026-12-31", "2026-12-31"],
    ["last month", "2026-12-01", "2026-12-31"],
    ["this week", "2026-12-28", "2027-01-03"],
    ["last week", "2026-12-21", "2026-12-27"],
    ["last 7 days", "2026-12-26", "2027-01-01"],
    ["last 30 days", "2026-12-03", "2027-01-01"],
  ]) {
    assert.deepEqual(parseAdminSearch("orders " + text, "all", "2027-01-01"),
      { query: "", options: { intent: "order", dateFrom, dateTo } }, text);
  }
  assert.deepEqual(parseAdminSearch("rota this week", "all", "2027-01-01"),
    { query: "2026-12-28", options: { intent: "rota" } });
  assert.deepEqual(parseAdminSearch("invoices this month", "all", "2028-02-14"),
    { query: "", options: { intent: "invoice", dateFrom: "2028-02-01", dateTo: "2028-02-29" } });
});

test("compound searches preserve name words, exact pence and explicit dates while inferring short dates", () => {
  const parse = (q, scope = "all") => parseAdminSearch(q, scope, "2027-01-02");
  assert.deepEqual(parse("Receipts:  Juniper  £ 1,250.5  Coffee status: Applied 15 Dec"), {
    query: "Juniper Coffee",
    options: { intent: "payment", amountPence: 125050, status: "applied", dateFrom: "2026-12-15", dateTo: "2026-12-15" },
  });
  assert.deepEqual(parse("orders ready Coffee Shop from:31/12/2026 to: 5 January 2027 £0.01"), {
    query: "Coffee Shop",
    options: { intent: "order", amountPence: 1, status: "ready", dateFrom: "2026-12-31", dateTo: "2027-01-05" },
  });
  assert.deepEqual(parse("status:ready £75"), { query: "", options: { intent: "order", status: "ready", amountPence: 7500 } });
  assert.deepEqual(parse("Coffee Shop £0", "orders"), { query: "Coffee Shop", options: { intent: "order", amountPence: 0 } });
  assert.deepEqual(parse("£2.07 Coffee Shop"), { query: "Coffee Shop", options: { intent: "amount", amountPence: 207 } });
  assert.deepEqual(parse("on:2027-12-31"), {
    query: "", options: { intent: null, dateFrom: "2027-12-31", dateTo: "2027-12-31" },
  });
});

test("dashboard wording routes to the same filters as the shorthand", () => {
  const parse = q => parseAdminSearch(q, "all", "2026-12-16");
  for (const [words, shorthand] of [
    ["Overdue invoices Wren this month","invoices status:overdue Wren this month"],
    ["unapplied receipts £45","payments status:unapplied £45"],
    ["Orders to pack today","order status:to-pack today"],
    ["Ready orders £75","order status:ready £75"],
    ["Batches on hold Brazil","batch status:held Brazil"],
    ["Lots in stock","lot status:available"],
  ]) assert.deepEqual(parse(words),parse(shorthand));
  assert.equal(parse("rota last 30 days"), null);
  assert.equal(parse("Overdue invoices status:settled"), null);
});

test("people search ranks exact names and matches all partial words in any order with site and active account filters", async t => {
  const { sqlite, search } = await fixture(t);
  sqlite.exec(`
    INSERT INTO users (id,name,name_key,role,pin_hash,pin_salt,active,created_at,updated_at) VALUES
      ('alice','Alice Smith','alice smith','staff','','',1,1,1),
      ('alicia','Alicia Smithson','alicia smithson','manager','','',1,1,1),
      ('former','Alison Smith','alison smith','staff','','',0,1,1),
      ('smith','Smith','smith','staff','','',1,1,1);
    INSERT INTO rota_people(user_id,primary_site,sites,updated_at) VALUES
      ('alice','roastery','["cafe"]',1),('alicia','factory','invalid-json',1),('former','cafe','[]',1);
  `);
  const find = async (q, options = {}) => {
    const { results, unavailable } = await search(q, { scope: "people", source: "People", ...options });
    assert.deepEqual(unavailable, []);
    return results;
  };
  assert.deepEqual((await find("Smith")).map(hit => hit.id), ["smith", "alice", "alicia"]);
  assert.deepEqual((await find("smi ali")).map(hit => hit.id), ["alice", "alicia"]);
  assert.deepEqual((await find("smi ali", { site: "cafe" })).map(hit => hit.id), ["alice"]);
  assert.equal((await find("Alice Smith"))[0].route, "#people?person=alice");
  assert.equal((await find("factory"))[0].matchReason, "Assigned site");
  assert.deepEqual(await find("smith % unrelated"), []);
});

test("site filters only read records that carry assignments and match the café by its accented name", async t => {
  const { sqlite, queries, search } = await fixture(t);
  sqlite.exec(`
    INSERT INTO users (id,name,name_key,role,pin_hash,pin_salt,active,created_at,updated_at)
      VALUES ('pat','Pat','pat','staff','','',1,1,1);
    INSERT INTO rota_people(user_id,primary_site,sites,updated_at) VALUES ('pat','cafe','[]',1);
  `);
  const response = await search("Café", { site:"cafe" });
  assert.deepEqual(response.unavailable, []);
  assert.deepEqual(response.results.map(hit => hit.route), ["#settings/sites?site=cafe", "#people?person=pat"]);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /FROM users/);
  for (const scope of ["orders", "money", "customers"]) {
    assert.deepEqual(await search("coffee", { scope, site:"cafe" }), { results:[], unavailable:[] });
    assert.equal(queries.length, 0, scope);
  }
  await assert.rejects(search("coffee", {site:false}), /Choose a site/);
  assert.equal(queries.length, 0);
});

test("pasted labels narrow search before dispatch and preserve scope and source retry", async t => {
  const { sqlite, queries, search } = await fixture(t);
  const orderId = "WS-F0000000000000000000000000000001";
  sqlite.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,1)")
    .run(orderId, JSON.stringify({ preview: false, reference: "Purchase order" }));
  sqlite.exec(`
    INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid)
      VALUES (1,'10483','invoice-order','some-customer','request','{"totals":{"grossPence":125050}}',1,'fixture',0);
  `);
  const { results, unavailable } = await search("order: #" + orderId);
  assert.deepEqual(results.map(hit => [hit.kind, hit.id]), [["order", orderId]]);
  assert.deepEqual(unavailable, []);
  assert.ok(queries.every(({ sql }) => !sql.includes("wholesale_invoices") && !sql.includes("qb_payment_receipts")));
  const invoice = await search("invoice #10483");
  assert.deepEqual(invoice.results.map(hit => [hit.title, hit.route]), [["Invoice 10483", "#payment-hub/invoices?invoice=1"]]);
  assert.deepEqual(invoice.unavailable, []);
  assert.ok(queries.every(({ sql }) => sql.includes("wholesale_invoices")));
  assert.deepEqual(await search("invoice #10483", { scope: "orders" }), { results: [], unavailable: [] });
  assert.equal(queries.length, 0);
  assert.deepEqual(await search("invoice #10483", { source: "Payments" }), { results: [], unavailable: [] });
  assert.equal(queries.length, 0);
  await search("Payment #63811", { source: "Payments" });
  assert.ok(queries.some(({ params }) => params.includes("63811")));
  assert.ok(queries.every(({ sql }) => sql.includes("qb_payment_receipts") && !sql.includes("FROM users")));
});

test("exact sterling queries only dispatch money reads when figures can be shown", async t => {
  const { queries, search } = await fixture(t);
  for (const q of ["£", "£1,2.50", "£12.345", "£999999999999999999999"]) {
    assert.deepEqual(await search(q), { results: [], unavailable: [] });
    assert.equal(queries.length, 0);
  }
  assert.deepEqual(await search("£1,250.5", { hidden: true }), { results: [], unavailable: [] });
  assert.equal(queries.length, 0);
  assert.deepEqual(await search("£1,250.5", { scope: "orders" }), { results: [], unavailable: [] });
  assert.equal(queries.length, 0);
  const { unavailable } = await search("£1,250.5");
  assert.deepEqual(unavailable, []);
  assert.equal(queries.length, 2);
  assert.ok(queries.every(({ params }) => params.includes(125050)));
});

test("invalid, conflicting and hidden filters never fall back to broader searches", async t => {
  const { search, queries } = await fixture(t);
  for (const q of [
    "invoice £10 Juniper £12", "Juniper £1,00.50", "orders status:unknown", "orders status:",
    "Juniper status:open status:settled", "orders on:31/04/2027", "invoice from:wrong",
    "payments from:today from:yesterday", "orders to:today to:today", "invoice on:today yesterday",
    "Juniper from:2026-12-03 to:2026-12-01", "orders status:applied", "invoice status:ready",
  ]) {
    assert.deepEqual(await search(q), { results: [], unavailable: [] }, q);
    assert.equal(queries.length, 0, q);
  }
  for (const q of ["Juniper £0 Coffee", "payments applied Juniper £ 15 yesterday", "order £1,050.13 Coffee"]) {
    assert.deepEqual(await search(q, { hidden: true }), { results: [], unavailable: [] }, q);
    assert.equal(queries.length, 0, q);
  }
});

test("compound filters narrow reads before dispatch and return the interpreted calendar dates", async t => {
  const { search, queries } = await fixture(t);
  const dates = { from: "2026-12-15", to: "2026-12-15" };
  const q = "Juniper Coffee £348 15 Dec 2026";
  assert.deepEqual(await search(q), { results: [], unavailable: [], dates });
  assert.equal(queries.length, 2);
  assert.ok(queries.every(({ params }) => params.includes(34800)));
  for (const [status, table] of [["applied", "qb_payment_receipts"], ["open", "wholesale_invoices"]]) {
    assert.deepEqual(await search(q + " status:" + status), { results: [], unavailable: [], dates });
    assert.equal(queries.length, 1, status);
    assert.ok(queries[0].sql.includes(table), status);
    assert.ok(queries[0].params.includes(34800), status);
  }
  const { results } = await search("15/12/2026");
  assert.deepEqual(results.map(hit => hit.id), ["rota:2026-12-15"]);
  assert.equal(queries.length, 0);
  assert.deepEqual(await search("15/12/2026", { scope: "money" }), { results: [], unavailable: [], dates });
  assert.equal(queries.length, 2);
});

test("rota routes use the containing week for ISO and UK dates without other source reads for labelled dates", async t => {
  const { queries, search } = await fixture(t);
  for (const q of ["rota: 12/12/2026", "Rota 12.12.2026", "rota 12-12-2026", "rota 2026-12-12"]) {
    const { results, unavailable } = await search(q, { site: "cafe" });
    assert.deepEqual(unavailable, []);
    assert.deepEqual(results.map(hit => [hit.id, hit.route]), [["rota:2026-12-12", links.rota + "#week/2026-12-07"]]);
    assert.equal(queries.length, 0);
  }
  const { results } = await search("2/1/2027", { scope: "people" });
  assert.equal(results[0].route, links.rota + "#week/2026-12-28");
  assert.deepEqual(await search("rota 29/2/2027"), { results: [], unavailable: [] });
});

test("rota search accepts full and abbreviated UK month names for complete dates", async t => {
  const { queries, search } = await fixture(t);
  for (const [query, date, monday] of [
    ["rota 14 Dec 2026", "2026-12-14", "2026-12-14"],
    ["RoTa 14 dEcEmBeR 2026", "2026-12-14", "2026-12-14"],
    ["rota 2 Jan 2027", "2027-01-02", "2026-12-28"],
    ["rota 29 February 2028", "2028-02-29", "2028-02-28"],
    ["rota 10 Sept 2026", "2026-09-10", "2026-09-07"],
  ]) {
    const { results, unavailable } = await search(query);
    assert.deepEqual(unavailable, []);
    assert.deepEqual(results.map(hit => [hit.id, hit.route]), [["rota:" + date, links.rota + "#week/" + monday]], query);
    assert.equal(queries.length, 0);
  }
  for (const query of ["rota 31 April 2026", "rota 29 Feb 2027", "rota 14 Dec", "rota 14 Dec 26", "rota 14 Decem 2026", "rota Dec 14 2026"]) {
    assert.deepEqual(await search(query), { results: [], unavailable: [] }, query);
    assert.equal(queries.length, 0);
  }
});

test("reversed partial words find a diary section for the selected kitchen", async t => {
  const { search } = await fixture(t);
  const { results, unavailable } = await search("diary log temp", { scope: "people", source: "Operations", site: "cafe" });
  assert.deepEqual(unavailable, []);
  assert.deepEqual(results.map(hit => [hit.id, hit.route]), [["diary:templog", links.diary + "?site=cafe#templog"]]);
});

test("Accident book search only links to the selected kitchen's page and reads no entries", async t => {
  const { search, queries } = await fixture(t);
  const options = { scope: "people", source: "Operations", site: "cafe" };
  const { results, unavailable } = await search("accident book", options);
  assert.deepEqual(unavailable, []);
  assert.deepEqual(results.map(hit => [hit.id, hit.route]), [["diary:accidents", links.diary + "?site=cafe#accidents"]]);
  assert.deepEqual(await search("accident book", {...options, site:"office"}), {results:[], unavailable:[]});
  assert.equal(queries.length, 0);
});

test("total filters distinguish exact, inclusive and strict bounds to the penny", () => {
  const parse = q => parseAdminSearch(q, "all", "2026-12-31");
  for (const [q, expected] of [
    ["over £50", { minPence:5001 }], ["under £0.01", { maxPence:0 }],
    ["at least £0", { minPence:0 }], ["at most £1,000.59", { maxPence:100059 }],
    ["over £25 under £50", { minPence:2501, maxPence:4999 }],
    ["between £25 and £100", { minPence:2500, maxPence:10000 }],
    ["£25–£100", { minPence:2500, maxPence:10000 }],
    ["min:£25 max:£100", { minPence:2500, maxPence:10000 }],
  ]) assert.deepEqual(parse("overdue invoices Indigo " + q), {
    query:"Indigo", options:{intent:"invoice",status:"overdue",...expected}
  }, q);
  for (const q of ["£25 -", "£35 to", "£20 and £30", "under £0", "between £25", "£30-£29", "min:£30 max:£29",
    "£5 min:£5", "max:£20 under £21", "under £90071992547409.92", "£2.123–£4", "£5 £8"]) assert.equal(parse(q), null, q);
});

test("shift questions use the London day and separate assigned and open shifts", () => {
  const parse = q => parseAdminSearch(q, "all", "2026-12-31");
  assert.deepEqual(parse("Who’s working at the café tomorrow?"), {
    query:"at the café", options:{ intent:"shift", status:"assigned", dateFrom:"2027-01-01", dateTo:"2027-01-01" }
  });
  assert.deepEqual(parse("open shifts next week"), {
    query:"", options:{ intent:"shift", status:"open-shift", dateFrom:"2027-01-04", dateTo:"2027-01-10" }
  });
  assert.deepEqual(parse("draft shifts next month"), {
    query:"", options:{ intent:"shift", status:"draft", dateFrom:"2027-01-01", dateTo:"2027-01-31" }
  });
  assert.deepEqual(parse("shifts Rowan"), {
    query:"Rowan", options:{intent:"shift", dateFrom:"2026-12-28", dateTo:"2027-01-03"}
  });
});

test("only one valid source may expand and hidden totals cannot be queried or reflected", async t => {
  const { search,queries } = await fixture(t);
  for (const opts of [{expand:true},{expand:"true",source:"Payments"},{expand:true,scope:"people",source:"Invoices"}]) {
    await assert.rejects(search("Indigo",opts), err => err.status === 400);
    assert.equal(queries.length,0);
  }
  for (const q of ["Indigo over £250","£25–£50","min:25","at most £400"]) {
    assert.deepEqual(await search(q,{hidden:true,source:"Payments",expand:true,explain:true}),{results:[],unavailable:[]});
    assert.equal(queries.length,0);
  }
  const data = await search("overdue invoices Indigo over £250 15 Dec 2026",{explain:true});
  assert.deepEqual(data.criteria,{text:"Indigo",intent:"invoice",status:"overdue",minPence:25001});
  assert.deepEqual(data.dates,{from:"2026-12-15",to:"2026-12-15"});
  assert.equal((await search("under £0",{explain:true})).invalidFilters,true);
  assert.equal((await search("orders status:overdue",{explain:true})).incompatible,true);
  assert.equal(queries.length,0);
});

test("historic month, year and natural date limits do not consume ordinary invoice numbers", () => {
  const parse = q => parseAdminSearch(q, "all", "2026-12-16");
  assert.deepEqual(parse("payments for Juniper in February 2024"), {
    query:"Juniper", options:{intent:"payment",named:true,dateFrom:"2024-02-01",dateTo:"2024-02-29"}
  });
  assert.deepEqual(parse("orders for Wren in 2025"), {
    query:"Wren", options:{intent:"order",dateFrom:"2025-01-01",dateTo:"2025-12-31"}
  });
  assert.deepEqual(parse("invoices for Wren from 12 Jun 2024 to 1 Nov 2025"), {
    query:"Wren", options:{intent:"invoice",named:true,dateFrom:"2024-06-12",dateTo:"2025-11-01"}
  });
  assert.deepEqual(parse("invoice 2025"),{query:"2025",options:{intent:"invoice"}});
  for (const q of ["payments in 2025 in 2024", "invoices in Mar 2025 today", "orders during Abr 2025"]) assert.equal(parse(q),null);
});
