import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { reviewedWeekWrite } from "./harness.mjs";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

let fixture;
before(async () => { fixture = await startPrepareFixture(); });
after(async () => { await fixture?.srv.stop(); });

const pathFor = shift => "rota/shifts/" + shift.id;
const weekView = week => fixture.call("GET", "rota/week?start=" + week);
const details = async (week, shift) => (await weekView(week)).shiftRoutines[shift.id];
const preview = (shift, action, routineScope, values) => fixture.call("POST", pathFor(shift) + "/routine-review", {
  ...values, action, routineScope, ifUpdatedAt: shift.updatedAt,
});
const apply = (shift, review, values, request = fixture.call) => {
  const confirmation = { routineScope: review.scope, routineToken: review.token, ifUpdatedAt: shift.updatedAt };
  return review.action === "skip" ? request("DELETE", pathFor(shift) + "?" + new URLSearchParams(confirmation))
    : request("PATCH", pathFor(shift), { ...values, ...confirmation });
};

async function seedSeries(first, person, start, end, length) {
  const source = await fixture.shift({ site: "office", day: addDays(first, -1), start, end, userId: person.id });
  const { routine } = await fixture.call("POST", "rota/routines", {
    sourceShiftId: source.id, startsOn: first, repeatEvery: 2, endsOn: addDays(first, 6 + length * 14),
  });
  return routine;
}

async function createOccurrence(routine, week) {
  const plan = await fixture.prepare(week);
  const slot = plan.slots.find(row => row.routineId === routine.id);
  assert.equal(slot?.kind, "ready", JSON.stringify(slot));
  await fixture.call("POST", "rota/week/prepare", { week, token: plan.token });
  return (await weekView(week)).shifts.find(row => row.day === slot.day && row.site === slot.site && row.start === slot.start);
}

test("a one-off move across Monday and sites keeps its identity, and skip keeps a durable tombstone", async () => {
  const { people, request, prepare, week } = fixture;
  const first = addDays(week, 21);
  const routine = await seedSeries(first, people.nora, "17:00", "18:00", 2);
  const firstShift = await createOccurrence(routine, first);
  assert.equal((await details(first, firstShift)).originalDay, addDays(first, 6));
  assert.equal((await weekView(first)).shiftRoutines[firstShift.id].future, true);
  assert.equal((await request("POST", pathFor(firstShift) + "/routine-review", { action: "skip", routineScope: "one", ifUpdatedAt: firstShift.updatedAt }, people.manager.session)).status, 403);

  const values = { day: addDays(first, 7), site: "factory", start: "17:30", note: "Stock check" };
  const reviewed = await preview(firstShift, "edit", "one", values);
  const { shift: moved } = await apply(firstShift, reviewed, values);
  assert.deepEqual([moved.id, moved.site, moved.day, moved.start, moved.note], [firstShift.id, "factory", values.day, "17:30", "Stock check"]);
  assert.equal((await details(values.day, moved)).originalDay, addDays(first, 6));
  const kept = (await prepare(first)).slots.find(row => row.routineId === routine.id);
  assert.deepEqual([kept.kind, kept.day, kept.site], ["kept", values.day, "factory"]);
  await fixture.call("POST", "rota/week/prepare", { week: first, token: (await prepare(first)).token });
  assert.equal((await weekView(first)).shifts.some(row => row.id === firstShift.id), false);

  const skip = await preview(moved, "skip", "one");
  await apply(moved, skip);
  const tombstone = (await prepare(first)).slots.find(row => row.routineId === routine.id);
  assert.equal(tombstone.key, kept.key);
  assert.match(tombstone.reason, /was skipped/);
  await fixture.call("POST", "rota/week/prepare", { week: first, token: (await prepare(first)).token });
  assert.equal((await weekView(values.day)).shifts.some(row => row.id === moved.id), false);
  const next = (await prepare(addDays(first, 14))).slots.find(row => row.routineId === routine.id);
  assert.deepEqual([next.day, next.site, next.kind], [addDays(first, 20), "office", "ready"]);
});

