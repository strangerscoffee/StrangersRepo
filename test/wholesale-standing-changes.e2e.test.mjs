import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// Changing and skipping standing order deliveries in a browser: the customer on My orders (change the bags for this
// delivery only, or skip it), and wholesale staff on the staff orders page (change bags, skip). On a phone and an
// iPad, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, A, STAFF;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
const ukDay = (ms) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(new Date(ms));
async function page(cookie, viewport, isMobile, scheme) {
  const ctx = await b.newContext({ viewport, isMobile, hasTouch: isMobile, colorScheme: scheme });
  const [n, v] = cookie.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  return { ctx, p, errors };
}
async function standing() {
  const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
  const price = (await call("GET", "/api/wholesale/catalogue", undefined, A)).body.products.find((p) => p.id === "campo").prices.kilo;
  const id = (await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "campo", pack: "kilo", grind: "beans", quantity: 6, price }], delivery: "Roastery collection", customerVersion: session.customer.version }, A)).body.order.id;
  const o = (await call("GET", "/api/admin/wholesale")).body.orders.find((r) => r.id === id);
  await call("PATCH", `/api/admin/wholesale/orders/${id}`, { ifVersion: o.version, status: "New", customerId: o.customerId, note: "", trackingUrl: "", schedule: { dispatchDate: ukDay(Date.now() + 3 * 864e5), every: 1 } });
  return id;
}
before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "weekly.buyer", password: "weekly-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Weekly", contact: "Sam", email: "weekly@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const staff = (await call("POST", "/api/admin/users", { name: "Pat Packer", username: "packer", role: "staff", password: "temporary-password" })).body.user;
  await call("PUT", `/api/admin/users/${staff.id}/orders-access`, { ifVersion: 0, enabled: true });
  STAFF = (await call("POST", "/api/auth/change", { username: "packer", password: "temporary-password", newPassword: "packer-own-password" }, null)).cookie;
});
after(async () => { await b?.close(); await srv?.stop(); });

