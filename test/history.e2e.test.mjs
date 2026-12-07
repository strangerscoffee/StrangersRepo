// What the diary loads (docs/runtime-api.md, "Live updates"): when it opens, only the latest days, weeks, deliveries
// and Prove it records; older ones the first time a screen needs them. And a change from another device reaches an
// open page as just that change, not the whole list again. Run with `npm run test:e2e` (needs Playwright).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let srv, browser, ADMIN;
const iso = (d) => d.toISOString().slice(0, 10);
const fixtureNow = Date.now();
const daysAgo = (n) => iso(new Date(fixtureNow - n * 864e5));
const readingAgo = (n, v = 3) => ({ v, by: "web:Will Owner", at: fixtureNow - n * 864e5 });
async function set(path, data) {
  const r = await fetch(srv.base + "/api/db/set", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path, data }) });
  assert.ok(r.ok, await r.text());
}
before(async () => {
  srv = await startServer({ writeLimit: 2000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
  await set("settings/main", { units: [{ id: "u1", name: "Fridge 1", kind: "fridge" }], opening: [{ id: "o1", t: "Hands washed" }], closing: [], weekly: [], closedDays: [], info: {}, startDate: "2020-01-01", startSet: true });
  // A reading every few days for most of a year.
  for (let n = 1; n <= 300; n += 2) await set(`days/${daysAgo(n)}`, { date: daysAgo(n), temps: { u1: { am: readingAgo(n) } } });
  await set(`days/${daysAgo(298)}`, { date: daysAgo(298), temps: { u1: { am: readingAgo(298, 7.5) } } });
});
after(async () => { await browser?.close(); await srv?.stop(); });

test("the diary opens with recent history, loads the rest when needed, and gets changes as changes", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const [name, value] = ADMIN.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const polls = [];
  page.on("response", async (res) => {
    if (!res.url().endsWith("/api/db/poll")) return;
    try { polls.push({ req: JSON.parse(res.request().postData() || "{}"), res: await res.json() }); } catch {}
  });
  // The largest list of days a poll asked for.
  const daysQuery = (p) => p.req.queries.filter((q) => q.path === "days" && q.orderBy === "date").sort((a, b) => b.limit - a.limit)[0];

  await page.goto(srv.base + "/");
  await page.locator("#openList label", { hasText: "Hands washed" }).waitFor();
  const firstDays = polls.map(daysQuery).find(Boolean);
  assert.ok(firstDays.limit <= 90, `opens with the latest days only (limit ${firstDays.limit})`);
  assert.equal(await page.locator("#tlList .pill", { hasText: "7.5°" }).count(), 0);
  // Every site at a glance is one summary, not each site's own lists; and this site's days are asked for once.
  const qs = polls[0].req.queries;
  assert.equal(qs.filter((q) => q.kind === "summary").length, 1, "one summary");
  assert.deepEqual(qs.filter((q) => /^sites\//.test(q.path || "")).map((q) => q.path), [], "no other site's lists");
  assert.equal(qs.filter((q) => q.path === "days").length, 1, "this site's days once");

  // An audited historical correction from another device arrives as just that change.
  await page.waitForTimeout(6000);
  const before = polls.length;
  await set(`days/${daysAgo(1)}`, { date: daysAgo(1), temps: { u1: { am: { v: 4.5, by: "web:Will Owner", at: Date.now(), amended: true, note: "Corrected probe reading", was: readingAgo(1) } } } });
  let got;
  for (let i = 0; i < 40 && !got; i++) {
    await page.waitForTimeout(250);
    got = polls.slice(before).map((p) => Object.entries(p.res.results || {}).find(([k]) => p.req.queries.find((q) => q.key === k && q.path === "days" && q.orderBy === "date"))).find(Boolean);
  }
  assert.ok(got, "the page heard about the change");
  assert.ok(Array.isArray(got[1].delta), "as a change, not the whole list");
  assert.equal(got[1].delta.length, 1);

  // The temperature log over 12 months loads the older days, including one from ten months ago.
  await page.evaluate(() => show("templog"));
  await page.locator("#tlChips button", { hasText: "Last 12 months" }).click();
  await page.locator("#tlList .pill", { hasText: "Fridge 1: 7.5°" }).waitFor({ timeout: 15000 });
  for (let i = 0; i < 20 && !polls.map(daysQuery).some((q) => q && q.limit > 300); i++) await page.waitForTimeout(250);
  assert.ok(polls.map(daysQuery).some((q) => q && q.limit > 300), "the longer history was asked for: " + JSON.stringify(polls.map(daysQuery).filter(Boolean).map((q) => q.limit)));
  // Yesterday's change shows too (merged into the longer list).
  const corrected = page.locator("#tlList .pill", { hasText: "Fridge 1: 4.5°" }).first();
  await corrected.waitFor();
  assert.match(await corrected.innerText(), /✎/, "the merged reading retains its amendment marker");
  const readingFields = page.locator('#tlList .tlunit input');
  assert.equal(await readingFields.count(), 0, 'collapsed dates should not mount their reading editors');
  const historical = page.locator("#tlList .xrow", { hasText: "Fridge 1: 4.5°" }).first();
  await historical.locator('.xmain').click();
  const temperature = historical.locator('.tlunit input').first();
  await temperature.fill('unreadable');
  await historical.getByRole('button', { name: 'Save changes' }).click();
  assert.equal(await temperature.evaluate(input => input === document.activeElement), true);
  await historical.locator('.xmain').click();
  await historical.locator('.xmain').click();
  assert.equal(await temperature.inputValue(), 'unreadable', 'folding a row preserves work in progress');
  assert.equal(await readingFields.count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("a temperature amendment survives live updates and saves only against the readings it displayed", { timeout: 90000 }, async t => {
  const date = daysAgo(5);
  await set(`days/${date}`, { date, temps: { u1: { am: { v: 4.5, by: "web:Will Owner", at: Date.now(), amended: true, note: "Checked probe", was: readingAgo(5) } } } });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  t.after(() => ctx.close());
  const [name, value] = ADMIN.split('=');
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto(srv.base + '/#templog');
  const historical = page.locator('#tlList .xrow').filter({ has: page.locator('.pill', { hasText: '4.5°' }) }).filter({
    has: page.getByRole('button', { name: await page.evaluate(d => nice(d), date) })
  });
  await historical.locator('.xmain').click();
  const temperature = historical.locator('.tlunit input');
  // Another signed-in device records a reading while the amendment is in progress.
  await temperature.fill('5.1');
  const reason = historical.getByRole('textbox', { name: /Reason for changing/ });
  await reason.fill('Probe calibration');
  await reason.evaluate(field => field.setSelectionRange(3, 7));
  await set(`days/${daysAgo(2)}`, { date: daysAgo(2), temps: { u1: { am: { ...readingAgo(2, 2.7), late: true } } } });
  await page.locator('#tlList .pill', { hasText: 'Fridge 1: 2.7°' }).waitFor();
  assert.equal(await temperature.inputValue(), '5.1', 'a change to another day preserves the amendment');
  assert.equal(await reason.inputValue(), 'Probe calibration');
  assert.deepEqual(await reason.evaluate(field => [field === document.activeElement, field.selectionStart, field.selectionEnd]), [true, 3, 7]);
  const editedDay = page.locator('#tlList .xrow').filter({ has: page.locator(`[id="tl_${date}_u1"]`) });
  const editedField = editedDay.locator('.tlunit input');
  const editedReason = editedDay.getByRole('textbox', { name: /Reason for changing/ });
  await set(`days/${date}`, { date, temps: { u1: { am: { v: 4.7, by: "web:Will Owner", at: Date.now(), amended: true, note: "Checked again", was: readingAgo(5) } } } });
  await editedDay.getByRole('button', { name: 'Reload readings' }).waitFor();
  assert.equal(await editedField.inputValue(), '5.1', 'same-day conflicts preserve what was typed');
  assert.equal(await editedDay.getByRole('button', { name: 'Save changes' }).isDisabled(), true);
  await editedDay.getByRole('button', { name: 'Reload readings' }).click();
  assert.equal(await editedField.inputValue(), '4.7');
  assert.equal(await editedReason.inputValue(), '');
  await editedField.fill('4.9');
  await editedReason.fill('Double checked probe');
  const releaseFailure = Promise.withResolvers(), pendingWrite = Promise.withResolvers();
  await page.route('**/api/db/update', async route => {
    pendingWrite.resolve();
    await releaseFailure.promise;
    await route.fulfill({ status: 422, json: { code: 'temperature_amendment_required', message: 'Fixture refusal' } });
  }, { times: 1 });
  try {
    await editedDay.getByRole('button', { name: 'Save changes' }).click();
    await pendingWrite.promise;
    assert.equal(await editedReason.isDisabled(), true);
    assert.equal(await editedField.isDisabled(), true);
    assert.equal(await editedDay.getByRole('button', { name: 'Saving…' }).isDisabled(), true);
  } finally { releaseFailure.resolve(); }
  await editedDay.getByRole('button', { name: 'Save changes' }).waitFor();
  assert.equal(await editedReason.isEditable(), true);
  assert.equal(await editedReason.inputValue(), 'Double checked probe');
  // A separate read can finish on the server, then reach the browser after the next write is acknowledged.
  const capturedQuery = Promise.withResolvers(), releaseQuery = Promise.withResolvers();
  await page.route('**/api/db/query', async route => {
    const response = await route.fetch();
    capturedQuery.resolve();
    await releaseQuery.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const oldSnapshot = page.evaluate(async date => {
    const before = D('days', date).version();
    const { docs } = await C('days').orderBy('date', 'desc').limit(7).get();
    const row = docs.find(doc => doc.id === date);
    return { before, after: row.ver, dataVersion: row.dataVersion, value: row.data().temps.u1.am.v };
  }, date);
  await capturedQuery.promise;
  await page.evaluate(() => {
    const fetchRequest = window.fetch, pollGate = Promise.withResolvers();
    window.fetch = async (...args) => {
      const response = await fetchRequest(...args);
      if (new URL(response.url).pathname === '/api/db/poll') await pollGate.promise;
      return response;
    };
    window.releaseHistoryPoll = () => {
      window.fetch = fetchRequest;
      delete window.releaseHistoryPoll;
      pollGate.resolve();
    };
  });
  try {
    await editedDay.getByRole('button', { name: 'Save changes' }).click();
    await editedDay.getByRole('button', { name: 'Recorded' }).waitFor();
    assert.equal(await editedField.inputValue(), '4.9', 'an acknowledged save waits for the matching subscription data');
    assert.equal(await editedField.isDisabled(), true);
    releaseQuery.resolve();
    const snapshot = await oldSnapshot;
    assert.equal(snapshot.value, 4.7);
    assert.equal(snapshot.dataVersion, snapshot.before);
    assert.ok(snapshot.dataVersion < snapshot.after, 'delayed query data retains its own version after a write');
  } finally { releaseQuery.resolve(); await page.evaluate(() => window.releaseHistoryPoll()); }
  await editedDay.locator('.pill', { hasText: '4.9°' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#tlList .open .xmore input[aria-label^="Reason"]').value === '');
  assert.equal(await editedDay.getByRole('button', { name: 'Save changes' }).isEnabled(), true);
  await editedReason.fill('Unsaved after recording');
  await page.evaluate(() => show('history'));
  await page.evaluate(() => show('templog'));
  assert.equal(await editedReason.inputValue(), '', 'leaving the log releases old drafts');
  assert.equal(await editedField.inputValue(), '4.9');
  await editedDay.locator('.xmain').focus();
  await set(`days/${daysAgo(4)}`, { date: daysAgo(4), temps: { u1: { am: { ...readingAgo(4, 2.4), late: true } } } });
  await page.locator('#tlList .pill', { hasText: 'Fridge 1: 2.4°' }).waitFor();
  assert.equal(await editedDay.locator('.xmain').evaluate(button => button === document.activeElement), true, 'background changes preserve disclosure focus');
  await editedReason.fill('Private draft');
  await page.evaluate(() => { S.canWrite = false; renderAll(); });
  assert.equal(await editedReason.count(), 0, 'losing write permission removes the amendment controls');
  assert.equal(await editedField.isDisabled(), true);
  await page.evaluate(() => { S.canWrite = true; renderAll(); });
  assert.equal(await editedReason.inputValue(), '');
  await editedReason.fill('Roastery draft');
  await page.evaluate(() => switchSite('cafe'));
  assert.equal(await page.locator('#tlList input').evaluateAll(fields => fields.some(field => field.value === 'Roastery draft')), false);
  await page.evaluate(() => switchSite('roastery'));
  await editedDay.locator('.pill', { hasText: '4.9°' }).waitFor();
  assert.equal(await editedReason.inputValue(), '');
  assert.deepEqual(errors, []);
});
