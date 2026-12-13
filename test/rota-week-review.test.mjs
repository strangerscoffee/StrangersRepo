import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE, reviewedWeekWrite } from "./harness.mjs";

let server, admin, manager;
async function request(method, path, input, cookie = admin) {
  const r = await fetch(server.base + "/api/" + path, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(input ? { "content-type": "application/json" } : {}) },
    body: input && JSON.stringify(input),
  });
  return { status: r.status, body: await r.json(), cookie: r.headers.getSetCookie().find(c => /^sfbb_session=[\w-]/.test(c))?.split(";")[0] };
}
async function call(...args) {
  const r = await request(...args);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const shift = async (day, start, input) => (await call("POST", "rota/shifts", { site: "office", day, start, end: "16:00", ...input })).shift;
const weekView = week => call("GET", "rota/week?start=" + week);
const getReview = (action, data) => call("GET", "rota/week/" + action + "?" + new URLSearchParams(data));
const apply = (action, body, token) => request("POST", "rota/week/" + action, { ...body, token });

before(async () => {
  server = await startServer({ writeLimit: 2000 });
  const setup = await request("POST", "auth/setup", { name: "Review Admin", username: "review-admin", password: "local-test-password", code: SETUP_CODE });
  assert.equal(setup.status, 200);
  admin = setup.cookie;
  assert.ok(admin);
  await call("POST", "admin/users", { name: "Site Manager", username: "site-manager", role: "manager", password: "temporary-test-password" });
  manager = (await request("POST", "auth/change", { username: "site-manager", password: "temporary-test-password", newPassword: "local-manager-password" }, null)).cookie;
  assert.ok(manager);
});
after(() => server?.stop());

test("legacy approvals and stale source, target and operation tokens fail closed", async () => {
  const from = "2030-04-08", to = "2030-04-15", input = { from, to, replace: true };
  const original = await shift(from, "09:00");
  const target = await shift(to, "10:00");
  assert.equal((await apply("copy", input)).body.code, "review_required");
  assert.equal((await apply("publish", { week: to })).body.code, "review_required");
  assert.equal((await apply("clear", { week: to })).body.code, "review_required");
  let copy = await getReview("copy", { from, to });
  assert.equal(copy.removing[0].id, target.id);
  assert.equal(copy.incoming[0].start, "09:00");
  await call("PATCH", "rota/shifts/" + original.id, { ifUpdatedAt: original.updatedAt, note: "Latest handover" });
  assert.equal((await apply("copy", input, copy.token)).body.code, "review_changed");
  assert.equal((await apply("publish", { week: to }, copy.token)).body.code, "review_changed");
  assert.deepEqual((await weekView(to)).shifts.map(s => s.id), [target.id]);

  copy = await getReview("copy", { from, to });
  const claims = await Promise.all([apply("copy", input, copy.token), apply("copy", input, copy.token)]);
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await weekView(to)).shifts.map(s => [s.start, s.note]), [["09:00", "Latest handover"]]);

  const publish = await getReview("publish", { week: to });
  const late = await shift(to, "12:00");
  assert.equal((await apply("publish", { week: to }, publish.token)).body.code, "review_changed");
  assert.equal((await weekView(to)).published, false);
  const result = await reviewedWeekWrite(call, "rota/week/publish", { week: to });
  assert.equal(result.published, true);
  assert.ok((await weekView(to)).shifts.some(s => s.id === late.id && s.userId === null));
  const snapshots = await server.sqlAsync(`SELECT published_shifts FROM rota_weeks WHERE week = '${to}'`);
  assert.deepEqual(JSON.parse(snapshots[0].published_shifts).shifts.map(s => s.start), ["09:00", "12:00"]);
  assert.equal((await request("GET", "rota/week/clear?week=" + to)).status, 400);
});