test("future moves split effective dates, preserve fortnight parity and keep exceptions and published shifts", async () => {
  const { call, people, prepare, week } = fixture;
  const first = addDays(week, 112);
  const routine = await seedSeries(first, people.nora, "13:00", "14:00", 6);
  const weeks = Array.from({ length: 7 }, (_, index) => addDays(first, index * 14));
  const generated = [];
  for (const start of weeks) generated.push(await createOccurrence(routine, start));
  const [before, selected, skipped, exception, published, draft, recorded] = generated;
  await apply(skipped, await preview(skipped, "skip", "one"));
  const custom = { start: "12:30", note: "Keep my one-off plan" };
  await apply(exception, await preview(exception, "edit", "one", custom), custom);
  await reviewedWeekWrite(call, "rota/week/publish", { week: weeks[4] });
  await fixture.srv.sqlAsync(`UPDATE rota_shifts SET actual_start = '12:55', actual_end = '14:05', actual_break = 0,
    adjusted_at = 1 WHERE id = '${recorded.id}'`);
  const manual = await fixture.shift({ site: "factory", day: addDays(weeks[5], 3), start: "09:00", end: "10:00", userId: people.nora.id });
  const move = { site: "factory", day: addDays(selected.day, 1), note: "Factory close" };
  const stale = await preview(selected, "edit", "future", move);
  assert.equal(stale.additionalDrafts, 1);
  assert.equal(stale.preserved, 3);
  const changeBySomeoneElse = await fixture.shift({ site: "factory", day: addDays(weeks[5], 4), start: "09:00", end: "10:00", userId: people.nora.id });
  assert.equal((await apply(selected, stale, move, fixture.request)).status, 409);
  assert.equal((await weekView(weeks[1])).shifts.find(row => row.id === selected.id).site, "office");

  const review = await preview(selected, "edit", "future", move);
  const { shift: moved } = await apply(selected, review, move);
  assert.deepEqual([moved.id, moved.day, moved.site], [selected.id, move.day, "factory"]);
  const earlier = (await weekView(weeks[0])).shifts.find(row => row.id === before.id);
  assert.deepEqual(earlier, before);
  const futureRoutine = (await call("GET", "rota/routines?week=" + weeks[1])).routines.find(row => row.seriesId === routine.id && row.id !== routine.id);
  assert.deepEqual([futureRoutine.startsOn, futureRoutine.day, futureRoutine.repeatEvery], [move.day, 0, 2]);
  assert.ok(!(await prepare(weeks[1])).slots.some(row => row.routineId === routine.id || row.routineId === futureRoutine.id));
  const currentSlot = (await prepare(move.day)).slots.find(row => row.routineId === futureRoutine.id);
  assert.deepEqual([currentSlot.kind, currentSlot.day, currentSlot.note], ["kept", move.day, "Factory close"]);
  const choice = (await prepare(addDays(weeks[2], 7))).slots.find(row => row.routineId === futureRoutine.id);
  assert.equal(choice.kind, "kept");
  assert.match(choice.reason, /was skipped/);
  assert.ok(!(await prepare(weeks[3])).slots.some(row => row.routineId === futureRoutine.id));
  assert.equal((await weekView(weeks[3])).shifts.find(row => row.id === exception.id).note, custom.note);
  assert.equal((await weekView(weeks[4])).shifts.find(row => row.id === published.id).site, "office");
  assert.equal((await weekView(weeks[4])).changesSincePublish, 0);
  const editedDraft = (await weekView(addDays(weeks[5], 7))).shifts.find(row => row.id === draft.id);
  assert.deepEqual([editedDraft.site, editedDraft.day, editedDraft.note], ["factory", addDays(draft.day, 1), move.note]);
  const original = await details(addDays(weeks[5], 7), editedDraft);
  assert.equal(original.originalDay, draft.day);
  assert.equal(original.edited, false);
  const currentRecorded = (await weekView(weeks[6])).shifts.find(row => row.id === recorded.id);
  assert.deepEqual([currentRecorded.site, currentRecorded.actualStart, currentRecorded.actualEnd], ["office", "12:55", "14:05"]);
  for (const stillThere of [manual, changeBySomeoneElse]) {
    const saved = (await weekView(weeks[5])).shifts.find(row => row.id === stillThere.id);
    assert.deepEqual(saved, { ...stillThere, overtime: 0 });
  }

  const reviewSkip = await preview(editedDraft, "skip", "future");
  assert.deepEqual([reviewSkip.additionalDrafts, reviewSkip.preserved], [0, 1]);
  await apply(editedDraft, reviewSkip);
  assert.ok(!(await prepare(addDays(weeks[5], 7))).slots.some(row => row.routineId === futureRoutine.id));
  assert.ok(!(await prepare(addDays(weeks[6], 7))).slots.some(row => row.routineId === futureRoutine.id));
  assert.ok((await weekView(weeks[6])).shifts.some(row => row.id === recorded.id));
});

