// Changes after a month's payroll was signed off are carried into the next month (the owner's decision, 22 Dec 2026):
// the signed-off month keeps its CSV as submitted and says where its changes went; the next month lists them as
// adjustments. Payment Hub → Payroll on a phone (light) and an iPad (dark). SHOT_DIR saves screenshots.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

let srv, browser, ADMIN, uid;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
const api = async (method, path, body) => {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", cookie: ADMIN }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const JAN = "2031-01", FEB = "2031-02";

before(async () => {
  srv = await startServer({ writeLimit: 2000, vars: { ROTA_HOST: "", COOKIE_DOMAIN: "" } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Sam Barista", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  uid = srv.sql("SELECT id FROM users WHERE role='admin'")[0].id;
  srv.sql(`INSERT INTO rota_shifts(id,site,day,start,end,break_mins,job,user_id,note,updated_at,updated_by) VALUES
    ('carry-shift','cafe','${JAN}-21','08:00','16:00',30,'','${uid}','',${Date.now()},'${uid}')`);
  const review = await api("GET", `/api/rota/hours?month=${JAN}`);
  const signed = await api("POST", "/api/rota/hours/sign-off", { period: JAN, version: review.body.signoff.version, acknowledgeWarnings: true });
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  // Reported sick after January was signed off: the shift was paid as scheduled.
  srv.sql(`UPDATE rota_shifts SET actual_start='08:00', actual_end='08:00', actual_break=0, adjust_note='Off sick (self-certified)' WHERE id='carry-shift';
    INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,created_at,kind,from_time,to_time) VALUES
    ('carry-sick','${uid}','${JAN}-21','${JAN}-21','','approved',${Date.now()},'sick',NULL,NULL)`);
  const feb = await api("GET", `/api/rota/hours?month=${FEB}`);
  assert.equal(feb.body.adjustments.length, 1, JSON.stringify(feb.body.adjustments));
});
after(async () => { await browser?.close(); await srv?.stop(); });

for (const [label, viewport, scheme] of [["phone", { width: 393, height: 852 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]]) test(`late changes carried into the next month on a ${label} (${scheme})`, { timeout: 60000 }, async () => {
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024, acceptDownloads: true });
  const [name, value] = ADMIN.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(srv.base + `/admin#payment-hub/reconciliation?tool=payroll&mode=month&period=${JAN}`);
    const review = page.locator("#paymentHubPayroll");
    await review.getByText("Changed after sign-off: carried into February").waitFor();
    assert.match(await review.innerText(), /The signed-off figures stay as submitted/);
    assert.equal(await page.getByRole("button", { name: "Sign off payroll" }).count(), 0, "January isn't signed off again");
    const download = page.getByRole("link", { name: "Download signed-off payroll CSV" });
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    assert.equal(file.suggestedFilename(), `payroll-hours-${JAN}.csv`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `payroll-carry-jan-${label}-${scheme}.png`), fullPage: true });

    await page.goto(srv.base + `/admin#payment-hub/reconciliation?tool=payroll&mode=month&period=${FEB}`);
    const panel = page.getByRole("region", { name: "Adjustments from earlier months" });
    await panel.waitFor();
    assert.match(await panel.innerText(), /Adjustments from January/);
    assert.match(await panel.innerText(), /Sam Barista/);
    assert.match(await panel.innerText(), /January: off sick Tue 21 Jan; −7\.5h worked/);
    assert.match(await panel.innerText(), /−7\.5h to pay · \+1 sick day/);
    assert.match(await review.getByRole("row", { name: /Sam Barista/ }).innerText(), /Adjustment from January: −7\.5h, \+1 sick/);
    assert.doesNotMatch(await review.innerText(), /\bnull\b/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `payroll-carry-feb-${label}-${scheme}.png`), fullPage: true });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