test("clear removes reviewed future drafts, releases ordinary routine links and invalidates older preparation", async () => {
  const week = "2030-03-04", source = await shift("2030-02-25", "08:00");
  const owner = (await weekView(week)).people.find(p => p.name === "Review Admin");
  await call("PATCH", "rota/shifts/" + source.id, { ifUpdatedAt: source.updatedAt, userId: owner.id });
  const { routine } = await call("POST", "rota/routines", { sourceShiftId: source.id, startsOn: week, repeatEvery: 1 });
  const prepare = () => call("GET", "rota/week/prepare?start=" + week);
  const initial = await prepare();
  assert.equal(initial.slots[0].kind, "ready");
  assert.equal((await call("POST", "rota/week/prepare", { week, token: initial.token })).added, 1);

  // Imported legacy work may already carry actual times on a future date.
  const recorded = await shift("2030-03-05", "11:00");
  await server.sqlAsync(`UPDATE rota_shifts SET actual_start='11:05', actual_end='15:10', actual_break=0 WHERE id='${recorded.id}'`);
  await server.sqlAsync(`INSERT INTO rota_routine_occurrences (week,routine_id,shift_id) VALUES
    ('2030-02-25','${routine.id}','${recorded.id}'),
    ('${week}','already-removed','old-shift')`);
  const { token, removing } = await getReview("clear", { week });
  assert.equal(removing.length, 1);
  const generated = removing[0];
  assert.equal((await request("GET", "rota/week/clear?week=" + week, undefined, manager)).status, 403);
  assert.equal((await request("POST", "rota/week/clear", { week, token }, manager)).status, 403);
  const cleared = await apply("clear", { week }, token);
  assert.equal(cleared.body.cleared, 1);
  assert.deepEqual((await weekView(week)).shifts.map(s => s.id), [recorded.id]);
  assert.equal((await request("GET", "rota/week/clear?week=" + week)).status, 400);
  assert.equal((await request("POST", "rota/week/prepare", { week, token: initial.token })).status, 409);
  const keys = await server.sqlAsync("SELECT week, routine_id, shift_id FROM rota_routine_occurrences ORDER BY week, routine_id");
  assert.deepEqual(keys, [
    { week: "2030-02-25", routine_id: routine.id, shift_id: recorded.id },
    { week, routine_id: "already-removed", shift_id: "old-shift" },
  ]);
  const fresh = await prepare();
  assert.notEqual(fresh.token, initial.token);
  assert.equal((await call("POST", "rota/week/prepare", { week, token: fresh.token })).added, 1);
  const regenerated = (await weekView(week)).shifts.find(s => s.start === generated.start && s.id !== generated.id);
  assert.ok(regenerated);

  // Moving or adjusting an occurrence in its own week is a deliberate exception too.
  await server.sqlAsync(`UPDATE rota_routine_occurrences SET shift_id='${regenerated.id}'
    WHERE week='2030-02-25' AND routine_id='${routine.id}'`);
  await call("PATCH", "rota/shifts/" + regenerated.id, { start: "09:15", ifUpdatedAt: regenerated.updatedAt });
  const secondClear = await getReview("clear", { week });
  assert.equal((await apply("clear", { week }, secondClear.token)).body.cleared, 1);
  assert.deepEqual((await weekView(week)).shifts.map(s => s.id), [recorded.id]);
  const afterEdit = await prepare();
  assert.equal(afterEdit.slots.find(slot => slot.routineId === routine.id).kind, "kept");
  const preserved = await server.sqlAsync(`SELECT week, shift_id FROM rota_routine_occurrences WHERE routine_id='${routine.id}' ORDER BY week`);
  assert.deepEqual(preserved, [
    { week: "2030-02-25", shift_id: regenerated.id },
    { week, shift_id: regenerated.id },
  ]);

  const nextWeek = "2030-03-11";
  const next = await call("GET", "rota/week/prepare?start=" + nextWeek);
  await call("POST", "rota/week/prepare", { week: nextWeek, token: next.token });
  const noted = (await weekView(nextWeek)).shifts[0];
  await call("PATCH", "rota/shifts/" + noted.id, { note: "A deliberate handover", ifUpdatedAt: noted.updatedAt });
  const noteClear = await getReview("clear", { week: nextWeek });
  assert.equal((await apply("clear", { week: nextWeek }, noteClear.token)).body.cleared, 1);
  const afterNote = await call("GET", "rota/week/prepare?start=" + nextWeek);
  assert.equal(afterNote.slots.find(slot => slot.routineId === routine.id).kind, "kept");
});

