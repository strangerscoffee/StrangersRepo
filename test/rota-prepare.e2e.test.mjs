import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let fixture, browser;
const captures = process.env.ROTA_PREPARE_SCREENSHOTS;
const publishedAssets = process.env.ROTA_PREPARE_VERIFY_PACKAGED === "1";

before(async () => {
  fixture = await startPrepareFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  if (captures) await mkdir(captures, { recursive: true });
});

after(async () => { await browser?.close(); await fixture?.srv.stop(); });

async function openWeek(width, session = fixture.admin, { week = fixture.week, configure } = {}) {
  const phone = width < 1024;
  const viewport = { width, height: phone ? 844 : 900 };
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, reducedMotion: "reduce" });
  const [name, value] = session.split("=");
  await context.addCookies([{ name, value, url: fixture.srv.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  const assets = [];
  page.on("pageerror", error => errors.push(String(error)));
  page.on("console", message => {
    if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text());
  });
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin !== fixture.srv.base) return;
    if (url.pathname.endsWith("/rota/prepare-week.js")) assets.push({ status: response.status(), path: url.pathname });
    if (response.status() >= 500) errors.push(`${response.status()} ${url.pathname}`);
  });
  await configure?.(page);
  await page.goto(new URL("#week/" + week, fixture.url).href);
  await page.locator("body[data-page=week] #page[aria-busy=false]").waitFor();
  return { context, page, errors, assets };
}

async function capture(page, name) {
  if (!captures) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: resolve(captures, name + ".png"), animations: "disabled" });
}

const needsCoverCount = panel => panel.locator("summary").filter({ hasText: /^Needs cover/ }).locator(".prep-count");

async function openReview(page) {
  const trigger = page.getByRole("button", { name: "Prepare week", exact: true });
  await trigger.click();
  const review = page.getByRole("region", { name: "Prepare week" });
  await review.getByText("Needs cover", { exact: true }).waitFor();
  return review;
}

