import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { seedOverview } from "./admin-overview-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, admin;
const shots = process.env.ORDER_PAGING_SHOTS;
before(async () => {
  srv = await startServer();
  const response = await fetch(srv.base + "/api/auth/setup", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Fixture Admin", username: "owner", password: "owner-password", code: SETUP_CODE }),
  });
  assert.ok(response.ok);
  admin = response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(";")[0];
  await seedOverview(srv, admin);
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function open(width, handler) {
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 1000 }, reducedMotion: "reduce" });
  const [name, value] = admin.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage();
  let fixture;
  await page.route("**/api/admin/wholesale/orders?*", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("cursor")) {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      fixture = await response.json();
      assert.equal(fixture.orders.length, 3);
      return route.fulfill({ json: { ...fixture, orders: fixture.orders.slice(0, 1), nextCursor: "fixture-next" } });
    }
    assert.equal(params.get("cursor"), "fixture-next");
    return handler(route, { ...fixture, orders: fixture.orders.slice(1), nextCursor: null }, fixture.orders[0]);
  });
  await page.goto(srv.base + "/admin#wholesale");
  await page.getByRole("button", { name: "Load more orders" }).waitFor();
  return { context, page };
}

for (const [device, width] of [["phone", 390], ["desktop", 1440]]) {
  test(`Orders pagination does not take keyboard focus from Search on ${device}`, async () => {
    let start, resume;
    const started = new Promise(resolve => start = resolve), hold = new Promise(resolve => resume = resolve);
    const { context, page } = await open(width, async (route, json) => { start(); await hold; await route.fulfill({ json }); });
    try {
      await page.getByRole("button", { name: "Load more orders" }).press("Enter");
      await started;
      const search = page.getByRole("searchbox", { name: "Search wholesale orders" });
      await search.focus();
      await search.evaluate(input => input.scrollIntoView({ block: "center" }));
      resume();
      await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 3);
      if (shots) {
        await mkdir(shots, { recursive: true });
        await page.screenshot({ path: `${shots}/${device}.png` });
      }
      assert.equal(await search.evaluate(input => input === document.activeElement), true,
        "an older page finishes without moving focus out of Search");
      await page.keyboard.press("x");
      assert.equal(await search.inputValue(), "x", "typing continues in the same search field");
    } finally { resume(); await context.close(); }
  });
}

test("Orders pagination keeps focus on a rejected request and moves to the first new row after keyboard retry", async () => {
  let requests = 0, incoming, resume;
  const started = new Promise(resolve => incoming = resolve), hold = new Promise(resolve => resume = resolve);
  const { context, page } = await open(1440, async (route, json) => {
    if (++requests === 1) {
      incoming();
      await hold;
      return route.fulfill({ status: 503, json: { error: "Synthetic read failure." } });
    }
    await route.fulfill({ json });
  });
  try {
    const more = page.getByRole("button", { name: "Load more orders" });
    await more.press("Enter");
    await started;
    await page.keyboard.press("Enter");
    resume();
    await page.waitForFunction(() => !document.querySelector(".w-more button")?.hasAttribute("aria-busy"));
    assert.equal(requests, 1, "Enter again while pending does not send a second request");
    assert.equal(await more.evaluate(button => button === document.activeElement), true,
      "the failed request leaves the pagination button focused");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 3);
    assert.equal(requests, 2);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-act="wh-order"]')[1] === document.activeElement), true);
  } finally { resume(); await context.close(); }
});

for (const width of [390, 1440]) test(`A refresh already in flight keeps the Print menu and keyboard selection at ${width}px`, async () => {
  const { context, page } = await open(width, route => route.abort());
  let resume;
  const hold = new Promise(resolve => resume = resolve);
  try {
    await page.route("**/api/admin/wholesale/orders?*", async route => { await hold; await route.fallback(); });
    const request = page.waitForRequest("**/api/admin/wholesale/orders?*");
    const search = page.locator("#wq");
    await search.focus();
    await search.dispatchEvent("input");
    await request;
    await page.locator(".w-print-menu summary").press("Enter");
    const shown = page.locator('.w-print-menu [data-act="wh-print-shown"]');
    await shown.focus();
    const oldButton = await shown.elementHandle();
    resume();
    await page.waitForFunction(button => !button.isConnected, oldButton);
    await page.locator('#main[aria-busy="false"]').waitFor();
    assert.equal(await shown.isVisible(), true);
    assert.equal(await shown.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Escape");
    assert.equal(await shown.isVisible(), false);
    assert.equal(await page.locator(".w-print-menu summary").evaluate(el => el === document.activeElement), true);
  } finally { resume(); await context.close(); }
});

test("Orders pagination preserves open Print menu and its focused control", async () => {
  let incoming, resume;
  const started = new Promise(resolve => incoming = resolve), hold = new Promise(resolve => resume = resolve);
  const { context, page } = await open(1440, async (route, json) => { incoming(); await hold; await route.fulfill({ json }); });
  try {
    await page.getByRole("button", { name: "Load more orders" }).press("Enter");
    await started;
    await page.locator(".w-print-menu summary").press("Enter");
    const shown = page.getByRole("button", { name: "Print shown orders" });
    await shown.focus();
    resume();
    await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 3);
    assert.equal(await page.locator(".w-print-menu").getAttribute("open"), "");
    assert.equal(await shown.evaluate(button => button === document.activeElement), true);
  } finally { resume(); await context.close(); }
});


