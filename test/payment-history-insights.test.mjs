import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export { paymentHistoryInsights } from './src/quickbooks/paymentHistoryInsights'; export { applySchema } from './src/schema';",
  },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { applySchema, paymentHistoryInsights } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const now = Date.parse("2026-12-12T12:00:00Z");

async function fixture(t) {
  t.mock.method(Date, "now", () => now);
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const statements = [];
  const DB = remoteDatabase("0".repeat(32), "00000000-0000-0000-0000-000000000000", "fixture", async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    statements.push(...batch);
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
  sqlite.exec(`
    UPDATE quickbooks_connections SET realm_id='101',generation='live',version=2,
      status='connected',country='GB',currency='GBP' WHERE environment='production';
    INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      VALUES ('production','101','live',2,'cdc',${now - 100000},${now});
    INSERT INTO wholesale_preview(kind,id,data,updated_at,version)
      VALUES ('customer','shop','{"business":"The Bakery"}',1,1),('customer','twin','{"business":"The Bakery"}',1,1);
    INSERT INTO qb_history_links VALUES('101','live','shop','21',1);
    INSERT INTO qb_internal_shop_customers VALUES('production','101','99','20',1);
  `);
  const insert = sqlite.prepare(`INSERT INTO qb_payment_receipts
    (environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,reference,txn_date,
     currency,total_pence,unapplied_pence,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES (?,?,?,?,?,?,'The Bakery','A private reference',?,?,?,?,?,?,?,0,?,?,?,'','')`);
  function receipt(id, day, amount, { payer="21", env="production", realm="101", gen="live", version=2,
    currency="GBP", status="applied", effect="cash", unapplied=0, reason="", at=now-1000 } = {}) {
    insert.run(env,realm,String(id),gen,version,payer,day,currency,amount,unapplied,effect,status,reason,at,at,at);
  }
  statements.length = 0;
  return { sqlite, receipt, statements, history: account => paymentHistoryInsights({ DB },account) };
}

test("all years count external cash once per receipt and measure gaps per payer and distinct day", async t => {
  const { sqlite, receipt, history } = await fixture(t);
  receipt(1,"2019-12-30",500);
  receipt(2,"2020-01-03",1000,{status:"available",unapplied:1000});
  receipt(3,"2020-01-03",250);
  receipt(4,"2020-01-10",300);
  receipt(5,"2020-01-01",490,{payer:"22"});
  receipt(6,"2020-01-02",510,{payer:"22"});
  receipt(7,"2020-01-03",500,{payer:"99"});
  receipt(8,"2020-01-03",500,{env:"sandbox"});
  receipt(9,"2020-01-03",500,{realm:"other"});
  receipt(10,"2020-01-03",500,{gen:"old"});
  receipt(11,"2020-01-03",500,{version:1});
  receipt(12,"2020-01-03",0,{effect:"credit"});
  receipt(13,"2020-01-03",0,{effect:"noncash",status:"recorded"});
  receipt(14,"2020-01-03",0,{effect:"reversal",status:"void"});
  receipt(15,"2020-01-03",0,{effect:"reversal",status:"deleted"});
  sqlite.exec(`INSERT INTO qb_payment_allocations VALUES
    ('production','101','1',1,0,'Invoice','1',200,0),('production','101','1',2,0,'Invoice','2',300,0)`);
  const all = await history(null);
  assert.deepEqual(all, {
    status:"complete",count:6,receivedPence:3050,from:"2019-12-30",to:"2020-01-10",lastDay:"2020-01-10",
    asOf:now,excludedCount:4,reviewCount:0,syncPending:false,gapCount:3,medianGapDays:4,
    years:[{year:2020,count:5,receivedPence:2550},{year:2019,count:1,receivedPence:500}],
  });
  const account = await history("shop");
  assert.equal(account.count,4);
  assert.equal(account.receivedPence,2050);
  assert.equal(account.gapCount,2);
  assert.equal(account.medianGapDays,5.5);
  assert.doesNotMatch(JSON.stringify(account),/The Bakery|private reference|remoteId|realm/);
});

test("current account ownership is required even for exact names, aliases and conflicting mappings", async t => {
  const { sqlite, receipt, history } = await fixture(t);
  assert.equal((await history("shop")).receivedPence,0);
  receipt(1,"2026-01-01",100);
  receipt(2,"2026-01-01",500,{payer:"22"});
  sqlite.exec("INSERT INTO qb_history_aliases VALUES('101','live','22','twin',1,'reviewed','The Bakery','',1,'fixture')");
  const unknown = await history("twin");
  assert.equal(unknown.status,"unconfirmed");
  assert.equal(unknown.receivedPence,null);
  assert.deepEqual(unknown.years,[]);
  assert.deepEqual(await history(""),unknown);
  sqlite.exec(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at)
    VALUES ('production','101','{"customerLinks":{"twin":"21"}}',1,1)`);
  assert.deepEqual(await history("shop"),unknown);
  assert.deepEqual(await history("twin"),unknown);
  assert.equal((await history(null)).receivedPence,600);
  sqlite.exec("DELETE FROM quickbooks_environment_mappings; UPDATE qb_history_links SET remote_id='99'");
  assert.deepEqual(await history("shop"),unknown);
  sqlite.exec("UPDATE quickbooks_connections SET status='disconnected' WHERE environment='production'");
  assert.equal(await history(null),null);
  assert.equal(await history("shop"),null);
});

test("internal or removed wholesale accounts cannot enter external cash through an accounting link", async t => {
  const { sqlite, receipt, history } = await fixture(t);
  receipt(1,"2026-01-01",100);
  receipt(2,"2026-01-01",500,{payer:"22"});
  for (const flag of ['"hidePrices":true','"deletedAt":100']) {
    sqlite.exec(`UPDATE wholesale_preview SET data='{${flag}}' WHERE kind='customer' AND id='shop'`);
    assert.equal((await history(null)).receivedPence,500);
    assert.equal((await history("shop")).receivedPence,null);
  }
});

test("review, pending updates, bad revisions, invalid dates and non-GBP receipts cannot inflate confirmed history", async t => {
  const { sqlite, receipt, history } = await fixture(t);
  receipt(1,"2026-01-01",100);
  receipt(2,"2026-01-02",200);
  receipt(3,"2026-01-02",300,{status:"review",reason:"Check this"});
  receipt(4,"2026-01-02",400,{currency:"EUR"});
  receipt(5,"2026-02-30",500);
  receipt(6,"2026-01-02",600);
  receipt(7,"2029-01-01",700);
  receipt(8,"2026-01-02",800,{unapplied:900});
  sqlite.exec(`UPDATE qb_payment_receipts SET sync_token=-1 WHERE payment_id='6';
    INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      VALUES ('receipt-update','production','101','Payment','2','delete',${now},${now})`);
  const scoped = await history("shop");
  assert.equal(scoped.status,"partial");
  assert.equal(scoped.syncPending,true);
  assert.equal(scoped.count,1);
  assert.equal(scoped.receivedPence,100);
  assert.equal(scoped.excludedCount,7);
  assert.equal(scoped.reviewCount,7);
  assert.equal(scoped.medianGapDays,null);
  assert.deepEqual(await history(null),scoped);
});

test("incomplete or stale sync withholds older rows and distinguishes uncertainty from zero", async t => {
  const { sqlite, receipt, history } = await fixture(t);
  sqlite.exec(`UPDATE qb_payment_sync SET covered_through=${now-60000};
    INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at,state)
      VALUES ('orphan','production','101','Payment','998','create',${now},${now},'review')`);
  assert.equal((await history(null)).receivedPence,null,"a missing receipt still under review cannot mean zero cash");
  sqlite.exec("UPDATE quickbooks_events SET event_at=1,created_at=1");
  assert.equal((await history(null)).receivedPence,null,"a checkpoint cannot resolve an older missing payment");
  receipt(998,"2025-01-02",200,{gen:"old"});
  assert.equal((await history(null)).receivedPence,null,"a previous connection cannot resolve a missing payment");
  sqlite.exec("UPDATE qb_payment_receipts SET connection_generation='live' WHERE payment_id='998'");
  assert.equal((await history(null)).status,"complete","a newer current read covers the old event");
  sqlite.exec("DELETE FROM qb_payment_receipts; DELETE FROM quickbooks_events; UPDATE qb_payment_sync SET last_error='API unavailable'");
  assert.equal((await history("shop")).receivedPence,null);
  sqlite.exec("UPDATE qb_payment_sync SET last_error=''");
  receipt(1,"2025-01-01",500,{at:now-86400000});
  sqlite.exec(`UPDATE qb_payment_sync SET scan_started_at=1,covered_through=${now-3600000}`);
  const stale = await history("shop");
  assert.equal(stale.status,"stale");
  assert.equal(stale.asOf,now-3600000);
  assert.equal(stale.receivedPence,null);
  assert.equal(stale.excludedCount,1);
  assert.deepEqual(stale.years,[]);
  receipt(2,"2026-01-01",1000);
  for (const update of ["phase='snapshot'","phase='cdc',connection_generation='other'","phase='cdc',connection_generation='live',connection_version=1"]) {
    sqlite.exec("UPDATE qb_payment_sync SET " + update);
    const partial = await history("shop");
    assert.equal(partial.status,"partial");
    assert.equal(partial.asOf,now-1000);
    assert.equal(partial.receivedPence,1000);
    assert.deepEqual(partial.years,[{year:2026,count:1,receivedPence:1000}]);
  }
  sqlite.exec("DELETE FROM qb_payment_sync; DELETE FROM qb_payment_receipts");
  assert.equal((await history(null)).receivedPence,null);
});

test("account reads use the receipt customer index and remain bounded as the company register grows", async t => {
  const { sqlite, receipt, history, statements } = await fixture(t);
  receipt(1,"2019-03-01",555);
  sqlite.exec("BEGIN");
  for (let id=100; id<12600; id++) receipt(id,"2020-01-01",100,{payer:"88"});
  sqlite.exec("COMMIT");
  assert.equal((await history("shop")).receivedPence,555);
  assert.equal(statements.length,2);
  const {sql,params} = statements[1];
  const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params);
  assert.ok(plan.some(row => row.detail.includes("qb_payment_receipts_customer") && row.detail.includes("customer_id=?")));
  const started = performance.now();
  const all = await history(null);
  t.diagnostic(`12,501 receipt aggregation completed in ${(performance.now()-started).toFixed(1)} ms in SQLite`);
  assert.equal(all.count,12501);
  assert.equal(all.receivedPence,1250555);
});
