import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

let fixture;
before(async () => { fixture = await startPrepareFixture(); });
after(async () => { await fixture?.srv.stop(); });

const base = "rota/week/staffing";
const staffing = (site, week) => `${base}?site=${site}&start=${week}`;
const input = (site, day) => `${base}/input?site=${site}&day=${day}`;
const quoted = value => `'${value.replaceAll("'", "''")}'`;

test("shop sales forecasting requires comparable records and preserves zero, site and version", async () => {
  const { call, request, people, week } = fixture;
  for (const session of [people.manager.session, people.beth.session]) {
    assert.equal((await request("GET", staffing("cafe", week), undefined, session)).status, 403);
    assert.equal((await request("GET", input("cafe", week), undefined, session)).status, 403);
    assert.equal((await request("PUT", input("cafe", week), { ifVersion: 0, expectedPence: 0, targetPerHourPence: null }, session)).status, 403);
  }
  const saturday = addDays(week, 5);
  const dayPlan = async (site = "cafe") => (await call("GET", staffing(site, week))).rows.find(row => row.day === saturday);
  const figures = [
    [addDays(saturday, -14), 120000], [addDays(saturday, -21), 90000], [addDays(saturday, -28), 150000],
    [addDays(saturday, -35), 110000], [addDays(saturday, -42), 500000],
  ];
  const saveSales = async ([day, salesPence], site = "cafe") => call("PUT", input(site, day), { ifVersion: 0, salesPence });
  await saveSales(figures[0]);
  await saveSales(figures[1]);
  assert.equal((await dayPlan()).expectedSalesPence, null);
  for (const figure of figures.slice(2)) await saveSales(figure);
  await saveSales([figures[0][0], 950000], "roastery");
  const { expectedSalesPence, historicalSales, recurringGaps } = await dayPlan();
  assert.equal(expectedSalesPence, 115000);
  assert.deepEqual(historicalSales, figures.slice(0, 4).map(([day, salesPence]) => ({ day, salesPence })));
  assert.equal(recurringGaps.samples.length, 4);
  assert.equal((await dayPlan("roastery")).expectedSalesPence, null);

  const zero = { ifVersion: 0, expectedPence: 0, targetPerHourPence: 5000 };
  const saved = await call("PUT", input("cafe", saturday), zero);
  assert.deepEqual(await call("PUT", input("cafe", saturday), zero), saved);
  const plan = await dayPlan();
  assert.deepEqual([plan.source, plan.expectedSalesPence, plan.staffingHours], ["manual", 0, 0]);
  assert.equal((await request("PUT", input("cafe", saturday), { ...zero, expectedPence: 100 })).status, 409);
  assert.equal((await request("PUT", input("cafe", saturday), { ...zero, ifVersion: saved.version, targetPerHourPence: 0 })).status, 400);
  await call("PUT", input("cafe", saturday), { ...zero, ifVersion: saved.version, expectedPence: null });
  assert.deepEqual([(await dayPlan()).source, (await dayPlan()).staffingHours], ["history", 23]);
  assert.equal((await fixture.view()).publishedAt, null);
});

test("scheduled hours and available hours differ for disjoint and overlapping approved absences", async () => {
  const { call, people, shift, srv, week } = fixture;
  const day = addDays(week, 2);
  const absent = await shift({ site: "cafe", day, start: "07:00", end: "15:00", breakMins: 30, job: "opens", userId: people.alex.id });
  const path = "sites/cafe/staff/employee-" + people.jamie.id;
  const training = { name: "Jamie Singh", ownerUserId: people.jamie.id, topics: { diary: {
    date: addDays(week, -21), by: "web:Nora Reed",
  } } };
  await call("POST", "db/set", { path, data: training, ifVersion: 0 });
  const off = [["07:00", "08:30"], ["08:00", "09:00"], ["13:00", "14:00"]];
  await srv.sqlAsync(off.map(([start, end], i) => `INSERT INTO rota_time_off
    (id,user_id,from_day,to_day,from_time,to_time,reason,status,kind,created_at,decided_at)
    VALUES ('planning-fixture-${i}',${quoted(people.alex.id)},'${day}','${day}','${start}','${end}','Private evidence','approved','other',1,1)`).join(";\n"));
  const data = await call("GET", staffing("cafe", week));
  const row = data.rows.find(row => row.day === day);
  assert.equal(row.assignedHours, 13.5);
  assert.deepEqual(row.availableHours, { min: 10.5, max: 11 });
  const suggestions = data.absences.filter(item => item.id === absent.id);
  assert.deepEqual(suggestions.map(item => [item.start, item.end, item.wholeShift]), [["07:00", "09:00", false], ["13:00", "14:00", false]]);
  assert.deepEqual(suggestions[0].candidates.map(({ name, training }) => [name, training]), [["Jamie Singh", "confirmed"]]);
  assert.ok(suggestions[1].candidates.some(candidate => candidate.userId === people.taylor.id));
  assert.doesNotMatch(JSON.stringify(data), /Private evidence/);
});

test("routines leave slots open when training or their usual person's maximum would be exceeded", async () => {
  const { call, people, prepare, request, routines, week } = fixture;
  await call("PUT", "rota/people/" + people.jamie.id, { contractMax: 2 });
  const preview = await prepare(week);
  const tuesday = preview.slots.find(slot => slot.routineId === routines.tuesday.id);
  assert.match(tuesday.reason, /would exceed their contracted weekly hours/);
  assert.ok(tuesday.candidates.some(candidate => candidate.training === "confirmed"));
  assert.equal(preview.slots.find(slot => slot.routineId === routines.thursday.id).candidates.some(candidate => candidate.userId === people.taylor.id), false);
  await call("POST", "db/delete", { path: "sites/cafe/staff/employee-" + people.jamie.id });
  assert.equal((await request("POST", "rota/week/prepare", { week, token: preview.token })).status, 409);
  assert.equal((await fixture.view()).publishedAt, null);
});
