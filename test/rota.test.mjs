// Rota tests: the API (src/rota.ts) against `wrangler dev` with a fresh local database, the hostname
// decision (src/hosts.ts) directly, and the rota's own hostname end to end. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE, reviewedWeekWrite } from "./harness.mjs";
import { moveImpact } from "../public/rota/move-impact.js";

// Asking for cover is switched off for staff and managers (src/rota/routes/requests.ts, 18 Nov 2026); cover requests
// made before then can still be settled, so tests seed one directly.
const seedCover = (shiftId, fromUser, message = "") => {
  const id = "cv" + Math.random().toString(36).slice(2, 12);
  srv.sql(`INSERT INTO rota_requests (id, kind, shift_id, from_user, to_user, taker, message, status, created_at) VALUES ('${id}', 'cover', '${shiftId}', '${fromUser}', NULL, NULL, '${String(message).replace(/'/g, "''")}', 'open', ${Date.now()})`);
  return id;
};


// A week well in the future, so requests (which must be for shifts from today on) are allowed.
const WEEK = "2030-01-07"; // Monday
const day = (i) => { const d = new Date(WEEK + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + i); return d.toISOString().slice(0, 10); };
const MON = day(0), TUE = day(1), WED = day(2), THU = day(3), FRI = day(4), SAT = day(5), SUN = day(6);

let srv, ADMIN, MGR, ALEX, SAM;
const ids = {};

// The session a response sets (its first Set-Cookie may remove an older, host-only copy: src/auth.ts).
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function req(method, path, body, cookie = ADMIN) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const r = await fetch(srv.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text, headers: r.headers };
}
const rota = (method, route, body, cookie) => req(method, "/api/rota/" + route, body, cookie);
async function signUp(name, username, role) {
  const r = await req("POST", "/api/admin/users", { name, username, role, password: "temp-pass-1" });
  assert.equal(r.status, 200, r.text);
  await req("POST", "/api/auth/login", { username, password: "temp-pass-1" }, null);
  const c = await fetch(srv.base + "/api/auth/change", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "temp-pass-1", newPassword: username + "-own-pass" }) });
  assert.equal(c.status, 200);
  return cookieOf(c);
}
const settings = (site, closedDays) => req("POST", "/api/db/set", {
  path: (site === "roastery" ? "" : `sites/${site}/`) + "settings/main",
  data: { closedDays, units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} },
});
const addShift = async (s, cookie = ADMIN) => {
  const r = await rota("POST", "shifts?with=problems", { breakMins: 30, job: "", ...s }, cookie);
  assert.equal(r.status, 200, r.text);
  return r.body;
};
const kinds = (problems) => problems.map((p) => p.kind);

test("move predictions count actual people at opening and exact handovers against the daily minimum", () => {
  const dates = Array.from({ length: 7 }, (_, i) => day(i));
  const site = { id: "cafe", name: "Cafe", open: dates.map(() => true), minPeople: 2,
    hours: dates.map(() => ({ opensAt: "08:00", closesAt: "16:00" })) };
  const shift = { id: "move", userId: "alex", site: "cafe", day: MON, start: "08:00", end: "12:00", hours: 4, breakMins: 0, job: "" };
  const week = { week: MON, days: dates, sites: [site], people: [], shifts: [shift,
    { ...shift, id: "amended", userId: "sam", actualStart: "09:00", actualEnd: "10:30" },
    { ...shift, id: "handover", userId: "priya", start: "10:30" },
    { ...shift, id: "second record for same worker", start: "11:00" },
    { ...shift, id: "unassigned opener", userId: null, job: "opens" },
    { ...shift, id: "tuesday", day: TUE, userId: "sam" }] };
  const { warnings, gains } = moveImpact(week, week, shift, { day: TUE });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /no one to open.*08:00–09:00/);
  assert.match(warnings[1], /fall to 1 of 2.*09:00–11:00/);
  assert.equal(gains.length, 1);
  assert.match(gains[0], /meet its minimum cover.*08:00–12:00/);
  assert.deepEqual(moveImpact(week, week, week.shifts[4], { day: TUE }), { warnings: [], gains: [] });
  site.open[1] = false;
  assert.match(moveImpact(week, week, shift, { day: TUE }).blocked, /Cafe is closed/);
});

test("cross-week move predictions compare overtime in both weeks using worked hours and unpaid breaks", () => {
  const makeWeek = start => ({ week: day(start), days: Array.from({ length: 7 }, (_, i) => day(start + i)),
    people: [{ id: "alex", name: "Alex", contractMax: 4 }], sites: [{ id: "office", open: Array(7).fill(true), minPeople: 0 }], shifts: [] });
  const source = makeWeek(0), dest = makeWeek(7);
  const shift = { id: "move", site: "office", day: MON, userId: "alex", start: "08:00", end: "16:00",
    breakMins: 30, actualStart: "09:00", actualEnd: "12:00", actualBreakMins: 30, hours: 2.5 };
  source.shifts = [shift, { ...shift, id: "other", day: WED, actualEnd: "13:30", hours: 4 }];
  dest.shifts = [{ ...shift, id: "next", day: day(8), actualEnd: "12:30", hours: 3 }];
  const edit = { day: day(7), end: "18:00" };
  const { warnings, gains } = moveImpact(source, dest, shift, edit);
  assert.match(warnings.join(), /Alex.*0h to 1.5h.*14 Jan/);
  assert.match(gains.join(), /Alex.*2.5h to 0h.*7 Jan/);
  assert.deepEqual(moveImpact(source, source, shift, { day: TUE }), { warnings: [], gains: [] });
  assert.match(moveImpact(source, dest, shift, { ...edit, breakMins: 200 }).blocked, /unpaid break/);
});

before(async () => {
  srv = await startServer({ writeLimit: 2000 });
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  MGR = await signUp("George Farrow", "george", "manager");
  ALEX = await signUp("Alex Brown", "alex", "staff");
  SAM = await signUp("Sam Okafor", "sam", "staff");
  await signUp("Priya Shah", "priya", "staff");
  await settings("roastery", [0, 6]); // closed weekends
  await settings("cafe", [0]); // closed Sundays
  await settings("asg", []);
  // Factory has no settings: not in use.
  const w = await rota("GET", "week?start=" + WEEK, undefined, ADMIN);
  for (const p of w.body.people) ids[p.name.split(" ")[0]] = p.id;
});
after(async () => { await srv?.stop(); });

test("hostnames: the rota on ROTA_HOST, the diary everywhere else", async () => {
  const { appForHost, appLinks, isRotaSharedFile } = await import("../src/hosts.ts");
  assert.equal(appForHost("rota.staffstrangerscoffee.com", "rota.staffstrangerscoffee.com"), "rota");
  assert.equal(appForHost("ROTA.staffstrangerscoffee.com", "rota.staffstrangerscoffee.com"), "rota");
  assert.equal(appForHost("staffstrangerscoffee.com", "rota.staffstrangerscoffee.com"), "diary");
  assert.equal(appForHost("localhost", undefined), "diary");
  const R = "rota.staffstrangerscoffee.com", A = "admin.staffstrangerscoffee.com";
  assert.equal(appForHost(A, R, A), "admin");
  assert.equal(appForHost("staffstrangerscoffee.com", R, A), "diary");
  assert.deepEqual(appLinks(new URL("https://staffstrangerscoffee.com/"), R), { rota: "https://rota.staffstrangerscoffee.com/", diary: "/", admin: "/admin" });
  assert.deepEqual(appLinks(new URL("https://rota.staffstrangerscoffee.com/"), R), { rota: "/", diary: "https://staffstrangerscoffee.com/", admin: "/admin" });
  assert.deepEqual(appLinks(new URL("http://localhost:8787/"), undefined), { rota: "/rota/", diary: "/", admin: "/admin" });
  assert.deepEqual(appLinks(new URL("https://staffstrangerscoffee.com/"), R, A), { rota: `https://${R}/`, diary: "/", admin: `https://${A}/` });
  assert.deepEqual(appLinks(new URL(`https://${A}/`), R, A), { rota: `https://${R}/`, diary: "https://staffstrangerscoffee.com/", admin: "/" });
  assert.ok(isRotaSharedFile("/theme.css") && isRotaSharedFile("/rota/rota.js") && isRotaSharedFile("/icon-192.png") && isRotaSharedFile("/shared/core.js"));
  assert.ok(!isRotaSharedFile("/diary/core.js") && !isRotaSharedFile("/admin.html") && !isRotaSharedFile("/claude-shim.js"));
  assert.ok(isRotaSharedFile("/shared/wholesale-preparation.css"), "shared presentation styles are code");
  assert.ok(!isRotaSharedFile("/shared/../diary/core.js") && !isRotaSharedFile("/shared/x.json"), "only flat shared scripts and styles");
});

test("one Staff Login: the rota's sign-in page is the diary's, and comes back after", async () => {
  const { unifiedSignin } = await import("../src/hosts.ts");
  const D = "staffstrangerscoffee.com";
  const at = (u) => unifiedSignin(new URL(u), D);
  assert.equal(at("https://rota.staffstrangerscoffee.com/signin"), "https://staffstrangerscoffee.com/signin?next=https%3A%2F%2Frota.staffstrangerscoffee.com%2F");
  assert.equal(at("https://rota.staffstrangerscoffee.com/signin?next=%2F%3Fweek%3D2026-11-09"),
    "https://staffstrangerscoffee.com/signin?next=https%3A%2F%2Frota.staffstrangerscoffee.com%2F%3Fweek%3D2026-11-09");
  assert.equal(at("https://rota.staffstrangerscoffee.com/signin?next=%2F%2Fevil.example"), "https://staffstrangerscoffee.com/signin?next=https%3A%2F%2Frota.staffstrangerscoffee.com%2F", "next stays on the rota");
  assert.equal(at("https://staffstrangerscoffee.com/signin"), null, "the diary shows the sign-in page itself");
  assert.equal(at("https://evilstaffstrangerscoffee.com/signin"), null);
  assert.equal(unifiedSignin(new URL("http://localhost:8787/signin"), D), null, "local dev");
  assert.equal(unifiedSignin(new URL("https://rota.staffstrangerscoffee.com/signin"), ""), null, "no shared domain");

  // End to end: under `wrangler dev` the Worker sees staffstrangerscoffee.com, a subdomain of "com".
  const host = await startServer({ vars: { COOKIE_DOMAIN: "com" } });
  try {
    const r = await fetch(host.base + "/signin?next=%2Frota%2F", { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "https://com/signin?next=https%3A%2F%2Fstaffstrangerscoffee.com%2Frota%2F");
  } finally { await host.stop(); }
  // And on the real config the diary's own sign-in page, now called Staff Login.
  const page = await fetch(srv.base + "/signin");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<h1>Staff Login<\/h1>/);
});

test("the diary host: the diary as before, plus the rota app at /rota/ and its API", async () => {
  assert.equal((await req("GET", "/rota/", undefined, null)).headers.get("location"), "/signin?next=%2Frota%2F");
  const page = await req("GET", "/rota/");
  assert.equal(page.status, 200);
  assert.match(page.text, /rota\.js/);
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  assert.match((await req("GET", "/")).text, /diary\/start\.js/, "the diary still serves its page");
  assert.equal((await rota("GET", "week", undefined, null)).body.code, "unauthenticated");
});

test("only admins plan: staff and managers cannot change assigned shifts, publish, or read private hours and suggestions", async () => {
  const s = (await addShift({ site: "asg", day: MON, start: "09:00", end: "12:00" })).shift;
  for (const cookie of [ALEX, MGR]) {
    const refused = [
      await rota("POST", "shifts", { site: "asg", day: MON, start: "09:00", end: "12:00" }, cookie),
      await rota("PATCH", "shifts/" + s.id, { start: "08:00" }, cookie),
      await rota("DELETE", "shifts/" + s.id, undefined, cookie),
      await rota("POST", "week/publish", { week: WEEK }, cookie),
      await rota("POST", "week/copy", { from: WEEK, to: day(7) }, cookie),
      await rota("GET", "hours?start=" + WEEK, undefined, cookie),
      await rota("GET", `hours?start=${WEEK}&format=csv`, undefined, cookie),
      await rota("GET", "hours?month=2030-01&format=csv", undefined, cookie),
      await rota("GET", "suggest?shift=" + s.id, undefined, cookie),
      await rota("PUT", "people/" + ids.Alex, { contractHours: 40 }, cookie),
    ];
    for (const r of refused) { assert.equal(r.status, 403, r.text); assert.equal(r.body.code, "permission_denied"); }
  }
  assert.equal((await rota("PUT", "sites/cafe", { opensAt: "07:00", closesAt: "17:00", minPeople: 2 }, ALEX)).status, 403);
  assert.equal((await rota("PATCH", "shifts/" + s.id, { start: "08:00" }, ADMIN)).status, 200, "admins can");
  assert.equal((await rota("DELETE", "shifts/" + s.id, undefined, ADMIN)).status, 200, "admins can");
});

test("shift create retries reserve one write per admin and draft, even when requests race", async () => {
  const week = "2037-01-05";
  const otherAdmin = await signUp("Rota Admin", "rota-admin", "admin");
  const input = { site: "cafe", day: week, start: "09:00", end: "12:00", userId: ids.Alex, requestKey: "shift-create-fixture" };
  const read = async () => (await rota("GET", "week?start=" + week)).body;
  assert.equal((await reviewedWeekWrite(rota, "week/publish", { week })).status, 200);
  const [first, retry] = await Promise.all([
    addShift(input),
    addShift(input),
  ]);
  assert.deepEqual(retry.shift, first.shift);
  const original = first.shift;
  const published = await read();
  assert.equal(published.edits, 1);
  assert.deepEqual(published.shifts.map(shift => shift.id), [original.id]);

  const refused = await rota("POST", "shifts", input, ALEX);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.shift, undefined);
  const editedDraft = await rota("POST", "shifts", { ...input, note: "Edited during recovery" });
  assert.equal(editedDraft.status, 409);
  assert.equal(editedDraft.body.code, "shift_already_created");
  assert.deepEqual(editedDraft.body.shift, original);
  assert.equal((await read()).edits, 1);

  const distinct = await addShift({ ...input, requestKey: "another-shift-fixture" });
  const separateActor = await addShift(input, otherAdmin);
  assert.equal(new Set([distinct.shift.id, separateActor.shift.id, original.id]).size, 3);
  assert.equal((await read()).edits, 3);
  const patch = await rota("PATCH", "shifts/" + original.id, { note: "Updated from the rota", ifUpdatedAt: original.updatedAt });
  assert.equal(patch.status, 200, patch.text);
  const stale = await rota("POST", "shifts", input);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "shift_already_created");
  assert.deepEqual(stale.body.shift, patch.body.shift);
  const removed = await rota("DELETE", "shifts/" + original.id + "?ifUpdatedAt=" + patch.body.shift.updatedAt);
  assert.equal(removed.status, 200, removed.text);
  const afterDelete = await rota("POST", "shifts", input);
  assert.equal(afterDelete.status, 409);
  assert.equal(afterDelete.body.code, "shift_create_removed");
  const final = await read();
  assert.equal(final.edits, 5);
  assert.deepEqual(new Set(final.shifts.map(shift => shift.id)), new Set([distinct.shift.id, separateActor.shift.id]));
});

