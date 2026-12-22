// Browser test of the rota app (public/rota/) against `wrangler dev`, on a phone and an iPad in landscape:
// a manager adds a shift, fills it from the suggestions and publishes; staff see it in My shifts; the diary's
// Today shows who's on; a pickup goes through to approval. Run with `npm run test:e2e` (needs Playwright).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { startServer, SETUP_CODE, reviewedWeekWrite, serverTimeIs } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let srv, browser, ADMIN, ALEX_COOKIES, ALEX_ID;
// The session a response sets (its first Set-Cookie may remove an older, host-only copy: src/auth.ts).
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}
const londonToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (s, n) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const settings = { units: [], opening: [{ id: "o1", t: "Hands washed" }], closing: [{ id: "c1", t: "Bins emptied" }], weekly: [], closedDays: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true };

before(async () => {
  srv = await startServer({ writeLimit: 2000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  await call("POST", "/api/admin/users", { name: "Alex Brown", username: "alex", role: "staff", password: "temp-pass-1" });
  const c = await fetch(srv.base + "/api/auth/change", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alex", password: "temp-pass-1", newPassword: "alex-own-pass" }) });
  const [name, value] = cookieOf(c).split("=");
  ALEX_COOKIES = [{ name, value, url: srv.base }];
  await call("POST", "/api/db/set", { path: "settings/main", data: settings });
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: settings });
  ALEX_ID = (await call("GET", "/api/rota/week")).people.find((p) => p.name === "Alex Brown").id;
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function pageFor(viewport, cookies, colorScheme) {
  const ctx = await browser.newContext({ viewport, colorScheme, hasTouch: true, isMobile: viewport.width < 1024 });
  const [name, value] = (cookies ? null : ADMIN.split("=")) || [];
  await ctx.addCookies(cookies || [{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return { ctx, page, errors };
}

async function matchedActionRows(actions) {
  const boxes = await actions.evaluateAll(nodes => nodes.filter(node => node.getClientRects().length).map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return { name: node.textContent, x, y, width, height, radii: [style.borderTopLeftRadius, style.borderTopRightRadius,
      style.borderBottomLeftRadius, style.borderBottomRightRadius] };
  }));
  assert.ok(boxes.length >= 2);
  const rows = [];
  for (const box of boxes) {
    assert.ok(box.height >= 43.99, JSON.stringify(box));
    assert.deepEqual(box.radii, ["10px", "10px", "10px", "10px"], box.name);
    const row = rows.find(row => Math.abs(row[0].y - box.y) < 1);
    if (row) row.push(box);
    else rows.push([box]);
  }
  for (const row of rows) {
    for (let i = 1; i < row.length; i++) {
      const [previous, current] = [row[i - 1], row[i]];
      assert.ok(Math.abs(previous.width - current.width) < 1 && Math.abs(previous.height - current.height) < 1,
        JSON.stringify({ previous, current }));
      assert.ok(Math.abs(current.x - previous.x - previous.width - 8) < 1, JSON.stringify({ previous, current }));
    }
  }
}

test("Week and Day show simultaneous cover and staff can pick up only eligible shifts on desktop and phone", async () => {
  const today = londonToday();
  const weekday = (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7;
  const week = addDays(today, 14 - weekday);
  const tuesday = addDays(week, 1), wednesday = addDays(week, 2), thursday = addDays(week, 3);
  const will = (await call("GET", "/api/rota/week?start=" + week)).people.find(p => p.name === "Will Owner").id;
  const settings = (await call("GET", "/api/rota/sites")).sites.find(site => site.id === "cafe");
  const latest = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
  const endedDay = latest >= "00:01" ? today : addDays(today, -1);
  const ids = [];
  const add = async (site, day, start, end, userId = null) => {
    const { shift } = await call("POST", "/api/rota/shifts", { site, day, start, end, userId, breakMins: 0 });
    ids.push(shift.id);
    return shift;
  };
  try {
    await call("PUT", "/api/rota/sites/cafe", { opensAt: "08:00", closesAt: "16:00", minPeople: 2 });
    await add("cafe", week, "08:00", "12:00", ALEX_ID);
    await add("cafe", week, "12:00", "16:00", will);
    await add("cafe", tuesday, "08:00", "16:00", ALEX_ID);
    srv.sql(`INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind,from_time,to_time)
      VALUES ('browser-cover-partial','${ALEX_ID}','${tuesday}','${tuesday}','','approved',1,'annual','10:15','12:45')`);

    const ended = await add("office", endedDay, "00:00", "00:01");
    await add("office", wednesday, "21:00", "23:00", ALEX_ID);
    const shortRest = await add("office", thursday, "08:00", "09:00");
    const eligible = await add("office", thursday, "10:00", "11:00");
    await reviewedWeekWrite(call, "/api/rota/week/publish", { week: endedDay });
    // Inspect the draft while its checks are visible, then publish these opportunities for staff.
    for (const width of [1440, 390]) {
      const m = await pageFor({ width, height: 900 });
      try {
        await m.page.goto(srv.base + "/rota/#week/" + week);
        const cell = day => m.page.locator(`[data-move-site="cafe"][data-move-day="${day}"] .cover.short`);
        const selectDay = async day => {
          if (width < 1024) await m.page.locator(`button[data-move-day="${day}"]`).click();
        };
        await selectDay(week);
        assert.equal(await cell(week).locator(".num").innerText(), "1/2 cover");
        await selectDay(tuesday);
        assert.equal(await cell(tuesday).locator(".num").innerText(), "0/2 cover");
        await matchedActionRows(m.page.locator(".rota-week-actions > .btn"));
        if (width === 390) {
          const nav = m.page.getByRole("group", { name: "Week navigation" });
          const period = await nav.locator("[data-calendar-switcher]").boundingBox();
          const reset = await nav.getByRole("button", { name: "This week", exact: true }).boundingBox();
          assert.ok(period.x + period.width < reset.x && reset.height >= 44 && Math.abs(period.y - reset.y) < 1);
          await matchedActionRows(m.page.locator(`.sitecard[data-move-site="cafe"][data-move-day="${tuesday}"] .scardr > button`));
        }
        if (process.env.ROTA_WORKSPACE_SHOTS) {
          await mkdir(process.env.ROTA_WORKSPACE_SHOTS, { recursive: true });
          await m.page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
          await m.page.screenshot({ path: `${process.env.ROTA_WORKSPACE_SHOTS}/planner-with-shifts-${width}.jpg`, animations: "disabled" });
          if (width === 390) {
            await m.page.locator(`.sitecard[data-move-site="cafe"][data-move-day="${tuesday}"]`).scrollIntoViewIfNeeded();
            await m.page.screenshot({ path: `${process.env.ROTA_WORKSPACE_SHOTS}/planner-with-shifts-390-detail.jpg`, animations: "disabled" });
          }
        }
        await m.page.goto(srv.base + "/rota/#day/cafe/" + tuesday);
        const gap = m.page.getByRole("img", { name: "10:15–12:45, 0 people, below minimum of 2" });
        await gap.waitFor();
        assert.ok(await gap.evaluate(el => el.getBoundingClientRect().width > 0));
        await m.page.getByRole("img", { name: "08:00–10:15, 1 person, below minimum of 2" }).waitFor();
        await m.page.getByRole("img", { name: "12:45–16:00, 1 person, below minimum of 2" }).waitFor();
        assert.deepEqual(m.errors, []);
      } finally { await m.ctx.close(); }
    }
    await reviewedWeekWrite(call, "/api/rota/week/publish", { week });
    for (const width of [1440, 390]) {
      const a = await pageFor({ width, height: 900 }, ALEX_COOKIES);
      try {
        await a.page.goto(srv.base + "/rota/#swaps");
        const pickup = a.page.locator(".ocard", { hasText: "10:00–11:00" });
        await pickup.waitFor();
        for (const shift of [ended, shortRest]) {
          assert.equal(await a.page.locator(".ocard", { hasText: shift.start + "–" + shift.end }).count(), 0);
        }
        if (width === 390) {
          await pickup.getByRole("button", { name: "I'll take it" }).click();
          await a.page.locator("#toast", { hasText: "approves it before it's yours" }).waitFor();
        }
        assert.deepEqual(a.errors, []);
      } finally { await a.ctx.close(); }
    }
    const pending = (await call("GET", "/api/rota/requests")).requests.find(r => r.shift?.id === eligible.id);
    assert.ok(pending);
    const manager = await pageFor({ width: 390, height: 825 });
    try {
      const { page } = manager;
      await page.goto(srv.base + "/rota/#requests");
      const card = page.locator(".request-card", { hasText: "10:00–11:00" });
      const review = card.getByRole("button", { name: "Review request" });
      await review.press("Enter");
      const sheet = page.getByRole("dialog", { name: "Review shift pickup" });
      await sheet.getByText(/10:00–11:00/).waitFor();
      await sheet.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)));
      await matchedActionRows(sheet.locator(".sfoot > button"));
      await page.keyboard.press("Escape");
      assert.ok(await review.evaluate(node => node === document.activeElement));
      await review.press("Enter");
      await sheet.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByRole("heading", { name: "Requests", exact: true }).waitFor();
      await card.waitFor({ state: "detached" });
      assert.ok(await page.locator("#pageTitle").evaluate(node => node === document.activeElement));
      assert.deepEqual(manager.errors, []);
    } finally { await manager.ctx.close(); }
    assert.equal((await call("GET", "/api/rota/requests")).requests.some(q => q.id === pending.id), false);
  } finally {
    srv.sql("DELETE FROM rota_time_off WHERE id='browser-cover-partial'");
    for (const id of ids) await call("DELETE", "/api/rota/shifts/" + id);
    await call("PUT", "/api/rota/sites/cafe", settings);
  }
});

test("the Rota workspace keeps team search and primary actions usable across widths", async () => {
  const routes = ["week", "mine", "leave", "requests", "leave-admin", "sick", "more", "hours", "settings"];
  for (const [width, scheme] of [[320, "dark"], [390, "light"], [1440, "light"]]) {
    const { ctx, page, errors } = await pageFor({ width, height: 850 }, null, scheme);
    try {
      await page.goto(srv.base + "/rota/#week");
      const search = page.getByRole("searchbox", { name: "Find a person" });
      await search.fill("Alex");
      const people = page.getByRole("region", { name: "People this week" });
      await people.getByRole("status").filter({ hasText: "1 person found" }).waitFor();
      assert.equal(await people.locator(".plist").getByRole("button").count(), 1);
      const alex = people.getByRole("button", { name: /Alex Brown/ });
      await alex.press("Enter");
      assert.equal(await alex.getAttribute("aria-pressed"), "true");
      assert.ok(await alex.evaluate(node => node === document.activeElement));
      assert.equal(await search.inputValue(), "Alex");
      await search.fill("nobody matches");
      await people.getByRole("status").filter({ hasText: "No matching people" }).waitFor();
      await people.getByText("Alex Brown highlighted", { exact: true }).waitFor();
      await people.getByRole("button", { name: "Clear highlight" }).press("Enter");
      assert.ok(await people.getByRole("heading").evaluate(node => node === document.activeElement));
      assert.equal(await people.locator(".plist [aria-pressed=true]").count(), 0);
      await search.fill("");
      if (process.env.ROTA_WORKSPACE_SHOTS) await page.locator("#toast").waitFor({ state: "hidden" });
      for (const route of routes) {
        await page.goto(srv.base + "/rota/#" + route);
        await page.locator(`body[data-page="${route}"] #page[aria-busy="false"]`).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${route} at ${width}`);
        if (route === "leave" || route === "leave-admin") await matchedActionRows(page.locator("#pageAction > .btn"));
        if (route === "hours") await matchedActionRows(page.locator(".hdl > .btn"));
        if (route === "sick") await matchedActionRows(page.locator(".sick-choices > button"));
        if (process.env.ROTA_WORKSPACE_SHOTS) {
          await mkdir(process.env.ROTA_WORKSPACE_SHOTS, { recursive: true });
          await page.evaluate(() => {
            document.activeElement?.blur();
            window.scrollTo({ top: 0, behavior: "instant" });
          });
          await page.screenshot({ path: `${process.env.ROTA_WORKSPACE_SHOTS}/${route}-${width}-${scheme}.png`, animations: "disabled" });
        }
      }
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test("the Rota account menu stays inside the viewport when switching from desktop to phone", async () => {
  const { ctx, page } = await pageFor({ width: 1440, height: 900 });
  try {
    await page.goto(srv.base + "/rota/#leave");
    await page.locator("body[data-page=leave] #page[aria-busy=false]").waitFor();
    const account = page.getByRole("button", { name: /^Account \S+$/ });
    const menu = page.getByRole("menu", { name: "Account" });
    await account.press("ArrowDown");
    await menu.waitFor({ timeout: 3000 });
    assert.ok(await menu.getByRole("menuitem").first().evaluate(node => node === document.activeElement));
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForFunction(() => {
      const box = document.querySelector("#acctMenu").getBoundingClientRect();
      return box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    }, null, { timeout: 3000 });
    if (process.env.SHOT_DIR) await page.screenshot({ path: process.env.SHOT_DIR + "/rota-account-phone.png" });
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.equal(await account.evaluate(node => node === document.activeElement), true);
  } finally { await ctx.close(); }
});

test("narrow Rota section buttons keep Holidays and Requests intact", async () => {
  const { ctx, page } = await pageFor({ width: 320, height: 568 });
  try {
    await page.goto(srv.base + "/rota/#requests");
    await page.locator("body[data-page=requests] #page[aria-busy=false]").waitFor();
    await page.addStyleTag({ content: "#tabbar .tab { font-family: monospace; font-size: 12px; }" });
    // The requests badge can redraw the tab bar while the page is already ready.
    const labels = await page.evaluate(() => [...document.querySelectorAll("#tabbar .tab > span:first-of-type")].map(node => {
      const range = new Range();
      range.selectNodeContents(node);
      return { text: node.textContent, lines: range.getClientRects().length, width: node.parentNode.getBoundingClientRect().width };
    }));
    for (const label of labels) assert.ok(label.width >= 44, JSON.stringify(label));
    for (const word of ["Holidays", "Requests"]) assert.equal(labels.find(label => label.text === word).lines, 1, word);
  } finally { await ctx.close(); }
});

test("the day planner keeps short site names on one line on a narrow phone", async () => {
  const { ctx, page } = await pageFor({ width: 320, height: 640 });
  try {
    await page.goto(srv.base + "/rota/#day/roastery/" + londonToday());
    const group = page.getByRole("group", { name: "Site", exact: true });
    await group.waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (process.env.SHOT_DIR) await page.screenshot({ path: process.env.SHOT_DIR + "/rota-day-320.png", animations: "disabled" });
    const shortNames = await group.locator("button").evaluateAll(buttons => buttons
      .filter(button => ["Roastery", "Factory", "Office"].includes(button.textContent))
      .map(button => {
        const range = new Range();
        range.selectNodeContents(button);
        return { name: button.textContent, lines: range.getClientRects().length };
      }));
    assert.ok(shortNames.some(site => site.name === "Roastery"));
    for (const site of shortNames) assert.equal(site.lines, 1, site.name);
  } finally { await ctx.close(); }
});

test("the Rota week picker spans the phone header, jumps to the chosen week and respects staff date limits", async () => {
  const { ctx, page } = await pageFor({ width: 320, height: 700 });
  page.setDefaultTimeout(10000);
  try {
    await page.goto(srv.base + "/rota/#week/2026-12-28");
    const group = page.getByRole("group", { name: "Week navigation" });
    const picker = group.getByLabel("Choose a week by date");
    await picker.waitFor();
    assert.equal(await picker.inputValue(), "2026-12-28");
    assert.match(await group.locator("[data-calendar-display]").textContent(), /2026.*2027/);
    const bounds = await group.locator("[data-calendar-switcher]").evaluate(el => {
      const box = n => n.getBoundingClientRect();
      const header = box(document.querySelector(".trow")), track = box(el);
      const previous = box(el.firstElementChild), field = box(el.querySelector("input")), next = box(el.lastElementChild);
      return { fits: Math.abs(track.left - header.left) < 1 && Math.abs(track.right - header.right) < 1,
        separate: previous.right < field.left && field.right < next.left,
        target: Math.min(previous.width, previous.height, field.height, next.width, next.height) };
    });
    assert.ok(bounds.fits && bounds.separate && bounds.target >= 44);
    await picker.fill("2027-01-14");
    await page.waitForFunction(() => document.querySelector("[data-calendar-field] input")?.value === "2027-01-11");
    await group.getByRole("button", { name: "Previous week" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("[data-calendar-field] input")?.value === "2027-01-04");
    await page.goto(srv.base + "/rota/#mine");
    await page.getByRole("heading", { name: "My shifts" }).waitFor();
    const min = await picker.getAttribute("min");
    assert.ok(min);
    await picker.fill(min);
    await group.getByRole("button", { name: "Previous week", disabled: true }).waitFor();
    await picker.fill(addDays(min, -1));
    assert.equal(await picker.inputValue(), min);
    await group.getByRole("button", { name: "This week" }).click();
    await group.getByRole("button", { name: "This week" }).waitFor({ state: "hidden" });
  } finally { await ctx.close(); }
});

// During entry animation, Chromium can report a 44px element as 43.999992px.
// Only ignore floating-point noise; a visibly undersized or overlapping target still fails.
const roundCssPx = value => Math.round(value * 1000) / 1000;
for (const width of [390, 768, 820, 1024, 1440]) {
  test(`Rota staff week and holiday navigation match the content width at ${width}px`, async () => {
    const { ctx, page } = await pageFor({ width, height: width===820 ? 1000 : 844 }, ALEX_COOKIES);
    try {
      for (const [route, unit, header] of [["mine", "Week", ".trow"], ["leave", "Month", ".leave-calendar-head"]]) {
        await page.goto(srv.base + "/rota/#" + route);
        const track = page.getByRole("group", { name: unit+" navigation", exact:true }).locator("[data-calendar-switcher]");
        await track.waitFor();
        const { left, right, target, separate } = await track.evaluate((el,container)=>{
          const box = n => n.getBoundingClientRect();
          const area = box(el.closest(container)), t = box(el);
          const p = box(el.firstElementChild), f = box(el.querySelector("input")), n = box(el.lastElementChild);
          return { left:t.left-area.left, right:area.right-t.right,
            target:Math.min(p.width,p.height,f.height,n.width,n.height),
            separate:p.right<f.left && f.right<n.left };
        },header);
        assert.ok(roundCssPx(target)>=44 && separate,
          `${unit} navigation controls remain distinct 44px touch targets at ${width}px: ${JSON.stringify({target,separate})}`);
        assert.ok(right>=-1 && left>=-1,"picker fits inside its header");
        if(width<1024) assert.ok(left<=1 && right<=1,`${unit} fills the compact header at ${width}px: ${left}, ${right}`);
        else assert.ok(left>10 || right>10,`${unit} stays compact at ${width}px`);
        if(process.env.SHOT_DIR && unit==="Week" && [390,820,1440].includes(width)) {
          await mkdir(process.env.SHOT_DIR,{recursive:true});
          await page.screenshot({path:`${process.env.SHOT_DIR}/staff-rota-calendar-${width}.png`,animations:"disabled"});
        }
      }
    } finally { await ctx.close(); }
  });
}

test("rotating the Rota keeps the open shift draft and returns focus to the page after dismissal", async () => {
  const { ctx, page } = await pageFor({ width: 1180, height: 820 });
  try {
    await page.goto(srv.base + "/rota/#week");
    await page.locator(".gadd").first().click();
    const note = page.getByLabel("Note", { exact: true });
    await note.fill("Keep this draft");
    await page.setViewportSize({ width: 393, height: 852 });
    await page.locator(".sitecard").first().waitFor();
    await note.focus();
    await page.setViewportSize({ width: 393, height: 360 });
    await page.waitForFunction(() => {
      const input = document.querySelector("#f_note").getBoundingClientRect();
      const fields = document.querySelector(".shift-fields").getBoundingClientRect();
      const save = document.querySelector(".shift-actions button").getBoundingClientRect();
      return innerHeight === 360 && input.top >= fields.top - 1 && input.bottom <= fields.bottom + 1 &&
        fields.bottom <= save.top && save.bottom <= visualViewport.height;
    });
    assert.equal(await note.inputValue(), "Keep this draft");
    assert.equal(await note.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press("Escape");
    await page.locator("#sheet").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#pageTitle").evaluate(node => node === document.activeElement), true);
  } finally { await ctx.close(); }
});

const addFromWeek = (page, width) => width < 1024
  ? page.locator('.sitecard[data-move-site="roastery"] .scardh .addshift')
  : page.locator('[data-move-site="roastery"] .gadd').first();
const activateShiftAction = (button, width) => width < 1024 ? button.tap() : button.press("Enter");

async function holdShiftCreation(page) {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), release = Promise.withResolvers();
  const saved = [];
  await page.route("**/api/rota/shifts", async route => {
    const response = await route.fetch();
    const body = await response.json();
    saved.push(body);
    (saved.length === 1 ? first : second).resolve(body);
    await release.promise;
    await route.fulfill({ response });
  });
  return { first: first.promise, second: second.promise, release: release.resolve, saved };
}

for (const [width, firstWeek] of [[390, "2036-01-07"], [1440, "2036-02-04"]]) {
  test(`New shift at ${width}px sends one create while the first response is pending`, async () => {
    const { ctx, page, errors } = await pageFor({ width, height: width < 1024 ? 844 : 900 });
    const pending = await holdShiftCreation(page);
    const releaseSuggestions = Promise.withResolvers();
    try {
      await page.goto(srv.base + "/rota/#week/" + firstWeek);
      await addFromWeek(page, width).click();
      const sheet = page.getByRole("dialog", { name: "New shift" });
      await sheet.getByLabel("Note", { exact: true }).fill("Only one shift");
      await activateShiftAction(sheet.getByRole("button", { name: "Add open shift" }), width);
      const { shift } = await pending.first;
      assert.equal(shift.userId, null);
      const who = sheet.getByLabel("Who", { exact: true });
      if (await who.isEnabled()) {
        // The old editor lets the administrator change assignment and submit again before the first create returns.
        await who.selectOption(ALEX_ID);
        await activateShiftAction(sheet.getByRole("button", { name: "Add shift", exact: true }), width);
        await pending.second;
      }
      const { shifts } = await call("GET", "/api/rota/week?start=" + firstWeek);
      assert.deepEqual(shifts.filter(row => row.note === "Only one shift").map(row => row.userId), [null]);
      assert.equal(pending.saved.length, 1);
      assert.equal(await who.isDisabled(), true);
      assert.equal(await sheet.getByRole("button", { name: "Adding shift…" }).isDisabled(), true);
      pending.release();
      await page.locator("#toast", { hasText: "Shift added" }).waitFor();
      await sheet.waitFor({ state: "hidden" });
      const suggestionsPath = "/api/rota/suggest";
      await page.route(url => url.pathname === suggestionsPath && url.searchParams.get("shift") === shift.id, async route => {
        await releaseSuggestions.promise;
        await route.fallback();
      });
      const patchPath = "/api/rota/shifts/" + shift.id;
      const updates = [];
      page.on("request", request => {
        if (request.method() === "PATCH" && new URL(request.url()).pathname === patchPath) updates.push(request.postDataJSON());
      });
      const card = page.locator(`[data-shift-id="${shift.id}"]`);
      await activateShiftAction(card, width);
      const existing = page.getByRole("dialog", { name: "Open shift" });
      await existing.getByLabel("Note", { exact: true }).fill("Keep the shift open");
      const offer = existing.getByRole("button", { name: "Offer to everyone", exact: true });
      await existing.getByText("Checking who's free…", { exact: true }).waitFor();
      if (width >= 1024) {
        await offer.focus();
        assert.ok(await offer.evaluate(button => button === document.activeElement));
      }
      releaseSuggestions.resolve();
      await existing.getByRole("radiogroup").waitFor();
      if (width >= 1024) {
        assert.ok(await offer.evaluate(button => button === document.activeElement),
          "candidate suggestions must preserve the focused Offer to everyone action");
      }
      assert.equal(updates.length, 0, "candidate suggestions must not save the shift");
      const patched = page.waitForResponse(response =>
        response.request().method() === "PATCH" && new URL(response.url()).pathname === patchPath);
      if (width < 1024) await offer.tap();
      else await page.keyboard.press("Enter");
      const response = await patched;
      assert.equal(response.status(), 200, await response.text());
      await existing.waitFor({ state: "hidden" });
      const updated = (await call("GET", "/api/rota/week?start=" + firstWeek)).shifts.find(row => row.id === shift.id);
      assert.deepEqual([updated.userId, updated.note], [null, "Keep the shift open"]);
      assert.deepEqual(updates.map(({userId, note, ifUpdatedAt}) => ({userId, note, ifUpdatedAt})),
        [{userId:null, note:"Keep the shift open", ifUpdatedAt:shift.updatedAt}]);
      assert.equal(pending.saved.length, 1);
      assert.deepEqual(errors, []);
    } finally { releaseSuggestions.resolve(); pending.release(); await ctx.close(); }
  });

  test(`a late shift create at ${width}px leaves the replacement editor and its week alone`, async () => {
    const week = addDays(firstWeek, 7), replacementWeek = width < 1024 ? week : addDays(week, 7);
    const { ctx, page, errors } = await pageFor({ width, height: width < 1024 ? 844 : 900 });
    const pending = await holdShiftCreation(page);
    try {
      await page.goto(srv.base + "/rota/#week/" + week);
      await addFromWeek(page, width).click();
      const sheet = page.getByRole("dialog", { name: "New shift" });
      const note = sheet.getByLabel("Note", { exact: true });
      await note.fill("Saved shift");
      await activateShiftAction(sheet.getByRole("button", { name: "Add open shift" }), width);
      assert.equal((await pending.first).shift.note, "Saved shift");
      if (width < 1024) await sheet.getByRole("button", { name: "Cancel" }).tap();
      else await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "hidden" });
      const weekPicker = page.getByLabel("Choose a week by date");
      if (replacementWeek !== week) {
        await weekPicker.fill(replacementWeek);
        await page.waitForFunction(current => document.querySelector("[data-calendar-field] input")?.value === current, replacementWeek);
      }
      await addFromWeek(page, width).click();
      await note.fill("A different draft");
      pending.release();
      await page.locator("#toast", { hasText: "Shift added" }).waitFor();
      assert.equal(await sheet.isVisible(), true);
      assert.equal(await note.inputValue(), "A different draft");
      assert.equal(await note.evaluate(node => node === document.activeElement), true);
      assert.equal(await weekPicker.inputValue(), replacementWeek);
      assert.deepEqual(errors, []);
    } finally { pending.release(); await ctx.close(); }
  });

  test(`retrying a committed New shift at ${width}px preserves a single saved shift`, async () => {
    const week = addDays(firstWeek, 21);
    const { ctx, page, errors } = await pageFor({ width, height: width < 1024 ? 844 : 900 });
    const read = async () => (await call("GET", "/api/rota/week?start=" + week)).shifts;
    try {
      await page.route("**/api/rota/shifts", async route => {
        await route.fetch();
        await route.abort("failed");
      }, { times: 1 });
      await page.goto(srv.base + "/rota/#week/" + week);
      await addFromWeek(page, width).click();
      const sheet = page.getByRole("dialog", { name: "New shift" });
      const note = sheet.getByLabel("Note", { exact: true });
      await note.fill("Saved before the connection dropped");
      const add = sheet.getByRole("button", { name: "Add open shift" });
      await activateShiftAction(add, width);
      const check = sheet.getByRole("button", { name: "Check connection" });
      await check.waitFor();
      const before = await read();
      assert.deepEqual(before.map(shift => shift.note), ["Saved before the connection dropped"]);
      await activateShiftAction(check, width);
      assert.equal((await read()).length, 1);
      await activateShiftAction(add, width);
      await sheet.waitFor({ state: "hidden" });
      assert.deepEqual((await read()).map(shift => shift.id), [before[0].id]);
      const undo = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/api/rota/shifts/"));
      await activateShiftAction(page.getByRole("button", { name: "Undo", exact: true }), width);
      const undone = await undo;
      assert.ok(undone.ok());
      assert.equal(new URL(undone.url()).searchParams.get("ifUpdatedAt"), String(before[0].updatedAt));
      assert.deepEqual(await read(), []);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

test("A pointer press on the open-shift offer survives incoming suggestions", async t => {
  const day = "2036-04-14";
  for (const releaseAway of [false, true]) {
    await t.test(releaseAway ? "releasing outside the offer cancels activation" : "releasing on the original offer saves once", async () => {
      const { shift } = await call("POST", "/api/rota/shifts", {
        site:"roastery", day, start:"08:00", end:"15:00", breakMins:30, note:"Original open shift",
      });
      const { ctx, page, errors } = await pageFor({ width:1440, height:900 });
      const releaseSuggestions = Promise.withResolvers();
      const isSuggestions = url => url.pathname === "/api/rota/suggest" && url.searchParams.get("shift") === shift.id;
      const isUpdate = request => request.method() === "PATCH" &&
        new URL(request.url()).pathname === "/api/rota/shifts/" + shift.id;
      const updates = [];
      page.on("request", request => {
        if (isUpdate(request)) updates.push(request.postDataJSON());
      });
      try {
        await page.route(isSuggestions, async route => {
          await releaseSuggestions.promise;
          await route.fallback();
        });
        await page.goto(srv.base + "/rota/#week/" + day);
        const response = page.waitForResponse(result => isSuggestions(new URL(result.url())));
        await page.locator(`[data-shift-id="${shift.id}"]`).press("Enter");
        const sheet = page.getByRole("dialog", { name:"Open shift", exact:true });
        const note = sheet.getByLabel("Note", { exact:true });
        const offer = sheet.getByRole("button", { name:"Offer to everyone", exact:true });
        const candidates = sheet.getByRole("radiogroup");
        await note.fill("Keep the shift open by pointer");
        await sheet.getByText("Checking who's free…", { exact:true }).waitFor();
        await offer.scrollIntoViewIfNeeded();
        const box = await offer.boundingBox();
        assert.ok(box);
        const point = {x:box.x + box.width / 2, y:box.y + box.height / 2};
        const hitsOffer = ({x, y}) => offer.evaluate((button, position) =>
          document.elementFromPoint(position.x, position.y)?.closest("button") === button, {x, y});
        assert.ok(await hitsOffer(point));
        await page.mouse.move(point.x, point.y);
        await page.mouse.down();

        releaseSuggestions.resolve();
        const loaded = await response;
        assert.equal(loaded.status(), 200);
        assert.equal(await loaded.finished(), null);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(updates.length, 0, "receiving suggestions must not save the shift");
        assert.ok(await hitsOffer(point), "the offer must still be under the pressed pointer after the response");

        if (releaseAway) {
          const heading = await sheet.getByRole("heading", { name:"Open shift", exact:true }).boundingBox();
          assert.ok(heading);
          const away = {x:heading.x + heading.width / 2, y:heading.y + heading.height / 2};
          assert.equal(await hitsOffer(away), false);
          await page.mouse.move(away.x, away.y);
          await page.mouse.up();
          await candidates.waitFor();
          assert.equal(await note.inputValue(), "Keep the shift open by pointer");
        } else {
          const saved = page.waitForResponse(result => isUpdate(result.request()));
          await page.mouse.up();
          const result = await saved;
          assert.equal(result.status(), 200, await result.text());
          await sheet.waitFor({ state:"hidden" });
        }

        const stored = (await call("GET", "/api/rota/week?start=" + day)).shifts.find(row => row.id === shift.id);
        assert.deepEqual([stored.userId, stored.note],
          [null, releaseAway ? "Original open shift" : "Keep the shift open by pointer"]);
        assert.deepEqual(updates.map(({userId, note, ifUpdatedAt}) => ({userId, note, ifUpdatedAt})),
          releaseAway ? [] : [{userId:null, note:"Keep the shift open by pointer", ifUpdatedAt:shift.updatedAt}]);
        assert.deepEqual(errors, []);
      } finally { releaseSuggestions.resolve(); await ctx.close(); }
    });
  }
});

test("an edited recovery draft can review the first saved shift without writing its new details", async () => {
  const week = "2036-03-10", width = 390;
  const { ctx, page, errors } = await pageFor({ width, height: 844 });
  const read = async () => (await call("GET", "/api/rota/week?start=" + week)).shifts;
  try {
    await page.route("**/api/rota/shifts", async route => {
      const saved = await route.fetch();
      assert.ok(saved.ok());
      await route.fulfill({ status: 503, json: { code: "unavailable" } });
    }, { times: 1 });
    await page.goto(srv.base + "/rota/#week/" + week);
    await addFromWeek(page, width).click();
    const sheet = page.getByRole("dialog", { name: "New shift" });
    const note = sheet.getByLabel("Note", { exact: true });
    await note.fill("First saved note");
    await sheet.getByRole("button", { name: "Add open shift" }).tap();
    await sheet.getByRole("button", { name: "Check connection" }).tap();
    await note.fill("Later draft");
    await sheet.getByLabel("Who", { exact: true }).selectOption(ALEX_ID);
    await sheet.getByRole("button", { name: "Add shift", exact: true }).tap();
    await sheet.locator("[role=alert]", { hasText: "The first submission saved a shift" }).waitFor();
    assert.equal(await note.inputValue(), "Later draft");
    const [saved, ...others] = await read();
    assert.deepEqual([saved.note, saved.userId, others.length], ["First saved note", null, 0]);
    await sheet.getByRole("button", { name: "Review saved shift" }).tap();
    const existing = page.getByRole("dialog", { name: "Open shift" });
    assert.equal(await existing.getByLabel("Note", { exact: true }).inputValue(), "First saved note");
    assert.deepEqual((await read()).map(shift => shift.id), [saved.id]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("By person opens a preassigned New shift and still allows choosing open", async () => {
  const week = "2036-03-17", width = 1440;
  const { ctx, page, errors } = await pageFor({ width, height: 900 });
  try {
    await page.goto(srv.base + "/rota/#week/" + week);
    await page.getByRole("button", { name: "By person", exact: true }).click();
    const addForAlex = day => page.locator(`button[data-move-person="${ALEX_ID}"][data-move-day="${day}"]`);
    const sheet = page.getByRole("dialog", { name: "New shift" });
    const who = sheet.getByLabel("Who", { exact: true });
    const note = sheet.getByLabel("Note", { exact: true });
    await addForAlex(week).press("Enter");
    assert.equal(await who.inputValue(), ALEX_ID);
    await note.fill("Assigned from By person");
    await sheet.getByRole("button", { name: "Add shift", exact: true }).press("Enter");
    await sheet.waitFor({ state: "hidden" });
    await addForAlex(addDays(week, 1)).press("Enter");
    assert.equal(await who.inputValue(), ALEX_ID);
    await who.selectOption("");
    await note.fill("Opened from By person");
    await sheet.getByRole("button", { name: "Add open shift" }).press("Enter");
    await sheet.waitFor({ state: "hidden" });
    const { shifts } = await call("GET", "/api/rota/week?start=" + week);
    assert.deepEqual(shifts.map(shift => [shift.note, shift.userId]), [
      ["Assigned from By person", ALEX_ID], ["Opened from By person", null],
    ]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("a failed New shift can reconnect without resubmitting and keeps its assigned draft", async () => {
  const week = "2036-03-03", width = 390;
  const { ctx, page, errors } = await pageFor({ width, height: 844 });
  const shifts = async () => (await call("GET", "/api/rota/week?start=" + week)).shifts;
  try {
    const writes = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/rota/shifts")) writes.push(request.postDataJSON());
    });
    await page.route("**/api/rota/shifts", route => route.fulfill({ status: 503, json: { code: "unavailable" } }), { times: 1 });
    await page.goto(srv.base + "/rota/#week/" + week);
    await addFromWeek(page, width).click();
    const sheet = page.getByRole("dialog", { name: "New shift" });
    const note = sheet.getByLabel("Note", { exact: true });
    const who = sheet.getByLabel("Who", { exact: true });
    await who.selectOption(ALEX_ID);
    await note.fill("First assigned shift");
    const add = sheet.getByRole("button", { name: "Add shift", exact: true });
    await add.tap();
    await sheet.locator("[role=alert]", { hasText: /didn't respond/i }).waitFor();
    assert.equal(await note.inputValue(), "First assigned shift");
    assert.equal(await who.inputValue(), ALEX_ID);
    assert.equal((await shifts()).length, 0);
    const check = sheet.getByRole("button", { name: "Check connection" });
    await check.tap({ timeout: 5000 });
    await add.waitFor();
    assert.equal(writes.length, 1, "checking the connection sends no create");
    assert.equal(await who.inputValue(), ALEX_ID);
    await note.fill("First assigned shift after reconnecting");
    await add.tap();
    await sheet.waitFor({ state: "hidden" });
    const [first] = await shifts();
    assert.deepEqual([first.userId, first.note], [ALEX_ID, "First assigned shift after reconnecting"]);

    // An intentional second assignment for the same slot is still allowed.
    await addFromWeek(page, width).click();
    await who.selectOption({ label: "Will Owner" });
    await sheet.locator("#f_day").fill(first.day);
    await sheet.locator("#f_start").fill(first.start);
    await sheet.locator("#f_end").fill(first.end);
    await note.fill("Second person in the same slot");
    await add.tap();
    await sheet.waitFor({ state: "hidden" });
    const both = await shifts();
    assert.equal(both.length, 2);
    assert.equal(new Set(both.map(shift => shift.userId)).size, 2);
    assert.equal(new Set(both.map(shift => [shift.site, shift.day, shift.start, shift.end].join(" "))).size, 1);
    const undo = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/api/rota/shifts/"));
    await page.getByRole("button", { name: "Undo", exact: true }).tap();
    const undone = await undo;
    const second = both.find(shift => shift.id !== first.id);
    assert.ok(undone.ok());
    assert.equal(new URL(undone.url()).searchParams.get("ifUpdatedAt"), String(second.updatedAt));
    assert.deepEqual((await shifts()).map(shift => shift.id), [first.id]);

    await page.locator(`[data-shift-id="${first.id}"]`).tap();
    const existing = page.getByRole("dialog", { name: "Alex's shift" });
    await existing.getByLabel("Note", { exact: true }).fill("Updated assigned shift");
    await existing.getByRole("button", { name: "Save changes" }).tap();
    await existing.waitFor({ state: "hidden" });
    const [edited] = await shifts();
    assert.deepEqual([edited.id, edited.userId, edited.note], [first.id, ALEX_ID, "Updated assigned shift"]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

for (const [label, viewport] of [["phone", { width: 393, height: 852 }], ["iPad", { width: 1180, height: 820 }]]) {
  test(`rota on a ${label}: plan, fill, publish; staff see it; Today shows who's on; a pickup is approved`, async () => {
    const today = londonToday();
    const week = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7));
    // Start from a clean week.
    for (const s of (await call("GET", "/api/rota/week?start=" + week)).shifts) await call("DELETE", "/api/rota/shifts/" + s.id);

    // The manager adds an open shift at the Roastery today...
    const m = await pageFor(viewport);
    await m.page.goto(srv.base + "/rota/");
    await m.page.locator("#pageTitle", { hasText: /^Week of / }).waitFor();
    if (viewport.width < 1024) {
      await m.page.locator(".sitecard", { hasText: "Roastery" }).locator(".scardh .addshift").click();
    } else {
      const col = (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7;
      await m.page.locator(".gadd").nth(col).click();
    }
    await m.page.locator("#sheet h2", { hasText: "New shift" }).waitFor();
    await m.page.fill("#f_start", "00:30");
    await m.page.fill("#f_end", "23:30");
    await m.page.locator("#sheet .rseg button", { hasText: "Opens" }).click();
    await m.page.locator("#sheet .btn", { hasText: "Add open shift" }).click();
    await m.page.locator("#toast", { hasText: "Shift added" }).waitFor();

    // ...fills it from "Before you publish" (folded on phones)...
    // A draft on the first run; "Published · 2 changes not sent" when the phone run already published it.
    await m.page.locator("#pageTitle .wstatus", { hasText: /^(Draft|Published · \d+ changes? not sent)$/ }).waitFor();
    if (!(await m.page.locator("details.probs").evaluate((d) => d.open))) await m.page.locator("details.probs summary").click();
    await m.page.locator(".prob.bad", { hasText: "open shift" }).locator(".btn", { hasText: "Fill" }).click();
    await m.page.locator("#sheet h2", { hasText: "Open shift" }).waitFor();
    const alexRow = m.page.locator("#sheet .cand", { hasText: "Alex Brown" });
    await alexRow.waitFor();
    await alexRow.click();
    await m.page.locator("#sheet .btn", { hasText: "Give to Alex" }).click();
    await m.page.locator("#toast", { hasText: "Given to Alex" }).waitFor();
    let w = await call("GET", "/api/rota/week?start=" + week);
    assert.equal(w.shifts.length, 1);
    assert.equal(w.shifts[0].userId, ALEX_ID);
    assert.equal(w.shifts[0].job, "opens");

    // ...and publishes.
    if (viewport.width >= 1024) {
      const cell = m.page.locator(`[data-move-site="roastery"][data-move-day="${today}"]`);
      await cell.getByRole("button", { name: /Alex Brown/ }).waitFor();
      assert.match(await cell.locator(".cover").innerText(), /^1/, "the cover row counts Alex");
    }
    await m.page.locator(".rtool .pubbtn", { hasText: /^Publish (week|\d+ changes?)$/ }).click();
    await m.page.locator("#sheet h2", { hasText: /^Publish (the week of|\d+ changes?)/ }).waitFor();
    assert.match(await m.page.locator("#sheet .kvs").innerText(), /Shifts\s+1 · 22\.5 hours/);
    await m.page.locator("#sheet .btn", { hasText: /^Publish( changes)?$/ }).click();
    await m.page.locator("#toast", { hasText: "Published" }).waitFor();
    await m.page.locator("#pageTitle .wstatus", { hasText: /^Published$/ }).waitFor();
    assert.equal(await m.page.locator(".rtool .pubbtn").innerText(), "Up to date");
    assert.equal((await call("GET", "/api/rota/week?start=" + week)).published, true);

    // Alex sees it as the next shift.
    const a = await pageFor(viewport, ALEX_COOKIES);
    // Midday on Alex's device, so today's 00:30–23:30 shift is still to come whenever the tests run (they once ran
    // after 23:30 and found no next shift).
    await a.page.clock.setFixedTime(new Date(today + "T12:00:00Z"));
    await serverTimeIs(a.page, Date.parse(today + "T12:00:00Z"));
    await a.page.goto(srv.base + "/rota/");
    await a.page.locator(".nextshift", { hasText: "00:30–23:30" }).waitFor();
    assert.match(await a.page.locator(".nextshift .kick").innerText(), /today/i);
    // ...and in their week strip, on today.
    assert.match(await a.page.locator(".mweek .mday.today .blk.shift").innerText(), /00:30\s+23:30/);
    assert.equal(await a.page.locator("#tabbar .tab, #snav a").filter({ hasText: "Requests" }).count(), 0, "staff have no Requests tab");

    // The diary's Today shows who's on and who opens.
    await a.page.goto(srv.base + "/");
    // Folded until tapped: the heading says when they're on, and tapping it shows the list.
    await a.page.locator("#onShift", { hasText: "Your rota today" }).waitFor();
    assert.equal(await a.page.locator("#onShift .onshift-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(await a.page.locator("#onShiftList").isVisible(), false);
    assert.match(await a.page.locator("#onShift .onshift-toggle").innerText(), /You · 00:30–23:30/);
    await a.page.locator("#onShift .onshift-toggle").click();
    assert.match(await a.page.locator("#onShiftList").innerText(), /You[\s\S]*Opens/);
    await a.page.locator("#openCard .sec", { hasText: "You're opening" }).waitFor();

    // On the day, the manager amends Alex's finish with the slider (went home sick); the diary shows it.
    await m.page.goto(srv.base + `/rota/#day/roastery/${today}`);
    const row = m.page.locator(".amrow", { hasText: "Alex Brown" });
    await row.waitFor();
    await row.locator('input[type=range]').nth(1).evaluate((r) => { r.value = "720"; r.dispatchEvent(new Event("input", { bubbles: true })); });
    assert.equal(await row.locator("input.amtime").nth(1).inputValue(), "12:00");
    await row.locator(".amwhy select").selectOption("Went home sick");
    await row.locator(".btn", { hasText: "Save" }).click();
    await m.page.locator("#toast", { hasText: "Alex: 00:30–12:00 saved" }).waitFor();
    w = await call("GET", "/api/rota/week?start=" + week);
    assert.deepEqual([w.shifts[0].actualEnd, w.shifts[0].adjustNote, w.shifts[0].end], ["12:00", "Went home sick", "23:30"]);
    await m.page.locator(".tl-bar.amended", { hasText: "00:30–12:00" }).waitFor();
    await a.page.reload();
    await a.page.locator("#onShift .onshift-toggle", { hasText: "You · 00:30–12:00" }).waitFor();
    await a.page.locator("#onShift .onshift-toggle").click();
    await a.page.locator("#onShiftList", { hasText: "00:30–12:00 (was 00:30–23:30)" }).waitFor();

    // Any exact time can be typed beside the slider, up to 23:59, past where the slider reached before.
    const row2 = m.page.locator(".amrow", { hasText: "Alex Brown" });
    const finish = row2.locator("input.amtime").nth(1);
    await finish.fill("23:59");
    assert.equal(await row2.getByRole("slider", { name: "Alex finished at" }).getAttribute("max"), "1439");
    await row2.locator(".amwhy select").selectOption("Stayed late");
    await row2.locator(".btn", { hasText: "Save" }).click();
    await m.page.locator("#toast", { hasText: "Alex: 00:30–23:59 saved" }).waitFor();
    w = await call("GET", "/api/rota/week?start=" + week);
    assert.equal(w.shifts[0].actualEnd, "23:59");
    // The day is redrawn just after the save is confirmed: type in the new row, not the one it replaces.
    await m.page.locator(".tl-bar.amended", { hasText: "00:30–23:59" }).waitFor();
    // Typing a finish key by key ("1", "10", "100", "1000") never moves the start, even on the way through
    // times before it; a finish before the start is refused until one of them is changed.
    const start = row2.locator("input.amtime").nth(0);
    assert.equal(await start.inputValue(), "00:30");
    // The live update for that save redraws the day once more. If that lands between selecting the time and the
    // first key, nothing is typed, so select it and type again; once something is typed the row is kept.
    for (let tries = 0; tries < 5 && (await finish.inputValue()) !== "0015"; tries++) {
      await finish.click();
      await finish.press("Control+a");
      await finish.pressSequentially("0015");
    }
    assert.equal(await start.inputValue(), "00:30", "a finish before the start leaves the start alone");
    await row2.locator(".amsum", { hasText: "can’t finish before they start" }).waitFor();
    assert.equal(await row2.locator(".btn", { hasText: "Save" }).isDisabled(), true);
    await finish.press("Control+a");
    await finish.pressSequentially("1000");
    assert.equal(await start.inputValue(), "00:30");
    assert.equal(await row2.locator(".btn", { hasText: "Save" }).isDisabled(), false);
    await finish.fill("12:00");
    await row2.locator(".amwhy select").selectOption("Went home sick");
    await row2.locator(".btn", { hasText: "Save" }).click();
    await m.page.locator("#toast", { hasText: "Alex: 00:30–12:00 saved" }).waitFor();

    // A pickup: an open shift at the Cafe tomorrow, claimed by Alex, approved by the manager.
    const open = (await call("POST", "/api/rota/shifts", { site: "cafe", day: addDays(today, 1), start: "08:00", end: "12:00", breakMins: 0 })).shift;
    await reviewedWeekWrite(call, "/api/rota/week/publish", { week: addDays(today, 1) });
    await a.page.goto(srv.base + "/rota/#swaps");
    await a.page.locator(".ocard", { hasText: "08:00–12:00" }).locator(".btn", { hasText: "I'll take it" }).click();
    await a.page.locator("#toast", { hasText: "approves it before it's yours" }).waitFor();
    await m.page.goto(srv.base + "/rota/#requests");
    await m.page.locator(".lrow", { hasText: "Alex Brown wants to pick up" }).getByRole("button", { name: "Review request", exact: true }).click();
    await m.page.getByRole("dialog", { name: "Review shift pickup" }).getByRole("button", { name: "Approve", exact: true }).click();
    await m.page.locator("#toast", { hasText: "Approved" }).waitFor();
    w = await call("GET", "/api/rota/week?start=" + addDays(today, 1));
    assert.equal(w.shifts.find((s) => s.id === open.id).userId, ALEX_ID);
    await call("DELETE", "/api/rota/shifts/" + open.id);

    // Which days and sites people work: read-only for staff; an admin changes it in the admin section.
    await a.page.goto(srv.base + "/rota/#avail");
    await a.page.locator(".note", { hasText: "Only an admin can change which days and sites you work" }).waitFor();
    assert.equal(await a.page.locator("#page input[type=checkbox]:not([id^=em_]), #page .fchip").count(), 0, "no availability switches for staff (their email switches are theirs)");
    await a.page.locator(".btn", { hasText: "Ask for time off" }).waitFor();
    await call("PUT", "/api/rota/people/" + ALEX_ID, { pattern: {}, sites: [] });
    await m.page.goto(srv.base + "/rota/#settings");
    await m.page.locator(".setf").first().waitFor();
    // Opening times, minimum people and Save never overlap or spill out of their card, phone or iPad.
    const overlaps = await m.page.locator(".setrow").evaluateAll((rows) => rows.flatMap((row) => {
      const box = row.getBoundingClientRect(), parts = [...row.querySelectorAll(".setf > label, .setf > .btn")].map((e) => e.getBoundingClientRect());
      const bad = [];
      parts.forEach((r, i) => { if (r.left < box.left - 1 || r.right > box.right + 1) bad.push(`part ${i} outside its card`);
        parts.slice(i + 1).forEach((o, j) => { if (r.left < o.right - 1 && o.left < r.right - 1 && r.top < o.bottom - 1 && o.top < r.bottom - 1) bad.push(`parts ${i} and ${i + j + 1} overlap`); }); });
      return bad;
    }));
    assert.deepEqual(overlaps, []);
    if (process.env.SHOT_DIR) await m.page.screenshot({ path: `${process.env.SHOT_DIR}/rota-settings-${viewport.width}.png`, fullPage: true });
    await m.page.locator(".lrow", { hasText: "Change in Admin" }).click();
    await m.page.waitForURL(/\/admin#people$/);
    await m.page.locator("[data-person]", { hasText: "Alex Brown" }).click();
    await m.page.locator("[data-act=avail]").click();
    await m.page.locator('.arow[data-day="mon"] [data-mode="off"]').click();
    await m.page.locator("#sheet button[type=submit]").click();
    await m.page.locator("#toast", { hasText: "Saved" }).waitFor();
    assert.equal((await call("GET", "/api/rota/week?start=" + week)).people.find((p) => p.id === ALEX_ID).pattern.mon, "off");
    await call("PUT", "/api/rota/people/" + ALEX_ID, { pattern: {}, sites: [] });

    assert.deepEqual([...m.errors, ...a.errors], []);
    await m.ctx.close(); await a.ctx.close();
  });
}

for (const [label, viewport] of [["phone", { width: 393, height: 852 }], ["iPad", { width: 1180, height: 820 }]]) {
  test(`employee privacy on ${label}: manager sees own records, an admin reviews ownership and business visibility`, { timeout: 120000 }, async () => {
    const suffix = label.toLowerCase(), name = `Private ${label} Manager`, username = `private.${suffix}`;
    const created = await call("POST", "/api/admin/users", { name, username, role: "manager", password: "privacy-temp-pass" });
    const id = created.user.id;
    const changed = await fetch(srv.base + "/api/auth/change", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "privacy-temp-pass", newPassword: "privacy-manager-pass" }) });
    assert.equal(changed.status, 200);
    const [cookieName, cookieValue] = cookieOf(changed).split("=");
    const ownCookies = [{ name: cookieName, value: cookieValue, url: srv.base }];
    const today = londonToday(), week = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7));
    await call("PUT", `/api/rota/people/${id}`, { contractMin: 14, contractMax: 19, pattern: { mon: "off" }, sites: ["roastery"] });
    const ownShift = (await call("POST", "/api/rota/shifts", { userId: id, site: "roastery", day: today, start: "08:15", end: "13:15", breakMins: 0, note: "Your private planned shift note" })).shift;
    await call("PUT", `/api/rota/shifts/${ownShift.id}/actual`, { ifUpdatedAt: ownShift.updatedAt, start: "08:15", end: "12:45", breakMins: 0, note: "Your private actual-hours note" });
    const otherShift = (await call("POST", "/api/rota/shifts", { userId: ALEX_ID, site: "roastery", day: today, start: "17:05", end: "19:55", breakMins: 0, note: "COLLEAGUE_PRIVATE_SHIFT" })).shift;
    await call("PUT", `/api/rota/shifts/${otherShift.id}/actual`, { ifUpdatedAt: otherShift.updatedAt, start: "17:05", end: "18:35", breakMins: 0, note: "COLLEAGUE_PRIVATE_ACTUAL" });
    await reviewedWeekWrite(call, "/api/rota/week/publish", { week });
    await call("POST", "/api/db/set", { path: `staff/legacy-${suffix}`, data: { name, start: "2024-01-03", topics: { hygiene: { date: "2026-10-01", by: "web:Will Owner" } }, notes: "Your legacy training note", at: Date.now() } });
    await call("POST", "/api/db/set", { path: `staff/other-${suffix}`, data: { name: "Alex Brown", ownerUserId: ALEX_ID, topics: {}, notes: "COLLEAGUE_PRIVATE_TRAINING", at: Date.now() } });
    await call("POST", "/api/db/set", { path: `contacts/other-${suffix}`, data: { name: "COLLEAGUE_PRIVATE_CONTACT", phone: "01603 999999", visibility: "employee", ownerUserId: ALEX_ID } });

    const m = await pageFor(viewport, ownCookies), a = await pageFor(viewport);
    try {
      await serverTimeIs(m.page, Date.parse(today + "T12:00:00Z"));
      await m.page.goto(srv.base + "/rota/#mine");
      await m.page.locator(".mhours", { hasText: "14–19h contract" }).waitFor();
      assert.match(await m.page.locator("#page").innerText(), /4\.5h/);
      await m.page.locator(".nextshift", { hasText: "08:15–12:45" }).waitFor();
      assert.match(await m.page.locator(".nextshift").innerText(), /Your private actual-hours note/);
      // Today's highlighted date takes the same space as the others, so every day's shifts start on one line.
      const tops = await m.page.locator(".mweek .mday").evaluateAll((days) => days.map((d) => Math.round(d.querySelector(".blk").getBoundingClientRect().top)));
      assert.equal(new Set(tops).size, 1, `each day's first box lines up: ${tops}`);
      assert.equal(await m.page.locator('[aria-label="Whose shifts"]').count(), 0, "manager has no colleague roster toggle");
      assert.equal(await m.page.locator('#snav a[href="#hours"],#snav a[href="#week"],#snav a[href="#requests"]').count(), 0, "manager has no employee administration or payroll navigation");
      assert.doesNotMatch(await m.page.locator("#page").innerText(), /Alex Brown|COLLEAGUE_PRIVATE|17:05|18:35/);
      await m.page.goto(srv.base + "/rota/#hours");
      await m.page.locator(".mhours").waitFor();
      assert.equal(await m.page.locator('a[download],a[href*="format=csv"]').count(), 0);
      await m.page.goto(srv.base + "/rota/#settings");
      await m.page.locator("#pageTitle", { hasText: "Site rota settings" }).waitFor();
      await m.page.getByLabel("Roastery opens at", { exact: true }).waitFor();
      assert.equal(await m.page.locator('[aria-label*="contracted hours"],.crange').count(), 0, "business settings do not render blank private contract inputs");

      await m.page.goto(srv.base + "/#staff");
      await m.page.locator("#tMine").waitFor();
      assert.equal(await m.page.locator("#tList .xrow").count(), 0, "a matching name does not adopt an unlinked legacy record");
      assert.match(await m.page.locator("#tList").innerText(), /ask an admin to link/i);
      await a.page.goto(srv.base + "/#staff");
      const legacy = a.page.locator("#tList .xrow", { hasText: name });
      await legacy.locator(".xmain").click();
      await legacy.getByRole("button", { name: "Edit record", exact: true }).click();
      assert.equal(await a.page.locator("#tOwnerUserId").inputValue(), "");
      await a.page.locator(`#tOwnerUserId option[value="${id}"]`).waitFor({ state: "attached" });
      await a.page.locator("#tOwnerUserId").selectOption(id);
      await a.page.locator("#tSave").click();
      await a.page.locator("#toast", { hasText: `Saved ${name}` }).waitFor();
      const linked = (await call("POST", "/api/db/get", { path: `staff/legacy-${suffix}` })).data;
      assert.equal(linked.ownerUserId, id); assert.equal(linked.notes, "Your legacy training note");
      const historicalName = `Historical ${name}`;
      await call("POST", "/api/db/update", { path: `staff/legacy-${suffix}`, patch: { name: historicalName } });
      await m.page.reload();
      const mine = m.page.locator("#tList .xrow", { hasText: name });
      await mine.locator(".xmain").click();
      assert.match(await mine.innerText(), /Your legacy training note/);
      assert.equal(await m.page.locator("#tList .xrow", { hasText: "Alex Brown" }).count(), 0);
      await mine.getByRole("button", { name: "Fill in and sign", exact: true }).click();
      assert.equal(await m.page.locator("#tName").getAttribute("readonly"), "");
      assert.equal(await m.page.locator("#tName").inputValue(), historicalName, "stable ownership supports a historical recorded name");
      assert.equal(await m.page.locator("#tOwnerField").isHidden(), true);
      assert.equal(await m.page.locator("#tImport").isHidden(), true);
      assert.equal(await m.page.locator("#tDelete").isHidden(), true);
      await m.page.locator("#tNotes").fill("Your updated manager training note");
      await m.page.locator("#tSignBox label").click();
      await m.page.locator("#tSave").click();
      await m.page.locator("#toast", { hasText: `Saved ${historicalName}` }).waitFor();
      const updated = (await call("POST", "/api/db/get", { path: `staff/legacy-${suffix}` })).data;
      assert.equal(updated.ownerUserId, id); assert.equal(updated.notes, "Your updated manager training note");
      assert.equal(updated.name, historicalName, "editing own training does not rewrite a historical name");
      assert.equal(updated.signed.by, "web:" + name);

      await a.page.goto(srv.base + "/#contacts");
      await a.page.locator("#addBtn").click();
      await a.page.locator("#c_name").fill(`Your ${label} emergency contact`);
      await a.page.locator("#c_phone").fill("01603 123456");
      await a.page.locator("#cForm").getByRole("button", { name: "Save contact", exact: true }).click();
      assert.match(await a.page.locator("#cForm").innerText(), /Choose shared business information or a private employee record/);
      assert.equal((await call("POST", "/api/db/query", { path: "contacts" })).docs.some((d) => d.data.name === `Your ${label} emergency contact`), false, "unreviewed contact is not created by a failed save");
      await a.page.locator("#c_visibility").selectOption("employee");
      await a.page.locator("#c_ownerUserId").selectOption(id);
      await a.page.locator("#cForm").getByRole("button", { name: "Save contact", exact: true }).click();
      await a.page.locator("#cList .xrow", { hasText: `Your ${label} emergency contact` }).waitFor();
      await m.page.bringToFront();
      await m.page.goto(srv.base + "/#contacts");
      const contact = m.page.locator("#cList .xrow", { hasText: `Your ${label} emergency contact` });
      await contact.locator(".xmain").click();
      assert.equal(await m.page.locator("#addBtn").isHidden(), true);
      assert.doesNotMatch(await m.page.locator("#cList").innerText(), /COLLEAGUE_PRIVATE_CONTACT/);
      await contact.getByRole("button", { name: "Edit contact", exact: true }).click();
      assert.equal(await m.page.locator("#c_visibility").count(), 0, "manager cannot reclassify or reassign ownership");
      await m.page.locator("#c_phone").fill("01603 654321");
      await m.page.locator("#cForm").getByRole("button", { name: "Save contact", exact: true }).click();
      await m.page.locator("#toast", { hasText: `Saved Your ${label} emergency contact` }).waitFor();
      const contactRecord = (await call("POST", "/api/db/query", { path: "contacts" })).docs.find((d) => d.data.name === `Your ${label} emergency contact`);
      const contactSaved = contactRecord.data;
      assert.equal(contactSaved.ownerUserId, id); assert.equal(contactSaved.visibility, "employee"); assert.equal(contactSaved.phone, "01603 654321");
      await m.page.reload();
      await contact.locator(".xmain").click();
      await contact.getByRole("button", { name: "Edit contact", exact: true }).click();
      await m.page.locator("#c_phone").fill("01603 777777");
      await call("POST", "/api/db/update", { path: "contacts/" + contactRecord.id, ifVersion: contactRecord.ver, patch: { ownerUserId: ALEX_ID } });
      await m.page.locator("#cFormPanel").waitFor({ state: "hidden", timeout: 15000 });
      assert.equal(await m.page.locator("#c_phone").inputValue(), "", "a dirty private editor is cleared when ownership is removed");
      assert.equal(await contact.count(), 0);

      await a.page.goto(srv.base + "/#onboarding");
      await a.page.locator("#addBtn").click();
      await a.page.locator("#acctMenu").getByRole("menuitem", { name: "New blank document", exact: true }).click();
      await a.page.locator("#ob_title").fill(`Your ${label} induction`);
      await a.page.locator("#ob_visibility").selectOption("employee");
      await a.page.locator("#ob_ownerUserId").selectOption(id);
      await a.page.locator("#ob_summary").fill("Your private induction summary");
      await a.page.locator("#obSaveBtn").click();
      await a.page.locator("#obList .lrow", { hasText: `Your ${label} induction` }).waitFor();
      await m.page.goto(srv.base + "/#onboarding");
      assert.equal(await m.page.locator("#addBtn").isHidden(), true);
      await m.page.locator("#obList .lrow", { hasText: `Your ${label} induction` }).click();
      assert.match(await m.page.locator("#obEditView").innerText(), /Your private induction summary/);
      assert.equal(await m.page.locator("#ob_visibility").count(), 0);
      assert.deepEqual([...m.errors, ...a.errors], []);
    } finally { await m.ctx.close(); await a.ctx.close(); }
  });
}

for (const [label, viewport] of [["phone", { width: 393, height: 852 }], ["iPad", { width: 1180, height: 820 }]]) for (const scheme of ["light", "dark"]) {
  test(`Hours by month for payroll on a ${label} (${scheme})`, async (t) => {
    const today = londonToday();
    const month = today.slice(0, 7);
    await call("PUT", "/api/rota/people/" + ALEX_ID, { contractHours: 30 });
    if (!(await call("GET", "/api/rota/week?start=" + today)).shifts.some((s) => s.userId === ALEX_ID && s.day === today))
      await call("POST", "/api/rota/shifts", { site: "cafe", day: today, start: "08:00", end: "16:30", breakMins: 30, job: "", userId: ALEX_ID });
    // Two days off sick this month (a whole day and part of one): each date is listed for keying into payroll.
    const sickA = month + "-02", sickB = month + "-03";
    srv.sql(`INSERT OR IGNORE INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind,from_time,to_time) VALUES
      ('e2e-sick-a','${ALEX_ID}','${sickA}','${sickA}','','approved',${Date.now()},'sick',NULL,NULL),
      ('e2e-sick-b','${ALEX_ID}','${sickB}','${sickB}','','approved',${Date.now()},'sick','12:00','17:00')`);
    t.after(() => srv.sql("DELETE FROM rota_time_off WHERE id IN ('e2e-sick-a', 'e2e-sick-b')"));
    const m = await pageFor(viewport);
    await m.page.emulateMedia({ colorScheme: scheme });
    await m.page.goto(srv.base + "/rota/#hours");
    await m.page.locator(".htable").waitFor();
    if (label === "phone") {
      await m.page.setViewportSize({ width: 320, height: 640 });
      await m.page.evaluate(() => document.fonts.ready);
      const weekly = m.page.getByRole("region", { name: "Weekly hours by person" });
      const bounds = await weekly.evaluate(panel => ({
        overflow: panel.scrollWidth - panel.clientWidth,
        headings: [...panel.querySelectorAll("thead th")].map(heading => {
          const range = new Range();
          range.selectNodeContents(heading);
          return { label: heading.textContent, lines: range.getClientRects().length };
        }),
      }));
      assert.ok(bounds.overflow <= 1 && bounds.headings.every(heading => heading.lines === 1),
        "weekly hours headings fit and stay on one line at 320px: " + JSON.stringify(bounds));
      if (process.env.SHOT_DIR) await m.page.screenshot({ path: `${process.env.SHOT_DIR}/rota-hours-320-${scheme}.png` });
      await m.page.setViewportSize(viewport);
    }
    await m.page.locator(".hmode").getByRole("button", { name: "Month", exact: true }).click();
    await m.page.locator(".mtable").waitFor();
    const dayLabel = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
    const sickList = m.page.locator(".mtable tbody tr", { hasText: "Alex Brown" }).locator("ul.sickdates li");
    assert.deepEqual(await sickList.allInnerTexts(), [dayLabel(sickA), dayLabel(sickB) + " (half day)"]);
    const title = new Date(month + "-01T12:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
    assert.match(await m.page.locator("body").innerText(), new RegExp(title + " · all sites · for payroll"));
    const row = m.page.locator(".mtable tbody tr", { hasText: "Alex Brown" });
    assert.match(await row.innerText(), /\d+(\.\d+)?h planned/, "Alex has hours this month");
    assert.equal(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "Rota fits without sideways scrolling");
    assert.equal(await m.page.getByRole("button", { name: "Sign off payroll" }).count(), 0);
    await m.page.getByRole("link", { name: "Review payroll in People" }).click();
    await m.page.waitForURL(url => url.hash === `#payment-hub/reconciliation?tool=payroll&mode=month&period=${month}`);
    const hub = m.page.locator("#paymentHubPayroll");
    await hub.locator(".mtable").waitFor();
    assert.deepEqual(await hub.locator(".mtable tbody tr", { hasText: "Alex Brown" }).locator("ul.sickdates li").allInnerTexts(), [dayLabel(sickA), dayLabel(sickB) + " (half day)"]);
    const payroll = m.page.getByRole("link", { name: "Download payroll CSV" });
    const sign = m.page.getByRole("button", { name: "Sign off payroll" });
    await payroll.or(sign).waitFor();
    if (await sign.isVisible()) {
      const warnings = m.page.getByRole("checkbox", { name: /I reviewed the warnings/ });
      if (await warnings.count()) await warnings.check();
      await sign.click();
    }
    await payroll.waitFor();
    assert.match(await payroll.getAttribute("href"), new RegExp(`month=${month}&format=csv&signoff=\\d+`));
    const shifts = m.page.locator(`a[href="/api/rota/hours?month=${month}&format=shifts"]`);
    await shifts.waitFor();
    assert.equal(await shifts.count(), 1);
    assert.equal(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no sideways scrolling");
    const csv = await m.page.evaluate(async (u) => (await fetch(u)).text(), `/api/rota/hours?month=${month}&format=csv`);
    assert.match(csv, /^Name,"Hours \(actual if amended, otherwise scheduled\)",Basic hours,Overtime hours/);
    if (process.env.SHOT_DIR) await m.page.screenshot({ path: `${process.env.SHOT_DIR}/month-${label}-${scheme}.png`, fullPage: true });
    // Back to the week, and the previous month.
    await m.page.goBack();
    await m.page.locator(".mtable").waitFor();
    await m.page.getByRole("button", { name: "Previous month" }).click();
    await m.page.waitForFunction((t) => !document.body.innerText.includes(t + " · all sites"), title);
    await m.page.locator(".hmode").getByRole("button", { name: "Week", exact: true }).click();
    await m.page.locator(".htable:not(.mtable)").waitFor();
    assert.deepEqual(m.errors, []);
    await m.ctx.close();
  });
}

for (const [label, viewport] of [["phone", { width: 393, height: 852 }], ["iPad", { width: 1180, height: 820 }]]) for (const scheme of ["light", "dark"]) {
  test(`amended shifts say why on a ${label} (${scheme}): off sick and late, not a clash; Late is the default reason`, async () => {
    const today = londonToday();
    const week = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7));
    for (const s of (await call("GET", "/api/rota/week?start=" + week)).shifts) await call("DELETE", "/api/rota/shifts/" + s.id);
    const add = async (start, end) => (await call("POST", "/api/rota/shifts", { site: "cafe", day: today, start, end, breakMins: 0, job: "", userId: ALEX_ID })).shift;
    const sick = await add("06:00", "08:00"), late = await add("08:30", "12:00"), plain = await add("13:00", "15:00");
    await call("PUT", `/api/rota/shifts/${sick.id}/actual`, { ifUpdatedAt: sick.updatedAt, start: "06:00", end: "06:00", breakMins: 0, note: "Off sick (self-certified)" });
    await call("PUT", `/api/rota/shifts/${late.id}/actual`, { ifUpdatedAt: late.updatedAt, start: "08:50", end: "12:00", breakMins: 0, note: "Late" });
    const m = await pageFor(viewport);
    await m.page.emulateMedia({ colorScheme: scheme });
    await m.page.goto(srv.base + "/rota/");
    const offCard = m.page.locator(".shc.why-sick", { hasText: "Off sick" }).first();
    await offCard.waitFor();
    assert.match(await offCard.innerText(), /06:00–08:00/, "the planned times, struck through");
    assert.match(await m.page.locator(".shc.why-late").first().innerText(), /08:50–12:00[\s\S]*Late|Late[\s\S]*08:50–12:00/i);
    assert.equal(await m.page.locator(".shc.clash").count(), 0);
    if (process.env.SHOT_DIR) await m.page.screenshot({ path: `${process.env.SHOT_DIR}/why-week-${label}-${scheme}.png` });
    // On the day: the reason list starts on Late, Other lets you type one.
    await m.page.goto(srv.base + `/rota/#day/cafe/${today}`);
    assert.equal(await m.page.locator(".amrow", { hasText: "Planned 06:00–08:00" }).locator(".amwhy select").inputValue(), "Off sick", "the sickness form's note picks Off sick");
    const row = m.page.locator(".amrow", { hasText: "Planned 13:00–15:00" });
    await row.waitFor();
    const sel = row.locator(".amwhy select");
    assert.equal(await sel.inputValue(), "Late");
    assert.equal(await row.locator('input[placeholder="Type the reason"]').isHidden(), true);
    await sel.selectOption("other");
    await row.locator('input[placeholder="Type the reason"]').fill("Bus cancelled");
    await row.locator('input[type="range"]').first().fill(String(13 * 60 + 20));
    await row.locator('input[type="range"]').first().dispatchEvent("input");
    await row.getByRole("button", { name: "Save" }).click();
    await m.page.waitForFunction(() => /Bus cancelled/.test(document.body.innerText));
    assert.equal((await call("GET", "/api/rota/week?start=" + week)).shifts.find((s) => s.id === plain.id).adjustNote, "Bus cancelled");
    assert.equal(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (process.env.SHOT_DIR) await m.page.screenshot({ path: `${process.env.SHOT_DIR}/why-day-${label}-${scheme}.png`, fullPage: true });
    assert.deepEqual(m.errors, []);
    await m.ctx.close();
  });
}

for (const [label, viewport] of [["phone", { width: 393, height: 852 }], ["iPad", { width: 1180, height: 820 }]]) for (const scheme of ["light", "dark"]) {
  test(`the Factory and the Office are on the rota on a ${label} (${scheme}): used as needed, no minimum`, async () => {
    const today = londonToday();
    const week = addDays(today, -((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7));
    for (const s of (await call("GET", "/api/rota/week?start=" + week)).shifts) await call("DELETE", "/api/rota/shifts/" + s.id);
    await call("POST", "/api/rota/shifts", { site: "office", day: today, start: "09:00", end: "13:00", breakMins: 0, job: "", userId: ALEX_ID });
    await call("POST", "/api/rota/shifts", { site: "factory", day: today, start: "14:00", end: "17:00", breakMins: 0, job: "", userId: ALEX_ID });
    const m = await pageFor(viewport);
    await m.page.emulateMedia({ colorScheme: scheme });
    await m.page.goto(srv.base + "/rota/");
    await m.page.locator(".shc", { hasText: "09:00–13:00" }).first().waitFor();
    const body = await m.page.locator("body").innerText();
    assert.match(body, /Office/);
    assert.match(body, /Factory/);
    assert.doesNotMatch(body, /Factory aren't set up|Factory isn't set up/);
    if (viewport.width >= 1024) {
      const office = m.page.locator(".gsite", { hasText: "Office" });
      assert.match(await office.innerText(), /Used as needed/);
      assert.doesNotMatch(await office.innerText(), /Min \d/);
    }
    assert.equal(await m.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (process.env.SHOT_DIR) await m.page.screenshot({ path: `${process.env.SHOT_DIR}/office-${label}-${scheme}.png` });
    // A new shift can go at the Office.
    await m.page.goto(srv.base + `/rota/#day/office/${today}`);
    await m.page.locator(".tl-row", { hasText: "Alex" }).first().waitFor();
    assert.match(await m.page.locator("body").innerText(), /Office is used as needed/);
    assert.deepEqual(m.errors, []);
    await m.ctx.close();
  });
}

test("a late rota week cannot replace the selected week's heading or planner data", async () => {
  const { ctx, page } = await pageFor({ width: 1440, height: 900 });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const older = "2030-01-07", current = "2030-01-14";
  try {
    await page.route(`**/api/rota/week?start=${older}`, async (route) => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response, json: { ...await response.json(), people: [] } });
    });
    await page.goto(srv.base + "/rota/#week", { waitUntil: "domcontentloaded" });
    await page.locator("#page[aria-busy=false] .people").waitFor();
    await page.evaluate((week) => { location.hash = "week/" + week; }, older);
    await held.promise;
    await page.evaluate((week) => { location.hash = "week/" + week; }, current);
    await page.locator("#page[aria-busy=false] .people").waitFor();
    const title = await page.locator("#pageTitle").innerText();
    const received = page.waitForResponse(`**/api/rota/week?start=${older}`);
    release.resolve();
    await (await received).finished();
    await page.locator(".people .pr").filter({ hasText: "Alex Brown" }).click();
    assert.equal(await page.locator("#pageTitle").innerText(), title);
    assert.equal(await page.locator("#pageTitle .wstatus").count(), 1);
    assert.equal(await page.locator(".people .pr").filter({ hasText: "Alex Brown" }).getAttribute("aria-pressed"), "true");
  } finally {
    release.resolve();
    await ctx.close();
  }
});

test("availability time controls announce their expanded state after keyboard activation", async () => {
  const { ctx, page } = await pageFor({ width: 390, height: 844 });
  try {
    await page.goto(srv.base + "/rota/#avail");
    const button = page.locator(".avrow .tchip").first();
    await button.waitFor();
    const times = page.locator("#" + await button.getAttribute("aria-controls"));
    assert.equal(await button.getAttribute("aria-expanded"), "false");
    assert.equal(await times.isVisible(), false);
    await button.press("Enter");
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    assert.equal(await times.isVisible(), true);
    await button.press("Space");
    assert.equal(await button.getAttribute("aria-expanded"), "false");
    assert.equal(await times.isVisible(), false);
  } finally { await ctx.close(); }
});

async function checkPlannerTable(table, columns) {
  await table.waitFor();
  assert.equal(await table.getByRole("columnheader").count(), columns);
  const rows = await table.evaluate(el => [...el.children].map(row => ({
    role: row.getAttribute("role"),
    cells: [...row.children].map(cell => ({
      role: cell.getAttribute("role"), left: cell.getBoundingClientRect().left, span: cell.getAttribute("aria-colspan"),
    })),
  })));
  assert.ok(rows.length > 1);
  for (const [index, row] of rows.entries()) {
    assert.equal(row.role, "row");
    if (row.cells.length === 1) {
      assert.equal(row.cells[0].role, "cell");
      assert.equal(Number(row.cells[0].span), columns, "the setup note spans the grid");
      continue;
    }
    assert.equal(row.cells.length, columns);
    for (const [column, cell] of row.cells.entries()) {
      assert.equal(cell.role, !index ? "columnheader" : !column ? "rowheader" : "cell");
      assert.equal(cell.left, rows[0].cells[column].left, "every column lines up with its heading");
    }
  }
}

test("dragging a rota shift moves the original card, updates cover, and supports a versioned Undo", async () => {
  const mon = "2034-04-03", tue = addDays(mon, 1);
  const { shift } = await call("POST", "/api/rota/shifts", { site: "roastery", day: mon, start: "08:15", end: "14:45", breakMins: 20,
    job: "opens", note: "Keep these duties", userId: ALEX_ID });
  const { ctx, page, errors } = await pageFor({ width: 1440, height: 900 });
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(srv.base + "/rota/#week/" + mon);
    const source = page.locator(`[data-move-site="roastery"][data-move-day="${mon}"]`);
    const target = page.locator(`[data-move-site="cafe"][data-move-day="${tue}"]`);
    const card = page.locator(`[data-shift-id="${shift.id}"]`);
    const writes = [];
    page.on("request", r => { if (r.method() === "PATCH" && r.url().includes("/api/rota/shifts/")) writes.push(r.postDataJSON()); });
    await checkPlannerTable(page.getByRole("table", {name:"Shifts by site and day"}), 8);
    // Separate the pointer positions so dropping a card in its own cell crosses the native drag threshold.
    const bottom = await source.evaluate(cell => cell.clientHeight - 4);
    await card.evaluate(node => node.addEventListener("dragend", () => { node.dataset.dragEnded = "yes"; }, { once: true }));
    await card.dragTo(source, { sourcePosition: { x: 10, y: 8 }, targetPosition: { x: 10, y: bottom } });
    assert.equal(await card.getAttribute("data-drag-ended"), "yes");
    assert.equal(await page.locator("#sheet").isVisible(), false);
    assert.equal(writes.length, 0);
    await card.dragTo(target);
    await target.locator("[data-shift-id]").waitFor();
    assert.deepEqual(writes, [{ site: "cafe", day: tue, ifUpdatedAt: shift.updatedAt }]);
    assert.match(await source.locator(".num").innerText(), /^0/);
    assert.match(await target.locator(".num").innerText(), /^1/);
    const week = await call("GET", "/api/rota/week?start=" + mon);
    const moved = week.shifts.find(s => s.id === shift.id);
    for (const field of ["id","userId","start","end","breakMins","job","note"]) assert.equal(moved[field], shift[field], field);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await source.locator("[data-shift-id]").waitFor();
    assert.equal(writes[1].ifUpdatedAt, moved.updatedAt);
    // A person can pick up the card as soon as the view switch completes,
    // including while a network read for a different view would still be pending.
    const switched = await page.getByRole("button", { name: "By person", exact: true }).evaluate(button => {
      button.click();
      return button.getAttribute("aria-pressed") === "true" && Boolean(document.querySelector(".pgrid [data-shift-id]"));
    });
    assert.ok(switched, "the selected view and its actual draggable cards change together");
    const people = page.getByRole("table", {name:"Shifts by person and day"});
    await checkPlannerTable(people, 9);
    assert.ok(await people.getByRole("cell").locator("button.offcell").count() > 0, "open days remain buttons inside cells");
    const row = page.locator(`[data-move-person="${ALEX_ID}"][data-move-day="${tue}"]`);
    await page.locator(`.pgrid [data-shift-id="${shift.id}"]`).dragTo(row);
    await row.locator("[data-shift-id]").waitFor();
    await page.reload();
    await page.goto(srv.base + "/rota/#week/" + mon);
    await row.locator("[data-shift-id]").waitFor();
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("a committed drag and versioned Undo are visible before the held week refresh", async () => {
  const mon = "2034-04-10", tue = addDays(mon, 1);
  const { shift } = await call("POST", "/api/rota/shifts", { site: "office", day: mon, start: "08:15", end: "14:45", breakMins: 20, userId: ALEX_ID });
  const { ctx, page, errors } = await pageFor({ width: 1440, height: 900 });
  const writing = Promise.withResolvers(), save = Promise.withResolvers();
  const refreshing = Promise.withResolvers(), refresh = Promise.withResolvers();
  const writes = [];
  try {
    const path = "/api/rota/shifts/" + shift.id;
    await page.route("**" + path, async route => {
      if (route.request().method() === "PATCH") {
        writes.push(route.request().postDataJSON());
        if (writes.length === 1) { writing.resolve(); await save.promise; }
      }
      await route.continue();
    });
    await page.goto(srv.base + "/rota/#week/" + mon);
    const card = page.locator(`[data-shift-id="${shift.id}"]`);
    const cell = day => page.locator(`[data-move-site="office"][data-move-day="${day}"]`);
    await card.waitFor();
    await page.route("**/api/rota/week?start=" + mon, async route => {
      const response = await route.fetch();
      refreshing.resolve();
      await refresh.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await cell(tue).scrollIntoViewIfNeeded();
    await card.dragTo(cell(tue));
    await writing.promise;
    await page.getByText("Moving shift…", { exact: true }).waitFor();
    assert.equal(await cell(mon).locator(card).count(), 1);
    assert.equal(await cell(tue).locator(card).count(), 0);

    save.resolve();
    await cell(tue).locator(card).waitFor();
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await undo.waitFor();
    await refreshing.promise;
    const saved = (await call("GET", "/api/rota/week?start=" + mon)).shifts.find(s => s.id === shift.id);
    await undo.click();
    await cell(mon).locator(card).waitFor();
    assert.equal(writes[1].ifUpdatedAt, saved.updatedAt);

    const response = page.waitForResponse("**/api/rota/week?start=" + mon);
    refresh.resolve();
    await (await response).finished();
    await page.getByText("Shift moved back", { exact: true }).waitFor();
    assert.equal(await cell(tue).locator(card).count(), 0);
    assert.equal((await call("GET", "/api/rota/week?start=" + mon)).shifts.find(s => s.id === shift.id).day, mon);
    assert.deepEqual(errors, []);
  } finally {
    save.resolve();
    refresh.resolve();
    await ctx.close();
  }
});

test("a refused drag keeps the card on its source day and reloads the latest edit", async () => {
  const mon = "2034-04-17", tue = addDays(mon, 1);
  const { shift } = await call("POST", "/api/rota/shifts", { site: "office", day: mon, start: "08:00", end: "11:00", userId: ALEX_ID });
  const { ctx, page } = await pageFor({ width: 1440, height: 900 });
  try {
    await page.goto(srv.base + "/rota/#week/" + mon);
    const card = page.locator(`[data-shift-id="${shift.id}"]`);
    const source = page.locator(`[data-move-site="office"][data-move-day="${mon}"]`);
    const target = page.locator(`[data-move-site="office"][data-move-day="${tue}"]`);
    await source.locator(card).waitFor();
    const path = "/api/rota/shifts/" + shift.id;
    await page.route("**" + path, async route => {
      await call("PATCH", path, { ifUpdatedAt: shift.updatedAt, end: "12:00" });
      await route.continue();
    }, { times: 1 });
    await target.scrollIntoViewIfNeeded();
    await card.dragTo(target);
    await page.locator("#toast").getByText(/Someone else changed this shift/).waitFor();
    await source.getByRole("button", { name: /08:00 to 12:00/ }).waitFor();
    assert.equal(await target.locator(card).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Undo", exact: true }).count(), 0);
  } finally { await ctx.close(); }
});

test("the Rota Day clash shortcut and Undo cannot overwrite another manager's changes", async () => {
  const day = "2035-05-07";
  const { shift } = await call("POST", "/api/rota/shifts", { site: "roastery", day, start: "08:00", end: "11:00", userId: ALEX_ID, note: "Original note" });
  const other = await call("POST", "/api/rota/shifts", { site: "roastery", day, start: "10:00", end: "13:00", userId: ALEX_ID });
  const { ctx, page } = await pageFor({ width: 1280, height: 900 });
  const url = "/api/rota/shifts/" + shift.id;
  const week = () => call("GET", "/api/rota/week?start=" + day);
  const current = async () => (await week()).shifts.find(s => s.id === shift.id);
  const give = page.getByRole("button", { name: "Give the shift to Will", exact: true });
  const conflict = page.locator("#toast").getByText(/Someone else changed this shift/);
  try {
    const writes = [];
    let intervene = true;
    await page.route("**" + url, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      writes.push(route.request().postDataJSON());
      if (intervene) {
        intervene = false;
        await call("PATCH", url, { note: "Changed during suggestion", ifUpdatedAt: shift.updatedAt });
      }
      await route.continue();
    });
    await page.goto(srv.base + "/rota/#day/roastery/" + day);
    await give.click();
    await conflict.waitFor();
    assert.equal(writes[0].ifUpdatedAt, shift.updatedAt);
    assert.equal((await current()).userId, ALEX_ID);
    assert.equal((await current()).note, "Changed during suggestion");

    await give.click();
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await undo.waitFor();
    const assigned = await current();
    assert.notEqual(assigned.userId, ALEX_ID);
    await call("PATCH", url, { note: "Changed after assignment", ifUpdatedAt: assigned.updatedAt });
    await undo.click();
    await conflict.waitFor();
    assert.equal(writes[2].ifUpdatedAt, assigned.updatedAt);
    assert.equal(writes[2].note, "Changed during suggestion", "Undo offers to restore the pre-assignment note");
    const final = await current();
    assert.equal(final.userId, assigned.userId);
    assert.equal(final.note, "Changed after assignment");
  } finally {
    await ctx.close();
    await call("DELETE", url);
    await call("DELETE", "/api/rota/shifts/" + other.shift.id);
  }
});

test("the Rota Day clash shortcut leaves recorded hours for review", async () => {
  const today = londonToday();
  const day = addDays(today, -7 - (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7);
  const { shift } = await call("POST", "/api/rota/shifts", { site: "roastery", day, start: "08:00", end: "11:00", userId: ALEX_ID });
  const other = await call("POST", "/api/rota/shifts", { site: "roastery", day, start: "10:00", end: "13:00", userId: ALEX_ID });
  const url = "/api/rota/shifts/" + shift.id;
  await call("PUT", url + "/actual", { ifUpdatedAt: shift.updatedAt, start: "08:15", end: "11:00", note: "Recorded actual time" });
  const { ctx, page } = await pageFor({ width: 1280, height: 900 });
  try {
    await page.goto(srv.base + "/rota/#day/roastery/" + day);
    const clash = page.locator(".rp").filter({ hasText: "two overlapping shifts" });
    await clash.getByRole("button", { name: "Review shift", exact: true }).waitFor();
    assert.equal(await clash.getByRole("button", { name: /^Give / }).count(), 0);
    const saved = (await call("GET", "/api/rota/week?start=" + day)).shifts.find(s => s.id === shift.id);
    assert.equal(saved.actualStart, "08:15");
    assert.equal(saved.userId, ALEX_ID);
  } finally {
    await ctx.close();
    await call("DELETE", url);
    await call("DELETE", "/api/rota/shifts/" + other.shift.id);
  }
});

test("touch and keyboard can move an open shift while keeping it open", async () => {
  const mon = "2034-05-01", tue = addDays(mon, 1);
  const { shift } = await call("POST", "/api/rota/shifts", { site: "roastery", day: mon, start: "11:00", end: "13:00" });
  const { ctx, page, errors } = await pageFor({ width: 393, height: 852 });
  try {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(srv.base + "/rota/#week/" + mon);
    await page.locator(`.wday[data-move-day="${mon}"]`).tap();
    await page.locator(`[data-shift-id="${shift.id}"]`).tap();
    await page.getByRole("button", { name: "Move shift…", exact: true }).press("Enter");
    assert.ok(await page.getByLabel("Site", { exact: true }).evaluate(e => e === document.activeElement));
    const save = page.getByRole("button", { name: "Move shift", exact: true });
    assert.ok(await save.isDisabled());
    await page.getByLabel("Site", { exact: true }).selectOption("cafe");
    await page.locator("#sheet").getByLabel("Day", { exact: true }).fill(tue);
    await save.press("Enter");
    await page.locator("#sheet").waitFor({ state: "hidden" });
    const { shifts } = await call("GET", "/api/rota/week?start=" + mon);
    assert.deepEqual(shifts.map(s => [s.id,s.userId,s.day,s.site]), [[shift.id,null,tue,"cafe"]]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("By person keeps weekly hours, overtime and shift cards within their own columns on desktop and phone", async () => {
  const mon = "2035-01-01";
  await call("POST", "/api/admin/users", { name: "Alexandra Longfellow-Purcell", username: "layout-employee", role: "staff", password: "temp-pass-1" });
  const id = (await call("GET", "/api/rota/week?start=" + mon)).people.find(p => p.name === "Alexandra Longfellow-Purcell").id;
  await call("PUT", "/api/rota/people/" + id, { contractMin: 31.5, contractMax: 34 });
  for (let i = 0; i < 5; i++) await call("POST", "/api/rota/shifts", { site:"roastery", day:addDays(mon,i), userId:id, start:"08:00", end:"17:00", breakMins:30 });
  const { ctx, page } = await pageFor({ width: 1440, height: 900 });
  try {
    await page.goto(srv.base + "/rota/#week/" + mon);
    await page.getByRole("button", { name:"By person", exact:true }).click();
    for (const width of [1440,1024,768,393,320]) {
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ colorScheme: width % 2 ? "light" : "dark" });
      if (width < 1024) await page.locator(`.wday[data-move-day="${mon}"]`).tap();
      const summary = width >= 1024 ? page.locator(".ghours.over").filter({ hasText:"8.5h overtime" }) : page.locator(".prow").filter({ hasText:"Alexandra Longfellow-Purcell" });
      await summary.waitFor();
      const bounds = await summary.evaluate(node => {
        const cell = node.getBoundingClientRect();
        const spills = [...node.querySelectorAll("b, .s, .otag, .hbar, .pshifts, .shc")].filter(el => {
          const rect = el.getBoundingClientRect();
          return rect.x < cell.x - 1 || rect.right > cell.right + 1 || el.scrollWidth > el.clientWidth + 1;
        }).map(el => el.className);
        const text = node.querySelector(".t")?.getBoundingClientRect();
        const actions = node.querySelector(".pshifts, :scope > .btn")?.getBoundingClientRect();
        const overlaps = text && actions && text.right > actions.left + 1 && text.bottom > actions.top + 1;
        return { spills, overlaps: Boolean(overlaps), pageFits: document.documentElement.scrollWidth <= innerWidth + 1 };
      });
      assert.deepEqual(bounds, { spills:[], overlaps:false, pageFits:true }, String(width));
    }
  } finally { await ctx.close(); }
});

test("dragging away the only opener shows the gap before drop and waits for the reviewed move", async () => {
  const mon = "2036-02-04", tue = addDays(mon, 1);
  await call("POST", "/api/db/set", { path: "sites/asg/settings/main", data: settings });
  await call("PUT", "/api/rota/sites/asg", { opensAt: "08:00", closesAt: "17:00", minPeople: 1 });
  const { shift } = await call("POST", "/api/rota/shifts", { site: "asg", day: mon, start: "08:00", end: "13:00", userId: ALEX_ID });
  const { ctx, page, errors } = await pageFor({ width: 1440, height: 900 });
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(srv.base + "/rota/#week/" + mon);
    const card = page.locator(`[data-shift-id="${shift.id}"]`);
    const target = page.locator(`[data-move-site="office"][data-move-day="${tue}"]`);
    const sheet = page.locator("#sheet");
    await card.waitFor();
    const writes = [];
    page.on("request", r => { if (r.method() === "PATCH") writes.push(r.postDataJSON()); });
    await page.evaluate(() => document.addEventListener("dragover", () => {
      const preview = document.querySelector(".drag-impact:not([hidden])");
      if (preview) window.lastRotaDragPreview = preview.innerText;
    }));
    // Keep both cells visible before pressing the mouse. Scrolling to the destination
    // during pointerdown can cancel a native Chromium drag before dragstart.
    await target.scrollIntoViewIfNeeded();
    await card.dragTo(target);
    await sheet.getByRole("heading", { name: "Review shift move" }).waitFor();
    assert.match(await page.evaluate(() => window.lastRotaDragPreview), /ASG would have no one to open.*08:00–13:00/);
    assert.match(await sheet.locator(".move-impact").innerText(), /no one to open/);
    assert.match(await sheet.locator(".kv").filter({ hasText: /^From/ }).innerText(), /ASG.*Monday 4 Feb/);
    assert.match(await sheet.locator(".kv").filter({ hasText: /^To/ }).innerText(), /Office.*Tuesday 5 Feb/);
    await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(writes.length, 0);
    assert.equal((await call("GET", "/api/rota/week?start=" + mon)).shifts.find(s => s.id === shift.id).day, mon);
    await target.scrollIntoViewIfNeeded();
    await card.dragTo(target);
    await sheet.getByRole("button", { name: "Move shift", exact: true }).click();
    await target.locator("[data-shift-id]").waitFor();
    assert.deepEqual(writes.map(w => [w.site,w.day,w.ifUpdatedAt]), [["office",tue,shift.updatedAt]]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.locator(`[data-move-site="asg"][data-move-day="${mon}"] [data-shift-id="${shift.id}"]`).waitFor();
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("the mobile move sheet checks the chosen week's overtime, can retry, and ignores an old destination", async () => {
  const mon = "2037-01-05", next = addDays(mon, 7), later = addDays(mon, 14);
  const { user } = await call("POST", "/api/admin/users", { name: "Taylor Reed", username: "move-review", role: "staff", password: "temp-pass-1" });
  await call("PUT", "/api/rota/people/" + user.id, { contractMax: 5 });
  const base = { site: "office", start: "08:00", end: "12:00", breakMins: 30, userId: user.id };
  const { shift } = await call("POST", "/api/rota/shifts", { ...base, day: mon });
  await call("POST", "/api/rota/shifts", { ...base, day: addDays(next, 1) });
  const { ctx, page, errors } = await pageFor({ width: 393, height: 852 });
  let releaseLate;
  const delayLate = new Promise(resolve => { releaseLate = resolve; });
  try {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(srv.base + "/rota/#week/" + mon);
    await page.locator(`.wday[data-move-day="${mon}"]`).tap();
    await page.locator(`[data-shift-id="${shift.id}"]`).tap();
    const sheet = page.locator("#sheet");
    await sheet.getByRole("button", { name: "Move shift…", exact: true }).tap();
    const date = sheet.getByLabel("Day", { exact: true });
    const preview = sheet.locator(".move-impact");
    const move = sheet.getByRole("button", { name: "Move shift", exact: true });
    const nextPath = "**/api/rota/week?start=" + next;
    assert.equal(await sheet.getByLabel("Starts", { exact: true }).isVisible(), false);
    await page.route(nextPath, route => route.fulfill({ status: 503, json: { message: "Try again" } }), { times: 1 });
    await date.fill(next);
    assert.ok(await move.isDisabled());
    await preview.getByRole("button", { name: "Retry check" }).tap();
    await preview.getByText(/overtime would rise from 0h to 2h/).waitFor();
    await sheet.getByRole("button", { name: "Edit shift details" }).tap();
    await sheet.getByLabel("Unpaid break (minutes)").fill("60");
    await preview.getByText(/overtime would rise from 0h to 1.5h/).waitFor();
    await sheet.getByLabel("Unpaid break (minutes)").fill("30");
    await sheet.getByRole("button", { name: "Hide shift details" }).tap();
    await page.route("**/api/rota/week?start=" + later, async route => { await delayLate; await route.continue(); }, { times: 1 });
    const started = page.waitForRequest(r => r.url().endsWith("/api/rota/week?start=" + later));
    await date.fill(later);
    await started;
    assert.ok(await move.isDisabled());
    await date.fill(addDays(mon, 1));
    const finished = page.waitForResponse(r => r.url().endsWith("/api/rota/week?start=" + later));
    releaseLate();
    await finished;
    assert.match(await preview.innerText(), /No new warnings for cover or overtime/);
    await date.fill(next);
    await preview.getByText(/overtime would rise from 0h to 2h/).waitFor();
    for (const width of [320, 768]) {
      await page.setViewportSize({ width, height: 820 });
      assert.ok(await preview.evaluate(e => {
        const box = e.getBoundingClientRect(), button = e.closest(".shift-actions").querySelector(".sfoot button").getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= innerWidth + 1 && box.bottom <= button.top + 1 && button.bottom <= innerHeight + 1;
      }), "the warning and save action fit at " + width);
    }
    await move.press("Enter");
    await sheet.waitFor({ state: "hidden" });
    assert.ok((await call("GET", "/api/rota/week?start=" + next)).shifts.some(s => s.id === shift.id && s.day === next));
    assert.deepEqual(errors, []);
  } finally { releaseLate(); await ctx.close(); }
});

test("a background week response preserves an in-progress drag and its review", async () => {
  const mon = "2036-03-03", tue = addDays(mon, 1);
  await call("POST", "/api/db/set", { path: "sites/asg/settings/main", data: settings });
  await call("PUT", "/api/rota/sites/asg", { opensAt: "08:00", closesAt: "17:00", minPeople: 1 });
  const { shift } = await call("POST", "/api/rota/shifts", { site: "asg", day: mon, start: "08:00", end: "13:00", userId: ALEX_ID });
  const { ctx, page } = await pageFor({ width: 1440, height: 900 });
  const release = Promise.withResolvers(), reading = Promise.withResolvers();
  const week = "**/api/rota/week?start=" + mon;
  const reconnect = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  try {
    await page.goto(srv.base + "/rota/#week/" + mon);
    const card = page.locator(`[data-shift-id="${shift.id}"]`);
    const target = page.locator(`[data-move-site="office"][data-move-day="${tue}"]`);
    await card.waitFor();
    const warmed = page.waitForResponse(week);
    await reconnect();
    await (await warmed).finished();
    await page.locator("#page[aria-busy=false]").waitFor();
    await page.route(week, async route => {
      const response = await route.fetch();
      reading.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await reconnect();
    await reading.promise;
    await target.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
    const origin = await card.elementHandle();
    const [source, destination] = await Promise.all([card.boundingBox(), target.boundingBox()]);
    const x = source.x + source.width / 2, y = source.y + source.height / 2;
    const endX = destination.x + destination.width / 2, endY = destination.y + destination.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    const completed = page.waitForResponse(week);
    release.resolve();
    await (await completed).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await origin.evaluate(node => node.isConnected), true, "the card under the pointer survived the refresh");
    await page.mouse.move(x + 10, y, { steps: 4 });
    await page.mouse.move(endX, endY, { steps: 10 });
    await page.mouse.move(endX + 1, endY);
    await page.mouse.up();
    const review = page.getByRole("heading", { name: "Review shift move" });
    await review.waitFor();
    const refreshed = page.waitForResponse(week);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await (await refreshed).finished();
    assert.equal((await call("GET", "/api/rota/week?start=" + mon)).shifts.find(s => s.id === shift.id).day, mon);
  } finally { release.resolve(); await ctx.close(); }
});

for (const width of [390, 1440]) test(`Rota Day saves a break-only actual hours amendment at ${width}px`, async () => {
  const day = addDays(londonToday(), -14);
  const { shift } = await call("POST", "/api/rota/shifts", { site: "roastery", day, userId: ALEX_ID, start: "08:00", end: "14:00", breakMins: 30 });
  const { ctx, page, errors } = await pageFor({ width, height: 900 });
  try {
    await page.goto(srv.base + "/rota/#day/roastery/" + day);
    const row = page.locator(".amrow").filter({ hasText: "Alex Brown" });
    const save = row.getByRole("button", { name: "Save", exact: true });
    const unpaid = row.getByRole("spinbutton", { name: "Alex's unpaid break in minutes" });
    const shots = process.env.ROTA_BREAK_SCREENSHOTS;
    assert.equal(await unpaid.inputValue(), "30");
    assert.equal(await save.isEnabled(), false, "the untouched plan needs no actual-hours write");
    const writes = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === `/api/rota/shifts/${shift.id}/actual` && request.method() === "PUT") writes.push(request);
    });
    for (const invalid of ["", "12.5", "-5", "185"]) {
      if (invalid === "") { await unpaid.selectText(); await unpaid.press("Backspace"); }
      else await unpaid.fill(invalid);
      assert.equal(await save.isEnabled(), false, `invalid break ${JSON.stringify(invalid)} cannot be saved`);
      await save.evaluate(button => button.click());
    }
    await unpaid.selectText();
    await unpaid.press("Minus");
    assert.equal(await unpaid.evaluate(input => input.validity.badInput), true, "Chromium stores a bare minus as native bad input");
    assert.equal(await save.isEnabled(), false, "native bad input cannot be saved");
    await save.evaluate(button => button.click());
    assert.equal(writes.length, 0);
    await unpaid.fill("0");
    assert.equal(await save.isEnabled(), true, "an explicit zero is a valid break correction");
    assert.match(await row.locator(".amsum").textContent(), /6h paid/);
    await unpaid.fill("17");
    assert.equal(await save.isEnabled(), true, "any whole minute is permitted, not just a multiple of the spinner step");
    assert.match(await row.locator(".amsum").textContent(), /5\.72h paid/);
    const reasons = row.getByRole("combobox", { name: "Why Alex's hours changed" });
    assert.equal(await reasons.inputValue(), "Break corrected", "unchanged shift times should not be described as Late");
    const end = row.getByRole("slider", { name: "Alex finished at" });
    await end.press("Home");
    assert.equal(await save.isEnabled(), false, "the break cannot be longer than the actual shift");
    assert.match(await row.locator(".amsum").textContent(), /Break can’t be longer than time worked/);
    await end.evaluate(slider => { slider.value = "840"; slider.dispatchEvent(new Event("input", { bubbles: true })); });
    const correctedBreak = width === 390 ? 0 : 17;
    const paidHours = width === 390 ? 6 : 5.72;
    await unpaid.fill(String(correctedBreak));
    const note = width === 390 ? "Break corrected" : "Shorter break";
    if (width !== 390) {
      await reasons.selectOption("other");
      await row.getByRole("textbox", { name: "Other reason Alex's hours changed" }).fill(note);
    }
    assert.ok((await row.locator(".amsum").textContent()).includes(`${paidHours}h paid`));
    if (shots) {
      await mkdir(shots, { recursive: true });
      await row.screenshot({ path: resolve(shots, `break-${width}.png`), animations: "disabled" });
    }
    assert.equal(await save.isEnabled(), true, "a shorter break with the same start and finish is still an amendment");
    const pending = page.waitForResponse(response => new URL(response.url()).pathname === `/api/rota/shifts/${shift.id}/actual` && response.request().method() === "PUT");
    await save.click();
    const response = await pending;
    assert.deepEqual(response.request().postDataJSON(), { ifUpdatedAt: shift.updatedAt, start: "08:00", end: "14:00", breakMins: correctedBreak, note });
    assert.ok(response.ok());
    assert.equal(writes.length, 1);
    const saved = (await call("GET", "/api/rota/week?start=" + day)).shifts.find(value => value.id === shift.id);
    assert.deepEqual([saved.start, saved.end, saved.breakMins], ["08:00", "14:00", 30]);
    assert.deepEqual([saved.adjusted, saved.actualStart, saved.actualEnd, saved.actualBreakMins, saved.hours], [true, "08:00", "14:00", correctedBreak, paidHours]);
    await row.getByRole("button", { name: "As planned", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".amrow input[type=number]")?.value === "30");
    assert.equal(await save.isEnabled(), false, "reset restores the unchanged plan");
    const reset = (await call("GET", "/api/rota/week?start=" + day)).shifts.find(value => value.id === shift.id);
    assert.deepEqual([reset.adjusted, reset.actualBreakMins, reset.hours], [false, null, 5.5]);
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await call("DELETE", "/api/rota/shifts/" + shift.id);
  }
});
