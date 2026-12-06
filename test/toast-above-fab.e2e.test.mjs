// A toast never covers a sign-off button (the owner's report, 4 Dec 2026): ticking the last end-of-week check shows
// "All end-of-week checks done" with Undo, and "Sign off week" can be tapped straight away. Phone and iPad, light and dark.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

let srv, browser, C;
before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "William Maddocks", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  C = r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
});
after(async () => { await browser?.close(); await srv?.stop(); });
const db = (op, data) => fetch(srv.base + "/api/db/" + op, { method: "POST", headers: { "content-type": "application/json", cookie: C }, body: JSON.stringify(data) });

const runs = [["phone", { width: 393, height: 852 }, "dark"], ["tall phone", { width: 393, height: 920 }, "dark"], ["phone", { width: 390, height: 844 }, "light"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]];
for (const [label, viewport, scheme] of runs) test(`the week's sign-off can be tapped while the toast shows on a ${label} (${scheme})`, { timeout: 60000 }, async () => {
  await db("set", { path: "settings/main", data: { units: [], opening: [], closing: [], weekly: [{ id: "w1", t: "Deep clean" }, { id: "w2", t: "Probe check" }, { id: "w3", t: "Stock rotation" }], closedDays: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true } });
  const listing = await (await db("query", { path: "weeks" })).json();
  for (const d of listing.docs || []) await db("delete", { path: "weeks/" + d.id });
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024, reducedMotion: "reduce" });
  await ctx.addCookies([{ name: "sfbb_session", value: C.split("=")[1], url: srv.base }]);
  const page = await ctx.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(srv.base + "/#week");
    const card = page.locator("#wkCard");
    await card.waitFor();
    if (await page.getByRole("button", { name: /Tick all/ }).isHidden()) await card.locator(".sec").click();
    await page.getByRole("button", { name: /Tick all/ }).click();
    const toast = page.locator("#toast", { hasText: "All end-of-week checks done" });
    await toast.waitFor();
    const fab = page.locator("#wkSignFab");
    await fab.waitFor();
    // Scrolled to the end, as on the owner's phone: the button rests in the page, higher than its floating place.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(100);
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `toast-fab-${label}-${scheme}-${viewport.width}.png`) });
    // Nothing of the toast lies over the button, and the button's middle is the button.
    const clear = await page.evaluate(() => {
      const f = document.getElementById("wkSignFab").getBoundingClientRect(), t = document.getElementById("toast").getBoundingClientRect();
      const overlap = !(t.bottom <= f.top || t.top >= f.bottom || t.right <= f.left || t.left >= f.right);
      const hit = document.elementFromPoint(f.x + f.width / 2, f.y + f.height / 2);
      return { overlap, onFab: document.getElementById("wkSignFab").contains(hit), toastShown: !document.getElementById("toast").hidden };
    });
    assert.deepEqual(clear, { overlap: false, onFab: true, toastShown: true });
    await page.locator("#toast").getByRole("button", { name: "Undo" }).waitFor();
    await fab.click();
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("an actionable notice stays available while its button has focus or is hovered", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 }, reducedMotion: "reduce" });
  try {
    await ctx.addCookies([{ name: "sfbb_session", value: C.split("=")[1], url: srv.base }]);
    const page = await ctx.newPage();
    await page.goto(srv.base + "/#week");
    await page.locator("#wkCard").waitFor();
    await page.clock.install();
    const notice = page.locator("#toast"), action = notice.getByRole("button", { name: "Undo" });
    const notify = () => page.evaluate(() => SC.makeToast()("Entry removed", ["Undo", () => { document.body.dataset.undo = "done"; }]));

    await notify();
    await action.focus();
    await page.clock.fastForward(8000);
    assert.ok(await action.isVisible());
    await action.press("Enter");
    assert.equal(await page.locator("body").getAttribute("data-undo"), "done");

    await notify();
    await action.hover();
    await page.clock.fastForward(8000);
    assert.ok(await action.isVisible());
    await page.mouse.move(1, 1);
    await page.clock.fastForward(8000);
    assert.ok(await notice.isHidden());
  } finally { await ctx.close(); }
});
