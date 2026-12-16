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
  // Fail on any individual query beyond the single transaction.
  const prepared = new WeakMap();
  const measure = stmt => {
    const handle = { bind: (...args) => measure(stmt.bind(...args)) };
    prepared.set(handle, stmt);
    return handle;
  };
  const measured = { DB: { prepare: sql => measure(db.prepare(sql)), async batch(statements) {
    const results = await db.batch(statements.map(statement => prepared.get(statement)));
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
  const now = Date.now();
  await db.prepare(`INSERT INTO rota_requests(id,kind,shift_id,from_user,to_user,taker,message,status,created_at,decided_by) VALUES
    ('own','cover','early','b','c',NULL,'Own message','open',?1,NULL),
    ('targeted','cover','colleague','c','b',NULL,'PRIVATE_MESSAGE','open',?1+1,'c'),
    ('available','claim','vacancy','b',NULL,'b','','open',?1+2,NULL),
    ('removed','claim','deleted','b',NULL,'b','','cancelled',?1+3,'b'),
    ('PRIVATE_REQUEST','cover','colleague','c',NULL,NULL,'PRIVATE_MESSAGE','open',?1+4,NULL)`).bind(now).run();
  const { requests } = await mine("me", viewer, {});
  assert.equal(reads.length, 6, "a populated inbox uses the same single round trip");
  assert.equal(reads.at(-1).length, 3, "profile, absences and requests with their visible details");
  assert.doesNotMatch(JSON.stringify(reads.at(-1)), /PRIVATE_|Alex Brown|colleague/);
  assert.deepEqual(requests.map(r => r.id), ["removed", "available", "targeted", "own"]);
  const [removed, available, targeted, own] = requests;
  assert.equal(removed.shift, null);
  assert.equal(removed.decidedByName, viewer.name);
  assert.equal(available.shift.note, "");
  assert.equal(available.shift.adjusted, false);
  assert.equal(available.takerName, viewer.name);
  assert.equal(targeted.shift, null);
  assert.equal(targeted.message, "");
  assert.equal(targeted.fromName, null);
  assert.equal(targeted.decidedByName, null);
  assert.equal(targeted.toName, viewer.name);
  assert.equal(own.shift.note, "own");
  assert.equal(own.toUser, null);
  assert.equal(own.message, "Own message");
  await db.prepare("UPDATE rota_weeks SET published_at=NULL WHERE week=?").bind(week).run();
  const unpublished = await mine("me", viewer, {});
  assert.equal(unpublished.requests.length, 4);
  assert.ok(unpublished.requests.every(r => r.shift === null));
  assert.doesNotMatch(JSON.stringify(reads.at(-1)), /PRIVATE_|vacancy|early|colleague/);
  const draft = await weekView(measured, week, viewer);
  assert.deepEqual(draft, await full(viewer));
  assert.deepEqual(draft.shifts, []);
  assert.doesNotMatch(JSON.stringify(reads.at(-1)), /PRIVATE_|vacancy|overlap/);

  // A full history page must not turn into multiple IN lists at D1's
  // parameter boundary, including when the original shifts are gone.
  await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<102)
    INSERT INTO rota_requests(id,kind,shift_id,from_user,status,created_at)
    SELECT 'archive-'||i,'claim','gone-'||i,'b','cancelled',?1+i FROM n`).bind(now + 1000).run();
  const history = await mine("me", viewer, {});
  assert.equal(history.requests.length, 100);
  assert.equal(history.requests[0].id, "archive-102");
  assert.equal(history.requests.at(-1).id, "archive-3");
  assert.ok(history.requests.every(r => r.shift === null && r.fromName === viewer.name));
  assert.equal(reads.at(-1).length, 3);
});

test("shared shift times keep London clock changes, site closures and dated contract limits distinct", async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: 'export { markOvertime } from "./src/rota/shift.ts"; export { computeProblems } from "./src/rota/problems.ts";',
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
  });
  const { computeProblems, markOvertime } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
  const days = Array.from({ length: 7 }, (_, i) => "2027-03-" + (22 + i));
  const people = new Map(["a", "b"].map(id => [id, { id, name: id, contractMax: null, sites: [], pattern: {} }]));
  const sites = new Map(["cafe", "office"].map(id => [id, { id, name: id, inUse: true, closedDays: [], dayHours: {} }]));
  const shifts = [...people.keys()].flatMap(userId => days.slice(4).map(day => ({
    id: userId + day, day, userId, site: userId === "a" ? "cafe" : "office", start: "06:00", end: "19:00", breakMins: 30,
  })));
  const ctx = { days, shifts, people, sites, timeOff: [], closures: new Map([["cafe", { [days[5]]: "Repairs" }]]) };
  const problems = computeProblems(ctx);
  assert.deepEqual(problems.filter(p => p.kind === "rest").map(p => p.day), [days[6], days[6]]);
  assert.deepEqual(problems.filter(p => p.kind === "closed").map(p => p.site), ["cafe"]);
  ctx.closures.clear();
  assert.equal(computeProblems(ctx).some(p => p.kind === "closed"), false);

  const next = { ...shifts[0], id: "next", day: "2027-03-29" };
  const unordered = [next, ...shifts].reverse();
  markOvertime(unordered, people, (id, week) => id === "a" && week === days[0] ? 25 : null);
  assert.deepEqual(shifts.map(s => s.overtime), [0, 0, 12.5, 0, 0, 0]);
  assert.equal(next.overtime, 0);
  assert.equal(markOvertime(unordered, people).size, 0);
  assert.ok(unordered.every(s => s.overtime === 0));
});