test("validation: bad site, date, times, closed day, unknown person", async () => {
  const bad = [
    { site: "moon", day: MON, start: "09:00", end: "12:00" },
    { site: "cafe", day: "2030-02-30", start: "09:00", end: "12:00" },
    { site: "cafe", day: MON, start: "12:00", end: "09:00" },
    { site: "cafe", day: MON, start: "9am", end: "12:00" },
    { site: "cafe", day: SUN, start: "09:00", end: "12:00" }, // the Cafe is closed on Sundays
    { site: "cafe", day: MON, start: "09:00", end: "12:00", userId: "nobody" },
    { site: "cafe", day: MON, start: "09:00", end: "12:00", breakMins: 400 },
    { site: "cafe", day: MON, start: "09:00", end: "12:00", job: "sweeps" },
  ];
  for (const b of bad) {
    const r = await rota("POST", "shifts", b, ADMIN);
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.equal(r.body.code, "invalid_argument");
  }
  assert.match((await rota("POST", "shifts", bad[4], ADMIN)).body.message, /closed on Sundays/);
  // A save doesn't work out the week's problems unless asked (?with=problems): the page redraws the week anyway.
  const plain = await rota("POST", "shifts", { site: "cafe", day: MON, start: "09:00", end: "12:00" }, ADMIN);
  assert.equal(plain.status, 200, plain.text);
  assert.equal(plain.body.problems, undefined);
  assert.equal(plain.body.week, WEEK);
  await rota("DELETE", "shifts/" + plain.body.shift.id, undefined, ADMIN);
  // A day closed in the diary (Today → closed, or a planned closure) is closed on the rota too.
  await req("POST", "/api/db/set", { path: `sites/cafe/days/${TUE}`, data: { date: TUE, closed: { reason: "Boiler repair", by: "web:Will Owner", at: 1 } } });
  const r = await rota("POST", "shifts", { site: "cafe", day: TUE, start: "09:00", end: "12:00" }, ADMIN);
  assert.equal(r.status, 400);
  assert.match(r.body.message, /Boiler repair/);
  const w = await rota("GET", "week?start=" + WEEK, undefined, ADMIN);
  const cafe = w.body.sites.find((x) => x.id === "cafe");
  assert.equal(cafe.open[1], false);
  assert.equal(cafe.closedWhy[1], "Boiler repair");
  assert.deepEqual([w.body.sites.find((x) => x.id === "factory").inUse, w.body.sites.find((x) => x.id === "factory").adHoc], [true, true], "the Factory needs no diary");
  await req("POST", "/api/db/set", { path: `sites/cafe/days/${TUE}`, data: { date: TUE, closed: null } });
});

test("the Factory and the Office: shifts any day, no diary, no opening hours or minimum cover", async () => {
  const W = "2030-03-04"; // Mon; the Cafe is closed on Sundays, these aren't
  const sun = "2030-03-10";
  const f = await addShift({ site: "factory", day: sun, start: "07:00", end: "15:00", userId: ids.Priya });
  const o = await addShift({ site: "office", day: W, start: "09:00", end: "13:00", userId: ids.Priya, breakMins: 0 });
  assert.ok(f.shift && o.shift);
  const w = (await rota("GET", "week?start=" + W, undefined, ADMIN)).body;
  for (const id of ["factory", "office"]) {
    const site = w.sites.find((x) => x.id === id);
    assert.deepEqual([site.inUse, site.adHoc, site.minPeople, site.open.every(Boolean)], [true, true, 0, true], id);
  }
  assert.equal(w.sites.find((x) => x.id === "office").name, "Office");
  assert.ok(!w.problems.some((p) => ["closed", "short_cover"].includes(p.kind) && ["factory", "office"].includes(p.site)), JSON.stringify(w.problems));
  // No opening hours or minimum to set for them.
  assert.equal((await rota("PUT", "sites/office", { opensAt: "09:00", closesAt: "17:00", minPeople: 1 }, ADMIN)).status, 400);
  const sites = (await rota("GET", "sites", undefined, ADMIN)).body.sites;
  assert.deepEqual(sites.filter((s) => s.adHoc).map((s) => s.id), ["factory", "office"]);
  // Hours count them like any other site.
  const h = (await rota("GET", "hours?start=" + W, undefined, ADMIN)).body;
  assert.equal(h.people.find((p) => p.userId === ids.Priya).sites.office, 4);
  assert.equal(h.siteTotals.factory, 7.5);
  for (const x of [f, o]) await rota("DELETE", "shifts/" + x.shift.id, undefined, ADMIN);
});

test("checks: every kind of problem", async () => {
  const W = "2030-02-04"; // a clean week
  const d = (i) => { const x = new Date(W + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + i); return x.toISOString().slice(0, 10); };
  await rota("PUT", "sites/asg", { opensAt: "08:00", closesAt: "12:00", minPeople: 2 }, MGR);
  await rota("PUT", "people/" + ids.Sam, { contractHours: 10 }, ADMIN);
  await rota("PUT", "people/" + ids.Priya, { contractMin: 16, contractMax: 30 }, ADMIN);
  await rota("POST", "time-off", { userId: ids.Priya, from: d(2), to: d(2), reason: "Holiday" }, ADMIN);
  await addShift({ site: "asg", day: d(0), start: "08:00", end: "12:00", job: "opens", userId: null }); // open shift
  await addShift({ site: "asg", day: d(1), start: "08:00", end: "16:00", job: "opens", userId: ids.Sam, breakMins: 0 }); // 8h, no break
  await addShift({ site: "cafe", day: d(1), start: "10:00", end: "14:00", job: "closes", userId: ids.Sam }); // clash across sites
  await addShift({ site: "asg", day: d(2), start: "08:00", end: "12:00", job: "opens", userId: ids.Priya }); // on time off
  await addShift({ site: "asg", day: d(3), start: "17:00", end: "22:00", userId: ids.Alex, job: "closes" });
  const last = await addShift({ site: "asg", day: d(4), start: "06:00", end: "10:00", userId: ids.Alex, job: "opens" }); // 8h rest
  const ks = kinds(last.problems);
  for (const k of ["open_shift", "clash", "time_off", "short_cover", "overtime", "rest", "break", "under_contract"]) assert.ok(ks.includes(k), "has " + k + ": " + ks.join(","));
  const clash = last.problems.find((p) => p.kind === "clash");
  assert.match(clash.message, /Sam is at (ASG and Cafe|Cafe and ASG) on Tuesday/);
  assert.equal(last.problems.find((p) => p.kind === "overtime").userId, ids.Sam);
  assert.match(last.problems.find((p) => p.kind === "overtime").message, /Sam has 1.5h overtime \(11.5h, contract 10h\)/);
  assert.match(last.problems.find((p) => p.kind === "under_contract" && p.userId === ids.Priya).message, /Priya has 3.5h, 12.5h short of their 16h minimum/);
  assert.ok(!last.problems.some((p) => p.kind === "no_opener" || p.kind === "no_closer"), "no checks for who opens or closes");
  // Errors come first.
  const sev = last.problems.map((p) => p.severity);
  assert.deepEqual(sev, [...sev].sort((a, b) => ["error", "warn", "info"].indexOf(a) - ["error", "warn", "info"].indexOf(b)));
});

test("publishing: staff see a week only once it's published; later changes are counted", async () => {
  const W = "2030-03-04";
  const s = (await addShift({ site: "cafe", day: W, start: "07:00", end: "15:00", userId: ids.Alex, job: "opens" })).shift;
  let staff = await rota("GET", "week?start=" + W, undefined, ALEX);
  assert.equal(staff.body.published, false);
  assert.deepEqual(staff.body.shifts, []);
  assert.deepEqual(staff.body.problems, []);
  assert.deepEqual(staff.body.people.map((p) => p.id), [ids.Alex], "the people list contains only the signed-in employee");
  assert.deepEqual((await rota("GET", `mine?from=${W}&to=${W}`, undefined, ALEX)).body.shifts, []);
  assert.equal((await rota("GET", `today?site=cafe&day=${W}`, undefined, ALEX)).body.published, false);
  await reviewedWeekWrite(rota, "week/publish", { week: W }, ADMIN);
  staff = await rota("GET", "week?start=" + W, undefined, ALEX);
  assert.equal(staff.body.published, true);
  assert.equal(staff.body.shifts.length, 1);
  assert.equal((await rota("GET", `mine?from=${W}&to=${W}`, undefined, ALEX)).body.shifts.length, 1);
  const today = await rota("GET", `today?site=cafe&day=${W}`, undefined, ALEX);
  assert.deepEqual(today.body.shifts.map((x) => [x.name, x.me, x.job]), [["Alex Brown", true, "opens"]]);
  await rota("PATCH", "shifts/" + s.id, { end: "14:00" }, ADMIN);
  await addShift({ site: "cafe", day: W, start: "11:00", end: "18:00", job: "closes" });
  const mgr = await rota("GET", "week?start=" + W, undefined, ADMIN);
  assert.equal(mgr.body.changesSincePublish, 2);
  assert.equal((await rota("GET", "week?start=" + W, undefined, ALEX)).body.shifts.length, 2, "staff see live shifts of a published week");
  await reviewedWeekWrite(rota, "week/publish", { week: W }, ADMIN);
  assert.equal((await rota("GET", "week?start=" + W, undefined, ADMIN)).body.changesSincePublish, 0);
});

test("copy last week: closed days skipped, and it won't overwrite without replace", async () => {
  const A = "2030-04-01", B = "2030-04-08";
  await addShift({ site: "cafe", day: A, start: "07:00", end: "15:00", userId: ids.Alex });
  await addShift({ site: "asg", day: "2030-04-07", start: "08:00", end: "12:00", userId: ids.Sam }); // a Sunday
  // The Cafe's Monday the next week is a planned closure.
  await req("POST", "/api/db/set", { path: "sites/cafe/days/2030-04-08", data: { date: "2030-04-08", closed: { reason: "Easter Monday", by: "x", at: 1 } } });
  const r = await reviewedWeekWrite(rota, "week/copy", { from: A, to: B }, ADMIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.copied, 1);
  assert.equal(r.body.skipped.length, 1);
  assert.match(r.body.skipped[0].reason, /Easter Monday/);
  const again = await reviewedWeekWrite(rota, "week/copy", { from: A, to: B }, ADMIN);
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "conflict");
  assert.equal((await reviewedWeekWrite(rota, "week/copy", { from: A, to: B, replace: true }, ADMIN)).body.replaced, 1);
});

