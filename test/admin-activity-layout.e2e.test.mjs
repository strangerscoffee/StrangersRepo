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

test("Admin Activity copies the visible report after a slower search finishes", async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const held = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(value) { window.fixtureCopiedReport = value; } },
    }));
    const page = await context.newPage();
    const mark = (code, text) => ({ kind: "error", code, text, report: code + " fixture report", at: Date.now() });
    await page.route(url => url.pathname === "/api/admin/activity", async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query === "older") {
        held.resolve();
        await release.promise;
        try { await route.fulfill({ json: { items: [mark("E-OLDER", "Older result")] } }); }
        catch (error) {
          // The managed current-page read aborts the obsolete request. A route
          // can already have been cancelled while its fixture response was held.
          if (!/aborted|cancelled|interception|closed/i.test(error.message)) throw error;
        } finally { finished.resolve(); }
      } else await route.fulfill({ json: { items: query === "latest" ? [mark("E-LATEST", "Latest result")] : [] } });
    });
    await page.goto(server.base + "/admin#activity");
    const search = page.getByRole("searchbox", { name: "Search activity" });
    await search.fill("older");
    await held.promise;
    await search.fill("latest");
    const details = page.locator("#activityDetail");
    await details.getByRole("heading", { name: "Latest result" }).waitFor();
    release.resolve();
    await finished.promise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await details.getByRole("button", { name: "Copy report" }).click();
    assert.equal(await page.evaluate(() => window.fixtureCopiedReport), "E-LATEST fixture report");
  } finally { release.resolve(); await context.close(); }
});

test("Admin Activity mobile detail keeps its report when a pending search replaces the list", async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(value) { window.fixtureCopiedReport = value; } },
    }));
    const page = await context.newPage();
    await page.route(url => url.pathname === "/api/admin/activity", async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query === "other") {
        held.resolve();
        await release.promise;
      }
      await route.fulfill({ json: { items: query === "other" ? [] : [
        { kind: "error", at: Date.now(), text: incident, code: "E-FIXTURE", report },
      ] } });
    });
    await page.goto(server.base + "/admin#activity");
    await page.getByRole("searchbox", { name: "Search activity" }).fill("other");
    await held.promise;
    await page.getByRole("button", { name: `Inspect event: ${incident}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Event details" });
    await dialog.waitFor();
    release.resolve();
    await page.waitForFunction(() => document.querySelector("#main[aria-busy=false]")?.textContent.includes("No matching activity."));
    await dialog.getByRole("button", { name: "Copy report" }).click();
    assert.equal(await page.evaluate(() => window.fixtureCopiedReport), report);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("searchbox", { name: "Search activity" }).evaluate(input => input === document.activeElement), true);
  } finally { release.resolve(); await context.close(); }
});

test("Activity shows an invalid date range in place and resumes the filtered list on correction", async () => {
  const context = await browser.newContext({ viewport: { width: 740, height: 360 }, hasTouch: true, isMobile: true });
  try {
    await context.addCookies([auth]);
    const page = await context.newPage(), requests = [];
    page.setDefaultTimeout(5000);
    await page.route(url => url.pathname === "/api/admin/activity", route => {
      const params = new URL(route.request().url()).searchParams;
      requests.push([params.get("from"), params.get("to")]);
      return route.fulfill({ json: { items: [{kind:"account", text:"Account updated", at:Date.now()}] } });
    });
    await page.goto(server.base + "/admin#activity");
    const from = page.getByLabel("Activity from date"), to = page.getByLabel("Activity to date");
    const event = page.getByRole("button", {name:"Inspect event: Account updated"});
    await event.waitFor();
    await from.fill("2026-11-05");
    await page.waitForFunction(() => document.querySelector("button[data-act=activity-clear]"));
    await to.fill("2026-11-01");
    await page.getByRole("alert").filter({hasText:"Choose an end date"}).waitFor();
    assert.equal(await to.getAttribute("aria-invalid"), "true");
    assert.equal(await from.inputValue(), "2026-11-05");
    assert.equal(await to.inputValue(), "2026-11-01");
    assert.equal(await event.count(), 0, "previous results do not appear under an invalid range");
    assert.equal(requests.some(([start,end]) => start && end && start > end), false);
    await to.fill("2026-11-07");
    await event.waitFor();
    assert.deepEqual(requests.at(-1), ["2026-11-05","2026-11-07"]);
    assert.equal(await to.getAttribute("aria-invalid"), null);
    await page.getByRole("button", {name:"Clear dates"}).click();
    await page.waitForFunction(() => !document.querySelector("[data-act=activity-clear]"));
    assert.equal(await from.evaluate(input => input === document.activeElement), true);
  } finally { await context.close(); }
});

test("Activity restores focus to the inspected event after a pending refresh and a wider viewport", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    const page = await context.newPage();
    const event = { kind: "error", at: Date.now(), text: incident, code: "E-FIXTURE", report };
    const newer = { kind: "account", at: event.at + 1000, text: "Another fixture event", where: "People" };
    await page.route(url => url.pathname === "/api/admin/activity", async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query) {
        held.resolve();
        await release.promise;
      }
      await route.fulfill({ json: { items: query ? [newer, event] : [event] } });
    });
    await page.goto(server.base + "/admin#activity");
    await page.getByRole("searchbox", { name: "Search activity" }).fill("fixture");
    await held.promise;
    const opener = page.getByRole("button", { name: `Inspect event: ${incident}`, exact: true });
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Event details" });
    await dialog.waitFor();
    release.resolve();
    await page.getByRole("button", { name: "Inspect event: Another fixture event", exact: true }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);
    assert.equal(await opener.getAttribute("aria-pressed"), "true");
    await page.locator("#activityDetail").getByRole("heading", { name: incident, exact: true }).waitFor();
  } finally { release.resolve(); await context.close(); }
});
