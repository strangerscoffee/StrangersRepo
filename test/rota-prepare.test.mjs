import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { reviewedWeekWrite } from "./harness.mjs";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

let fixture;
before(async () => { fixture = await startPrepareFixture(); });
after(async () => { await fixture?.srv.stop(); });

test("staff and site managers cannot preview or apply a draft or manage other employees' routines", async () => {
  const { request, people, routines, week } = fixture;
  for (const [session, status] of [[people.beth.session, 403], [people.manager.session, 403], [null, 401]]) {
    for (const [method, path, body] of [
      ["GET", "rota/week/prepare?start=" + week],
      ["POST", "rota/week/prepare", { week, token: "test-token" }],
      ["GET", "rota/routines?week=" + week],
      ["POST", "rota/routines", { startsOn: week }],
      ["PATCH", "rota/routines/" + routines.monday.id, { enabled: false, ifVersion: 1 }],
      ["POST", "rota/week/publish", { week }],
    ]) {
      assert.equal((await request(method, path, body, session)).status, status, `${method} ${path}`);
    }
  }
});

test("routine suggestions carry published evidence and only act after approval within their cadence and end date", async () => {
  const { call, request, prepare, week, history, source, people } = fixture;
  const first = addDays(week, 7);
  const end = addDays(first, 19);
  const { suggestions } = await call("GET", "rota/routines?week=" + week);
  const suggestion = suggestions.find(row => row.userId === people.taylor.id && row.day === 5 && row.site === "cafe");
  assert.ok(suggestion, JSON.stringify(suggestions));
  assert.deepEqual([suggestion.evidenceCount, suggestion.comparableCount], [5, 6]);
  assert.deepEqual([...suggestion.evidenceDates].sort(), history.slice(1).map(start => addDays(start, 5)));
  assert.equal(suggestion.sourceShiftId, source.saturday.id);
  assert.ok(!(await prepare(first)).slots.some(slot => slot.site === "cafe" && slot.day === addDays(first, 5)));

  const proposal = { sourceShiftId: suggestion.sourceShiftId, ifSourceUpdatedAt: suggestion.sourceUpdatedAt, startsOn: first, repeatEvery: 2, endsOn: end };
  assert.equal((await request("POST", "rota/routines", { ...proposal, ifSourceUpdatedAt: suggestion.sourceUpdatedAt - 1 })).status, 409);
  const { routine } = await call("POST", "rota/routines", proposal);
  assert.deepEqual([routine.startsOn, routine.repeatEvery, routine.endsOn], [first, 2, end]);
  const hasRoutine = async (day) => (await prepare(day)).slots.some(slot => slot.routineId === routine.id);
  assert.equal(await hasRoutine(week), false);
  assert.equal(await hasRoutine(first), true);
  assert.equal(await hasRoutine(addDays(first, 7)), false);
  assert.equal(await hasRoutine(addDays(first, 14)), true);
  assert.equal(await hasRoutine(addDays(first, 28)), false);

  const { routine: paused } = await call("PATCH", "rota/routines/" + routine.id, { enabled: false, ifVersion: routine.version });
  assert.equal(paused.enabled, false);
  assert.equal(await hasRoutine(first), false);
  const oldVersion = await request("PATCH", "rota/routines/" + routine.id, { enabled: true, ifVersion: routine.version });
  assert.equal(oldVersion.status, 409);
  const { routine: enabled } = await call("PATCH", "rota/routines/" + routine.id, { enabled: true, ifVersion: paused.version });
  assert.equal(enabled.enabled, true);
  assert.equal(await hasRoutine(first), true);
});

