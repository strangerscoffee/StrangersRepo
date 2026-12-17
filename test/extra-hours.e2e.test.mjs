// Claim extra hours in the rota app (small phone, phone, iPad; light and dark): longer on a shift and a shift not on
// the rota, then an admin approves one with other times and declines one in Requests. Admin → People shows the count.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE, reviewedWeekWrite } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN, index = 0;
const cookieOf = (r) => (r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const london = (offset = 0) => new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const mondayOf = (d) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); };
async function staff() {
  const name = "Extra Person " + (++index), username = "extra." + index;
  const u = (await call("POST", "/api/admin/users", { name, username, role: "staff", password: "temporary-password" })).body.user;
  const cookie = (await call("POST", "/api/auth/change", { username, password: "temporary-password", newPassword: "personal-password-1" }, null)).cookie;
  return { ...u, cookie };
}
async function context(viewport, colorScheme, cookie) {
  const c = await browser.newContext({ viewport, colorScheme });
  const [name, value] = cookie.split("="); await c.addCookies([{ name, value, url: srv.base }]);
  const page = await c.newPage(), errors = []; page.on("pageerror", (e) => errors.push(e.message));
  return { c, page, errors };
}
const shot = (p, name) => process.env.WHOLESALE_SCREENSHOT_DIR && p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/extra-${name}.png`, fullPage: true });
const noSideways = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);

before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Extra Admin", username: "owner", password: "owner-password-1", code: SETUP_CODE }, null)).cookie;
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} } });
  const day = london(-1);
  assert.equal((await reviewedWeekWrite(call, "/api/rota/week/publish", { week: mondayOf(day) })).status, 200);
});
after(async () => { await browser?.close(); await srv?.stop(); });

for (const [device, viewport] of [["smallphone", { width: 320, height: 740 }], ["phone", { width: 393, height: 852 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
  test(`claim extra hours ${device} ${colorScheme}: longer on a shift`, { timeout: 120000 }, async () => {
    const u = await staff(), day = london(-1);
    assert.equal((await call("POST", "/api/rota/shifts", { site: "cafe", day, start: "08:00", end: "16:00", breakMins: 30, job: "", userId: u.id })).status, 200);
    await reviewedWeekWrite(call, "/api/rota/week/publish", { week: mondayOf(day) });
    const { c, page: p, errors } = await context(viewport, colorScheme, u.cookie);
    try {
      await p.goto(srv.base + "/rota/#mine");
      await p.locator(".extra-link").click();
      await p.locator(".xh-form").waitFor();
      assert.match(await p.locator(".xh-page").innerText(), /No claims yet/);
      await p.locator(".xh-choice", { hasText: "I worked longer on a shift" }).click();
      await p.locator(".xh-shift").first().click();
      assert.equal(await p.locator('[data-xh-focus="start"]').inputValue(), "08:00");
      await p.locator('[data-xh-focus="end"]').fill("17:30");
      assert.match(await p.locator(".xh-sum").innerText(), /7h 30m on the rota → 9h worked: \+1h 30m extra/);
      await p.locator(".xh-send button").click();
      assert.match(await p.locator(".xh-err").innerText(), /Say why/);
      assert.equal(await p.locator('[data-xh-focus="reason"]').evaluate((x) => x === document.activeElement), true);
      await p.locator('[data-xh-focus="reason"]').fill("Stayed to cover a late delivery");
      assert.equal(await noSideways(p), true, "no sideways scroll");
      // Every box stays inside its card (iPhone Safari gives time boxes a minimum width of their own).
      assert.deepEqual(await p.locator(".xh-step").evaluateAll(steps => steps.flatMap(step => {
        const card = step.getBoundingClientRect();
        return [...step.querySelectorAll("input,select,textarea")].filter(box => { const r = box.getBoundingClientRect(); return r.left < card.left - 0.5 || r.right > card.right + 0.5; }).map(box => box.dataset.xhFocus);
      })), []);
      await shot(p, `form-${device}-${colorScheme}`);
      await p.locator(".xh-send button").click();
      await p.locator(".xh-done").waitFor();
      assert.match(await p.locator(".xh-page").innerText(), /Sent for approval[\s\S]*1h 30m extra[\s\S]*Waiting for approval/);
      await shot(p, `sent-${device}-${colorScheme}`);
      assert.deepEqual(errors, []);
    } finally { await c.close(); }
  });
}

test("a shift not on the rota, then an admin approves one with other times and declines one", { timeout: 180000 }, async () => {
  const u = await staff(), day = london(-1);
  const { c, page: p, errors } = await context({ width: 393, height: 852 }, "light", u.cookie);
  try {
    await p.goto(srv.base + "/rota/#extra");
    await p.locator(".xh-choice", { hasText: "wasn't on the rota" }).click();
    await p.locator('[data-xh-focus="site"]').selectOption("asg");
    await p.locator('[data-xh-focus="day"]').fill(day);
    await p.locator('[data-xh-focus="start"]').fill("12:00");
    await p.locator('[data-xh-focus="end"]').fill("16:00");
    await p.locator('[data-xh-focus="reason"]').fill("Covered ASG when Joe went home");
    await p.locator(".xh-send button").click();
    await p.locator(".xh-done").waitFor();
    await p.getByRole("button", { name: "Claim more hours" }).click();
    await p.locator(".xh-choice", { hasText: "wasn't on the rota" }).click();
    await p.locator('[data-xh-focus="site"]').selectOption("office");
    await p.locator('[data-xh-focus="start"]').fill("09:00");
    await p.locator('[data-xh-focus="end"]').fill("10:00");
    await p.locator('[data-xh-focus="reason"]').fill("Team meeting");
    await p.locator(".xh-send button").click();
    await p.locator(".xh-done").waitFor();
    assert.deepEqual(errors, []);
  } finally { await c.close(); }

  // The admin: a count beside People in Admin, then Requests in the rota.
  for (const colorScheme of ["light", "dark"]) {
    const a = await context({ width: 820, height: 1180 }, colorScheme, ADMIN);
    try {
      await a.page.goto(srv.base + "/rota/#requests");
      const card = a.page.locator(".request-card[data-extra-claim]", { hasText: "4h extra" });
      await card.waitFor();
      assert.match(await card.innerText(), /Not on the rota[\s\S]*ASG[\s\S]*Covered ASG when Joe went home/);
      await shot(a.page, `requests-ipad-${colorScheme}`);
      if (colorScheme === "dark") {
        await card.getByRole("button", { name: "Review claim" }).click();
        await a.page.locator("#xh_end").fill("15:30");
        assert.match(await a.page.locator(".sbody").innerText(), /3h 30m paid/);
        await a.page.getByRole("button", { name: "Approve with these times" }).click();
        await a.page.locator(".toast", { hasText: "Approved" }).waitFor();
        const meeting = a.page.locator(".request-card[data-extra-claim]", { hasText: "1h extra" });
        await meeting.getByRole("button", { name: "Review claim" }).click();
        await a.page.getByRole("button", { name: "Decline" }).click();
        assert.match(await a.page.locator(".sbody .smsg").innerText(), /Say why/);
        await a.page.locator("#xh_note").fill("Meetings are paid separately");
        await shot(a.page, `review-ipad-${colorScheme}`);
        await a.page.getByRole("button", { name: "Decline" }).click();
        await a.page.locator(".toast", { hasText: "Declined" }).waitFor();
        await a.page.locator(".request-empty", { hasText: "No extra hours waiting" }).waitFor({ state: "attached" }).catch(() => {});
      }
      assert.deepEqual(a.errors, []);
    } finally { await a.c.close(); }
  }
  const added = (await call("GET", `/api/rota/week?start=${mondayOf(day)}`)).body.shifts.find((s) => s.userId === u.id && s.site === "asg");
  assert.deepEqual([added.start, added.end, added.hours], ["12:00", "15:30", 3.5]);

  // The person sees both decisions.
  const s = await context({ width: 393, height: 852 }, "dark", u.cookie);
  try {
    await s.page.goto(srv.base + "/rota/#extra");
    await s.page.locator(".xh-claim").first().waitFor();
    const text = await s.page.locator(".xh-claims").innerText();
    assert.match(text, /Approved/);
    assert.match(text, /Not approved[\s\S]*Meetings are paid separately|Meetings are paid separately[\s\S]*Not approved/);
    await shot(s.page, "decided-phone-dark");
  } finally { await s.c.close(); }
});

test("Admin shows waiting claims beside People", { timeout: 120000 }, async () => {
  const u = await staff();
  assert.equal((await call("POST", "/api/rota/extra-hours", { requestKey: crypto.randomUUID(), site: "cafe", day: london(-2), start: "13:00", end: "15:00", reason: "Deep clean" }, u.cookie)).status, 200);
  for (const viewport of [{ width: 1280, height: 900 }, { width: 393, height: 852 }]) {
    const a = await context(viewport, "light", ADMIN);
    try {
      await a.page.goto(srv.base + "/admin/#overview");
      const badge = a.page.locator(viewport.width > 1000 ? '#sideNav [data-go="schedule"] .badge' : '#tabBar [data-go="schedule"] .badge');
      await badge.waitFor({ timeout: 20000 });
      assert.equal(await badge.innerText(), String((await call("GET", "/api/admin/extra-hours/pending")).body.count));
      assert.match(await a.page.locator("#main").innerText(), /claimed (\d+h )?(\d+m )?extra/);
      await shot(a.page, `admin-${viewport.width}`);
      assert.deepEqual(a.errors, []);
    } finally { await a.c.close(); }
  }
});
