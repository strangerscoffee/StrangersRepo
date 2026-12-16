import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const closeEnough = (first, second) => Math.abs(first - second) <= 1;

async function matchingActions(group, spacing = 8) {
  const { gap, actions } = await group.evaluate(container => ({
    gap: getComputedStyle(container).gap,
    actions: [...container.children].map(node => node.matches("details") ? node.querySelector(":scope > summary") : node)
      .filter(node => node?.matches(".btn") && node.getClientRects().length).map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height, corner: getComputedStyle(node).borderRadius };
    }),
  }));
  assert.ok(actions.length > 1, "a displayed action group has neighbouring actions");
  assert.equal(gap, spacing + "px");
  for (const [i, action] of actions.entries()) {
    assert.equal(action.corner, "10px");
    assert.ok(action.width >= 44 && action.height >= 44);
    assert.ok(closeEnough(action.width, actions[0].width) && closeEnough(action.height, actions[0].height), JSON.stringify(actions));
    if (i === 0) continue;
    const previous = actions[i - 1];
    if (closeEnough(action.y, previous.y)) assert.ok(closeEnough(action.x - previous.x - previous.width, spacing));
    else assert.ok(closeEnough(action.y - previous.y - previous.height, spacing));
  }
}

// Queue selectors have one shared track like the Customer directory.
// Ordinary action groups retain the full 8px button spacing.
async function matchingSelector(group) {
  await matchingActions(group, 2);
  const selected = group.locator("button[aria-pressed=true]");
  assert.equal(await selected.count(), 1);
  const surface = node => getComputedStyle(node).backgroundColor;
  assert.notEqual(await selected.evaluate(surface), await group.evaluate(surface));
}

test("Admin and Payment Hub use matching boxed actions and window spacing on phone and desktop", { timeout: 60_000 }, async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const company = { environment: "production", realmId: "1234567890", name: "Fixture QuickBooks", status: "connected", currency: "GBP" };
  const sync = { coveredFrom: "2026-01-01", coveredThrough: new Date().toISOString(), pending: false, stale: false };
  const summary = { receivedPence: 0, reservedPence: 0, availablePence: 0, heldPence: 0, reviewCount: 0 };

  for (const [width, colorScheme] of [[320, "dark"], [390, "light"], [1440, "light"]]) {
    const context = await openLocalBrowser(fixture, browser, { width, height: 900 }, true, { hasTouch: width < 1024 });
    try {
      await context.route(url => url.pathname === "/api/admin/wholesale/quickbooks/receipts", route => {
        return route.fulfill({ json: { company, sync, summary, receipts: [], count: 0, nextCursor: null } });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const capture = async name => {
        if (!process.env.WORKSPACE_CONTROL_SHOTS) return;
        await mkdir(process.env.WORKSPACE_CONTROL_SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.WORKSPACE_CONTROL_SHOTS, `${width}-workspace-${name}.jpg`), quality: 80 });
      };
      await page.goto(admin + "/#overview");
      const overview = page.locator(".admin-overview");
      await overview.waitFor();
      assert.equal(await overview.evaluate(node => getComputedStyle(node).gap), "12px");
      const search = page.getByRole("button", { name: "Search Admin" });
      assert.equal(await search.evaluate(node => getComputedStyle(node).borderRadius), "10px");
      await page.goto(admin + "/#activity");
      const activity = page.getByRole("group", { name: "Activity type" });
      await activity.waitFor();
      assert.equal(await activity.evaluate(node => getComputedStyle(node).gap), "8px");
      assert.equal(await activity.getByRole("button", { name: "Timeline" }).evaluate(node => getComputedStyle(node).borderRadius), "0px");
      await page.goto(admin + "/#people");
      await page.getByRole("button", { name: "Add person", exact: true }).click();
      const person = page.getByRole("dialog", { name: "Add a person" });
      await person.waitFor();
      await matchingActions(person.locator(".sheetform-actions > .row"));
      assert.equal(await person.locator(".sheetform-body").evaluate(node => getComputedStyle(node).paddingInlineStart), "16px");
      await page.keyboard.press("Escape");

      await page.goto(admin + "/#payment-hub/payments");
      const queues = page.getByRole("group", { name: "Receipt queues" });
      await queues.waitFor();
      await matchingSelector(queues);
      if (width <= 390) {
        const rows = await queues.getByRole("button").evaluateAll(buttons => {
          const rowCounts = new Map();
          for (const button of buttons) rowCounts.set(button.offsetTop, (rowCounts.get(button.offsetTop) || 0) + 1);
          return [...rowCounts.values()];
        });
        assert.deepEqual(rows, width === 320 ? [2, 2] : [4]);
      }
      const totals = await page.getByRole("button", { name: "Totals", exact: true }).evaluate(button => {
        const text = [...button.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
        const range = document.createRange();
        range.selectNodeContents(text);
        return { lines: range.getClientRects().length, height: button.offsetHeight };
      });
      assert.equal(totals.lines, 1);
      assert.ok(totals.height >= 44);
      await matchingActions(page.locator(".ph-receipts-footer"));
      await capture("payments");
      const nav = page.locator(".w-invoicing .iw-tabs a").first();
      assert.equal(await nav.evaluate(node => getComputedStyle(node).borderRadius), "0px");
      await page.getByRole("button", { name: "Export receipts", exact: true }).click();
      const exportDialog = page.getByRole("dialog", { name: "Export receipts" });
      await exportDialog.waitFor();
      await matchingActions(exportDialog.locator(".wi-foot > .row"));
      assert.equal(await exportDialog.locator(".wi-body").evaluate(node => getComputedStyle(node).paddingInlineStart), "16px");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.keyboard.press("Escape");

      await page.goto(admin + "/#payment-hub/invoices");
      const invoiceQueues = page.getByRole("group", { name: "Invoice queues" });
      await invoiceQueues.waitFor();
      await matchingSelector(invoiceQueues);
      await matchingActions(page.getByRole("navigation", { name: "Invoice account tools" }));
      await capture("invoices");
    } finally { await context.close(); }
  }
});