test("claims and covers: employees request for themselves; admins handle cross-person decisions", async () => {
  // Two weeks from now: open shifts are listed for the next six weeks.
  const t = new Date(); t.setUTCDate(t.getUTCDate() + 14 - ((t.getUTCDay() + 6) % 7));
  const W = t.toISOString().slice(0, 10);
  const open = (await addShift({ site: "cafe", day: W, start: "11:00", end: "18:00", job: "closes" })).shift;
  const unpublished = await rota("POST", "requests", { kind: "claim", shiftId: open.id }, ALEX);
  assert.equal(unpublished.status, 400, "cannot claim from an unpublished week");
  await reviewedWeekWrite(rota, "week/publish", { week: W }, ADMIN);
  const offered = (await rota("GET", "open", undefined, ALEX)).body.shifts.map((s) => s.id);
  assert.ok(offered.includes(open.id), "Alex sees the unassigned opportunity");
  const claim = await rota("POST", "requests", { kind: "claim", shiftId: open.id }, ALEX);
  assert.equal(claim.status, 200, claim.text);
  for (const [cookie, expected] of [[ALEX, [true, false]], [SAM, [false, true]]]) {
    const slot = (await rota("GET", "open", undefined, cookie)).body.shifts.find(s => s.id === open.id);
    assert.deepEqual([slot.asked, slot.takenBySomeone], expected);
  }
  assert.equal((await rota("POST", "requests", { kind: "claim", shiftId: open.id }, SAM)).body.code, "conflict", "a second claim is refused");
  for (const cookie of [ALEX, MGR]) assert.equal((await rota("PATCH", "requests/" + claim.body.request.id, { action: "approve" }, cookie)).status, 403);
  const ok = await rota("PATCH", "requests/" + claim.body.request.id, { action: "approve" }, ADMIN);
  assert.equal(ok.body.request.status, "approved");
  assert.equal((await rota("GET", "week?start=" + W, undefined, ADMIN)).body.shifts.find((s) => s.id === open.id).userId, ids.Alex);
  assert.equal((await rota("POST", "requests", { kind: "claim", shiftId: open.id }, SAM)).status, 403, "an assigned colleague shift is private before conflict checks");

  assert.equal((await rota("POST", "requests", { kind: "cover", shiftId: open.id, toUserId: ids.Priya, message: "Wedding" }, ALEX)).status, 403, "employees cannot target another employee");
  // Asking for cover is switched off for staff and managers; ones made before can still be cancelled or settled.
  for (const cookie of [ALEX, MGR]) {
    const off = await rota("POST", "requests", { kind: "cover", shiftId: open.id, message: "Own cover request" }, cookie);
    assert.equal(off.status, 403, off.text);
  }
  const cancelledId = seedCover(open.id, ids.Alex, "Own cover request");
  assert.equal((await rota("PATCH", "requests/" + cancelledId, { action: "cancel" }, ALEX)).body.request.status, "cancelled");
  const cover = { body: { request: { id: seedCover(open.id, ids.Alex) } } };
  for (const cookie of [SAM, MGR]) {
    assert.equal((await rota("PATCH", "requests/" + cover.body.request.id, { action: "accept" }, cookie)).status, 403, "cross-person acceptance requires an admin");
    assert.equal((await rota("PATCH", "requests/" + cover.body.request.id, { action: "decline" }, cookie)).status, 403);
  }
  assert.equal((await rota("PATCH", "requests/" + cover.body.request.id, { action: "approve" }, ADMIN)).body.code, "conflict", "not accepted yet");
  assert.equal((await rota("PATCH", "requests/" + cover.body.request.id, { action: "accept" }, ADMIN)).body.request.status, "accepted");
  assert.equal((await rota("PATCH", "requests/" + cover.body.request.id, { action: "approve" }, ADMIN)).body.request.status, "approved");
  assert.equal((await rota("GET", "week?start=" + W, undefined, ADMIN)).body.shifts.find((s) => s.id === open.id).userId, ids.Will);

  // An employee can claim an unassigned shift; approval still checks their own clashes.
  const second = (await addShift({ site: "cafe", day: W, start: "09:00", end: "13:00" })).shift;
  const samClaim = await rota("POST", "requests", { kind: "claim", shiftId: second.id }, SAM);
  assert.equal(samClaim.status, 200, samClaim.text);
  await addShift({ site: "asg", day: W, start: "12:00", end: "16:00", userId: ids.Sam });
  const refused = await rota("PATCH", "requests/" + samClaim.body.request.id, { action: "approve" }, ADMIN);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "conflict");
  assert.equal((await rota("PATCH", "requests/" + samClaim.body.request.id, { action: "cancel" }, SAM)).body.request.status, "cancelled");
  assert.equal((await rota("POST", "requests", { kind: "cover", shiftId: open.id }, SAM)).status, 403, "only your own shifts");
});
test("open shifts respect a person's existing shift, partial leave and legacy full-day leave", async () => {
  const today = (await rota("GET", "me", undefined, ALEX)).body.today;
  const future = offset => new Date(Date.parse(today + "T12:00:00Z") + offset * 864e5).toISOString().slice(0, 10);
  const day = future(30), next = future(31);
  const slot = async (day, start, end, userId = null) => (await addShift({ site: "office", day, start, end, userId, breakMins: 0 })).shift.id;
  await slot(day, "08:00", "12:00", ids.Alex);
  const clash = await slot(day, "11:30", "12:30");
  const between = await slot(day, "12:00", "13:00");
  const duringLeave = await slot(day, "12:30", "14:30");
  const afterLeave = await slot(day, "14:00", "15:00");
  const nextDay = await slot(next, "10:00", "11:00");
  srv.sql(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,from_time,to_time) VALUES
    ('open-partial','${ids.Alex}','${day}','${day}','','approved',1,'13:00','14:00'),
    ('open-legacy','${ids.Alex}','${next}','${next}','','approved',1,'13:00',NULL)`);
  for (const week of [day, next]) await reviewedWeekWrite(rota, "week/publish", { week });
  const opportunities = [clash, between, duringLeave, afterLeave, nextDay];
  const visible = async cookie => (await rota("GET", "open", undefined, cookie)).body.shifts.map(s => s.id).filter(id => opportunities.includes(id));
  assert.deepEqual(await visible(ALEX), [between, afterLeave]);
  assert.deepEqual(await visible(SAM), opportunities);
  const claim = shiftId => rota("POST", "requests", { kind: "claim", shiftId }, ALEX);
  assert.match((await claim(duringLeave)).text, /approved time off/);
  const eligible = await claim(afterLeave);
  assert.equal(eligible.status, 200, eligible.text);
  const approved = await rota("PATCH", "requests/" + eligible.body.request.id, { action: "approve" });
  assert.equal(approved.status, 200, approved.text);
});

test("pickup checks London finish, adjacent-day rest, site, pattern and new conflicts at approval", async () => {
  const staff = await signUp("Casey Pickup", "pickup-casey", "staff");
  const uid = (await rota("GET", "me", undefined, staff)).body.user.id;
  const now = new Date();
  const today = (await rota("GET", "me", undefined, staff)).body.today;
  const londonTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const date = n => new Date(Date.parse(today + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  const slot = async (day, start, end, userId, site = "office") =>
    (await addShift({ site, day, start, end, userId, breakMins: 0 })).shift.id;
  const claim = id => rota("POST", "requests", { kind: "claim", shiftId: id }, staff);
  const open = async () => new Set((await rota("GET", "open", undefined, staff)).body.shifts.map(s => s.id));
  const ended = await slot(londonTime >= "00:01" ? today : date(-1), "00:00", "00:01");
  const first = date(15), second = date(16), third = date(17), fourth = date(18);
  const previous = await slot(first, "21:00", "23:00", uid);
  const tooEarly = await slot(second, "08:00", "09:00");
  const exactRest = await slot(second, "10:00", "11:00");
  const nextDayConflict = await slot(third, "21:00", "22:00");
  const wrongSite = await slot(third, "08:00", "10:00", null, "asg");
  const offPattern = await slot(fourth, "08:00", "10:00");
  const key = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(fourth + "T12:00:00Z").getUTCDay()];
  assert.equal((await rota("PUT", "people/" + uid, { sites: ["office"], pattern: { [key]: "off" } })).status, 200);
  for (const week of new Set([today, date(-1), first, second, third, fourth])) {
    assert.equal((await reviewedWeekWrite(rota, "week/publish", { week })).status, 200);
  }
  await slot(fourth, "07:00", "08:00", uid);
  const initially = await open();
  for (const id of [ended, tooEarly, nextDayConflict, wrongSite, offPattern]) assert.equal(initially.has(id), false, id);
  assert.equal(initially.has(exactRest), true);
  assert.equal((await claim(ended)).status, 400);
  srv.sql(`INSERT INTO rota_requests(id,kind,shift_id,from_user,taker,message,status,created_at)
    VALUES ('pickup-ended-before-approval','claim','${ended}','${uid}','${uid}','','open',1)`);
  const tooLate = await rota("PATCH", "requests/pickup-ended-before-approval", { action: "approve" });
  assert.equal(tooLate.status, 409, tooLate.text);
  assert.match(tooLate.text, /already happened/);
  for (const id of [tooEarly, nextDayConflict]) assert.match((await claim(id)).text, /less than 11 hours/);
  assert.match((await claim(wrongSite)).text, /usually work at ASG/);
  assert.match((await claim(offPattern)).text, /usually work on/);

  const asked = await claim(exactRest);
  assert.equal(asked.status, 200, asked.text);
  const path = "requests/" + asked.body.request.id;
  const edited = await rota("PATCH", "shifts/" + previous, { end: "23:30" });
  assert.equal(edited.status, 200, edited.text);
  const refused = await rota("PATCH", path, { action: "approve" });
  assert.equal(refused.status, 409, refused.text);
  assert.match(refused.text, /less than 11 hours/);
  assert.equal((await rota("PATCH", "shifts/" + previous, { end: "23:00" })).status, 200);
  const approved = await rota("PATCH", path, { action: "approve" });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.request.status, "approved");
});

test("week checks and Prepare expose the same leave-adjusted opening gaps", async () => {
  const today = (await rota("GET", "me")).body.today;
  const monday = new Date(today + "T12:00:00Z");
  monday.setUTCDate(monday.getUTCDate() + 56 - ((monday.getUTCDay() + 6) % 7));
  const next = new Date(monday.getTime() + 864e5).toISOString().slice(0, 10);
  const week = monday.toISOString().slice(0, 10);
  const site = await rota("PUT", "sites/cafe", { opensAt: "08:00", closesAt: "16:00", minPeople: 1 });
  assert.equal(site.status, 200, site.text);
  for (const day of [week, next]) await addShift({ site: "cafe", day, userId: ids.Alex, start: "08:00", end: "16:00" });
  srv.sql(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind,from_time,to_time) VALUES
    ('staffing-holiday','${ids.Alex}','${week}','${week}','','approved',1,'annual',NULL,NULL),
    ('staffing-partial','${ids.Alex}','${next}','${next}','','approved',1,'annual','10:15','12:45')`);
  const isTarget = p => p.site === "cafe" && [week, next].includes(p.day);
  const { body: view } = await rota("GET", "week?start=" + week);
  const gaps = view.problems.filter(p => p.kind === "short_cover" && isTarget(p));
  assert.deepEqual(gaps.map(({ from, until, people, minPeople }) => [from, until, people, minPeople]),
    [["08:00", "16:00", 0, 1], ["10:15", "12:45", 0, 1]]);
  const preview = await rota("GET", "week/prepare?start=" + week);
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(preview.body.coverage.filter(isTarget).map(p => p.message), gaps.map(p => p.message));
});

async function signInAgain(username) {
  const r = await fetch(srv.base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: username + "-own-pass" }) });
  assert.equal(r.status, 200);
  return cookieOf(r);
}

test("suggestions: clashing and on-leave people can't be picked; best fit first; overtime flagged; no training check", async () => {
  const W = "2030-06-03";
  await rota("PUT", "people/" + ids.Alex, { contractHours: 40 }, ADMIN);
  await rota("PUT", "people/" + ids.Sam, { contractHours: 4 }, ADMIN);
  await rota("PUT", "people/" + ids.Priya, { contractHours: 30 }, ADMIN);
  await addShift({ site: "asg", day: W, start: "08:00", end: "12:00", userId: ids.Alex });
  await rota("POST", "time-off", { userId: ids.George, from: W, to: W, reason: "Holiday" }, ADMIN);
  const s = (await addShift({ site: "cafe", day: W, start: "09:00", end: "15:00", job: "closes" })).shift;
  const r = await rota("GET", "suggest?shift=" + s.id, undefined, ADMIN);
  assert.equal(r.status, 200, r.text);
  const by = Object.fromEntries(r.body.candidates.map((c) => [c.name.split(" ")[0], c]));
  assert.equal(by.Alex.selectable, false, "Alex clashes");
  assert.ok(by.Alex.flags.some((f) => f.kind === "clash"));
  assert.equal(by.George.selectable, false, "George is on time off");
  assert.ok(by.Sam.flags.some((f) => f.kind === "overtime"));
  assert.equal(by.Sam.overtimeIfGiven, 1.5);
  assert.ok(r.body.candidates.every((c) => c.flags.every((f) => f.kind !== "untrained")), "everyone is trained on opening and closing");
  assert.equal(r.body.candidates[0].best, true);
  assert.equal(r.body.candidates[0].selectable, true);
  assert.equal(r.body.candidates.filter((c) => c.best).length, 1);
  const lastSelectable = r.body.candidates.map((c) => c.selectable).lastIndexOf(true);
  assert.ok(r.body.candidates.slice(lastSelectable + 1).every((c) => !c.selectable), "people who can't take it come last");
});

test("suggestions: people based at the shift's site come before others who can do it, then fairest first", async () => {
  const W = "2030-06-10";
  for (const id of [ids.Alex, ids.Sam, ids.Priya, ids.George]) await rota("PUT", "people/" + id, { contractHours: 30, primarySite: null, sites: [] }, ADMIN);
  // Alex is furthest below contract, but Priya is based at the Cafe.
  await addShift({ site: "asg", day: "2030-06-11", start: "08:00", end: "16:00", userId: ids.Priya });
  await addShift({ site: "asg", day: "2030-06-12", start: "08:00", end: "16:00", userId: ids.Priya });
  const set = await rota("PUT", "people/" + ids.Priya, { primarySite: "cafe", sites: ["asg"] }, ADMIN);
  assert.equal(set.status, 200, set.text);
  const s = (await addShift({ site: "cafe", day: W, start: "09:00", end: "13:00" })).shift;
  const r = await rota("GET", "suggest?shift=" + s.id, undefined, ADMIN);
  assert.equal(r.status, 200, r.text);
  const first = r.body.candidates[0];
  assert.equal(first.name.split(" ")[0], "Priya");
  assert.equal(first.primarySite, true);
  assert.equal(first.best, true);
  assert.ok(r.body.candidates.slice(1).every((c) => !c.primarySite));
  // At another site she's ranked on fair hours like everyone else.
  const elsewhere = (await addShift({ site: "roastery", day: W, start: "14:00", end: "17:00" })).shift;
  const r2 = await rota("GET", "suggest?shift=" + elsewhere.id, undefined, ADMIN);
  assert.ok(r2.body.candidates.every((c) => !c.primarySite));
  assert.notEqual(r2.body.candidates[0].name.split(" ")[0], "Priya", "she has the most hours that week");
});

test("hours and the CSV", async () => {
  const W = "2030-07-01";
  await rota("PUT", "people/" + ids.Alex, { contractHours: 10 }, ADMIN);
  await addShift({ site: "cafe", day: W, start: "07:00", end: "15:00", userId: ids.Alex, breakMins: 30 }); // 7.5h
  await addShift({ site: "asg", day: "2030-07-02", start: "09:00", end: "13:00", userId: ids.Alex, breakMins: 0 }); // 4h
  await addShift({ site: "asg", day: "2030-07-02", start: "13:00", end: "17:00", breakMins: 0 }); // open: not counted
  const r = await rota("GET", "hours?start=" + W, undefined, ADMIN);
  const alex = r.body.people.find((p) => p.name === "Alex Brown");
  assert.equal(alex.rotaHours, 11.5);
  assert.equal(alex.overtime, 1.5);
  assert.equal(alex.contractMin, 10);
  assert.equal(alex.contractMax, 10);
  assert.deepEqual(alex.sites, { roastery: 0, cafe: 7.5, asg: 4, factory: 0, office: 0 });
  assert.equal(r.body.siteTotals.asg, 4);
  assert.equal(r.body.openHours, 4);
  const csv = await rota("GET", `hours?start=${W}&format=csv`, undefined, ADMIN);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  const lines = csv.text.trim().split(/\r\n/);
  assert.equal(lines[0], "name,role,contract_min,contract_max,planned_hours,rota_hours,overtime,short_of_min,roastery,cafe,asg,factory,office");
  assert.ok(lines.includes("Alex Brown,staff,10,10,11.5,11.5,1.5,0,0,7.5,4,0,0"), csv.text);
});

