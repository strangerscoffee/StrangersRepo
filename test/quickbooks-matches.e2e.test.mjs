// "Match with QuickBooks" in Admin → Invoicing → Create batch. The page route stands in for QuickBooks Live.
// The server's pairing and recording are covered by quickbooks-matches.test.mjs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { selectInvoiceView, selectWholesaleSection } from "./admin-workspace-helpers.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value)) || "").split(";")[0];
async function api(method, path, body, cookie = ADMIN) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return { body: result, cookie: cookieOf(response) };
}
before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  ADMIN = (await api("POST", "/api/auth/setup", { name: "Invoice Admin", username: "owner", password: "invoice-owner-password", code: SETUP_CODE }, null)).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function buyer(name) {
  const username = name.toLowerCase().replace(/\W+/g, "");
  const customer = (await api("POST", "/api/admin/wholesale/customers", { business: name, contact: "Sam", email: username + "@example.test", address: "1 Road", postcode: "NR1 1AA", status: "Active" })).body.customer;
  const account = (await api("POST", `/api/admin/wholesale/customers/${customer.id}/account`, { username })).body;
  const cookie = (await api("POST", "/api/wholesale/auth/change-password", { username, password: account.temporaryPassword, newPassword: username + "-password" }, null)).cookie;
  const profile = (await api("GET", "/api/wholesale/session", undefined, cookie)).body.customer;
  return { cookie, version: profile.version };
}

async function dispatched(account, quantity, reference = "") {
  const order = (await api("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), customerVersion: account.version, delivery: "Roastery collection",
    reference, lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity, price: 1800 }] }, account.cookie)).body.order;
  return (await api("PATCH", `/api/admin/wholesale/orders/${order.id}`, { ifVersion: order.version, status: "Dispatched", customerId: order.customerId, note: "" })).body.order;
}

