import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, owner, staff;
const cookieOf = res => res.headers.getSetCookie().find(c => c.startsWith("sfbb_session=")).split(";")[0];
async function post(path, body, cookie = "") {
  const r = await fetch(srv.base + path, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
  assert.ok(r.ok, await r.clone().text());
  return r;
}

before(async () => {
  srv = await startServer({ vars: { COOKIE_DOMAIN: "" } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  owner = cookieOf(await post("/api/auth/setup", { code: SETUP_CODE, name: "Test Owner", username: "owner", password: "owner-test-password" }));
  await post("/api/admin/users", { name: "Sam Staff", username: "sam", role: "staff", password: "initial-test-password" }, owner);
  staff = cookieOf(await post("/api/auth/change", { username: "sam", password: "initial-test-password", newPassword: "new-test-password" }));
  const settings = { units: [], opening: [{ id: "wash", t: "Wash hands" }], closing: [], weekly: [], closedDays: [], startDate: "2020-01-01", startSet: true };
  for (const path of ["settings/main", "sites/cafe/settings/main"]) await post("/api/db/set", { path, data: settings }, owner);
});
after(async () => { await browser?.close(); await srv?.stop(); });

for (const [label, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`handover saves once and retains rejected drafts on ${label}`, { timeout: 60000 }, async () => {
    const context = await browser.newContext({ viewport, reducedMotion: "reduce", hasTouch: label === "phone", isMobile: label === "phone" });
    const [name, value] = staff.split("=");
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    const retryPending = Promise.withResolvers(), releaseRetry = Promise.withResolvers();
    const titleText = `Stock count for the next shift (${label})`;
    const checklist = "Count oat milk\nCheck takeaway lids";
    let writes = 0, failNext = false;
    await page.route("**/api/db/set", async route => {
      const body = route.request().postDataJSON();
      if (!/(^|\/)handover\/[^/]+$/.test(body.path) || body.data?.text !== titleText) return route.continue();
      if (++writes === 1) { pending.resolve(); await release.promise; }
      if (writes === 2) { retryPending.resolve(); await releaseRetry.promise; }
      if (failNext) { failNext = false; return route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "Test save rejected" }, code: "bad_request", message: "Test save rejected" } }); }
      await route.continue();
    });
    try {
      await page.goto(srv.base + "/?site=roastery#day");
      const card = page.locator("#handCard"), form = page.locator("#handForm");
      await card.locator(".sec").waitFor();
      if (await form.isHidden()) await card.locator(".sec").click();
      const title = form.locator("#handText"), items = form.locator("#handItems"), add = form.locator("#handAdd");
      const checklistButton = form.getByRole("button", { name: "Checklist", exact: true });
      await checklistButton.press("Enter");
      assert.ok(await checklistButton.evaluate(button => button === document.activeElement), "Selecting a checklist keeps focus on its selector");
      await title.fill(titleText);
      await items.fill(checklist);
      failNext = true;
      await add.click();
      await pending.promise;
      await form.getByRole("button", { name: "Adding checklist…", exact: true }).waitFor();
      assert.ok(await add.isDisabled(), "Don't accept a second tap while the first save is in progress");
      assert.ok(await title.isEditable() && await items.isEditable(), "Draft fields remain editable during a save");
      if (process.env.SHOT_DIR) await form.screenshot({ path: join(process.env.SHOT_DIR, `after-${label}.png`), animations: "disabled" });
      await form.evaluate(element => element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      release.resolve();
      await form.getByRole("button", { name: "Add checklist", exact: true }).waitFor();
      assert.equal(writes, 1);
      assert.equal(await title.inputValue(), titleText);
      assert.equal(await items.inputValue(), checklist);
      await add.click();
      await retryPending.promise;
      await title.fill("Draft for another shift");
      await items.fill("Take a meter reading");
      releaseRetry.resolve();
      await card.locator(".hand-check .hand-text", { hasText: titleText }).waitFor();
      await form.getByRole("button", { name: "Add checklist", exact: true }).waitFor();
      assert.equal(await card.locator(".hand-check .hand-text", { hasText: titleText }).count(), 1);
      assert.equal(writes, 2, "only the explicit retry sends a second request");
      assert.equal(await title.inputValue(), "Draft for another shift");
      assert.equal(await items.inputValue(), "Take a meter reading");
    } finally { release.resolve(); releaseRetry.resolve(); await context.close(); }
  });
}

test("a pending note stays at its original shop and doesn't clear the new shop's draft", { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const [name, value] = staff.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage();
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const original = "Roastery stock count complete", draft = "Cafe delivery to unpack";
  let originalPath;
  await page.route("**/api/db/set", async route => {
    const body = route.request().postDataJSON();
    if (body.data?.text === original) { originalPath = body.path; pending.resolve(); await release.promise; }
    await route.continue();
  });
  const listed = async path => (await (await post("/api/db/query", { path }, owner)).json()).docs.map(doc => doc.data.text);
  try {
    await page.goto(srv.base + "/?site=roastery#day");
    const card = page.locator("#handCard"), form = page.locator("#handForm"), title = form.locator("#handText");
    await card.locator(".sec").waitFor();
    if (await form.isHidden()) await card.locator(".sec").click();
    await title.fill(original);
    await form.getByRole("button", { name: "Add note", exact: true }).click();
    await pending.promise;
    await page.getByRole("button", { name: "Site: Roastery. Change site" }).click();
    await page.locator("#siteList [data-site=cafe]").click();
    await page.getByRole("button", { name: "Site: Cafe. Change site" }).waitFor();
    if (await form.isHidden()) await card.locator(".sec").click();
    await title.fill(draft);
    release.resolve();
    await form.getByRole("button", { name: "Add note", exact: true }).waitFor();
    assert.equal(await title.inputValue(), draft);
    assert.ok(await page.locator("#toast").isHidden(), "the original shop's success should not appear in Cafe");
    assert.match(originalPath, /^handover\/[^/]+$/);
    assert.ok((await listed("handover")).includes(original));
    assert.ok(!(await listed("sites/cafe/handover")).includes(original));

    await form.getByRole("button", { name: "Add note", exact: true }).click();
    await card.locator(".hand-text", { hasText: draft }).waitFor();
    assert.ok((await listed("sites/cafe/handover")).includes(draft));
  } finally { release.resolve(); await context.close(); }
});
