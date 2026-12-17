import assert from "node:assert/strict";
import { applyAdminSearchFilters } from "./admin-workspace-helpers.mjs";
import { after, before, test } from "node:test";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

let fixture, browser;
before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function openSearch(t, width, matches) {
  const context = await openLocalBrowser(fixture, browser, { width, height: 820 }, true);
  const errors = [], requests = [];
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/admin/search**", route => {
    const req = route.request();
    requests.push({ method: req.method(), url: req.url(), ...req.postDataJSON() });
    return route.fulfill({ json: { results: matches(requests.at(-1)), unavailable: [] } });
  });
  await page.clock.install();
  await page.goto(admin + "/#activity");
  await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Search Admin" });
  const input = dialog.getByRole("searchbox", { name: "Search Admin" });
  await input.waitFor();
  const capture = async name => {
    if (!process.env.WS_ADMIN_SEARCH_SHOTS) return;
    await mkdir(process.env.WS_ADMIN_SEARCH_SHOTS, {recursive:true});
    await page.screenshot({path:process.env.WS_ADMIN_SEARCH_SHOTS + "/" + name + "-" + width + ".png", animations:"disabled"});
  };
  return { page, dialog, input, requests, capture };
}

const invoice = { kind: "invoice", id: "223", title: "Invoice 10609", subtitle: "Juniper Coffee",
  route: "#payment-hub/invoices?invoice=223", status: "Overdue", amountPence: 34800 };

for (const width of [320, 1366]) {
  test(`Admin search combines customer, status and dates at ${width}px`, async t => {
    const { dialog, input, requests, capture } = await openSearch(t, width, ({ q }) =>
      /status:overdue/i.test(q) && /this week/i.test(q) ? [invoice] : []);
    const button = name => dialog.getByRole("button", { name, exact: true });
    assert.ok(await dialog.evaluate(el => el.scrollHeight <= el.clientHeight + 1), "Only the results pane scrolls");
    assert.ok(await dialog.locator(".admin-search-footer").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1));
    await capture("quick");
    await input.fill("Juniper");
    await button("Search filters").click();
    await dialog.getByRole("combobox", { name: "Status", exact: true }).selectOption({ label: "Overdue" });
    await dialog.getByRole("combobox", { name: "Date range", exact: true }).selectOption({ label: "This week" });
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await capture("filters");
    await button("Apply filters").click();
    await dialog.locator('[data-search-result="invoice:223"]').click();
    const request = requests.at(-1);
    assert.match(request.q, /Juniper/);
    assert.equal(request.method, "POST");
    assert.equal(new URL(request.url).search, "");
    assert.equal(await dialog.locator('a[data-search="open"]').getAttribute("href"), invoice.route);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  });

  test(`Admin search keeps amounts inside mixed queries private at ${width}px`, async t => {
    const { page, dialog, input, requests } = await openSearch(t, width, ({ hidden }) => hidden ? [] : [invoice]);
    const query = "Juniper £348 15 Dec";
    await input.fill(query);
    await dialog.locator('[data-search-result="invoice:223"]').click();
    await dialog.locator(".admin-search-detail").getByText("£348.00", { exact: true }).first().waitFor();
    assert.equal(requests.at(-1).q, query);
    const initial = requests.length;
    await page.evaluate(() => document.documentElement.setAttribute("data-hide-figures", ""));
    await dialog.locator('[data-search-result="invoice:223"]').waitFor({ state: "detached" });
    assert.equal(await input.inputValue(), "");
    assert.doesNotMatch(await dialog.textContent(), /£348|Invoice 10609/);
    await input.focus();
    await page.keyboard.insertText(query);
    // Allow even a debounced request to go out before clearing the search.
    await page.clock.runFor(600);
    assert.equal(requests.slice(initial).some(r => r.q.includes("£")), false);
    await input.fill("");
    const filters = dialog.getByRole("button", { name: "Search filters", exact:true });
    const exactTotal = dialog.getByRole("button", { name: "Exact total", exact:true });
    await filters.click();
    await dialog.getByRole("button", { name:"Invoice reference" }).waitFor();
    assert.ok(await exactTotal.isHidden());
    await dialog.getByRole("button", {name:"Cancel", exact:true}).click();
    await page.evaluate(() => document.documentElement.removeAttribute("data-hide-figures"));
    await filters.click();
    await exactTotal.waitFor();
    await dialog.getByRole("button", {name:"Cancel", exact:true}).click();
    assert.equal(await input.inputValue(), "");
    assert.equal(await dialog.locator('[data-search-result="invoice:223"]').count(), 0);
  });

  test(`Roastery search excludes unsafe and mismatched destinations at ${width}px`, async t => {
    const code = "RH-261217-AB123456", valid = "#roasting?batch=" + code;
    const routes = [valid, valid + "&lot=1111111111111111", valid + "%2Fedit",
      "#roasting?lot=1111111111111111", "https://outside.invalid/" + valid, "#settings"];
    const { dialog, input } = await openSearch(t, width, () => routes.map((route, index) =>
      ({ kind: "batch", id: "sample-batch-id-" + index, title: "Batch " + code, route })));
    await applyAdminSearchFilters(dialog, {scope:"roastery"});
    await input.fill(code);
    await dialog.locator('[data-search-result="batch:sample-batch-id-0"]').click();
    assert.equal(await dialog.locator("[data-search-result]").count(), 1);
    assert.equal(await dialog.locator('a[data-search="open"]').getAttribute("href"), valid);
  });
}

