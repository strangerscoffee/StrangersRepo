import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, browser, admin, staff, alex, leaveDay;
const sessionCookie = response => response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(";")[0];
const addDays = (day, days) => new Date(Date.parse(day + "T12:00:00Z") + days * 86400000).toISOString().slice(0, 10);
const shiftCard = (page, shift) => page.locator(`[data-shift-id="${shift.id}"]`);
const noteField = sheet => sheet.getByLabel("Note", { exact: true });
const saveButton = sheet => sheet.getByRole("button", { name: "Save changes", exact: true });
const addShift = async (day, start, end, userId = alex.id) => (await api("POST", "/api/rota/shifts", { site: "cafe", day, start, end, userId, breakMins: 0 })).shift;
const readWeek = week => api("GET", "/api/rota/week?start=" + week);

async function api(method, path, body, cookie = admin) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
  const json = await response.json();
  assert.ok(response.ok, `${method} ${path} ${JSON.stringify(json)}`);
  return json;
}

async function signIn(action, body) {
  const response = await fetch(srv.base + "/api/auth/" + action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.ok(response.ok);
  return sessionCookie(response);
}

before(async () => {
  srv = await startServer({ writeLimit: 2000, vars: { ROTA_HOST: "" } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  admin = await signIn("setup", { code: SETUP_CODE, name: "Will Owner", username: "will", password: "rota-admin-password" });
  alex = (await api("POST", "/api/admin/users", { name: "Alex Brown", username: "alex", role: "staff", password: "rota-temp-password" })).user;
  staff = await signIn("change", { username: "alex", password: "rota-temp-password", newPassword: "rota-staff-password" });
  const data = { units: [], opening: [{ id: "o1", t: "Hands washed" }], closing: [{ id: "c1", t: "Bins emptied" }], weekly: [], closedDays: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true };
  for (const path of ["settings/main", "sites/cafe/settings/main"]) await api("POST", "/api/db/set", { path, data });

  leaveDay = addDays((await api("GET", "/api/rota/me")).today, 14);
  const year = Number(leaveDay.slice(0, 4)) - Number(leaveDay.slice(5) < "04-01");
  await api("PUT", "/api/rota/leave/settings", { enabled: true, yearStart: "04-01", bankHolidayPolicy: "included", limits: {}, ifVersion: 0 });
  await api("PUT", "/api/rota/leave/allowances", { userId: alex.id, from: `${year}-04-01`, to: `${year + 1}-03-31`, unit: "days", entitlement: 60, weekly: [1, 1, 1, 1, 1, 1, 1], changeReason: "Browser fixture", ifVersion: 0 });
});

after(async () => { await browser?.close(); await srv?.stop(); });

async function openPage(t, width, cookie = admin) {
  const context = await browser.newContext({ viewport: { width, height: 850 }, hasTouch: width < 1024, isMobile: width < 1024 });
  t.after(() => context.close());
  const [name, value] = cookie.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  page.setDefaultTimeout(10000);
  return page;
}

async function holdWrite(page, path, method) {
  const saved = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== method) return route.continue();
    const response = await route.fetch();
    saved.resolve({ status: response.status(), body: await response.json() });
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  return { saved: saved.promise, release: release.resolve };
}

for (const [width, week] of [[390, "2036-03-03"], [1440, "2036-03-10"]]) {
  test(`late shift save preserves the next editor and a failed save can be retried at ${width}px`, { timeout: 60000 }, async t => {
    const first = await addShift(week, "08:00", "12:00"), second = await addShift(week, "13:00", "17:00");
    const page = await openPage(t, width);
    const pointer = locator => width < 1024 ? locator.tap() : locator.click();
    const pending = await holdWrite(page, `/api/rota/shifts/${first.id}`, "PATCH");
    try {
      await page.goto(srv.base + "/rota/#week/" + week);
      if (width < 1024) await pointer(page.locator(`button[data-move-day="${week}"]`));
      const sheet = page.getByRole("dialog");
      const note = noteField(sheet);
      await pointer(shiftCard(page, first));
      await note.fill("Saved first shift");
      await pointer(saveButton(sheet));
      assert.equal((await pending.saved).status, 200);
      assert.ok(await note.isDisabled());
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "hidden" });
      await pointer(shiftCard(page, second));
      await note.fill("Keep this edit");
      pending.release();
      await page.locator("#toast", { hasText: "Shift saved" }).waitFor();
      assert.equal(await note.inputValue(), "Keep this edit");
      assert.ok(await note.evaluate(node => node === document.activeElement));

      await page.route(url => url.pathname === `/api/rota/shifts/${second.id}`,
        route => route.fulfill({ status: 503, json: { message: "Synthetic outage" } }), { times: 1 });
      await pointer(saveButton(sheet));
      await sheet.getByText("The rota didn't respond. Try again.").waitFor();
      assert.equal(await note.inputValue(), "Keep this edit");
      await pointer(saveButton(sheet));
      await sheet.waitFor({ state: "hidden" });
      const { shifts } = await readWeek(week);
      assert.equal(shifts.find(shift => shift.id === first.id).note, "Saved first shift");
      assert.equal(shifts.find(shift => shift.id === second.id).note, "Keep this edit");
    } finally { pending.release(); }
  });
}