test("a reviewed change to a published occurrence records the edit once and keeps its publication baseline", async () => {
  const { call, people, request, srv, week } = fixture;
  const first = addDays(week, 252);
  const routine = await seedSeries(first, people.nora, "18:00", "19:00", 1);
  const shift = await createOccurrence(routine, first);
  await reviewedWeekWrite(call, "rota/week/publish", { week: first });
  const baseline = await srv.sqlAsync(`SELECT published_shifts FROM rota_weeks WHERE week = '${first}'`);
  const username = "sample-second-occurrence-admin";
  await call("POST", "admin/users", { name: "Occurrence Admin", username, role: "admin", password: "sample-temporary-password" });
  const peer = await request("POST", "auth/change", { username, password: "sample-temporary-password", newPassword: "sample-second-password" }, null);
  assert.ok(peer.session);
  const values = { start: "18:15" };
  const review = await preview(shift, "edit", "one", values);
  assert.equal(review.published, true);
  const reused = await apply(shift, review, values, (method, path, data) => request(method, path, data, peer.session));
  assert.equal(reused.status, 409);
  const commits = await Promise.all(Array.from({ length: 2 }, () => apply(shift, review, values, fixture.request)));
  assert.deepEqual(commits.map(result => result.status).sort(), [200, 409]);
  const saved = await weekView(first);
  assert.equal(saved.edits, 1);
  assert.equal(saved.changesSincePublish, 1);
  const edited = saved.shifts.find(row => row.id === shift.id);
  assert.equal(edited.start, values.start);
  assert.deepEqual(await srv.sqlAsync(`SELECT published_shifts FROM rota_weeks WHERE week = '${first}'`), baseline);
  await srv.sqlAsync(`UPDATE rota_shifts SET actual_end = '19:00' WHERE id = '${shift.id}'`);
  const partial = await request("POST", pathFor(edited) + "/routine-review", { action: "skip", routineScope: "one", ifUpdatedAt: edited.updatedAt });
  assert.equal(partial.status, 400);
  assert.match(partial.data.message, /recorded hours/);
  assert.equal((await srv.sqlAsync(`SELECT actual_end FROM rota_shifts WHERE id = '${shift.id}'`))[0].actual_end, "19:00");
});

