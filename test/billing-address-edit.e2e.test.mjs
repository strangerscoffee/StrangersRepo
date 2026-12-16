// Billing & delivery's Billing address has an Edit link (the owner's request, 16 Dec 2026) to the billing policy, where
// a billing address of its own is saved; the account then shows it. Phone and iPad, light and dark.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN, customer;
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

const runs = [["phone", { width: 390, height: 844 }, "dark"], ["phone", { width: 320, height: 700 }, "light"], ["iPad", { width: 820, height: 1180 }, "light"], ["iPad", { width: 1180, height: 820 }, "dark"]];
for (const [label, viewport, scheme] of runs) test(`Billing address has an Edit link and saves on a ${label} ${viewport.width}px (${scheme})`, { timeout: 90000 }, async () => {
  const context = await browser.newContext({ viewport, colorScheme: scheme, isMobile: viewport.width < 500, hasTouch: viewport.width < 500 });
  const [name, value] = ADMIN.split("="); await context.addCookies([{ name, value, url: srv.base }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(srv.base + "/admin#crm/customers/" + encodeURIComponent("wholesale:" + customer.id) + "?source=wholesale&tab=billing");
    const edit = page.getByRole("link", { name: "Edit billing address" });
    await edit.waitFor({ timeout: 20000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "nothing spills sideways");
    const box = await edit.boundingBox(); assert.ok(box.height >= 24 && box.x + box.width <= viewport.width, "Edit is a tappable link on screen");
    await edit.click();
    const address = page.locator('#wBillingPolicy textarea[name="billingAddress"]');
    await address.waitFor({ timeout: 20000 });
    assert.equal(await address.inputValue(), "King Street", "starts from the main location");
    const line = `Accounts ${viewport.width} ${scheme}\n1 Ledger Lane`;
    await address.fill(line);
    await page.locator('#wBillingPolicy input[name="billingPostcode"]').fill("NR3 3AA");
    if (process.env.WHOLESALE_SCREENSHOT_DIR) { await address.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/billing-address-${label}-${viewport.width}-${scheme}.png` }); }
    await page.getByRole("button", { name: "Save billing policy" }).click();
    await page.locator("#toast").getByText("Billing policy saved.").waitFor();
    const policy = (await api("GET", `/api/admin/wholesale/customers/${customer.id}/billing`)).body;
    assert.deepEqual(policy.billing, { address: line, postcode: "NR3 3AA", source: "own" });
    await page.goto(srv.base + "/admin#crm/customers/" + encodeURIComponent("wholesale:" + customer.id) + "?source=wholesale&tab=billing");
    await page.getByText("1 Ledger Lane", { exact: false }).first().waitFor({ timeout: 20000 });
    await api("PUT", `/api/admin/wholesale/customers/${customer.id}/billing`, { ifVersion: policy.version, paymentTerms: policy.terms.id, paymentNote: policy.terms.note, accountsEmail: policy.accountsEmail, noInvoice: policy.noInvoice, hidePrices: policy.hidePrices, billingAddress: { address: "", postcode: "" } });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
