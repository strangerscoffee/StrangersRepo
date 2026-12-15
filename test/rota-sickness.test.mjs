// Self-certified sickness forms: staff report their own sickness (a day off, or going home early); the rota gets a
// private approved sick absence and the shift's hours change; only admins read the answers, the records and the
// Bradford Factor; removing a record puts the hours back.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN, ALEX, BETH, MGR;
const ids = {};
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const london = (offset = 0) => new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
async function person(name, role = "staff") {
  const u = (await call("POST", "/api/admin/users", { name, username: name.toLowerCase(), role, password: "temporary-password" })).body.user;
  ids[name] = u.id;
  return (await call("POST", "/api/auth/change", { username: name.toLowerCase(), password: "temporary-password", newPassword: name.toLowerCase() + "-own-password" }, null)).cookie;
}
async function shift(userId, day, start, end, breakMins = 30) {
  const r = await call("POST", "/api/rota/shifts", { site: "cafe", day, start, end, breakMins, job: "", userId });
  assert.equal(r.status, 200, r.text); return r.body.shift;
}
const shiftNow = async (id, day) => (await call("GET", `/api/rota/week?start=${day}`)).body;
const form = (extra = {}) => ({ requestKey: crypto.randomUUID(), kind: "off", from: london(), to: london(), category: "Cold or flu", details: "Temperature and a cough", vomiting: false, doctor: false, workAccident: false, declared: true, ...extra });

before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  // Cafe open every day, so shifts can go on any date.
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} } });
  ALEX = await person("Alex"); BETH = await person("Beth"); MGR = await person("Mona", "manager");
});
after(async () => { await srv?.stop(); });

test("a day off sick: the shift goes to 0 hours and the rota gets a private sick absence", async () => {
  const s = await shift(ids.Alex, london(), "08:00", "16:00");
  const preview = await call("GET", `/api/rota/sickness/preview?kind=off&from=${london()}&to=${london()}`, undefined, ALEX);
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(preview.body.changes.map((c) => [c.shiftId, c.hoursBefore, c.hoursAfter]), [[s.id, 7.5, 0]]);
  for (const bad of [{ declared: false }, { category: "Hangover" }, { details: "" }, { vomiting: "no" }, { to: london(-1) }, { from: london(-40), to: london(-40) }, { to: london(20) }])
    assert.equal((await call("POST", "/api/rota/sickness", form(bad), ALEX)).status, 400, JSON.stringify(bad));
  const body = form();
  const saved = await call("POST", "/api/rota/sickness", body, ALEX);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(Object.keys(saved.body).sort(), ["changes", "id", "saved"], "the employee gets nothing else back");
  assert.equal((await call("POST", "/api/rota/sickness", body, ALEX)).body.replayed, true, "a retry is the same form");
  assert.equal((await call("POST", "/api/rota/sickness", form(), ALEX)).status, 409, "no second form for the same day");
  const week = await call("GET", `/api/rota/week?start=${london()}`);
  const after = week.body.shifts.find((x) => x.id === s.id);
  assert.equal(after.hours, 0);
  assert.match(after.adjustNote, /Off sick \(self-certified\)/);
  const absence = srv.sql(`SELECT kind,status FROM rota_time_off WHERE user_id='${ids.Alex}'`);
  assert.match(JSON.stringify(absence), /"kind":"sick","status":"approved"/);
  // Colleagues never see sickness on the shared holiday calendar.
  const cal = await call("GET", `/api/rota/leave/calendar?from=${london(-1)}&to=${london(1)}`, undefined, BETH);
  assert.doesNotMatch(cal.text, /Alex|sick/i);
});