test("routine saves use the shift template and occurrence dates across concurrent submissions", async () => {
  const { call, request, prepare, shift, week, history, source, people, srv } = fixture;
  const previous = await call("GET", "rota/week?start=" + history.at(-2));
  const otherSource = previous.shifts.find(shift => shift.userId === people.taylor.id && shift.site === "cafe");
  assert.ok(otherSource);
  assert.notEqual(otherSource.id, source.saturday.id);
  const first = addDays(week, 42);
  const proposal = { sourceShiftId: source.saturday.id, startsOn: first, repeatEvery: 2, endsOn: addDays(first, 19) };
  const concurrent = await Promise.all([
    request("POST", "rota/routines", proposal),
    request("POST", "rota/routines", { ...proposal, sourceShiftId: otherSource.id }),
    request("POST", "rota/routines", {
      ...proposal, sourceShiftId: otherSource.id, startsOn: addDays(first, 1), endsOn: addDays(first, 20),
    }),
  ]);
  const routine = concurrent[0].data.routine;
  assert.ok(routine);
  for (const { status, data } of concurrent) assert.deepEqual([status, data.routine], [200, routine]);
  const { routines: saved } = await call("GET", "rota/routines?week=" + first);
  assert.deepEqual(saved.filter(row => row.startsOn >= first && row.userId === people.taylor.id).map(row => row.id), [routine.id]);

  const saturdaySlots = (review) => review.slots.filter(slot => slot.site === "cafe" && slot.day === addDays(review.week, 5));
  const slotsForSaturday = async (start) => saturdaySlots(await prepare(start)).map(({ routineId, kind }) => [routineId, kind]);
  assert.deepEqual(await slotsForSaturday(first), [[routine.id, "ready"]]);
  const beforeReplacement = await prepare(first);
  await call("POST", "rota/week/prepare", { week: first, token: beforeReplacement.token });
  assert.deepEqual(await slotsForSaturday(first), [[routine.id, "kept"]]);

  const alternateStart = addDays(first, 7);
  const overlap = await request("POST", "rota/routines", { ...proposal, startsOn: alternateStart, repeatEvery: 1 });
  assert.equal(overlap.status, 409, JSON.stringify(overlap.data));
  const { routine: alternate } = await call("POST", "rota/routines", {
    ...proposal, startsOn: alternateStart, endsOn: addDays(first, 26),
  });
  assert.deepEqual(await slotsForSaturday(alternateStart), [[alternate.id, "ready"]]);
  assert.deepEqual(await slotsForSaturday(addDays(first, 14)), [[routine.id, "ready"]]);
  assert.deepEqual(await slotsForSaturday(addDays(first, 21)), [[alternate.id, "ready"]]);
  const later = addDays(first, 28);
  const { routine: successor } = await call("POST", "rota/routines", {
    ...proposal, startsOn: later, repeatEvery: 1, endsOn: addDays(later, 5),
  });
  assert.deepEqual(await slotsForSaturday(later), [[successor.id, "ready"]]);

  const { routine: paused } = await call("PATCH", "rota/routines/" + routine.id, { enabled: false, ifVersion: routine.version });
  const retry = await call("POST", "rota/routines", { ...proposal, sourceShiftId: otherSource.id });
  assert.deepEqual(retry.routine, paused);
  assert.deepEqual(await slotsForSaturday(first), []);

  const { routine: replacement } = await call("POST", "rota/routines", {
    ...proposal, repeatEvery: 1, endsOn: addDays(first, 5),
  });
  assert.deepEqual(await slotsForSaturday(first), [[replacement.id, "kept"]]);
  const reviewed = await prepare(first);
  assert.deepEqual(await call("POST", "rota/week/prepare", { week: first, token: reviewed.token }), { week: first, added: 0, open: 0 });
  const resume = await request("PATCH", "rota/routines/" + routine.id, { enabled: true, ifVersion: paused.version });
  assert.equal(resume.status, 409, JSON.stringify(resume.data));

  await call("PATCH", "rota/routines/" + replacement.id, { enabled: false, ifVersion: replacement.version });
  await call("PATCH", "rota/routines/" + routine.id, { enabled: true, ifVersion: paused.version });
  assert.deepEqual(await slotsForSaturday(first), [[routine.id, "kept"]]);
  const bindings = await srv.sqlAsync(`SELECT routine_id, shift_id FROM rota_routine_occurrences
    WHERE week = '${first}' AND routine_id IN ('${routine.id}', '${replacement.id}')`);
  assert.deepEqual(new Set(bindings.map(row => row.routine_id)), new Set([routine.id, replacement.id]));
  assert.equal(new Set(bindings.map(row => row.shift_id)).size, 1);

  // Simulate a duplicate saved with the previous source-shift-based identity.
  const legacyId = "00000000000000000000";
  const legacySource = routine.sourceShiftId === otherSource.id ? source.saturday.id : otherSource.id;
  await srv.sqlAsync(`INSERT INTO rota_routines
      (id, source_shift_id, site, weekday, start, end, break_mins, job, user_id, starts_on, repeat_every, ends_on)
    SELECT '${legacyId}', '${legacySource}', site, weekday, start, end, break_mins, job, user_id, starts_on, repeat_every, ends_on
    FROM rota_routines WHERE id = '${routine.id}'`);
  assert.deepEqual(await slotsForSaturday(first), [[routine.id, "kept"]]);
  assert.deepEqual(await slotsForSaturday(addDays(first, 14)), [[legacyId, "ready"]]);

  const conflictingId = "11111111111111111111";
  const conflictingSource = await shift({
    site: "cafe", day: addDays(week, -65), start: "09:00", end: "14:00", breakMins: 30, job: "opens", userId: people.taylor.id,
  });
  await srv.sqlAsync(`INSERT INTO rota_routines
      (id, source_shift_id, site, weekday, start, end, break_mins, job, user_id, starts_on, repeat_every, ends_on)
    SELECT '${conflictingId}', '${conflictingSource.id}', site, weekday, start, end, 30, 'opens', user_id, starts_on, repeat_every, ends_on
    FROM rota_routines WHERE id = '${routine.id}'`);
  assert.deepEqual(await slotsForSaturday(first), [[routine.id, "kept"]], "prefer the shift already linked to the original routine");

  const unresolvedWeek = addDays(first, 14);
  const day = addDays(unresolvedWeek, 5);
  const unresolved = await prepare(unresolvedWeek);
  const remaining = saturdaySlots(unresolved);
  assert.deepEqual(remaining.map(({ kind, job, breakMins, candidates }) => [kind, job, breakMins, candidates]), [["skipped", null, null, []]]);
  assert.match(remaining[0].reason, /routines disagree on the job or break/i);
  await call("POST", "rota/week/prepare", { week: unresolvedWeek, token: unresolved.token });
  const saturdayShifts = async () => (await call("GET", "rota/week?start=" + unresolvedWeek)).shifts
    .filter(row => row.day === day && row.site === "cafe");
  assert.deepEqual(await saturdayShifts(), []);

  const manualShift = await shift({ site: "cafe", day, start: "09:00", end: "14:00", breakMins: 45, job: "closes", userId: people.taylor.id });
  const manualReview = saturdaySlots(await prepare(unresolvedWeek));
  assert.deepEqual(manualReview.map(({ kind, job, breakMins }) => [kind, job, breakMins]), [["kept", "closes", 45]]);
  await call("DELETE", "rota/shifts/" + manualShift.id);
  await call("PATCH", "rota/routines/" + conflictingId, { enabled: false, ifVersion: 1 });
  const resolved = await prepare(unresolvedWeek);
  assert.deepEqual(saturdaySlots(resolved).map(({ kind }) => kind), ["ready"]);
  assert.deepEqual(await call("POST", "rota/week/prepare", { week: unresolvedWeek, token: resolved.token }), {
    week: unresolvedWeek, added: 1, open: 0,
  });
  assert.equal((await saturdayShifts()).length, 1);
});