test("Custom dates validate, survive reopening and reset independently of the business name", async t => {
  const { dialog, input, page, requests, capture } = await openSearch(t, 390, () => [invoice]);
  const button = name => dialog.getByRole("button", { name, exact:true });
  const filter = button("Search filters");
  await page.emulateMedia({colorScheme:"dark"});
  await capture("quick");
  await input.fill("Juniper");
  await filter.click();
  await dialog.getByRole("combobox", {name:"Date range", exact:true}).selectOption("custom");
  const start = dialog.locator("input[name=from]"), end = dialog.locator("input[name=to]");
  await start.fill("2026-11-30");
  await end.fill("2026-11-01");
  await button("Apply filters").click();
  await dialog.getByRole("alert").filter({hasText:"end date"}).waitFor();
  assert.equal(await input.inputValue(),"Juniper");
  await end.fill("2026-12-01");
  await dialog.locator("[role=alert]").waitFor({state:"hidden"});
  await capture("dates");
  await button("Apply filters").click();
  await dialog.locator("[data-search-result='invoice:223']").waitFor();
  assert.equal(requests.at(-1).q,"Juniper from:2026-11-30 to:2026-12-01");
  await filter.click();
  assert.equal(await start.inputValue(),"2026-11-30");
  assert.equal(await end.inputValue(),"2026-12-01");
  await page.keyboard.press("Escape");
  assert.equal(await filter.getAttribute("aria-expanded"),"false");
  assert.ok(await filter.evaluate(node => node === document.activeElement));
  await button("Reset filters").click();
  assert.equal(await input.inputValue(),"Juniper");
});

test("Common queues, customer follow-through and typo suggestions use explicit destinations", async t => {
  const customer = { kind:"business", id:"juniper", title:"Juniper Coffee", route:"#crm/customers/juniper" };
  const { dialog, input, requests } = await openSearch(t, 1366, ({scope}) => scope === "all" ? [customer] : [invoice]);
  await dialog.getByRole("button", {name:"Overdue invoices"}).click();
  await dialog.locator("[data-search-result='invoice:223']").waitFor();
  assert.equal(requests.at(-1).scope,"money");
  assert.equal(requests.at(-1).q,"status:overdue");
  await dialog.getByRole("button", {name:"Reset filters"}).click();
  await input.fill("Juniper");
  await dialog.getByRole("button",{name:"Find payments & invoices"}).click();
  await dialog.locator("[data-search-result='invoice:223']").waitFor();
  assert.equal(requests.at(-1).q,"Juniper Coffee");
  assert.equal(requests.at(-1).scope,"money");
  await applyAdminSearchFilters(dialog, {scope:"pages"});
  await input.fill("invoics");
  await dialog.getByText("Suggested pages").waitFor();
  await dialog.locator('[data-search-result="page:payment-hub/invoices"]').click();
  assert.equal(await dialog.locator('a[data-search=open]').getAttribute("href"),"#payment-hub/invoices");
  await input.fill("rota 14 Dec 2026");
  assert.equal(await dialog.locator("a[data-search=open]").getAttribute("href"),"#schedule/week/2026-12-14");
});
