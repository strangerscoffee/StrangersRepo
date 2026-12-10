import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { startServer, SETUP_CODE, reviewedWeekWrite } from "./harness.mjs";

export function addDays(day, count) {
  const date = new Date(day + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

const username = "sample-rota-admin";
const password = "sample-rota-administrator";
const temporaryPassword = "sample-temporary-password";
const cookieOf = (response) => response.headers.getSetCookie()
  .find(value => /^sfbb_session=[\w-]/.test(value))?.split(";")[0];

function targetWeek() {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return addDays(today, 7 - (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7);
}

export async function startPrepareFixture() {
  const srv = await startServer({ writeLimit: 2000 });
  let admin;
  async function request(method, path, data, session = admin) {
    const response = await fetch(srv.base + "/api/" + path, {
      method, redirect: "manual",
      headers: { ...(data ? { "content-type": "application/json" } : {}), ...(session ? { cookie: session } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: response.status, data: await response.json(), session: cookieOf(response) };
  }
  async function call(method, path, data, session) {
    const response = await request(method, path, data, session);
    assert.equal(response.status, 200, `${method} ${path}: ${JSON.stringify(response.data)}`);
    return response.data;
  }
  const shift = async (data) => (await call("POST", "rota/shifts", data)).shift;
  const week = targetWeek();
  const people = {};
  const routines = {};
  try {
    const setup = await request("POST", "auth/setup", { name: "Nora Reed", username, password, code: SETUP_CODE });
    assert.equal(setup.status, 200, JSON.stringify(setup.data));
    assert.ok(setup.session);
    admin = setup.session;
    const roster = (await call("GET", "rota/week?start=" + week)).people;
    people.nora = { id: roster.find(person => person.name === "Nora Reed").id, session: admin };
    async function createPerson(key, name, profile, role = "staff") {
      const username = "sample-" + key;
      const password = "sample-password-" + key;
      const { user } = await call("POST", "admin/users", { name, username, role, password: temporaryPassword });
      const login = await request("POST", "auth/change", { username, password: temporaryPassword, newPassword: password }, null);
      assert.equal(login.status, 200, JSON.stringify(login.data));
      assert.ok(login.session);
      people[key] = { id: user.id, session: login.session };
      await call("PUT", "rota/people/" + user.id, profile);
    }
    await call("PUT", "rota/people/" + people.nora.id, { primarySite: "office" });
    await createPerson("alex", "Alex Morgan", { primarySite: "cafe", contractMax: 32 });
    await createPerson("beth", "Beth Carter", { primarySite: "cafe", sites: ["roastery"], contractMax: 24 });
    await createPerson("jamie", "Jamie Singh", { primarySite: "roastery", sites: ["cafe"], contractMax: 30 });
    await createPerson("sam", "Sam Wills", { primarySite: "roastery", sites: ["cafe"], pattern: { thu: "off" }, contractMax: 30 });
    await createPerson("taylor", "Taylor Brooks", { primarySite: "cafe", sites: ["factory"], contractMax: 28 });
    await createPerson("manager", "Cameron Ellis", { primarySite: "office" }, "manager");

    const settings = { closedDays: [0], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true };
    await call("POST", "db/set", { path: "settings/main", data: { ...settings, closedDays: [] } });
    await call("POST", "db/set", { path: "sites/cafe/settings/main", data: settings });
    await call("PUT", "rota/sites/cafe", { opensAt: "08:00", closesAt: "16:30", minPeople: 1 });
    await call("PUT", "rota/sites/roastery", { opensAt: "08:00", closesAt: "16:00", minPeople: 1 });

    const history = [-7, -6, -5, -4, -3, -2].map(offset => addDays(week, offset * 7));
    const latest = history.at(-1);
    const source = {};
    const recorded = [];
    for (const [index, historicalWeek] of history.entries()) {
      source.saturday = await shift({ site: "cafe", day: addDays(historicalWeek, 5), start: "09:00", end: index ? "14:00" : "13:00", userId: people.taylor.id });
      if (index >= history.length - 4) {
        recorded.push(await shift({ site: "roastery", day: addDays(historicalWeek, 4), start: "08:00", end: "15:30", breakMins: 30, userId: people.sam.id }));
      }
      if (historicalWeek === latest) {
        source.monday = await shift({ site: "cafe", day: latest, start: "08:00", end: "16:30", breakMins: 30, job: "opens", userId: people.alex.id });
        source.tuesday = await shift({ site: "cafe", day: addDays(latest, 1), start: "11:00", end: "16:30", job: "closes", userId: people.jamie.id });
        source.thursday = await shift({ site: "cafe", day: addDays(latest, 3), start: "08:00", end: "16:30", breakMins: 30, job: "opens", userId: people.alex.id });
        source.friday = await shift({ site: "factory", day: addDays(latest, 4), start: "08:30", end: "14:30", userId: people.taylor.id });
        source.sunday = await shift({ site: "roastery", day: addDays(latest, 6), start: "09:00", end: "12:00", userId: people.sam.id });
      }
      await reviewedWeekWrite(call, "rota/week/publish", { week: historicalWeek });
    }
    for (const [index, planned] of recorded.entries()) {
      await call("PUT", `rota/shifts/${planned.id}/actual`, {
        ifUpdatedAt: planned.updatedAt, start: planned.start, end: ["15:30", "16:15", "16:15", "16:30"][index],
        breakMins: planned.breakMins, note: index ? "Friday close ran over" : "Confirmed at planned times",
      });
    }
    await call("POST", "db/set", { path: "days/" + addDays(week, 6), data: { closed: { reason: "Closed for maintenance" } } });

    const manual = await shift({ site: "cafe", day: week, start: "09:00", end: "16:30", breakMins: 30, job: "opens", userId: people.taylor.id, note: "Adjusted start for stocktake" });
    for (const [offset, site, start, end, breakMins] of [[0, "roastery", "08:00", "16:30", 30], [1, "roastery", "08:00", "16:30", 30], [2, "cafe", "09:00", "15:00", 0]]) {
      await shift({ site, day: addDays(week, offset), start, end, breakMins, userId: people.beth.id });
    }
    await shift({ site: "cafe", day: addDays(week, 3), start: "10:00", end: "16:00", userId: people.taylor.id });

    await call("PUT", "rota/leave/settings", { enabled: true, yearStart: "01-01", bankHolidayPolicy: "credit-worked", limits: {}, ifVersion: 0 });
    const leaveDay = addDays(week, 3);
    const year = leaveDay.slice(0, 4);
    await call("PUT", "rota/leave/allowances", {
      userId: people.alex.id, from: year + "-01-01", to: year + "-12-31", unit: "days", entitlement: 28,
      carry: 0, openingUsed: 0, weekly: [1, 1, 1, 1, 1, 0, 0], excludedDates: [], bankHolidays: [],
      changeReason: "Fictional sample allowance", ifVersion: 0,
    });
    const leave = { userId: people.alex.id, approved: true, kind: "annual", from: leaveDay, to: leaveDay, reason: "Private sample leave note" };
    const charge = await call("POST", "rota/leave/preview", leave);
    const { absence } = await call("POST", "rota/leave/requests", { ...leave, expectedCharges: charge.days, requestKey: "sample-approved-holiday" });
    assert.equal(absence.status, "approved");
    for (const day of ["monday", "tuesday", "thursday", "friday", "sunday"]) {
      const { routine } = await call("POST", "rota/routines", { sourceShiftId: source[day].id, startsOn: week, repeatEvery: 1, endsOn: null });
      routines[day] = routine;
    }

    return {
      srv, week, url: srv.base + "/rota/#week/" + week,
      admin, people, routines, source, manual, history, call, request, shift,
      view: (session) => call("GET", "rota/week?start=" + week, undefined, session),
      prepare: (start = week) => call("GET", "rota/week/prepare?start=" + start),
    };
  } catch (error) {
    await srv.stop();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = await startPrepareFixture();
  console.log(`Sample Staff Rota: ${fixture.url}\nUsername: ${username}\nPassword: ${password}`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => fixture.srv.stop());
}
