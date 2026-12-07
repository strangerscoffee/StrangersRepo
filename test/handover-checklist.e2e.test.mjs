// Checklist notes in Shop notes & handover (the owner's request, 3 Dec 2026): a title and items, each ticked on its own
// (green tick, struck through), "n of m complete" with a progress bar, items added, edited and removed later, progress
// carried over to later days, and anyone can clear it, ticked or not. Text notes work as before.
// Phone and iPad, light and dark. Run with `npm run test:e2e`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";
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

const runs = [["compact-phone", { width: 320, height: 740 }, "light"], ["phone", { width: 390, height: 844 }, "light"], ["phone", { width: 390, height: 844 }, "dark"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"], ["desktop", { width: 1440, height: 900 }, "light"]];
for (const [label, viewport, scheme] of runs) test(`checklist notes on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
  const listing = await call("POST", "/api/db/query", { path: "handover" });
  for (const doc of listing.body.docs || []) await call("POST", "/api/db/delete", { path: "handover/" + doc.id });
  // Left yesterday with one item already ticked: it carries over with its progress.
  await call("POST", "/api/db/set", { path: "handover/old", data: { kind: "checklist", text: "Bake list", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY, cleared: null,
    items: { x: { t: "Scones", n: 0, done: { by: "web:Will Owner", at: Date.now() - DAY } }, y: { t: "Flapjacks", n: 1, done: null } } } });
  await call("POST", "/api/db/set", { path: "handover/plain", data: { text: "Delivery expected tomorrow", day: "2026-01-01", by: "web:Will Owner", at: Date.now() - DAY - 1000, cleared: null } });
  const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: label !== "desktop", isMobile: viewport.width < 1024 });
  const [name, value] = STAFF.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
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
    assert.ok(await list.getByRole("button", { name: "Clear checklist: Stock run needed" }).isEnabled());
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
