import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { reviewedWeekWrite } from "./harness.mjs";
import { addDays, startPrepareFixture } from "./rota-prepare-fixture.mjs";

let fixture, browser;
const captures = process.env.ROTA_FORTNIGHT_SCREENSHOTS;
const packaged = process.env.ROTA_FORTNIGHT_VERIFY_PACKAGED === "1";

before(async () => {
  fixture = await startPrepareFixture();
  const following = addDays(fixture.week, 7);
  await reviewedWeekWrite(fixture.call, "rota/week/publish", { week: following });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  if (captures) await mkdir(captures, { recursive: true });
});

after(async () => { await browser?.close(); await fixture?.srv.stop(); });

async function openWeek(width, configure) {
  const phone = width < 760;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, isMobile: phone, hasTouch: phone, reducedMotion: "reduce" });
  const [name, value] = fixture.admin.split("=");
  await context.addCookies([{ name, value, url: fixture.srv.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [], assets = [], writes = [];
  page.on("pageerror", error => errors.push(String(error)));
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    if (path.endsWith("/rota/fortnight.js")) assets.push([path, response.status()]);
    if (path.startsWith("/api/rota/") && response.request().method() !== "GET") writes.push(path);
  });
  await configure?.(page);
  await page.goto(fixture.url);
  await page.getByRole("link", { name: "Plan two weeks" }).waitFor();
  return { context, page, errors, assets, writes };
}

async function capture(page, name) {
  if (!captures) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: resolve(captures, name + ".png"), animations: "disabled" });
}

test("the Week view exposes both weeks, approved leave and precise cover links on desktop and phone", async () => {
  const desktop = await openWeek(1440);
  const phone = await openWeek(390);
  try {
    const desktopEntry = desktop.page.getByRole("link", { name: "Plan two weeks" });
    await desktopEntry.focus();
    await desktop.page.keyboard.press("Enter");
    await phone.page.getByRole("link", { name: "Plan two weeks" }).tap();
    for (const display of [desktop, phone]) {
      const { page } = display;
      const plan = page.getByRole("region", { name: "Two-week plan" });
      await plan.getByRole("heading", { name: "Earliest cover gaps" }).waitFor();
      const status = plan.getByRole("region", { name: "Publication status" });
      assert.equal(await status.getByRole("link", { name: /^Unpublished/ }).count(), 1);
      assert.equal(await status.getByRole("link", { name: /^Published/ }).count(), 1);
      await plan.getByText("Alex Morgan", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      assert.equal(new URL(page.url()).hash, `#week/${fixture.week}/fortnight`);
      if (packaged) assert.ok(display.assets.some(([path, status]) => status === 200 && /^\/_releases\/[a-f0-9]{20}\/rota\/fortnight\.js$/.test(path)));
    }
    await capture(desktop.page, "fortnight-desktop");
    await capture(phone.page, "fortnight-phone");

    const gap = desktop.page.getByRole("link", { name: /^Cafe, .*08:00 to 09:00/ }).first();
    await gap.focus();
    await desktop.page.keyboard.press("Enter");
    const selectedGap = desktop.page.locator(".linked-cover");
    await selectedGap.getByText("Cover gap", { exact: true }).waitFor();
    assert.match(await selectedGap.innerText(), /Cafe.*08:00–09:00/);
    assert.equal(new URL(desktop.page.url()).hash, `#day/cafe/${fixture.week}/08:00-09:00/${fixture.week}`);
    assert.equal(await selectedGap.evaluate(gap => new Promise(resolve => requestAnimationFrame(() => resolve(gap === document.activeElement)))), true);
    await capture(desktop.page, "fortnight-cover-gap-desktop");
    await selectedGap.getByRole("button", { name: "Add a shift then" }).click();
    const editor = desktop.page.getByRole("dialog");
    await editor.getByLabel("Starts", { exact: true }).waitFor();
    assert.equal(await editor.getByLabel("Starts", { exact: true }).inputValue(), "08:00");
    assert.equal(await editor.getByLabel("Ends", { exact: true }).inputValue(), "09:00");
    await desktop.page.keyboard.press("Escape");
    await desktop.page.getByRole("button", { name: "Two-week plan" }).click();
    await desktop.page.getByRole("heading", { name: "Two-week plan" }).waitFor();
    assert.equal(new URL(desktop.page.url()).hash, `#week/${fixture.week}/fortnight`);

    await phone.page.getByRole("button", { name: "Next week", exact: true }).tap();
    await phone.page.getByText("No upcoming approved leave in these two weeks.").waitFor();
    const following = addDays(fixture.week, 7);
    assert.equal(new URL(phone.page.url()).hash, `#week/${following}/fortnight`);
    const laterGap = phone.page.getByRole("link", { name: /^Cafe, .*08:00 to 16:30/ }).first();
    await laterGap.tap();
    await phone.page.locator(".linked-cover").getByText("Cover gap", { exact: true }).waitFor();
    assert.equal(new URL(phone.page.url()).hash, `#day/cafe/${following}/08:00-16:30/${following}`);
    await capture(phone.page, "fortnight-cover-gap-phone");
    assert.deepEqual([...desktop.errors, ...phone.errors, ...phone.writes, ...desktop.writes], []);
  } finally {
    await Promise.all([desktop.context.close(), phone.context.close()]);
  }
});

test("an unavailable summary can retry and a stale gap still opens its day", async () => {
  let reads = 0;
  const { context, page } = await openWeek(390, async page => {
    await page.route("**/api/rota/week/fortnight?*", async route => {
      if (++reads === 1) await route.abort("failed");
      else await route.continue();
    });
  });
  try {
    await page.getByRole("link", { name: "Plan two weeks" }).tap();
    const unavailable = page.getByRole("region", { name: "Two-week plan" }).getByRole("alert");
    await unavailable.getByText(/couldn’t load/i).waitFor();
    assert.equal(await page.locator("body").evaluate(body => body.classList.contains("offline")), false);
    await page.getByRole("button", { name: "Try again" }).tap();
    await page.getByRole("heading", { name: "Earliest cover gaps" }).waitFor();
    assert.equal(reads, 2);
    const day = new URL(`#day/cafe/${fixture.week}/09:00-09:30/${fixture.week}`, fixture.url).href;
    await page.goto(day);
    await page.getByText("The cover gap at 09:00–09:30 has changed. See the latest rota below.").waitFor();
    await page.getByRole("region", { name: "Shift timeline" }).waitFor();
    await page.getByRole("button", { name: "Two-week plan" }).tap();
    await page.getByRole("heading", { name: "Earliest cover gaps" }).waitFor();
    await page.locator("#backBtn").tap();
    await page.getByRole("link", { name: "Plan two weeks" }).waitFor();
  } finally {
    await context.close();
  }
});
