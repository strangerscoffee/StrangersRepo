// Report sickness in the rota app (phone, small phone, iPad; light and dark): off sick with the hours preview, going
// home early, and the declaration. Then Admin → Sickness: the Bradford Factor, a form's answers, and removing one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN, index = 0;
const cookieOf = (r) => (r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const london = (offset = 0) => new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
async function staff() {
  const name = "Sick Person " + (++index), username = "sick." + index;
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
const shot = (p, name) => process.env.WHOLESALE_SCREENSHOT_DIR && p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/sick-${name}.png`, fullPage: true });
const noSideways = (p) => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);

before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Sick Admin", username: "owner", password: "owner-password-1", code: SETUP_CODE }, null)).cookie;
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} } });
});
after(async () => { await browser?.close(); await srv?.stop(); });

for (const [device, viewport] of [["smallphone", { width: 320, height: 740 }], ["phone", { width: 393, height: 852 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
  test(`report sickness ${device} ${colorScheme}: off sick with the hours preview`, { timeout: 120000 }, async () => {
    const u = await staff();
    assert.equal((await call("POST", "/api/rota/shifts", { site: "cafe", day: london(), start: "08:00", end: "16:00", breakMins: 30, job: "", userId: u.id })).status, 200);
    const { c, page: p, errors } = await context(viewport, colorScheme, u.cookie);
    try {
      await p.goto(srv.base + "/rota/#mine");
      await p.locator(".sick-link").click();
      await p.locator(".sick-form").waitFor();
      await p.locator(".sick-choice", { hasText: "I'm off sick" }).click();
      await p.locator(".sick-shift").waitFor();
      assert.match(await p.locator(".sick-shifts").innerText(), /Today · 08:00–16:00[\s\S]*7\.5 h[\s\S]*0 h/);
      await p.locator(".sick-submit").click();
      assert.match(await p.locator(".sick-err").innerText(), /Choose what was wrong/);
      assert.equal(await p.locator(".sick-chip", { hasText: "Cold or flu" }).evaluate(button => button === document.activeElement), true);
      await p.locator(".sick-chip", { hasText: "Stomach upset" }).click();
      await p.locator(".sick-submit").click();
      assert.equal(await p.locator(".sick-field textarea").evaluate(input => input === document.activeElement), true);
      await p.locator(".sick-field textarea").fill("Up all night being sick");
      await p.locator(".sick-submit").click();
      assert.equal(await p.locator(".sick-q").first().getByRole("button",{name:"Yes"}).evaluate(button => button === document.activeElement),true);
      for (const [i, answer] of [[0, "Yes"], [1, "No"], [2, "No"]]) await p.locator(".sick-q").nth(i).getByRole("button", { name: answer }).click();
      assert.match(await p.locator(".sick-warn").innerText(), /48 hours/);
      await p.locator(".sick-declare input").check();
      assert.equal(await noSideways(p), true, "no sideways scroll");
      await shot(p, `form-${device}-${colorScheme}`);
      await p.locator(".sick-submit").click();
      await p.locator(".sick-done").waitFor();
      assert.match(await p.locator(".sick-done").innerText(), /Get well soon[\s\S]*Only admins can read it[\s\S]*1 shift/);
      await shot(p, `done-${device}-${colorScheme}`);
      const w = (await call("GET", `/api/rota/week?start=${london()}`)).body.shifts.find((s) => s.userId === u.id);
      assert.equal(w.hours, 0);
      assert.deepEqual(errors, []);
    } finally { await c.close(); }
  });
}

test("going home early on a phone", { timeout: 120000 }, async () => {
  const u = await staff();
  await call("POST", "/api/rota/shifts", { site: "cafe", day: london(-1), start: "09:00", end: "17:00", breakMins: 30, job: "", userId: u.id });
  const { c, page: p, errors } = await context({ width: 393, height: 852 }, "light", u.cookie);
  try {
    await p.goto(srv.base + "/rota/#sick");
    await p.locator(".sick-choice", { hasText: "I went home early" }).click();
    await p.locator(".sick-chip", { hasText: "Yesterday" }).click();
    await p.locator('.sick-field input[type="time"]').fill("12:00");
    await p.locator('.sick-field input[type="time"]').dispatchEvent("change");
    await p.locator(".sick-shift").waitFor();
    await p.locator(".sick-shifts", { hasText: "3 h" }).waitFor();
    await p.locator(".sick-chip", { hasText: "Headache or migraine" }).click();
    await p.locator(".sick-field textarea").fill("Migraine came on mid-morning");
    for (let i = 0; i < 3; i++) await p.locator(".sick-q").nth(i).getByRole("button", { name: "No" }).click();
    await p.locator(".sick-declare input").check();
    await p.locator(".sick-submit").click();
    await p.locator(".sick-done").waitFor();
    const w = (await call("GET", `/api/rota/week?start=${london(-1)}`)).body.shifts.find((s) => s.userId === u.id);
    assert.equal(w.hours, 3);
    assert.deepEqual(errors, []);
  } finally { await c.close(); }
});

test("Admin → Sickness: Bradford Factor by trigger point, a form's answers, and removing one", { timeout: 180000 }, async () => {
  const u = await staff();
  for (const d of [-200, -150, -100, -50, -10]) {
    const r = await call("POST", "/api/rota/sickness", { userId: u.id, requestKey: crypto.randomUUID(), kind: "off", from: london(d), to: london(d), category: "Cold or flu", details: "Heavy cold", vomiting: false, doctor: false, workAccident: false, declared: true });
    assert.equal(r.status, 200, r.text);
  }
  for (const [device, viewport] of [["phone", { width: 393, height: 852 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
    const { c, page: p, errors } = await context(viewport, colorScheme, ADMIN);
    try {
      await p.goto(srv.base + "/admin#sickness");
      const row = p.locator(".sk-person", { hasText: u.name });
      await row.waitFor();
      assert.match(await row.innerText(), /5 spells · 5 days[\s\S]*125\s*Stage 1/);
      assert.match(await row.innerText(), /written warning/);
      await p.locator(".sk-scale summary").click();
      assert.equal(await p.locator(".sk-band-row").count(), 5);
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${device} ${colorScheme}: no sideways scroll`);
      await shot(p, `admin-${device}-${colorScheme}`);
      await row.click();
      await p.locator(".sk-score", { hasText: "5 × 5 × 5 =" }).waitFor();
      await shot(p, `admin-person-${device}-${colorScheme}`);
      assert.deepEqual(errors, []);
    } finally { await c.close(); }
  }
  const { c, page: p, errors } = await context({ width: 1180, height: 820 }, "light", ADMIN);
  try {
    await p.goto(srv.base + "/admin#sickness");
    await p.locator(".sk-person", { hasText: u.name }).click();
    await p.locator('.sk-sheet [data-sheet="sk-open"]').first().click();
    await p.locator(".sk-answers", { hasText: "Heavy cold" }).waitFor();
    await p.locator('[data-sheet="sk-remove"]').click();
    await p.locator('[data-sheet="sk-remove-now"]').click();
    await p.locator(".sk-sheet").waitFor({ state: "detached" });
    await p.locator(".sk-person", { hasText: u.name }).filter({ hasText: "4 spells" }).waitFor();
    assert.match(await p.locator(".sk-person", { hasText: u.name }).innerText(), /64\s*Monitor/);
    // Every absence is listed with whether it counts; an admin leaves one out (pregnancy-related), with a log.
    await p.locator(".sk-person", { hasText: u.name }).click();
    assert.match(await p.locator(".sk-sheet").innerText(), /When it falls:[\s\S]*Goes down to[\s\S]*clears on[\s\S]*Sickness absences[\s\S]*Counted/);
    await p.locator('.sk-sheet [data-sheet="sk-absence"]').first().click();
    await p.locator("#skExclude").selectOption("Pregnancy-related");
    await shot(p, "admin-absence");
    await p.locator('#skAbsenceForm button[type="submit"]').click();
    await p.locator(".sk-score", { hasText: "3 × 3 × 3 =" }).waitFor();
    assert.match(await p.locator(".sk-sheet").innerText(), /Left out · Pregnancy-related/);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
  } finally { await c.close(); }
});

