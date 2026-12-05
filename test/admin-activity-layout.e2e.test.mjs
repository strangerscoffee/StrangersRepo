import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { startServer, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser, auth;
const incident = "Unable to load the daily summary";
const report = "Fictional review report. No production data.";

before(async () => {
  server = await startServer();
  const response = await fetch(server.base + "/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Review Admin", username: "review.admin", password: "sample-admin-password", code: SETUP_CODE }),
  });
  assert.equal(response.status, 200);
  const session = response.headers.getSetCookie().find(cookie => /^sfbb_session=[\w-]/.test(cookie));
  assert.ok(session);
  const [name, value] = session.split(";")[0].split("=", 2);
  auth = { name, value, url: server.base };
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => { await browser?.close(); await server?.stop(); });

for (const [width, height, colorScheme] of [[320, 700, "dark"], [393, 852, "light"], [1024, 768, "light"], [1149, 820, "dark"], [1150, 820, "dark"], [1440, 900, "light"]]) {
  test(`Admin Activity details and report access at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme, hasTouch: width < 1024, isMobile: width < 1024 });
    try {
      await context.addCookies([auth]);
      await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
        value: { async writeText(value) { window.fixtureCopiedReport = value; } },
      }));
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const at = Date.now();
      await page.route(url => url.pathname === "/api/admin/activity", route => route.fulfill({ json: { items: [
        { kind: "account", at, text: "Review account updated", where: "People" },
        { kind: "error", at: at - 500, text: incident, where: "Kitchen Diary (review)", at_line: "daily-summary.js:12:5", code: "E-FIXTURE", report },
      ] } }));
      await page.goto(server.base + "/admin#activity");
      const inspect = page.getByRole("button", { name: `Inspect event: ${incident}`, exact: true });
      await inspect.waitFor().catch(async error => {
        throw new Error(`${error.message}\n${await page.locator("body").innerText()}\n${errors.join("\n")}`);
      });
      assert.equal(await inspect.count(), 1, "only the active responsive control is exposed");
      // #main translates during entry; viewport quads can round to 43.99998px without changing layout size.
      const target = await inspect.evaluate(button => {
        const style = getComputedStyle(button);
        return { width: button.offsetWidth, height: button.offsetHeight, minWidth: parseFloat(style.minInlineSize), minHeight: parseFloat(style.minBlockSize) };
      });
      assert.ok(Object.values(target).every(size => size >= 44), `inspect has a full touch target: ${JSON.stringify(target)}`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await inspect.press("Enter");
      const compact = width < 1150;
      const details = compact ? page.getByRole("dialog", { name: "Event details" }) : page.locator("#activityDetail");
      await details.waitFor();
      assert.match(await details.innerText(), /Unable to load the daily summary[\s\S]*Date and time[\s\S]*Kitchen Diary \(review\)[\s\S]*E-FIXTURE[\s\S]*daily-summary\.js:12:5/);
      if (compact) {
        assert.equal(await page.evaluate(() => document.activeElement.id), "sheetTitle");
        assert.equal(await page.locator(".app").evaluate(el => el.inert), true);
      } else {
        assert.equal(await inspect.getAttribute("aria-pressed"), "true");
      }
      if (process.env.SHOT_DIR) {
        await mkdir(process.env.SHOT_DIR, { recursive: true });
        await page.screenshot({ path: `${process.env.SHOT_DIR}/admin-activity-${width}-${colorScheme}.png`, animations: "disabled" });
      }
      await details.getByRole("button", { name: "Copy report" }).click();
      await page.waitForFunction(expected => window.fixtureCopiedReport === expected, report);
      if (compact) {
        await page.keyboard.press("Escape");
        assert.ok(await details.isHidden());
        assert.ok(await inspect.evaluate(el => el === document.activeElement));
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}
