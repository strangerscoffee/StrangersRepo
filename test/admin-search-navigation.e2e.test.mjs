import assert from "node:assert/strict";
import { applyAdminSearchFilters } from "./admin-workspace-helpers.mjs";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

let fixture, browser;
before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function openSearch(t, width = 1280) {
  const context = await openLocalBrowser(fixture, browser, {width, height:820}, true);
  const errors = [];
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  await page.goto(admin + "/#activity");
  await page.getByRole("heading", {name:"Activity", exact:true}).waitFor();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", {name:"Search Admin"});
  const input = dialog.getByRole("searchbox", {name:"Search Admin"});
  await input.waitFor();
  return {page, dialog, input};
}

test("Arrow keys and Enter open a record and a dismissed search stays closed on subsequent Back", async t => {
  const {page, dialog, input} = await openSearch(t);
  await applyAdminSearchFilters(dialog, {scope:"people"});
  await input.fill("Café");
  const result = dialog.locator('[data-search-result="operation:cafe"]');
  await result.waitFor();
  await input.press("ArrowDown");
  assert.ok(await result.evaluate(node => node === document.activeElement));
  await page.keyboard.press("Enter");
  await page.locator('[data-preserve-open="site-cafe"][open]').waitFor();
  assert.equal(new URL(page.url()).hash, "#settings/sites?site=cafe");
  await page.goBack();
  await result.waitFor();
  assert.equal(await input.inputValue(), "Café");
  assert.equal(await result.getAttribute("aria-current"), "true");
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  await page.locator('#sideNav [data-go="settings"]').click();
  await page.locator(".as-index").waitFor();
  await page.goBack();
  await page.locator('#main[aria-busy="false"] .activity-tools').waitFor();
  assert.equal(new URL(page.url()).hash, "#activity");
  assert.equal(await dialog.count(), 0);
});

test("Site searches keep the chosen kitchen, make filtered lookups explicit and clear filters independently", async t => {
  const {dialog, input} = await openSearch(t);
  const site = dialog.locator('select[aria-label="Site"]');
  const scope = dialog.locator('select[name="scope"]');
  const filters = dialog.getByRole("button", {name:"Search filters", exact:true});
  assert.ok(await site.isHidden());
  assert.ok(await scope.isHidden());
  await applyAdminSearchFilters(dialog, {scope:"pages",site:"cafe"});
  assert.equal(await scope.inputValue(), "pages");
  assert.equal(await site.inputValue(), "cafe");
  for (const action of ["Cancel","Escape"]) {
    await filters.click();
    await scope.selectOption("people");
    await site.selectOption("office");
    if (action === "Escape") await site.press("Escape");
    else await dialog.getByRole("button", {name:"Cancel", exact:true}).click();
    await scope.waitFor({state:"hidden"});
    assert.equal(await scope.inputValue(), "pages");
    assert.equal(await site.inputValue(), "cafe");
  }
  const open = dialog.locator('a[data-search="open"]');
  for (const [term, href] of [["Sites & schedules", "#settings/sites?site=cafe"], ["Rota settings", "#schedule/settings/cafe"]]) {
    await input.fill(term);
    assert.equal(await open.getAttribute("href"), href);
  }
  await input.fill("invoice 2026-12-14");
  assert.equal(await dialog.locator('[data-search-result="page:rota-date"]').count(), 0);
  await input.fill("");
  await applyAdminSearchFilters(dialog, {scope:"orders"});
  assert.equal(await scope.inputValue(), "orders");
  assert.equal(await site.inputValue(), "cafe");
  await input.fill("SC-12345678");
  await dialog.locator(".admin-search-empty").filter({hasText:/Choose All sites/}).waitFor();
  const lookup = dialog.getByRole("button", {name:/Look up in Shop orders/});
  assert.equal(await lookup.count(), 0);
  await dialog.getByRole("button", {name:"Reset filters"}).click();
  await lookup.waitFor();
  assert.equal(await input.inputValue(), "SC-12345678");
  assert.equal(await site.inputValue(), "");
  assert.equal(await scope.inputValue(),"all");
  await input.fill("Order");
  await filters.click();
  await dialog.getByRole("button", {name:"Order reference"}).click();
  assert.equal(await input.inputValue(), "order ");
  await dialog.getByRole("button", {name:"Clear search"}).click();
  assert.equal(await input.inputValue(), "");
  assert.ok(await input.evaluate(node => node === document.activeElement));
  assert.equal(await scope.inputValue(),"orders");
  assert.ok(await scope.isHidden());
});

