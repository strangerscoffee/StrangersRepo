import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { reviewedWeekWrite } from "./harness.mjs";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

let fixture;

before(async () => { fixture = await startPrepareFixture(); });
after(async () => { await fixture?.srv.stop(); });

const path = start => "rota/week/fortnight?start=" + encodeURIComponent(start);

test("two-week planning is a private, read-only view of weekly publication and cover", async () => {
  const { call, request, week, people } = fixture;
  const following = addDays(week, 7);
  await reviewedWeekWrite(call, "rota/week/publish", { week: following });
  const partDay = { userId: people.taylor.id, approved: true, kind: "unpaid", from: week, to: week,
    portion: 0.5, fromTime: "10:15", toTime: "11:45", reason: "Private fixture reason", requestKey: "planning-half-day" };
  await call("POST", "rota/leave/requests", partDay);
  await call("POST", "rota/leave/requests", { userId: people.beth.id, approved: false, kind: "unpaid",
    from: following, to: following, requestKey: "planning-requested" });
  await call("POST", "rota/leave/requests", { userId: people.jamie.id, approved: true, kind: "sick",
    from: following, to: following, requestKey: "planning-sickness" });

  for (const session of [people.alex.session, people.manager.session]) {
    assert.equal((await request("GET", path(week), undefined, session)).status, 403);
  }
  assert.equal((await request("GET", path(week), undefined, null)).status, 401);
  for (const invalid of ["", "2026-02-29", "2026-04-31", "0000-01-01", "9999-12-31"]) {
    assert.equal((await request("GET", path(invalid))).status, 400);
  }
  assert.equal((await request("GET", "rota/week/fortnight")).status, 200);

  const response = await fetch(fixture.srv.base + "/api/" + path(addDays(week, 2)), { headers: { cookie: fixture.admin } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.deepEqual(result.weeks, [
    { start: week, end: addDays(week, 6), published: false },
    { start: following, end: addDays(following, 6), published: true },
  ]);
  assert.equal(result.week, week);
  assert.equal(result.end, addDays(week, 13));
  assert.deepEqual(result.leave, [
    { name: "Taylor Brooks", from: week, to: week, fromTime: "10:15", toTime: "11:45" },
    { name: "Alex Morgan", from: addDays(week, 3), to: addDays(week, 3), fromTime: null, toTime: null },
  ]);

  const board = await Promise.all([fixture.view(), call("GET", "rota/week?start=" + following)]);
  const expected = board.flatMap(data => data.problems.filter(problem => problem.kind === "short_cover").map(problem => {
    const [from, until] = problem.from ? [problem.from, problem.until] : problem.message.slice(-11).split("–");
    const site = data.sites.find(site => site.id === problem.site);
    return { site: site.id, siteName: site.name, day: problem.day, from, until, minPeople: site.minPeople };
  })).sort((a, b) => a.day.localeCompare(b.day) || a.from.localeCompare(b.from) || a.siteName.localeCompare(b.siteName));
  assert.ok(expected.some(gap => gap.day < following));
  assert.ok(expected.some(gap => gap.day >= following));
  assert.deepEqual(result.gaps, expected);

  const historical = await call("GET", path(fixture.history.at(-2)));
  assert.deepEqual(historical.gaps, []);
  assert.deepEqual(historical.leave, []);
  assert.equal((await fixture.view()).published, false);
});