test("orders invoiced by hand in QuickBooks are matched and marked, without issuing or emailing", { timeout: 120000 }, async () => {
  const cafe = await dispatched(await buyer("Cafe Soul"), 2), grocer = await dispatched(await buyer("The Green Grocers"), 3);
  const tester = await dispatched(await buyer("Test Account"), 1);
  const weekly = await buyer("Weekly Café");
  const first = await dispatched(weekly, 3, "Weekly A"), second = await dispatched(weekly, 3, "Weekly B");
  assert.equal(first.totalPence, second.totalPence);
  const remote = (id, number, total, date) => ({ id, number, date, totalPence: total, balancePence: total, customerId: "q", customerName: "" });
  const entry = (o, match, invoice, candidates = [], candidateCount = candidates.length) => ({ orderId: o.id, version: o.version, customerId: o.customerId,
    business: o.business, orderReference: o.reference, totalPence: o.totalPence, createdAt: o.createdAt, dispatchedAt: o.dispatchedAt, onTab: false,
    match, invoice, candidates, candidateCount });
  const weeklyInvoice = remote("58949", "10232", first.totalPence, "2026-11-24");
  const sameNumber = { ...weeklyInvoice, id: "58950" };
  const suggestions = [entry(cafe, "exact", remote("58925", "10224", cafe.totalPence, "2026-11-21")),
    entry(grocer, "amount", remote("58938", "10231", grocer.totalPence - 500, "2026-11-23")), entry(tester, "none", null),
    entry(first, "ambiguous", null, [weeklyInvoice, sameNumber], 3), entry(second, "ambiguous", null, [weeklyInvoice])];
  for (const [width, height, scheme] of [[390, 844, "dark"], [1440, 900, "light"]]) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, isMobile: width < 500, hasTouch: width < 500 });
    const [name, value] = ADMIN.split("="); await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const posted = [];
    await page.route("**/invoicing/quickbooks-matches*", async route => {
      if (route.request().method() === "GET") {
        const { searchParams } = new URL(route.request().url());
        const after = searchParams.get("after"), limit = Number(searchParams.get("limit") || 200);
        const extra = remote("58951", "10233", first.totalPence, "2026-11-26");
        const pageSuggestions = limit === 100 ? [...suggestions.slice(0, 3), entry(first, "ambiguous", null, [weeklyInvoice, sameNumber, extra]), suggestions.at(-1)] : suggestions;
        const review = after ? { suggestions: [], complete: false, limit } : { suggestions: pageSuggestions, complete: true, limit, review: "fixture-review", next: "next-page" };
        return route.fulfill({ json: { company: "Example Coffee Ltd", ...review } });
      }
      posted.push(route.request().postDataJSON());
      if (posted.length === 1) return route.fulfill({ status: 503, json: { message: "QuickBooks review could not be saved. Try again." } });
      return route.fulfill({ json: { recorded: posted.at(-1).matches.length } });
    });
    try {
      await page.goto(srv.base + "/admin#wholesale");
      await selectWholesaleSection(page, "invoices");
      await selectInvoiceView(page, "today");
      await page.getByRole("button", { name: "Hide figures", exact: true }).click();
      await page.locator('[data-act="wh-invoice-batch"]').first().click();
      await page.locator("#iwBatchPicker").waitFor();
      await page.getByRole("button", { name: "Match with QuickBooks" }).click();
      const sheet = page.locator("#iwQbMatches");
      await sheet.waitFor();
      const mask = page.locator("html[data-hide-figures]");
      const hiddenHint = sheet.getByText("Show figures to choose an invoice.", { exact: true });
      const choiceControls = sheet.locator("select[name=invoice-choice]");
      const checkboxDetails = sheet.locator(".wi-check .tx");
      const sheetTitle = sheet.getByRole("heading", { name: "Match with QuickBooks" });
      assert.equal(await mask.count(), 1);
      assert.equal(await hiddenHint.count(), 2);
      assert.equal(await hiddenHint.first().isVisible(), true);
      assert.equal(await choiceControls.count(), 2);
      assert.equal(await sheet.getByRole("combobox").count(), 0);
      assert.equal(await choiceControls.evaluateAll(controls => controls.every(control => {
        control.focus();
        return control.getClientRects().length === 0 && document.activeElement !== control;
      })), true, "the native pickers cannot be opened while figures are hidden");
      assert.deepEqual(await checkboxDetails.evaluateAll(rows => rows.map(row => getComputedStyle(row).filter)), ["blur(7px)", "blur(7px)"]);
      if (process.env.SHOT_DIR) {
        await hiddenHint.first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.SHOT_DIR}/qb-matches-masked-${width}-${scheme}.png` });
      }
      await sheetTitle.press("h");
      await mask.waitFor({ state: "detached" });
      await choiceControls.first().waitFor();
      assert.equal(await hiddenHint.first().isVisible(), false);
      await page.waitForFunction(() => [...document.querySelectorAll("#iwQbMatches .wi-check .tx")]
        .every(row => getComputedStyle(row).filter === "none"));

      await sheet.getByRole("button", { name: "Next orders" }).click();
      await sheet.getByText("This date range contains too many orders or QuickBooks invoices", { exact: false }).waitFor();
      assert.equal(await sheet.getByRole("button", { name: "Mark as already invoiced" }).count(), 0);
      await sheet.getByRole("button", { name: "Previous orders" }).click();
      await sheet.getByRole("button", { name: "Next orders" }).waitFor();
      const boxes = sheet.locator("[name=match]");
      assert.equal(await boxes.count(), 2, "ambiguous and unmatched orders have no checkbox");
      assert.deepEqual([await boxes.nth(0).isChecked(), await boxes.nth(1).isChecked()], [true, false], "a different total starts unticked");
      assert.match(await sheet.innerText(), /Nothing is sent to customers, and nothing changes in QuickBooks/);
      assert.match(await sheet.innerText(), /Not found in QuickBooks[\s\S]*Test Account/);
      const firstChoice = sheet.getByRole("combobox", { name: /QuickBooks invoice Weekly Café Order Weekly A/ });
      const secondChoice = sheet.getByRole("combobox", { name: /QuickBooks invoice Weekly Café Order Weekly B/ });
      await firstChoice.waitFor();
      assert.deepEqual([await firstChoice.inputValue(), await secondChoice.inputValue()], ["", ""]);
      assert.equal(await firstChoice.getByRole("option", { name: /10232.*Invoice ID 58949.*24 Nov 2026/ }).count(), 1);
      assert.equal(await firstChoice.getByRole("option", { name: /10232.*Invoice ID 58950.*24 Nov 2026/ }).count(), 1);
      await sheet.getByText(/Showing 2 of 3 possible invoices/).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await firstChoice.evaluate(control => {
        const box = control.getBoundingClientRect(), body = control.closest(".wi-body").getBoundingClientRect();
        return box.height >= 44 && box.left >= body.left && box.right <= body.right;
      }), true, "the invoice choice fits and has a full touch target");
      await sheet.getByRole("button", { name: "Review fewer orders" }).click();
      await firstChoice.getByRole("option", { name: /10233.*26 Nov 2026/ }).waitFor({ state: "attached" });
      assert.deepEqual([await firstChoice.inputValue(), await secondChoice.inputValue()], ["", ""]);
      await boxes.nth(0).uncheck();
      assert.equal(await sheet.getByRole("button", { name: "Mark as already invoiced" }).isDisabled(), true);

      await firstChoice.selectOption(weeklyInvoice.id);
      await secondChoice.selectOption(weeklyInvoice.id);
      await sheet.getByRole("alert").filter({ hasText: /Clear the duplicate selections/ }).waitFor();
      assert.deepEqual([await firstChoice.getAttribute("aria-invalid"), await secondChoice.getAttribute("aria-invalid")], ["true", "true"]);
      assert.equal(await sheet.getByRole("button", { name: "Mark 2 orders as already invoiced" }).isDisabled(), true);
      assert.deepEqual(posted, []);

      const [chosen, cleared, order] = width < 500 ? [secondChoice, firstChoice, second] : [firstChoice, secondChoice, first];
      await cleared.selectOption("");
      await sheetTitle.press("h");
      await mask.waitFor();
      assert.equal(await sheet.getByRole("combobox").count(), 0);
      await sheetTitle.press("h");
      await mask.waitFor({ state: "detached" });
      assert.deepEqual([await chosen.inputValue(), await cleared.inputValue()], [weeklyInvoice.id, ""], "the screen mask preserves selections");
      const submit = sheet.getByRole("button", { name: "Mark 1 order as already invoiced" });
      if (process.env.SHOT_DIR) {
        await chosen.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.SHOT_DIR}/qb-matches-${width}-${scheme}.png` });
      }
      await submit.click();
      await sheet.getByRole("alert").filter({ hasText: /QuickBooks review could not be saved/ }).waitFor();
      assert.deepEqual([await chosen.inputValue(), await cleared.inputValue()], [weeklyInvoice.id, ""]);
      assert.equal(await submit.isEnabled(), true);
      await submit.click();
      await page.locator("#iwBatchPicker").waitFor();
      const expected = { matches: [{ orderId: order.id, version: order.version, remoteId: weeklyInvoice.id }], review: "fixture-review", after: null, limit: 100 };
      assert.deepEqual(posted, [expected, expected]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});
