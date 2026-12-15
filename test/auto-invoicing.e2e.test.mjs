import { openPaymentHub, selectInvoiceView } from "./admin-workspace-helpers.mjs";
// Admin Invoice settings and Payment Hub: three switches (each needing the one before), what's waiting with
// its reason, Try again / Do by hand. Phone, iPad and desktop, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { body: data, cookie: cookieOf(r) };
}
before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const current = (await call("GET", "/api/admin/wholesale/invoice-settings")).body;
  await call("PUT", "/api/admin/wholesale/invoice-settings", { ...current.settings, ifVersion: current.version, seller: { legalName: "TEST Supplier Limited", address: "1 Test Street\nNorwich NR1 1AA", vatNumber: "TEST-GB123456789", companyNumber: "", email: "", phone: "" }, priceBasis: "inclusive", vatRates: [{ id: "zero", label: "Zero", basisPoints: 0 }, { id: "standard", label: "Standard", basisPoints: 2000 }], defaultCoffeeRateId: "zero", deliveryRateId: "standard", invoicePrefix: "TEST-", firstInvoiceNumber: 1000, paymentInstructions: "TEST instructions only.", confirmed: true });
  // Something held, to show with its reason.
  const at = Date.now();
  srv.sql(`INSERT INTO wholesale_auto_invoices(source,customer_id,business,state,reason,retry_at,created_at,updated_at) VALUES('order:WS-${"A".repeat(32)}','x','Held Up Café','held','QuickBooks: Review valid invoice, supply and explicit due dates before exporting.',${at + 3600000},${at},${at})`);
});
after(async () => { await b?.close(); await srv?.stop(); });

