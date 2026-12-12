import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";
// Customer tabs on the staff Wholesale orders page: put an order on a customer's tab from the order, watch the tab
// fill towards 6 kg (ready to clear at 6 kg), clear it (or early), and see it in Recently cleared; Admin's automatic
// tab switch and the order sheet's Put on tab. Phone and iPad, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, STAFF, lune, shop;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
async function customer(business, username, extra = {}) {
  const c = (await call("POST", "/api/admin/wholesale/customers", { business, contact: "Sam", email: username + "@x.example", address: "1 Elm Hill", postcode: "NR3 1HN", status: "Active", ...extra })).body.customer;
  const account = (await call("POST", `/api/admin/wholesale/customers/${c.id}/account`, { username })).body;
  const cookie = (await call("POST", "/api/wholesale/auth/change-password", { username, password: account.temporaryPassword, newPassword: username + "-own-password" }, null)).cookie;
  return { c, cookie };
}
async function order(who, kilos, { locationId, reference = "" } = {}) {
  const session = (await call("GET", "/api/wholesale/session", undefined, who.cookie)).body;
  const r = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: kilos, price: 1800 }], delivery: "Roastery collection", locationId, reference, customerVersion: session.customer.version }, who.cookie);
  assert.equal(r.status, 201, r.text); return r.body.order;
}
const shot = (p, name) => process.env.WHOLESALE_SCREENSHOT_DIR && p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/tabs-${name}.png` });
async function staffPage(viewport, extra = {}) {
  const ctx = await b.newContext({ viewport, ...extra });
  const [n, v] = STAFF.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(srv.base + "/orders"); await p.locator("#orderList .order-row").first().waitFor();
  return { ctx, p, errors };
}
before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  lune = await customer("Lune Café", "lune");
  shop = await customer("Strangers ASG", "asg", { autoTab: true });
  const staff = (await call("POST", "/api/admin/users", { name: "Sam Packer", username: "packer", role: "staff", password: "temporary-password" })).body.user;
  await call("PUT", `/api/admin/users/${staff.id}/orders-access`, { ifVersion: 0, enabled: true });
  STAFF = (await call("POST", "/api/auth/change", { username: "packer", password: "temporary-password", newPassword: "packer-own-password" }, null)).cookie;
  await order(shop, 2); await order(shop, 3);
  await order(lune, 4);
});
after(async () => { await b?.close(); await srv?.stop(); });

test("put an order on a tab, fill it to 6 kg, clear it", async () => {
  const { ctx, p, errors } = await staffPage({ width: 1180, height: 820 });
  // Lune's order isn't on a tab: put it on from the order.
  await p.locator("#orderList .order-row", { hasText: "Lune Café" }).click();
  await p.locator("#tabToggle", { hasText: "Put on tab" }).click();
  await p.locator("#tabToggle", { hasText: "Take off tab" }).waitFor();
  await p.locator("#doneOrder").click();
  assert.match(await p.locator("#orderList .order-row", { hasText: "Lune Café" }).innerText(), /On tab/);
  // Tabs: ASG (automatic) at 5 kg, Lune at 4 kg; neither ready.
  await p.locator('#viewTabs [data-view="tabs"]').click();
  const asg = p.locator(".tab-card", { hasText: "Strangers ASG" });
  await asg.waitFor();
  assert.match(await asg.innerText(), /5 kg\s*of 6 kg/); assert.match(await asg.innerText(), /1 kg to go/);
  assert.equal(await p.locator(".tab-card.ready").count(), 0);
  // Another ASG order takes it past 6 kg: ready, first, highlighted.
  await order(shop, 1);
  await p.locator("#refreshTabs").click();
  await p.locator(".tab-card.ready", { hasText: "Strangers ASG" }).waitFor();
  assert.match(await p.locator(".tab-card").first().innerText(), /Strangers ASG[\s\S]*Ready to clear[\s\S]*6 kg/);
  assert.doesNotMatch(await p.locator("#tabsView").innerText(), /£/, "no money on the staff page");
  // The card lists what's on the tab: three orders of the same coffee add up to one line.
  assert.match(await p.locator(".tab-card", { hasText: "Strangers ASG" }).locator(".tab-peek").innerText(), /^6 × .+ · 1 kg · Beans$/);
  await shot(p, "list-ipad");
  // Clear it (two steps), then it's in Recently cleared and the tab starts again.
  await p.locator(".tab-card", { hasText: "Strangers ASG" }).click();
  await p.locator("#tabDialog[open]").waitFor();
  assert.match(await p.locator("#tabDetail").innerText(), /ready to clear/);
  assert.match(await p.locator("#tabDetail .tab-items").innerText(), /6 ×[\s\S]*1 kg · Beans[\s\S]*6 kg/);
  assert.equal(await p.locator("#tabDetail .tab-order-lines").count(), 3, "each order lists its bags");
  await shot(p, "detail-ipad");
  await p.locator("#clearTab").click(); await p.locator("#confirmClear").click();
  await p.locator("#tabDialog[open]").waitFor({ state: "detached" });
  await p.locator("#clearedList", { hasText: "Strangers ASG" }).waitFor();
  assert.match(await p.locator("#clearedList").innerText(), /Cleared .* by Sam Packer[\s\S]*6 kg/);
  assert.match(await p.locator(".tab-card", { hasText: "Strangers ASG" }).innerText(), /Nothing on the tab yet/);
  // A cleared tab still shows what was on it.
  await p.locator("#clearedList .cleared-row", { hasText: "Strangers ASG" }).click();
  await p.locator("#tabDialog[open]").waitFor();
  assert.match(await p.locator("#tabDetail").innerText(), /Cleared .* by Sam Packer[\s\S]*What was cleared[\s\S]*6 ×[\s\S]*1 kg · Beans[\s\S]*Orders cleared[\s\S]*Ordered /);
  assert.equal(await p.locator("#tabDetail .tab-order").count(), 3);
  await shot(p, "cleared-ipad");
  await p.locator("#tabFoot .btn", { hasText: "Done" }).click();
  await p.locator("#tabDialog[open]").waitFor({ state: "detached" });
  // Lune's tab, cleared early.
  await p.locator(".tab-card", { hasText: "Lune Café" }).click();
  await p.locator("#clearTab", { hasText: "Clear tab early" }).click(); await p.locator("#confirmClear").click();
  await p.locator("#clearedList .cleared-row", { hasText: "Lune Café" }).waitFor();
  assert.match(await p.locator("#clearedList .cleared-row", { hasText: "Lune Café" }).innerText(), /Early/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("Admin: automatic tabs on the customer and Put on tab in the order", async () => {
  const lo = await order(lune, 2);
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(srv.base + "/admin#wholesale");
  await p.locator(`[data-act="wh-order"][data-id="${lo.id}"]`).click();
  await p.getByRole("button", { name: "Open customer tab", exact: true }).click();
  await p.waitForURL(url => {
    const [path, query] = url.hash.split("?");
    const scope = new URLSearchParams(query);
    return path === "#payment-hub/invoices" && scope.get("tool") === "tabs" && scope.get("customer") === lune.c.id && scope.get("order") === lo.id;
  });
  await p.getByRole("button", { name: "Put on tab", exact: true }).click();
  await p.getByRole("button", { name: "Take off tab", exact: true }).waitFor();
  await p.locator('.w-tab-card', { hasText: "Lune Café" }).click();
  await p.locator('.w-tab-sheet').getByText('Added by Admin', { exact: true }).waitFor();
  await p.locator('.w-tab-sheet [data-sheet="close"]').first().click();
  await p.locator('#sideNav [data-go="wholesale"]').click();
  await selectWholesaleSection(p, "customers");
  await p.locator('[data-act="wh-customer"]', { hasText: "Lune Café" }).click();
  await p.locator("#wAutoTab").check();
  await p.locator('#wCustomerForm button[type="submit"]').click();
  await p.locator('[data-act="wh-customer"]', { hasText: "Lune Café" }).filter({ hasText: "On a tab" }).waitFor();
  assert.equal((await call("GET", "/api/admin/wholesale")).body.customers.find((c) => c.business === "Lune Café").autoTab, true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("on a phone and an iPad, light and dark", async () => {
  await order(shop, 4);
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
    const { ctx, p, errors } = await staffPage(viewport, { isMobile: true, hasTouch: true, colorScheme });
    await p.locator('#viewTabs [data-view="tabs"]').click(); await p.locator(".tab-card").first().waitFor();
    await shot(p, `${name}-${colorScheme}`);
    await p.locator(".tab-card").first().click(); await p.locator("#tabDialog[open]").waitFor();
    await shot(p, `${name}-${colorScheme}-detail`);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("Admin → Wholesale → Tabs: see every tab with £, and clear one", async () => {
  await order(shop, 6); // ASG's automatic tab: ready
  const adminPage = async (viewport, extra = {}) => {
    const ctx = await b.newContext({ viewport, ...extra });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale/tabs");
    await p.waitForURL(url => url.hash === "#payment-hub/invoices?tool=tabs");
    await p.getByRole("heading", { name: "Payment Hub", exact: true }).waitFor();
    await p.locator(".w-tab-card").first().waitFor();
    return { ctx, p, errors };
  };
  for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
    const { ctx, p, errors } = await adminPage(viewport, { colorScheme, isMobile: true, hasTouch: true });
    const first = p.locator(".w-tab-card").first();
    assert.match(await first.innerText(), /Strangers ASG[\s\S]*Ready to clear[\s\S]*6 kg[\s\S]*£/);
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${name} ${colorScheme}: no sideways scroll`);
    await shot(p, `admin-${name}-${colorScheme}`);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  const { ctx, p, errors } = await adminPage({ width: 1180, height: 820 });
  await p.locator(".w-tab-card", { hasText: "Strangers ASG" }).click();
  await p.locator(".w-tab-sheet").waitFor();
  assert.match(await p.locator(".w-tab-sheet").innerText(), /Orders on the tab[\s\S]*Added automatically/);
  await p.locator('[data-sheet="tab-clear"]').click();
  assert.match(await p.locator(".w-tab-confirm").innerText(), /^Clear [\d.]+ kg\?$/);
  await shot(p, "admin-confirm");
  await p.locator('.w-tab-sheet button[type="submit"]').click();
  await p.locator(".w-tab-sheet").waitFor({ state: "detached" });
  const cleared = p.locator(".w-tab-cleared", { hasText: "Strangers ASG" }).filter({ hasText: /Cleared .* by Admin/ });
  await cleared.waitFor();
  assert.equal(await p.locator(".w-tab-card.ready", { hasText: "Strangers ASG" }).count(), 0);
  assert.match(await cleared.innerText(), /Strangers ASG[\s\S]*Cleared .* by Admin[\s\S]*kg[\s\S]*£/);
  // The cleared tab opens to show what was on it, with £.
  await cleared.click();
  await p.locator(".w-tab-sheet").waitFor();
  assert.match(await p.locator(".w-tab-sheet").innerText(), /Cleared .* by Admin[\s\S]*£[\s\S]*What was cleared[\s\S]*\d+ ×[\s\S]*1 kg · Beans/);
  await shot(p, "admin-cleared");
  await p.locator('.w-tab-sheet [data-sheet="close"]').first().click();
  const tabs = (await call("GET", "/api/admin/wholesale/tabs")).body;
  assert.ok(tabs.cleared.some((c) => c.business === "Strangers ASG" && c.clearedBy === "Admin" && c.grams >= 6000 && Number.isFinite(c.pence)));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("clear part of a tab: untick orders to keep them on it, and see what was cleared and what stayed", async () => {
  // A customer with three orders on an automatic tab.
  const part = await customer("Part Tab Bakery", "parttab", { autoTab: true });
  await order(part, 1); await order(part, 2); await order(part, 3);
  const { ctx, p, errors } = await staffPage({ width: 393, height: 852 }, { isMobile: true, hasTouch: true });
  await p.locator('#viewTabs [data-view="tabs"]').click();
  await p.locator(".tab-card", { hasText: "Part Tab Bakery" }).click(); await p.locator("#tabDialog[open]").waitFor();
  const boxes = p.locator("#tabDetail .tab-pick");
  assert.equal(await boxes.count(), 3);
  assert.match(await p.locator("#tabDetail").innerText(), /Untick any orders that should stay on the tab[\s\S]*Ordered /);
  // Keep the newest (3 kg) on the tab.
  await boxes.nth(2).focus();
  await boxes.nth(2).uncheck();
  assert.equal(await boxes.nth(2).evaluate(box => document.activeElement === box), true, "tab selection keeps keyboard focus");
  assert.match(await p.locator("#tabDetail .tab-order").nth(2).innerText(), /Stays on tab/);
  assert.match(await p.locator("#tabFoot").innerText(), /3 kg to clear · 3 kg stays/);
  await p.locator("#clearTab", { hasText: "Clear 2 of 3" }).click();
  assert.match(await p.locator("#tabFoot").innerText(), /Clear 3 kg\? 1 order stays on the tab \(3 kg\)/);
  await p.route(`**/api/staff-orders/tabs/${part.c.id}/clear`, async route => {
    const request = route.request().postDataJSON();
    assert.equal(Object.keys(request.seenVersions).length, 3);
    await route.fulfill({ status: 503, json: { message: "Tab save temporarily unavailable." } });
  }, { times: 1 });
  await p.locator("#confirmClear").click();
  await p.locator("#tabError", { hasText: "Tab save temporarily unavailable." }).waitFor();
  await p.locator("#clearTab", { hasText: "Clear 2 of 3" }).click();
  await shot(p, "part-confirm-phone");
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1);
  await p.locator("#confirmClear").click();
  await p.locator("#tabDialog[open]").waitFor({ state: "detached" });
  const card = p.locator(".tab-card", { hasText: "Part Tab Bakery" });
  await card.filter({ hasText: "3 kg" }).waitFor();
  assert.match(await p.locator("#clearedList .cleared-row", { hasText: "Part Tab Bakery" }).innerText(), /Part cleared .* by Sam Packer · 1 kept on the tab[\s\S]*3 kg/);
  // The open tab says when it was last cleared; the cleared record shows both parts with order dates.
  await card.click(); await p.locator("#tabDialog[open]").waitFor();
  assert.match(await p.locator("#tabDetail").innerText(), /Last cleared .* by Sam Packer: 3 kg \(part of the tab/);
  assert.equal(await p.locator("#tabDetail .tab-order").count(), 1);
  await p.locator("#closeTab").click();
  await p.locator("#clearedList .cleared-row", { hasText: "Part Tab Bakery" }).click(); await p.locator("#tabDialog[open]").waitFor();
  const text = await p.locator("#tabDetail").innerText();
  assert.match(text, /Part cleared[\s\S]*Orders cleared[\s\S]*Ordered [\s\S]*Ordered [\s\S]*Kept on the tab[\s\S]*Ordered [\s\S]*Still on the tab/);
  await shot(p, "part-cleared-phone");
  await p.locator("#closeTab").click();
  assert.deepEqual(errors, []);
  await ctx.close();

  // Admin: the same, with £, on an iPad.
  const actx = await b.newContext({ viewport: { width: 820, height: 1180 }, colorScheme: "dark" });
  const [n, v] = ADMIN.split("="); await actx.addCookies([{ name: n, value: v, url: srv.base }]);
  const a = await actx.newPage(), aerr = []; a.on("pageerror", (e) => aerr.push(String(e)));
  await order(part, 2);
  await a.goto(srv.base + "/admin#payment-hub/invoices?tool=tabs");
  await a.locator(".w-tab-card", { hasText: "Part Tab Bakery" }).click(); await a.locator(".w-tab-sheet").waitFor();
  assert.equal(await a.locator(".w-tab-pick").count(), 2);
  assert.match(await a.locator(".w-tab-sheet").innerText(), /Last cleared .* by Sam Packer: 3 kg \(part of the tab/);
  await a.locator(".w-tab-pick").first().uncheck();
  await a.locator('[data-sheet="tab-clear"]', { hasText: "Clear 1 of 2" }).click();
  assert.match(await a.locator(".w-tab-confirm").innerText(), /Clear 2 kg \(£.*\)\? 1 order stays on the tab\./);
  await shot(a, "part-admin-confirm");
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await a.locator('.w-tab-sheet button[type="submit"]').click();
  await a.locator(".w-tab-sheet").waitFor({ state: "detached" });
  const adminCleared = a.locator(".w-tab-cleared", { hasText: "Part Tab Bakery" }).filter({ hasText: /Part cleared .* by Admin/ });
  await adminCleared.click(); await a.locator(".w-tab-sheet").waitFor();
  assert.match(await a.locator(".w-tab-sheet").innerText(), /Part cleared .* by Admin[\s\S]*£[\s\S]*Orders cleared[\s\S]*Ordered [\s\S]*Kept on the tab[\s\S]*Still on the tab/);
  await shot(a, "part-admin-cleared");
  assert.deepEqual(aerr, []);
  await actx.close();
});

test("A branch invoice register requires opening the whole business tab before clearing", async () => {
  const buyer = await customer("Fixture Two Branches", "tab.branches", { autoTab: true });
  const session = (await call("GET", "/api/wholesale/session", undefined, buyer.cookie)).body;
  const profile = await call("PUT", "/api/wholesale/account", {
    ifVersion: session.customer.version,
    locations: [session.customer.locations[0], { name: "Market", address: "3 Market Place", postcode: "NR1 1AA" }],
  }, buyer.cookie);
  assert.equal(profile.status, 200, profile.text);
  const market = profile.body.customer.locations.find(location => location.name === "Market").id;
  const local = await order(buyer, 3, { locationId: market, reference: "MARKET-FIXTURE" });
  const other = await order(buyer, 3, { locationId: "primary", reference: "RIVERSIDE-FIXTURE" });
  for (const width of [390, 1280]) {
    const ctx = await b.newContext({ viewport: { width, height: 844 } });
    try {
      const [name, value] = ADMIN.split("=");
      await ctx.addCookies([{ name, value, url: srv.base }]);
      const p = await ctx.newPage();
      await p.goto(srv.base + "/admin#payment-hub/invoices?" + new URLSearchParams({ customer: buyer.c.id, branch: market, order: local.id }));
      if (width < 700) await p.getByRole("button", { name: "Back to invoices", exact: true }).click();
      await p.getByRole("navigation", { name: "Invoice account tools" }).getByText("More", { exact: true }).click();
      await p.getByRole("link", { name: "Customer tabs", exact: true }).click();
      const query = () => new URLSearchParams(new URL(p.url()).hash.split("?")[1]);
      assert.equal(query().get("branch"), market);
      assert.equal(query().get("order"), local.id);
      await p.getByRole("link", { name: "Open whole business tab", exact: true }).waitFor();
      assert.equal(await p.locator('.w-tab-card, .w-tab-sheet').count(), 0);
      await p.getByRole("link", { name: "Open whole business tab", exact: true }).click();
      assert.equal(query().get("branch"), "all");
      assert.equal(query().get("order"), local.id);
      await p.getByRole("button", { name: "Take off tab", exact: true }).waitFor();
      await p.getByRole("button", { name: /Fixture Two Branches/ }).click();
      const sheet = p.locator(".w-tab-sheet");
      const check = id => sheet.locator(`[data-sheet="tab-pick"][data-id="${id}"]`);
      assert.equal(await check(local.id).isChecked(), true);
      assert.equal(await check(other.id).isChecked(), true);
      if (width === 1280) {
        await check(other.id).uncheck();
        await sheet.getByRole("button", { name: "Clear 1 of 2" }).click();
        const request = p.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/clear"));
        await sheet.getByRole("button", { name: "Clear these" }).click();
        assert.deepEqual((await request).postDataJSON().orderIds, [local.id]);
        await sheet.waitFor({ state: "detached" });
        const tab = (await call("GET", "/api/admin/wholesale/tabs")).body;
        assert.deepEqual(tab.open.find(row => row.customerId === buyer.c.id).orders.map(row => row.id), [other.id]);
        assert.deepEqual(tab.cleared.find(row => row.customerId === buyer.c.id).orderIds, [local.id]);
        await p.goto(srv.base + "/admin#payment-hub/invoices?" + new URLSearchParams({
          tool: "tabs", customer: buyer.c.id, branch: market, order: other.id,
        }));
        await p.getByRole("link", { name: "Open whole business tab", exact: true }).click();
        assert.equal(query().get("branch"), "all");
        assert.equal(query().get("order"), null);
      }
    } finally { await ctx.close(); }
  }
});

test("Hide figures shields tab details and keeps the reviewed clearance selection", async () => {
  const buyer = await customer("Private Fixture Bakery", "tab.private", { autoTab: true });
  const selected = await order(buyer, 3, { reference: "CLEARANCE-PRIVATE-A" });
  const kept = await order(buyer, 3, { reference: "CLEARANCE-PRIVATE-B" });
  const privateText = /Private Fixture Bakery|CLEARANCE-PRIVATE-[AB]|£(?:54|108)\.00|\b[36] kg\b/;
  for (const width of [390, 1280]) {
    const ctx = await b.newContext({ viewport: { width, height: 844 } });
    try {
      const [name, value] = ADMIN.split("=");
      await ctx.addCookies([{ name, value, url: srv.base }]);
      const p = await ctx.newPage();
      await p.goto(srv.base + "/admin#payment-hub/invoices?" + new URLSearchParams({ tool: "tabs", customer: buyer.c.id, order: selected.id }));
      const workspace = p.getByRole("region", { name: "Customer tabs" });
      const card = workspace.locator(".w-tab-card");
      await card.waitFor();
      assert.match(await card.ariaSnapshot(), privateText);
      await p.getByRole("button", { name: "Hide figures", exact: true }).click();
      assert.doesNotMatch(await workspace.ariaSnapshot(), privateText);
      assert.doesNotMatch(await workspace.innerText(), privateText);

      await card.click();
      const drawer = p.locator(".w-tab-sheet");
      await drawer.waitFor();
      assert.doesNotMatch(await drawer.ariaSnapshot(), privateText);
      assert.doesNotMatch(await drawer.innerText(), privateText);
      assert.equal(await drawer.getByRole("progressbar").count(), 0);
      const check = id => drawer.locator(`[data-sheet="tab-pick"][data-id="${id}"]`);
      assert.equal(await check(selected.id).isChecked(), true);
      assert.equal(await check(kept.id).isChecked(), true);
      await drawer.getByRole("button", { name: "Reveal figures", exact: true }).click();
      assert.match(await drawer.ariaSnapshot(), /CLEARANCE-PRIVATE-A/);
      await check(kept.id).uncheck();
      const clear = drawer.getByRole("button", { name: "Clear 1 of 2" });
      await clear.focus();
      await p.keyboard.press("h");
      await clear.click();
      const confirm = drawer.getByRole("button", { name: "Clear these" });
      await confirm.waitFor();
      assert.doesNotMatch(await drawer.ariaSnapshot(), privateText);
      assert.doesNotMatch(await drawer.innerText(), privateText);
      assert.equal(await check(selected.id).isChecked(), true);
      assert.equal(await check(kept.id).isChecked(), false);
      if (width === 1280) {
        const request = p.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/clear"));
        await confirm.click();
        assert.deepEqual((await request).postDataJSON().orderIds, [selected.id]);
        await drawer.waitFor({ state: "detached" });
        await workspace.locator(".w-tab-cleared").click();
        await drawer.getByRole("heading", { name: "Orders cleared" }).waitFor();
        assert.doesNotMatch(await drawer.ariaSnapshot(), privateText);
        assert.doesNotMatch(await drawer.innerText(), privateText);
      }
    } finally { await ctx.close(); }
  }
});
