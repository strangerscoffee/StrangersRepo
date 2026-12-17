import assert from "node:assert/strict";
import { applyAdminSearchFilters } from "./admin-workspace-helpers.mjs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { quoted } from "./admin-overview-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser, auth;
const incident = "Unable to load the daily summary";
const report = "Fictional review report. No production data.";

before(async () => {
  server = await startServer();
  const response = await fetch(server.base + "/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Review Admin", username: "review.admin", password: "sample-admin-password", code: SETUP_CODE }),
  });
  assert.equal(response.status, 200);
  const session = response.headers.getSetCookie().find(cookie => /^sfbb_session=[\w-]/.test(cookie));
  assert.ok(session);
  const [name, value] = session.split(";")[0].split("=", 2);
  auth = { name, value, url: server.base };
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => { await browser?.close(); await server?.stop(); });

test("Admin sidebar can be hidden without losing the current filter, search or keyboard focus", async t => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 680 }, reducedMotion: "reduce" });
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  await page.goto(server.base + "/admin#activity");
  const query = page.getByRole("searchbox", { name: "Search activity" });
  await query.fill("shift");
  const toggle = page.locator("#sidebarToggle");
  const sidebar = page.locator("#adminSide");
  const search = page.getByRole("button", { name: "Search Admin", exact: true });
  assert.equal(await search.count(), 1);
  const main = page.locator("#main"), previous = await main.boundingBox();
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await sidebar.isVisible(), false);
  assert.ok((await main.boundingBox()).width > previous.width);
  assert.equal(await search.count(), 1);
  await search.click();
  await page.locator("#adminPageQuery").waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await search.evaluate(b => document.activeElement === b));
  assert.equal(await query.inputValue(), "shift");
  await search.click();
  await page.getByRole("navigation", { name: "Related pages" }).getByRole("link", {name:"Roastery"}).click();
  await page.waitForURL(url => url.hash === "#roasting");
  await sidebar.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await sidebar.locator('[data-go="roasting"]').getAttribute("aria-current"), "page");
  await toggle.click();
  await page.setViewportSize({width:390,height:740});
  await page.locator("#mobileFindPage").waitFor();
  await page.setViewportSize({width:1280,height:680});
  await sidebar.waitFor();
  assert.equal(await search.count(), 1);
});

test("More has six aligned shortcuts and tapping its header control returns to the top", async t => {
  const context = await browser.newContext({viewport:{width:320,height:640},hasTouch:true,reducedMotion:"reduce"});
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  await page.goto(server.base + "/admin#more");
  await page.locator(".more-work").waitFor();
  const sizes = await page.locator(".more-work .more-link").evaluateAll(nodes => nodes.map(node => ({
    width: node.offsetWidth, height: node.offsetHeight, radius: parseFloat(getComputedStyle(node).borderRadius),
    fits: node.scrollWidth <= node.clientWidth + 1
  })));
  assert.equal(sizes.length, 6);
  assert.ok(sizes.every(s => s.fits && s.radius > 0 && s.height >= 44 && s.height === sizes[0].height && s.width === sizes[0].width));
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  assert.ok(await page.evaluate(() => scrollY > 0));
  await page.locator('#adminMenu[data-go="more"]').tap();
  await page.waitForFunction(() => scrollY === 0);
  await page.locator("#mobileFindPage").tap();
  const shortcuts = page.locator("[data-search-prefix]");
  const filters = page.getByRole("button", {name:"Search filters", exact:true});
  await filters.waitFor();
  assert.ok(await shortcuts.first().isHidden());
  await filters.tap();
  await shortcuts.first().waitFor();
  assert.equal(await shortcuts.count(), 4);
  assert.ok(await shortcuts.evaluateAll(nodes => nodes.every(b => {
    const text = document.createRange();
    text.selectNodeContents(b);
    return b.offsetTop === nodes[0].offsetTop && b.offsetHeight >= 44 &&
      b.scrollWidth <= b.clientWidth + 1 && text.getClientRects().length === 1;
  })));
});