for (const [name, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["iPad", { width: 1180, height: 820 }, false]]) for (const scheme of ["light", "dark"]) {
  test(`customers change and skip standing deliveries on a ${name} (${scheme})`, async () => {
    const changeId = await standing(), skipId = await standing();
    const { ctx, p, errors } = await page(A, viewport, isMobile, scheme);
    await p.goto(srv.base + "/wholesale/"); await p.locator(".product-card").first().waitFor();
    await openWholesaleOrders(p);
    await p.locator(`[data-standing-change="${changeId}"]`).click();
    await p.locator("#standing-dialog[open]").waitFor();
    await p.locator('[data-standing-line="0"]').fill("4");
    await p.locator("#standing-add").click(); // one more coffee
    await p.locator('[data-standing-line="1"]').fill("2");
    assert.match(await p.locator("#standing-total").innerText(), /bags/);
    assert.equal(await p.locator('#standing-form input[name="scope"][value="once"]').isChecked(), true, "this delivery only by default");
    assert.equal(await p.evaluate(() => { const d = document.querySelector("#standing-dialog"); return d.scrollWidth <= d.clientWidth + 1; }), true, "no sideways scrolling");
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/standing-change-${name}-${scheme}.png` });
    await p.locator("#standing-save").click();
    await p.locator("#standing-dialog").waitFor({ state: "hidden" });
    await p.locator(`[data-history-order="${changeId}"] .history-amended`).waitFor();
    assert.match(await p.locator(`[data-history-order="${changeId}"] .history-amended`).innerText(), /You changed the bags.*This delivery only/s);
    const saved = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === changeId);
    assert.equal(saved.lines.length, 2); assert.equal(saved.repeatLines[0].quantity, 6);
    // Skip another delivery.
    await p.locator(`[data-standing-skip="${skipId}"]`).click();
    await p.locator("#standing-skip-confirm").click();
    await p.locator(`[data-history-order="${skipId}"] .history-cancelled`).waitFor();
    assert.match(await p.locator(`[data-history-order="${skipId}"]`).innerText(), /Skipped[\s\S]*You skipped this delivery\. A follow-up order was created\. Check its current status in My orders\./i);
    if (name === "phone" && scheme === "light") {
      const skippedOrder = (await call("GET", `/api/wholesale/orders/${skipId}`, undefined, A)).body.order;
      assert.match(skippedOrder.nextRunId, /^WS-[A-F0-9]{32}$/);
      // Deleting the successor can intentionally leave this historical parent link.
      srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.deletedAt',${Date.now()}) WHERE kind='order' AND id='${skippedOrder.nextRunId}'`);
      await p.reload();
      await openWholesaleOrders(p);
      const history = p.locator(`[data-history-order="${skipId}"] .history-cancelled`);
      await history.waitFor();
      assert.match(await history.innerText(), /A follow-up order was created\. Check its current status/);
      assert.doesNotMatch(await history.innerText(), /next delivery is scheduled/);
      assert.equal(await p.locator(`[data-history-order="${skippedOrder.nextRunId}"]`).count(),0);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  test(`wholesale staff change bags and skip a delivery on a ${name} (${scheme})`, async () => {
    const id = await standing();
    const { ctx, p, errors } = await page(STAFF, viewport, isMobile, scheme);
    await p.goto(srv.base + "/orders#" + id);
    await p.locator("#orderDialog[open]").waitFor();
    await p.locator("#changeBags").click();
    await p.locator("#orderEdit .no-line select").first().waitFor();
    // Both scope choices and the bag controls must remain inside the dialog on narrow phones.
    if (isMobile) await p.setViewportSize({ width: 320, height: viewport.height });
    const layout = await p.locator("#orderDialog .dialog-body").evaluate(body => {
      const group = body.querySelector(".no-seg .filters");
      const bounds = group.getBoundingClientRect();
      return {
        bodyWidth: body.clientWidth,
        contentWidth: body.scrollWidth,
        buttonsFit: [...group.children].every(button => {
          const rect = button.getBoundingClientRect();
          return rect.left >= bounds.left && rect.right <= bounds.right + 1 &&
            button.scrollWidth <= button.clientWidth + 1;
        }),
      };
    });
    assert.ok(layout.contentWidth <= layout.bodyWidth + 1 && layout.buttonsFit, JSON.stringify(layout));
    await p.locator('#orderEdit .no-line input[type="number"]').first().fill("3");
    await p.locator("#orderEdit").getByRole("button", { name: "Every delivery from now on" }).click();
    assert.ok(!/£/.test(await p.locator("#orderDialog").innerText()), "no prices");
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/standing-staff-${name}-${scheme}.png` });
    await p.locator("#saveAmend").click();
    await p.locator("#changeBags").waitFor();
    const detail = await p.locator("#orderDetail").innerText();
    assert.match(detail, /Bags changed\s*By Strangers/); assert.match(detail, /3 bags · 3 kg total/);
    await p.locator("#skipDelivery").click();
    await p.locator("#confirmSkip").click();
    await p.locator("#orderDialog").waitFor({ state: "hidden" });
    const saved = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === id);
    assert.equal(saved.status, "Cancelled"); assert.equal(saved.skipped.by, "Pat Packer");
    const next = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === saved.nextRunId);
    assert.equal(next.lines[0].quantity, 3, "every delivery from now on");
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

for (const [name, viewport, isMobile] of [
  ["phone", { width: 390, height: 844 }, true],
  ["desktop", { width: 1180, height: 820 }, false],
]) {
  for (const empty of [true, false]) test(`standing bags can be reduced with ${empty ? "an empty catalogue" : "all coffee out of stock"}, and history uses the saved delivery exception (${name})`, async () => {
    const id = await standing();
    srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.delivery','Courier','$.freeDelivery',json('true'),'$.locationSnapshot.address','11 Historic Street','$.locationSnapshot.postcode','NR2 1AA') WHERE kind='order' AND id='${id}'`);
    const { ctx, p, errors } = await page(A, viewport, isMobile, "light");
    const { promise: sessionGate, resolve: releaseSession } = Promise.withResolvers();
    try {
      await p.route("**/api/wholesale/session", async (route) => {
        await sessionGate;
        await route.continue();
      }, { times: 1 });
      await p.route("**/api/wholesale/catalogue", async (route) => {
        const response = await route.fetch();
        const catalogue = await response.json();
        const products = empty ? [] : catalogue.products.map((product) => ({ ...product, inStock: false }));
        await route.fulfill({ response, json: { ...catalogue, products } });
      });
      await p.goto(srv.base + "/wholesale/");
      await p.locator("#sc-session-shield[open]").waitFor();
      const catalogueStatus = p.locator("#catalogue-status");
      assert.equal(await catalogueStatus.isHidden(), true);
      assert.equal(await catalogueStatus.getAttribute("hidden"), null, "the shield hides the still-loading catalogue");
      releaseSession();
      await (empty ? p.locator("#no-results") : p.locator('.product-stock.out').first()).waitFor();
      await openWholesaleOrders(p);
      const card = p.locator(`[data-history-order="${id}"]`);
      await card.locator("summary").click();
      assert.match(await card.locator(".history-lines").innerText(), /Delivery\s+Free delivery for this account/);
      assert.match(await card.locator(".history-details").innerText(), /Delivery address at order\s+11 Historic Street\s+NR2 1AA/);
      await p.locator(`[data-standing-change="${id}"]`).click();
      await p.locator("#standing-add-unavailable").waitFor();
      assert.equal(await p.locator("#standing-add").isDisabled(), true);
      assert.equal(await p.locator('[data-standing-line="0"]').getAttribute("max"), "6");
      await p.locator('[data-standing-line="0"]').fill("4");
      await p.locator("#standing-save").click();
      await p.locator("#standing-dialog").waitFor({ state: "hidden" });
      await card.locator(".history-amended").waitFor();
      const saved = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === id);
      assert.equal(saved.lines[0].quantity, 4);
      assert.deepEqual(errors, []);
    } finally {
      releaseSession();
      await ctx.close();
    }
  });
}

