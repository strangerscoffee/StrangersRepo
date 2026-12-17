import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { startEditorFixture } from "./editor-integration-fixture.mjs";
import { accountA, accountB, historyDate, seedAccountingInsights } from "./quickbooks-history-insights-fixture.mjs";

let fixture, db, read, enable;
before(async () => {
  const { outputFiles: [bundle] } = await build({
    entryPoints: [fileURLToPath(new URL("../src/quickbooks/coffeeHistoryInsights.ts",import.meta.url))],
    bundle:true, write:false, format:"esm", platform:"node",
  });
  const module = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));
  fixture = await startEditorFixture();
  db = await fixture.runtime.getD1Database("DB");
  ({ enable } = await seedAccountingInsights(db));
  read = (account=null, year, DB=db) => module.coffeeHistoryInsights({DB},account,year);
  await enable(true);
});
after(async () => { await fixture?.stop(); });

test("positive reviewed purchases use exact production product and pack IDs across all available dates", async () => {
  const data = await read();
  assert.deepEqual([data.from,data.to,data.publishedAt],["2023-03-15","2026-03-12",historyDate.published]);
  assert.deepEqual([data.documents,data.mappedDocuments,data.unmappedDocuments,data.adjustments],[5,5,1,2]);
  assert.equal(data.partialDocuments,1);
  assert.deepEqual([data.grams,data.bags,data.netPence,data.productCount],[6000,6,42500,1]);
  assert.deepEqual(data.products,[{
    productId:"campo",name:"Colombia Campo Santo Washed",documents:5,bags:6,grams:6000,netPence:42500,lastDay:"2026-03-12",
  }]);
  assert.deepEqual(data.years.map(y => [y.year,y.grams,y.netPence,y.documents]),[
    [2023,1000,5500,1],[2024,1000,12000,1],[2025,3000,20000,2],[2026,1000,5000,1],
  ]);
  assert.doesNotMatch(JSON.stringify(data),/Twin Cafés|history-account|QB-10|csv-line/);
});

test("same-name accounts stay distinct and calendar years are clipped to the reviewed period", async () => {
  const a = await read(accountA,2025), b = await read(accountB,2025);
  assert.deepEqual([a.from,a.to,a.grams,a.netPence,a.adjustments,a.unmappedDocuments],["2025-01-01","2025-12-31",2000,11000,1,1]);
  assert.deepEqual([b.grams,b.netPence,b.adjustments,b.unmappedDocuments],[1000,9000,1,0]);
  assert.equal((await read(accountA,2023)).from,"2023-03-15");
  assert.equal((await read(accountA,2026)).to,"2026-03-12");
  assert.equal((await read("outbound-only")).documents,0);
  assert.equal(await read(accountA,2027),null);
  assert.equal(await read(accountA,2025.5),null);
  assert.equal(await read(""),null);
});

test("invalid pack quantities cannot count and unreadable sibling lines cannot appear complete", async () => {
  const replace = lines => db.prepare("UPDATE qb_history_docs SET lines=? WHERE kind='Invoice' AND remote_id='101'")
    .bind(JSON.stringify(lines)).run();
  const valid = {item:"10",qty:1,net:12000};
  try {
    for (const qty of [1e-10,0.1234567,1000000000,"1",true]) {
      await replace([{...valid,qty}]);
      const row = await read(accountA,2024);
      assert.deepEqual([row.mappedDocuments,row.unmappedDocuments,row.grams,row.netPence],[0,1,0,0]);
    }
    await replace([valid,{item:"10",qty:1,net:false}]);
    const result = await read(accountA,2024);
    assert.deepEqual([result.partialDocuments,result.grams,result.netPence],[1,1000,12000]);
  } finally {
    await replace([valid]);
  }
});