for (const [screen, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["iPad", { width: 1180, height: 820 }, false], ["desktop", { width: 1440, height: 900 }, false]]) for (const scheme of ["light", "dark"]) {
  test(`Automatic invoicing switches on a ${screen} (${scheme})`, async () => {
    const ctx = await b.newContext({ viewport, isMobile, hasTouch: isMobile, colorScheme: scheme });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale");
    await openPaymentHub(p);
    // The held one shows why, with its buttons.
    await p.getByRole("link", { name:"Automatic invoices", exact:true }).click();
    await p.getByRole("button", { name:/Held Up Café/ }).click();
    const held = p.locator('.wi-auto-item[data-state="held"]');
    assert.match(await held.textContent(), /Held Up Café/); assert.match(await held.textContent(), /due dates/);
    for (const name of ["Try again", "Do by hand"]) { const box = await held.getByRole("button", { name }).boundingBox(); assert.ok(box && box.x + box.width <= viewport.width + 1 && box.height >= 30, name + " fits"); }
    await p.goto(srv.base + "/admin#settings/invoices");
    const panel = p.locator(".wi-auto");
    await panel.waitFor();
    const sw = (id) => p.locator(`[data-act="wh-invoice-auto"][data-id="${id}"]`);
    // Start from off (each run).
    const s = (await call("GET", "/api/admin/wholesale/auto-invoicing")).body;
    if (s.settings.issue) { await call("PUT", "/api/admin/wholesale/auto-invoicing", { ifVersion: s.version, issue: false, quickbooks: false, email: false }); await p.reload(); await panel.waitFor(); }
    assert.equal(await sw("issue").getAttribute("aria-checked"), "false");
    assert.ok(await sw("quickbooks").isDisabled(), "needs invoices on first");
    assert.ok(await sw("email").isDisabled());
    await sw("issue").click();
    await p.locator('[data-act="wh-invoice-auto"][data-id="issue"][aria-checked="true"]').waitFor();
    assert.match(await panel.textContent(), /On since/);
    assert.ok(!(await sw("quickbooks").isDisabled()));
    await sw("quickbooks").click();
    await p.getByRole("button", { name: "Enable automatic posting", exact: true }).click();
    await p.locator('[data-act="wh-invoice-auto"][data-id="quickbooks"][aria-checked="true"]').waitFor();
    assert.match(await panel.textContent(), /Sent as Admin/);
    const panelBox = await panel.boundingBox(); assert.ok(panelBox.x >= 0 && panelBox.x + panelBox.width <= viewport.width + 1, "panel fits");
    if (process.env.SHOT_DIR) { await panel.scrollIntoViewIfNeeded(); await p.screenshot({ path: `${process.env.SHOT_DIR}/auto-invoicing-${screen}-${scheme}.png`, fullPage: true }); }
    // Switching invoices off switches the rest off.
    await sw("issue").click();
    await p.locator('[data-act="wh-invoice-auto"][data-id="issue"][aria-checked="false"]').waitFor();
    assert.equal(await sw("quickbooks").getAttribute("aria-checked"), "false");
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

// With the invoice settings unfinished, Invoicing shows a set-up card beside the list on wide screens; Automatic
// invoicing still spans the full width (it was squeezed into the narrow column).
test("Automatic invoicing is full width while the invoice settings are unfinished", async () => {
  srv.sql("UPDATE wholesale_invoice_settings SET data=json_set(data,'$.confirmed',json('false')) WHERE id=1");
  try {
    for (const scheme of ["light", "dark"]) {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
      const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
      const p = await ctx.newPage();
      await p.goto(srv.base + "/admin#wholesale");
      await openPaymentHub(p);
      await selectInvoiceView(p, "invoices");
      await p.locator(".wi-setup").waitFor();
      await p.goto(srv.base + "/admin#settings/invoices");
      const panel = p.locator(".wi-auto"); await panel.waitFor();
      const [box, page] = [await panel.boundingBox(), await p.locator(".wi-workspace").boundingBox()];
      assert.ok(box.width > page.width * 0.9, `full width (${box.width} of ${page.width})`);
      const title = await p.locator("#wiAuto-issue").boundingBox(), sw = await p.locator('[data-act="wh-invoice-auto"][data-id="issue"]').boundingBox();
      assert.ok(Math.abs((title.y + title.height / 2) - (sw.y + sw.height / 2)) < 40, "the switch sits beside its title");
      if (process.env.SHOT_DIR) { await panel.scrollIntoViewIfNeeded(); await p.screenshot({ path: `${process.env.SHOT_DIR}/auto-invoicing-unfinished-${scheme}.png` }); }
      await ctx.close();
    }
  } finally { srv.sql("UPDATE wholesale_invoice_settings SET data=json_set(data,'$.confirmed',json('true')) WHERE id=1"); }
});

test("Admin Overview opens the held invoice number correction on a phone and desktop", { timeout: 60000 }, async () => {
  const source = 'order:WS-' + 'A'.repeat(32), reason = 'QuickBooks: Number taken: QuickBooks already has an invoice 10293 (Roastery Account, £4,174.43, 15 Dec). Compare it with the website invoice for The Old Dairy and try again once the number is available.';
  srv.sql(`UPDATE wholesale_auto_invoices SET business='The Old Dairy',reason='${reason}' WHERE source='${source}'`);
  for (const width of [390, 1440]) {
    const phone = width === 390;
    const ctx = await b.newContext({ viewport: { width, height: 850 }, isMobile: phone, hasTouch: phone });
    const [name, value] = ADMIN.split('='); await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage();
    const checking = Promise.withResolvers(), checked = Promise.withResolvers(), saving = Promise.withResolvers(), saved = Promise.withResolvers();
    const posts = [];
    let reads = 0;
    try {
      await page.route(url => url.pathname === '/api/admin/wholesale/auto-invoicing', async route => {
        const response = await route.fetch(), data = await response.json();
        data.items[0] = { ...data.items[0], invoiceNumber: '10293', quickbooks: { id: 987, environment: 'production', state: 'review', numberConflict: true } };
        await route.fulfill({ response, json: data });
      });
      await page.route('**/quickbooks/exports/987/correct-number?**', async route => {
        if (route.request().method() === 'GET') {
          if (++reads === 1) { checking.resolve(); await checked.promise; }
          return route.fulfill({ json: { business: 'The Old Dairy', company: 'Fixture Live company', number: '10293', nextNumber: posts.length ? '10295' : '10294', blockingRecord: reason, automatic: true, version: reads } });
        }
        posts.push(route.request().postDataJSON());
        if (posts.length === 1) {
          saving.resolve(); await saved.promise;
          return route.fulfill({ status: 409, json: { code: 'quickbooks_number_correction_changed', message: 'The reviewed number changed.' } });
        }
        return route.fulfill({ status: 202, json: { correction: { number: posts.at(-1).nextNumber }, export: { state: 'linked' } } });
      });
      await page.goto(srv.base + '/admin');
      await page.getByRole('link', { name: /The Old Dairy.*invoice needs attention/i }).click();
      await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('focus') === source);
      await page.getByRole('button', { name:'Use next available number' }).waitFor();
      assert.equal(reads, 0, 'opening the notice does not start a numbering change');
      await page.goto(srv.base + '/admin#payment-hub');
      const task = page.locator('[data-act="wh-invoice-today-held"]').filter({hasText:'The Old Dairy'});
      await task.waitFor();
      assert.match(await task.textContent(), /Number already in use in QuickBooks/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.equal(await page.getByText('Nothing needs attention today.', {exact:true}).count(),0);
      assert.match(await page.locator('.ph-work-head').first().textContent(), /1 task/);
      await page.getByText('Queue totals', {exact:true}).click();
      assert.match(await page.locator('.ph-work-totals').innerText(), /Needs review\s+1/);
      await task.press('Enter');
      const held = page.locator('.wi-auto-item[data-state="held"]').filter({ hasText: 'The Old Dairy' });
      const open = held.getByRole('button', { name: 'Use next available number' });
      await open.focus(); await open.press('Enter'); await checking.promise;
      assert.equal(await open.isDisabled(), true);
      assert.equal(posts.length, 0);
      checked.resolve();
      const review = page.locator('#qbNumberCorrection');
      await review.getByText('10294', { exact: true }).waitFor();
      assert.match(await review.textContent(), /The Old Dairy[\s\S]*10293[\s\S]*10294[\s\S]*Roastery Account/);
      assert.match(await review.textContent(), /QuickBooks email follows your automatic invoicing settings/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      if (phone && process.env.QB_NUMBER_SHOT) await page.locator('#sheet').screenshot({ path: process.env.QB_NUMBER_SHOT, animations: 'disabled' });
      await review.getByRole('button', { name: 'Back', exact: true }).click();
      await review.waitFor({ state: 'hidden' });
      assert.equal(posts.length, 0, 'leaving the confirmation changes no invoice');
      await open.click();
      await review.getByText('10294', { exact: true }).waitFor();

      const submit = review.getByRole('button', { name: 'Use 10294 and retry export' });
      await submit.click(); assert.equal(posts.length, 0, 'native review checkbox gates the correction');
      await review.getByRole('checkbox').check(); await submit.click(); await saving.promise;
      assert.equal(await submit.isDisabled(), true);
      saved.resolve();
      await review.getByRole('alert').getByText('The reviewed number changed.').waitFor();
      await review.getByRole('button', { name: 'Check next number again' }).click();
      await review.getByText('10295', { exact: true }).waitFor();
      assert.equal(await review.getByRole('checkbox').isChecked(), false);
      await review.getByRole('checkbox').check();
      await review.getByRole('button', { name: 'Use 10295 and retry export' }).click();
      await review.waitFor({ state: 'hidden' });
      assert.deepEqual(posts.map(({ nextNumber, ifVersion, reviewed }) => ({ nextNumber, ifVersion, reviewed })), [
        { nextNumber: '10294', ifVersion: 2, reviewed: true }, { nextNumber: '10295', ifVersion: 3, reviewed: true },
      ]);
      assert.notEqual(posts[0].requestKey, posts[1].requestKey);
      await page.goto(srv.base + '/admin#payment-hub?tool=automatic&focus=order%3Amissing');
      await page.getByText(/This hold is no longer in the queue/).waitFor();
      assert.equal(await page.getByRole('button', { name:'Use next available number' }).count(), 0);
      assert.equal(posts.length, 2);
    } finally { checked.resolve(); saved.resolve(); await page.unrouteAll({ behavior: 'wait' }); await ctx.close(); }
  }
});