test("a month's hours for payroll: weekly overtime allocated to the dates worked, time off, and the CSVs", async () => {
  // Whole-week context establishes overtime, then each shift belongs to its calendar month.
  await rota("PUT", "people/" + ids.Priya, { contractHours: 8 }, ADMIN);
  await addShift({ site: "asg", day: "2030-09-30", start: "09:00", end: "15:00", userId: ids.Priya, breakMins: 0 }); // 6h, September
  await addShift({ site: "cafe", day: "2030-10-01", start: "09:00", end: "14:00", userId: ids.Priya, breakMins: 0 }); // 5h: week 11h → 3h overtime
  await addShift({ site: "cafe", day: "2030-10-29", start: "08:00", end: "18:30", userId: ids.Priya, breakMins: 30 }); // 10h, including 2h overtime worked in October
  const now = Date.now();
  await srv.sqlAsync(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind,from_time,to_time) VALUES
    ('mo-sick','${ids.Priya}','2030-10-07','2030-10-09','','approved',${now},'sick',NULL,NULL),
    ('mo-hol','${ids.Priya}','2030-10-14','2030-10-15','','approved',${now},'annual',NULL,NULL),
    ('mo-old','${ids.Sam}','2030-10-30','2030-11-02','','approved',${now},'legacy',NULL,NULL),
    ('mo-no','${ids.Priya}','2030-10-20','2030-10-20','','declined',${now},'unpaid',NULL,NULL)`);
  await srv.sqlAsync(`INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES ('mo-hol','2030-10-14',100,'days','2030-04-01'),('mo-hol','2030-10-15',50,'days','2030-04-01')`);
  const r = await rota("GET", "hours?month=2030-10", undefined, ADMIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.from, "2030-10-01"); assert.equal(r.body.to, "2030-10-31");
  const priya = r.body.people.find((p) => p.userId === ids.Priya);
  assert.equal(priya.hours, 15);
  assert.equal(priya.overtime, 5, "3h on 1 Oct plus 2h on 29 Oct; weekly thresholds include preceding days");
  assert.equal(priya.basicHours, 10);
  assert.deepEqual(priya.sites, { roastery: 0, cafe: 15, asg: 0, factory: 0, office: 0 });
  assert.equal(priya.sickDays, 3); assert.equal(priya.sickDates, "Mon 7 Oct, Tue 8 Oct, Wed 9 Oct");
  assert.deepEqual(priya.sickDayList, [{ date: "2030-10-07", half: false }, { date: "2030-10-08", half: false }, { date: "2030-10-09", half: false }], "each sick day, for payroll");
  assert.equal(priya.holidayDays, 1.5, "the saved holiday charges");
  assert.equal(priya.unpaidDays, 0, "declined time off doesn't count");
  const sam = r.body.people.find((p) => p.userId === ids.Sam);
  assert.equal(sam.holidayDays, 0, "older, unclassified time off isn't assumed to be holiday");
  assert.equal(sam.otherDays, 2); assert.equal(sam.otherDates, "30–31 Oct");
  assert.equal(r.body.otherDays, 2);
  assert.equal(r.body.toCome, "2030-10-01", "a month still to come is all planned");
  assert.ok(r.body.draftWeeks.length > 0);
  assert.equal((await rota("GET", "hours?month=2030-13", undefined, ADMIN)).status, 400);

  assert.equal((await rota("GET", "hours?month=2030-10&format=csv")).status, 409);
  const signed = await rota("POST", "hours/sign-off", { period: "2030-10", version: r.body.signoff.version, acknowledgeWarnings: true });
  assert.equal(signed.status, 200, signed.text);
  const csv = await rota("GET", "hours?month=2030-10&format=csv", undefined, ADMIN);
  assert.match(csv.headers.get("content-disposition"), /payroll-hours-2030-10\.csv/);
  const lines = csv.text.trim().split(/\r\n/);
  assert.equal(lines[0], "Name,\"Hours (actual if amended, otherwise scheduled)\",Basic hours,Overtime hours,Holiday days,Holiday hours,Holiday dates,Sick days,Sick dates,Unpaid days,Unpaid dates,Unauthorised days,Unauthorised dates,Other time off days,Other time off dates,Shifts,Shifts amended,Roastery hours,Cafe hours,ASG hours,Factory hours,Office hours,Contract hours a week,Still employed,Hours source,Planned work hours,Recorded work hours,Unconfirmed shifts,Estimated holiday days,Adjustment from earlier months: hours,Adjustment: basic hours,Adjustment: overtime hours,Adjustment: sick days,Adjustment: sick dates,Adjustment: holiday days,Adjustment: holiday hours,Adjustment: unpaid days,Adjustment: unauthorised days,Adjustment notes");
  assert.ok(lines.includes("Priya Shah,15,10,5,1.5,0,14–15 Oct,3,\"Mon 7 Oct, Tue 8 Oct, Wed 9 Oct\",0,,0,,0,,2,0,0,15,0,0,0,8,Yes,\"Scheduled, not confirmed\",15,0,2,0,,,,,,,,,,"), csv.text);
  const shifts = await rota("GET", "hours?month=2030-10&format=shifts", undefined, ADMIN);
  const rows = shifts.text.trim().split(/\r\n/);
  assert.equal(rows[0], "Date,Name,Site,Planned start,Planned finish,Planned break (min),Actual start,Actual finish,Actual break (min),Paid hours (actual or scheduled),Amended because,Hours source");
  assert.ok(rows.includes("2030-10-29,Priya Shah,Cafe,08:00,18:30,30,,,,10,,\"Scheduled, not confirmed\""), shifts.text);
  assert.ok(!rows.some((l) => l.startsWith("2030-09-30")), "September's shift isn't in October's list");
});

test("changes to a signed-off month are carried into the next month's payroll, once", async () => {
  // October 2030 was signed off above, with Priya's 10h shift on Tue 29 Oct paid as scheduled. She then reports sick:
  // she went home after an hour.
  const shift = srv.sql(`SELECT id FROM rota_shifts WHERE user_id='${ids.Priya}' AND day='2030-10-29'`)[0].id;
  await srv.sqlAsync(`UPDATE rota_shifts SET actual_start='08:00', actual_end='09:00', actual_break=0, adjust_note='Went home sick at 09:00' WHERE id='${shift}'`);
  await srv.sqlAsync(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind,from_time,to_time) VALUES
    ('late-sick','${ids.Priya}','2030-10-29','2030-10-29','','approved',${Date.now()},'sick',NULL,NULL)`);
  const oct = await rota("GET", "hours?month=2030-10", undefined, ADMIN);
  assert.equal(oct.body.signoff.status, "changed");
  assert.equal(oct.body.carriedInto, "2030-11");
  const octCsv = await rota("GET", "hours?month=2030-10&format=csv", undefined, ADMIN);
  assert.equal(octCsv.status, 200, "October's signed-off CSV, as submitted, still downloads");
  assert.ok(octCsv.text.includes("Priya Shah,15,10,5,"), "with the figures that were signed off");

  const nov = await rota("GET", "hours?month=2030-11", undefined, ADMIN);
  assert.equal(nov.status, 200, nov.text);
  const adj = nov.body.adjustments.find((a) => a.userId === ids.Priya);
  assert.equal(adj.period, "2030-10");
  assert.equal(adj.hours, -9);
  assert.equal(adj.overtime, -2, "the week's overtime falls with it");
  assert.equal(adj.basicHours, -7);
  assert.equal(adj.sickDays, 1);
  assert.deepEqual(adj.sickAdded, ["2030-10-29"]);
  assert.match(adj.note, /^October: off sick Tue 29 Oct; −9h worked/);
  assert.equal(nov.body.people.find((p) => p.userId === ids.Priya).adjustments.length, 1, "on Priya's row, even with no November shifts");
  const signed = await rota("POST", "hours/sign-off", { period: "2030-11", version: nov.body.signoff.version, acknowledgeWarnings: true });
  assert.equal(signed.status, 200, signed.text);
  const novCsv = (await rota("GET", "hours?month=2030-11&format=csv", undefined, ADMIN)).text;
  assert.ok(novCsv.split(/\r\n/).find((l) => l.startsWith("Priya Shah,")).endsWith(',-9,-7,-2,1,Tue 29 Oct,0,0,0,0,"October: off sick Tue 29 Oct; −9h worked (−7h basic, −2h overtime)"'), novCsv);

  // Carried once: December has nothing from October until October changes again.
  assert.deepEqual((await rota("GET", "hours?month=2030-12", undefined, ADMIN)).body.adjustments, []);
  await srv.sqlAsync(`DELETE FROM rota_time_off WHERE id='late-sick'`);
  const dec = await rota("GET", "hours?month=2030-12", undefined, ADMIN);
  const again = dec.body.adjustments.find((a) => a.userId === ids.Priya);
  assert.equal(again.hours, 0, "the hours were already carried into November");
  assert.equal(again.sickDays, -1);
  assert.deepEqual(again.sickRemoved, ["2030-10-29"]);
  assert.equal((await rota("GET", "hours?month=2030-11", undefined, ADMIN)).body.carriedInto, "2030-12");
});

test("opening hours by day: Sundays and Saturdays can differ, and cover is checked against them", async () => {
  const W = "2030-09-02"; // Monday
  const d = (i) => { const x = new Date(W + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + i); return x.toISOString().slice(0, 10); };
  const put = await rota("PUT", "sites/asg", { opensAt: "07:00", closesAt: "18:00", minPeople: 1, dayHours: { sat: { opensAt: "08:00", closesAt: "16:00" }, sun: { opensAt: "09:00", closesAt: "15:00" } } }, MGR);
  assert.equal(put.status, 200, put.text);
  assert.equal((await rota("PUT", "sites/asg", { opensAt: "07:00", closesAt: "18:00", dayHours: { sun: { opensAt: "15:00", closesAt: "09:00" } } }, MGR)).status, 400);
  assert.equal((await rota("PUT", "sites/asg", { opensAt: "07:00", closesAt: "18:00", dayHours: { someday: { opensAt: "09:00", closesAt: "15:00" } } }, MGR)).status, 400);
  assert.equal((await rota("PUT", "sites/asg", { opensAt: "07:00", closesAt: "18:00", minPeople: 1 }, ALEX)).status, 403);
  // Saving without dayHours keeps them.
  await rota("PUT", "sites/asg", { opensAt: "07:00", closesAt: "18:00", minPeople: 1 }, MGR);
  const sites = (await rota("GET", "sites", undefined, MGR)).body.sites;
  assert.deepEqual(sites.find((x) => x.id === "asg").dayHours, { sat: { opensAt: "08:00", closesAt: "16:00" }, sun: { opensAt: "09:00", closesAt: "15:00" } });
  await addShift({ site: "asg", day: d(5), start: "09:00", end: "16:00", userId: ids.Sam, job: "opens" }); // Saturday, an hour late
  const r = await addShift({ site: "asg", day: d(6), start: "09:00", end: "15:00", userId: ids.Sam, job: "opens" }); // Sunday, covered
  const short = r.problems.filter((p) => p.kind === "short_cover" && p.site === "asg").map((p) => p.message);
  assert.ok(short.includes("ASG has fewer than 1 person on Saturday 08:00–09:00"), short.join(" | "));
  assert.ok(!short.some((m) => /Sunday/.test(m)), "Sunday is covered for its own hours: " + short.join(" | "));
  const w = await rota("GET", "week?start=" + W, undefined, ADMIN);
  const asg = w.body.sites.find((x) => x.id === "asg");
  assert.deepEqual(asg.hours[0], { opensAt: "07:00", closesAt: "18:00" });
  assert.deepEqual(asg.hours[5], { opensAt: "08:00", closesAt: "16:00" });
  assert.deepEqual(asg.hours[6], { opensAt: "09:00", closesAt: "15:00" });
  // Back to the same hours every day for the other tests.
  await rota("PUT", "sites/asg", { opensAt: "08:00", closesAt: "12:00", minPeople: 2, dayHours: null }, MGR);
  assert.deepEqual((await rota("GET", "sites", undefined, MGR)).body.sites.find((x) => x.id === "asg").dayHours, {});
});

test("My shifts keeps published empty weeks and shows the admin's shift companions only on their day and site", async () => {
  const monday = "2033-01-03", next = "2033-01-10";
  const order = (userId, site, day, start) => addShift({ site, day, start, end: "18:00", breakMins: 0, userId });
  await order(ids.Will, "asg", monday, "07:00");
  await order(ids.Sam, "asg", monday, "08:00");
  await order(null, "asg", monday, "09:00");
  await order(ids.Alex, "cafe", monday, "10:00");
  await order(ids.George, "asg", "2033-01-04", "11:00");
  for (const week of [monday, next]) assert.equal((await reviewedWeekWrite(rota, "week/publish", { week })).status, 200);

  const route = `mine?from=${monday}&to=${next}`;
  const admin = (await rota("GET", route)).body;
  assert.deepEqual(admin.published, [monday, next]);
  assert.deepEqual(admin.shifts.map(s => s.userId), [ids.Will]);
  assert.deepEqual(admin.shifts[0].others.map(s => [s.name, s.open]), [["Sam Okafor", false], ["Open shift", true]]);
  const sam = (await rota("GET", route, undefined, SAM)).body;
  assert.deepEqual(sam.published, [monday, next]);
  assert.deepEqual(sam.shifts.map(s => [s.userId, s.others]), [[ids.Sam, []]]);
  const noShifts = (await rota("GET", `mine?from=${next}&to=${next}`, undefined, SAM)).body;
  assert.deepEqual(noShifts.published, [next]);
  assert.deepEqual(noShifts.weeks, []);
  assert.deepEqual(noShifts.shifts, []);
});

test("contracted hours as a range: overtime over the maximum, marked shift by shift", async () => {
  const W = "2030-10-07"; // Monday
  const d = (i) => { const x = new Date(W + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + i); return x.toISOString().slice(0, 10); };
  assert.equal((await rota("PUT", "people/" + ids.Priya, { contractMin: 30, contractMax: 20 }, ADMIN)).body.code, "invalid_argument");
  let p = await rota("PUT", "people/" + ids.Priya, { contractMin: 8, contractMax: 12 }, ADMIN);
  assert.deepEqual([p.body.contractMin, p.body.contractMax, p.body.contractHours], [8, 12, 12]);
  p = await rota("PUT", "people/" + ids.Priya, { sites: [] }, ADMIN);
  assert.deepEqual([p.body.contractMin, p.body.contractMax], [8, 12], "left out, the contract is kept");
  await addShift({ site: "asg", day: d(0), start: "08:00", end: "16:00", userId: ids.Priya, job: "opens", breakMins: 30 }); // 7.5h
  await addShift({ site: "asg", day: d(1), start: "08:00", end: "16:00", userId: ids.Priya, job: "opens", breakMins: 30 }); // 7.5h: 3h over 12
  await addShift({ site: "asg", day: d(2), start: "08:00", end: "12:00", userId: ids.Priya, job: "opens", breakMins: 0 }); // 4h: all overtime
  const w = await rota("GET", "week?start=" + W, undefined, ADMIN);
  const mine = w.body.shifts.filter((s) => s.userId === ids.Priya).sort((a, b) => a.day.localeCompare(b.day));
  assert.deepEqual(mine.map((s) => s.overtime), [0, 3, 4]);
  const ot = w.body.problems.find((x) => x.kind === "overtime" && x.userId === ids.Priya);
  assert.match(ot.message, /Priya has 7h overtime \(19h, contract 8–12h\)/);
  const person = w.body.people.find((x) => x.id === ids.Priya);
  assert.deepEqual([person.contractMin, person.contractMax], [8, 12]);
  const h = (await rota("GET", "hours?start=" + W, undefined, ADMIN)).body.people.find((x) => x.userId === ids.Priya);
  assert.deepEqual([h.rotaHours, h.overtime, h.shortOfMin], [19, 7, 0]);
  // Priya sees her own overtime once the week is published, in the week and in My shifts.
  await reviewedWeekWrite(rota, "week/publish", { week: W }, ADMIN);
  const priya = await signInAgain("priya");
  const m = (await rota("GET", `mine?from=${d(1)}&to=${d(6)}`, undefined, priya)).body;
  assert.deepEqual(m.shifts.map((s) => s.overtime), [3, 4], "counted from the Monday, though the list starts Tuesday");
  assert.deepEqual(m.weeks, [{ week: W, hours: 19, overtime: 7 }]);
  assert.deepEqual([m.contractMin, m.contractMax], [8, 12]);
  // Other employees cannot see her assigned shifts or hours.
  const sam = await signInAgain("sam");
  assert.ok(!(await rota("GET", "week?start=" + W, undefined, sam)).body.shifts.some((s) => s.userId === ids.Priya));
  // The older single figure still sets both ends.
  p = await rota("PUT", "people/" + ids.Priya, { contractHours: 30 }, ADMIN);
  assert.deepEqual([p.body.contractMin, p.body.contractMax], [30, 30]);
});

