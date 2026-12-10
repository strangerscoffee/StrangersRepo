// Invoices raised by hand in QuickBooks and paired with orders show on the business's Billing tab, with a link to
// confirm the invoice's QuickBooks customer in Payment Hub. QuickBooks itself is stood
// in by the page's routes (the server side is covered by quickbooks-matches.test.mjs). Phone and iPad, light and dark.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN, customer;
const order = "WS-" + "A".repeat(32);
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sfbb_session=[\w-]/.test(value)) || "").split(";")[0];
async function api(method, path, body, cookie = ADMIN) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", origin: srv.base, ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${result}`);
  return { body: JSON.parse(result), cookie: cookieOf(response) };
}
before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  ADMIN = (await api("POST", "/api/auth/setup", { name: "Invoice Admin", username: "owner", password: "invoice-owner-password", code: SETUP_CODE }, null)).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  customer = (await api("POST", "/api/admin/wholesale/customers", { business: "The King's Centre", contact: "Fleur", email: "fleur@example.test", address: "King Street", postcode: "NR1 1PH", status: "Active" })).body.customer;
  for (const k of ["workspace", "customers", "sources.wholesale", "account.billing"]) await api("PUT", "/api/admin/crm/features/" + k, { enabled: true });
  srv.sql(`UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=${Date.now()}`);
  srv.sql(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,net_paid_pence,outstanding_pence,orders_json)
    VALUES('wholesale',1,'${customer.id}','The King''s Centre','the king''s centre','fleur@example.test','active',1,${Date.now()},NULL,NULL,'[]')`);
});
after(async () => { await browser?.close(); await srv?.stop(); });

const runs = [["phone", { width: 390, height: 844 }, "dark"], ["phone", { width: 390, height: 844 }, "light"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]];
for (const [label, viewport, scheme] of runs) test(`CRM sends a paired invoice to Payment Hub for QuickBooks confirmation on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
  srv.sql("DELETE FROM wholesale_invoiced_elsewhere; DELETE FROM quickbooks_matched_observations");
  srv.sql(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,doc_number,txn_date,total_pence,order_total_pence,actor,created_at)
    VALUES('${order}','${customer.id}','production','realm','58951','10234','2026-11-24',25200,25200,'Owner',${Date.now()})`);
  srv.sql(`INSERT INTO quickbooks_matched_observations(environment,realm_id,remote_id,status,outstanding_pence,due_date,sync_token,read_started_at,observed_at,ownership_issue,observed_customer_id,read_floor_at)
    VALUES('production','realm','58951','review',NULL,NULL,'3',${Date.now()},${Date.now()},'unverified','276',${Date.now()})`);
  const context = await browser.newContext({ viewport, colorScheme: scheme, isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const [name, value] = ADMIN.split("="); await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let confirmed = null;
  await page.route("**/account/quickbooks/check", route => route.fulfill({ json: {
    invoice: { orderId: order, number: "10234", date: "2026-11-24", totalPence: 25200, status: "unconfirmed", issue: "unverified", outstandingPence: null, canCheck: true },
    quickbooksCustomer: { id: "276", name: "The King's Centre" }, linkedTo: "", problem: "", canConfirm: true, linkNew: true } }));
  await page.route("**/account/quickbooks/confirm", route => {
    confirmed = route.request().postDataJSON();
    srv.sql(`UPDATE wholesale_invoiced_elsewhere SET remote_customer_id='276'`);
    srv.sql(`UPDATE quickbooks_matched_observations SET status='unpaid',outstanding_pence=25200,due_date='2026-12-24',ownership_issue=''`);
    return route.fulfill({ json: { saved: true, linked: true } });
  });
  try {
    await page.goto(srv.base + "/admin#crm/customers/" + encodeURIComponent("wholesale:" + customer.id) + "?source=wholesale&tab=billing");
    const review = page.getByRole("link", { name: "Open billing in Payment Hub" });
    await review.waitFor({ timeout: 20000 });
    assert.equal(await page.getByText("Invoice 10234").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing spills sideways");
    assert.ok(await review.evaluate(link => link.getBoundingClientRect().height < 60));
    await review.click();
    await page.waitForURL(url => {
      const [path, query] = url.hash.split("?");
      const scope = new URLSearchParams(query);
      return path === "#payment-hub/invoices" && scope.get("tool") === "account" && scope.get("customer") === customer.id && scope.get("branch") === "all";
    });
    const hubPanel = page.locator("#paymentHubAccount .ac-panel", { hasText: "Invoiced in QuickBooks" });
    try { await hubPanel.getByText("Invoice 10234").waitFor({ timeout: 10000 }); }
    catch (error) { throw new Error(await page.locator("#main").innerText(), { cause: error }); }
    await hubPanel.getByText("Not yet confirmed as this business's invoice", { exact: false }).waitFor();
    await hubPanel.locator(".ac-chip", { hasText: "Unconfirmed" }).waitFor();
    if (process.env.SHOT_DIR) await hubPanel.screenshot({ path: `${process.env.SHOT_DIR}/qb-panel-${viewport.width}-${scheme}.png` });
    const check = hubPanel.getByRole("button", { name: "Check QuickBooks" });
    await check.click();
    const dialog = page.locator("dialog.ac-dialog[open]");
    await dialog.getByText("The King's Centre (no. 276)").waitFor();
    await dialog.getByText("links The King's Centre to that QuickBooks customer", { exact: false }).waitFor();
    // The button keeps its words on one line and the row stays inside the panel.
    assert.ok(await check.evaluate(b => b.getBoundingClientRect().height < 60));
    await page.waitForTimeout(400);
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/qb-check-${viewport.width}-${scheme}.png` });
    await dialog.getByRole("button", { name: "Yes, it's The King's Centre" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(confirmed, { order, quickbooksCustomer: "276" });
    await page.getByText("Confirmed and linked to the QuickBooks customer.").waitFor();
    await hubPanel.locator(".ac-chip", { hasText: "Unpaid" }).waitFor();
    await hubPanel.getByText("£252.00 due", { exact: false }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
