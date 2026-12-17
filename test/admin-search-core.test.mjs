import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export { handleAdminSearch } from './src/adminSearch'; export { applySchema } from './src/schema';",
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { handleAdminSearch, applySchema } = await import(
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
