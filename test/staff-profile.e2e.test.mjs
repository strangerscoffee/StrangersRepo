// Browser test of the private staff profile and primary sites (18 Nov 2026), on a phone and an iPad in light and
// dark: staff keep their own contact details on the rota's My profile page and see no "Ask for cover"; admins set the
// start date and a primary site plus other sites in Admin → People. Run with `npm run test:e2e` (needs Playwright).
// SHOT_DIR=<dir> saves screenshots.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let srv, browser, ADMIN, ALEX, ALEX_ID;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}

test("Rota sites support keyboard selection and keep focus", async () => {
  await call("PUT", `/api/rota/people/${ALEX_ID}`, { primarySite: "cafe", sites: ["asg"] });
  const { ctx, page } = await pageFor({ width: 1440, height: 900 }, ADMIN, "dark");
  try {
    await page.goto(srv.base + `/rota/#avail/${ALEX_ID}`);
    const primary = page.getByRole("radiogroup", { name: "Primary site" });
    const cafe = primary.getByRole("radio", { name: "Cafe", exact: true });
    const asg = primary.getByRole("radio", { name: "ASG", exact: true });
    await cafe.focus();
    await cafe.press("ArrowRight");
    assert.ok(await asg.isChecked(), "the arrow selects the next primary site");
    assert.ok(await asg.evaluate((radio) => document.activeElement === radio), "focus follows the selected site");
    const secondary = page.getByRole("group", { name: "Can also work at" });
    assert.equal(await secondary.getByRole("button", { name: "ASG", exact: true }).count(), 0);
    const office = secondary.getByRole("button", { name: "Office", exact: true });
    await office.focus();
    await office.press("Space");
    assert.equal(await office.getAttribute("aria-pressed"), "true");
    assert.ok(await office.evaluate((button) => document.activeElement === button), "toggling another site keeps focus");
    await page.getByRole("status").filter({ hasText: "Saved" }).waitFor();
    const person = (await call("GET", "/api/admin/people")).people.find((p) => p.id === ALEX_ID);
    assert.equal(person.rota.primarySite, "asg");
    assert.deepEqual(person.rota.sites, ["office"]);
    const beforeRefresh = await office.elementHandle();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction((button) => !button.isConnected, beforeRefresh);
    assert.ok(await office.evaluate((button) => document.activeElement === button), "the same site retains focus after a full availability refresh");
  } finally {
    await ctx.close();
  }
});
const shot = (page, name) => process.env.SHOT_DIR ? page.screenshot({ path: join(process.env.SHOT_DIR, name + ".png"), fullPage: false }) : null;

before(async () => {
  srv = await startServer({ writeLimit: 2000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  ALEX_ID = (await call("POST", "/api/admin/users", { name: "Alex Brown", username: "alex", role: "staff", password: "temp-pass-1", email: "alex@example.test" })).user.id;
  const c = await fetch(srv.base + "/api/auth/change", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "alex", password: "temp-pass-1", newPassword: "alex-own-pass" }) });
  ALEX = cookieOf(c);
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function pageFor(viewport, cookie, colorScheme) {
  const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: viewport.width < 1024, colorScheme });
  const [name, value] = cookie.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return { ctx, page, errors };
}
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

