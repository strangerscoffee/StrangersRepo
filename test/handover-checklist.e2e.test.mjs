// Checklist notes in Shop notes & handover (the owner's request, 3 Dec 2026): a title and items, each ticked on its own
// (green tick, struck through), "n of m complete" with a progress bar, items added, edited and removed later, progress
// carried over to later days, and anyone can clear it, ticked or not. Text notes work as before.
// Phone and iPad, light and dark. Run with `npm run test:e2e`.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { shiftEndTimestamp } from "../public/rota/staffing.js";
import { reviewedWeekWrite, startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

let srv, browser, ADMIN, STAFF;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
  return { body: j, cookie: cookieOf(r) };
}
const settings = { units: [], opening: [{ id: "o1", t: "Hands washed" }], closing: [], weekly: [], closedDays: [], hide: {}, info: {}, startDate: "2020-01-01", startSet: true };
const DAY = 86400000;

before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
  await call("POST", "/api/db/set", { path: "settings/main", data: settings });
  await call("POST", "/api/admin/users", { name: "Sam Staff", username: "sam.staff", role: "staff", password: "temporary-private-password" });
  STAFF = (await call("POST", "/api/auth/change", { username: "sam.staff", password: "temporary-private-password", newPassword: "sam-own-password-1" }, "")).cookie;
});
after(async () => { await browser?.close(); await srv?.stop(); });
beforeEach(async () => {
  const listing = await call("POST", "/api/db/query", { path: "handover" });
  for (const doc of listing.body.docs || []) await call("POST", "/api/db/delete", { path: "handover/" + doc.id });
});

async function staffContext(viewport, hasTouch, colorScheme) {
  const ctx = await browser.newContext({ viewport, colorScheme, hasTouch, isMobile: viewport.width < 1024 });
  const [name, value] = STAFF.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  return ctx;
}

