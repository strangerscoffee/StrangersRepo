// Telling admins about new sickness forms (the owner's request, 15 Dec 2026), on a phone, an iPad and a desktop, light
// and dark: the Overview notice (who and when, no answers) and its dismiss, and the count beside Sickness in the menu
// (on phones and iPads in More), cleared by opening Sickness.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN, index = 0;
const cookieOf = (r) => (r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const london = (offset = 0) => new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const form = (extra = {}) => ({ requestKey: crypto.randomUUID(), kind: "off", from: london(), to: london(), category: "Cold or flu", details: "A private detail", vomiting: false, doctor: false, workAccident: false, declared: true, ...extra });

before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Notice Admin", username: "owner", password: "owner-password-1", code: SETUP_CODE }, null)).cookie;
});
after(async () => { await browser?.close(); await srv?.stop(); });

for (const [device, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }], ["desktop", { width: 1280, height: 900 }]]) for (const colorScheme of ["light", "dark"]) {
  test(`sickness notice and badge ${device} ${colorScheme}`, { timeout: 120000 }, async () => {
    await call("GET", "/api/rota/sickness"); // seen everything so far
    const n = ++index, username = "unwell." + n;
    await call("POST", "/api/admin/users", { name: `Unwell ${n}`, username, role: "staff", password: "temporary-password" });
    const cookie = (await call("POST", "/api/auth/change", { username, password: "temporary-password", newPassword: "personal-password-1" }, null)).cookie;
    const sent = await call("POST", "/api/rota/sickness", form({ from: london(n), to: london(n) }), cookie);
    assert.equal(sent.status, 200, sent.text);
    const c = await browser.newContext({ viewport, colorScheme });
    const [name, value] = ADMIN.split("="); await c.addCookies([{ name, value, url: srv.base }]);
    const p = await c.newPage(), errors = []; p.on("pageerror", (e) => errors.push(e.message));
    try {
      await p.goto(srv.base + "/admin");
      const notice = p.locator(".ov-notice").filter({ hasText: `Unwell ${n} off sick` });
      await notice.waitFor();
      assert.doesNotMatch(await p.locator("#main").innerText(), /A private detail|Cold or flu/);
      const desktop = viewport.width >= 1024;
      const menuBadge = desktop ? p.locator('#sideNav [data-go="sickness"] .badge') : p.locator('#adminMenu[data-go="more"] .badge');
      await menuBadge.waitFor();
      // On phones and iPads the More button's count also includes invoice items needing attention.
      if (desktop) assert.equal((await menuBadge.innerText()).trim(), "1");
      else await p.waitForFunction(() => /1 new sickness form/.test(document.querySelector('#adminMenu[data-go="more"] .badge')?.getAttribute("aria-label") || ""));
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/sick-notice-${device}-${colorScheme}.png` });
      if (!desktop) {
        await p.locator('#adminMenu[data-go="more"]').click();
        assert.equal((await p.locator('.more-link[data-go="sickness"] .badge').innerText()).trim(), "1");
        await p.locator('.more-link[data-go="sickness"]').click();
      } else await p.locator('#sideNav [data-go="sickness"]').click();
      const noSickness = () => !document.querySelector('#sideNav [data-go="sickness"] .badge') &&
        !/sickness/.test(document.querySelector('#adminMenu[data-go="more"] .badge')?.getAttribute("aria-label") || "");
      await p.waitForFunction(noSickness);
      await p.waitForTimeout(300);
      assert.equal((await call("GET", "/api/admin/sickness/new")).body.count, 0);
      // The notice stays on the Overview until dismissed.
      await p.goto(srv.base + "/admin#overview");
      await p.reload();
      await notice.waitFor();
      assert.equal(await p.evaluate(noSickness), true);
      await notice.getByRole("button", { name: /Dismiss/i }).click();
      await notice.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } finally { await c.close(); }
  });
}