test("Admin sickness Back returns to the same row and retains an unsaved absence decision", async () => {
  const u = await staff();
  const result = await call("POST", "/api/rota/sickness", {
    userId: u.id, requestKey: crypto.randomUUID(), kind: "off", from: london(-5), to: london(-5),
    category: "Cold or flu", details: "Fixture answers", vomiting: false, doctor: false, workAccident: false, declared: true,
  });
  assert.equal(result.status, 200, result.text);
  for (const viewport of [{ width: 320, height: 740 }, { width: 1440, height: 900 }]) {
    const { c, page: p, errors } = await context(viewport, "light", ADMIN);
    try {
      await p.goto(srv.base + "/admin#sickness");
      const row = p.locator(".sk-person", { hasText: u.name });
      await row.click();
      const sheet = p.getByRole("dialog");
      const absence = sheet.locator('[data-sheet="sk-absence"]');
      const form = sheet.locator('[data-sheet="sk-open"]');
      const seeForm = sheet.getByRole("button", { name: "See the sickness form" });
      const back = sheet.getByRole("button", { name: "Back", exact: true });
      const reason = sheet.getByRole("textbox", { name: "Reason", exact: true });
      await form.click();
      await back.click();
      assert.equal(await form.evaluate(node => node === document.activeElement), true);
      await absence.click();
      await sheet.locator("#skExclude").selectOption("Other");
      await reason.fill("Keep this fixture draft");
      await sheet.locator("#skContinues").check();
      await seeForm.click();
      const close = sheet.getByRole("button", { name: "Close", exact: true });
      const [header, hit] = await Promise.all([sheet.locator("#sheetTitle").boundingBox(), close.boundingBox()]);
      assert.ok(hit.width >= 44 && hit.height >= 44 && hit.x >= header.x + header.width, "Close has a 44px target beside the title");
      await back.click();
      assert.equal(await reason.inputValue(), "Keep this fixture draft");
      assert.equal(await sheet.locator("#skContinues").isChecked(), true);
      assert.equal(await seeForm.evaluate(node => node === document.activeElement), true);
      await back.click();
      assert.equal(await absence.evaluate(node => node === document.activeElement), true);
      await p.keyboard.press("Escape");
      assert.equal(await row.evaluate(node => node === document.activeElement), true);
      const search = p.getByRole("searchbox", { name: "Search sickness records" });
      await search.fill("A person without matching forms");
      await p.getByText("No forms match this search.").waitFor();
      const clear = p.getByRole("button", { name: "Clear search", exact: true });
      await clear.click();
      await row.waitFor();
      assert.equal(await search.inputValue(), "");
      assert.equal(await search.evaluate(node => node === document.activeElement), true);
      assert.equal(await noSideways(p), true);
      assert.deepEqual(errors, []);
    } finally { await c.close(); }
  }
});