test("staffing figures stay editable and preserve a recorded zero on desktop and phone", { timeout: 90000 }, async () => {
  const absence = await fixture.shift({ site: "cafe", day: addDays(fixture.week, 3), start: "08:00", end: "09:00", userId: fixture.people.alex.id });
  try {
    for (const width of [1440, 390]) {
      let failOnce = true;
      const display = await openWeek(width, fixture.admin, { configure: page =>
        page.route("**/api/rota/week/staffing?*", async route => {
          if (!failOnce) return route.continue();
          failOnce = false;
          await route.fulfill({ status: 503, json: { message: "Test read failure" } });
        }),
      });
      const { page, context } = display;
      try {
        const review = await openReview(page);
        await review.getByText("Sales, staffing and absence cover").click();
        await review.getByRole("button", { name: "Retry staffing plan" }).click();
        const site = review.getByLabel("Staffing plan site");
        await site.selectOption("cafe");
        await review.getByRole("button", { name: "Enter sales figures" }).click();
        await page.getByRole("heading", { name: "Sales and labour inputs" }).waitFor();
        await page.getByLabel("Expected sales (£)", { exact: true }).fill(width === 1440 ? "500" : "0");
        await page.getByLabel("Target sales per paid hour (£)", { exact: true }).fill("50");
        await page.getByRole("button", { name: "Save figures" }).click();
        const first = review.locator(".prep-demand-day").first();
        await first.getByText(width === 1440 ? "£500.00" : "£0.00", { exact: true }).first().waitFor();
        await first.getByText("Sales-based allowance", { exact: true }).waitFor();
        await first.getByText("Entered estimate", { exact: true }).waitFor();
        await review.getByText("Cover for approved absence", { exact: true }).waitFor();
        assert.ok(await review.getByText("Cover for approved absence", { exact: true }).evaluate(heading =>
          Boolean(heading.compareDocumentPosition(document.querySelector(".prep-demand-day")) & Node.DOCUMENT_POSITION_FOLLOWING)));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await capture(page, "staffing-plan-" + width);
        await site.selectOption("roastery");
        await review.getByText("Unavailable", { exact: true }).first().waitFor();
        assert.equal(await review.getByText("Entered estimate", { exact: true }).count(), 0);
        assert.deepEqual(display.errors.filter(error => !error.startsWith("503 ")), []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await fixture.call("DELETE", `rota/shifts/${absence.id}?ifUpdatedAt=${absence.updatedAt}`);
  }
  assert.equal((await fixture.view()).publishedAt, null);
});

test("the packaged week review lets an admin compare cover, keep existing work and add a draft on desktop and phone", async () => {
  const desktop = await openWeek(1440);
  const phone = await openWeek(390);
  try {
    const baseline = await fixture.view();
    const { coverageCount } = await fixture.prepare();
    const review = await openReview(desktop.page);
    const mobileReview = await openReview(phone.page);
    for (const panel of [review, mobileReview]) {
      await panel.getByText(/time off|leave|holiday/i).first().waitFor();
      await panel.getByText("Ready to add", { exact: true }).waitFor();
      await panel.getByText("Already on the rota", { exact: true }).waitFor();
      await panel.getByText("Planned and recorded hours", { exact: true }).waitFor();
      const gaps = panel.locator("summary").filter({ hasText: /^Cover gaps before choosing cover/ });
      assert.equal(await gaps.locator(".prep-count").innerText(), String(coverageCount));
      assert.equal(await needsCoverCount(panel).innerText(), "1");
    }
    if (publishedAssets) for (const display of [desktop, phone]) {
      assert.ok(display.assets.some(asset => asset.status === 200 && /^\/_releases\/[a-f0-9]{20}\/rota\/prepare-week\.js$/.test(asset.path)), JSON.stringify(display.assets));
    }

    await review.getByText("Choose cover", { exact: true }).click();
    const beth = review.getByRole("radio", { name: /Beth Carter/ });
    const jamie = review.getByRole("radio", { name: /Jamie Singh/ });
    await beth.waitFor();
    await jamie.waitFor();
    const options = review.getByRole("group", { name: /cover/i });
    assert.match(await options.innerText(), /22\s*h.*30\s*h[\s\S]*6\s*h\s+overtime/i);
    assert.match(await options.innerText(), /5\.5\s*h.*13\.5\s*h/);
    assert.equal(await beth.isChecked(), false);
    assert.equal(await jamie.isChecked(), false);
    await beth.check();
    assert.equal(await needsCoverCount(review).innerText(), "0 of 1");
    const [rail, board] = await Promise.all([review.boundingBox(), desktop.page.locator(".prep-board").boundingBox()]);
    assert.ok(board.x + board.width <= rail.x, "desktop keeps the live week visible beside the preparation review");
    const addButtons = desktop.page.locator(".prep-board .sgrid .cover .gadd");
    assert.ok(await addButtons.count() > 0, "the weekly planner has Add shift buttons");
    assert.ok(await addButtons.evaluateAll(buttons => buttons.every(button => {
      const bounds = button.getBoundingClientRect();
      const cell = button.closest(".gcell").getBoundingClientRect();
      return bounds.right <= cell.right + 1;
    })), "Add shift stays in its own cell beside the Prepare week rail");
    await capture(desktop.page, "prepare-week-desktop");
    await review.getByText("Change cover", { exact: true }).click();
    const signals = review.getByText("Planned and recorded hours", { exact: true });
    await signals.click();
    const overrun = review.getByText(/Ran over on 3 of 4 observed dates/);
    await overrun.waitFor();
    if (captures) await overrun.evaluate(row => row.scrollIntoView({ block: "center" }));
    await capture(desktop.page, "recorded-hours-desktop");
    await signals.click();

    await mobileReview.getByText("Choose cover", { exact: true }).tap();
    const mobileJamie = mobileReview.getByRole("radio", { name: /Jamie Singh/ });
    await mobileJamie.check();
    assert.equal(await mobileJamie.isChecked(), true);
    assert.equal(await needsCoverCount(mobileReview).innerText(), "0 of 1");
    assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await capture(phone.page, "choose-cover-phone");
    await mobileReview.getByRole("button", { name: "Add to draft" }).evaluate(button => button.scrollIntoView({ block: "center" }));
    await capture(phone.page, "add-to-draft-phone");
    assert.deepEqual((await fixture.view()).shifts, baseline.shifts);

    const routines = review.getByRole("button", { name: "Routines", exact: true });
    await routines.click();
    const routineSheet = desktop.page.getByRole("dialog", { name: "Routines" });
    await routineSheet.getByText(/5 of 6 comparable published weeks/).waitFor();
    await routineSheet.getByText(/no unpaid break/i).first().waitFor();
    assert.doesNotMatch(await routineSheet.innerText(), /^null$|^\[object [^\]]+\]$/m);
    await capture(desktop.page, "routines-desktop");
    await desktop.page.keyboard.press("Escape");
    await routineSheet.waitFor({ state: "hidden" });
    assert.equal(await routines.evaluate(button => button === document.activeElement), true);

    const applied = phone.page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/rota/week/prepare");
    await mobileReview.getByRole("button", { name: /Add to draft/ }).tap();
    const response = await applied;
    assert.ok(response.ok(), await response.text());
    const result = await response.json();
    assert.deepEqual([result.added, result.open], [3, 0]);
    const current = await fixture.view();
    assert.equal(current.published, false);
    assert.equal(current.shifts.length, baseline.shifts.length + 3);
    assert.ok(current.shifts.some(shift => shift.userId === fixture.people.jamie.id && shift.day === current.days[3] && shift.start === "08:00"));
    assert.ok(current.shifts.some(shift => shift.id === fixture.manual.id && shift.start === "09:00"));
    assert.deepEqual((await fixture.view(fixture.people.jamie.session)).shifts, []);
    const stale = desktop.page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/rota/week/prepare");
    await review.getByRole("button", { name: "Add to draft" }).click();
    assert.equal((await stale).status(), 409);
    await review.getByRole("alert").waitFor();
    await review.getByRole("button", { name: "Refresh review" }).click();
    await review.getByText("There are no new shifts to add.", { exact: true }).waitFor();
    assert.equal((await fixture.view()).shifts.length, current.shifts.length);
    await desktop.page.getByRole("button", { name: "Prepare week", exact: true }).click();
    await desktop.page.getByRole("button", { name: "Publish week" }).waitFor();
    await desktop.page.getByRole("button", { name: /08:00 to 16:30, Jamie Singh/ }).waitFor();
    await capture(desktop.page, "draft-week-desktop");
    await desktop.page.getByRole("button", { name: "Publish week" }).click();
    const publish = desktop.page.getByRole("dialog", { name: /Publish the week/ });
    await publish.getByRole("button", { name: "Publish", exact: true }).click();
    await desktop.page.getByRole("button", { name: "Up to date" }).waitFor();
    const staffWeek = await fixture.view(fixture.people.jamie.session);
    assert.equal(staffWeek.published, true);
    assert.ok(staffWeek.shifts.some(shift => shift.day === current.days[3] && shift.start === "08:00"));
    for (const display of [desktop, phone]) assert.deepEqual(display.errors, []);
  } finally {
    await Promise.all([desktop.context.close(), phone.context.close()]);
  }
});

test("an existing assigned shift can be saved as a dated fortnightly routine", async () => {
  const { context, page, errors } = await openWeek(1440);
  try {
    const original = await fixture.view();
    await page.getByRole("button", { name: /09:00 to 16:30, Taylor Brooks/ }).click();
    await page.getByRole("button", { name: "Make a routine", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Routines" });
    const title = dialog.getByRole("heading", { name: "Make a routine" });
    await title.waitFor();
    assert.equal(await title.evaluate(heading => heading === document.activeElement), true);
    await dialog.getByText(/Taylor Brooks.*Cafe/).waitFor();
    await dialog.getByText(/30 min unpaid break/).waitFor();
    const start = addDays(fixture.week, 28);
    const end = addDays(start, 14);
    await dialog.getByLabel("Repeats").selectOption("2");
    await dialog.getByLabel("Start date").fill(start);
    await dialog.getByLabel("End date (optional)").fill(end);
    await dialog.getByRole("button", { name: "Save routine" }).click();
    await dialog.getByText("Routine saved.", { exact: true }).waitFor();
    const { routines } = await fixture.call("GET", "rota/routines?week=" + fixture.week);
    const saved = routines.find(routine => routine.sourceShiftId === fixture.manual.id);
    assert.deepEqual([saved.startsOn, saved.repeatEvery, saved.endsOn, saved.start], [start, 2, end, "09:00"]);
    const savedRoutines = dialog.getByRole("heading", { name: "Saved routines", exact: true }).locator("..");
    const card = savedRoutines.getByRole("listitem")
      .filter({ hasText: "Taylor Brooks · Cafe" }).filter({ hasText: "Monday · 09:00–16:30" });
    await card.getByText(/30 min unpaid break/).waitFor();
    await card.getByRole("button", { name: "Pause", exact: true }).click();
    await dialog.getByText("Routine paused.", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: /09:00 to 16:30, Taylor Brooks/ }).click();
    await page.getByRole("button", { name: "Make a routine", exact: true }).click();
    await dialog.getByLabel("Repeats").selectOption("2");
    await dialog.getByLabel("Start date").fill(start);
    await dialog.getByLabel("End date (optional)").fill(end);
    await dialog.getByRole("button", { name: "Save routine" }).click();
    await dialog.getByText("This routine is saved and paused.", { exact: true }).waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await card.getByRole("button", { name: "Enable", exact: true }).count(), 1);
    assert.deepEqual((await fixture.view()).shifts, original.shifts);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("cover choices agree with London rest and use the preview's contract when choices stack", async () => {
  const { nora, taylor } = fixture.people;
  const year = Number(fixture.week.slice(0, 4)) + 1;
  for (const { month, end, start, permitted } of [
    { month: "03", end: "13:45", start: "00:45", permitted: true },
    { month: "10", end: "14:00", start: "00:30", permitted: false },
  ]) {
    const last = `${year}-${month}-31`;
    const sunday = addDays(last, -new Date(last + "T12:00:00Z").getUTCDay());
    const saturday = addDays(sunday, -1);
    const week = addDays(sunday, -6);
    for (const template of [
      { day: saturday, start: "09:00", end },
      { day: sunday, start, end: "04:45" },
    ]) {
      const source = await fixture.shift({ ...template, day: addDays(template.day, -7), site: "office", userId: taylor.id });
      await fixture.call("POST", "rota/routines", { sourceShiftId: source.id, startsOn: week, endsOn: sunday, repeatEvery: 1 });
    }
    await fixture.call("PUT", "rota/people/" + nora.id, { contractMax: 6 });
    let preview = await fixture.prepare(week);
    const office = preview.slots.filter(slot => slot.site === "office");
    assert.equal(office.length, 2);
    for (const slot of office) {
      assert.equal(slot.kind, "open");
      const noraCover = slot.candidates.find(candidate => candidate.userId === nora.id);
      assert.deepEqual([noraCover.contractMax, noraCover.overtimeIfGiven], [6, 0]);
    }
    if (!permitted) {
      await fixture.call("PUT", "rota/people/" + nora.id, { contractMax: 7 });
      const refreshed = await fixture.prepare(week);
      assert.notEqual(refreshed.token, preview.token);
      assert.equal(refreshed.slots.filter(slot => slot.site === "office")
        .every(slot => slot.candidates.some(candidate => candidate.userId === nora.id && candidate.overtimeIfGiven === 0)), true);
      preview = refreshed;
    }
    const weekBoard = url => url.pathname === "/api/rota/week" && url.searchParams.get("start") === week;
    // Prepare the one altered response before navigation. A nested route.fetch()
    // would hold the first render open while the fixture was serving the page.
    const initialBoard = await fixture.call("GET", "rota/week?start=" + week);
    initialBoard.people.find(person => person.id === nora.id).contractMax = 100;
    let renderedBoard;
    const { page, context, errors } = await openWeek(1440, fixture.admin, {
      week,
      configure: async page => {
        await page.route(weekBoard, route => route.fulfill({ json: initialBoard }), { times: 1 });
        renderedBoard = page.waitForResponse(response => weekBoard(new URL(response.url())));
      },
    });
    try {
      const board = await (await renderedBoard).json();
      assert.equal(board.people.find(person => person.id === nora.id).contractMax, 100);
      const review = await openReview(page);
      const picker = time => review.locator(".prep-rows > li")
        .filter({ hasText: time }).locator(".prep-cover");
      const saturdayCover = picker("09:00–" + end);
      const sundayCover = picker(start + "–04:45");
      await saturdayCover.getByText("Choose cover", { exact: true }).click();
      await sundayCover.getByText("Choose cover", { exact: true }).click();
      await saturdayCover.getByRole("radio", { name: /Nora Reed/ }).check();
      const noraSunday = sundayCover.getByRole("radio", { name: /Nora Reed/ });
      const assignments = Object.fromEntries(office.map(slot => [slot.key, nora.id]));
      if (permitted) {
        assert.equal(await noraSunday.isEnabled(), true);
        await sundayCover.getByText("4.75h → 8.75h this week · 2.75h overtime · Usual site", { exact: true }).waitFor();
        await noraSunday.check();
        const applied = page.waitForResponse(response => response.request().method() === "POST"
          && new URL(response.url()).pathname === "/api/rota/week/prepare");
        await review.getByRole("button", { name: "Add to draft" }).click();
        const response = await applied;
        assert.ok(response.ok(), await response.text());
        const saved = await fixture.call("GET", "rota/week?start=" + week);
        assert.equal(saved.shifts.filter(shift => shift.site === "office" && shift.userId === nora.id).length, 2);
      } else {
        assert.equal(await noraSunday.isDisabled(), true);
        await sundayCover.getByText("Less than 11h rest between cover choices", { exact: true }).waitFor();
        const response = await fixture.request("POST", "rota/week/prepare", { week, token: preview.token, assignments });
        assert.equal(response.status, 400);
        assert.match(JSON.stringify(response.data), /less than 11 hours between shifts/);
      }
      assert.deepEqual(errors, []);
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  }
});