for (const [device, viewport, isMobile] of [
  ["phone", { width: 390, height: 844 }, true],
  ["desktop", { width: 1440, height: 980 }, false],
]) test(`Trade keeps the submitted scope and distinguishes a deferred next delivery (${device})`, {timeout:60000}, async () => {
  const changeId = await standing(), skipId = await standing();
  // The old delivery is real in this disposable worker; the current saved site was removed.
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,'$.delivery','Delivery','$.locationId','fabb932b-aed2-4002-ab8c-3d77da0f8d45','$.locationSnapshot.address','11 Historic Street','$.locationSnapshot.postcode','NR2 1AA') WHERE kind='order' AND id='${skipId}'`);
  const {ctx,p,errors} = await page(A, viewport, isMobile, "light");
  const posted = Promise.withResolvers(), releaseChange = Promise.withResolvers();
  const skipped = Promise.withResolvers(), releaseSkip = Promise.withResolvers();
  const refresh = Promise.withResolvers(), releaseRefresh = Promise.withResolvers();
  const dialog = p.locator("#standing-dialog"), result = p.locator("#standing-result");
  const shot = async name => {
    if (process.env.STANDING_CHANGES_EVIDENCE) await p.screenshot({path:`${process.env.STANDING_CHANGES_EVIDENCE}/${device}-${name}.png`, animations:"disabled"});
  };
  try {
    await p.goto(srv.base + "/wholesale/");
    await p.locator(".product-card").first().waitFor();
    await openWholesaleOrders(p);
    let requests = 0;
    await p.route(`**/api/wholesale/orders/${changeId}/lines`, async route => {
      if (++requests === 1) return route.fulfill({status:503,json:{message:"Fixture save unavailable. Try again."}});
      if (requests === 2) return route.fulfill({status:200,contentType:"application/json",body:"null"});
      const response = await route.fetch();
      posted.resolve({payload:route.request().postDataJSON(), status:response.status()});
      await releaseChange.promise;
      await route.fulfill({response});
    });
    await p.locator(`[data-standing-change="${changeId}"]`).click();
    const bags = dialog.locator('[data-standing-line="0"]'), save = dialog.locator("#standing-save");
    const otherScope = dialog.locator('[name="scope"][value="ongoing"]');
    await bags.fill("4");
    await save.click();
    await dialog.getByRole("alert").filter({hasText:"Fixture save unavailable. Try again."}).waitFor();
    assert.equal(await bags.inputValue(),"4");
    assert.equal(await otherScope.isEnabled(),true);
    assert.equal(await save.evaluate(button => document.activeElement === button),true);
    await save.click();
    await dialog.getByRole("alert").filter({hasText:"We couldn’t confirm this change."}).waitFor();
    assert.equal(await bags.inputValue(),"4");
    assert.equal(await otherScope.isEnabled(),true);
    assert.equal(await save.evaluate(button => document.activeElement === button),true);
    await save.click();
    const submitted = await posted.promise;
    assert.equal(submitted.status, 200);
    assert.equal(submitted.payload.scope, "once");
    assert.equal(submitted.payload.lines[0].quantity, 4);
    assert.equal(await dialog.getAttribute("aria-busy"),"true");
    assert.equal(await dialog.getByRole("button",{name:"Saving…"}).isDisabled(),true);
    for (const control of [bags, otherScope, dialog.locator("#standing-coffee"), dialog.locator("#standing-add"),
      dialog.getByRole("button",{name:"Close standing order changes"}), dialog.getByRole("button",{name:"Cancel",exact:true})]) {
      assert.equal(await control.isDisabled(),true);
    }
    await p.keyboard.press("Escape");
    await dialog.dispatchEvent("click", {bubbles:true});
    await dialog.getByRole("button",{name:"Close standing order changes"}).dispatchEvent("click");
    await p.locator(`[data-standing-skip="${skipId}"]`).dispatchEvent("click");
    assert.equal(await dialog.getAttribute("open"),"");
    assert.equal(await dialog.locator("#standing-title").innerText(),"Change this delivery");
    await shot("saving");
    // Simulate unwanted DOM value changes despite disabled controls: the result must still reflect the actual request.
    await otherScope.evaluate(radio => { radio.checked = true; });
    releaseChange.resolve();
    await result.filter({hasText:"Saved: this delivery only."}).waitFor();
    const amended = p.locator(`[data-history-order="${changeId}"]`);
    await amended.locator(".history-amended").waitFor();
    await p.waitForFunction(id => document.activeElement?.dataset.standingChange === id, changeId);
    assert.match(await amended.innerText(), /This delivery only/);
    assert.equal(requests,3);
    const saved = (await call("GET", "/api/admin/wholesale")).body.orders.find(o => o.id === changeId);
    assert.equal(saved.lines[0].quantity,4);
    assert.equal(saved.repeatLines[0].quantity,6);

    await p.route(`**/api/wholesale/orders/${skipId}/skip`, async route => {
      const response = await route.fetch();
      skipped.resolve({status:response.status(), data:await response.json()});
      await releaseSkip.promise;
      await route.fulfill({response});
    });
    await p.locator(`[data-standing-skip="${skipId}"]`).click();
    const confirm = dialog.locator("#standing-skip-confirm");
    assert.match(await dialog.locator("#standing-summary").innerText(), /skips only this delivery\. Check My orders for confirmation of the next one/i);
    await shot("skip-preview");
    await confirm.click();
    const skippedResult = await skipped.promise;
    assert.equal(skippedResult.status,200);
    assert.equal(skippedResult.data.order.status,"Cancelled");
    assert.equal(skippedResult.data.order.standingIssue.code,"delivery_location_missing");
    assert.equal(skippedResult.data.order.nextRunId,undefined);
    assert.equal(await confirm.isDisabled(),true);
    await p.keyboard.press("Escape");
    await dialog.dispatchEvent("click",{bubbles:true});
    assert.equal(await dialog.getAttribute("open"),"");
    releaseSkip.resolve();
    const card = p.locator(`[data-history-order="${skipId}"]`);
    await result.filter({hasText:"Delivery skipped. Your next delivery isn’t confirmed yet."}).waitFor();
    await card.locator(".history-cancelled").waitFor();
    assert.match(await card.innerText(), /You skipped this delivery\..*next delivery isn’t confirmed yet/);
    assert.match(await card.innerText(), /next standing delivery needs a check from Strangers/);
    await p.waitForFunction(id => document.activeElement?.closest("[data-history-order]")?.dataset.historyOrder === id, skipId);
    await shot("skip-result");
    await p.reload();
    await openWholesaleOrders(p);
    await card.locator(".history-cancelled").waitFor();
    assert.equal(await result.isHidden(),true);
    assert.equal(await result.textContent(),"");
    assert.match(await card.innerText(), /You skipped this delivery\..*next delivery isn’t confirmed yet/);
    assert.match(await card.innerText(), /next standing delivery needs a check from Strangers/);

    if (!isMobile) {
      // A second amendment triggers a held refresh. If someone opens another dialog meanwhile, don't reclaim focus.
      await p.locator(`[data-standing-change="${changeId}"]`).click();
      await p.unroute(`**/api/wholesale/orders/${changeId}/lines`);
      await p.route("**/api/wholesale/orders", async route => {
        const response = await route.fetch();
        refresh.resolve();
        await releaseRefresh.promise;
        await route.fulfill({response});
      }, {times:1});
      await bags.fill("5");
      await save.click();
      await refresh.promise;
      const account = p.locator("#account-dialog");
      await account.evaluate(node => {
        node.showModal();
        node.querySelector("[data-close]").focus();
        window.fixtureUnexpectedFocus = false;
        const original = HTMLElement.prototype.focus;
        HTMLElement.prototype.focus = function (...args) {
          if (node.open && this.closest("#orders-dialog")) window.fixtureUnexpectedFocus = true;
          return original.apply(this,args);
        };
      });
      releaseRefresh.resolve();
      await p.locator("#order-history[aria-busy='false']").waitFor({state:"attached"});
      assert.equal(await account.locator("[data-close]").evaluate(node => node === document.activeElement),true);
      assert.equal(await p.evaluate(() => window.fixtureUnexpectedFocus),false);
    }
    assert.deepEqual(errors,[]);
  } finally {
    releaseChange.resolve(); releaseSkip.resolve(); releaseRefresh.resolve();
    await ctx.close();
  }
});

for (const [device, viewport, isMobile] of [
  ["phone", { width: 390, height: 844 }, true],
  ["desktop", { width: 1440, height: 980 }, false],
]) test(`Dismissing standing actions returns to the same order in My orders (${device})`, { timeout: 60000 }, async () => {
  const id = await standing();
  const otherId = isMobile ? null : await standing();
  const { ctx, p, errors } = await page(A, viewport, isMobile, "light");
  const readStarted = Promise.withResolvers(), releaseRead = Promise.withResolvers();
  const orders = p.locator("#orders-dialog"), dialog = p.locator("#standing-dialog");
  const card = orders.locator(`[data-history-order="${id}"]`);
  const change = card.getByRole("button", { name: "Change bags" });
  const skip = card.getByRole("button", { name: "Skip this delivery" });
  try {
    await p.goto(srv.base + "/wholesale/");
    await p.locator(".product-card").first().waitFor();
    await openWholesaleOrders(p);
    await card.locator("summary").click();

    await change.click();
    await dialog.locator('[data-standing-line="0"]').fill("4");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await orders.isVisible(), true, "Cancel returns to My orders");
    assert.equal(await card.locator("details").getAttribute("open"), "", "order details stay expanded");
    assert.equal(await change.evaluate(button => button === document.activeElement), true);
    await change.click();
    assert.equal(await dialog.locator('[data-standing-line="0"]').inputValue(), "6");
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await orders.isVisible(), true);
    assert.equal(await change.evaluate(button => button === document.activeElement), true);

    await skip.click();
    await dialog.getByRole("button", { name: "Keep it" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await orders.isVisible(), true);
    assert.equal(await card.locator("details").getAttribute("open"), "");
    assert.equal(await skip.evaluate(button => button === document.activeElement), true);
    const saved = (await call("GET", `/api/wholesale/orders/${id}`, undefined, A)).body.order;
    assert.equal(saved.status, "New");
    assert.equal(saved.lines[0].quantity, 6);

    await change.click();
    const bags = dialog.locator('[data-standing-line="0"]');
    const save = dialog.getByRole("button", { name: "Save changes" });
    await bags.fill("3");
    // Another request updates the fixture while the editor is open.
    const path = `/api/wholesale/orders/${id}`;
    const updated = (await call("PUT", path + "/lines", {
      ifVersion: saved.version,
      scope: "once",
      lines: saved.lines.map(({ productId, pack, grind }) => ({ productId, pack, grind, quantity: 5 })),
    }, A)).body.order;
    assert.equal(updated.lines[0].quantity, 5);
    await save.click();
    await dialog.getByRole("alert").filter({ hasText: "This delivery changed." }).waitFor();
    assert.equal(await bags.inputValue(), "3", "a conflict leaves the rejected draft visible");
    assert.equal(await save.isDisabled(), true, "a known-stale version cannot be submitted again");
    await dialog.getByRole("button", { name: "Close standing order changes" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await orders.isVisible(), true);
    assert.equal(await change.evaluate(button => button === document.activeElement), true);

    await p.route("**" + path, route => route.fulfill({
      status: isMobile ? 403 : 503,
      json: { message: "Fixture read failed." },
    }), { times: 1 });
    await change.click();
    await card.getByRole("status").filter({ hasText: "Couldn’t reload this delivery." }).waitFor();
    assert.equal(await dialog.isVisible(), false);
    if (otherId) {
      await p.route("**" + path, async route => {
        const response = await route.fetch();
        readStarted.resolve();
        await releaseRead.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      await change.click();
      await readStarted.promise;
      const otherChange = orders.locator(`[data-standing-change="${otherId}"]`);
      await otherChange.click();
      await dialog.waitFor({ timeout: 3000 });
      assert.equal(await bags.inputValue(), "6", "another order opens while the first is reloading");
      const read = p.waitForResponse(response => response.url().endsWith(path));
      releaseRead.resolve();
      await read;
      assert.equal(await bags.inputValue(), "6");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await otherChange.evaluate(button => button === document.activeElement), true);
    }
    await change.click();
    await dialog.waitFor();
    assert.equal(await bags.inputValue(), "5");
    if (otherId) {
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await skip.click();
      await srv.sqlAsync(`UPDATE wholesale_preview SET data=json_set(data,'$.status','Dispatched'), version=version+1 WHERE kind='order' AND id='${id}'`);
      const confirm = dialog.getByRole("button", { name: "Skip this delivery" });
      await confirm.click();
      await dialog.getByRole("alert").filter({ hasText: "This delivery has been dispatched" }).waitFor();
      assert.equal(await confirm.isDisabled(), true);
      await dialog.getByRole("button", { name: "Close standing order changes" }).click();
      await dialog.waitFor({ state: "hidden" });
      await skip.click();
      await card.locator(".order-state").filter({ hasText: /^Collected$/ }).waitFor();
      assert.equal(await dialog.isVisible(), false);
      assert.equal(await change.count(), 0);
      assert.equal(await card.locator("summary").evaluate(summary => summary === document.activeElement), true);
      await orders.locator(`[data-standing-skip="${otherId}"]`).click();
      assert.equal(await confirm.isEnabled(), true, "a stale Skip does not disable the next order's confirmation");
    }
    assert.deepEqual(errors, []);
  } finally {
    releaseRead.resolve();
    await ctx.close();
  }
});

test("Successful standing actions preserve the loaded earlier page and its cursor", { timeout: 60000 }, async () => {
  const [recentId, changeId, skipId, olderId] = [await standing(), await standing(), await standing(), await standing()];
  const original = (await call("GET", "/api/wholesale/orders", undefined, A)).body.orders;
  const order = id => original.find(row => row.id === id);
  const { ctx, p, errors } = await page(A, { width: 1440, height: 980 }, false, "light");
  try {
    const reads = [];
    await p.route(url => url.pathname === "/api/wholesale/orders", route => {
      const cursor = new URL(route.request().url()).searchParams.get("cursor");
      reads.push(cursor);
      const page = cursor === "older" ? { orders: [order(olderId)] }
        : cursor === "earlier" ? { orders: [order(changeId), order(skipId)], nextCursor: "older" }
        : { orders: [order(recentId)], nextCursor: "earlier" };
      return route.fulfill({ json: { ...page, count: cursor === "older" ? 5 : 4 } });
    });
    await p.goto(srv.base + "/wholesale/");
    await p.locator(".product-card").first().waitFor();
    await openWholesaleOrders(p);
    const more = p.getByRole("button", { name: "Load earlier orders" });
    await more.click();
    const changeCard = p.locator(`[data-history-order="${changeId}"]`);
    const skipCard = p.locator(`[data-history-order="${skipId}"]`);
    const dialog = p.locator("#standing-dialog");
    await changeCard.locator("summary").click();
    const change = changeCard.getByRole("button", { name: "Change bags" });
    await change.click();
    await dialog.locator('[data-standing-line="0"]').fill("4");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await dialog.waitFor({ state: "hidden" });
    await changeCard.locator(".history-amended").waitFor();
    assert.equal(await changeCard.locator("details").getAttribute("open"), "");
    assert.match(await changeCard.locator(".history-lines").innerText(), /4 ×/);
    assert.equal(await change.evaluate(button => button === document.activeElement), true);

    await skipCard.getByRole("button", { name: "Skip this delivery" }).click();
    await dialog.getByRole("button", { name: "Skip this delivery" }).click();
    await dialog.waitFor({ state: "hidden" });
    await skipCard.locator(".history-cancelled").waitFor();
    assert.equal(await skipCard.locator("summary").evaluate(summary => summary === document.activeElement), true);
    const skipped = (await call("GET", `/api/wholesale/orders/${skipId}`, undefined, A)).body.order;
    await p.locator(`[data-history-order="${skipped.nextRunId}"]`).waitFor();
    assert.equal(await changeCard.locator("details").getAttribute("open"), "");
    assert.equal(await p.locator("#order-history .history-card").count(), 4);
    assert.deepEqual(reads, [null, "earlier"]);

    await more.click();
    await p.locator(`[data-history-order="${olderId}"]`).waitFor();
    assert.deepEqual(reads, [null, "earlier", "older"]);
    assert.equal(await p.locator("#order-history .history-card").count(), 5);
    assert.equal(await p.locator("#history-count").innerText(), "Showing 5 of 5 orders");
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

for (const mode of ["change", "skip"]) test(`A held refresh cannot undo a confirmed standing ${mode}`, { timeout: 60000 }, async () => {
  const id = await standing();
  const { ctx, p, errors } = await page(A, { width: 390, height: 844 }, true, "light");
  const refreshStarted = Promise.withResolvers(), releaseRefresh = Promise.withResolvers();
  try {
    await p.goto(srv.base + "/wholesale/");
    await openWholesaleOrders(p);
    const card = p.locator(`[data-history-order="${id}"]`);
    await card.locator("summary").click();
    await p.route("**/api/wholesale/orders", async route => {
      const response = await route.fetch();
      const { orders } = await response.json();
      refreshStarted.resolve(orders.find(order => order.id === id));
      await releaseRefresh.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await p.locator("#refresh-orders").click();
    const previous = await refreshStarted.promise;
    assert.equal(previous.lines[0].quantity, 6);
    assert.equal(previous.status, "New");

    await card.locator(`[data-standing-${mode}]`).click();
    if (mode === "change") await p.locator('[data-standing-line="0"]').fill("4");
    await p.locator(mode === "change" ? "#standing-save" : "#standing-skip-confirm").click();
    await p.locator("#standing-result:not([hidden])").waitFor();

    releaseRefresh.resolve();
    await p.locator("#order-history[aria-busy='false']").waitFor({ state: "attached" });
    assert.equal(await card.locator("details").getAttribute("open"), "");
    if (mode === "change") {
      assert.match(await card.locator(".history-lines").innerText(), /4 ×/);
      assert.match(await card.locator(".history-amended").innerText(), /This delivery only/);
    } else {
      assert.equal(await card.locator(".order-state").innerText(), "Skipped");
      assert.equal(await card.locator("[data-standing-change],[data-standing-skip]").count(), 0);
      const saved = (await call("GET", `/api/wholesale/orders/${id}`, undefined, A)).body.order;
      await p.locator(`[data-history-order="${saved.nextRunId}"]`).waitFor();
    }
    assert.deepEqual(errors, []);
  } finally {
    releaseRefresh.resolve();
    await ctx.close();
  }
});
