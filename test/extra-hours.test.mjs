// Extra hours claims (src/rota/extraHours.ts, the owner's request of 17 Dec 2026): staff claim hours worked beyond the
// rota (longer on a shift, or a shift not on the rota) up to 31 days back; nothing changes until an admin approves it,
// as claimed or with other times, or declines it with a reason. Admins are emailed and see it on the Overview; the
// person is emailed the decision; approved hours are on the rota and in payroll. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startServer, SETUP_CODE, reviewedWeekWrite } from "./harness.mjs";

let srv, mock, ADMIN, ALEX, BETH, MGR;
const ids = {}, sent = [];
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sfbb_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const london = (offset = 0) => new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const mondayOf = (d) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); };
async function person(name, role = "staff") {
  const u = (await call("POST", "/api/admin/users", { name, username: name.toLowerCase(), role, password: "temporary-password", email: name.toLowerCase() + "@example.test" })).body.user;
  ids[name] = u.id;
  return (await call("POST", "/api/auth/change", { username: name.toLowerCase(), password: "temporary-password", newPassword: name.toLowerCase() + "-own-password" }, null)).cookie;
}
async function shift(userId, day, start, end, breakMins = 30, site = "cafe") {
  const r = await call("POST", "/api/rota/shifts", { site, day, start, end, breakMins, job: "", userId });
  assert.equal(r.status, 200, r.text); return r.body.shift;
}
const publish = (day) => reviewedWeekWrite(call, "/api/rota/week/publish", { week: mondayOf(day) });
const claim = (cookie, body) => call("POST", "/api/rota/extra-hours", { requestKey: crypto.randomUUID(), reason: "Stayed to cover a late delivery", ...body }, cookie);
const shiftOn = async (id, day) => (await call("GET", `/api/rota/week?start=${mondayOf(day)}`)).body.shifts.find((s) => s.id === id);
async function waitFor(n) { const end = Date.now() + 8000; while (sent.length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 100)); }
const mails = (to, subject) => sent.filter((m) => [m.to].flat().includes(to) && subject.test(m.subject));

before(async () => {
  mock = createServer((rq, rs) => { let b = ""; rq.on("data", (d) => b += d); rq.on("end", () => { try { sent.push(JSON.parse(b)); } catch {} rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "test-" + sent.length })); }); });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  srv = await startServer({ writeLimit: 4000, vars: { RESEND_API_KEY: "re_test_key", RESEND_API_URL: `http://127.0.0.1:${mock.address().port}/emails` } });
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Owner", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  await call("PATCH", `/api/admin/users/${(await call("GET", "/api/admin/users")).body.users[0].id}`, { email: "owner@example.test" });
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} } });
  ALEX = await person("Alex"); BETH = await person("Beth"); MGR = await person("Mona", "manager");
});
after(async () => { await srv?.stop(); mock?.close(); });

