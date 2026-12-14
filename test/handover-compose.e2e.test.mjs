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
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    if (await form.isHidden()) await card.locator(".sec").click();
    assert.equal(await title.inputValue(), "", "Cafe starts with its own draft while Roastery is saving");
    await title.fill(draft);
    await form.getByRole("button", { name: "Add note", exact: true }).click({ timeout: 5000 });
    await card.locator(".hand-text", { hasText: draft }).waitFor();
    await title.fill("New Cafe draft");
    const saved = page.waitForResponse(response => response.url().endsWith("/api/db/set") && response.request().postDataJSON().data?.text === original);
    release.resolve();
    const originalReply = await saved;
    assert.ok(originalReply.ok());
    await originalReply.finished();
    await form.getByRole("button", { name: "Add note", exact: true }).waitFor();
    assert.equal(await title.inputValue(), "New Cafe draft");
    assert.match(originalPath, /^handover\/[^/]+$/);
    assert.deepEqual((await listed("handover")).filter(text => text === original), [original]);
    assert.ok(!(await listed("sites/cafe/handover")).includes(original));
    assert.ok((await listed("sites/cafe/handover")).includes(draft));

    await page.getByRole("button", { name: "Site: Cafe. Change site" }).click();
    await page.locator("#siteList [data-site=roastery]").click();
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    assert.equal(await title.inputValue(), "", "Returning to Roastery doesn't restore the already saved note");

    await page.getByRole("button", { name: "Site: Roastery. Change site" }).click();
    await page.locator("#siteList [data-site=cafe]").click();
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    assert.equal(await title.inputValue(), "New Cafe draft");
  } finally { release.resolve(); await context.close(); }
});

test("replaying a checklist creation with a lost reply keeps another person's saved tick", { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce", hasTouch: true, isMobile: true });
  const [name, value] = staff.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage();
  const replay = Promise.withResolvers(), release = Promise.withResolvers();
  const text = "Prepare stock for handover after a connection drop";
  const done = { by: "web:Test Owner", at: Date.now() };
  let writes = 0, path, item;
  const isCreate = request => request.url().endsWith("/api/db/set") && request.postDataJSON().data?.text === text;
  await page.route("**/api/db/set", async route => {
    if (!isCreate(route.request())) return route.continue();
    if (++writes > 1) {
      replay.resolve();
      await release.promise;
      return route.continue();
    }
    const body = route.request().postDataJSON();
    path = body.path;
    [item] = Object.keys(body.data.items);
    assert.ok((await route.fetch()).ok(), "the first request created the checklist before losing its reply");
    await post("/api/db/update", { path, patch: { items: { [item]: { done } } } }, owner);
    await route.abort("connectionreset");
  });
  try {
    await page.goto(srv.base + "/?site=roastery#day");
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    const card = page.locator("#handCard"), form = page.locator("#handForm");
    if (await form.isHidden()) await card.locator(".sec").click();
    await form.getByRole("button", { name: "Checklist", exact: true }).click();
    await form.locator("#handText").fill(text);
    await form.locator("#handItems").fill("Check the spare cups");
    await form.getByRole("button", { name: "Add checklist", exact: true }).click();
    await replay.promise;
    await page.waitForFunction(path => Object.keys(localStorage).some(key => key.startsWith("sfbb.queue.") && localStorage.getItem(key)?.includes(path)), path);
    const reply = page.waitForResponse(response => isCreate(response.request()));
    release.resolve();
    await (await reply).finished();
    await page.waitForFunction(path => !Object.keys(localStorage).some(key => key.startsWith("sfbb.queue.") && localStorage.getItem(key)?.includes(path)), path);
    const saved = (await (await post("/api/db/get", { path }, staff)).json()).data;
    assert.deepEqual(saved.items[item].done, done);
    await card.locator(".hand-check", { hasText: text }).getByText("1 of 1 complete").waitFor();
    assert.equal(await form.locator("#handText").inputValue(), "");
    const { docs } = await (await post("/api/db/query", { path: "handover" }, staff)).json();
    assert.deepEqual(docs.filter(doc => doc.data.text === text).map(doc => doc.id), [path.split("/").pop()]);
  } finally { release.resolve(); await context.close(); }
});

test("a delayed clear can't offer Undo at a different shop with a matching record ID", { timeout: 60000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const [name, value] = staff.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage();
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const path = "handover/same-id", cafePath = "sites/cafe/" + path;
  const at = Date.now(), day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const roastery = { text: "Roastery shelf to check", day, by: "web:Sam Staff", at, cleared: null };
  const cafe = { ...roastery, text: "Cafe shelf checked", cleared: { by: roastery.by, at } };
  await post("/api/db/set", { path, data: roastery }, staff);
  await post("/api/db/set", { path: cafePath, data: cafe }, staff);
  await page.route("**/api/db/update", async route => {
    const body = route.request().postDataJSON();
    if (body.path === path && body.patch?.cleared) { pending.resolve(); await release.promise; }
    return route.continue();
  });
  try {
    await page.goto(srv.base + "/?site=roastery#day");
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    const card = page.locator("#handCard");
    if (await card.locator("#handList").isHidden()) await card.locator(".sec").click();
    await card.getByRole("button", { name: "Clear note: " + roastery.text, exact: true }).click();
    await pending.promise;
    await page.getByRole("button", { name: "Site: Roastery. Change site" }).click();
    await page.locator("#siteList [data-site=cafe]").click();
    await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
    const saved = page.waitForResponse(response => response.url().endsWith("/api/db/update") && response.request().postDataJSON().path === path);
    release.resolve();
    const reply = await saved;
    assert.ok(reply.ok());
    await reply.finished();
    // Give the original write completion and its DOM update a turn after the network response.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const undo = page.locator("#toast").getByRole("button", { name: "Undo", exact: true });
    if (await undo.isVisible()) {
      await Promise.all([page.waitForResponse(response => response.url().endsWith("/api/db/update") && response.request().postDataJSON().path === cafePath), undo.click()]);
    }
    assert.deepEqual((await (await post("/api/db/get", { path: cafePath }, staff)).json()).data, cafe);
  } finally { release.resolve(); await context.close(); }
});