async function answerSickness(form, details) {
  await form.locator(".sick-choice", { hasText: "I'm off sick" }).click();
  await form.locator(".sick-chip", { hasText: "Cold or flu" }).click();
  await form.locator(".sick-field textarea").fill(details);
  for (let i = 0; i < 3; i++) await form.locator(".sick-q").nth(i).getByRole("button", { name: "No" }).click();
  await form.locator(".sick-declare input").check();
}

test("Admin → Sickness → Record sickness opens the selected person in Admin and switching starts a separate form", { timeout: 90000 }, async () => {
  const first = await staff(), second = await staff();
  const record = await call("POST", "/api/rota/sickness", {
    userId: first.id, requestKey: crypto.randomUUID(), kind: "off", from: london(-5), to: london(-5),
    category: "Cold or flu", details: "Earlier fixture", vomiting: false, doctor: false, workAccident: false, declared: true,
  });
  assert.equal(record.status, 200, record.text);
  const { c, page, errors } = await context({ width: 393, height: 852 }, "dark", ADMIN);
  const writes = [];
  try {
    await page.route("**/api/rota/sickness", route => {
      if (route.request().method() !== "POST") return route.continue();
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) return route.fulfill({ status: 500, json: { message: "Couldn't save this form." } });
      return route.continue();
    });
    await page.goto(srv.base + "/admin#sickness");
    await page.locator('.sk-person[data-id="' + first.id + '"]').click();
    await page.getByRole("dialog").getByRole("link", { name: "Record sickness" }).click();
    await page.waitForURL(srv.base + "/admin#schedule/sick/" + first.id);
    const planner = page.frameLocator("#psPlannerFrame");
    const person = planner.locator(".sick-who select");
    await person.waitFor();
    assert.equal(await person.inputValue(), first.id);
    assert.equal(await person.evaluate(node => location.hash), "#sick/" + first.id);
    assert.equal(await page.getByRole("dialog").isVisible(), false);
    await answerSickness(planner, "First person's private details");
    assert.ok((await planner.locator(".sick-declare").innerText()).includes(first.name));
    await planner.locator(".sick-submit").click();
    await planner.getByText("Couldn't save this form.").waitFor();

    await person.selectOption(second.id);
    await planner.getByRole("button", { name: "Keep editing" }).click();
    assert.equal(await person.inputValue(), first.id);
    assert.equal(await planner.locator(".sick-field textarea").inputValue(), "First person's private details");
    assert.ok(await planner.locator(".sick-declare input").isChecked());
    await person.selectOption(second.id);
    await planner.getByRole("button", { name: "Discard and switch" }).click();
    await page.waitForURL(srv.base + "/admin#schedule/sick/" + second.id);
    assert.equal(await person.inputValue(), second.id);
    assert.equal(await planner.locator(".sick-submit").count(), 0);
    await planner.locator(".sick-choice", { hasText: "I'm off sick" }).click();
    assert.equal(await planner.locator(".sick-field textarea").inputValue(), "");
    assert.equal(await planner.locator(".sick-chip.on", { hasText: "Cold or flu" }).count(), 0);
    assert.equal(await planner.locator('.sick-q [aria-pressed="true"]').count(), 0);
    assert.equal(await planner.locator(".sick-declare input").isChecked(), false);
    await answerSickness(planner, "Second person's private details");
    // A browser-restored select without a change event must never send to a different person.
    await person.evaluate((select, id) => { select.value = id; select.form.requestSubmit(); }, first.id);
    await planner.locator(".sick-err", { hasText: "Check who" }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(await person.inputValue(), second.id);
    await planner.locator(".sick-declare input").check();
    await planner.locator(".sick-submit").click();
    await planner.locator(".sick-done", { hasText: second.name }).waitFor();
    assert.deepEqual(writes.map(w => [w.userId, w.details]), [
      [first.id, "First person's private details"], [second.id, "Second person's private details"],
    ]);
    assert.notEqual(writes[0].requestKey, writes[1].requestKey);
    assert.deepEqual(errors, []);
  } finally { await c.close(); }
});