test("future edits review the projected dates and require a fresh token for shift and approved leave conflicts", async () => {
  const { call, people, request, shift, week } = fixture;
  const first = addDays(week, 490), following = addDays(first, 14), last = addDays(following, 14);
  const routine = await seedSeries(first, people.nora, "08:00", "11:00", 2);
  const selected = await createOccurrence(routine, first);
  const later = await createOccurrence(routine, following);
  const laterDay = addDays(last, 6);
  const edit = { day: later.day, start: "10:00", end: "14:00" };
  const clean = await preview(selected, "edit", "future", edit);
  assert.equal(clean.additionalDrafts, 1);
  assert.deepEqual(clean.conflicts, [], "the selected shift should not clash with the later shift's old position");

  const manual = await shift({ site: "factory", day: laterDay, start: "11:00", end: "12:00", userId: people.nora.id });
  await shift({ site: "factory", day: laterDay, start: "14:00", end: "16:00", userId: people.nora.id });
  assert.equal((await apply(selected, clean, edit, request)).status, 409);
  const overlap = { shiftId: manual.id, siteName: "Factory", start: manual.start, end: manual.end };
  const warning = { shiftId: later.id, siteName: "Office", start: edit.start, end: edit.end,
    day: laterDay, userId: people.nora.id, timeOff: false, overlapping: [overlap] };
  const shiftReview = await preview(selected, "edit", "future", edit);
  assert.deepEqual(shiftReview.conflicts, [warning]);

  await call("POST", "rota/leave/requests", { userId: people.nora.id, kind: "unpaid", approved: true, from: laterDay, to: laterDay,
    portion: 0.5, fromTime: "13:00", toTime: "14:00", requestKey: "series-approved-leave" });
  const staleOverride = await apply(selected, shiftReview, { ...edit, confirmConflicts: true }, request);
  assert.equal(staleOverride.status, 409);
  assert.match(staleOverride.data.message, /rota changed/i);
  assert.equal((await weekView(first)).shifts.find(row => row.id === selected.id).day, selected.day);
  assert.equal((await weekView(following)).shifts.find(row => row.id === later.id).day, later.day);
  const leaveReview = await preview(selected, "edit", "future", edit);
  assert.deepEqual(leaveReview.conflicts, [{ ...warning, timeOff: true }]);
  assert.equal((await apply(selected, leaveReview, edit, request)).status, 409);

  await apply(selected, leaveReview, { ...edit, confirmConflicts: true });
  const saved = await weekView(last);
  assert.deepEqual(saved.shifts.filter(row => row.id === later.id).map(row => [row.day, row.start, row.end]), [[laterDay, edit.start, edit.end]]);
  assert.deepEqual(saved.shifts.find(row => row.id === manual.id), { ...manual, overtime: 0 });
  assert.deepEqual(saved.problems.filter(problem => problem.shiftIds.includes(later.id)).map(problem => problem.kind), ["time_off", "clash"]);
});

test("an open future template stays open until the admin changes the assignee", async () => {
  const { people, shift, week } = fixture;
  const first = addDays(week, 560), following = addDays(first, 14);
  const routine = await seedSeries(first, people.nora, "13:00", "14:00", 1);
  const selected = await createOccurrence(routine, first);
  const later = await createOccurrence(routine, following);
  const makeOpen = { userId: null };
  const { shift: vacancy } = await apply(selected, await preview(selected, "edit", "future", makeOpen), makeOpen);
  const manual = await shift({ site: "factory", day: later.day, start: "14:00", end: "15:30", userId: people.nora.id });
  const extend = { end: "15:00" };
  const openReview = await preview(vacancy, "edit", "future", extend);
  assert.equal(openReview.template.userId, null);
  assert.deepEqual(openReview.conflicts, []);
  const { shift: extended } = await apply(vacancy, openReview, extend);
  const futureVacancy = (await weekView(following)).shifts.find(row => row.id === later.id);
  assert.deepEqual([futureVacancy.userId, futureVacancy.end], [null, extend.end]);
  const assign = { userId: people.nora.id };
  const assignment = await preview(extended, "edit", "future", assign);
  assert.equal(assignment.template.userId, people.nora.id);
  assert.deepEqual(assignment.conflicts.map(row => [row.shiftId, row.day, row.overlapping[0]?.shiftId]), [[later.id, later.day, manual.id]]);
});