test("both a confirmed internal QuickBooks customer and an internal wholesale business are excluded", async () => {
  try {
    await db.prepare("INSERT INTO qb_internal_shop_customers VALUES('production','701','51','test',1)").run();
    const onlyB = await read();
    assert.deepEqual([onlyB.documents,onlyB.grams,onlyB.adjustments],[1,1000,1]);
    await db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.hidePrices',1) WHERE kind='customer' AND id=?").bind(accountB).run();
    const noExternal = await read();
    assert.deepEqual([noExternal.documents,noExternal.products,noExternal.years,noExternal.adjustments],[0,[],[],0]);
  } finally {
    await db.prepare("DELETE FROM qb_internal_shop_customers WHERE source_payment_id='test'").run();
    await db.prepare("UPDATE wholesale_preview SET data=json_remove(data,'$.hidePrices') WHERE kind='customer' AND id=?").bind(accountB).run();
  }
});

test("a disabled publication or changed live connection cannot leak a stale summary", async () => {
  try {
    await enable(false);
    assert.equal(await read(),null);
    await enable(true);
    const change = {prepare(sql) {
      if (!sql.includes("FROM routed") && !sql.includes("JOIN routed")) return db.prepare(sql);
      return { bind(...args) { return {async first() {
        await enable(false);
        return db.prepare(sql).bind(...args).first();
      }}; }};
    }};
    assert.equal(await read(null,undefined,change),null);
    await enable(true);
    await db.prepare("UPDATE quickbooks_connections SET version=4 WHERE environment='production'").run();
    assert.equal(await read(),null);
  } finally {
    await db.prepare("UPDATE quickbooks_connections SET version=3 WHERE environment='production'").run();
    await enable(true);
  }
});

test("the scoped query uses the reviewed owner and document indexes and returns one aggregate row", async () => {
  let plan;
  const DB = {prepare(sql) {
    if (!sql.includes("JOIN routed")) return db.prepare(sql);
    return {bind(...args) {
      plan = db.prepare("EXPLAIN QUERY PLAN "+sql).bind(...args);
      return db.prepare(sql).bind(...args);
    }};
  }};
  await read(accountA,2025,DB);
  const details = (await plan.all()).results.map(row=>row.detail);
  assert.ok(details.some(s=>/SEARCH assigned USING (COVERING )?INDEX qb_history_reviewed_owner .*approved_owner=.*day>.*day</.test(s)));
  assert.ok(!details.some(s=>/^(SCAN assigned|SCAN d)$/.test(s)));
  assert.ok(details.some(s=>/SEARCH d USING .*\(run_id=\? AND kind=\? AND remote_id=\?\)/.test(s)));
});

test("top coffees are capped without truncating bag, weight, document or year totals", async () => {
  const lines = [];
  const statements = [];
  for (let n=1; n<=21; n++) {
    const product = "lot-"+n, item = String(800+n);
    const number = 100+n;
    statements.push(
      db.prepare("INSERT INTO wholesale_product_numbers VALUES(?,?,0)").bind(product,number),
      db.prepare(`INSERT INTO quickbooks_product_items(environment,realm_id,product_key,item_id,name,sku,created_at)
        VALUES('production','701',?,?,?,?,0)`).bind(product+":half",item,product,"SC"+number+"-500G"),
      db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('catalogue',?,?,1,0)")
        .bind(product,JSON.stringify({product:{id:product,title:"Coffee "+n}})),
    );
    lines.push({item,qty:n,net:n*100});
  }
  lines.push({item:"821",qty:0.5,net:50},{item:"",qty:0,net:-10},{item:"15",qty:1,net:500});
  const total = lines.reduce((sum,line)=>sum+line.net,0);
  statements.push(db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines,approved_owner)
    VALUES('insights-history-run','Invoice','440','2025-08-03','52','QB-440',?,?,0,'',?,?)`).bind(total,total,JSON.stringify(lines),accountB));
  await db.batch(statements);
  const result = await read(accountB,2025);
  assert.equal(result.productCount,22);
  assert.equal(result.products.length,20);
  assert.deepEqual(result.products[0], {
    productId:"lot-21",name:"Coffee 21",grams:10750,bags:21.5,documents:1,netPence:2150,lastDay:"2025-08-03",
  });
  assert.deepEqual([result.documents,result.mappedDocuments,result.unmappedDocuments],[2,2,0]);
  assert.deepEqual([result.grams,result.bags,result.netPence],[116750,232.5,32150]);
  assert.equal(result.years[0].grams,result.grams);
});