test("An unavailable staff list or unlisted person cannot silently select a sickness recipient", { timeout: 60000 }, async () => {
  const u = await staff();
  const { c, page, errors } = await context({ width: 320, height: 740 }, "light", ADMIN);
  const requests = [];
  try {
    page.on("request", req => { if (new URL(req.url()).pathname.startsWith("/api/rota/sickness")) requests.push(req.url()); });
    await page.route("**/api/rota/week?*", route => route.fulfill({ status: 500, json: {} }), { times: 1 });
    await page.goto(srv.base + "/rota/#sick/missing-person");
    await page.getByRole("alert").filter({ hasText: "Couldn't load the staff list" }).waitFor();
    assert.equal(await page.locator(".sick-form").count(), 0);
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByRole("alert").filter({ hasText: "active staff list" }).waitFor();
    assert.equal(await page.locator(".sick-form").count(), 0);
    const person = page.locator(".sick-who select");
    assert.equal(await person.inputValue(), "");
    await person.selectOption(u.id);
    await page.locator(".sick-form").waitFor();
    assert.equal(new URL(page.url()).hash, "#sick/" + u.id);
    assert.equal(await person.inputValue(), u.id);
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  } finally { await c.close(); }
});

test("Late sickness preview and save responses never update another person's form", { timeout: 60000 }, async () => {
  const first = await staff(), second = await staff();
  const { c, page, errors } = await context({ width: 1180, height: 820 }, "light", ADMIN);
  const preview = Promise.withResolvers(), send = Promise.withResolvers();
  try {
    await page.route("**/api/rota/sickness/preview?*", route => preview.resolve(route), { times: 1 });
    await page.route("**/api/rota/sickness", route => send.resolve(route), { times: 1 });
    await page.goto(srv.base + "/rota/#sick/" + first.id);
    await answerSickness(page, "First private fixture");
    await page.locator(".sick-submit").click();
    const [oldPreview, oldSend] = await Promise.all([preview.promise, send.promise]);
    assert.equal(new URL(oldPreview.request().url()).searchParams.get("userId"), first.id);
    assert.equal(oldSend.request().postDataJSON().userId, first.id);
    assert.ok(await page.locator(".sick-who select").isDisabled());
    await page.evaluate(id => { location.hash = "sick/" + id; }, second.id);
    await page.locator('.sick-who option[value="' + second.id + '"]:checked').waitFor({ state: "attached" });
    await answerSickness(page, "Second private fixture");
    const empty = page.locator(".sick-shift-preview", { hasText: "No shifts" });
    await empty.waitFor();
    const responses = [oldPreview, oldSend].map(route => page.waitForResponse(route.request().url()));
    await oldPreview.fulfill({ status: 400, json: { message: "First preview error" } });
    await oldSend.fulfill({ json: { saved: true, changes: [] } });
    await Promise.all(responses);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await empty.isVisible());
    assert.equal(await page.locator(".sick-done").count(), 0);
    assert.equal(await page.locator(".sick-who select").inputValue(), second.id);
    assert.equal(await page.locator(".sick-field textarea").inputValue(), "Second private fixture");
    assert.deepEqual(errors, []);
  } finally { await c.close(); }
});

test("Staff can retry a sickness preview after a temporary outage by tapping Try again", { timeout: 60000 }, async () => {
  const { c, page, errors } = await context({ width: 390, height: 844 }, "light", (await staff()).cookie);
  try {
    await page.route("**/api/rota/sickness/preview?*", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await page.goto(srv.base + "/rota/#sick");
    await page.locator(".sick-choice", { hasText: "I'm off sick" }).click();
    await page.locator(".sick-field textarea").fill("Keep my answers");
    await page.locator(".sick-shift-preview").getByRole("button", { name: "Try again" }).click({ timeout: 5000 });
    await page.locator(".sick-shift-preview", { hasText: "No shifts" }).waitFor();
    assert.equal(await page.locator(".sick-field textarea").inputValue(), "Keep my answers");
    assert.deepEqual(errors, []);
  } finally { await c.close(); }
});