test("amending a shift on the day: start and finish as worked, with a reason; the plan is kept", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const tomorrow = (() => { const x = new Date(today + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); })();
  await rota("PUT", "sites/asg", { opensAt: "08:00", closesAt: "16:00", minPeople: 1, dayHours: null }, MGR);
  await rota("PUT", "people/" + ids.Alex, { contractMin: 0, contractMax: 40 }, ADMIN);
  for (const s of (await rota("GET", "week?start=" + today, undefined, ADMIN)).body.shifts.filter((s) => s.site === "asg" && s.day === today)) await rota("DELETE", "shifts/" + s.id, undefined, ADMIN);
  const s = (await addShift({ site: "asg", day: today, start: "08:00", end: "16:00", userId: ids.Alex, job: "opens", breakMins: 30 })).shift;
  assert.equal(s.hours, 7.5);
  assert.equal(s.adjusted, false);

  assert.equal((await rota("PUT", `shifts/${s.id}/actual`, { ifUpdatedAt: s.updatedAt, start: "08:00", end: "11:00" }, ALEX)).status, 403, "staff can't amend hours");
  assert.equal((await rota("PUT", `shifts/${s.id}/actual`, { ifUpdatedAt: s.updatedAt, start: "11:00", end: "08:00" }, ADMIN)).status, 400);
  const later = (await addShift({ site: "asg", day: tomorrow, start: "08:00", end: "16:00", userId: ids.Alex })).shift;
  assert.equal((await rota("PUT", `shifts/${later.id}/actual`, { ifUpdatedAt: later.updatedAt, start: "08:00", end: "11:00" }, ADMIN)).status, 400, "not before the day");
  await rota("DELETE", "shifts/" + later.id, undefined, ADMIN);

  const r = await rota("PUT", `shifts/${s.id}/actual?with=problems`, { ifUpdatedAt: s.updatedAt, start: "08:00", end: "11:00", breakMins: 0, note: "Went home sick" }, ADMIN);
  assert.equal(r.status, 200, r.text);
  s.updatedAt = r.body.shift.updatedAt;
  assert.deepEqual([r.body.shift.start, r.body.shift.end, r.body.shift.actualStart, r.body.shift.actualEnd], ["08:00", "16:00", "08:00", "11:00"]);
  assert.deepEqual([r.body.shift.hours, r.body.shift.plannedHours, r.body.shift.adjustNote], [3, 7.5, "Went home sick"]);
  assert.ok(r.body.problems.some((p) => p.kind === "short_cover" && p.site === "asg" && p.day === today && /11:00–16:00/.test(p.message)), "cover counts who's actually there");
  // The break defaults to the planned one, cut to fit.
  const r2 = await rota("PUT", `shifts/${s.id}/actual`, { ifUpdatedAt: s.updatedAt, start: "08:00", end: "17:30" }, ADMIN);
  s.updatedAt = r2.body.shift.updatedAt;
  assert.deepEqual([r2.body.shift.actualBreakMins, r2.body.shift.hours], [30, 9]);
  const h = (await rota("GET", "hours?start=" + today, undefined, ADMIN)).body.people.find((x) => x.userId === ids.Alex);
  assert.ok(h.amended >= 1);
  assert.equal(r2 && h.rotaHours - h.plannedHours, 1.5);
  // Other employees cannot see either the shift or its actual hours/reason.
  s.updatedAt = (await rota("PUT", `shifts/${s.id}/actual`, { ifUpdatedAt: s.updatedAt, start: "08:00", end: "11:00", breakMins: 0, note: "Went home sick" }, ADMIN)).body.shift.updatedAt;
  await reviewedWeekWrite(rota, "week/publish", { week: today }, ADMIN);
  const sam = await signInAgain("sam");
  const seen = (await rota("GET", "week?start=" + today, undefined, sam)).body.shifts.find((x) => x.id === s.id);
  assert.equal(seen, undefined);
  assert.equal((await rota("GET", "week?start=" + today, undefined, ALEX)).body.shifts.find((x) => x.id === s.id).adjustNote, "Went home sick");
  const td = (await rota("GET", `today?site=asg&day=${today}`, undefined, sam)).body.shifts.find((x) => x.name === "Alex Brown");
  assert.equal(td, undefined);
  // Back to the plan.
  const back = await rota("PUT", `shifts/${s.id}/actual`, { ifUpdatedAt: s.updatedAt, clear: true }, ADMIN);
  assert.deepEqual([back.body.shift.adjusted, back.body.shift.hours, back.body.shift.actualEnd], [false, 7.5, null]);
  await rota("DELETE", "shifts/" + s.id, undefined, ADMIN);
});

test("rest after amended hours uses the actual finishing shift and keeps the employee's week readable", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const yesterday = (() => { const d = new Date(today + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); })();
  const employee = await signUp("Rest Worker", "rest.worker", "staff");
  const identity = await (await fetch(srv.base + "/api/auth/me", { headers: { cookie: employee } })).json();
  const uid = identity.user.id;
  const late = (await addShift({ site: "asg", day: yesterday, start: "08:00", end: "16:00", userId: uid, breakMins: 0 })).shift;
  const early = (await addShift({ site: "asg", day: today, start: "03:00", end: "07:00", userId: uid, breakMins: 0 })).shift;
  const amended = await rota("PUT", "shifts/" + late.id + "/actual", { ifUpdatedAt: late.updatedAt, start: "08:00", end: "18:00", breakMins: 0, note: "Late finish" }, ADMIN);
  assert.equal(amended.status, 200, amended.text);
  const adminWeek = await rota("GET", "week?start=" + today, undefined, ADMIN);
  assert.equal(adminWeek.status, 200, adminWeek.text);
  const warning = adminWeek.body.problems.find((p) => p.kind === "rest" && p.userId === uid);
  assert.ok(warning, "actual 18:00 finish to 03:00 start produces a rest warning");
  assert.deepEqual(warning.shiftIds, [late.id, early.id]);
  assert.match(warning.message, /9h between shifts .*18:00/);
  assert.equal((await reviewedWeekWrite(rota, "week/publish", { week: today }, ADMIN)).status, 200);
  const ownWeek = await rota("GET", "week?start=" + today, undefined, employee);
  assert.equal(ownWeek.status, 200, ownWeek.text);
  assert.ok(ownWeek.body.problems.some((p) => p.kind === "rest" && p.userId === uid));
  assert.ok(ownWeek.body.shifts.some((s) => s.id === early.id));
  for (const s of [late, early]) assert.equal((await rota("DELETE", "shifts/" + s.id, undefined, ADMIN)).status, 200);
});

test("rest after amendments follows worked shifts across the Sunday boundary and skips no-shows", async () => {
  const monday = "2024-01-08";
  const add = async (day, start, end) => (await addShift({ day, start, end, site: "office", breakMins: 0, userId: ids.Alex })).shift;
  const sunday = await add("2024-01-07", "14:00", "22:00");
  const first = await add(monday, "07:00", "08:00");
  const second = await add(monday, "08:00", "10:00");
  const noShow = await add(monday, "12:00", "13:00");
  for (const [shift, start, end] of [[first, "10:00", "11:00"], [second, "07:00", "09:00"], [noShow, "00:00", "00:00"]]) {
    const result = await rota("PUT", `shifts/${shift.id}/actual`, { ifUpdatedAt: shift.updatedAt, start, end, breakMins: 0 });
    assert.equal(result.status, 200, result.text);
  }
  const week = await rota("GET", "week?start=" + monday);
  assert.equal(week.status, 200, week.text);
  const warnings = week.body.problems.filter(p => p.kind === "rest" && p.userId === ids.Alex);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].shiftIds, [sunday.id, second.id]);
  assert.match(warnings[0].message, /9h between shifts .*22:00 to .*07:00/);
});

test("availability and contracts are administered only by admins; employees retain their own details", async () => {
  const pat = { pattern: { mon: "off", wed: { to: "15:00" } }, sites: ["cafe", "asg"] };
  const staff = await rota("PUT", "me/availability", pat, ALEX);
  assert.equal(staff.status, 403, "staff can't change their own days or sites");
  assert.equal(staff.body.code, "permission_denied");
  assert.equal((await rota("PUT", "me/availability", pat, MGR)).status, 403, "nor can managers");
  assert.equal((await rota("PUT", "people/" + ids.Alex, pat, MGR)).status, 403, "managers can't set anyone's days or sites");
  assert.equal((await rota("PUT", "people/" + ids.Alex, { sites: [] }, MGR)).status, 403);
  assert.equal((await rota("PUT", "people/" + ids.Alex, { contractMin: 10, contractMax: 20 }, MGR)).status, 403, "managers cannot set another employee's contract");
  assert.equal((await rota("PUT", "people/" + ids.Alex, { contractMin: 10, contractMax: 20 }, ADMIN)).status, 200);
  assert.equal((await rota("PUT", "people/" + ids.Sam, { contractHours: 20, pattern: {} }, ALEX)).status, 403);
  const r = await rota("PUT", "people/" + ids.Alex, pat, ADMIN);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.contractMin, r.body.contractMax], [10, 20], "the contract is kept");
  const me = await rota("GET", "me", undefined, ALEX);
  assert.deepEqual(me.body.pattern, { mon: "off", wed: { to: "15:00" } });
  assert.deepEqual(me.body.sites, ["cafe", "asg"]);
  assert.equal(me.body.user.admin, false);
  assert.equal((await rota("PUT", "me/availability", { pattern: { tue: "off" }, sites: [] }, ADMIN)).status, 200, "admins set their own");
  assert.equal((await rota("PUT", "people/" + ids.Alex, { pattern: { mon: { from: "15:00", to: "09:00" } } }, ADMIN)).body.code, "invalid_argument");
  // Time off: asked for yourself, approved by an admin, cancelled by you.
  const t = await rota("POST", "time-off", { from: "2030-08-01", to: "2030-08-03", reason: "Holiday" }, ALEX);
  assert.equal(t.body.status, "requested");
  assert.equal((await rota("POST", "time-off", { userId: ids.Sam, from: "2030-08-01", to: "2030-08-01" }, ALEX)).status, 403);
  assert.equal((await rota("PATCH", "time-off/" + t.body.id, { status: "approved" }, ALEX)).status, 403);
  assert.equal((await rota("PATCH", "time-off/" + t.body.id, { status: "approved" }, ADMIN)).body.status, "approved");
  assert.equal((await rota("PATCH", "time-off/" + t.body.id, { status: "cancelled" }, ALEX)).body.status, "cancelled");
  // Shifts outside someone's pattern are noted.
  const s = await addShift({ site: "cafe", day: "2030-09-02", start: "09:00", end: "12:00", userId: ids.Alex }); // a Monday
  assert.ok(s.problems.some((p) => p.kind === "availability" && p.userId === ids.Alex));
});

test("privacy: staff and managers receive only their own personal rota data across week, mine, today and me", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const own = new Map();
  const cases = [
    { cookie: ALEX, id: ids.Alex, label: "ALEX", contract: [17, 19], start: "08:00", end: "11:00" },
    { cookie: MGR, id: ids.George, label: "GEORGE", contract: [23, 27], start: "12:00", end: "15:00" },
    { cookie: SAM, id: ids.Sam, label: "SAM", contract: [31, 37], start: "16:00", end: "19:00" },
  ];
  for (const p of cases) {
    assert.equal((await rota("PUT", "people/" + p.id, { contractMin: p.contract[0], contractMax: p.contract[1], sites: ["asg"], pattern: {} }, ADMIN)).status, 200);
    const s = (await addShift({ site: "asg", day: today, start: p.start, end: p.end, breakMins: 0, userId: p.id, note: p.label + "_PRIVATE_SHIFT" })).shift;
    assert.equal((await rota("PUT", "shifts/" + s.id + "/actual", { ifUpdatedAt: s.updatedAt, start: p.start, end: p.end, breakMins: 0, note: p.label + "_PRIVATE_ACTUAL" }, ADMIN)).status, 200);
    const off = await rota("POST", "time-off", { userId: p.id, from: today, to: today, reason: p.label + "_PRIVATE_LEAVE" }, ADMIN);
    assert.equal(off.status, 200, off.text);
    own.set(p.id, s.id);
  }
  const open = (await addShift({ site: "asg", day: today, start: "20:00", end: "21:00", breakMins: 0, note: "FORMER_PRIVATE_OPEN_NOTE" })).shift;
  await reviewedWeekWrite(rota, "week/publish", { week: today }, ADMIN);
  const adminWeek = await rota("GET", "week?start=" + today, undefined, ADMIN);
  for (const p of cases) assert.match(adminWeek.text, new RegExp(p.label + "_PRIVATE_ACTUAL"), "admin retains all private records");

  for (const p of cases.slice(0, 2)) {
    const week = await rota("GET", "week?start=" + today + "&userId=" + ids.Sam, undefined, p.cookie);
    assert.equal(week.status, 200, week.text);
    assert.deepEqual(week.body.people.map((x) => x.id), [p.id]);
    assert.deepEqual([week.body.people[0].contractMin, week.body.people[0].contractMax], p.contract);
    assert.ok(week.body.shifts.every((x) => x.userId === p.id || x.userId === null));
    assert.equal(week.body.shifts.find((x) => x.id === own.get(p.id)).adjustNote, p.label + "_PRIVATE_ACTUAL");
    assert.equal(week.body.shifts.find((x) => x.id === open.id).note, "", "unassigned opportunities never publish former private notes");
    assert.ok(week.body.timeOff.every((x) => x.userId === p.id));
    assert.ok(week.body.timeOff.some((x) => x.reason === p.label + "_PRIVATE_LEAVE"));
    assert.ok(week.body.problems.every((x) => x.userId === p.id && x.shiftIds.every((id) => week.body.shifts.some((s) => s.id === id && s.userId === p.id))));
    const mine = await rota("GET", "mine?from=" + today + "&to=" + today + "&userId=" + ids.Sam, undefined, p.cookie);
    assert.ok(mine.body.shifts.every((x) => x.userId === p.id && x.others.length === 0));
    assert.ok(mine.body.shifts.some((x) => x.id === own.get(p.id) && x.adjustNote === p.label + "_PRIVATE_ACTUAL"));
    const current = await rota("GET", "today?site=asg&day=" + today, undefined, p.cookie);
    assert.ok(current.body.shifts.every((x) => x.me || x.open));
    assert.ok(current.body.shifts.some((x) => x.me && x.actualStart === p.start));
    const me = await rota("GET", "me", undefined, p.cookie);
    assert.deepEqual([me.body.contractMin, me.body.contractMax], p.contract);
    assert.ok(me.body.timeOff.some((x) => x.reason === p.label + "_PRIVATE_LEAVE"));
    assert.equal(me.body.user.manager, false);
    assert.equal(me.body.user.admin, false);
    assert.equal(me.body.user.siteManager, p.cookie === MGR);
    const received = JSON.stringify([week.body, mine.body, current.body, me.body]);
    for (const other of cases.filter((x) => x.id !== p.id)) {
      assert.ok(!received.includes(other.id), "another employee ID is not returned alongside private rota data");
      for (const suffix of ["_PRIVATE_SHIFT", "_PRIVATE_ACTUAL", "_PRIVATE_LEAVE"]) assert.ok(!received.includes(other.label + suffix));
    }
    assert.ok(!received.includes("FORMER_PRIVATE_OPEN_NOTE"));
  }
});