const runs = [["compact-phone", { width: 320, height: 740 }, "light"], ["phone", { width: 390, height: 844 }, "light"], ["phone", { width: 390, height: 844 }, "dark"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"], ["desktop", { width: 1440, height: 900 }, "light"]];
for (const [label, viewport, scheme] of runs) test(`checklist notes on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
  // Left yesterday with one item already ticked: it carries over with its progress.
  await call("POST", "/api/db/set", { path: "handover/old", data: { kind: "checklist", text: "Bake list", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY, cleared: null,
    items: { x: { t: "Scones", n: 0, done: { by: "web:Will Owner", at: Date.now() - DAY } }, y: { t: "Flapjacks", n: 1, done: null } } } });
  await call("POST", "/api/db/set", { path: "handover/plain", data: { text: "Delivery expected tomorrow", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY - 1000, cleared: null } });
  const ctx = await staffContext(viewport, label !== "desktop", scheme);
  const page = await ctx.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(srv.base + "/");
    const card = page.locator("#handCard");
    await card.getByText("2 notes to pass on · Bake list").waitFor({ timeout: 20000 });
    if (await page.locator("#handList").isHidden()) await card.locator(".sec").click();
    const old = card.locator(".hand-check", { hasText: "Bake list" });
    await old.getByText("1 of 2 complete").waitFor();
    await card.locator(".hand-note", { hasText: "Delivery expected tomorrow" }).waitFor();

    // Another user's note updates while the add-item draft is open.
    await old.getByRole("button", { name: "Edit" }).click();
    const draft = old.getByPlaceholder("Add an item");
    const done = old.getByRole("button", { name: "Done", exact: true });
    const addItem = old.getByRole("button", { name: "Add item", exact: true });
    const updateDelivery = async (text) => {
      await call("POST", "/api/db/update", { path: "handover/plain", patch: { text } });
      await card.locator(".hand-note").getByText(text, { exact: true }).waitFor({ timeout: 45000 });
    };
    await draft.fill("Oat milk cartons");
    await draft.evaluate(input => input.setSelectionRange(4, 8, "backward"));
    await updateDelivery("Delivery confirmed");
    assert.deepEqual(await draft.evaluate(input => ({
      value: input.value,
      focused: document.activeElement === input,
      selection: [input.selectionStart, input.selectionEnd, input.selectionDirection],
    })), { value: "Oat milk cartons", focused: true, selection: [4, 8, "backward"] });

    await done.focus();
    await updateDelivery("Delivery delayed");
    assert.ok(await done.evaluate(button => document.activeElement === button));
    assert.equal(await draft.inputValue(), "Oat milk cartons");

    await draft.focus();
    await page.keyboard.press("Tab");
    assert.ok(await addItem.evaluate(button => document.activeElement === button));
    await updateDelivery("Delivery rescheduled");
    assert.ok(await addItem.evaluate(button => document.activeElement === button));
    assert.equal(await draft.inputValue(), "Oat milk cartons");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => [...document.querySelectorAll('[data-note="old"] .hand-item.editing input')].some(input => input.value === "Oat milk cartons"));
    await done.click();
    await old.getByText("1 of 3 complete").waitFor();

    // Make the owner's example checklist without leaving Today.
    await card.getByRole("button", { name: "Checklist", exact: true }).click();
    const form = card.locator("#handForm");
    const title = form.locator("#handText"), items = form.locator("#handItems"), add = form.locator("#handAdd");
    await title.focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "handItems");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "handAdd");
    const [f, t, i, a, picker] = await Promise.all([form, title, items, add, form.locator(".hand-kind")].map(el => el.boundingBox()));
    assert.ok([f, t, i, a, picker].every(Boolean));
    assert.ok(t.y + t.height <= i.y && i.y + i.height <= a.y, "title, items and submit appear in entry order");
    assert.ok([t, i, a].every(box => box.x >= f.x - 1 && box.x + box.width <= f.x + f.width + 1), "composer fits its card");
    assert.ok(a.height >= 44);
    if (viewport.width <= 520) {
      assert.ok(Math.abs(picker.width - f.width) <= 1 && Math.abs(a.width - f.width) <= 1, "mode switcher and submit fill the phone composer");
      for (const option of await form.locator(".hand-kind button").all()) assert.ok((await option.boundingBox()).height >= 44);
    }
    await title.fill("Stock run needed");
    await items.fill("Oat milk (6 cartons)\nWhole milk (4 bottles)\nTakeaway cups (12oz)\nTakeaway lids\nCleaning tablets\nKitchen roll");
    if (process.env.SHOT_DIR) {
      await items.blur();
      await items.evaluate(element => { element.scrollTop = 0; });
      await form.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.SHOT_DIR, `handover-composer-${label}-${scheme}-${viewport.width}.png`), animations: "disabled" });
    }
    await page.getByRole("button", { name: "Add checklist" }).click();
    const list = card.locator(".hand-check", { hasText: "Stock run needed" });
    await list.getByText("0 of 6 complete").waitFor();
    assert.equal(await page.locator("#handText").inputValue(), "");

    // Tick three: green ticks, struck through, progress follows.
    for (const item of ["Oat milk (6 cartons)", "Takeaway lids", "Kitchen roll"]) await list.getByLabel(item).check();
    await list.getByText("3 of 6 complete").waitFor();
    assert.equal(await list.locator(".progress").getAttribute("aria-valuenow"), "3");
    assert.equal(await list.locator(".hand-item.done").count(), 3);
    // Read in one go in the page: the list can be redrawn between finding an element and reading it.
    await page.waitForFunction(() => {
      const card = [...document.querySelectorAll("#handCard .hand-check")].find((c) => c.textContent.includes("Stock run needed"));
      const done = card ? [...card.querySelectorAll(".hand-item.done span")] : [];
      return done.length === 3 && done.every((e) => getComputedStyle(e).textDecorationLine === "line-through");
    });
    // Anyone can clear it, ticked or not; it says what's left.
    await list.getByText("Not every item is ticked yet").waitFor();
    await list.getByRole("button", { name: "Clear checklist: Stock run needed", disabled: false }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing spills sideways");
    // In the page: the card can be redrawn between finding it and scrolling to it.
    await page.evaluate(() => [...document.querySelectorAll("#handCard .hand-check")].find((c) => c.textContent.includes("Stock run needed"))?.scrollIntoView({ block: "center" }));
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `handover-checklist-${label}-${scheme}-${viewport.width}.png`) });

    // Edit: rename one, remove one, add one.
    await list.getByRole("button", { name: "Edit" }).click();
    const rename = list.locator(".hand-item.editing input").nth(1);
    await rename.fill("Whole milk (6 bottles)");
    await rename.press("Enter");
    await list.getByRole("button", { name: "Remove Cleaning tablets" }).click();
    await list.getByRole("button", { name: "Remove Cleaning tablets" }).waitFor({ state: "detached" });
    await list.getByPlaceholder("Add an item").fill("Blue roll");
    await list.getByRole("button", { name: "Add item" }).click();
    await page.waitForFunction(() => [...document.querySelectorAll("#handCard .hand-item.editing input")].some((i) => i.value === "Blue roll"));
    await list.getByRole("button", { name: "Done" }).click();
    await list.getByText("3 of 6 complete").waitFor();
    await list.getByLabel("Whole milk (6 bottles)").waitFor();

    // Tick the rest, then clear it; it stays on record.
    for (const item of ["Whole milk (6 bottles)", "Takeaway cups (12oz)", "Blue roll"]) await list.getByLabel(item).check();
    await list.getByText("6 of 6 complete").waitFor();
    await list.getByRole("button", { name: "Clear checklist: Stock run needed" }).click();
    await list.waitFor({ state: "detached" });
    const saved = (await call("POST", "/api/db/query", { path: "handover" })).body.docs.find((d) => d.data.text === "Stock run needed");
    assert.equal(saved.data.cleared.by, "web:Sam Staff");
    assert.equal(Object.values(saved.data.items).filter((i) => i && i.done).length, 6);
    // Text notes as before.
    await card.getByRole("button", { name: "Note", exact: true }).click();
    await page.locator("#handText").fill("Fridge 2 is noisy");
    await page.getByRole("button", { name: "Add note" }).click();
    await card.locator(".hand-note", { hasText: "Fridge 2 is noisy" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("Clear waits for this checklist's pending ticks and follows them into the offline queue", { timeout: 60000 }, async () => {
  const path = "handover/stock";
  const note = { kind: "checklist", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY, cleared: null,
    items: { cups: { t: "Count cups", n: 0, done: null }, lids: { t: "Count lids", n: 1, done: null } } };
  await call("POST", "/api/db/set", { path, data: { ...note, text: "Stock check" } });
  await call("POST", "/api/db/set", { path: "handover/other", data: { ...note, text: "Other list" } });
  const ctx = await staffContext({ width: 820, height: 1180 }, true, "light");
  const page = await ctx.newPage(), held = Promise.withResolvers(), release = Promise.withResolvers();
  let offline = true;
  await page.route("**/api/db/update", async route => {
    const body = route.request().postDataJSON();
    if (body.path === path && body.patch.items?.cups && offline) {
      held.resolve();
      await release.promise;
      return route.abort("connectionreset");
    }
    return route.continue();
  });
  try {
    await page.goto(srv.base + "/");
    const card = page.locator("#handCard"), list = card.locator("[data-note=stock]");
    await card.getByText(/2 notes to pass on/).waitFor();
    if (await page.locator("#handList").isHidden()) await card.locator(".sec").click();
    await list.getByLabel("Count cups").check();
    await held.promise;
    const lids = page.waitForResponse(r => r.url().endsWith("/api/db/update") && r.request().postDataJSON().patch.items?.lids);
    await list.getByLabel("Count lids").check();
    assert.ok((await lids).ok());
    await list.getByText("2 of 2 complete").waitFor();
    const clear = list.getByRole("button", { name: "Clear checklist: Stock check" });
    assert.ok(await clear.isDisabled());
    assert.ok(await card.getByRole("button", { name: "Clear checklist: Other list" }).isEnabled());
    release.resolve();
    await clear.click();
    await list.waitFor({ state: "detached" });
    const queued = await page.evaluate(path => Object.entries(localStorage)
      .filter(([key, raw]) => key.startsWith("sfbb.queue.") && raw.includes(path))
      .map(([, raw]) => JSON.parse(raw)).sort((a, b) => a.queuedAt - b.queuedAt).map(w => Object.keys(w.patch)), path);
    assert.deepEqual(queued, [["items"], ["cleared"]]);
    const cleared = page.waitForResponse(r => r.url().endsWith("/api/db/update") && r.request().postDataJSON().patch.cleared);
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    assert.ok((await cleared).ok());
    const saved = (await call("POST", "/api/db/get", { path })).body.data;
    assert.equal(saved.cleared.by, "web:Sam Staff");
    for (const item of Object.values(saved.items)) assert.equal(item.done.by, "web:Sam Staff");
  } finally { release.resolve(); await ctx.close(); }
});

for (const [label, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`keeps a checklist draft visible on a ${label} when a new note arrives`, { timeout: 90000 }, async () => {
    const at = Date.now() - DAY;
    const note = { day: "2026-01-01", by: "web:Will Owner", cleared: null };
    for (const [id, text, item, offset] of [["prep", "Prep list", "Scones", 0], ["closing", "Closing list", "Sweep", 2000]]) {
      await call("POST", "/api/db/set", { path: "handover/" + id, data: { ...note, at: at + offset, kind: "checklist", text,
        items: { first: { t: item, n: 0, done: null } } } });
    }
    await call("POST", "/api/db/set", { path: "handover/delivery", data: { ...note, at: at + 1000, text: "Delivery expected tomorrow" } });

    const ctx = await staffContext(viewport, label === "phone");
    const page = await ctx.newPage();
    try {
      await page.goto(srv.base + "/");
      const card = page.locator("#handCard");
      await card.getByText("3 notes to pass on · Closing list", { exact: true }).waitFor({ timeout: 20000 });
      if (await page.locator("#handList").isHidden()) await card.locator(".sec").click();
      const prep = card.locator(".hand-check", { hasText: "Prep list" });
      await prep.getByRole("button", { name: "Edit" }).click();
      const draft = prep.getByRole("textbox", { name: "New item for Prep list" });
      const draftState = () => draft.evaluate(input => ({
        value: input.value,
        focused: document.activeElement === input,
        selection: [input.selectionStart, input.selectionEnd, input.selectionDirection],
      }));
      const expectedDraft = { value: "Oat milk cartons", focused: true, selection: [4, 8, "backward"] };
      await draft.pressSequentially("Oat milk cartons");
      await draft.evaluate(input => input.setSelectionRange(4, 8, "backward"));

      await call("POST", "/api/db/set", { path: "handover/urgent", data: { ...note, at: at + 3000, text: "Cup delivery moved" } });
      await card.getByText("4 notes to pass on · Cup delivery moved", { exact: true }).waitFor({ timeout: 45000 });
      await card.locator(".hand-note").getByText("Cup delivery moved", { exact: true }).waitFor();
      assert.ok(await draft.isVisible(), "the open checklist editor stays visible when it falls below the newest three notes");
      assert.deepEqual(await draftState(), expectedDraft);
      assert.equal(await card.locator(".hand-note").count(), 4);
      assert.equal(await card.getByRole("button", { name: /^Show \d+ more$/ }).count(), 0);

      await call("POST", "/api/db/set", { path: "handover/machine", data: { ...note, at: at + 4000, text: "Grinder serviced" } });
      const delivery = card.getByText("Delivery expected tomorrow", { exact: true });
      const showOne = card.getByRole("button", { name: "Show 1 more", exact: true });
      await showOne.waitFor({ timeout: 45000 });
      assert.equal(await delivery.count(), 0);
      assert.deepEqual(await draftState(), expectedDraft);
      await showOne.click();
      await delivery.waitFor();
      await card.getByRole("button", { name: "Show fewer", exact: true }).click();
      await delivery.waitFor({ state: "detached" });
      await showOne.waitFor();
      await draft.focus();
      assert.deepEqual(await draftState(), expectedDraft);

      await page.keyboard.type("cream");
      await page.keyboard.press("Enter");
      await prep.getByText("0 of 2 complete", { exact: true }).waitFor();
      const saved = (await call("POST", "/api/db/query", { path: "handover" })).body.docs;
      assert.deepEqual(saved.filter(doc => doc.data.kind === "checklist").map(doc => [
        doc.id, Object.values(doc.data.items).map(item => item.t).sort(),
      ]).sort(), [["closing", ["Sweep"]], ["prep", ["Oat cream cartons", "Scones"]]]);

      await prep.getByRole("button", { name: "Done", exact: true }).focus();
      await page.keyboard.press("Enter");
      await prep.waitFor({ state: "detached" });
      const showTwo = card.getByRole("button", { name: "Show 2 more", exact: true });
      assert.ok(await showTwo.evaluate(button => document.activeElement === button));
      await page.keyboard.press("Enter");
      await prep.getByLabel("Oat cream cartons", { exact: true }).waitFor();
      assert.equal(await draft.count(), 0);
    } finally { await ctx.close(); }
  });

  test(`discards a checklist item rename on a ${label} when another user clears it`, { timeout: 90000 }, async () => {
    const at = Date.now() - DAY;
    const note = { day: "2026-01-01", by: "web:Will Owner", cleared: null };
    const path = "handover/stock";
    await call("POST", "/api/db/set", { path, data: { ...note, at, kind: "checklist", text: "Stock check",
      items: { beans: { t: "Count beans", n: 0, done: null } } } });
    await call("POST", "/api/db/set", { path: "handover/delivery", data: { ...note, at: at + 1000, text: "Delivery expected tomorrow" } });

    const ctx = await staffContext(viewport, label === "phone");
    try {
      const page = await ctx.newPage();
      await page.goto(srv.base + "/");
      const card = page.locator("#handCard");
      await card.getByText("2 notes to pass on · Delivery expected tomorrow", { exact: true }).waitFor({ timeout: 20000 });
      if (await page.locator("#handList").isHidden()) await card.locator(".sec").click();
      const stock = card.locator(".hand-check", { hasText: "Stock check" });
      await stock.getByRole("button", { name: "Edit" }).click();
      await stock.getByRole("textbox", { name: "Item", exact: true }).fill("Count spare beans");

      const cleared = { by: note.by, at: Date.now() };
      await call("POST", "/api/db/update", { path, patch: { cleared } });
      await card.getByText("1 note to pass on · Delivery expected tomorrow", { exact: true }).waitFor({ timeout: 45000 });
      assert.equal(await stock.count(), 0, "a cleared checklist's edit controls are removed on the live update");
      await page.keyboard.press("Enter");
      const { body } = await call("POST", "/api/db/query", { path: "handover" });
      const saved = body.docs.find(doc => doc.id === "stock").data;
      assert.deepEqual(saved.cleared, cleared);
      assert.equal(saved.items.beans.t, "Count beans");
    } finally { await ctx.close(); }
  });
}

test("the next published shift carries only this shop's unfinished handover and keeps the same checklist", { timeout: 90000 }, async () => {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format();
  const midnight = shiftEndTimestamp({ day, end: "00:00" }) * 1000;
  const elapsed = Date.now() - midnight;
  const week = new Date(Date.parse(day + "T12:00:00Z") - ((new Date(day + "T12:00:00Z").getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
  const person = (await call("GET", "/api/rota/me")).body.user.id;
  const note = { day, by: "web:Will Owner", at: elapsed > 60000 ? midnight : midnight - 1, cleared: null };
  await call("POST", "/api/db/set", { path: "sites/cafe/settings/main", data: settings });
  await call("POST", "/api/db/set", { path: "handover/carried", data: { ...note, text: "Restock by closing", kind: "checklist", items: {
    a: { t: "Lids", n: 0, done: { by: note.by, at: note.at } }, b: { t: "Cups", n: 1, done: null },
  } } });
  await call("POST", "/api/db/set", { path: "sites/cafe/handover/carried", data: { ...note, text: "Only at Cafe" } });
  await call("POST", "/api/rota/shifts", { site: "roastery", day, start: elapsed > 60000 ? "00:01" : "00:00", end: "23:59", userId: person });
  await reviewedWeekWrite((method, path, body) => call(method, "/api/" + path, body), "rota/week/publish", { week });
  const read = async site => (await call("GET", "/api/rota/today?handover=1&site=" + site, undefined, STAFF)).body;
  const result = await read("roastery");
  assert.deepEqual(result.carriedHandovers, ["carried"]);
  assert.deepEqual(result.shifts, []);
  assert.deepEqual((await read("cafe")).carriedHandovers, []);

  for (const width of [390, 1440]) {
    const ctx = await staffContext({ width, height: 844 }, width < 1024, "light");
    try {
      const page = await ctx.newPage();
      await page.goto(srv.base + "/");
      const list = page.locator("#handCard");
      const checklist = list.locator("[data-note=carried]");
      await checklist.getByText(/Carried forward/).waitFor();
      assert.equal(await checklist.getByRole("checkbox", { name: "Lids" }).isChecked(), true);
      assert.equal(await checklist.getByRole("checkbox", { name: "Cups" }).isChecked(), false);
      assert.equal(await list.getByText("Only at Cafe").count(), 0);
      if (process.env.SHOT_DIR) await list.screenshot({ path: join(process.env.SHOT_DIR, `handover-carried-${width}.png`) });
      if (width === 1440) {
        await checklist.getByRole("checkbox", { name: "Cups" }).check();
        await checklist.getByText("2 of 2 complete").waitFor();
        await checklist.getByRole("button", { name: "Clear checklist: Restock by closing" }).click();
        await checklist.waitFor({ state: "detached" });
      }
    } finally { await ctx.close(); }
  }
  assert.deepEqual((await read("roastery")).carriedHandovers, []);
  const other = (await call("POST", "/api/db/get", { path: "sites/cafe/handover/carried" }, STAFF)).body;
  assert.equal(other.data.cleared, null);
});

test("A slow tick cannot overtake a later untick on the same handover item", { timeout: 60000 }, async () => {
  const path = "handover/rapid";
  await call("POST", "/api/db/set", { path, data: { kind: "checklist", text: "Ordering fixture", day: "2026-01-01",
    by: "web:Will Owner", at: Date.now() - DAY, cleared: null, items: { milk: { t: "Order milk", n: 0, done: null }, tea: { t: "Order tea", n: 1, done: null } } } });
  const ctx = await staffContext({ width: 390, height: 844 }, true, "light");
  const page = await ctx.newPage(), held = Promise.withResolvers(), resume = Promise.withResolvers(), writes = [];
  await page.route("**/api/db/update", async route => {
    const { patch } = route.request().postDataJSON();
    if (patch.items?.milk) {
      writes.push(!!patch.items.milk.done);
      if (writes.length === 1) { held.resolve(); await resume.promise; }
    }
    await route.continue();
  });
  try {
    await page.goto(srv.base + "/");
    const card = page.locator("#handCard");
    await card.getByText(/Ordering fixture/).first().waitFor();
    if (await page.locator("#handList").isHidden()) await card.locator(".sec").click();
    const milk = card.getByLabel("Order milk");
    await milk.check();
    await held.promise;
    await milk.uncheck();
    const tea = page.waitForResponse(r => r.url().endsWith("/api/db/update") && r.request().postDataJSON().patch.items?.tea);
    await card.getByLabel("Order tea").check();
    await tea;
    assert.deepEqual(writes, [true], "other items can save while milk waits its turn");
    const untick = page.waitForResponse(r => r.url().endsWith("/api/db/update") && r.request().postDataJSON().patch.items?.milk?.done === null);
    resume.resolve();
    assert.ok((await untick).ok());
    assert.deepEqual(writes, [true, false]);
    const saved = (await call("POST", "/api/db/get", { path })).body.data;
    assert.equal(saved.items.milk.done, null);
    assert.ok(saved.items.tea.done);
  } finally { resume.resolve(); await ctx.close(); }
});
