import assert from "node:assert/strict";
import { test } from "node:test";
import { admin, startEditorFixture } from "./editor-integration-fixture.mjs";

test("Admin prevents racing Site setup overwrites and surfaces a missing first backup after grace", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const diary = "https://staffstrangerscoffee.com";
  const request = (host, path, method = "GET", body) => fixture.request(host, path, method, body, fixture.cookie);
  for (const [path, name] of [["settings/main", "Roastery fridge"], ["sites/cafe/settings/main", "Cafe fridge"]]) {
    const seeded = await request(diary, "/api/db/set", "POST", { path,
      data: { units: [{ id: "fixture", name, kind: "fridge" }], opening: [], closing: [], weekly: [], closedDays: [] } });
    assert.equal(seeded.status, 200);
  }
  const copies = await Promise.all(["roastery", "cafe"].map(from =>
    request(admin, "/api/admin/sites/asg/copy-setup", "POST", { from })));
  assert.deepEqual(copies.map(result => result.status).sort(), [200, 409]);
  assert.match((await copies.find(result => result.status === 409).json()).message, /already set up/);
  const target = await request(diary, "/api/db/get", "POST", { path: "sites/asg/settings/main" });
  assert.equal(target.status, 200);
  assert.equal((await target.json()).data.units[0].name, copies[0].status === 200 ? "Roastery fridge" : "Cafe fridge");

  const fresh = await request(admin, "/api/admin/overview");
  assert.equal(fresh.status, 200);
  const first = await fresh.json();
  assert.equal(first.stats.backup, null, "fixture has no successful backups");
  const missing = "No completed backup recorded";
  assert.ok(!first.daily.alerts.some(alert => alert.title === missing));
  const db = await fixture.runtime.getD1Database("DB");
  await db.prepare("UPDATE users SET created_at = ?").bind(Date.now() - 37 * 3600000).run();
  const older = await request(admin, "/api/admin/overview");
  assert.equal(older.status, 200);
  assert.ok((await older.json()).daily.alerts.some(alert => alert.title === missing && alert.action.id === "data"));
});