test("clearing the destination week releases an ordinary series move and keeps a one-off move skipped at its origin", async () => {
  const { call, people, prepare, week } = fixture;
  await call("PUT", "rota/people/" + people.nora.id, { primarySite: "office", sites: ["factory"] });
  const first = addDays(week, 364);
  const ordinary = await seedSeries(first, people.nora, "10:00", "11:00", 2);
  const oneOff = await seedSeries(first, people.nora, "13:00", "14:00", 2);
  const firstPlan = await prepare(first);
  await call("POST", "rota/week/prepare", { week: first, token: firstPlan.token });
  const original = (await weekView(first)).shifts;
  const draft = original.find(row => row.start === "10:00" && row.day === addDays(first, 6));
  const edited = original.find(row => row.start === "13:00" && row.day === addDays(first, 6));
  const nextMonday = addDays(first, 7);
  const move = { day: nextMonday, site: "factory" };
  await apply(draft, await preview(draft, "edit", "future", move), move);
  await apply(edited, await preview(edited, "edit", "one", move), move);

  const clear = await call("GET", "rota/week/clear?week=" + nextMonday);
  assert.deepEqual(new Set(clear.removing.map(row => row.id)), new Set([draft.id, edited.id]));
  assert.equal((await call("POST", "rota/week/clear", { week: nextMonday, token: clear.token })).cleared, 2);
  assert.deepEqual((await weekView(nextMonday)).shifts, []);
  const clearedOriginal = (await prepare(first)).slots.find(row => row.routineId === oneOff.id);
  assert.equal(clearedOriginal.key, `${oneOff.id}:${first}`);
  assert.equal(clearedOriginal.skippedOccurrence, true);

  const newReview = await prepare(nextMonday);
  const toRestore = newReview.slots.find(row => row.key === `${ordinary.id}:${first}`);
  assert.deepEqual([toRestore.kind, toRestore.day, toRestore.site], ["ready", nextMonday, "factory"]);
  await call("POST", "rota/week/prepare", { week: nextMonday, token: newReview.token });
  const newShifts = (await weekView(nextMonday)).shifts;
  assert.ok(newShifts.some(row => row.day === nextMonday && row.site === "factory" && row.start === "10:00" && row.id !== draft.id));
  assert.ok(!newShifts.some(row => row.id === edited.id || row.site === "factory" && row.start === "13:00"));
});

test("switching to the last published week retains explicitly skipped and moved occurrences", async () => {
  const { call, people, prepare, week } = fixture;
  const first = addDays(week, 420);
  const routine = await seedSeries(first, people.nora, "19:00", "20:00", 3);
  await createOccurrence(routine, first);
  await reviewedWeekWrite(call, "rota/week/publish", { week: first });

  const skipWeek = addDays(first, 14);
  const toSkip = await createOccurrence(routine, skipWeek);
  await apply(toSkip, await preview(toSkip, "skip", "one"));
  assert.equal((await prepare(skipWeek)).slots.find(row => row.routineId === routine.id).skippedOccurrence, true);
  const { routine: paused } = await call("PATCH", "rota/routines/" + routine.id, { ifVersion: routine.version, enabled: false });
  const lastPublished = start => call("GET", "rota/week/prepare?" + new URLSearchParams({ start, source: "published" }));
  const skippedReview = await lastPublished(skipWeek);
  const skipped = skippedReview.slots.find(row => row.site === "office" && row.start === "19:00");
  assert.match(skipped.key, /^publication-/);
  assert.equal(skipped.skippedOccurrence, true);
  await call("POST", "rota/week/prepare", { week: skipWeek, source: "published", token: skippedReview.token });
  assert.ok(!(await weekView(skipWeek)).shifts.some(row => row.site === "office" && row.start === "19:00"));
  await call("PATCH", "rota/routines/" + routine.id, { ifVersion: paused.version, enabled: true });

  const moveWeek = addDays(first, 28);
  const toMove = await createOccurrence(routine, moveWeek);
  const move = { day: addDays(moveWeek, 7), site: "factory" };
  await apply(toMove, await preview(toMove, "edit", "one", move), move);
  const movedReview = await lastPublished(moveWeek);
  const keptMove = movedReview.slots.find(row => row.start === "19:00");
  assert.deepEqual([keptMove.kind, keptMove.day, keptMove.site], ["kept", move.day, "factory"]);
  await call("POST", "rota/week/prepare", { week: moveWeek, source: "published", token: movedReview.token });
  assert.ok(!(await weekView(moveWeek)).shifts.some(row => row.site === "office" && row.start === "19:00"));
  assert.ok((await weekView(move.day)).shifts.some(row => row.id === toMove.id && row.site === "factory"));

  const endWeek = addDays(first, 42);
  const toEnd = await createOccurrence(routine, endWeek);
  await apply(toEnd, await preview(toEnd, "skip", "future"));
  const endedReview = await lastPublished(endWeek);
  assert.equal(endedReview.slots.find(row => row.site === "office" && row.start === "19:00").skippedOccurrence, true);
});

