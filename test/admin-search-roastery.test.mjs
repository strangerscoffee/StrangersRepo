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

async function roastery(t) {
  const { sqlite, queries, search } = await fixture(t);
  sqlite.exec(`
    INSERT INTO roasting_lots (id,coffee,title,code,supplier,grams,version) VALUES
      ('green-lot-brazil','brazil','Brazil Bom Jesus','Batch-01','Orchid Farm',1000,1),
      ('green-lot-kenyan','kenyan','Kenya Nyeri','Batch-01','Woodland Estate',0,1);
    INSERT INTO roasting_batches
      (id,code,lot_id,day,at,operator,note,green,roasted,released_at,released_by,released_day) VALUES
      ('batch-identifier-A','RH-261215-1234ABCD','green-lot-brazil','2026-12-15',1,'Alex','Secret note £300',2000,1500,NULL,NULL,NULL),
      ('batch-identifier-B','RH-261216-ABCDEFAB','green-lot-kenyan','2026-12-16',2,'Amelia','RH-261215-1234ABCD',2000,1500,3,'Sam','2026-12-17');
  `);
  const find = async (q, options) => {
    const { results, unavailable } = await search(q, { scope: "roastery", ...options });
    assert.deepEqual(unavailable, []);
    assert.ok(queries.length <= 1, "at most one statement per search");
    return results;
  };
  return { sqlite, queries, find };
}

test("Roastery search isolates exact codes, resolves ambiguous lot numbers and keeps private notes out", async t => {
  const { find, queries } = await roastery(t);
  const hits = await find("rh-261215-1234abcd");
  assert.deepEqual(hits.map(hit => hit.route), ["#roasting?batch=RH-261215-1234ABCD"]);
  assert.doesNotMatch(JSON.stringify(hits), /Secret|300/);
  assert.doesNotMatch(queries[0].sql, /json_each|note/);
  assert.deepEqual(await find("Secret note"), []);
  const acrossFields = await find("orch bom", { site: "roastery" });
  assert.deepEqual(acrossFields.map(hit => hit.kind), ["lot", "batch"]);
  assert.deepEqual((await find("lot Batch-01")).map(hit => hit.route).sort(),
    ["#roasting?lot=green-lot-brazil", "#roasting?lot=green-lot-kenyan"]);
  assert.deepEqual((await find("batch Alex orchid", { scope: "all" })).map(hit => hit.route), [hits[0].route]);
  for (const options of [{ site:"cafe" }, { hidden:true }, { scope:"people", source:"People", hidden:true }]) {
    assert.deepEqual(await find("batch Alex", options), []);
    assert.equal(queries.length, 0);
  }
});

test("Roastery filters use the production day, current hold and available stock with bounded output", async t => {
  const { find, sqlite } = await roastery(t);
  const ids = async q => (await find(q)).map(hit => hit.id);
  assert.deepEqual(await ids("batch held 15/12/2026"), ["batch-identifier-A"]);
  assert.deepEqual(await ids("batch released from:2026-12-16 to:2026-12-16"), ["batch-identifier-B"]);
  assert.deepEqual(await ids("batch released 17/12/2026"), []);
  assert.deepEqual(await ids("lot empty"), ["green-lot-kenyan"]);
  assert.deepEqual(await ids("lot available Orchid"), ["green-lot-brazil"]);
  assert.deepEqual(await ids("lot 16/12/2026"), []);
  assert.deepEqual(await ids("batch available"), []);
  sqlite.exec(`WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<30)
    INSERT INTO roasting_lots (id,coffee,title,code,supplier,grams,version)
      SELECT 'green-lot-sample-'||x,'brazil','Brazil','Extra-'||x,'Orchid Farm',1000,1 FROM seq`);
  assert.equal((await find("Orchid Farm")).length, 8);
});

test("Coffee results use the roast plan catalogue and never expose price or hidden fields", async t => {
  const { find, sqlite } = await roastery(t);
  const brazil = await find("coffee:brazil");
  assert.ok(brazil.some(hit => hit.route === "#roasting?coffee=brazil"));
  const [profile] = await find("coffee:hazelnut bom");
  assert.equal(profile.route, "#roasting?coffee=brazil");
  assert.match(profile.details[0].value, /hazelnut/i);
  sqlite.exec(`INSERT INTO wholesale_preview (kind,id,data,version,updated_at) VALUES
    ('catalogue','brazil','{"active":true,"prices":{"kilo":4700}}',1,1),
    ('catalogue','rocko','{"active":false}',1,1),
    ('catalogue','house','{"active":true,"product":{"id":"house","title":"Woodland Espresso","process":"Honey","origin":"Peru"}}',1,1),
    ('catalogue','test-roast','{"active":true,"product":{"id":"test-roast","title":"Cloud Forest","process":"Honey","origin":"Peru","price":4700}}',1,1);`);
  assert.deepEqual(await find("coffee:brazil"), brazil);
  assert.deepEqual(await find("coffee:rocko"), []);
  const results = await find("coffee:honey peru");
  assert.deepEqual(results.map(hit => hit.title), ["Cloud Forest", "Woodland Espresso"]);
  assert.doesNotMatch(JSON.stringify(results), /4700|price/);
  assert.deepEqual(await find("coffee:honey", { hidden: true }), []);
});