for (const [width, colorScheme] of [[320, "dark"], [390, "light"], [1440, "light"]]) {
  test(`Admin search preserves the current activity query and opens a canonical destination at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, hasTouch: width < 1024, reducedMotion: "reduce" });
    try {
      await context.addCookies([auth]);
      const page = await context.newPage();
      const capture = async name => {
        if (!process.env.WS_ADMIN_SHOTS) return;
        await mkdir(process.env.WS_ADMIN_SHOTS, { recursive: true });
        await page.screenshot({ path: `${process.env.WS_ADMIN_SHOTS}/${name}-${width}-${colorScheme}.jpg`, quality: 80, animations: "disabled" });
      };
      await page.route("**/api/admin/search", route => route.fulfill({ json: { results: [], unavailable: [] } }));
      await page.route("**/api/admin/activity?**", route => route.fulfill({ json: { items: [{
        kind: "account", at: Date.now(), text: "Review account updated", where: "People",
      }] } }));
      await page.goto(server.base + "/admin#activity");
      const search = page.getByRole("searchbox", { name: "Search activity" });
      const refreshed = page.waitForResponse(response => new URL(response.url()).searchParams.get("q") === "Review");
      await search.fill("Review");
      await refreshed;
      await search.focus();
      await capture("activity");
      await page.keyboard.press("Control+k");
      const finder = page.getByRole("dialog", { name: "Search Admin" });
      const query = finder.getByRole("searchbox", { name: "Search Admin" });
      await query.waitFor();
      assert.ok(await query.evaluate(input => input === document.activeElement));
      await query.fill("a page that does not exist");
      await finder.getByRole("status").filter({ hasText: "No matching" }).waitFor();
      await page.keyboard.press("Escape");
      await finder.waitFor({ state: "hidden" });
      assert.equal(await search.inputValue(), "Review");
      assert.ok(await search.evaluate(input => input === document.activeElement));

      const open = page.getByRole("button", { name: "Search Admin", exact: true });
      assert.ok(await open.evaluate(button => button.offsetWidth >= 44 && button.offsetHeight >= 44));
      await open.click();
      for (const [text, name] of [["orders", "Wholesale orders"], ["dispatch", "Dispatch queue"], ["sites", "Sites & schedules"],
        ["customer directory", "Customer directory"], ["payroll", "Payroll review"], ["access", "Staff access"], ["display", "Display & privacy"]]) {
        await query.fill(text);
        await finder.getByRole("button", { name: new RegExp(name) }).waitFor();
      }
      await capture("search-pages");
      await query.press("Enter");
      await page.waitForURL(url => url.hash === "#settings/display");
      await page.getByRole("heading", { name: "Display & privacy" }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.goto(server.base + "/admin#overview");
      await page.getByRole("heading", { name: "Needs attention" }).waitFor();
      await capture("today");
    } finally { await context.close(); }
  });
}

test("Admin search returns a real operational route from the authenticated POST endpoint", async () => {
  const endpoint = server.base + "/api/admin/search";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { cookie: `${auth.name}=${auth.value}`, "content-type": "application/json", origin: server.base },
    body: JSON.stringify({ q: "HACCP", scope: "people", hidden: false }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const { results, unavailable } = await response.json();
  assert.deepEqual(unavailable, []);
  const operation = results.find(result => result.kind === "operation");
  assert.equal(operation?.title, "HACCP & risk");
  assert.equal(operation?.route, "https://staffstrangerscoffee.com/#plans");
});

test("Admin search and Reports point directly to management tools and distinguish fire checks from records", async t => {
  const context = await browser.newContext({viewport:{width:1366,height:768}, reducedMotion:"reduce"});
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(server.base + "/admin#activity");
  await page.locator('#sideNav [data-act="admin-reports"]').click();
  const reports = page.locator("#sheet .admin-reports a");
  const links = await reports.evaluateAll(items => items.map(a => [a.innerText, a.getAttribute("href")]));
  assert.ok(links.some(([name]) => name === "Sales reports"));
  assert.ok(links.some(([name]) => name === "QuickBooks activity"));
  const sales = reports.filter({hasText:"Sales reports"});
  const salesHash = await sales.getAttribute("href");
  await sales.click();
  await page.waitForURL(url => url.hash === salesHash);
  await page.locator('#sideNav [data-act="admin-reports"]').click();
  await sales.click();
  await page.locator("#sheet").waitFor({state:"hidden"});
  assert.equal(new URL(page.url()).hash, salesHash);
  await page.locator("#desktopFindPage").click();
  const finder = page.getByRole("dialog", {name:"Search Admin"});
  await applyAdminSearchFilters(finder, {scope:"pages"});
  const query = page.locator("#adminPageQuery");
  const preview = page.locator('.admin-search-detail a[data-search="open"]');
  for (const [name, target] of [...links,
    ["Coffee catalogue","#wholesale/catalogue"], ["Custom coffees","#wholesale/custom"],
    ["Site editor","#consumer/editor"], ["Shipping labels","#wholesale/royal-mail/labels"],
    ["Billing accounts","#payment-hub/invoices?tool=accounts"], ["Rota planner","#schedule/week"], ["Rota","#schedule/week"],
    ["Customer activity","#crm/activity"], ["Data health","#crm/health"], ["Campaign drafts","#crm/drafts"],
    ["Training","#schedule/training"], ["Shift requests","#schedule/requests"],
    ["Leave management","#schedule/leave-admin"], ["Hours","#schedule/hours"]]) {
    await query.fill(name);
    assert.equal(await preview.getAttribute("href"), target, name);
  }
  await applyAdminSearchFilters(finder, {site:"cafe"});
  for (const [name, hash] of [
    ["Fire safety log","#fire"],["Fire safety records","#firelog"],["HACCP","#plans"],["Accident book","#accidents"],
    ["EHO inspection mode","#inspect"],["Last EHO inspection report","#eho"],["4-weekly review","#review"],
    ["Extra checks","#extras"],["Prove it","#prove"],["Diary staff training","#staff"],
  ]) {
    await query.fill(name);
    const target = new URL(await preview.getAttribute("href"));
    assert.equal(target.hash, hash, name);
    assert.equal(target.search, "?site=cafe", name);
  }
  await applyAdminSearchFilters(finder, {site:"office"});
  assert.equal(await preview.count(), 0);
  await applyAdminSearchFilters(finder, {site:""});
  await query.fill("Coffee catalogue");
  await query.press("Enter");
  await page.locator("#wCatalogueTitle").waitFor();
  assert.equal(new URL(page.url()).hash, "#wholesale/catalogue");
  await page.locator("#desktopFindPage").click();
  await applyAdminSearchFilters(finder, {scope:"pages"});
  await query.fill("Wholesale");
  await query.press("Enter");
  await page.waitForURL(server.base + "/admin#wholesale/orders/all");
});

test("Admin search converts only verified rota weeks and deduplicates the local date shortcut", async t => {
  const context = await browser.newContext({viewport:{width:1280,height:800}});
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const app = "https://rota.staffstrangerscoffee.com/";
  const week = "#week/2026-12-14";
  const routes = [app + week, "https://other.example/" + week, app + "other" + week, app + "?next=/" + week,
    app + "#week/2026-02-31", app + week + "/add", "#schedule/week/2026-12-14"];
  const results = routes.map((route,id) => ({id:String(id),kind:"operation",title:"Week " + id,route,score:100}));
  results.push({kind:"business",id:"new",title:"New customer",route:"#crm/customers/new"},
    {kind:"business",id:"tools",title:"Tools",route:"#crm/customers/%74ools"});
  await page.route("**/api/admin/search", route => route.fulfill({json:{results,unavailable:[]}}));
  await page.goto(server.base + "/admin#activity");
  await page.locator("#desktopFindPage").click();
  await page.fill("#adminPageQuery", "15.12.2026");
  await page.locator('[data-search-result="operation:0"]').waitFor();
  assert.equal(await page.locator("[data-search-result]").count(), 1);
  const open = page.locator('.admin-search-detail a[data-search="open"]');
  assert.equal(await open.getAttribute("href"), "#schedule/week/2026-12-14");
  await open.click();
  await page.waitForURL(server.base + "/admin#schedule/week/2026-12-14");
});

test("The sidebar and dock agree on the parent hub for staff, payments and online orders", async t => {
  const context = await browser.newContext({viewport:{width:1366,height:768}, reducedMotion:"reduce"});
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.route("**/api/admin/consumer", route => route.fulfill({json:{connected:true}}));
  await page.route("**/api/admin/consumer/orders**", route => route.fulfill({json:{orders:[], count:0}}));
  const check = async (parent, label) => {
    // Hash navigation renders on the next frame. The previous page may still have a ready heading.
    const section = page.locator("#workspaceSection");
    await section.filter({ hasText: label }).waitFor({ state: "attached" });
    assert.equal(await section.textContent(), label);
    for (const nav of ["#sideNav .primary-hubs","#tabBar"]) {
      assert.equal(await page.locator(nav + ' [data-go][aria-current="location"]').getAttribute("data-go"), parent);
    }
  };
  for (const [path,parent,title] of [["people","schedule","People · Team"], ["sickness","schedule","People · Sickness"],
    ["payment-hub/payments","crm","Customers · Payment Hub"], ["payment-hub/reconciliation?tool=payroll","schedule","People · Payroll"]]) {
    await page.goto(server.base + "/admin#" + path);
    await check(parent,title);
    await page.locator("#main[aria-busy=false] h1").first().waitFor();
  }
  await page.goto(server.base + "/admin#consumer");
  await page.locator('.consumer-stat[data-id="orders"]').click();
  await page.waitForURL(server.base + "/admin#consumer/orders");
  await check("wholesale","Orders · Online");
  await page.goBack();
  await page.locator('.consumer-stat[data-id="orders"]').waitFor();
  assert.equal(await page.locator("#workspaceSection").textContent(), "Consumer (Preview)");
  assert.equal(await page.locator('#tabBar [aria-current="location"]').count(), 0);
});

const businessTitle = "Wren Coffee & Bakery – Norwich Roastery and Wholesale Customer Accounts";
const orderId = "WS-" + "A".repeat(32);
const orderRoute = "#wholesale/orders?order=" + orderId;
const searchResults = [
  { kind: "business", id: "wren", title: businessTitle, subtitle: "Wren Foods Ltd", route: "#crm/customers/wren", score: 100,
    details: [{ label: "Trading name", value: "Wren Coffee" }, { label: "QuickBooks name", value: "Wren Foods Ltd" },
      { label: "Location", value: "Norwich" }, { label: "Billing", value: "30 days" },
      { label: "Matched by", value: "Business name" }] },
  { kind: "order", id: orderId, title: "Order WS-4821", subtitle: "Wren Coffee · Roastery collection", status: "Ready",
    amountPence: 12600, score: 70, route: orderRoute,
    details: [{ label: "Business", value: "Wren Coffee" }, { label: "Collection", value: "Roastery" }] },
  { kind: "invoice", id: "10483", title: "Invoice 10483", subtitle: "Wren Foods Ltd", status: "Paid",
    amountPence: 12600, score: 70, route: "#payment-hub/invoices?invoice=10483", details: [{ label: "Reference", value: "WS-4821" }] },
  { kind: "payment", id: "63811", title: "Payment 63811", subtitle: "Wren Coffee", status: "Applied",
    amountPence: 12600, score: 70, route: "#payment-hub/payments?payment=63811", details: [{ label: "Invoice", value: "10483" }] },
];

test("Admin search finds a wholesale branch and its order by phone on mobile and desktop", async () => {
  const now = Date.now();
  const customerId = "phone-search-fixture";
  const branchId = "12345678-1234-4123-8123-123456789000";
  const phoneOrderId = "WS-" + "B".repeat(32);
  const business = "Alder Coffee";
  const branch = { id: branchId, name: "Station kiosk", phone: "020 7946 0186" };
  const customer = { business, status: "Active", locations: [branch] };
  const order = {
    business, customerId, reference: "ALDER-4816", preview: false, status: "Ready", createdAt: now,
    locationSnapshot: { ...branch, phone: "+44 (0)20 7946-0186" },
  };
  await server.sqlAsync(`INSERT INTO crm_features VALUES
    ('workspace',1,${now},1),('customers',1,${now},1),('sources.wholesale',1,${now},1),
    ('account.access',1,${now},1),('account.people',1,${now},1),('account.billing',1,${now},1)
    ON CONFLICT(id) DO UPDATE SET enabled=1;
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
    ('customer',${quoted(customerId)},${quoted(JSON.stringify(customer))},1,${now}),
    ('order',${quoted(phoneOrderId)},${quoted(JSON.stringify(order))},1,${now})`);

  for (const [width, height, phoneQuery] of [[390, 844, "+44 20 7946 0186"], [1440, 900, "020 7946 0186"]]) {
    const mobile = width < 700;
    const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
    try {
      await context.addCookies([auth]);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(server.base + "/admin#activity");
      await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
      await page.getByRole("button", { name: "Search Admin", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Search Admin" });
      await dialog.getByRole("status").filter({ hasText: "wholesale phone number" }).waitFor();
      const query = dialog.getByRole("searchbox", { name: "Search Admin" });
      await query.fill(phoneQuery);
      const customerResult = dialog.getByRole("button", { name: /^Alder Coffee/ });
      const orderResult = dialog.getByRole("button", { name: /^Order ALDER-4816/ });
      await customerResult.waitFor();
      await orderResult.waitFor();
      const preview = dialog.locator(".admin-search-preview");
      await customerResult.click();
      const customerLink = preview.getByRole("link", { name: "Open customer" });
      await customerLink.waitFor();
      assert.equal(await customerLink.getAttribute("href"), `#crm/customers/wholesale%3A${customerId}?branch=${branchId}`);
      if (mobile) await preview.getByRole("button", { name: /Back to results/ }).click();
      await orderResult.click();
      const orderLink = preview.getByRole("link", { name: "Open wholesale order" });
      await orderLink.waitFor();
      assert.equal(await orderLink.getAttribute("href"), `#wholesale/orders?order=${phoneOrderId}`);
      if (mobile) await preview.getByRole("button", { name: /Back to results/ }).click();
      await query.fill("+44 20 7946 0187");
      await dialog.getByRole("status").filter({ hasText: "No matching Admin pages or records." }).waitFor();
      assert.equal(await customerResult.count(), 0);
      assert.equal(await orderResult.count(), 0);
    } finally { await context.close(); }
  }
});