test("an automatically opened routine remains a vacancy during a series edit and can be prepared again after Clear", async () => {
  const first = "2030-01-14", later = "2030-01-21";
  const owner = (await weekView(first)).people.find(p => p.name === "Review Admin");
  const source = await shift("2030-01-07", "09:00", { end: "11:00", userId: owner.id, job: "opens" });
  const { routine } = await call("POST", "rota/routines", { sourceShiftId: source.id, startsOn: first, repeatEvery: 1, endsOn: later });
  const getPlan = week => call("GET", "rota/week/prepare?start=" + week);
  const slot = review => review.slots.find(s => s.key === `${routine.id}:${review.week}`);
  const save = plan => call("POST", "rota/week/prepare", { week: plan.week, token: plan.token });
  await save(await getPlan(first));
  await shift(later, "09:00", { end: "10:00", userId: owner.id, job: "closes" });
  const laterPlan = await getPlan(later);
  assert.equal(slot(laterPlan).kind, "open");
  assert.match(slot(laterPlan).reason, /another shift/);
  assert.equal((await save(laterPlan)).open, 1);
  const vacancy = (await weekView(later)).shifts.find(s => s.job === "opens");
  assert.equal(vacancy.userId, null);

  const earlier = (await weekView(first)).shifts.find(s => s.job === "opens");
  const fields = { start: "09:15", routineScope: "future", ifUpdatedAt: earlier.updatedAt };
  const review = await call("POST", `rota/shifts/${earlier.id}/routine-review`, { ...fields, action: "edit" });
  assert.equal(review.additionalDrafts, 1);
  await call("PATCH", `rota/shifts/${earlier.id}`, { ...fields, routineToken: review.token });
  const retimed = (await weekView(later)).shifts.find(s => s.id === vacancy.id);
  assert.deepEqual([retimed.start, retimed.userId], ["09:15", null]);

  await reviewedWeekWrite(call, "rota/week/clear", { week: later });
  const afterClear = await getPlan(later);
  assert.deepEqual([slot(afterClear).kind, slot(afterClear).start], ["ready", "09:15"]);
  await save(afterClear);
  const regenerated = (await weekView(later)).shifts.find(s => s.job === "opens");
  assert.deepEqual([regenerated.start, regenerated.userId], ["09:15", owner.id]);
  await call("PATCH", "rota/shifts/" + regenerated.id, { ifUpdatedAt: regenerated.updatedAt, userId: null });
  await reviewedWeekWrite(call, "rota/week/clear", { week: later });
  assert.equal(slot(await getPlan(later)).skippedOccurrence, true);
});

test("a reviewed replacement that leaves the routine open can also be cleared and prepared again", async () => {
  const week = "2030-01-28";
  const owner = (await weekView(week)).people.find(p => p.name === "Review Admin");
  const source = await shift("2030-01-21", "09:00", { end: "11:00", userId: owner.id, job: "opens" });
  const { routine } = await call("POST", "rota/routines", { sourceShiftId: source.id, startsOn: week, repeatEvery: 1, endsOn: week });
  const prepare = key => call("GET", "rota/week/prepare?" + new URLSearchParams({ start: week, ...(key ? { replace: key } : {}) }));
  const slot = review => review.slots.find(s => s.routineId === routine.id);
  await call("POST", "rota/week/prepare", { week, token: (await prepare()).token });
  const [generated] = (await weekView(week)).shifts;
  await call("PATCH", "rota/shifts/" + generated.id, { ifUpdatedAt: generated.updatedAt, note: "Previous plan" });
  await shift(week, "09:00", { end: "10:00", userId: owner.id, job: "closes" });
  const { key } = slot(await prepare());
  const preview = await prepare(key);
  assert.deepEqual([slot(preview).kind, slot(preview).replacement.selected], ["open", true]);
  const applied = await call("POST", "rota/week/prepare", { week, token: preview.token, replacements: [key] });
  assert.deepEqual(applied, { week, added: 0, open: 1, replaced: 1 });
  const vacancy = (await weekView(week)).shifts.find(s => s.id === generated.id);
  assert.deepEqual([vacancy.userId, vacancy.note], [null, ""]);
  await reviewedWeekWrite(call, "rota/week/clear", { week });
  assert.equal(slot(await prepare()).kind, "ready");
});

test("a brief overlap with a different worker keeps both the existing shift and the planned routine", async () => {
  const week = "2030-02-25", day = "2030-02-27";
  const people = (await weekView(week)).people;
  const owner = people.find(p => p.name === "Review Admin"), coworker = people.find(p => p.name === "Site Manager");
  const source = await shift("2030-02-20", "12:00", { end: "14:00", userId: owner.id });
  const { routine } = await call("POST", "rota/routines", { sourceShiftId: source.id, startsOn: week, repeatEvery: 1, endsOn: day });
  const unrelated = await shift(day, "13:59", { userId: coworker.id });
  const getPlan = () => call("GET", "rota/week/prepare?start=" + week);
  const preview = await getPlan();
  const slot = preview.slots.find(s => s.routineId === routine.id);
  assert.deepEqual([slot.kind, slot.start, slot.end, slot.userId, slot.replacement], ["ready", "12:00", "14:00", owner.id, undefined]);
  assert.equal((await call("POST", "rota/week/prepare", { week, token: preview.token })).added, 1);
  const saved = (await weekView(week)).shifts.filter(s => s.day === day);
  assert.equal(saved.length, 2);
  assert.ok(saved.some(s => s.id === unrelated.id && s.start === "13:59" && s.userId === coworker.id));
  assert.ok(saved.some(s => s.start === "12:00" && s.end === "14:00" && s.userId === owner.id));
  assert.equal((await getPlan()).slots.find(s => s.routineId === routine.id).kind, "kept");
});

