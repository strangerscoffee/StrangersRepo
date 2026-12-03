import assert from "node:assert/strict";
import { test } from "node:test";
import { admin, startEditorFixture, wholesale } from "./editor-integration-fixture.mjs";
import { accountA, accountB, historyDate, insightsRoot, seedAccountingInsights } from "./quickbooks-history-insights-fixture.mjs";

test("reviewed QuickBooks data supplies separate, owner-scoped accounting trends for complete calendar periods", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const { enable } = await seedAccountingInsights(db);
  const read = (suffix = "", host = admin, cookie = fixture.cookie) => fixture.request(host, insightsRoot + suffix, "GET", undefined, cookie);
  const get = async suffix => {
    const response = await read(suffix);
    assert.equal(response.status,200,await response.clone().text());
    assert.match(response.headers.get("cache-control"),/no-store/);
    return response.json();
  };
  const original = await get("");
  assert.equal(original.sources.siteOrders,1);
  assert.equal(original.sources.historyRows,1);
  assert.deepEqual(await get("/accounting"),{ accounting:null });
  assert.deepEqual(await get("/accounting/status"),{ available:false });
  await enable(true);
  assert.deepEqual(await get("/accounting/status"),{ available:true });
  assert.equal((await read("/accounting", wholesale, "")).ok,false);
  assert.equal((await read("/accounting", admin, "")).status,401);

  const { accounting: all } = await get("/accounting");
  assert.deepEqual([all.capturedAt,all.publishedAt],[historyDate.captured,historyDate.published]);
  assert.equal(all.period.year,2025,"the default is the latest complete reviewed calendar year");
  assert.deepEqual([all.period.documents,all.period.netPence,all.period.grossPence],[4,25000,30000]);
  assert.equal(all.prior.netPence,12000);
  assert.equal(all.changePence,13000);
  assert.deepEqual(all.period.months.map(month=>month.netPence),[20000,-3000,0,9000,0,0,0,0,0,0,0,-1000]);
  assert.ok(all.period.months.every(month=>month.coverage==="full"));
  assert.deepEqual(all.products.map(product=>[product.productId,product.pack,product.bags,product.grams,product.netPence]),
    [["campo","kilo",2.75,2750,17000]],"unmapped, generic and ambiguous QuickBooks items only count in financial totals");

  const { accounts, more } = await get("/accounting/accounts?q=twin");
  assert.equal(more,false);
  assert.deepEqual(accounts,[{id:accountA,name:"Twin Cafés"},{id:accountB,name:"Twin Cafés"}]);
  const { accounting:a } = await get("/accounting?account="+accountA);
  const { accounting:b } = await get("/accounting?account="+accountB);
  assert.deepEqual([a.account.id,a.period.netPence,a.products[0].bags],[accountA,17000,1.75]);
  assert.deepEqual([b.account.id,b.period.netPence,b.products[0].bags],[accountB,8000,1]);
  assert.equal((await read("/accounting?account=outbound-only")).status,404);
  assert.equal((await read("/accounting?year=2022")).status,400);
  const { accounting:next } = await get("/accounting?year=2026");
  assert.deepEqual([next.period.coverage,next.period.coveredTo,next.period.netPence,next.changePence],["partial","2026-03-12",5000,null]);
  assert.deepEqual(next.period.months.slice(0,4).map(m=>[m.coverage,m.netPence]),
    [["full",0],["full",0],["partial",5000],["missing",null]]);
  const { accounting:first } = await get("/accounting?year=2023");
  assert.equal(first.period.netPence,5500);
  assert.deepEqual([first.prior.coverage,first.prior.netPence,first.changePence],["missing",null,null]);
  assert.deepEqual(first.period.months.slice(0,3).map(m=>[m.coverage,m.netPence]),[["missing",null],["missing",null],["partial",5500]]);

  const after = await get("");
  assert.deepEqual(after.weekly,original.weekly);
  assert.deepEqual(after.forecast,original.forecast);
  assert.deepEqual(after.roast,original.roast);
  assert.deepEqual(after.sources,original.sources);
  await db.prepare("UPDATE quickbooks_environment_mappings SET version=version+1 WHERE environment='production'").run();
  assert.deepEqual(await get("/accounting"),{ accounting:null });
  assert.deepEqual(await get("/accounting/status"),{ available:false });
  await db.prepare("UPDATE quickbooks_environment_mappings SET version=version-1 WHERE environment='production'").run();
  await enable(false);
  assert.deepEqual(await get("/accounting/accounts"),{ accounting:null });
  assert.equal(await db.prepare("SELECT COUNT(*) FROM sales_history").first("COUNT(*)"),1);
});
