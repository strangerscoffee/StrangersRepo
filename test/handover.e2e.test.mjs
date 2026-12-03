// Shop notes & handover on Today (the owner's request, 3 Dec 2026): add notes, see who left them and when, a folded
// list after three, clear one at a time (with Undo), notes carry over to later days and stay with their shop.
// Phone and iPad, light and dark. Run with `npm run test:e2e`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

let srv, browser, ADMIN;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", cookie: ADMIN }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}
const settings = { units: [], opening: [{ id: "o1", t: "Hands washed" }], closing: [], weekly: [], closedDays: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true };
const DAY = 86400000;

before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  for (const prefix of ["", "sites/cafe/"]) await call("POST", "/api/db/set", { path: prefix + "settings/main", data: settings });
});
after(async () => { await browser?.close(); await srv?.stop(); });

const runs = [["phone", { width: 390, height: 844 }, "light"], ["phone", { width: 390, height: 844 }, "dark"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]];
for (const [label, viewport, scheme] of runs) test(`shop notes and handover on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
  // Start clean, with one note left yesterday at the Roastery and one at the Cafe.
  for (const prefix of ["", "sites/cafe/"]) for (const id of ["y1", "c1"]) await call("POST", "/api/db/delete", { path: prefix + "handover/" + id }).catch(() => {});
  const listing = await call("POST", "/api/db/query", { path: "handover" }).catch(() => ({ docs: [] }));
  for (const doc of listing.docs || []) await call("POST", "/api/db/delete", { path: "handover/" + doc.id });
  await call("POST", "/api/db/set", { path: "handover/y1", data: { text: "Delivery expected tomorrow", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY, cleared: null } });
  await call("POST", "/api/db/set", { path: "sites/cafe/handover/c1", data: { text: "Cafe only note", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY, cleared: null } });
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024 });
  const [name, value] = ADMIN.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(srv.base + "/");
    const card = page.locator("#handCard");
    // Yesterday's note carried over, and it's this shop's only.
    await card.getByText("1 note to pass on · Delivery expected tomorrow").waitFor({ timeout: 20000 });
    assert.equal(await card.getByText("Cafe only note").count(), 0);
    if (await page.locator("#handList").isHidden()) await card.locator(".sec").click();
    await card.getByText(/You · Yesterday, \d\d:\d\d/).waitFor();
    // Add four more without leaving Today; only three show until "Show 2 more".
    for (const text of ["Order more blue roll", "Running low on takeaway cups", "Restock cleaning supplies", "Check the milk order"]) {
      await page.locator("#handText").fill(text);
      await page.getByRole("button", { name: "Add note" }).click();
      await card.locator(".hand-note", { hasText: text }).waitFor();
    }
    await card.getByText("5 notes to pass on · Check the milk order").waitFor();
    assert.equal(await card.locator(".hand-note").count(), 3);
    await card.getByRole("button", { name: "Show 2 more" }).click();
    assert.equal(await card.locator(".hand-note").count(), 5);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing spills sideways");
    await card.scrollIntoViewIfNeeded();
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `handover-${label}-${scheme}-${viewport.width}.png`), fullPage: false });
    // Clear one: it goes, the others stay; Undo brings it back.
    await card.getByRole("button", { name: "Clear note: Order more blue roll" }).click();
    await card.locator(".hand-note", { hasText: "Order more blue roll" }).waitFor({ state: "detached" });
    assert.equal(await card.locator(".hand-note").count(), 4);
    await page.getByRole("button", { name: "Undo" }).click();
    await card.locator(".hand-note", { hasText: "Order more blue roll" }).waitFor();
    await card.getByRole("button", { name: "Clear note: Order more blue roll" }).click();
    await card.locator(".hand-note", { hasText: "Order more blue roll" }).waitFor({ state: "detached" });
    const saved = await call("POST", "/api/db/query", { path: "handover" });
    const cleared = saved.docs.find((d) => d.data.text === "Order more blue roll");
    assert.equal(cleared.data.cleared.by, "web:Will Owner");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