test("going home early: hours up to the time they left; later shifts that day go to 0", async () => {
  const day = london(-1);
  const a = await shift(ids.Beth, day, "08:00", "16:00", 30), b = await shift(ids.Beth, day, "17:00", "19:00", 0);
  const saved = await call("POST", "/api/rota/sickness", form({ kind: "early", from: day, leftAt: "11:00", category: "Stomach upset", vomiting: true }), BETH);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.body.changes.map((c) => [c.shiftId, c.hoursAfter]), [[a.id, 3], [b.id, 0]], "under 6 hours: no unpaid break");
  assert.equal((await call("POST", "/api/rota/sickness", form({ kind: "early", from: london(1), leftAt: "11:00" }), BETH)).status, 400, "not for a day still to come");
});

test("only admins read the forms and the Bradford Factor", async () => {
  for (const who of [ALEX, BETH, MGR]) assert.equal((await call("GET", "/api/rota/sickness", undefined, who)).status, 403);
  assert.equal((await call("GET", "/api/rota/sickness", undefined, null)).status, 401);
  assert.equal((await call("POST", "/api/rota/sickness", form({ userId: ids.Beth, from: london(-3), to: london(-3) }), ALEX)).status, 403, "staff report only their own sickness");
  const r = await call("GET", "/api/rota/sickness");
  assert.equal(r.status, 200, r.text);
  const alex = r.body.employees.find((e) => e.name === "Alex"), beth = r.body.employees.find((e) => e.name === "Beth");
  assert.deepEqual([alex.spells, alex.days, alex.score, alex.band.key], [1, 1, 1, "none"]);
  assert.deepEqual([beth.spells, beth.days, beth.score, beth.partDays], [0, 0, 0, 1], "going home early (a part day) doesn't count");
  const rec = r.body.records.find((x) => x.name === "Beth");
  assert.equal(rec.answers.vomiting, true);
  assert.equal(rec.answers.declaredBy, "Beth");
  assert.equal(r.body.bands.length, 5);
});

test("Bradford: spells are squared, so many short absences score high", async () => {
  // An admin records four more separate one-day spells for Alex over the year: 5 spells, 5 days → 125 (Stage 1).
  for (const d of [-60, -120, -180, -240]) {
    const saved = await call("POST", "/api/rota/sickness", form({ userId: ids.Alex, from: london(d), to: london(d) }));
    assert.equal(saved.status, 200, saved.text);
  }
  // A second day right after an existing one is the same spell.
  assert.equal((await call("POST", "/api/rota/sickness", form({ userId: ids.Alex, from: london(-59), to: london(-59) }))).status, 200);
  const alex = (await call("GET", "/api/rota/sickness")).body.employees.find((e) => e.name === "Alex");
  assert.deepEqual([alex.spells, alex.days, alex.score, alex.band.key, alex.band.label], [5, 6, 150, "stage1", "Stage 1"]);
  assert.match(alex.band.action, /written warning/);
});