test("privacy: requests retain own state without colleague identities, messages or reassigned snapshots", async () => {
  const W = "2031-02-03";
  const adminShift = (await addShift({ site: "asg", day: W, start: "08:00", end: "10:00", userId: ids.Will, note: "ADMIN_PRIVATE_SHIFT_SNAPSHOT" })).shift;
  const alexShift = (await addShift({ site: "asg", day: W, start: "11:00", end: "13:00", userId: ids.Alex, note: "ALEX_PRIVATE_COVER_SHIFT" })).shift;
  await reviewedWeekWrite(rota, "week/publish", { week: W }, ADMIN);
  const targeted = await rota("POST", "requests", { kind: "cover", shiftId: adminShift.id, toUserId: ids.Alex, message: "ADMIN_PRIVATE_REQUEST_MESSAGE" }, ADMIN);
  assert.equal(targeted.status, 200, targeted.text);
  assert.equal(targeted.body.request.shift.note, "ADMIN_PRIVATE_SHIFT_SNAPSHOT");
  const targetId = targeted.body.request.id;
  for (const route of ["requests", "me"]) {
    const r = await rota("GET", route, undefined, ALEX);
    const recipient = r.body.requests.find((x) => x.id === targetId);
    assert.ok(recipient, "the recipient can follow their own request state");
    assert.equal(recipient.shift, null);
    assert.equal(recipient.message, "");
    assert.deepEqual([recipient.fromUser, recipient.fromName, recipient.toUser, recipient.toName, recipient.taker, recipient.takerName, recipient.decidedByName], [null, null, ids.Alex, "Alex Brown", null, null, null]);
    assert.ok(!r.text.includes("ADMIN_PRIVATE_"));
    for (const cookie of [SAM, MGR]) assert.ok(!(await rota("GET", route, undefined, cookie)).body.requests.some((x) => x.id === targetId));
  }
  for (const action of ["accept", "decline", "cancel", "approve"]) assert.equal((await rota("PATCH", "requests/" + targetId, { action }, ALEX)).status, 403);
  const ownCoverId = seedCover(alexShift.id, ids.Alex, "ALEX_OWN_REQUEST_MESSAGE");
  const ownCover = { body: { request: (await rota("GET", "me", undefined, ALEX)).body.requests.find((x) => x.id === ownCoverId) } };
  assert.equal(ownCover.body.request.shift.note, "ALEX_PRIVATE_COVER_SHIFT");
  assert.equal(ownCover.body.request.message, "ALEX_OWN_REQUEST_MESSAGE");
  for (const cookie of [SAM, MGR]) {
    assert.ok(!(await rota("GET", "requests", undefined, cookie)).body.requests.some((x) => x.id === ownCover.body.request.id), "general cover requests do not expose assigned colleague shifts");
    assert.equal((await rota("PATCH", "requests/" + ownCover.body.request.id, { action: "cancel" }, cookie)).status, 403);
  }
  assert.equal((await rota("PATCH", "requests/" + ownCover.body.request.id, { action: "accept" }, ADMIN)).status, 200);
  const approved = await rota("PATCH", "requests/" + ownCover.body.request.id, { action: "approve" }, ADMIN);
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.request.shift.note, "", "private notes do not transfer to a new assignee");
  const history = (await rota("GET", "me", undefined, ALEX)).body.requests.find((x) => x.id === ownCover.body.request.id);
  assert.equal(history.status, "approved");
  assert.equal(history.message, "ALEX_OWN_REQUEST_MESSAGE");
  assert.equal(history.shift, null);
  assert.deepEqual([history.taker, history.takerName, history.decidedByName], [null, null, null]);
  // Permission precedes the settled-state error for a guessed unrelated request ID.
  assert.equal((await rota("PATCH", "requests/" + ownCover.body.request.id, { action: "cancel" }, SAM)).status, 403);
});

test("privacy: direct IDs and stale writes cannot reveal private records; reassignment clears predecessor details", async () => {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const s = (await addShift({ site: "asg", day: today, start: "22:00", end: "23:00", breakMins: 0, userId: ids.Sam, note: "SAM_TRANSFER_PRIVATE_NOTE" })).shift;
  const amended = await rota("PUT", "shifts/" + s.id + "/actual", { ifUpdatedAt: s.updatedAt, start: "22:00", end: "22:30", breakMins: 0, note: "SAM_TRANSFER_PRIVATE_ACTUAL" }, ADMIN);
  assert.equal(amended.status, 200, amended.text);
  const ownOff = await rota("POST", "time-off", { from: "2032-03-01", to: "2032-03-02", reason: "SAM_DIRECT_PRIVATE_LEAVE" }, SAM);
  assert.equal(ownOff.status, 200, ownOff.text);
  for (const cookie of [ALEX, MGR]) {
    const denied = [
      await rota("PUT", "people/" + ids.Sam, {}, cookie),
      await rota("PATCH", "shifts/" + s.id + "?with=problems", { ifUpdatedAt: -1, day: "2032-03-01" }, cookie),
      await rota("DELETE", "shifts/" + s.id + "?with=problems", undefined, cookie),
      await rota("PUT", "shifts/" + s.id + "/actual?with=problems", { clear: true }, cookie),
      await rota("POST", "time-off", { userId: ids.Sam, from: "invalid", to: "invalid" }, cookie),
      await rota("PATCH", "time-off/" + ownOff.body.id, { status: "approved" }, cookie),
      await rota("PATCH", "time-off/" + ownOff.body.id, { status: "cancelled" }, cookie),
      await rota("POST", "requests", { kind: "claim", shiftId: s.id }, cookie),
    ];
    for (const r of denied) {
      assert.equal(r.status, 403, r.text);
      assert.ok(!/SAM_TRANSFER_PRIVATE|SAM_DIRECT_PRIVATE|contractMin|actualStart|shiftIds|fromWeek/.test(r.text));
      assert.equal(r.body.details?.shift, undefined);
    }
  }
  const adminConflict = await rota("PATCH", "shifts/" + s.id, { ifUpdatedAt: -1 }, ADMIN);
  assert.equal(adminConflict.status, 409);
  assert.match(adminConflict.text, /SAM_TRANSFER_PRIVATE_ACTUAL/, "admin conflict details remain usable");
  const reassigned = await rota("PATCH", "shifts/" + s.id + "?with=problems", { userId: ids.George }, ADMIN);
  assert.equal(reassigned.status, 200, reassigned.text);
  assert.deepEqual([reassigned.body.shift.note, reassigned.body.shift.actualStart, reassigned.body.shift.actualEnd, reassigned.body.shift.actualBreakMins, reassigned.body.shift.adjustNote, reassigned.body.shift.adjustedBy, reassigned.body.shift.adjustedAt], ["", null, null, null, "", null, null]);
  await reviewedWeekWrite(rota, "week/publish", { week: today }, ADMIN);
  const newOwner = await rota("GET", "week?start=" + today, undefined, MGR);
  assert.ok(newOwner.body.shifts.some((x) => x.id === s.id));
  assert.ok(!newOwner.text.includes("SAM_TRANSFER_PRIVATE"));
  assert.ok(newOwner.body.problems.every((x) => x.userId === ids.George));
});

