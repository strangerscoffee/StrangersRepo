import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser, admin;
async function api(method, path, input) {
  const r = await fetch(server.base + "/api/" + path, {
    method, headers: { cookie: admin || "", ...(input ? { "content-type": "application/json" } : {}) },
    body: input && JSON.stringify(input),
  });
  const data = await r.json();
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(data)}`);
  return { data, cookie: r.headers.getSetCookie().find(c => /^sfbb_session=[\w-]/.test(c))?.split(";")[0] };
}
const add = (day, start) => api("POST", "rota/shifts", { site: "office", day, start, end: "16:00", breakMins: 30 });
const view = async week => (await api("GET", "rota/week?start=" + week)).data;

before(async () => {
  server = await startServer();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  admin = (await api("POST", "auth/setup", { name: "Review Admin", username: "review-admin", password: "local-test-password", code: SETUP_CODE })).cookie;
});
after(async () => { await browser?.close(); await server?.stop(); });

for (const [name, viewport, from, week] of [
  ["desktop", { width: 1440, height: 900 }, "2030-10-07", "2030-10-14"],
  ["phone", { width: 393, height: 852 }, "2030-10-21", "2030-10-28"],
]) test(`copy, clear and publication show the latest exact confirmation on ${name}`, { timeout: 65000 }, async t => {
  const context = await browser.newContext({ viewport, hasTouch: name === "phone" });
  t.after(() => context.close());
  const [cookieName, value] = admin.split("=");
  await context.addCookies([{ name: cookieName, value, url: server.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const sheet = page.locator("#sheet");
  const toast = page.locator("#toast");
  const button = (label, scope = page) => scope.getByRole("button", { name: label, exact: true });
  async function addDuringApproval(action, start) {
    const url = "**/api/rota/week/" + action;
    const intercept = async route => { await add(week, start); await route.continue(); };
    await page.route(url, intercept, { times: 1 });
  }
  await add(from, "09:00");
  await add(week, "10:00");
  await page.goto(server.base + "/rota/#week/" + week);

  await button("Copy last week").click();
  await sheet.getByRole("heading", { name: "Replace 1 future shift?" }).waitFor();
  await addDuringApproval("copy", "11:00");
  await button("Replace 1 future shift", sheet).click();
  await sheet.getByRole("alert").filter({ hasText: "The rota changed" }).waitFor();
  assert.deepEqual((await view(week)).shifts.map(s => s.start), ["10:00", "11:00"]);
  await button("Review latest", sheet).click();
  await sheet.getByRole("heading", { name: "Replace 2 future shifts?" }).waitFor();
  await button("Replace 2 future shifts", sheet).click();
  await toast.filter({ hasText: "Copied 1 shift" }).waitFor();
  assert.deepEqual((await view(week)).shifts.map(s => s.start), ["09:00"]);

  await button("Clear rota").click();
  await sheet.getByRole("heading", { name: "Clear 1 future shift?" }).waitFor();
  await addDuringApproval("clear", "12:00");
  await button("Clear 1 future shift", sheet).click();
  await button("Review latest", sheet).waitFor();
  assert.equal((await view(week)).shifts.length, 2);
  await button("Review latest", sheet).click();
  await sheet.getByRole("heading", { name: "Clear 2 future shifts?" }).waitFor();
  await button("Clear 2 future shifts", sheet).click();
  await toast.filter({ hasText: "Cleared 2 future shifts" }).waitFor();
  await button("Clear rota").waitFor({ state: "hidden" });

  await button("Copy last week").click();
  await button("Copy 1 shift", sheet).click();
  await toast.filter({ hasText: "Copied 1 shift" }).waitFor();
  await button("Publish week").click();
  await sheet.getByText(/1 · 6.5 hours/).waitFor();
  await addDuringApproval("publish", "13:00");
  await button("Publish", sheet).click();
  await button("Review latest", sheet).waitFor();
  assert.equal((await view(week)).published, false);
  await button("Review latest", sheet).click();
  await sheet.getByText(/2 · 9 hours/).waitFor();
  await button("Publish", sheet).click();
  await toast.filter({ hasText: "Published. Staff can see this week now." }).waitFor();
  assert.equal((await view(week)).published, true);
  await button("Clear rota").waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});