test("Bradford counts every sickness absence (not only forms), flags what to check and lets an admin decide", async () => {
  // Sickness recorded in Holiday management (as imported from WhosOff): two days, then one more after a day's gap.
  const pol = (await call("GET", "/api/rota/leave/admin")).body;
  assert.equal((await call("PUT", "/api/rota/leave/settings", { enabled: true, yearStart: "04-01", bankHolidayPolicy: "included", limits: {}, ifVersion: pol.version })).status, 200);
  const rec = async (from, to = from, extra = {}) => {
    const r = await call("POST", "/api/rota/leave/requests", { userId: ids.Beth, kind: "sick", from, to, approved: true, requestKey: crypto.randomUUID(), reason: "Imported from WhosOff", ...extra });
    assert.equal(r.status, 200, r.text); return r.body;
  };
  await rec(london(-90), london(-89)); await rec(london(-87));
  // A half day: recorded, but not counted.
  await rec(london(-30), london(-30), { portion: 0.5, fromTime: "12:30", toTime: "17:00" });
  let r = (await call("GET", "/api/rota/sickness")).body;
  let beth = r.employees.find((e) => e.name === "Beth");
  assert.deepEqual([beth.spells, beth.days, beth.score, beth.partDays], [2, 3, 12, 2]);
  assert.ok(beth.nextDrop && beth.clearsOn, "says when it falls");
  const mine = r.absences.filter((a) => a.userId === ids.Beth);
  assert.deepEqual(mine.map((a) => [a.source, a.partial, a.counted]).sort(), [["Imported from WhosOff", false, true], ["Imported from WhosOff", false, true], ["Imported from WhosOff", true, false], ["Sickness form", true, false]].sort());
  // One day between the two absences: flagged as possibly one spell, not changed.
  const gap = r.review.find((f) => f.userId === ids.Beth && f.kind === "gap");
  assert.ok(gap, JSON.stringify(r.review));
  assert.match(gap.text, /One day between absences/);
  // Staff and managers can't change it; an admin marks it as one spell (version-checked), then leaves one out.
  const later = mine.find((a) => a.from === london(-87));
  for (const who of [BETH, MGR]) assert.equal((await call("PUT", `/api/rota/sickness/absence/${later.id}`, { excluded: null, continues: true, ifVersion: 0 }, who)).status, 403);
  assert.equal((await call("PUT", `/api/rota/sickness/absence/${later.id}`, { excluded: null, continues: true, ifVersion: 5 })).status, 409);
  assert.equal((await call("PUT", `/api/rota/sickness/absence/${later.id}`, { excluded: null, continues: true, ifVersion: 0 })).status, 200);
  r = (await call("GET", "/api/rota/sickness")).body;
  beth = r.employees.find((e) => e.name === "Beth");
  assert.deepEqual([beth.spells, beth.days, beth.score], [1, 3, 3]);
  assert.equal(r.review.some((f) => f.userId === ids.Beth && f.kind === "gap"), false);
  assert.equal((await call("PUT", `/api/rota/sickness/absence/${later.id}`, { excluded: "Pregnancy-related", continues: true, ifVersion: 1 })).status, 200);
  beth = (await call("GET", "/api/rota/sickness")).body.employees.find((e) => e.name === "Beth");
  assert.deepEqual([beth.spells, beth.days, beth.score, beth.leftOut], [1, 2, 2, 1]);
  // Every decision is logged with what it was before.
  const events = (await call("GET", `/api/rota/leave/events?userId=${ids.Beth}`)).body.events.filter((e) => e.action === "bradford_review");
  assert.equal(events.length, 2);
  assert.deepEqual(JSON.parse(events.find((e) => JSON.parse(e.data).after.excluded).data).before, { excluded: null, continues: true });
});

test("removing a record cancels the absence and puts the hours back", async () => {
  const r = await call("GET", "/api/rota/sickness");
  const rec = r.body.records.find((x) => x.name === "Alex" && x.from === london());
  assert.equal((await call("DELETE", `/api/rota/sickness/${rec.id}`, undefined, ALEX)).status, 403);
  assert.equal((await call("DELETE", `/api/rota/sickness/${rec.id}`)).status, 200);
  const week = await call("GET", `/api/rota/week?start=${london()}`);
  const s = week.body.shifts.find((x) => x.userId === ids.Alex && x.day === london());
  assert.equal(s.hours, 7.5);
  assert.equal(s.adjusted, false);
  assert.equal((await call("GET", "/api/rota/sickness")).body.records.some((x) => x.id === rec.id), false);
  assert.equal((await call("DELETE", `/api/rota/sickness/${rec.id}`)).status, 404);
});