test("Overlapping pages update duplicates in place and keep focus after a duplicate-only final page", async () => {
  let requests = 0;
  const { context, page } = await open(1440, async (route, json, first) => {
    const isLast = ++requests === 2;
    await route.fulfill({ json: { ...json,
      orders: isLast ? [{ ...first, reference: "Fixture duplicate on last page" }] : [{ ...first, reference: "Fixture refreshed order" }, ...json.orders],
      nextCursor: isLast ? null : "fixture-next" } });
  });
  try {
    const rows = page.locator("[data-order-entry]");
    const first = await rows.first().getAttribute("data-order-entry");
    const more = page.getByRole("button", { name: "Load more orders" });
    await more.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 3);
    const seen = await rows.evaluateAll(entries => entries.map(entry => entry.dataset.orderEntry));
    assert.equal(seen[0], first);
    assert.equal(new Set(seen).size, 3, "overlap updates the existing order, not a second instance");
    assert.match(await rows.first().textContent(), /Fixture refreshed order/);
    assert.equal(await more.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Enter");
    await more.waitFor({ state: "detached" });
    assert.equal(requests, 2);
    assert.deepEqual(await rows.evaluateAll(entries => entries.map(entry => entry.dataset.orderEntry)), seen);
    assert.match(await rows.first().textContent(), /Fixture duplicate on last page/);
    assert.equal(await rows.last().locator("> button").evaluate(button => button === document.activeElement), true);
  } finally { await context.close(); }
});

test("Paging behind a phone order sheet keeps the unsaved note, focus and original opener", async () => {
  let incoming, resume;
  const started = new Promise(resolve => incoming = resolve), hold = new Promise(resolve => resume = resolve);
  const { context, page } = await open(390, async (route, json) => { incoming(); await hold; await route.fulfill({ json }); });
  try {
    await page.getByRole("button", { name: "Load more orders" }).press("Enter");
    await started;
    const opener = page.locator('[data-act="wh-order"]').first();
    const original = await opener.elementHandle();
    await opener.press("Enter");
    await page.getByRole("heading", { name: "Order details" }).waitFor();
    const note = page.getByRole("textbox", { name: "Internal note" });
    await note.fill("Unsaved fictional note");
    resume();
    await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 3);
    assert.equal(await note.inputValue(), "Unsaved fictional note");
    assert.equal(await note.evaluate(input => input === document.activeElement), true);
    await page.getByRole("button", { name: "Close order details" }).click();
    assert.equal(await original.evaluate(element => element === document.activeElement), true);
    await original.dispose();
  } finally { resume(); await context.close(); }
});


for (const pick of ["Select", "Select to print"]) {
  test(`Orders pagination restores ${pick} to the same toolbar position when counts change`, async () => {
    let incoming, resume;
    const started = new Promise(resolve => incoming = resolve), hold = new Promise(resolve => resume = resolve);
    const { context, page } = await open(1440, async (route, json) => {
      incoming();
      await hold;
      json.stats.statusCounts.New = (json.stats.statusCounts.New || 0) + 1;
      await route.fulfill({ json });
    });
    try {
      await page.getByRole("button", { name: "Load more orders" }).press("Enter");
      await started;
      if (pick === "Select to print") await page.locator(".w-print-menu summary").press("Enter");
      const control = page.getByRole("button", { name: pick, exact: true });
      await control.focus();
      const badge = '#wOrderStatus option[value="New"]';
      const beforeCount = Number((await page.locator(badge).textContent()).split(" · ")[1]);
      assert.ok(beforeCount > 0);
      resume();
      await page.waitForFunction(([selector, count]) => Number(document.querySelector(selector)?.textContent.split(" · ")[1]) === count, [badge, beforeCount + 1]);
      assert.equal(await control.evaluate(button => button === document.activeElement), true);
    } finally { resume(); await context.close(); }
  });
}