test("a late move cannot navigate away from a newer shift editor", { timeout: 60000 }, async t => {
  const week = "2036-03-17", destination = addDays(week, 7), nextWeek = addDays(week, 14);
  const first = await addShift(week, "08:00", "12:00"), second = await addShift(nextWeek, "13:00", "17:00");
  const page = await openPage(t, 390);
  const pending = await holdWrite(page, `/api/rota/shifts/${first.id}`, "PATCH");
  try {
    await page.goto(srv.base + "/rota/#week/" + week);
    await page.locator(`button[data-move-day="${week}"]`).tap();
    await shiftCard(page, first).tap();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: "Move shift…", exact: true }).tap();
    await sheet.getByLabel("Day", { exact: true }).fill(destination);
    await sheet.getByRole("button", { name: "Move shift", exact: true }).tap();
    const moved = await pending.saved;
    assert.equal(moved.status, 200);
    assert.equal(moved.body.shift.day, destination);
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    const picker = page.getByLabel("Choose a week by date");
    await picker.fill(nextWeek);
    await page.locator(`button[data-move-day="${nextWeek}"]`).tap();
    await shiftCard(page, second).tap();
    await noteField(sheet).fill("Stay in this week");
    pending.release();
    await page.locator("#toast", { hasText: "Shift moved" }).waitFor();
    assert.equal(await noteField(sheet).inputValue(), "Stay in this week");
    assert.equal(await picker.inputValue(), nextWeek);
  } finally { pending.release(); }
});

test("a late duplicate leaves the next draft and its keyboard focus in place", { timeout: 60000 }, async t => {
  const week = "2036-04-07";
  const first = await addShift(week, "08:00", "12:00"), second = await addShift(week, "13:00", "17:00");
  const page = await openPage(t, 1440);
  const pending = await holdWrite(page, "/api/rota/shifts", "POST");
  try {
    await page.goto(srv.base + "/rota/#week/" + week);
    await shiftCard(page, first).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: "Duplicate", exact: true }).click();
    const duplicated = await pending.saved;
    assert.equal(duplicated.status, 200);
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    await shiftCard(page, second).click();
    const note = noteField(sheet);
    await note.fill("Keep the second shift open");
    pending.release();
    await page.locator("#toast", { hasText: "Duplicated as an open shift" }).waitFor();
    assert.equal(await note.inputValue(), "Keep the second shift open");
    assert.ok(await note.evaluate(node => node === document.activeElement));
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    await shiftCard(page, duplicated.body.shift).waitFor();
  } finally { pending.release(); }
});

