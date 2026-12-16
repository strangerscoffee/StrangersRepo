import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { startEditorFixture } from "./editor-integration-fixture.mjs";

test("a personal week matches the complete calculation without reading the team's private rows", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const { outputFiles } = await build({
    stdin: {
      contents: 'export * from "./src/rota/load.ts"; export * from "./src/rota/views.ts"; export { meRoutes } from "./src/rota/routes/me.ts";',
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
  });
  const { weekView, weekViewOf, loadCtx, weekRow, personHue, meRoutes } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
  const week = "2030-01-07";
  const env = { DB: db };
  await db.batch([
    db.prepare(`INSERT INTO users(id,name,name_key,role,active,created_at,pin_hash,pin_salt,updated_at) VALUES
      ('a','Former Staff','former staff','staff',0,1,'','',1),
      ('b','Alex Smith','alex smith','manager',1,1,'','',1),
      ('c','Alex Brown','alex brown','staff',1,1,'','',1)`),
    db.prepare("INSERT INTO rota_people(user_id,contract_max,updated_at) VALUES ('b',5,1)"),
    db.prepare(`INSERT INTO rota_weeks(week,published_at,published_shifts)
      VALUES ('2030-01-07',1,'PRIVATE_SNAPSHOT')`),
    db.prepare(`INSERT INTO rota_shifts(id,site,day,start,end,user_id,note,updated_by,updated_at) VALUES
      ('previous','office','2030-01-06','20:00','23:00','b','','',1),
      ('early','office','2030-01-07','05:00','13:00','b','own','','1'),
      ('overlap','office','2030-01-07','12:00','14:00','b','','',1),
      ('colleague','office','2030-01-07','08:00','13:00','c','PRIVATE_SHIFT','',1),
      ('vacancy','office','2030-01-07','09:00','17:00',NULL,'PRIVATE_VACANCY','',1)`),
    db.prepare("UPDATE rota_shifts SET actual_start='09:10',actual_end='16:15',adjust_note='PRIVATE_ADJUSTMENT' WHERE id='vacancy'"),
    db.prepare(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,status,created_at,reason) VALUES
      ('self','b','2030-01-07','2030-01-07','approved',1,'own leave'),
      ('other','c','2030-01-07','2030-01-07','approved',1,'PRIVATE_TIME_OFF')`),
  ]);
  const viewer = { id: "b", role: "manager", name: "Alex Smith" };
  const full = async user => weekViewOf(await loadCtx(env, week), await weekRow(env, week), user);
  const reads = [];
  const measured = { DB: { prepare: sql => db.prepare(sql), async batch(statements) {
    const results = await db.batch(statements);
    reads.push(results.map(r => r.results));
    return results;
  } } };
  const personal = await weekView(measured, week, viewer);
  assert.equal(reads.length, 1, "one D1 round trip per week after authentication");
  assert.doesNotMatch(JSON.stringify(reads), /PRIVATE_|Alex Brown/);
  assert.deepEqual(personal, await full(viewer));
  assert.equal(personal.people[0].hue, personHue(1), "creation order includes inactive accounts");
  assert.deepEqual(personal.shifts.map(s => s.id), ["early", "vacancy", "overlap"]);
  assert.equal(personal.shifts[1].adjusted, false);
  for (const kind of ["clash", "time_off", "rest", "overtime"]) {
    assert.ok(personal.problems.some(p => p.kind === kind && p.message.includes("Alex Smith")), kind);
  }
  const admin = await weekView(measured, week, { id: "admin", role: "admin" });
  assert.equal(reads.length, 2);
  assert.equal(admin.shifts.length, 4);
  assert.equal(admin.people.find(p => p.id === viewer.id).hue, personHue(1));
  const mine = async (route, user, params) => {
    const admin = user.role === "admin";
    const response = await meRoutes({ env: measured, user, route, q: key => params[key], m: "GET", mgr: admin, admin, links: {} });
    assert.equal(response.status, 200);
    return response.json();
  };
  const diary = await mine("today", viewer, { day: week, site: "office" });
  assert.equal(diary.shifts.length, 3);
  assert.equal(diary.shifts[0].name, "Alex Smith");
  assert.equal(diary.shifts[1].actualStart, null);
  assert.doesNotMatch(JSON.stringify(reads.at(-1)), /PRIVATE_|Alex Brown/);
  const personalShifts = await mine("mine", viewer, { from: week, to: week });
  assert.deepEqual(personalShifts.shifts.map(s => s.id), ["early", "overlap"]);
  assert.doesNotMatch(JSON.stringify(reads.at(-1)), /PRIVATE_|Alex Brown/);
  const profile = await mine("me", viewer, {});
  assert.equal(profile.contractMax, 5);
  assert.deepEqual(profile.approvers, ["Editor Reviewer"]);
  assert.equal(reads.length, 5, "Today, My shifts and profile each use a single batch with an empty inbox");
  await db.prepare("UPDATE rota_weeks SET published_at=NULL WHERE week=?").bind(week).run();
  const draft = await weekView(measured, week, viewer);
  assert.deepEqual(draft, await full(viewer));
  assert.deepEqual(draft.shifts, []);
  assert.doesNotMatch(JSON.stringify(reads.at(-1)), /PRIVATE_|vacancy|overlap/);
});
