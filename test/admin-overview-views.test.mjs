import assert from "node:assert/strict";
import { build } from "esbuild";
import { test } from "node:test";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

test("Overview reuses only anonymous summaries and checks the current caller before returning a 304", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const read = (etag, cookie = fixture.cookie) => fixture.request(admin, "/api/admin/overview", "GET", undefined,
    cookie, etag ? { "if-none-match": etag } : {});
  const rows = async () => (await db.prepare("SELECT * FROM admin_overview_views ORDER BY part").all()).results;

  const first = await read();
  assert.equal(first.status, 200);
  const original = await first.json();
  const tag = first.headers.get("etag");
  assert.match(tag, /^W\/"ov-/);
  assert.match(first.headers.get("cache-control"), /no-store/);
  const initial = await rows();
  assert.deepEqual(initial.map(row => row.part), ["backup", "overview", "overviewTrade"]);
  assert.ok(initial.every(row => row.lease === null && row.data !== null));
  assert.doesNotMatch(JSON.stringify(initial), /Editor Reviewer|editor\.reviewer|cookie|timeOff|last_login|email|audit_log/);
  // Counting calls inside the Worker boundary catches D1 limits quietly triggering
  // the independent-source recovery path, even when the HTTP response is identical.
  const { outputFiles } = await build({ entryPoints: ["src/adminView.ts"], bundle: true,
    write: false, format: "esm", platform: "browser", target: "es2022", logLevel: "silent" });
  const { overview, warmOverview } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
  let overloaded = 0;
  const fail = async () => { throw new Error("D1_ERROR: overloaded"); };
  const unavailable = { DB: { prepare() {
    overloaded++;
    return { bind() { return this; }, all: fail, first: fail, run: fail };
  } } };
  await assert.rejects(overview(unavailable, { diary: "/", rota: "/rota" }, { name: "Reviewer" }), /overloaded/);
  assert.ok(overloaded <= 3, "no independent reads on database overload");
  let calls = 0;
  const counted = { DB: { prepare(sql) { calls++; return db.prepare(sql); } } };
  const warm = await overview(counted, { diary: "/", rota: "/rota" }, { name: "Editor Reviewer" });
  assert.equal(calls, 3, "plus the independent authentication query");
  assert.equal(warm.today, original.today);
  const unchanged = await read(tag);
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");
  assert.equal(unchanged.headers.get("etag"), tag);
  assert.ok(Number(unchanged.headers.get("x-strangers-as-of")) >= original.daily.asOf);
  assert.deepEqual(await rows(), initial, "warm reads do not write");
  assert.equal((await read(tag, "")).status, 401);

  // Fresh notices bypass persistence entirely.
  await db.prepare("INSERT INTO audit_log(at,kind,text) VALUES (?,'profile_changed','Private notice.')").bind(Date.now()).run();
  const updated = await read(tag);
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get("etag"), tag);
  assert.ok((await updated.json()).attention.some(a => a.title === "Private notice"));
  assert.deepEqual(await rows(), initial);

  // A provider update written without an HTTP route invalidates the trade summary alone.
  await db.prepare("INSERT INTO reporting_order_totals (status,day,orders,grams) VALUES ('New',?,4,3500)").bind(original.today).run();
  const next = await read();
  assert.equal((await next.json()).daily.orders.toPrepare, original.daily.orders.toPrepare + 4);
  const after = await rows();
  assert.deepEqual(after.slice(0, 2), initial.slice(0, 2));
  assert.notEqual(after[2].revision, initial[2].revision);

  await db.prepare(`INSERT INTO wholesale_royal_mail_reference_bookings
    (number,shipment_id,provider_id,booking_connection) VALUES ('TEST','fixture',1,'test')`).run();
  await read();
  const afterBooking = await rows();
  assert.deepEqual(afterBooking.slice(0, 2), after.slice(0, 2));
  assert.notEqual(afterBooking[2].revision, after[2].revision);

  const backup = await fixture.request(admin, "/api/admin/backups", "POST", {}, fixture.cookie);
  assert.equal(backup.status, 200);
  const made = await backup.json();
  const latest = await read(next.headers.get("etag"));
  assert.equal(latest.status, 200);
  assert.deepEqual((await latest.json()).stats.backup, { at: made.backup.at, count: 1 });

  // A stale holder cannot prevent recovery after its lease expires.
  await db.prepare("UPDATE admin_overview_views SET data=NULL,lease='lost',expires_at=0 WHERE part='overview'").run();
  await db.prepare("CREATE TABLE builds(part TEXT)").run();
  await db.prepare(`CREATE TRIGGER observe_build AFTER UPDATE OF data ON admin_overview_views
    WHEN NEW.data IS NOT NULL BEGIN INSERT INTO builds(part) VALUES (NEW.part); END`).run();
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => read()));
  assert.ok(concurrent.every(r => r.status === 200));
  assert.equal(new Set(concurrent.map(r => r.headers.get("etag"))).size, 1);
  const recovered = await rows();
  assert.ok(recovered.every(row => row.lease === null && row.data !== null));

  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM builds WHERE part='overview'").first("n"), 1);

  // Failed mutations roll back the projection revision with their source.
  await assert.rejects(db.batch([
    db.prepare("UPDATE reporting_order_totals SET orders=99"),
    db.prepare("INSERT INTO reporting_order_totals(status,day,orders,grams) VALUES ('New',?,4,3500)").bind(original.today),
  ]));
  assert.equal((await read(concurrent[0].headers.get("etag"))).status, 304);
  assert.deepEqual(await rows(), recovered);

  // Prewarming is advisory. Only a current tick just before a saved opening time can build.
  const setup = await fixture.request("https://staffstrangerscoffee.com", "/api/db/set", "POST",
    { path: "sites/cafe/settings/main", data: { opening: [], closing: [], units: [], closedDays: [] } }, fixture.cookie);
  assert.equal(setup.status, 200);
  await db.prepare(`INSERT INTO rota_sites(site,opens_at,closes_at) VALUES ('cafe','08:00','17:00')
    ON CONFLICT(site) DO UPDATE SET opens_at='08:00',closes_at='17:00'`).run();
  await db.prepare("DELETE FROM admin_overview_views").run();
  const beforeOpening = Date.parse("2026-07-14T06:55:00Z"); // 07:55 in London
  const earlier = beforeOpening - 3600000;
  assert.equal(await warmOverview({ DB: db }, earlier, () => earlier), false);
  assert.equal(await warmOverview({ DB: db }, beforeOpening, () => beforeOpening + 300000), false);
  assert.deepEqual(await rows(), []);
  assert.equal(await warmOverview({ DB: db }, beforeOpening, () => beforeOpening), true);
  assert.deepEqual((await rows()).map(row => row.part), ["overview", "overviewTrade"]);

  await db.prepare("UPDATE users SET active=0").run();
  assert.equal((await read(concurrent[0].headers.get("etag"))).status, 401);
});