test("a late Day amendment redraws the timeline after the next shift editor closes", { timeout: 60000 }, async t => {
  const day = addDays(leaveDay, -15);
  const first = await addShift(day, "08:00", "12:00");
  await addShift(day, "13:00", "17:00");
  const page = await openPage(t, 390);
  const pending = await holdWrite(page, `/api/rota/shifts/${first.id}/actual`, "PUT");
  try {
    await page.goto(srv.base + "/rota/#day/cafe/" + day);
    const row = page.locator(".amrow").first();
    await row.getByRole("slider", { name: "Alex finished at", exact: true }).evaluate(slider => {
      slider.value = "660";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await row.getByRole("button", { name: "Save", exact: true }).tap();
    assert.equal((await pending.saved).status, 200);
    const timeline = page.getByRole("region", { name: "Shift timeline" });
    await timeline.getByRole("button", { name: "Alex Brown, 13:00–17:00", exact: true }).tap();
    const sheet = page.getByRole("dialog");
    const note = noteField(sheet);
    await note.fill("Keep the next edit");
    pending.release();
    await page.locator("#toast", { hasText: "Alex: 08:00–11:00 saved" }).waitFor();
    assert.equal(await note.inputValue(), "Keep the next edit");
    assert.ok(await note.evaluate(node => node === document.activeElement));
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
    await timeline.getByRole("button", { name: /Alex Brown, 08:00–11:00, amended/ }).waitFor();
  } finally { pending.release(); }
});

for (const [draftTiming, offset] of [["before", -16], ["during", -17]]) {
  test(`refreshing a Day amendment preserves a second inline draft started ${draftTiming} the save`, { timeout: 60000 }, async t => {
    const day = addDays(leaveDay, offset);
    const first = await addShift(day, "08:00", "12:00"), second = await addShift(day, "13:00", "17:00");
    const page = await openPage(t, 390);
    const pending = await holdWrite(page, `/api/rota/shifts/${first.id}/actual`, "PUT");
    try {
      await page.goto(srv.base + "/rota/#day/cafe/" + day);
      const row = shift => page.locator(".amrow").filter({ has: page.locator(`#am_${shift.id}_e`) });
      const setFinish = (shift, minutes) => row(shift).getByRole("slider", { name: "Alex finished at", exact: true }).evaluate((slider, value) => {
        slider.value = value;
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      }, minutes);
      const otherReason = row(second).getByRole("textbox", { name: /Other reason Alex/ });
      const draftSecond = async () => {
        await setFinish(second, "960");
        await row(second).getByRole("combobox").selectOption("other");
        await otherReason.fill("Left for a delivery");
      };

      if (draftTiming === "before") await draftSecond();
      await setFinish(first, "660");
      await row(first).getByRole("button", { name: "Save", exact: true }).tap();
      assert.equal((await pending.saved).status, 200);
      if (draftTiming === "during") await draftSecond();
      await otherReason.focus();
      pending.release();
      const timeline = page.getByRole("region", { name: "Shift timeline" });
      await timeline.getByRole("button", { name: /Alex Brown, 08:00–11:00, amended/ }).waitFor();
      assert.equal(await row(second).getByRole("slider", { name: "Alex finished at", exact: true }).inputValue(), "960");
      assert.equal(await otherReason.inputValue(), "Left for a delivery");
      assert.ok(await otherReason.evaluate(node => node === document.activeElement));

      const written = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith(`/api/rota/shifts/${second.id}/actual`));
      await row(second).getByRole("button", { name: "Save", exact: true }).tap();
      const response = await written;
      assert.equal(response.request().postDataJSON().ifUpdatedAt, second.updatedAt);
      assert.equal((await response.json()).shift.adjustNote, "Left for a delivery");
      await timeline.getByRole("button", { name: /Alex Brown, 13:00–16:00, amended/ }).waitFor();
    } finally { pending.release(); }
  });
}

test("mobile By person shows open shifts for the selected day and opens their editor", { timeout: 60000 }, async t => {
  const week = "2036-04-14", tuesday = addDays(week, 1);
  const mondayOpen = await addShift(week, "08:00", "12:00", null), tuesdayOpen = await addShift(tuesday, "13:00", "17:00", null);
  const page = await openPage(t, 390);
  await page.goto(srv.base + "/rota/#week/" + week);
  await page.locator(`button[data-move-day="${week}"]`).tap();
  await shiftCard(page, mondayOpen).waitFor();
  await page.getByRole("button", { name: "By person", exact: true }).tap();
  const open = page.getByRole("region", { name: "Open shifts", exact: true });
  await shiftCard(open, mondayOpen).waitFor();
  assert.equal(await shiftCard(open, tuesdayOpen).count(), 0);
  await page.locator(`button[data-move-day="${tuesday}"]`).tap();
  assert.equal(await shiftCard(open, mondayOpen).count(), 0);
  await shiftCard(open, tuesdayOpen).tap();
  await page.getByRole("dialog", { name: "Open shift", exact: true }).waitFor();
});

test("staff can tap Review request and Check request after temporary service failures", { timeout: 60000 }, async t => {
  const page = await openPage(t, 390, staff);
  await page.goto(srv.base + "/rota/#leave");
  await page.getByRole("button", { name: "Request leave", exact: true }).tap();
  const sheet = page.getByRole("dialog", { name: "Request leave", exact: true });
  await sheet.getByLabel("First day", { exact: true }).fill(leaveDay);
  await sheet.getByLabel("Last day", { exact: true }).fill(leaveDay);
  await sheet.locator("#leave_reason").fill("Keep my original request");
  await page.route("**/api/rota/leave/preview", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const review = sheet.getByRole("button", { name: "Review request", exact: true });
  await review.tap();
  await sheet.getByText("The rota didn't respond. Try again.").waitFor();
  await review.tap();

  const attempts = [];
  let committed;
  await page.route("**/api/rota/leave/requests", async route => {
    if (route.request().method() !== "POST") return route.continue();
    attempts.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (attempts.length > 1) return route.fulfill({ response });
    const body = await response.json();
    committed = body.absence?.id;
    await route.fulfill({ status: 503, json: {} });
  });
  await sheet.getByRole("button", { name: "Submit request", exact: true }).tap();
  const check = sheet.getByRole("button", { name: "Check request", exact: true });
  await check.waitFor();
  assert.ok(committed);
  assert.ok(await sheet.getByLabel("First day", { exact: true }).isDisabled());
  const result = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/rota/leave/requests"));
  await check.tap();
  assert.equal((await (await result).json()).absence.id, committed);
  await sheet.waitFor({ state: "hidden" });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
});