test("an identical reviewed copy keeps the routine attached to the replacement and Clear releases it", async () => {
  const from = "2030-02-04", to = "2030-02-11";
  const owner = (await weekView(to)).people.find(p => p.name === "Review Admin");
  const source = await shift(from, "09:00", { end: "11:00", userId: owner.id, job: "opens" });
  const { routine } = await call("POST", "rota/routines", { sourceShiftId: source.id, startsOn: to, repeatEvery: 1, endsOn: to });
  const prepare = () => call("GET", "rota/week/prepare?start=" + to);
  const slot = review => review.slots.find(s => s.routineId === routine.id);
  await call("POST", "rota/week/prepare", { week: to, token: (await prepare()).token });
  const [previous] = (await weekView(to)).shifts;
  const copied = await reviewedWeekWrite(call, "rota/week/copy", { from, to, replace: true });
  assert.deepEqual([copied.replaced, copied.copied, copied.shifts.length], [1, 1, 1]);
  const [replacement] = copied.shifts;
  assert.notEqual(replacement.id, previous.id);
  const attached = slot(await prepare());
  assert.deepEqual([attached.kind, attached.userId, attached.skippedOccurrence], ["kept", owner.id, undefined]);
  const links = await server.sqlAsync(`SELECT shift_id, override_kind FROM rota_routine_occurrences WHERE routine_id = '${routine.id}'`);
  assert.deepEqual(links, [{ shift_id: replacement.id, override_kind: null }]);
  await reviewedWeekWrite(call, "rota/week/clear", { week: to });
  assert.equal(slot(await prepare()).kind, "ready");
});

test("clear keeps today's and past shifts", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const day = (date, n) => new Date(Date.parse(date + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const offset = (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7;
  const week = day(today, -offset);
  const past = await shift(day(today, -1), "09:00");
  const current = await shift(today, "10:00");
  if (offset < 6) {
    const future = await shift(day(today, 1), "11:00");
    const clear = await getReview("clear", { week });
    assert.deepEqual(clear.removing.map(s => s.id), [future.id]);
    assert.equal((await apply("clear", { week }, clear.token)).body.cleared, 1);
  } else {
    assert.equal((await request("GET", "rota/week/clear?week=" + week)).status, 400);
  }
  assert.ok((await weekView(today)).shifts.some(s => s.id === current.id));
  assert.ok((await weekView(day(today, -1))).shifts.some(s => s.id === past.id));
});

test("publishing an open draft or revoking the reviewer supersedes an already open Clear review", async () => {
  const week = "2030-05-06";
  const original = await shift(week, "09:00");
  const clear = await getReview("clear", { week });
  await reviewedWeekWrite(call, "rota/week/publish", { week });
  assert.equal((await apply("clear", { week }, clear.token)).body.code, "review_changed");
  assert.equal((await weekView(week)).shifts[0].id, original.id);

  const second = "2030-05-13";
  const draft = await shift(second, "10:00");
  await call("POST", "admin/users", { name: "Second Reviewer", username: "second-reviewer", role: "admin", password: "temporary-test-password" });
  const reviewer = (await request("POST", "auth/change", {
    username: "second-reviewer", password: "temporary-test-password", newPassword: "reviewer-own-password",
  }, null)).cookie;
  assert.ok(reviewer);
  const review = await call("GET", "rota/week/clear?week=" + second, undefined, reviewer);
  assert.equal((await apply("clear", { week: second }, review.token)).body.code, "review_required");
  await server.sqlAsync("UPDATE users SET active = 0 WHERE username = 'second-reviewer'");
  assert.equal((await request("POST", "rota/week/clear", { week: second, token: review.token }, reviewer)).status, 401);
  assert.equal((await weekView(second)).shifts[0].id, draft.id);
});
