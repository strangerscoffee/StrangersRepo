import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let fixture, browser;
const captures = process.env.ROTA_OCCURRENCE_SCREENSHOTS;
before(async () => {
  fixture = await startPrepareFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  if (captures) await mkdir(captures, { recursive: true });
});
after(async () => { await browser?.close(); await fixture?.srv.stop(); });

async function createRecurring(week, day, end) {
  const shift = await fixture.shift({ site: "office", day, start: "16:00", end, userId: fixture.people.nora.id });
  const { routine } = await fixture.call("POST", "rota/routines", {
    sourceShiftId: shift.id, startsOn: week, repeatEvery: 2,
  });
  return { shift, routine };
}

async function openWeek(week, width) {
  const mobile = width < 1024;
  const context = await browser.newContext({ viewport: { width, height: 850 }, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
  const [name, value] = fixture.admin.split("=");
  await context.addCookies([{ name, value, url: fixture.srv.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  await page.goto(fixture.srv.base + "/rota/#week/" + week);
  await page.locator("body[data-page=week] #page[aria-busy=false]").waitFor();
  return { context, page, sheet: page.locator("#sheet"), errors };
}

async function capture(page, label) {
  if (captures) await page.screenshot({ path: resolve(captures, label + ".png"), animations: "disabled" });
}

test("desktop drag reviews future scope and Routines opens the saved occurrence", async () => {
  const week = addDays(fixture.week, 35), targetDay = addDays(week, 1);
  const { shift, routine } = await createRecurring(week, week, "17:00");
  const { context, page, sheet, errors } = await openWeek(week, 1440);
  try {
    const card = page.locator(`[data-shift-id="${shift.id}"]`);
    const target = page.locator(`[data-move-site="factory"][data-move-day="${targetDay}"]`);
    const writes = [];
    page.on("request", request => { if (request.method() === "PATCH") writes.push(request.postDataJSON()); });
    await target.scrollIntoViewIfNeeded();
    await card.dragTo(target);
    await sheet.getByRole("heading", { name: "Change recurring shift" }).waitFor();
    await sheet.getByRole("radio", { name: "This and future shifts" }).check();
    await sheet.getByText(/Repeats every two weeks.*Factory/).waitFor();
    await capture(page, "routine-future-move-desktop");
    assert.equal(writes.length, 0);
    await sheet.getByRole("button", { name: "Move shift", exact: true }).click();
    await target.locator(`[data-shift-id="${shift.id}"]`).waitFor();
    assert.equal(writes[0].routineScope, "future");
    const following = addDays(week, 14);
    const review = await fixture.prepare(following);
    assert.ok(review.slots.some(row => row.key.startsWith(routine.id + ":") && row.site === "factory" && row.day === addDays(targetDay, 14)));

    await page.getByRole("button", { name: "Prepare week", exact: true }).click();
    await page.getByRole("button", { name: "Routines", exact: true }).click();
    await sheet.getByRole("button", { name: "Open shift this week" }).click();
    await sheet.getByRole("heading", { name: "Nora's shift" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("phone selects a single skip and Prepare week explains the retained exception", async () => {
  const week = addDays(fixture.week, 56);
  const { shift } = await createRecurring(week, week, "18:00");
  const { context, page, sheet, errors } = await openWeek(week, 390);
  try {
    await page.locator(`.wday[data-move-day="${week}"]`).tap();
    await page.locator(`[data-shift-id="${shift.id}"]`).tap();
    await sheet.getByRole("button", { name: "Skip shift…" }).click();
    await sheet.getByRole("heading", { name: "Skip recurring shift" }).waitFor();
    assert.equal(await sheet.getByRole("radio", { name: "This shift only" }).isChecked(), true);
    assert.equal(await sheet.getByRole("radio", { name: "This and future shifts" }).isEnabled(), true);
    await sheet.getByText("Prepare week will keep this occurrence off the rota.").waitFor();
    await capture(page, "routine-one-off-skip-phone");
    await sheet.getByRole("button", { name: "Skip shift", exact: true }).click();
    await page.getByText("Shift skipped", { exact: true }).waitFor();
    assert.equal(await page.locator(`[data-shift-id="${shift.id}"]`).count(), 0);
    await page.getByRole("button", { name: "Prepare week", exact: true }).click();
    const review = page.getByRole("region", { name: "Prepare week" });
    await review.locator("summary").filter({ hasText: /Closed or skipped/ }).click();
    await review.getByText("This occurrence was skipped and will stay off the rota").waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const width of [390, 1440]) {
  test(`future edit at ${width}px shows dated conflicts on a refreshed review before confirmation`, async () => {
    const week = addDays(fixture.week, width === 390 ? 84 : 112), following = addDays(week, 14);
    const userId = fixture.people.nora.id;
    const shift = await fixture.shift({ site: "office", day: week, start: "08:00", end: "09:00", userId });
    await fixture.call("POST", "rota/routines", { sourceShiftId: shift.id, startsOn: week, repeatEvery: 2, endsOn: following });
    const plan = await fixture.prepare(following);
    await fixture.call("POST", "rota/week/prepare", { week: following, token: plan.token });
    const { context, page, sheet, errors } = await openWeek(week, width);
    try {
      if (width === 390) await page.locator(`.wday[data-move-day="${week}"]`).tap();
      await page.locator(`[data-shift-id="${shift.id}"]`).click();
      await sheet.locator("#f_end").fill("13:00");
      await sheet.locator("#f_start").fill("10:00");
      await sheet.getByRole("button", { name: "Save changes", exact: true }).click();
      await sheet.getByRole("radio", { name: "This and future shifts" }).check();
      await sheet.getByText(/1 other saved draft shift will be updated/).waitFor();
      const oldConfirm = sheet.getByRole("button", { name: "Save changes", exact: true });
      assert.equal(await oldConfirm.isEnabled(), true);

      await fixture.shift({ site: "factory", day: following, start: "11:00", end: "12:00", userId });
      await fixture.call("POST", "rota/leave/requests", { userId, kind: "unpaid", approved: true, from: following, to: following,
        portion: 0.5, fromTime: "12:00", toTime: "12:30", requestKey: `series-preview-leave-${width}` });
      await oldConfirm.click();
      await sheet.getByRole("alert").filter({ hasText: /rota changed/i }).waitFor();
      assert.equal(await oldConfirm.isEnabled(), false);
      await sheet.getByRole("button", { name: "Refresh review" }).click();
      await sheet.getByRole("heading", { name: "Conflicts after saving" }).waitFor();
      const dated = sheet.getByRole("listitem").filter({ has: page.locator(`time[datetime="${following}"]`) });
      await dated.getByText("Overlaps approved time off").waitFor();
      await dated.getByText("Overlaps another shift at Factory, 11:00–12:00").waitFor();
      await capture(page, `routine-future-conflicts-${width}`);
      await sheet.getByRole("button", { name: "Save with conflicts", exact: true }).click();
      await page.getByText("Shift saved", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