test("backups include the rota's tables", async () => {
  const requestKey = "backup-shift-fixture";
  const { shift } = await addShift({ site: "cafe", day: "2037-01-12", start: "09:00", end: "12:00", requestKey });
  const made = await req("POST", "/api/admin/backups");
  assert.equal(made.status, 200, made.text);
  const dl = await fetch(`${srv.base}/api/admin/backups/${made.body.backup.id}`, { headers: { cookie: ADMIN } });
  const buf = Buffer.from(await dl.arrayBuffer());
  const zlib = await import("node:zlib");
  const text = (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString();
  const b = JSON.parse(text);
  assert.ok(b.rota.rota_shifts.length > 0);
  assert.equal(b.rota.rota_shift_creations.find(receipt => receipt.request_key === requestKey).shift_id, shift.id);
  assert.ok(Array.isArray(b.rota.rota_requests));
  assert.ok(!/pin_hash|pin_salt|quick_hash/.test(text), "no password or PIN hashes");
});

// The rota's own hostname, end to end: a second server whose ROTA_HOST is the hostname the Worker sees under
// `wrangler dev` (it rewrites requests to the first route's hostname, see wrangler.jsonc).
test("the rota host: / is the rota, diary pages go there, diary APIs are refused", async () => {
  const host = await startServer({ vars: { ROTA_HOST: "staffstrangerscoffee.com" } });
  try {
    const get = (p, cookie) => fetch(host.base + p, { redirect: "manual", headers: cookie ? { cookie } : {} });
    assert.equal((await get("/")).headers.get("location"), "/signin", "signed out: sign in on the rota host");
    assert.equal((await get("/rota/rota.js")).status, 200, "the rota's code loads signed out (no data in it)");
    assert.equal((await get("/shared/core.js")).status, 200, "and the helpers it shares with the diary");
    for (const asset of ["/shared/payroll-review.js", "/shared/staff-navigation.js", "/shared/staff-navigation.css"]) {
      assert.equal((await get(asset)).status, 200, asset + " loads before sign-in");
    }
    assert.equal((await get("/diary/core.js")).status, 302, "but not the diary's, on the rota's address");
    assert.equal((await get("/signin")).status, 200);
    const r = await fetch(host.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Host Admin", username: "host", password: "admin-pass-1", code: SETUP_CODE }) });
    const c = cookieOf(r);
    const home = await get("/", c);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /rota\.js/, "/ serves the rota app");
    assert.equal((await get("/rota/", c)).headers.get("location"), "/");
    for (const p of ["/admin", "/index.html", "/diary/core.js", "/diary/start.js", "/claude-shim.js"]) assert.equal((await get(p, c)).headers.get("location"), "/", p + " goes to the rota");
    for (const p of ["/theme.css", "/ui.css", "/rota/rota.js", "/rota/sickness.js", "/rota/rota.css", "/pinpad.js", "/shared/core.js", "/shared/payroll-review.js"]) assert.equal((await get(p, c)).status, 200, p);
    const html = await (await get("/", c)).text();
    const assetPath = src => {
      const pinned = /^\/_releases\/[a-f0-9]{20}(\/[^?#]+\.js)$/.exec(src) || /^(\/[^?#]+\.js)\?v=[a-f0-9]+$/.exec(src);
      assert.ok(pinned, `expected an immutable script URL, got ${src}`);
      return pinned[1];
    };
    const startupURLs = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(match => match[1]);
    const startup = startupURLs.map(assetPath);
    assert.deepEqual(startup, ["/errors.js", "/shared/core.js", "/shared/payroll-review.js", "/shared/staff-navigation.js", "/pinpad.js", "/rota/rota.js"]);
    const payroll = await get(startupURLs[startup.indexOf("/shared/payroll-review.js")], c);
    assert.equal(payroll.status, 200);
    assert.match(payroll.headers.get("content-type"), /javascript/);
    assert.equal(payroll.headers.get("cache-control"), "private, max-age=31536000, immutable");
    const deferred = [...html.matchAll(/<template id="rota-[^"]+-assets"><script type="module" src="([^"]+)"/g)].map(match => assetPath(match[1]));
    assert.deepEqual(deferred, ["/rota/leave.js", "/rota/sickness.js", "/rota/extra.js", "/rota/planner.js"]);
    assert.ok(deferred.every(path => !startup.includes(path)), "optional features load on their own route");
    const db = await fetch(host.base + "/api/db/get", { method: "POST", headers: { "content-type": "application/json", cookie: c }, body: JSON.stringify({ path: "days/x" }) });
    assert.equal(db.status, 404, "the diary's data API isn't on the rota host");
    assert.equal((await get("/api/rota/links", c).then((x) => x.json())).rota, "/");
    assert.equal((await get("/api/rota/week", c)).status, 200);
    assert.equal((await get("/api/staff-orders/orders", c)).status,404,"staff orders stay on the diary host");
    assert.equal((await get("/robots.txt")).status, 200);
    assert.equal((await get("/", c)).headers.get("x-robots-tag"), "noindex, nofollow");
  } finally { await host.stop(); }
});

// One sign-in for the diary and the rota: with COOKIE_DOMAIN (wrangler.jsonc), sign-in cookies are
// shared across the domain. Identity reads never issue cookies. Under `wrangler dev` the Worker sees the
// diary's hostname, which is on that domain, and rewrites the Domain in Set-Cookie to the address the client used.
test("shared sign-in: login sets COOKIE_DOMAIN, identity reads are side-effect-free, sign out clears both", async () => {
  const host = await startServer();
  const D = "Domain=(?:staffstrangerscoffee\\.com|127\\.0\\.0\\.1)";
  try {
    const setCookies = (res) => res.headers.getSetCookie();
    const get = (p, cookie) => fetch(host.base + p, { headers: cookie ? { cookie } : {} });
    const post = (p, body, cookie) => fetch(host.base + p, { method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    const r = await post("/api/auth/setup", { name: "Shared Admin", username: "shared", password: "admin-pass-1", code: SETUP_CODE });
    assert.equal(r.status, 200);
    const sc = setCookies(r);
    // For each cookie: first the host-only copy is removed, then the shared one is set (the order matters).
    for (const name of ["sfbb_session", "sfbb_device"]) {
      const mine = sc.filter((c) => c.startsWith(name + "="));
      assert.equal(mine.length, 2, name);
      assert.match(mine[0], /^[a-z_]+=; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=0$/, name + ": host-only copy removed first");
      assert.match(mine[1], new RegExp(`^[a-z_]+=[\\w-]+\\.[\\w-]+; Path=/; ${D}; HttpOnly; Secure; SameSite=Lax; Max-Age=\\d+$`), name + ": then shared");
    }
    const session = sc.find((c) => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
    const device = sc.find((c) => /^sfbb_device=[\w-]/.test(c)).split(";")[0];

    // A delayed identity read must not restore an old cookie after another person signs in.
    const me = await get("/api/auth/me", `${session}; ${device}`);
    assert.equal((await me.json()).user.name, "Shared Admin");
    assert.deepEqual(setCookies(me), [], "GET /me never mutates session or trusted-device cookies");

    // Signed out reads are side-effect-free too.
    assert.deepEqual(setCookies(await get("/api/auth/me")), []);
    // A malformed cookie sent alongside the live one doesn't get in the way.
    const both = await get("/api/auth/me", `${session}; sfbb_session=eyJ1IjoieCJ9.bad`);
    assert.equal((await both.json()).user.name, "Shared Admin");

    // Duplicate cookies: the newer shared one, listed last by browsers, wins without reissuing either.
    const created = await post("/api/admin/users", { name: "Shared Staff", username: "shared-staff", role: "staff", password: "temp-pass-1" }, session);
    assert.equal(created.status, 200);
    const staffSignIn = await post("/api/auth/change", { username: "shared-staff", password: "temp-pass-1", newPassword: "staff-pass-1" });
    assert.equal(staffSignIn.status, 200);
    const later = cookieOf(staffSignIn);
    const bothSessions = `${session}; ${later}`;
    const combinedIdentity = await get("/api/auth/me", bothSessions);
    assert.equal(combinedIdentity.status, 200);
    assert.equal((await combinedIdentity.json()).user.name, "Shared Staff");
    assert.deepEqual(setCookies(combinedIdentity), []);

    // Signing out removes both copies, so it signs out of the diary and the rota.
    const signedOut = await post("/api/auth/logout", {}, bothSessions);
    assert.equal(signedOut.status, 200);
    const out = setCookies(signedOut).filter((c) => c.startsWith("sfbb_session="));
    assert.equal(out.length, 2);
    assert.ok(out.every((c) => /^sfbb_session=;.*Max-Age=0$/.test(c)));
    assert.ok(out.some((c) => c.includes("Domain=")) && out.some((c) => !c.includes("Domain=")));
    assert.equal((await (await get("/api/auth/me", later)).json()).user, null, "the newer session was selected for sign-out");
    assert.equal((await (await get("/api/auth/me", bothSessions)).json()).user, null, "the signed-out browser does not switch identities");
    assert.equal((await get("/api/admin/users", bothSessions)).status, 401);
    assert.equal((await (await get("/api/auth/me", session)).json()).user.name, "Shared Admin", "the older independent session stays active");
  } finally { await host.stop(); }
});

test("contract history rolls back with the saved rota person and concurrent patches merge", async () => {
  const uid = ids.Will;
  const path = "people/" + uid;
  const history = async () => {
    const [latest] = await srv.sqlAsync(`SELECT contract_min, contract_max FROM rota_contract_history WHERE user_id='${uid}' ORDER BY from_day DESC LIMIT 1`);
    return latest;
  };
  assert.equal((await rota("PUT", path, { contractMin: 10, contractMax: 30 })).status, 200);
  await srv.sqlAsync(`CREATE TRIGGER rota_reject_history BEFORE INSERT ON rota_contract_history WHEN NEW.user_id='${uid}' BEGIN SELECT RAISE(ABORT,'history rejected'); END`);
  try {
    const failed = await rota("PUT", path, { contractMin: 12 });
    assert.equal(failed.status, 500, failed.text);
    assert.equal((await rota("GET", "me")).body.contractMin, 10);
    assert.deepEqual(await history(), { contract_min: 10, contract_max: 30 });
  } finally {
    await srv.sqlAsync("DROP TRIGGER rota_reject_history");
  }
  const results = await Promise.all([
    rota("PUT", path, { contractMin: 12 }),
    rota("PUT", path, { contractMax: 32 }),
    rota("PUT", "me/availability", { sites: ["asg", "cafe"], primarySite: "asg", pattern: { mon: "off" } }),
  ]);
  for (const result of results) assert.equal(result.status, 200, result.text);
  const current = (await rota("GET", "me")).body;
  assert.deepEqual([current.contractMin, current.contractMax, current.contractHours, current.primarySite, current.sites, current.pattern],
    [12, 32, 32, "asg", ["cafe"], { mon: "off" }]);
  assert.deepEqual(await history(), { contract_min: 12, contract_max: 32 });
});

test("two rota moves from the same shift version commit once and touch just the winning published week", async () => {
  const date = "2034-04-03";
  const { shift } = await addShift({ site: "roastery", day: date, start: "08:00", end: "14:00", userId: ids.Alex, note: "Opening" });
  assert.equal((await reviewedWeekWrite(rota, "week/publish", { week: date })).status, 200);
  const move = (day, cookie) => rota("PATCH", "shifts/" + shift.id, { site: "cafe", day, ifUpdatedAt: shift.updatedAt }, cookie);
  assert.equal((await move("2034-04-04", MGR)).status, 403);
  assert.equal((await move("2034-04-04", ALEX)).status, 403);
  const answers = await Promise.all([move("2034-04-04", ADMIN), move("2034-04-05", ADMIN)]);
  assert.deepEqual(answers.map(r => r.status).sort(), [200,409]);
  const saved = answers.find(r => r.status === 200).body.shift;
  assert.ok(saved.updatedAt > shift.updatedAt);
  assert.equal(saved.userId, ids.Alex);
  const week = (await rota("GET", "week?start=" + date)).body;
  assert.equal(week.shifts.length, 1);
  assert.equal(week.shifts[0].day, saved.day);
  assert.equal(week.changesSincePublish, 1);
  const closed = await move("2034-04-09", ADMIN);
  assert.equal(closed.status, 409);
  assert.equal((await rota("PATCH", "shifts/" + shift.id, { site: "cafe", day: "2034-04-09", ifUpdatedAt: saved.updatedAt })).status, 400);
});

test("removing a shift uses the version the planner reviewed and preserves active cover on conflict", async () => {
  const day = "2034-04-17";
  const { shift } = await addShift({ site: "office", day, start: "08:00", end: "14:00", userId: ids.Alex });
  assert.equal((await reviewedWeekWrite(rota, "week/publish", { week: day })).status, 200);
  const path = "shifts/" + shift.id;
  const edit = await rota("PATCH", path, { ifUpdatedAt: shift.updatedAt, end: "15:00" });
  assert.equal(edit.status, 200, edit.text);
  const cover = seedCover(shift.id, ids.Alex);
  const remove = version => rota("DELETE", path + "?ifUpdatedAt=" + version);
  const stale = await remove(shift.updatedAt);
  assert.equal(stale.status, 409, stale.text);
  const week = () => rota("GET", "week?start=" + day).then(result => result.body);
  assert.equal((await week()).changesSincePublish, 1);
  assert.equal(srv.sql(`SELECT status FROM rota_requests WHERE id='${cover}'`)[0].status, "open");
  assert.equal((await remove(edit.body.shift.updatedAt)).status, 200);
  const after = await week();
  assert.equal(after.shifts.length, 0);
  assert.equal(after.changesSincePublish, 1, "one published shift was removed");
  assert.equal(srv.sql(`SELECT status FROM rota_requests WHERE id='${cover}'`)[0].status, "cancelled");
});

test("concurrent rota decisions assign only one overlapping shift and settle a request once", async () => {
  const staff = await signUp("Racing Pickup", "racing-pickup", "staff");
  const taker = (await rota("GET", "me", undefined, staff)).body.user.id;
  const day = "2034-05-08";
  const shifts = [];
  for (const [start, end] of [["09:00", "12:00"], ["11:00", "14:00"]]) {
    shifts.push((await addShift({ site: "office", day, start, end })).shift);
  }
  assert.equal((await reviewedWeekWrite(rota, "week/publish", { week: day })).status, 200);
  const claims = await Promise.all(shifts.map(shift => rota("POST", "requests", { kind: "claim", shiftId: shift.id }, staff)));
  const requests = claims.map(claim => {
    assert.equal(claim.status, 200, claim.text);
    return "requests/" + claim.body.request.id;
  });
  const decisions = await Promise.all(requests.map(path => rota("PATCH", path, { action: "approve" })));
  assert.deepEqual(decisions.map(answer => answer.status).sort(), [200, 409]);
  const week = (await rota("GET", "week?start=" + day)).body;
  assert.equal(week.shifts.filter(shift => shift.userId === taker).length, 1);
  assert.equal(week.changesSincePublish, 1);
  const pending = requests[decisions.findIndex(answer => answer.status === 409)];
  const settled = await Promise.all([
    rota("PATCH", pending, { action: "cancel" }, staff),
    rota("PATCH", pending, { action: "decline" }, ADMIN),
  ]);
  assert.deepEqual(settled.map(answer => answer.status).sort(), [200, 409]);

  const late = (await addShift({ site: "office", day: "2034-05-15", start: "21:00", end: "23:00" })).shift;
  const early = (await addShift({ site: "office", day: "2034-05-16", start: "08:00", end: "12:00" })).shift;
  assert.equal((await reviewedWeekWrite(rota, "week/publish", { week: late.day })).status, 200);
  const adjacentClaims = await Promise.all([late, early].map(shift => rota("POST", "requests", { kind: "claim", shiftId: shift.id }, staff)));
  const adjacentDecisions = await Promise.all(adjacentClaims.map(result => {
    assert.equal(result.status, 200, result.text);
    return rota("PATCH", "requests/" + result.body.request.id, { action: "approve" });
  }));
  assert.deepEqual(adjacentDecisions.map(answer => answer.status).sort(), [200, 409]);
  assert.match(adjacentDecisions.find(answer => answer.status === 409).text, /less than 11 hours/);
});

test("payroll keeps saved holiday charges and names both months in a weekly date range", async () => {
  await srv.sqlAsync(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind) VALUES
    ('cross-month-audit','${ids.Sam}','2031-01-31','2031-02-02','','approved',${Date.now()},'annual');
    INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start)
      VALUES ('cross-month-audit','2031-01-31',100,'days','2031-01-01');`);
  const january = await rota("GET","hours?month=2031-01"), february = await rota("GET","hours?month=2031-02");
  assert.equal(january.body.people.find(p => p.userId === ids.Sam).holidayDays, 1);
  assert.equal(february.body.people.find(p => p.userId === ids.Sam)?.holidayDays ?? 0, 0);
  await srv.sqlAsync("INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES ('cross-month-audit','2031-02-01',100,'days','2031-01-01')");
  const weekly = await rota("GET", "hours?payWeek=2031-01-27");
  const sam = weekly.body.people.find(p => p.userId === ids.Sam);
  assert.equal(sam.holidayDays, 2);
  assert.equal(sam.holidayDates, "31 Jan–1 Feb");
  const approved = await rota("POST", "hours/sign-off", { period: "2031-01-27", version: weekly.body.signoff.version, acknowledgeWarnings: true });
  assert.equal(approved.status, 200, approved.text);
  const csv = await rota("GET", "hours?payWeek=2031-01-27&format=csv");
  assert.equal(csv.status, 200, csv.text);
  assert.match(csv.text, /31 Jan–1 Feb/);
});

test("copy last week keeps the current day's amended shift", async () => {
  const d = new Intl.DateTimeFormat("en-CA", { timeZone:"Europe/London", year:"numeric", month:"2-digit", day:"2-digit" }).format(new Date());
  const day = n => new Date(Date.parse(d+"T12:00:00Z")+n*86400000).toISOString().slice(0,10);
  const at=Date.now();
  await settings("roastery",[]);
  srv.sql(`INSERT INTO rota_shifts(id,site,day,start,end,break_mins,job,user_id,note,updated_at,updated_by,actual_start,actual_end,actual_break,adjust_note) VALUES
    ('copy-template','roastery','${day(-7)}','08:00','15:00',0,'','${ids.Sam}','',${at},'${ids.Sam}',NULL,NULL,NULL,''),
    ('copy-protected','roastery','${day(0)}','08:00','15:00',0,'','${ids.Sam}','',${at},'${ids.Sam}','08:00','10:30',0,'Test correction')`);
  const params = { from: day(-7), to: d, replace: true };
  const result = new Date(d + "T12:00:00Z").getUTCDay() === 0
    ? await rota("POST", "week/copy", params)
    : await reviewedWeekWrite(rota, "week/copy", params);
  const visible=await rota("GET","week?start="+d);
  const kept=visible.body.shifts.find(s=>s.id==="copy-protected");
  assert.equal(kept.actualEnd,"10:30");
  assert.equal(kept.hours,2.5);
  assert.ok(result.status===200||result.status===400&&/after today/.test(result.text),result.text);
});

test("monthly payroll uses dated weekly maxima and flags unproved splits without changing total hours", async () => {
  for (const [name, username] of [["History Stable", "paystable"], ["History Uncertain", "paymidweek"],
    ["History Snapshot", "paysnapshot"], ["History No Limit", "paynolimit"]]) await signUp(name, username, "staff");
  const users = await srv.sqlAsync("SELECT id, username FROM users WHERE username LIKE 'pay%'");
  const accounts = Object.fromEntries(users.map((user) => [user.username, user.id]));
  const { paystable: stable, paymidweek: midweek, paysnapshot: snapshot, paynolimit: noLimit } = accounts;
  const at = Date.now();
  await srv.sqlAsync(`INSERT INTO rota_people(user_id,contract_hours,contract_min,contract_max,sites,pattern,updated_at) VALUES
    ('${stable}',8,NULL,8,'[]','{}',${at}),('${midweek}',12,NULL,12,'[]','{}',${at}),
    ('${snapshot}',8,NULL,8,'[]','{}',${at}),('${noLimit}',4,NULL,4,'[]','{}',${at})`);
  await srv.sqlAsync(`INSERT INTO rota_contract_history(user_id,from_day,contract_min,contract_max,at) VALUES
    ('${stable}','2024-04-01',NULL,8,${at}),('${stable}','2024-05-01',2,8,${at}),
    ('${midweek}','2024-05-06',NULL,8,${at}),('${midweek}','2024-06-01',NULL,12,${at}),
    ('${snapshot}','2000-01-01',NULL,2,${at}),
    ('${noLimit}','2024-04-01',NULL,NULL,${at}),('${noLimit}','2024-06-03',NULL,4,${at})`);
  await srv.sqlAsync(`INSERT INTO rota_shifts(id,site,day,start,end,break_mins,job,user_id,note,updated_at,updated_by) VALUES
    ('pay-stable-old','cafe','2024-04-30','08:00','14:00',0,'','${stable}','',${at},'${stable}'),
    ('pay-stable-new','cafe','2024-05-01','08:00','13:00',0,'','${stable}','',${at},'${stable}'),
    ('pay-midweek','cafe','2024-05-28','08:00','18:00',0,'','${midweek}','',${at},'${midweek}'),
    ('pay-snapshot','cafe','2024-05-08','08:00','18:00',0,'','${snapshot}','',${at},'${snapshot}'),
    ('pay-no-limit','cafe','2024-05-08','08:00','18:00',0,'','${noLimit}','',${at},'${noLimit}')`);
  const month = async () => {
    const response = await rota("GET", "hours?month=2024-05");
    assert.equal(response.status, 200, response.text);
    return response.body;
  };
  const find = (report, id) => report.people.find((p) => p.userId === id);
  const initial = await month();
  const show = ({ hours, basicHours, overtime, overtimeReview }) => ({ hours, basicHours, overtime, overtimeReview });
  assert.deepEqual(show(find(initial, stable)), { hours: 5, basicHours: 2, overtime: 3, overtimeReview: [] },
    "preceding month shifts count; a midweek minimum-only change doesn't change overtime");
  assert.deepEqual(show(find(initial, midweek)), { hours: 10, basicHours: 10, overtime: 0,
    overtimeReview: [{ week: "2024-05-27", reason: "changed_midweek" }] },
    "the following month can contain a maximum change in this same week");
  assert.deepEqual(show(find(initial, snapshot)), { hours: 10, basicHours: 8, overtime: 2,
    overtimeReview: [{ week: "2024-05-06", reason: "missing_contract" }] },
    "the sentinel is not dated coverage; the existing current maximum remains only a provisional fallback");
  assert.deepEqual(show(find(initial, noLimit)), { hours: 10, basicHours: 10, overtime: 0, overtimeReview: [] },
    "a dated null maximum is not the current limit and is not missing coverage");

  const updated = await rota("PUT", "people/" + stable, { contractHours: 20 });
  assert.equal(updated.status, 200, updated.text);
  assert.deepEqual(show(find(await month(), stable)), show(find(initial, stable)));
  await srv.sqlAsync(`UPDATE users SET active=0 WHERE id='${stable}'`);
  const final = await month();
  assert.equal(find(final, stable).active, false);
  assert.deepEqual(show(find(final, stable)), show(find(initial, stable)));
  assert.equal(final.total, 35);
  assert.equal(final.total, final.basic + final.overtime);

  const signed = await rota("POST", "hours/sign-off", { period: "2024-05", version: final.signoff.version, acknowledgeWarnings: true });
  assert.equal(signed.status, 200, signed.text);
  const csv = await rota("GET", "hours?month=2024-05&format=csv");
  const rows = csv.text.trim().split(/\r\n/);
  assert.match(rows.find((line) => line.startsWith("History Stable,")), /^History Stable,5,2,3,/);
  assert.match(rows.find((line) => line.startsWith("History Uncertain,")), /Basic and overtime provisional: maximum changed midweek \(week of 2024-05-27\)/);
  assert.match(rows.find((line) => line.startsWith("History Snapshot,")), /Basic and overtime provisional: no dated maximum \(week of 2024-05-06\)/);
  assert.doesNotMatch(rows.find((line) => line.startsWith("History No Limit,")), /provisional/);
});

test("payroll closes its reviewed weekly and monthly figures, preserves old signatures, and reopens after amendments", async () => {
  await signUp("Payroll Worker", "payroll-worker", "staff");
  const [{ id }] = await srv.sqlAsync("SELECT id FROM users WHERE username='payroll-worker'");
  const day = "2024-07-01", month = "2024-07", monthQuery = `hours?month=${month}`, weekQuery = `hours?payWeek=${day}`;
  const fixedAt = Date.UTC(2024, 6, 1);
  await srv.sqlAsync(`INSERT INTO rota_weeks(week,published_at) VALUES('${day}',${fixedAt});
    INSERT INTO rota_contract_history(user_id,from_day,contract_max,at) VALUES('${id}','2024-06-01',12,${fixedAt});
    INSERT INTO rota_shifts(id,site,day,start,end,break_mins,user_id,updated_at,updated_by) VALUES
      ('pay-confirmed','office','2024-07-01','09:00','17:00',30,'${id}',${fixedAt},'${id}'),
      ('pay-estimate','office','2024-07-02','09:00','15:00',0,'${id}',${fixedAt},'${id}'),
      ('pay-open','office','2024-07-03','09:00','13:00',0,NULL,${fixedAt},'${id}');
    INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind) VALUES
      ('pay-days','${id}','2024-07-04','2024-07-04','PRIVATE LEAVE REASON','approved',${fixedAt},'annual'),
      ('pay-hours','${id}','2024-07-05','2024-07-05','','approved',${fixedAt},'annual'),
      ('pay-sick','${id}','2024-07-06','2024-07-06','','approved',${fixedAt},'sick'),
      ('pay-unpaid','${id}','2024-07-07','2024-07-07','','approved',${fixedAt},'unpaid');
    INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES
      ('pay-days','2024-07-04',100,'days','2024-04-01'),('pay-hours','2024-07-05',350,'hours','2024-04-01');`);
  const confirm = await rota("PUT", "shifts/pay-confirmed/actual", {
    ifUpdatedAt: fixedAt, start: "09:00", end: "17:00", breakMins: 30, note: "PRIVATE RECORDING REASON",
  });
  assert.equal(confirm.status, 200, confirm.text);
  const get = async (query, session) => (await rota("GET", query, undefined, session));
  const review = (await get(monthQuery)).body;
  assert.doesNotMatch(JSON.stringify(review), /PRIVATE/);
  assert.equal(review.signoff.status, "review");
  const line = review.people.find(p => p.userId === id);
  assert.equal(line.plannedHours, 13.5);
  assert.equal(line.recordedHours, 7.5, "confirmed planned times count as recorded");
  assert.equal(line.estimatedHours, 6);
  assert.equal(line.basicHours, 12);
  assert.equal(line.overtime, 1.5);
  assert.deepEqual([line.holidayDays, line.holidayHours, line.sickDays, line.unpaidDays], [1, 3.5, 1, 1]);
  assert.deepEqual(review.missing.map(s => s.id), ["pay-estimate"]);
  assert.equal(review.openShifts, 1);
  assert.equal((await get(monthQuery + "&format=csv")).status, 409);
  assert.equal((await get(weekQuery + "&format=csv")).status, 409);
  assert.equal((await get(`hours?start=${day}&format=csv`)).status, 200, "weekly planning reports stay available");
  const input = { period: month, version: review.signoff.version };
  const sign = (body, session) => rota("POST", "hours/sign-off", body, session);
  for (const [session, status] of [[MGR, 403], [ALEX, 403], [null, 401]]) {
    for (const query of [monthQuery, weekQuery, monthQuery + "&format=csv", weekQuery + "&format=shifts"]) {
      assert.equal((await get(query, session)).status, status);
    }
    assert.equal((await sign({ ...input, acknowledgeWarnings: true }, session)).status, status);
  }
  assert.equal((await sign(input)).status, 400, "warnings require acknowledgement");
  const weekly = (await get(weekQuery)).body;
  assert.equal(weekly.recorded, 7.5);
  assert.equal(weekly.holidayHours, 3.5);
  assert.equal((await sign({ ...input, period: day, acknowledgeWarnings: true })).status, 409, "the review is tied to its own period");
  const approved = { ...input, acknowledgeWarnings: true };
  const [first, retry] = await Promise.all([sign(approved), sign(approved)]);
  assert.equal(first.status, 200, first.text);
  assert.equal(retry.status, 200, retry.text);
  const [receipt] = first.body.signoff.history;
  assert.deepEqual(retry.body.signoff.history, [receipt]);
  assert.equal(receipt.acknowledgedWarnings, true);
  const lockedQuery = monthQuery + "&format=csv&signoff=" + receipt.id;
  const before = (await get(lockedQuery)).text;
  assert.match(before, /Payroll Worker,13.5,12,1.5,1,3.5/);
  assert.doesNotMatch(before, /PRIVATE/);
  const weeklySigned = await sign({ period: day, version: weekly.signoff.version, acknowledgeWarnings: true });
  assert.equal(weeklySigned.status, 200, weeklySigned.text);
  assert.match((await get(weekQuery + "&format=csv")).headers.get("content-disposition"), /payroll-hours-week-of-2024-07-01\.csv/);

  const laterShift = await rota("PUT", "shifts/pay-estimate/actual", { ifUpdatedAt: fixedAt, start: "09:00", end: "14:00", breakMins: 0 });
  assert.equal(laterShift.status, 200, laterShift.text);
  for (const query of [monthQuery, weekQuery]) {
    const changed = (await get(query)).body;
    assert.equal(changed.signoff.status, "changed");
    assert.deepEqual(changed.signoff.changed, [id]);
    assert.equal(changed.people.find(p => p.userId === id).recordedHours, 12.5);
    // A month keeps its signed-off CSV, as submitted (later changes are carried into the next month); a week doesn't.
    const csv = await get(query + "&format=csv");
    if (query === monthQuery) { assert.equal(csv.status, 200); assert.equal(csv.text, before); } else assert.equal(csv.status, 409);
  }
  assert.equal((await get(lockedQuery)).text, before, "the signed-off month as submitted");
  assert.equal((await sign(approved)).status, 409, "an old retry cannot approve the amendment");
  const revised = (await get(monthQuery)).body;
  await srv.sqlAsync("UPDATE rota_leave_days SET units=400 WHERE time_off_id='pay-hours'");
  assert.equal((await sign({ ...approved, version: revised.signoff.version })).status, 409, "an intervening leave edit invalidates the review");
  const refreshed = (await get(monthQuery)).body;
  const result = await sign({ ...approved, version: refreshed.signoff.version });
  assert.equal(result.status, 200, result.text);
  const [newReceipt, oldReceipt] = result.body.signoff.history;
  assert.ok(newReceipt.id > oldReceipt.id);
  assert.deepEqual(oldReceipt, receipt);
  assert.equal((await get(lockedQuery)).status, 409, "a pinned link can't export the newly signed version");
  assert.match((await get(monthQuery + "&format=csv")).text, /Payroll Worker,12.5,12,0.5,1,4/);
  const [stored] = await srv.sqlAsync(`SELECT signed_by, csv, snapshot FROM rota_payroll_signoffs WHERE id=${receipt.id}`);
  assert.equal(stored.csv, before);
  assert.equal(JSON.parse(stored.snapshot).report.people.find(p => p.userId === id).holidayHours, 3.5);
  const [admin] = await srv.sqlAsync("SELECT id FROM users WHERE role='admin'");
  assert.equal(stored.signed_by, admin.id);

  await srv.sqlAsync(`UPDATE rota_shifts SET start='09:15' WHERE id='pay-open';
    INSERT INTO rota_shifts(id,site,day,start,end,updated_at,updated_by) VALUES('pay-other-period','office','2024-12-01','08:00','09:00',${fixedAt},'${id}');`);
  const openChanged = (await get(monthQuery)).body;
  assert.equal(openChanged.signoff.status, "changed");
  assert.equal(openChanged.signoff.unassignedChanged, true);
});

test("payroll aggregates paid minutes once and allocates weekly overtime across the month boundary", async () => {
  const employee = await signUp("Paid Minutes Worker", "paid.minutes", "staff");
  const { user: { id } } = (await req("GET", "/api/auth/me", undefined, employee)).body;
  const week = "2023-10-30", at = Date.UTC(2023, 9, 30);
  await srv.sqlAsync(`INSERT INTO rota_weeks(week,published_at) VALUES('${week}',${at});
    INSERT INTO rota_people(user_id,contract_hours,contract_max,updated_at) VALUES('${id}',23,23,${at});
    INSERT INTO rota_contract_history(user_id,from_day,contract_max,at) VALUES
      ('${id}','2023-10-01',23,${at}), ('${ids.Sam}','2023-10-01',NULL,${at}), ('${ids.Alex}','2023-10-01',NULL,${at});
    INSERT INTO rota_shifts(id,site,day,start,end,break_mins,user_id,updated_at,updated_by,actual_start,actual_end,actual_break)
    VALUES
      ('minutes-mon','office','2023-10-30','09:00','17:00',20,'${id}',${at},'${id}','09:00','17:00',20),
      ('minutes-tue','office','2023-10-31','09:00','17:00',20,'${id}',${at},'${id}','09:00','17:00',20),
      ('minutes-wed','office','2023-11-01','09:00','17:00',10,'${id}',${at},'${id}','09:00','17:00',20),
      ('minutes-thu','office','2023-11-02','09:00','17:00',10,'${id}',${at},'${id}',NULL,NULL,NULL),
      ('minutes-fri','factory','2023-11-03','09:00','17:00',10,'${id}',${at},'${id}',NULL,NULL,NULL),
      ('minutes-sat','factory','2023-11-04','09:00','17:00',10,'${id}',${at},'${id}',NULL,NULL,NULL),
      ('minutes-sam','office','2023-11-02','09:00','09:01',0,'${ids.Sam}',${at},'${id}',NULL,NULL,NULL),
      ('minutes-alex','office','2023-11-02','09:00','09:01',0,'${ids.Alex}',${at},'${id}',NULL,NULL,NULL),
      ('minutes-open-1','office','2023-11-01','09:00','17:00',20,NULL,${at},'${id}',NULL,NULL,NULL),
      ('minutes-open-2','office','2023-11-02','09:00','17:00',20,NULL,${at},'${id}',NULL,NULL,NULL),
      ('minutes-open-3','office','2023-11-03','09:00','17:00',20,NULL,${at},'${id}',NULL,NULL,NULL);`);

  const get = async (path, cookie) => {
    const result = await rota("GET", path, undefined, cookie);
    assert.equal(result.status, 200, result.text);
    return result;
  };
  const personFigures = ({ hours, basicHours, overtime, plannedHours, recordedHours, estimatedHours }) =>
    [hours, basicHours, overtime, plannedHours, recordedHours, estimatedHours];
  const weekly = (await get(`hours?payWeek=${week}`)).body;
  assert.deepEqual(personFigures(weekly.people.find(p => p.userId === id)), [46.5, 23, 23.5, 46.67, 23, 23.5]);
  assert.deepEqual([weekly.total, weekly.basic, weekly.planned, weekly.recorded, weekly.estimated, weekly.openHours],
    [46.53, 23.03, 46.7, 23, 23.53, 23]);
  assert.deepEqual([weekly.siteTotals.office, weekly.siteTotals.factory], [30.87, 15.67]);
  const planner = (await get(`hours?start=${week}`)).body;
  assert.deepEqual([planner.total, planner.overtime, planner.openHours], [46.53, 23.5, 23]);
  assert.deepEqual(planner.siteTotals, weekly.siteTotals);

  const query = "hours?month=2023-11";
  const monthly = (await get(query)).body;
  assert.deepEqual(personFigures(monthly.people.find(p => p.userId === id)), [31.17, 7.67, 23.5, 31.33, 7.67, 23.5]);
  assert.deepEqual([monthly.total, monthly.basic, monthly.overtime], [31.2, 7.7, 23.5]);
  const mine = (await get("mine?from=2023-11-01&to=2023-11-04", employee)).body;
  assert.deepEqual(mine.weeks, [{ week, hours: 46.5, overtime: 23.5 }]);
  assert.deepEqual(mine.shifts.map(s => s.overtime), [0, 7.83, 7.83, 7.83]);
  const signed = await rota("POST", "hours/sign-off", { period: "2023-11", version: monthly.signoff.version, acknowledgeWarnings: true });
  assert.equal(signed.status, 200, signed.text);
  assert.equal(signed.body.signoff.status, "signed");
  assert.match((await get(query + "&format=csv")).text, /Paid Minutes Worker,31\.17,7\.67,23\.5,/);

  await srv.sqlAsync(`INSERT INTO rota_people(user_id,contract_hours,contract_min,contract_max,updated_at) VALUES
      ('${ids.Alex}',0.03,NULL,0.03,${at}), ('${ids.Sam}',NULL,0.02,NULL,${at})
    ON CONFLICT(user_id) DO UPDATE SET contract_hours=excluded.contract_hours,
      contract_min=excluded.contract_min,contract_max=excluded.contract_max;
    UPDATE rota_shifts SET end='09:02' WHERE id='minutes-alex';`);
  const problems = (await get(`week?start=${week}`)).body.problems;
  assert.match(problems.find(p => p.kind === "overtime" && p.userId === ids.Alex).message, /less than 0\.01h overtime/);
  assert.match(problems.find(p => p.kind === "under_contract" && p.userId === ids.Sam).message, /less than 0\.01h short/);
});
