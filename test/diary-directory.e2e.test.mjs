import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser, admin, staff;
const session = response => response.headers.getSetCookie().find(cookie => cookie.startsWith("sfbb_session=")).split(";")[0];

async function post(path, body, cookie = admin) {
  const response = await fetch(server.base + path, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  assert.ok(response.ok, `${path} ${response.status} ${await response.clone().text()}`);
  return response;
}

before(async () => {
  server = await startServer({ vars: { COOKIE_DOMAIN: "", ROTA_HOST: "" } });
  admin = session(await post("/api/auth/setup", {
    code: SETUP_CODE, name: "Diary Owner", username: "diary.owner", password: "owner-test-password",
  }));
  await post("/api/admin/users", { name: "Sam Reviewer", username: "sam.reviewer", role: "staff", password: "temporary-test-password" });
  staff = session(await post("/api/auth/change", {
    username: "sam.reviewer", password: "temporary-test-password", newPassword: "new-test-password",
  }, null));
  await post("/api/db/set", { path: "settings/main", data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: { allergens: true } } });
  await post("/api/db/set", { path: "cleaning/grinder", data: { name: "Espresso grinder", freq: "weekly", lastAt: Date.now() - 21 * 864e5 } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => { await browser?.close(); await server?.stop(); });

async function openPage(t, cookie, width) {
  const phone = width < 1024;
  const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, reducedMotion: "reduce" });
  t.after(() => context.close());
  const [name, value] = cookie.split("=");
  await context.addCookies([{ name, value, url: server.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(server.base + "/?site=roastery#day");
  await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
  return page;
}

test("Diary Records and More search preserve staff scope and keyboard focus", { timeout: 60_000 }, async t => {
  const page = await openPage(t, staff, 390);
  const keyboard = async locator => {
    await page.keyboard.press("Tab");
    await locator.focus();
    await page.keyboard.press("Enter");
  };
  const dock = page.locator("#tabbar");
  const records = page.locator("#recordsHub"), more = page.locator("#moreHub");
  const recordSearch = page.getByRole("searchbox", { name: "Search record sections" });
  const managementSearch = page.getByRole("searchbox", { name: "Search management sections" });
  const title = page.locator("#pageTitle");
  await keyboard(dock.getByRole("button", { name: /^Records/ }));
  await recordSearch.fill("allergens");
  await records.getByRole("status").filter({ hasText: "No sections match your search." }).waitFor();
  assert.equal(await records.locator('[data-diary-nav="allergens"]').count(), 0);

  await recordSearch.fill("espresso grinder");
  const cleaning = records.getByRole("button", { name: /Cleaning.*Espresso grinder/ });
  await cleaning.waitFor();
  assert.equal(await records.getByRole("button").count(), 1);
  await page.keyboard.press("Tab");
  await cleaning.focus();
  await post("/api/db/update", { path: "cleaning/grinder", patch: { name: "Espresso grinder station" } });
  const updated = records.getByRole("button", { name: /Cleaning.*Espresso grinder station/ });
  await updated.waitFor();
  assert.equal(await recordSearch.inputValue(), "espresso grinder");
  assert.ok(await updated.evaluate(button => button === document.activeElement && button.matches(":focus-visible")));
  await page.keyboard.press("Enter");
  await page.locator('[data-panel="cleaning"][aria-busy="false"]').waitFor();
  assert.ok(await title.evaluate(heading => heading === document.activeElement));

  await keyboard(dock.getByRole("button", { name: "More", exact: true }));
  await managementSearch.fill("fire safety records");
  await more.getByRole("status").filter({ hasText: "No sections match your search." }).waitFor();
  assert.equal(await more.locator('[data-diary-nav="firelog"], [data-diary-nav="setup"]').count(), 0);
  await managementSearch.fill("fire safety");
  await more.getByRole("button", { name: /Fire safety log/ }).waitFor();
  assert.equal(await more.getByRole("button").count(), 1);

  await managementSearch.fill("account quick pin");
  const pin = more.getByRole("button", { name: "Set a quick PIN" });
  await keyboard(pin);
  const dialog = page.getByRole("dialog", { name: "Choose a quick PIN" });
  await dialog.waitFor();
  assert.ok(await dialog.getByRole("button", { name: "1", exact: true }).evaluate(button => button === document.activeElement));
  assert.ok(await dialog.getByRole("button").evaluateAll(buttons => buttons.every(button => getComputedStyle(button).borderRadius === "10px")));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await pin.evaluate(button => button === document.activeElement));

  await managementSearch.fill("went home early");
  const sick = more.getByRole("link", { name: /Report sickness/ });
  assert.equal(await more.getByRole("link").count(), 1);
  await keyboard(sick);
  await page.waitForURL(url => url.pathname === "/rota/" && url.hash === "#sick");
  await page.getByRole("heading", { name: "Report sickness" }).waitFor();
  await page.locator(".sick-form").waitFor();
});

test("Diary desktop management search exposes the admin fire record only with admin access", { timeout: 60_000 }, async t => {
  const page = await openPage(t, admin, 1440);
  await page.getByRole("link", { name: "Management overview" }).click();
  const search = page.getByRole("searchbox", { name: "Search management sections" });
  await search.fill("fire safety records");
  const result = page.locator("#moreHub").getByRole("button", { name: /Fire safety records/ });
  await result.waitFor();
  assert.equal(await page.locator("#moreHub").getByRole("button").count(), 1);
  await result.press("Enter");
  await page.locator('[data-panel="firelog"][aria-busy="false"]').waitFor();
  assert.equal(await page.locator("#pageTitle").innerText(), "Fire safety records");
});