for (const [label, viewport, scheme] of [["phone", { width: 393, height: 852 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]]) {
  test(`staff profile and primary site on a ${label} (${scheme})`, async () => {
    const phone = label === "phone" ? "07700 900123" : "01603 222333";
    const [start, startText] = label === "phone" ? ["2024-03-04", "4 March 2024"] : ["2023-09-18", "18 September 2023"];
    // Alex fills in their own details.
    const s = await pageFor(viewport, ALEX, scheme);
    await s.page.goto(srv.base + "/rota/#profile");
    await s.page.locator("#pf_phone").waitFor();
    assert.equal(await s.page.locator("text=Ask for cover").count(), 0);
    const phoneField = s.page.getByLabel("Contact number");
    await phoneField.fill(phone);
    await s.page.fill("#pf_address", "1 Elm Hill\nNorwich\nNR3 1HN");
    await phoneField.press("Enter");
    await s.page.locator("#toast", { hasText: /admin has been told/ }).waitFor();
    assert.ok(await phoneField.evaluate((field) => document.activeElement === field), "Enter saves without losing focus");
    const save = s.page.getByRole("button", { name: "Save my details" });
    await save.focus();
    await save.press("Enter");
    await s.page.locator("#toast", { hasText: "Nothing changed." }).waitFor();
    assert.ok(await save.evaluate((button) => document.activeElement === button), "the Save button retains focus after another save");
    assert.ok(await noOverflow(s.page), "no sideways scroll");
    await shot(s.page, `profile-staff-${label}-${scheme}`);
    // No "Ask for cover" on My shifts either.
    await s.page.goto(srv.base + "/rota/#mine");
    await s.page.locator("#pageTitle").waitFor();
    assert.equal(await s.page.locator("text=Ask for cover").count(), 0);
    assert.deepEqual(s.errors, []);
    await s.ctx.close();

    // The admin sees it on People and can edit availability without dropping an existing Office assignment.
    const originalSites = label === "phone"
      ? { primarySite: "office", sites: ["asg"] }
      : { primarySite: "cafe", sites: ["office"] };
    const primaryName = label === "phone" ? "Office" : "Cafe";
    await call("PUT", "/api/rota/people/" + ALEX_ID, originalSites);
    const a = await pageFor(viewport, ADMIN, scheme);
    await a.page.goto(srv.base + "/admin#people");
    await a.page.locator(`[data-person="${ALEX_ID}"]`).first().click();
    const card = a.page.locator("section[aria-label='Staff profile']");
    await card.waitFor();
    assert.match(await card.innerText(), new RegExp(phone));
    assert.match(await card.innerText(), /Elm Hill/);
    await card.getByRole("button", { name: "Edit profile", exact: true }).click();
    await a.page.fill("#fStart", start);
    await a.page.locator("#sheet button[type=submit]").click();
    await a.page.locator("#toast", { hasText: "Saved" }).waitFor();
    await a.page.locator("section[aria-label='Staff profile']", { hasText: new RegExp(start.slice(0, 4)) }).waitFor();

    assert.match(await a.page.getByRole("region", { name: "Rota", exact: true }).innerText(), /\bOffice\b/);
    await a.page.getByRole("button", { name: "Edit sites and availability" }).click();
    const primary = a.page.getByLabel("Primary site");
    const otherSites = a.page.getByRole("group", { name: "Can also work at" });
    assert.equal(await primary.inputValue(), originalSites.primarySite);
    assert.equal(await otherSites.getByRole("checkbox", { name: primaryName, exact: true }).count(), 0, "the primary site isn't offered twice");
    const roastery = otherSites.getByRole("checkbox", { name: "Roastery" });
    await roastery.check();
    await primary.selectOption("roastery");
    assert.equal(await roastery.count(), 0);
    await primary.selectOption(originalSites.primarySite);
    assert.ok(await roastery.isChecked(), "changing the draft primary site back keeps the original additional selection");
    await roastery.uncheck();
    await a.page.getByRole("group", { name: "Monday", exact: true }).getByRole("button", { name: "Can't work", exact: true }).click();
    await shot(a.page, `profile-avail-${label}-${scheme}`);
    const [updated] = await Promise.all([
      a.page.waitForResponse(response => new URL(response.url()).pathname === "/api/rota/people/" + ALEX_ID &&
        response.request().method() === "PUT"),
      a.page.locator("#sheet button[type=submit]").click(),
    ]);
    assert.ok(updated.ok());
    await a.page.locator("#toast", { hasText: "Saved" }).waitFor();
    const person = (await call("GET", "/api/admin/people")).people.find((p) => p.id === ALEX_ID);
    assert.equal(person.rota.primarySite, originalSites.primarySite);
    assert.deepEqual(person.rota.sites, originalSites.sites);
    assert.equal(person.rota.pattern.mon, "off");
    assert.equal(person.profile.startDate, start);
    const rota = a.page.getByRole("region", { name: "Rota", exact: true });
    await rota.getByText("Can also work at", { exact: true }).waitFor();
    await rota.getByTitle("Monday: can't work", { exact: true }).waitFor();
    await a.page.locator('#main[aria-busy="false"]').waitFor();
    await card.evaluate(node => node.scrollIntoView({ block:"nearest" }));
    assert.ok(await noOverflow(a.page), "no sideways scroll");
    await shot(a.page, `profile-admin-${label}-${scheme}`);
    assert.deepEqual(a.errors, []);
    await a.ctx.close();

    // Alex sees the start date read-only.
    const back = await pageFor(viewport, ALEX, scheme);
    await back.page.goto(srv.base + "/rota/#profile");
    await back.page.locator(`text=${startText}`).waitFor();
    await back.ctx.close();
  });
}

test("an in-flight rota refresh keeps a newly focused profile Save button and a later idle refresh still applies", { timeout: 30000 }, async () => {
  const { ctx, page } = await pageFor({ width: 393, height: 852 }, ALEX, "light");
  const pending = Promise.withResolvers(), resume = Promise.withResolvers();
  try {
    await page.goto(srv.base + "/rota/#profile");
    const save = page.getByRole("button", { name: "Save my details" });
    const original = await save.elementHandle();
    await page.route("**/api/rota/me/profile*", async route => {
      const response = await route.fetch();
      pending.resolve();
      await resume.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await pending.promise;
    await save.focus();
    resume.resolve();
    await page.locator('#page[aria-busy="false"]').waitFor();
    assert.ok(await original.evaluate(button => button.isConnected && document.activeElement === button),
      "a background read cannot replace Save while a colleague is using it");
    await save.blur();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(button => !button.isConnected, original);
    await save.waitFor();
  } finally {
    resume.resolve();
    await ctx.close();
  }
});

test("Staff can tap Save again after a temporary profile failure without losing private edits", { timeout: 60000 }, async () => {
  const { ctx, page, errors } = await pageFor({ width: 390, height: 844 }, ALEX, "dark");
  try {
    await page.goto(srv.base + "/rota/#profile");
    await page.locator("#pf_phone").fill("01603 456789");
    await page.route("**/api/rota/me/profile", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    const save = page.getByRole("button", { name: "Save my details" });
    await save.tap();
    await page.locator(".profile-form [role=alert]", { hasText: "Try again" }).waitFor();
    assert.equal(await page.locator("#pf_phone").inputValue(), "01603 456789");
    await save.tap({ timeout: 5000 });
    await page.locator("#toast", { hasText: "Saved" }).waitFor();
    assert.equal((await call("GET", "/api/rota/me/profile", undefined, ALEX)).profile.phone, "01603 456789");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("Not for me hides an open shift only for the staff member who dismissed it on this device", { timeout: 60000 }, async () => {
  const { ctx, page } = await pageFor({ width: 390, height: 844 }, ALEX, "light");
  try {
    const shift = { id: "shared-shift", site: "cafe", siteName: "Cafe", start: "09:00", end: "15:00", hours: 6,
      day: new Date(Date.now() + 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/London" }) };
    await ctx.route("**/api/rota/open", route => route.fulfill({ json: { shifts: [shift] } }));
    const url = srv.base + "/rota/#swaps";
    await page.goto(url);
    await page.getByRole("button", { name: "Not for me" }).tap();
    await page.getByText(/None right now/).waitFor();
    await page.reload();
    await page.getByText(/None right now/).waitFor();
    await page.close();
    const [name, value] = ADMIN.split("=");
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const colleague = await ctx.newPage();
    await colleague.goto(url);
    await colleague.getByRole("button", { name: "Not for me" }).waitFor();
  } finally { await ctx.close(); }
});
