import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { SETUP_CODE, startServer } from "./harness.mjs";

let srv, admin, manager, staff;
const addDays = (day, offset) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format();
const thisMonday = addDays(today, -(new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7);
const nextMonday = addDays(thisMonday, 7);
const friday = (weeksAgo) => addDays(thisMonday, 4 - 7 * weeksAgo);
const cookie = (res) => (res.headers.getSetCookie().find((s) => /^sfbb_session=[\w-]/.test(s)) || "").split(";")[0];

function call(path, session, body) {
  return fetch(`${srv.base}/api/${path}`, {
    method: body ? "POST" : "GET",
    headers: { ...(session ? { cookie: session } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function account(name, role) {
  const username = name.toLowerCase();
  const password = `temporary-password-${username}`;
  const create = await call("admin/users", admin, { name, username, role, password });
  assert.equal(create.status, 200, await create.text());
  const res = await call("auth/change", null, { username, password, newPassword: `personal-password-${username}` });
  assert.equal(res.status, 200, await res.text());
  return cookie(res);
}

function requestSignals(start, session = admin) {
  const query = start === undefined ? "" : `?start=${encodeURIComponent(start)}`;
  return call(`rota/week/planning-signals${query}`, session);
}

const sqlValue = (value) => value == null ? "NULL" : typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
const fixture = (id, site, end, extra = {}) => ({ id, site, end, ...extra });

function seedWeek(weeksAgo, shifts, published = true) {
  const day = friday(weeksAgo);
  const week = addDays(day, -4);
  const plans = [];
  const writes = shifts.map(({ id, site, end, breakMins = 30, plan = true, changedEnd, currentPerson = "sample-person", actualBreak = null }) => {
    if (plan) plans.push({ id, site, day, start: "09:00", end: "17:00", breakMins, userId: "sample-person", job: "" });
    const values = [id, site, day, "09:00", changedEnd ?? "17:00", breakMins, currentPerson,
      end ? "09:00" : null, end, actualBreak, "Private fixture note", 1, "admin"];
    return `INSERT INTO rota_shifts (id, site, day, start, end, break_mins, user_id, actual_start, actual_end,
      actual_break, adjust_note, updated_at, updated_by) VALUES (${values.map(sqlValue).join(", ")})`;
  });
  const snapshot = published === true ? JSON.stringify({ at: 1, shifts: plans, timeOff: [] }) : null;
  writes.push(`INSERT INTO rota_weeks (week, published_at, published_shifts) VALUES (${[week, published ? 1 : null, snapshot].map(sqlValue).join(", ")})`);
  return writes.join(";\n");
}

before(async () => {
  srv = await startServer();
  const setup = await call("auth/setup", null, { name: "Rota Owner", username: "owner", password: "planning-owner-password", code: SETUP_CODE });
  assert.equal(setup.status, 200, await setup.text());
  admin = cookie(setup);
  manager = await account("Manager", "manager");
  staff = await account("Staff", "staff");
});

after(async () => { await srv?.stop(); });

test("planning signals require an admin and a valid date", async () => {
  for (const session of [manager, staff]) assert.equal((await requestSignals(nextMonday, session)).status, 403);
  assert.equal((await requestSignals(nextMonday, null)).status, 401);
  for (const invalid of ["", "2026-02-29", "2026-11-31", "not-a-date"]) {
    assert.equal((await requestSignals(invalid)).status, 400);
  }
  const res = await requestSignals();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { signals: [] });
});

test("the recurring signal compares recorded paid hours with the last published plan", async () => {
  const setup = await call("db/set", admin, {
    path: "settings/main", data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} },
  });
  assert.equal(setup.status, 200, await setup.text());
  const rows = [
    seedWeek(1, [
      fixture("r1a", "roastery", "17:35", { actualBreak: 50, changedEnd: "18:30" }),
      fixture("r1b", "roastery", "17:15"),
      fixture("r1open", "roastery", "23:00", { plan: false, currentPerson: null }),
      fixture("r1unrecorded", "roastery", null),
      fixture("c1", "cafe", "18:00"),
      fixture("a1", "asg", "18:00"),
      fixture("o1", "office", "17:29"),
      fixture("f1", "factory", "18:00"),
    ]),
    seedWeek(2, [fixture("r2", "roastery", "18:30"), fixture("c2", "cafe", "18:00"), fixture("a2", "asg", "18:00"), fixture("o2", "office", "17:29"), fixture("f2", "factory", "18:00")]),
    seedWeek(3, [fixture("r3", "roastery", "17:45"), fixture("c3", "cafe", "20:00", { plan: false }), fixture("a3", "asg", "18:00", { currentPerson: "replacement" }), fixture("o3", "office", "17:29")]),
    seedWeek(4, [fixture("r4", "roastery", "17:10")]),
    seedWeek(5, [fixture("r5", "roastery", "23:00")]),
    seedWeek(6, [fixture("c6", "cafe", "18:00")], false),
    seedWeek(7, [fixture("c7", "cafe", "18:00")], "legacy"),
    seedWeek(9, [fixture("f9", "factory", "18:00")]),
    seedWeek(-1, [fixture("rfuture", "roastery", "23:00"), fixture("ffuture", "factory", "23:00")]),
  ];
  await srv.sqlAsync(rows.join(";\n"));

  const res = await requestSignals(friday(-1));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { signals: [{
    site: "roastery", siteName: "Roastery", day: friday(-1), observedCount: 4, overrunCount: 3, typicalExtraHours: 0.75,
    recent: [
      { day: friday(1), plannedHours: 15, workedHours: 15.5 },
      { day: friday(2), plannedHours: 7.5, workedHours: 9 },
      { day: friday(3), plannedHours: 7.5, workedHours: 8.25 },
      { day: friday(4), plannedHours: 7.5, workedHours: 7.67 },
    ],
  }] });

  const historical = await requestSignals(friday(1));
  assert.deepEqual(await historical.json(), { signals: [] });

  const targetDay = friday(-1);
  const closure = await call("db/set", admin, {
    path: `days/${targetDay}`,
    data: { date: targetDay, closed: { reason: "Boiler repair", by: "web:Rota Owner", at: 1 } },
  });
  assert.equal(closure.status, 200, await closure.text());
  const closed = await requestSignals(targetDay);
  assert.equal(closed.status, 200);
  assert.deepEqual(await closed.json(), { signals: [] });
});