test("longer on a shift: claimed, approved with other times, on the rota and in payroll", async () => {
  const day = london(-1);
  const s = await shift(ids.Alex, day, "08:00", "16:00", 30);
  // Only shifts on the published rota can be claimed on.
  assert.equal((await claim(ALEX, { shiftId: s.id, start: "08:00", end: "18:00", breakMins: 30 })).status, 404);
  await publish(day);
  const mine = await call("GET", "/api/rota/extra-hours", undefined, ALEX);
  assert.equal(mine.status, 200, mine.text);
  assert.deepEqual(mine.body.shifts.map((x) => [x.id, x.hours]), [[s.id, 7.5]]);
  assert.equal((await claim(ALEX, { shiftId: s.id, start: "08:00", end: "16:00", breakMins: 30 })).status, 400, "no more than the rota");
  assert.equal((await claim(ALEX, { shiftId: s.id, start: "08:00", end: "18:00", breakMins: 30, reason: " " })).status, 400, "a reason is needed");
  assert.equal((await claim(BETH, { shiftId: s.id, start: "08:00", end: "18:00", breakMins: 30 })).status, 404, "not someone else's shift");
  const body = { requestKey: crypto.randomUUID(), shiftId: s.id, start: "08:00", end: "18:00", breakMins: 30, reason: "Stayed to cover a late delivery" };
  const first = await call("POST", "/api/rota/extra-hours", body, ALEX);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.claim.extraHours, 2);
  assert.equal(first.body.claim.status, "pending");
  assert.equal(first.body.claim.userId, undefined, "the person gets their own view only");
  assert.equal((await call("POST", "/api/rota/extra-hours", body, ALEX)).body.replayed, true, "a retry is the same claim");
  assert.equal((await claim(ALEX, { shiftId: s.id, start: "07:00", end: "18:00", breakMins: 30 })).status, 409, "one waiting claim per shift");
  assert.equal((await shiftOn(s.id, day)).hours, 7.5, "nothing changes until it's approved");
  await waitFor(1);
  assert.equal(mails("owner@example.test", /Alex claimed 2h extra hours/).length, 1, "admins are emailed");
  assert.equal(mails("alex@example.test", /./).length, 0);

  // The month's payroll warns about the waiting claim.
  const month = day.slice(0, 7);
  assert.equal((await call("GET", `/api/rota/hours?month=${month}`)).body.pendingClaims, 1);
  // Admins see it in Requests and on the Overview, with a count; managers and staff don't.
  const req = await call("GET", "/api/rota/requests");
  assert.deepEqual(req.body.extraHours.map((c) => [c.name, c.extraHours, c.planned.start]), [["Alex", 2, "08:00"]]);
  for (const who of [MGR, BETH, ALEX]) assert.equal((await call("GET", "/api/rota/requests", undefined, who)).body.extraHours, undefined);
  assert.equal((await call("GET", "/api/admin/extra-hours/pending")).body.count, 1);
  const notice = (await call("GET", "/api/admin/overview")).body.attention.find((a) => a.id === `extra:${first.body.claim.id}`);
  assert.match(notice.title, /^Alex claimed 2h extra on /);
  assert.equal(notice.action.href, "#schedule/requests");
  for (const who of [MGR, BETH]) assert.equal((await call("POST", `/api/rota/extra-hours/${first.body.claim.id}/decide`, { ifVersion: 1, action: "approve" }, who)).status, 403);

  // The admin approves with a finish of 17:30 instead.
  assert.equal((await call("POST", `/api/rota/extra-hours/${first.body.claim.id}/decide`, { ifVersion: 9, action: "approve" })).status, 409, "version-checked");
  const ok = await call("POST", `/api/rota/extra-hours/${first.body.claim.id}/decide`, { ifVersion: 1, action: "approve", start: "08:00", end: "17:30", breakMins: 30, note: "Delivery was done by 17:30" });
  assert.equal(ok.status, 200, ok.text);
  const after = await shiftOn(s.id, day);
  assert.deepEqual([after.actualStart, after.actualEnd, after.hours, after.adjustNote], ["08:00", "17:30", 9, "Extra hours: Stayed to cover a late delivery"]);
  assert.deepEqual([after.start, after.end], ["08:00", "16:00"], "the plan is kept");
  assert.equal((await call("POST", `/api/rota/extra-hours/${first.body.claim.id}/decide`, { ifVersion: 2, action: "decline", note: "x" })).status, 409, "decided once");
  const pay = (await call("GET", `/api/rota/hours?month=${month}`)).body;
  assert.equal(pay.pendingClaims, 0);
  assert.equal(pay.people.find((p) => p.name === "Alex").hours, 9);
  assert.equal((await call("GET", "/api/admin/extra-hours/pending")).body.count, 0);
  assert.ok(!(await call("GET", "/api/admin/overview")).body.attention.some((a) => String(a.id || "").startsWith("extra:")));
  await waitFor(2);
  const told = mails("alex@example.test", /Extra hours approved/);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /approved with different times: 08:00–17:30/);
  assert.match(told[0].text, /Delivery was done by 17:30/);
  const own = (await call("GET", "/api/rota/extra-hours", undefined, ALEX)).body.claims[0];
  assert.deepEqual([own.status, own.final.end, own.approvedExtra, own.decidedBy], ["approved", "17:30", 1.5, undefined]);
});

