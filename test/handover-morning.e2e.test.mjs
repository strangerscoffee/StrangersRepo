// Shop notes in the morning (the owner's request, 4 Dec 2026): until midday UK time, today's open notes sit between
// Temperatures and the opening/closing checks; from 12:00, or with nothing open, the card is back under Problems & changes.
// Phone and iPad, light and dark. Run with `npm run test:e2e`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, serverTimeIs, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

let srv, browser, ADMIN;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(path, body) {
  const r = await fetch(srv.base + path, { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  assert.ok(r.ok, `${path}: ${JSON.stringify(j)}`);
  return j;
}
const settings = { units: [], opening: [{ id: "o1", t: "Hands washed" }], closing: [{ id: "c1", t: "Bins out" }], weekly: [], closedDays: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true };
// Today in UK time at a given hour (December: UK time is UTC).
const todayAt = (h) => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h); };

before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  await call("/api/db/set", { path: "settings/main", data: settings });
  await call("/api/db/set", { path: "handover/stock", data: { kind: "checklist", text: "Stock run needed", day: "2026-01-01", by: "web:Will Owner", at: todayAt(0) - 3600000, cleared: null,
    items: { a: { t: "Oat milk", n: 0, done: null }, b: { t: "Takeaway lids", n: 1, done: null } } } });
});
after(async () => { await browser?.close(); await srv?.stop(); });

// querySelectorAll lists them in the order they're on the page.
const order = (page) => page.evaluate(() => [...document.querySelectorAll("#tempsCard, #handCard, #checksRow, #probCard")].map((e) => e.id));

const runs = [["phone", { width: 390, height: 844 }, "light"], ["phone", { width: 390, height: 844 }, "dark"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]];
for (const [label, viewport, scheme] of runs) test(`shop notes sit higher in the morning on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
  for (const [hour, expected] of [[10, ["tempsCard", "handCard", "checksRow", "probCard"]], [14, ["tempsCard", "checksRow", "probCard", "handCard"]]]) {
    const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024 });
    const [name, value] = ADMIN.split("=");
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage(), errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    try {
      await page.clock.setFixedTime(todayAt(hour));
      await serverTimeIs(page, todayAt(hour));
      await page.goto(srv.base + "/");
      await page.locator("#handCard").getByText("1 note to pass on · Stock run needed").waitFor({ timeout: 20000 });
      assert.deepEqual(await order(page), expected, `at ${hour}:00`);
      // Open either way, so the checklist can be ticked straight away.
      await page.locator("#handCard .hand-check", { hasText: "Stock run needed" }).getByText("0 of 2 complete").waitFor();
      if (hour === 10 && process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `handover-morning-${label}-${scheme}-${viewport.width}.png`), fullPage: true });
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  // With nothing open, it stays in its usual place even in the morning.
  await call("/api/db/update", { path: "handover/stock", patch: { cleared: { by: "web:Will Owner", at: todayAt(0) } } });
  const ctx = await browser.newContext({ viewport, colorScheme: scheme });
  const [name, value] = ADMIN.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  try {
    await page.clock.setFixedTime(todayAt(10));
    await serverTimeIs(page, todayAt(10));
    await page.goto(srv.base + "/");
    await page.locator("#handCard").getByText("Nothing to pass on · Add a note").waitFor({ timeout: 20000 });
    assert.deepEqual(await order(page), ["tempsCard", "checksRow", "probCard", "handCard"]);
  } finally { await ctx.close(); await call("/api/db/update", { path: "handover/stock", patch: { cleared: null } }); }
});