test("Customer links allow imported IDs with dots and reject malformed routes and local actions", async t => {
  const {page, dialog, input} = await openSearch(t);
  const ids = ["consumer%3Ashop.one%3Acontact", "wholesale%3Aname%2Ftool", "new", "tools", "%74ools", "consumer%ZZ"];
  const results = ids.map((id, index) => ({kind:"business", id, title:"Customer " + index, route:"#crm/customers/" + id}));
  await page.route("**/api/admin/search", route => route.fulfill({json:{results, unavailable:[]}}));
  await applyAdminSearchFilters(dialog, {scope:"customers"});
  await input.fill("shop.one");
  const open = dialog.getByRole("link", {name:"Open customer"});
  await open.waitFor();
  assert.equal(await open.getAttribute("href"), results[0].route);
  assert.equal(await dialog.locator("[data-search-result]").count(), 1);
  await page.evaluate(() => document.documentElement.setAttribute("data-hide-figures", ""));
  await dialog.locator(".admin-search-empty").filter({hasText:/No matching/}).waitFor();
  assert.equal(await dialog.locator("[data-search-result]").count(), 0);
  assert.equal(await open.count(), 0);
});

test("Losing access on a source retry clears records and their previews", async t => {
  const {page, dialog, input} = await openSearch(t);
  const result = {kind:"person", id:"sam", title:"Sam", route:"#people?person=sam"};
  await page.route("**/api/admin/search", route => route.request().postDataJSON().source
    ? route.fulfill({status:403, json:{message:"Only admins can search Admin."}})
    : route.fulfill({json:{results:[result], unavailable:["Invoices"]}}));
  await input.fill("Sam");
  const preview = dialog.getByRole("link", {name:"Open staff profile"});
  await preview.waitFor();
  await dialog.getByRole("button", {name:"Retry Invoices"}).click();
  await dialog.locator(".admin-search-empty").filter({hasText:/permission/}).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await dialog.locator("[data-search-result],[data-retry]").count(), 0);
});

test("Mobile search returns to the list if the selected result disappeared", async t => {
  const {page, dialog, input} = await openSearch(t, 390);
  const sites = ["cafe", "asg"];
  let current = 0;
  await page.route("**/api/admin/search", route => {
    const id = sites[current];
    return route.fulfill({json:{results:[{kind:"operation", id, title:id, route:"#settings/sites?site=" + id}], unavailable:[]}});
  });
  await applyAdminSearchFilters(dialog, {scope:"people"});
  await input.fill("kitchen");
  const result = dialog.locator('[data-search-result="operation:cafe"]');
  const open = dialog.getByRole("link", {name:"Open page"});
  await result.click();
  await open.waitFor();
  await page.keyboard.press("Control+k");
  assert.ok(await input.evaluate(node => node === document.activeElement && node.selectionEnd === node.value.length && !node.selectionStart));
  await result.click();
  await page.keyboard.press("Escape");
  assert.ok(await result.evaluate(node => node === document.activeElement));
  await result.click();
  await open.click();
  await page.locator('[data-preserve-open="site-cafe"][open]').waitFor();
  current = 1;
  await page.goBack();
  await input.waitFor();
  await dialog.locator('[data-search-result="operation:asg"]').waitFor();
  assert.equal(await input.inputValue(), "kitchen");
  assert.ok(await open.isHidden());
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
});
