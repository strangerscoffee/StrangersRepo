import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { reviewedWeekWrite } from "./harness.mjs";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

let fixture;
before(async () => { fixture = await startPrepareFixture(); });
after(() => fixture?.srv.stop());

test("the last published snapshot merges into a draft and reviews each chosen replacement", async () => {
  const { srv, call, request, shift, week, people, manual, history, source, view } = fixture;
  const recentWeek = history.at(-1);
  const openSource = await shift({ site: "office", day: addDays(recentWeek, 2), start: "12:00", end: "16:00", note: "Private old handover" });
  await reviewedWeekWrite(call, "rota/week/publish", { week: recentWeek });
  await call("PATCH", "rota/shifts/" + source.monday.id, { ifUpdatedAt: source.monday.updatedAt, start: "07:45" });
  await call("PATCH", "rota/shifts/" + openSource.id, { ifUpdatedAt: openSource.updatedAt, userId: people.nora.id });

  const review = keys => call("GET", "rota/week/prepare?" + new URLSearchParams({ start: week, source: "published", ...(keys?.length ? { replace: keys.join(",") } : {}) }));
  const original = await review();
  assert.deepEqual([original.source, original.publishedSource.week, original.publishedSource.available], ["published", recentWeek, true]);
  assert.ok(original.publishedSource.publishedAt);
  const monday = original.slots.find(s => s.site === "cafe" && s.day === week);
  assert.deepEqual([monday.kind, monday.start, monday.replacement.before.name, monday.replacement.after.start, monday.replacement.after.name, monday.replacement.selected],
    ["kept", "09:00", "Taylor Brooks", "08:00", "Alex Morgan", false]);
  const cover = original.slots.find(s => s.day === addDays(week, 3));
  assert.equal(cover.kind, "open");
  assert.match(cover.reason, /time off/);
  const wednesday = original.slots.find(s => s.site === "office");
  assert.equal(wednesday.kind, "open");
  assert.match(wednesday.reason, /Open in the published rota/);
  assert.equal(wednesday.note, "");
  assert.match(original.slots.find(s => s.day === addDays(week, 6)).reason, /maintenance/);
  const occupants = (await view()).shifts;
  const parameters = { week, source: "published", replacements: [monday.key] };
  assert.equal((await request("POST", "rota/week/prepare", { ...parameters, token: original.token })).status, 409);
  assert.deepEqual((await view()).shifts, occupants);

  await srv.sqlAsync(`INSERT INTO rota_requests (id, kind, shift_id, from_user, message, status, created_at)
    VALUES ('replacement-pending','cover','${manual.id}','${people.taylor.id}','','open',${Date.now()})`);
  const replacement = await review([monday.key]);
  assert.deepEqual(replacement.slots.find(s => s.key === monday.key).replacement.pendingRequests, 1);
  await call("PATCH", "rota/shifts/" + manual.id, { ifUpdatedAt: manual.updatedAt, note: "Changed from another browser" });
  assert.equal((await request("POST", "rota/week/prepare", { ...parameters, token: replacement.token })).status, 409);
  assert.equal((await view()).shifts.find(s => s.id === manual.id).start, "09:00");
  assert.equal((await srv.sqlAsync("SELECT status FROM rota_requests WHERE id = 'replacement-pending'"))[0].status, "open");

  const fresh = await review([monday.key]);
  const open = fresh.slots.find(s => s.key === wednesday.key);
  assert.ok(open.candidates.some(p => p.userId === people.nora.id));
  const apply = { ...parameters, token: fresh.token, assignments: { [wednesday.key]: people.nora.id } };
  const [saved, retried] = await Promise.all([call("POST", "rota/week/prepare", apply), call("POST", "rota/week/prepare", apply)]);
  assert.deepEqual(retried, saved);
  assert.equal(saved.replaced, 1);
  assert.equal(saved.added, 6);
  assert.equal(saved.open, 1);
  const updated = (await view()).shifts;
  const updatedMonday = updated.find(s => s.id === manual.id);
  assert.deepEqual([updatedMonday.start, updatedMonday.userId, updatedMonday.note], ["08:00", people.alex.id, ""]);
  assert.ok(occupants.filter(s => s.id !== manual.id).every(record => updated.some(s => s.id === record.id && s.start === record.start && s.userId === record.userId)));
  assert.deepEqual(updated.filter(s => s.site === "office").map(s => [s.userId, s.note]), [[people.nora.id, ""]]);
  assert.equal((await srv.sqlAsync("SELECT status FROM rota_requests WHERE id = 'replacement-pending'"))[0].status, "cancelled");
  assert.equal((await view()).published, false);
});

test("a legacy publication without a saved plan is identified and cannot replay live shifts", async () => {
  const { srv, shift, call, week } = fixture;
  const legacy = addDays(week, -7);
  await shift({ site: "office", day: legacy, start: "09:00", end: "12:00" });
  await srv.sqlAsync(`UPDATE rota_weeks SET published_at=${Date.now()} WHERE week='${legacy}'`);
  const review = await call("GET", "rota/week/prepare?" + new URLSearchParams({ start: week, source: "published" }));
  assert.deepEqual([review.publishedSource.week, review.publishedSource.available, review.slots.length], [legacy, false, 0]);
  assert.deepEqual(await call("POST", "rota/week/prepare", { week, source: "published", token: review.token }), { week, added: 0, open: 0 });
});