test("week preparation preserves manual edits and closures, checks cover and writes a draft only after review", async () => {
  const { call, request, prepare, view, shift, week, people, manual, routines } = fixture;
  const baseline = await view();
  const draft = await prepare();
  const slot = (review, day) => review.slots.find(candidate => candidate.routineId === routines[day].id);
  const cover = slot(draft, "thursday");
  assert.equal(draft.existingCount, baseline.shifts.length);
  assert.deepEqual([draft.week, draft.published], [week, false]);
  assert.deepEqual([slot(draft, "monday").kind, slot(draft, "tuesday").kind, cover.kind, slot(draft, "friday").kind, slot(draft, "sunday").kind],
    ["kept", "ready", "open", "ready", "skipped"]);
  assert.match(slot(draft, "sunday").reason, /closed/i);
  assert.match(cover.reason, /time off|leave|holiday/i);
  assert.doesNotMatch(JSON.stringify(draft), /Private sample leave note/);
  assert.deepEqual(new Set(cover.candidates.map(person => person.userId)), new Set([people.beth.id, people.jamie.id]));
  const beth = cover.candidates.find(person => person.userId === people.beth.id);
  assert.deepEqual([beth.hoursBefore, beth.hoursIfGiven, beth.overtimeIfGiven, beth.primarySite], [22, 30, 6, true]);
  const jamie = cover.candidates.find(person => person.userId === people.jamie.id);
  assert.deepEqual([jamie.hoursBefore, jamie.hoursIfGiven, jamie.overtimeIfGiven], [5.5, 13.5, 0]);
  assert.deepEqual((await view()).shifts, baseline.shifts, "reading the review never changes the schedule");

  const invalid = await request("POST", "rota/week/prepare", { week, token: draft.token, assignments: { [cover.key]: people.alex.id } });
  assert.ok([400, 409].includes(invalid.status), JSON.stringify(invalid));
  assert.deepEqual((await view()).shifts, baseline.shifts);

  const nearby = await shift({ site: "office", day: addDays(week, 2), start: "20:00", end: "23:00", userId: people.beth.id });
  const stale = await request("POST", "rota/week/prepare", { week, token: draft.token, assignments: { [cover.key]: people.beth.id } });
  assert.equal(stale.status, 409);
  assert.equal((await view()).shifts.length, baseline.shifts.length + 1);
  assert.ok(!slot(await prepare(), "thursday").candidates.some(person => person.userId === people.beth.id), "late prior shift disqualifies a cover choice across sites");
  await call("DELETE", "rota/shifts/" + nearby.id);

  const refreshed = await prepare();
  const post = { week, token: refreshed.token, assignments: { [slot(refreshed, "thursday").key]: people.beth.id } };
  const results = await Promise.all([request("POST", "rota/week/prepare", post), request("POST", "rota/week/prepare", post)]);
  for (const result of results) assert.deepEqual([result.status, result.data], [200, { week, added: 3, open: 0 }]);
  const saved = await view();
  assert.equal(saved.published, false);
  assert.equal(saved.shifts.length, baseline.shifts.length + 3);
  assert.deepEqual(saved.shifts.find(row => row.id === manual.id), baseline.shifts.find(row => row.id === manual.id));
  const bethCover = saved.shifts.find(row => row.userId === people.beth.id && row.day === cover.day);
  assert.deepEqual([bethCover.start, bethCover.end, bethCover.breakMins, bethCover.overtime], [cover.start, cover.end, cover.breakMins, 6]);
  assert.ok(!(await prepare()).slots.some(row => row.kind === "ready" || row.kind === "open"));
  assert.deepEqual((await view(people.beth.session)).shifts, []);
  await reviewedWeekWrite(call, "rota/week/publish", { week });
  const published = await prepare();
  assert.equal(published.published, true);
  assert.equal((await request("POST", "rota/week/prepare", { week, token: published.token })).status, 409);
  assert.equal((await request("POST", "rota/week/prepare", post)).status, 409);
  assert.ok((await view(people.beth.session)).shifts.some(row => row.id === bethCover.id));
});