test("a shift not on the rota: overlap refused, approved as a new shift; declines need a reason; cancelling", async () => {
  const day = london(-2);
  await shift(ids.Beth, day, "08:00", "12:00", 0);
  await publish(day);
  assert.equal((await claim(BETH, { site: "cafe", day, start: "11:00", end: "15:00" })).status, 409, "overlaps their own shift");
  assert.equal((await claim(BETH, { site: "moon", day, start: "13:00", end: "16:00" })).status, 400);
  assert.equal((await claim(BETH, { site: "asg", day: london(1), start: "13:00", end: "16:00" })).status, 400, "not a day still to come");
  assert.equal((await claim(BETH, { site: "asg", day: london(-31), start: "13:00", end: "16:00" })).status, 400, "31 days back at most");
  assert.equal((await claim(BETH, { site: "asg", day: london(-30), start: "13:00", end: "14:00" })).status, 200, "30 days ago is within the month");
  const c = (await claim(BETH, { site: "asg", day, start: "13:00", end: "17:00", breakMins: 0 })).body.claim;
  assert.equal(c.extraHours, 4);
  const ok = await call("POST", `/api/rota/extra-hours/${c.id}/decide`, { ifVersion: c.version, action: "approve" });
  assert.equal(ok.status, 200, ok.text);
  const added = await shiftOn(ok.body.shiftId, day);
  assert.deepEqual([added.site, added.userId, added.start, added.end, added.hours, added.adjusted], ["asg", ids.Beth, "13:00", "17:00", 4, true]);

  // Declining needs a reason the person sees.
  const d = (await claim(BETH, { site: "office", day: london(-3), start: "09:00", end: "10:00" })).body.claim;
  assert.equal((await call("POST", `/api/rota/extra-hours/${d.id}/decide`, { ifVersion: d.version, action: "decline" })).status, 400);
  assert.equal((await call("POST", `/api/rota/extra-hours/${d.id}/decide`, { ifVersion: d.version, action: "decline", note: "That was a team meeting, paid separately" })).status, 200);
  assert.equal((await call("GET", `/api/rota/week?start=${mondayOf(london(-3))}`)).body.shifts.filter((s) => s.site === "office").length, 0, "nothing added");
  await waitFor(sent.length + 1);
  assert.match(mails("beth@example.test", /not approved/)[0].text, /team meeting/);

  // People cancel their own waiting claims, not anyone else's.
  const e = (await claim(BETH, { site: "office", day: london(-4), start: "09:00", end: "10:00" })).body.claim;
  assert.equal((await call("DELETE", `/api/rota/extra-hours/${e.id}`, undefined, ALEX)).status, 409);
  assert.equal((await call("DELETE", `/api/rota/extra-hours/${e.id}`, undefined, BETH)).status, 200);
  assert.ok(!(await call("GET", "/api/rota/requests")).body.extraHours.some((x) => x.id === e.id));
});

test("a shift changed after the claim isn't overwritten: the approval is refused to look again", async () => {
  const day = london(-5);
  const s = await shift(ids.Alex, day, "08:00", "12:00", 0);
  await publish(day);
  const c = (await claim(ALEX, { shiftId: s.id, start: "08:00", end: "13:00" })).body.claim;
  const moved = await call("PATCH", `/api/rota/shifts/${s.id}`, { userId: ids.Beth });
  assert.equal(moved.status, 200, moved.text);
  assert.equal((await call("POST", `/api/rota/extra-hours/${c.id}/decide`, { ifVersion: c.version, action: "approve" })).status, 409);
  assert.equal((await shiftOn(s.id, day)).adjusted, false);
});