test("a replacement review rejects two legacy links to the same saved shift", async () => {
  const { call, people, prepare, request, srv, week } = fixture;
  const first = addDays(week, 490);
  const a = await seedSeries(first, people.nora, "10:00", "11:00", 2);
  const b = await seedSeries(first, people.nora, "14:00", "15:00", 2);
  const ready = await prepare(first);
  await call("POST", "rota/week/prepare", { week: first, token: ready.token });
  const rows = (await weekView(first)).shifts;
  const shared = rows.find(row => row.site === "office" && row.start === "10:00");
  const other = rows.find(row => row.site === "office" && row.start === "14:00");
  await call("DELETE", pathFor(other));
  await srv.sqlAsync(`UPDATE rota_routine_occurrences SET shift_id = '${shared.id}', override_kind = 'edited'
    WHERE week = '${first}' AND routine_id = '${b.id}'`);
  await call("PATCH", pathFor(shared), { ifUpdatedAt: shared.updatedAt, note: "Existing manual change" });
  const both = (await prepare(first)).slots.filter(row => [a.id, b.id].includes(row.routineId));
  assert.equal(both.filter(row => row.replacement).length, 2);
  const reviewed = await request("GET", "rota/week/prepare?" + new URLSearchParams({
    start: first, replace: both.map(row => row.key).join(","),
  }));
  assert.equal(reviewed.status, 409);
  assert.equal((await weekView(first)).shifts.find(row => row.id === shared.id).note, "Existing manual change");
});

test("one published recurrence exception does not suppress a matching manual vacancy", async () => {
  const { call, people, prepare, shift, week } = fixture;
  const first = addDays(week, 560);
  const routine = await seedSeries(first, people.nora, "19:00", "20:00", 2);
  const original = await createOccurrence(routine, first);
  const makeOpen = { userId: null };
  const { shift: recurringOpen } = await apply(original, await preview(original, "edit", "future", makeOpen), makeOpen);
  await shift({ site: "office", day: recurringOpen.day, start: recurringOpen.start, end: recurringOpen.end });
  await reviewedWeekWrite(call, "rota/week/publish", { week: first });

  const next = addDays(first, 14);
  const prepared = await prepare(next);
  const due = prepared.slots.find(row => row.key === `${routine.id}:${next}`);
  assert.equal(due.kind, "open");
  await call("POST", "rota/week/prepare", { week: next, token: prepared.token });
  const vacancy = (await weekView(next)).shifts.find(row => row.site === "office" && row.start === "19:00");
  await apply(vacancy, await preview(vacancy, "skip", "one"));
  const archived = await call("GET", "rota/week/prepare?" + new URLSearchParams({ start: next, source: "published" }));
  const alternatives = archived.slots.filter(row => row.site === "office" && row.start === "19:00");
  assert.equal(alternatives.filter(row => row.skippedOccurrence).length, 1);
  assert.equal(alternatives.filter(row => row.kind === "open").length, 1);
});
