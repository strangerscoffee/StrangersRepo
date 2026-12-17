// Admin → Backups & exports → review, sign off and download payroll for a month or week,
// on a phone and an iPad in light and dark. Run with `npm run test:e2e`; SHOT_DIR saves screenshots.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

let srv, browser, ADMIN;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
const londonToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

before(async () => {
  srv = await startServer({ writeLimit: 2000, vars: { ROTA_HOST: "", COOKIE_DOMAIN: "" } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function signAndDownload(page) {
  const sign = page.getByRole("button", { name: "Sign off payroll" });
  const download = page.getByRole("link", { name: "Download payroll CSV" });
  await sign.or(download).waitFor();
  if (await sign.isVisible()) {
    assert.equal(await download.count(), 0);
    const acknowledgement = page.getByRole("checkbox", { name: /I reviewed the warnings/ });
    if (await acknowledgement.count()) {
      assert.equal(await sign.isEnabled(), false);
      await acknowledgement.check();
    }
    await sign.click();
  }
  await download.waitFor();
  const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
  return file;
}

for (const [label, viewport, scheme] of [["phone", { width: 393, height: 852 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]]) test(`payroll export by month or week on a ${label} (${scheme})`, { timeout: 60000 }, async () => {
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024, acceptDownloads: true });
  const [name, value] = ADMIN.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(srv.base + "/admin#data");
    await page.getByRole("link", { name: "Payroll review and CSV" }).click();
    await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=payroll");
    const month = page.locator("#hoursMonth");
    await month.waitFor();
    assert.equal(await page.locator('.ps-tabs [aria-current="page"]').innerText(), "Payroll");
    assert.equal(await page.locator('.ph-mast-sync').count(), 0);
    assert.equal(await page.locator("#hoursWeekPick").isHidden(), true, "Month is the default");
    const today = londonToday(), thisMonth = today.slice(0, 7);
    const last = new Date(Date.UTC(Number(thisMonth.slice(0, 4)), Number(thisMonth.slice(5)) - 2, 1)).toISOString().slice(0, 7);
    assert.equal(await month.inputValue(), Number(today.slice(8)) <= 10 ? last : thisMonth);
    await month.selectOption(last);
    const uid = srv.sql("SELECT id FROM users WHERE role='admin'")[0].id;
    srv.sql(`INSERT OR IGNORE INTO rota_shifts(id,site,day,start,end,break_mins,job,user_id,note,updated_at,updated_by) VALUES
      ('payroll-privacy-review','cafe','${last}-08','08:00','18:00',0,'','${uid}','',${Date.now()},'${uid}')`);
    await page.locator("#hoursMonth").scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `payroll-${label}-${scheme}.png`) });
    await page.locator('[data-act="hours"]').click();
    await page.waitForURL(url => url.hash === `#payment-hub/reconciliation?tool=payroll&mode=month&period=${last}`);
    const review = page.locator("#paymentHubPayroll");
    const privacy = page.locator('[data-act="wh-privacy"]');
    const row = review.getByRole("row", { name: /Will Owner/ });
    await row.waitFor();
    assert.match(await review.ariaSnapshot(), /Will Owner|10h/);
    await privacy.click();
    await page.getByText("Employee names and hours are hidden on this screen.").waitFor();
    assert.equal(await row.isVisible(), false);
    assert.doesNotMatch(await review.ariaSnapshot(), /Will Owner|10h/);
    await page.reload();
    await review.getByRole("button", { name: "Sign off payroll" })
      .or(review.getByRole("link", { name: "Download payroll CSV" })).waitFor();
    assert.doesNotMatch(await review.ariaSnapshot(), /Will Owner|10h/);
    await privacy.click();
    await row.waitFor();
    let d = await signAndDownload(page);
    assert.equal(d.suggestedFilename(), `payroll-hours-${last}.csv`);
    await privacy.click();
    await review.getByRole("link", { name:"Download payroll CSV" }).waitFor();
    assert.doesNotMatch(await review.ariaSnapshot(), /Will Owner|10h/);
    await privacy.click();
    // Week.
    await page.goto(srv.base + "/admin#payment-hub/reconciliation?tool=payroll");
    await page.locator('[data-act="hours-mode"][data-id="week"]').click();
    assert.equal(await page.locator("#hoursMonthPick").isHidden(), true);
    await page.locator("#hoursWeek").waitFor();
    assert.match(await page.locator("#hoursHint").innerText(), /for a week/);
    await page.locator("#hoursWeek").selectOption({index:2});
    const week = await page.locator("#hoursWeek").inputValue();
    await page.locator('[data-act="hours"]').click();
    await page.waitForURL(url => url.hash === `#payment-hub/reconciliation?tool=payroll&mode=week&period=${week}`);
    d = await signAndDownload(page);
    assert.equal(d.suggestedFilename(), `payroll-hours-week-of-${week}.csv`);
    await page.getByRole("link", { name: "Weekly rota hours" }).click();
    await page.waitForURL(url => url.hash === "#schedule/hours/week/" + week);
    const roster = page.frameLocator("#psPlannerFrame").getByRole("link", { name: "Download rota hours CSV" });
    await roster.waitFor();
    assert.equal(await roster.getAttribute("href"), "/api/rota/hours?start=" + week + "&format=csv");
    await page.frameLocator("#psPlannerFrame").getByRole("link", { name: "Review this week for payroll" }).click();
    await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=payroll&mode=week&period=" + week);
    await page.locator("#paymentHubPayroll").waitFor();
    assert.equal(await page.locator("#hoursWeek").inputValue(), week);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

for (const [label, viewport] of [["phone", { width: 393, height: 852 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`monthly payroll marks an unproved overtime split on ${label}`, { timeout: 60000 }, async () => {
    const uid = srv.sql("SELECT id FROM users WHERE role='admin'")[0].id;
    const at = Date.now();
    // One disposable older shift from before the earliest dated contract.
    srv.sql(`INSERT OR IGNORE INTO rota_shifts(id,site,day,start,end,break_mins,job,user_id,note,updated_at,updated_by) VALUES
      ('payroll-overtime-review','cafe','2024-05-08','08:00','18:00',0,'','${uid}','',${at},'${uid}')`);
    const ctx = await browser.newContext({ viewport, isMobile: label === "phone", hasTouch: label === "phone" });
    const [name, value] = ADMIN.split("=");
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage();
    try {
      await page.goto(srv.base + "/rota/#hours");
      await page.locator(".hmode").getByRole("button", { name: "Month", exact: true }).click();
      const period = page.getByLabel("Choose a month by date");
      await period.waitFor({ state: "attached" });
      await period.evaluate((input) => {
        input.value = "2024-05-01";
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const review = page.getByText("Basic and overtime hours to check");
      await review.waitFor();
      await page.getByText("1 shift without recorded hours", { exact: true }).first().waitFor();
      const row = page.getByRole("row", { name: /Will Owner/ });
      assert.match(await row.innerText(), /Provisional overtime · week of 6 May \(no dated maximum\)/);
      assert.equal(await row.locator(".payroll-work strong").first().innerText(), "10");
      for (const name of ["Hours", "Overtime"]) {
        assert.equal(await page.getByRole("columnheader", { name, exact: true }).evaluate((heading) => {
          const range = document.createRange();
          range.selectNodeContents(heading);
          return range.getClientRects().length;
        }), 1, `${name} stays on one line with the review note`);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `overtime-review-${label}.png`), fullPage: true });
    } finally { await ctx.close(); }
  });
}