for (const [width, height, colorScheme] of [[320, 700, "dark"], [390, 844, "dark"], [1440, 900, "light"]]) {
  test(`Admin record search previews and restores the keyboard selection at ${width}px`, async () => {
    const phone = width < 700;
    const title = width === 320 ? businessTitle : "Wren Coffee";
    const rows = [{ ...searchResults[0], title }, ...searchResults.slice(1)];
    if (!phone) {
      const now = Date.now();
      const order = { reference: "WS-4821", business: "Wren Coffee", status: "Ready", delivery: "Collect",
        preview: false, createdAt: now, createdName: "Review Admin", grams: 1000, packs: 1, pence: 12600, totalPence: 12600, lines: [] };
      await server.sqlAsync(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
        VALUES ('order',${quoted(orderId)},${quoted(JSON.stringify(order))},1,${now})`);
    }
    const context = await browser.newContext({
      viewport: { width, height }, colorScheme, isMobile: phone, hasTouch: phone, reducedMotion: "reduce",
    });
    try {
      await context.addCookies([auth]);
      await context.route("**/api/admin/search", route => {
        const { q } = route.request().postDataJSON();
        const results = q?.toLowerCase() === "wren" ? rows : [];
        return route.fulfill({ json: { results, unavailable: [] } });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(server.base + "/admin#activity");
      await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
      await page.getByRole("button", { name: "Search Admin", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Search Admin" });
      const query = dialog.getByRole("searchbox", { name: "Search Admin" });
      await query.fill("Wren");
      const business = dialog.getByRole("button", { name: new RegExp(`^${title}`) });
      const order = dialog.getByRole("button", { name: /Order WS-4821/ });
      await business.waitFor();
      const bounds = await dialog.boundingBox();
      assert.ok(bounds);
      if (phone) assert.deepEqual(bounds, { x: 0, y: 0, width, height });
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.ok(await order.evaluate(el => el.offsetHeight >= 44));
      assert.ok(await business.evaluate(el => el.scrollWidth <= el.clientWidth), "the long customer name wraps inside the result");
      const shots = process.env.WS_ADMIN_SEARCH_SHOTS;
      if (shots && width === 390) {
        await mkdir(shots, { recursive: true });
        await page.screenshot({ path: `${shots}/phone-results.jpg`, quality: 85, animations: "disabled" });
      }
      await business.click();
      const preview = dialog.locator(".admin-search-preview");
      await preview.getByRole("heading", { name: title, exact: true }).waitFor();
      await preview.getByText("QuickBooks name", { exact: true }).waitFor();
      assert.ok(await preview.evaluate(el => el.scrollWidth <= el.clientWidth));
      if (shots && width !== 320) {
        await mkdir(shots, { recursive: true });
        await page.screenshot({ path: `${shots}/${phone ? "phone" : "desktop"}-preview.jpg`, quality: 85, animations: "disabled" });
      }
      if (phone) {
        assert.equal(await order.isVisible(), false);
        await preview.getByRole("button", { name: /Back to results/ }).click();
        await business.waitFor();
        assert.ok(await business.evaluate(button => button === document.activeElement));
      } else {
        await order.waitFor();
        const [resultsBox, previewBox] = await Promise.all([order.boundingBox(), preview.boundingBox()]);
        assert.ok(resultsBox.x + resultsBox.width <= previewBox.x, "preview sits beside the list");
        await business.press("ArrowDown");
        await preview.getByRole("heading", { name: "Order WS-4821", exact: true }).waitFor();
        await preview.getByText("£126.00", { exact: true }).waitFor();
        await preview.getByRole("link", { name: "Open wholesale order" }).click();
        await page.waitForURL(url => url.hash === orderRoute);
        await page.getByRole("dialog", { name: "Order details" }).getByText(orderId, { exact: true }).waitFor();
        await page.goBack();
        await query.waitFor();
        assert.equal(await query.inputValue(), "Wren");
        await preview.getByRole("heading", { name: "Order WS-4821", exact: true }).waitFor();
        assert.equal(await order.getAttribute("aria-current"), "true");
      }
      await query.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(new URL(page.url()).hash, "#activity");
      assert.ok(await page.getByRole("button", { name: "Search Admin", exact: true }).evaluate(button => button === document.activeElement));
    } finally { await context.close(); }
  });
}

for (const [width, height] of [[320, 700], [375, 470], [1440, 900]]) {
  test(`Admin search shortcuts retain the reference and respect hidden figures at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    try {
      await context.addCookies([auth]);
      const queries = [];
      await context.route("**/api/admin/search", route => {
        const body = route.request().postDataJSON();
        queries.push(body);
        const result = ["invoice 10483", "£126.00"].includes(body.q) ? searchResults[2] : null;
        return route.fulfill({ json: { results: result ? [result] : [], unavailable: [] } });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(server.base + "/admin#activity");
      await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
      await page.getByRole("button", { name: "Search Admin", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Search Admin" });
      const query = dialog.getByRole("searchbox", { name: "Search Admin" });
      const filters = dialog.getByRole("button", {name:"Search filters", exact:true});
      const site = dialog.locator('select[aria-label="Site"]');
      const scope = dialog.locator('select[name="scope"]');
      const reset = dialog.getByRole("button", { name: "Reset filters" });
      const clear = dialog.getByRole("button", { name: "Clear search" });
      const exactTotal = dialog.getByRole("button", { name: "Exact total" });
      assert.equal(await reset.isVisible(), false);
      assert.equal(await clear.isVisible(), false);
      await query.fill("10483");
      await filters.click();
      const selectedSite = await site.locator("option").nth(1).getAttribute("value");
      await site.selectOption(selectedSite);
      await dialog.getByRole("button", { name: "Invoice reference" }).click();
      await dialog.getByRole("button", { name: /Invoice 10483/ }).waitFor();
      assert.equal(await query.inputValue(), "invoice 10483");
      assert.equal(await query.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd)), "10483");
      assert.equal(await site.inputValue(), selectedSite);
      assert.ok(await scope.isHidden());
      assert.equal(await scope.inputValue(), "money");
      assert.equal(queries.at(-1).scope, "money");
      assert.equal(queries.at(-1).site, selectedSite);
      const shots = process.env.WS_ADMIN_SEARCH_SHOTS;
      if (shots) {
        await mkdir(shots, { recursive: true });
        await page.screenshot({ path: `${shots}/shortcuts-${width}.jpg`, quality: 85, animations: "disabled" });
      }
      await reset.click();
      await reset.waitFor({ state: "hidden" });
      assert.equal(await query.inputValue(), "invoice 10483");
      assert.equal(await site.inputValue(), "");
      await clear.click();
      assert.equal(await query.inputValue(), "");
      await filters.click();
      await exactTotal.click();
      assert.equal(await query.inputValue(), "£");
      await dialog.getByText("Enter an invoice or payment total, such as £125.50.", { exact: true }).first().waitFor();
      await query.fill("£126.00");
      await dialog.getByRole("button", { name: /Invoice 10483/ }).waitFor();
      assert.equal(queries.at(-1).scope, "money");
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      await filters.click();
      await exactTotal.waitFor();
      await page.evaluate(() => document.documentElement.setAttribute("data-hide-figures", ""));
      await exactTotal.waitFor({ state: "hidden" });
      assert.equal(await query.inputValue(), "");
      assert.ok(await scope.isHidden());
      await filters.click();
      await dialog.getByRole("button", { name:"Order reference" }).waitFor();
      assert.ok(await exactTotal.isHidden());
      await dialog.getByRole("button", {name:"Cancel", exact:true}).click();
      await query.fill("£568.89");
      await dialog.getByRole("status").filter({ hasText: "Search by reference, name or page." }).waitFor();
      assert.equal(queries.some(({ q, hidden }) => hidden && q.startsWith("£")), false);
      assert.equal(await dialog.getByText("£125.50", { exact: false }).count(), 0);

      await clear.click();
      await filters.click();
      await dialog.getByRole("button", { name: "Order reference" }).click();
      const lookup = dialog.getByRole("button", { name: /Look up in Shop orders/ });
      for (const pasted of ["order SC-1234 5678", "order:#SC12345678", "“SC-12345678”"]) {
        await query.fill(pasted);
        await dialog.getByRole("status").filter({ hasText: "Showing 1 result" }).waitFor();
        await lookup.scrollIntoViewIfNeeded();
        assert.ok(await lookup.evaluate(button => {
          const result = button.getBoundingClientRect();
          const pane = button.closest("#adminPageResults").getBoundingClientRect();
          return result.top >= pane.top && result.bottom <= pane.bottom;
        }));
      }
      assert.equal(await scope.inputValue(), "orders");
      await dialog.getByRole("button", { name: "Reset filters" }).click();
      await applyAdminSearchFilters(dialog, {scope:"pages"});
      await query.fill("15.12.2026");
      const rota = dialog.getByRole("button", { name: /^Rota for/ });
      await rota.waitFor();
      assert.equal(await rota.count(), 1);
      await rota.click();
      await page.waitForURL(server.base + "/admin#schedule/week/2026-12-14");
      assert.equal(await page.locator('#tabBar [data-go="schedule"]').getAttribute("aria-current"), "page");
    } finally { await context.close(); }
  });
}

test("Admin search ignores a late query and keeps matches from available types", { timeout: 25000 }, async () => {
  const context = await browser.newContext();
  const oldRequested = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  const oldSent = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    await context.route("**/api/admin/search", async route => {
      const { q: query, scope, source } = route.request().postDataJSON();
      if (query?.toLowerCase() === "wren") {
        oldRequested.resolve();
        await releaseOld.promise;
        await route.fulfill({ json: { results: searchResults, unavailable: [] } }).catch(() => {});
        oldSent.resolve();
        return;
      }
      if (source === "Invoices") {
        return route.fulfill({ json: { results: [searchResults[2]], unavailable: [] } });
      }
      return route.fulfill({ json: { results: [searchResults[1]], unavailable: scope === "orders" ? [] : ["Invoices"] } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(server.base + "/admin#activity");
    await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
    await page.getByRole("button", { name: "Search Admin", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Search Admin" });
    const query = dialog.getByRole("searchbox", { name: "Search Admin" });
    await query.fill("Wren");
    await oldRequested.promise;
    await query.fill("WS-4821");
    await dialog.getByRole("button", { name: /Order WS-4821/ }).waitFor();
    await dialog.getByText("Some results are unavailable.", { exact: true }).waitFor();
    const retry = dialog.getByRole("button", { name: "Retry Invoices" });
    await retry.waitFor();
    releaseOld.resolve();
    await oldSent.promise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await query.inputValue(), "WS-4821");
    assert.equal(await dialog.getByRole("button", { name: /Wren Coffee & Bakery/ }).count(), 0);
    await retry.click();
    await dialog.getByRole("button", { name: /Invoice 10483/ }).waitFor();
    await dialog.getByRole("button", { name: /Order WS-4821/ }).waitFor();
    await retry.waitFor({ state: "hidden" });
    const scoped = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === "/api/admin/search" && request.postDataJSON()?.scope === "orders";
    });
    await applyAdminSearchFilters(dialog, {scope:"orders"});
    const scopedRequest = await scoped;
    assert.equal(scopedRequest.postDataJSON().q, "WS-4821");
    assert.equal(new URL(scopedRequest.url()).search, "", "the search terms stay out of the URL");
    await dialog.getByRole("button", { name: /Order WS-4821/ }).waitFor();
  } finally { releaseOld.resolve(); await context.close(); }
});

test("Admin search sends the stored Hide figures preference before rendering a result", { timeout: 25000 }, async () => {
  const context = await browser.newContext();
  const request = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    await context.addInitScript(() => localStorage.setItem("sc.admin.hideFigures", "1"));
    await context.route("**/api/admin/search", route => {
      const { q, hidden } = route.request().postDataJSON();
      if (q?.toLowerCase() === "wren") request.resolve(hidden);
      return route.fulfill({ json: {
        results: hidden === true
          ? searchResults.map(({ amountPence, ...record }) => record)
          : searchResults,
        unavailable: [],
      } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(server.base + "/admin#activity");
    await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
    await page.getByRole("button", { name: "Search Admin", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Search Admin" });
    await dialog.getByRole("searchbox", { name: "Search Admin" }).fill("Wren");
    assert.equal(await request.promise, true);
    await dialog.getByRole("button", { name: /Invoice 10483/ }).click();
    await dialog.getByRole("heading", { name: "Invoice 10483", exact: true }).waitFor();
    assert.equal(await dialog.getByText(/£126/).count(), 0);
  } finally { await context.close(); }
});

for (const [width, height, colorScheme] of [[320, 700, "dark"], [393, 852, "light"], [1024, 768, "light"], [1149, 820, "dark"], [1150, 820, "dark"], [1440, 900, "light"]]) {
  test(`Admin Activity details and report access at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme, hasTouch: width < 1024, isMobile: width < 1024 });
    try {
      await context.addCookies([auth]);
      await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
        value: { async writeText(value) { window.fixtureCopiedReport = value; } },
      }));
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const at = Date.now();
      await page.route(url => url.pathname === "/api/admin/activity", route => route.fulfill({ json: { items: [
        { kind: "account", at, text: "Review account updated", where: "People" },
        { kind: "error", at: at - 500, text: incident, where: "Kitchen Diary (review)", at_line: "daily-summary.js:12:5", code: "E-FIXTURE", report },
      ] } }));
      await page.goto(server.base + "/admin#activity");
      const inspect = page.getByRole("button", { name: `Inspect event: ${incident}`, exact: true });
      await inspect.waitFor().catch(async error => {
        throw new Error(`${error.message}\n${await page.locator("body").innerText()}\n${errors.join("\n")}`);
      });
      assert.equal(await inspect.count(), 1, "only the active responsive control is exposed");
      // #main translates during entry; viewport quads can round to 43.99998px without changing layout size.
      const target = await inspect.evaluate(button => {
        const style = getComputedStyle(button);
        return { width: button.offsetWidth, height: button.offsetHeight, minWidth: parseFloat(style.minInlineSize), minHeight: parseFloat(style.minBlockSize) };
      });
      assert.ok(Object.values(target).every(size => size >= 44), `inspect has a full touch target: ${JSON.stringify(target)}`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await inspect.press("Enter");
      const compact = width < 1150;
      const details = compact ? page.getByRole("dialog", { name: "Event details" }) : page.locator("#activityDetail");
      await details.waitFor();
      assert.match(await details.innerText(), /Unable to load the daily summary[\s\S]*Date and time[\s\S]*Kitchen Diary \(review\)[\s\S]*E-FIXTURE[\s\S]*daily-summary\.js:12:5/);
      if (compact) {
        assert.equal(await page.evaluate(() => document.activeElement.id), "sheetTitle");
        assert.equal(await page.locator(".app").evaluate(el => el.inert), true);
      } else {
        assert.equal(await inspect.getAttribute("aria-pressed"), "true");
      }
      if (process.env.SHOT_DIR) {
        await mkdir(process.env.SHOT_DIR, { recursive: true });
        await page.screenshot({ path: `${process.env.SHOT_DIR}/admin-activity-${width}-${colorScheme}.png`, animations: "disabled" });
      }
      await details.getByRole("button", { name: "Copy report" }).click();
      await page.waitForFunction(expected => window.fixtureCopiedReport === expected, report);
      if (compact) {
        await page.keyboard.press("Escape");
        assert.ok(await details.isHidden());
        assert.ok(await inspect.evaluate(el => el === document.activeElement));
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("Admin Activity copies the visible report after a slower search finishes", async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const held = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(value) { window.fixtureCopiedReport = value; } },
    }));
    const page = await context.newPage();
    const mark = (code, text) => ({ kind: "error", code, text, report: code + " fixture report", at: Date.now() });
    await page.route(url => url.pathname === "/api/admin/activity", async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query === "older") {
        held.resolve();
        await release.promise;
        try { await route.fulfill({ json: { items: [mark("E-OLDER", "Older result")] } }); }
        catch (error) {
          // The managed current-page read aborts the obsolete request. A route
          // can already have been cancelled while its fixture response was held.
          if (!/aborted|cancelled|interception|closed/i.test(error.message)) throw error;
        } finally { finished.resolve(); }
      } else await route.fulfill({ json: { items: query === "latest" ? [mark("E-LATEST", "Latest result")] : [] } });
    });
    await page.goto(server.base + "/admin#activity");
    const search = page.getByRole("searchbox", { name: "Search activity" });
    await search.fill("older");
    await held.promise;
    await search.fill("latest");
    const details = page.locator("#activityDetail");
    await details.getByRole("heading", { name: "Latest result" }).waitFor();
    release.resolve();
    await finished.promise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await details.getByRole("button", { name: "Copy report" }).click();
    assert.equal(await page.evaluate(() => window.fixtureCopiedReport), "E-LATEST fixture report");
  } finally { release.resolve(); await context.close(); }
});

test("Admin Activity mobile detail keeps its report when a pending search replaces the list", async () => {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    await context.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
      value: { async writeText(value) { window.fixtureCopiedReport = value; } },
    }));
    const page = await context.newPage();
    await page.route(url => url.pathname === "/api/admin/activity", async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query === "other") {
        held.resolve();
        await release.promise;
      }
      await route.fulfill({ json: { items: query === "other" ? [] : [
        { kind: "error", at: Date.now(), text: incident, code: "E-FIXTURE", report },
      ] } });
    });
    await page.goto(server.base + "/admin#activity");
    await page.getByRole("searchbox", { name: "Search activity" }).fill("other");
    await held.promise;
    await page.getByRole("button", { name: `Inspect event: ${incident}`, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Event details" });
    await dialog.waitFor();
    release.resolve();
    await page.waitForFunction(() => document.querySelector("#main[aria-busy=false]")?.textContent.includes("No matching activity."));
    await dialog.getByRole("button", { name: "Copy report" }).click();
    assert.equal(await page.evaluate(() => window.fixtureCopiedReport), report);
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("searchbox", { name: "Search activity" }).evaluate(input => input === document.activeElement), true);
  } finally { release.resolve(); await context.close(); }
});

test("Activity shows an invalid date range in place and resumes the filtered list on correction", async () => {
  const context = await browser.newContext({ viewport: { width: 740, height: 360 }, hasTouch: true, isMobile: true });
  try {
    await context.addCookies([auth]);
    const page = await context.newPage(), requests = [];
    page.setDefaultTimeout(5000);
    await page.route(url => url.pathname === "/api/admin/activity", route => {
      const params = new URL(route.request().url()).searchParams;
      requests.push([params.get("from"), params.get("to")]);
      return route.fulfill({ json: { items: [{kind:"account", text:"Account updated", at:Date.now()}] } });
    });
    await page.goto(server.base + "/admin#activity");
    const from = page.getByLabel("Activity from date"), to = page.getByLabel("Activity to date");
    const event = page.getByRole("button", {name:"Inspect event: Account updated"});
    await event.waitFor();
    await from.fill("2026-11-05");
    await page.waitForFunction(() => document.querySelector("button[data-act=activity-clear]"));
    await to.fill("2026-11-01");
    await page.getByRole("alert").filter({hasText:"Choose an end date"}).waitFor();
    assert.equal(await to.getAttribute("aria-invalid"), "true");
    assert.equal(await from.inputValue(), "2026-11-05");
    assert.equal(await to.inputValue(), "2026-11-01");
    assert.equal(await event.count(), 0, "previous results do not appear under an invalid range");
    assert.equal(requests.some(([start,end]) => start && end && start > end), false);
    await to.fill("2026-11-07");
    await event.waitFor();
    assert.deepEqual(requests.at(-1), ["2026-11-05","2026-11-07"]);
    assert.equal(await to.getAttribute("aria-invalid"), null);
    await page.getByRole("button", {name:"Clear dates"}).click();
    await page.waitForFunction(() => !document.querySelector("[data-act=activity-clear]"));
    assert.equal(await from.evaluate(input => input === document.activeElement), true);
  } finally { await context.close(); }
});

test("Activity restores focus to the inspected event after a pending refresh and a wider viewport", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    await context.addCookies([auth]);
    const page = await context.newPage();
    const event = { kind: "error", at: Date.now(), text: incident, code: "E-FIXTURE", report };
    const newer = { kind: "account", at: event.at + 1000, text: "Another fixture event", where: "People" };
    await page.route(url => url.pathname === "/api/admin/activity", async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query) {
        held.resolve();
        await release.promise;
      }
      await route.fulfill({ json: { items: query ? [newer, event] : [event] } });
    });
    await page.goto(server.base + "/admin#activity");
    await page.getByRole("searchbox", { name: "Search activity" }).fill("fixture");
    await held.promise;
    const opener = page.getByRole("button", { name: `Inspect event: ${incident}`, exact: true });
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Event details" });
    await dialog.waitFor();
    release.resolve();
    await page.getByRole("button", { name: "Inspect event: Another fixture event", exact: true }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);
    assert.equal(await opener.getAttribute("aria-pressed"), "true");
    await page.locator("#activityDetail").getByRole("heading", { name: incident, exact: true }).waitFor();
  } finally { release.resolve(); await context.close(); }
});

test("Search previews a hovered page without navigating and restores off-screen selections", async t => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: "reduce" });
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  await page.goto(server.base + "/admin#activity");
  await page.locator("#desktopFindPage").click();
  const result = page.locator('[data-search-result="page:settings"]');
  await result.hover();
  await page.locator('[data-search-page="settings/about"]').waitFor();
  assert.equal(new URL(page.url()).hash, "#activity");
  await result.click();
  await page.waitForURL(url => url.hash === "#settings");
  await page.locator(".as-index").waitFor();
  await page.goBack();
  await result.waitFor();
  assert.equal(await result.getAttribute("aria-current"), "true");
  assert.ok(await result.evaluate(el => {
    const list = el.closest(".admin-search-results").getBoundingClientRect(), row = el.getBoundingClientRect();
    return row.top >= list.top && row.bottom <= list.bottom + 1;
  }));
});

test("Compact desktop navigation stays reachable on a long page and tablet tabs span the viewport", async t => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 620 }, reducedMotion: "reduce" });
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  await page.goto(server.base + "/admin#settings");
  await page.locator(".as-index").waitFor();
  assert.ok(await page.locator("#sideRota").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  await page.locator("#sidebarToggle").click();
  await page.locator("#main").evaluate(el => { el.style.minHeight = "200vh"; window.scrollTo(0, innerHeight); });
  assert.ok(await page.locator("#sidebarToggle").evaluate(el => scrollY > 0 && el.getBoundingClientRect().top >= 0));
  await page.locator("#workspaceHome").click();
  await page.locator(".admin-overview").waitFor();
  assert.equal(await page.locator("#sidebarToggle").getAttribute("aria-expanded"), "true");
  await page.setViewportSize({width:820, height:1000});
  assert.deepEqual(await page.locator("#tabBar").evaluate(el => {
    const bounds = el.getBoundingClientRect();
    return [bounds.left, bounds.right, el.scrollWidth];
  }), [0, 820, 820]);
});

test("Activity uses UK calendar days across both clock changes, including older years", async t => {
  const context = await browser.newContext({viewport:{width:390,height:850},timezoneId:"America/Los_Angeles"});
  t.after(() => context.close());
  await context.addCookies([auth]);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const fixed = [
    ["2026-03-29T23:30:00Z","2026-03-29T12:00:00Z"],
    ["2026-10-25T23:30:00Z","2026-10-24T12:00:00Z"],
  ];
  let dates;
  await page.route(url => url.pathname === "/api/admin/activity", route => route.fulfill({json:{items:
    [...dates,"2025-03-29T12:00:00Z"].map((at,i) => ({at:Date.parse(at),text:"Event " + i,kind:"account",where:"People"}))}}));
  await page.goto(server.base + "/admin#people");
  await page.locator(".people-workspace").waitFor();
  for (dates of fixed) {
    await page.evaluate(iso => {Date.now = () => Date.parse(iso);location.hash = "#activity";}, dates[0]);
    await page.locator(".activity-day").first().waitFor();
    assert.deepEqual(await page.locator(".activity-day h3.day").allTextContents(),["Today","Yesterday","Saturday, 29 March 2025"]);
    await page.goto(server.base + "/admin#people");
    await page.locator(".people-workspace").waitFor();
  }
});
