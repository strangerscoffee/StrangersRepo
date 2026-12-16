import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";
import { seedIntelligence } from "./insights-workspace-fixture.mjs";

let fixture, seed;
const trends = "/api/admin/crm/intelligence";
const health = "/api/admin/reliability";
const get = path => fixture.request(admin, path, "GET", undefined, fixture.cookie);
const read = async path => {
  const res = await get(path);
  if (!res.ok) assert.fail(res.status + " " + await res.text());
  assert.equal(res.headers.get("cache-control"), "no-store");
  return res.json();
};
before(async () => {
  fixture = await startEditorFixture();
  seed = await seedIntelligence(fixture);
});
after(async () => { await fixture?.stop(); });

test("both workspaces are private Admin GETs", async () => {
  const credentials = {username:"workspace.staff", name:"Workspace Staff",password:"local-staff-fixture",role:"staff"};
  const created = await fixture.request(admin,"/api/admin/users","POST",credentials,fixture.cookie);
  assert.ok(created.ok,await created.text());
  const staff = await fixture.request("https://staffstrangerscoffee.com","/api/auth/change","POST",{
    username:credentials.username,password:credentials.password,newPassword:"changed-staff-fixture",
  });
  assert.ok(staff.ok);
  const staffSession = staff.headers.getSetCookie().find(value=>/^sfbb_session=[\w-]+/.test(value))?.split(";")[0];
  assert.ok(staffSession);
  for (const path of [trends, health]) {
    assert.equal((await fixture.request(admin,path,"GET",undefined,staffSession)).status,403);
    assert.ok([401,403].includes((await fixture.request(admin,path)).status));
    assert.equal((await fixture.request("https://staffstrangerscoffee.com",path,"GET",undefined,fixture.cookie)).status,404);
    assert.ok([404,405].includes((await fixture.request(admin,path,"POST",{},fixture.cookie)).status));
  }
});

test("reliability uses saved evidence and omits report contents", async () => {
  const data = await read(health);
  assert.equal(data.schema,true);
  assert.equal(data.checks.backups.state,"unknown");
  assert.ok(data.checks.background.jobs.length);
  assert.ok(data.checks.receipts);
  assert.equal(data.incidents.total,1);
  assert.equal(data.incidents.reports[0].occurrences,3);
  assert.match(data.incidents.reports[0].code,/^E-/);
  assert.doesNotMatch(JSON.stringify(data),/private report|fixture-report|private@example/);
});

test("all orders count once across two periods even with multiple tasks and incomplete prices", async () => {
  const data = await read(trends);
  assert.deepEqual(data.counts,{all:7,risk:2,growing:1,steady:1,baseline:1,inactive:1,incomplete:1,tasks:1});
  const row = i => data.accounts.find(c => c.id === "wholesale:"+seed.ids[i]);
  assert.equal(row(0).orders,12);
  assert.equal(row(0).previous,120000);
  assert.equal(row(0).recent,96000);
  assert.equal(row(0).segment,"risk");
  assert.equal(row(0).weeks.length,12);
  assert.equal(row(0).weeks.at(-1),19500);
  assert.equal(row(0).tasks,2);
  assert.equal(row(0).nextDue,"2026-12-20");
  assert.equal(row(1).segment,"growing");
  assert.equal(row(3).recent,21150);
  assert.equal(row(4).recent,null);
  assert.equal(row(4).segment,"incomplete");
  assert.equal(row(6).recent,0);
  assert.equal(row(6).segment,"risk");
  assert.equal(data.sales.length,12);
  assert.deepEqual(data.sales.map(s => s.day),data.days.slice(0,-1));
  assert.equal(data.sales.reduce((sum,s)=>sum+s.orders,0),20);
  assert.equal(data.sales.reduce((sum,s)=>sum+s.missing,0),1);
  assert.equal(data.sales.reduce((sum,s)=>sum+s.pricedPence,0),408650);
  assert.doesNotMatch(JSON.stringify(data),/private@example|Obsolete|Review order schedule/);
});