test("sickness on the shift isn't a clash before publishing; sickness with the shift still as planned is", async () => {
  const day = london(-2);
  const s = await shift(ids.Alex, day, "08:00", "17:00");
  const saved = await call("POST", "/api/rota/sickness", form({ kind: "early", from: day, leftAt: "14:30", category: "Stomach upset" }), ALEX);
  assert.equal(saved.status, 200, saved.text);
  let week = (await call("GET", `/api/rota/week?start=${day}`)).body;
  assert.ok(!week.problems.some((p) => p.kind === "time_off" && p.shiftIds.includes(s.id)), JSON.stringify(week.problems));
  assert.match(week.shifts.find((x) => x.id === s.id).adjustNote, /^Went home sick at 14:30/);
  // Sickness recorded with the shift left as planned still has to be fixed (amend the hours).
  const day2 = london(-3);
  const t = await shift(ids.Beth, day2, "08:00", "17:00");
  srv.sql(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind) VALUES ('sick-admin','${ids.Beth}','${day2}','${day2}','','approved',${Date.now()},'sick')`);
  week = (await call("GET", `/api/rota/week?start=${day2}`)).body;
  const p = week.problems.find((x) => x.kind === "time_off" && x.shiftIds.includes(t.id));
  assert.ok(p, "still a must-fix");
  assert.match(p.message, /Beth is off sick on .* but still has the planned shift at Cafe: amend their hours/);
  // Amending the hours (didn't come in) settles it.
  assert.equal((await call("PUT", `/api/rota/shifts/${t.id}/actual`, { ifUpdatedAt: t.updatedAt, start: "08:00", end: "08:00", breakMins: 0, note: "Off sick" })).status, 200);
  week = (await call("GET", `/api/rota/week?start=${day2}`)).body;
  assert.ok(!week.problems.some((x) => x.kind === "time_off" && x.shiftIds.includes(t.id)));
  // Holiday is still a clash, amended or not.
  srv.sql(`UPDATE rota_time_off SET kind='annual' WHERE id='sick-admin'`);
  week = (await call("GET", `/api/rota/week?start=${day2}`)).body;
  assert.ok(week.problems.some((x) => x.kind === "time_off" && x.shiftIds.includes(t.id)));
});

// Telling admins (the owner's request, 15 Dec 2026): an Overview notice for each new form until dismissed, and a count
// of forms not yet seen beside Sickness in the menu, cleared by opening the Sickness page.
test("new forms show on the Overview until dismissed and count beside Sickness until opened", async () => {
  await call("GET", "/api/rota/sickness"); // the admin has seen everything so far
  assert.equal((await call("GET", "/api/admin/sickness/new")).body.count, 0);
  const sent = await call("POST", "/api/rota/sickness", form({ from: london(3), to: london(4) }), BETH);
  assert.equal(sent.status, 200, sent.text);
  assert.equal((await call("GET", "/api/admin/sickness/new")).body.count, 1);
  const notice = (await call("GET", "/api/admin/overview")).body.attention.find((a) => a.dismiss === `sickness:${sent.body.id}`);
  assert.ok(notice, "the Overview has a notice for the new form");
  assert.match(notice.title, /^Beth off sick .+ to /);
  assert.equal(notice.action.go, "sickness");
  assert.doesNotMatch(JSON.stringify(notice), /Cold or flu|Temperature/, "no answers in the notice");
  // Only admins.
  assert.equal((await call("GET", "/api/admin/sickness/new", undefined, MGR)).status, 403);
  assert.equal((await call("GET", "/api/admin/sickness/new", undefined, BETH)).status, 403);
  // Opening Sickness clears the count; the notice stays until dismissed.
  await call("GET", "/api/rota/sickness");
  assert.equal((await call("GET", "/api/admin/sickness/new")).body.count, 0);
  assert.ok((await call("GET", "/api/admin/overview")).body.attention.some((a) => a.dismiss === `sickness:${sent.body.id}`));
  assert.equal((await call("POST", "/api/admin/overview/dismiss", { key: `sickness:${sent.body.id}` })).status, 200);
  assert.ok(!(await call("GET", "/api/admin/overview")).body.attention.some((a) => a.dismiss === `sickness:${sent.body.id}`));
  // A form an admin records themselves isn't "new" to them.
  await call("POST", "/api/rota/sickness", form({ userId: ids.Alex, from: london(5), to: london(5) }));
  assert.equal((await call("GET", "/api/admin/sickness/new")).body.count, 0);
});