test("choosing no cover creates an open shift and a later review respects its manual removal", async () => {
  const { call, prepare, week, people, routines } = fixture;
  const start = addDays(week, 14);
  const coverDay = addDays(start, 3);
  const leave = { userId: people.alex.id, approved: true, kind: "unpaid", from: coverDay, to: coverDay, requestKey: "sample-unpaid-day-off" };
  const { absence } = await call("POST", "rota/leave/requests", leave);
  assert.equal(absence.status, "approved");
  const preview = await prepare(start);
  const cover = preview.slots.find(slot => slot.routineId === routines.thursday.id);
  assert.equal(cover.kind, "open");
  const post = { week: start, token: preview.token };
  assert.equal((await call("POST", "rota/week/prepare", post)).open, 1);
  const { shifts } = await call("GET", "rota/week?start=" + start);
  const open = shifts.find(shift => shift.day === coverDay);
  assert.deepEqual([open.site, open.start, open.end, open.userId], [cover.site, cover.start, cover.end, null]);
  await call("DELETE", "rota/shifts/" + open.id);
  const laterReview = await prepare(start);
  assert.equal(laterReview.slots.find(slot => slot.key === cover.key).kind, "kept");
  assert.deepEqual(await call("POST", "rota/week/prepare", { week: start, token: laterReview.token }), { week: start, added: 0, open: 0 });
  assert.ok(!(await call("GET", "rota/week?start=" + start)).shifts.some(shift => shift.day === coverDay));
});