test("filters, totals and pages cover the whole active directory", async () => {
  const search = await read(trends+"?q=harbOUR&segment=tasks");
  assert.equal(search.filtered,1);
  assert.equal(search.accounts[0].name,"Harbour Bridge Coffee");
  assert.deepEqual(search.sales.map(s=>s.pricedPence),search.accounts[0].weeks);
  for (const tail of ["?page=0","?segment=bad","?q="+"x".repeat(101)]) assert.equal((await get(trends+tail)).status,400);
  await seed.db.batch(Array.from({length:22},(_,i) => seed.profile("extra"+i,"Extra "+i)));
  const pages = await Promise.all([read(trends),read(trends+"?page=2")]);
  assert.deepEqual(pages.map(p => p.accounts.length),[25,4]);
  assert.deepEqual(pages[0].sales,pages[1].sales);
  assert.equal(new Set(pages.flatMap(p => p.accounts.map(a => a.id))).size,29);
  assert.equal((await read(trends+"?segment=risk")).filtered,2);
  assert.equal((await read(trends+"?q=NoResults")).accounts.length,0);
});

test("the actual twelve-week query uses a date range index instead of visiting old orders", async () => {
  const { outputFiles:[code] } = await build({entryPoints:[fileURLToPath(new URL("../src/crmIntelligence.ts",import.meta.url))],
    bundle:true,write:false,format:"esm",platform:"node"});
  const { customerIntelligence } = await import("data:text/javascript;base64,"+Buffer.from(code.contents).toString("base64"));
  let plan;
  const DB = {prepare(sql) {
    if (!sql.includes("WITH weekly AS")) return seed.db.prepare(sql);
    return {bind(...values) {
      plan = seed.db.prepare("EXPLAIN QUERY PLAN "+sql).bind(...values);
      return seed.db.prepare(sql).bind(...values);
    }};
  }};
  await customerIntelligence({DB},new URLSearchParams());
  const details = (await plan.all()).results.map(row=>row.detail);
  assert.ok(details.some(detail=>/SEARCH o USING (?:COVERING )?INDEX crm_order_facts_trends.*>.*</.test(detail)),details.join("\n"));
  assert.ok(!details.some(detail=>/SCAN wholesale_preview|SCAN crm_order_facts/.test(detail)),details.join("\n"));
});

test("wholesale trends never mix an inactive source or unpublished generation into the directory", async () => {
  const {db} = seed;
  try {
    await db.prepare("UPDATE crm_sources SET mode='preview' WHERE id='wholesale'").run();
    const hidden = await read(trends);
    assert.equal(hidden.ready,false);
    assert.equal(hidden.filtered,0);
    assert.deepEqual(hidden.accounts,[]);
    assert.deepEqual(hidden.sales,[]);
    await db.prepare("UPDATE crm_sources SET mode='live',error='fixture failure' WHERE id='wholesale'").run();
    const retained = await read(trends);
    assert.equal(retained.ready,true);
    assert.equal(retained.syncError,true);
    assert.doesNotMatch(JSON.stringify(retained),/fixture failure|Obsolete/);
  } finally {
    await db.prepare("UPDATE crm_sources SET mode='live',error=NULL WHERE id='wholesale'").run();
  }
});

test("switching off tasks or wholesale buying immediately restricts intelligence", async () => {
  const disable = id => seed.db.prepare("UPDATE crm_features SET enabled=0 WHERE id=?").bind(id).run();
  await disable("account.tasks");
  const data = await read(trends);
  assert.equal(data.counts.tasks,null);
  assert.ok(data.accounts.every(a => a.tasks===null && a.nextDue===null));
  assert.equal((await get(trends+"?segment=tasks")).status,409);
  await disable("sources.wholesale");
  assert.equal((await get(trends)).status,409);
});
