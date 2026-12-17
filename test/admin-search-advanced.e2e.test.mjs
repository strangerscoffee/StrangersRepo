import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

let browser, fixture;
before(async () => {
  fixture = await startEditorFixture();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function searchWindow(t, viewport, respond) {
  const context = await openLocalBrowser(fixture, browser, viewport, true, { hasTouch: viewport.width < 700 });
  const page = await context.newPage();
  const errors = [], requests = [];
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/admin/search**", async route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const reply = await respond(body);
    await route.fulfill({ json: { unavailable: [], ...reply } });
  });
  await page.goto(admin + "/#activity");
  await page.getByRole("heading", { name: "Activity", exact: true }).waitFor();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Search Admin" });
  const input = dialog.getByRole("searchbox", { name: "Search Admin" });
  await input.waitFor();
  const button = name => dialog.getByRole("button", { name, exact: true });
  const result = key => dialog.locator(`[data-search-result="${key}"]`);
  return { page, dialog, input, button, result, requests };
}

const invoice = { kind: "invoice", id: "713", title: "Invoice 8213", subtitle: "Indigo Coffee",
  amountPence: 16150, status: "Overdue", route: "#payment-hub/invoices?invoice=713" };
const extra = { ...invoice, id: "712", title: "Invoice 8212", route: "#payment-hub/invoices?invoice=712" };
const customer = { kind: "business", id: "indigo", title: "Indigo Coffee", route: "#crm/customers/indigo" };

for (const viewport of [{width: 390, height: 560}, {width: 1366, height: 810}]) {
  test(`Total filters reject a reversed range and preserve the name on reset at ${viewport.width}px`, async t => {
    const { dialog, input, button, result, requests } = await searchWindow(t, viewport, ({ q }) =>
      ({ results: q.includes("min:") && q.includes("max:") ? [invoice] : [] }));
    await input.fill("Indigo");
    await button("Search filters").click();
    const min = dialog.getByRole("textbox", { name: "Minimum total", exact: true });
    const max = dialog.getByRole("textbox", { name: "Maximum total", exact: true });
    await dialog.getByRole("combobox", { name: "Status", exact: true }).selectOption({ label: "Overdue" });
    await min.fill("25.50");
    await max.fill("20");
    await button("Apply filters").click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await input.inputValue(), "Indigo");
    assert.equal(requests.some(req => req.q.includes("£")), false);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await max.fill("300");
    await button("Apply filters").click();
    await result("invoice:713").waitFor();
    const { q } = requests.at(-1);
    assert.match(q, /\bIndigo\b/);
    assert.match(q, /\bstatus:overdue\b/);
    assert.match(q, /(?:^| )min:£25\.50?(?= |$)/);
    assert.match(q, /(?:^| )max:£300(?:\.00?)?(?= |$)/);
    await button("Search filters").click();
    assert.equal(Number(await min.inputValue()), 25.5);
    assert.equal(Number(await max.inputValue()), 300);
    await button("Cancel").click();
    await button("Reset filters").click();
    assert.equal(await input.inputValue(), "Indigo");
    await result("invoice:713").waitFor({ state: "detached" });
  });
}

test("Expanding invoices preserves customer results without duplicating invoices", async t => {
  const { input, button, result, requests } = await searchWindow(t, { width: 1366, height: 820 }, ({ expand }) =>
    expand ? { results: [invoice, extra] } : { results: [customer, invoice], more: ["Invoices"] });
  await input.fill("Indigo");
  await result("business:indigo").waitFor();
  await button("Show more Invoices").click();
  await result("invoice:712").waitFor();
  const { q, scope, source, expand } = requests.at(-1);
  assert.deepEqual({ q, scope, source, expand }, { q: "Indigo", scope: "all", source: "Invoices", expand: true });
  assert.equal(await result("invoice:713").count(), 1);
  assert.equal(await result("business:indigo").count(), 1);
  assert.equal(await button("Show more Invoices").isVisible(), false);
});

test("A late expansion cannot restore the previous search or alter the new preview", async t => {
  const { page, dialog, input, button, result } = await searchWindow(t, { width: 1366, height: 820 }, ({ q, expand }) => {
    if (q === "Rowan") return { results: [{ kind: "person", id: "rowan", title: "Rowan", route: "#people?person=rowan" }] };
    return expand ? { results: [invoice, extra] } : { results: [invoice], more: ["Invoices"] };
  });
  // Hold the completed response until the newer preview has rendered. The
  // request is already finished, so cancellation alone cannot protect the UI.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (new URL(url, location.href).pathname !== "/api/admin/search" || !JSON.parse(init.body).expand) return response;
      const data = await response.json();
      await new Promise(resolve => { window.releaseSearch = resolve; });
      return Response.json(data);
    };
  });
  await input.fill("Indigo");
  await button("Show more Invoices").click();
  await page.waitForFunction(() => typeof window.releaseSearch === "function");
  await input.fill("Rowan");
  await result("person:rowan").waitFor();
  await page.evaluate(() => {
    window.releaseSearch();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await input.inputValue(), "Rowan");
  assert.equal(await dialog.locator('[data-search-result^="invoice:"]').count(), 0);
  assert.equal(await dialog.locator('a[data-search="open"]').getAttribute("href"), "#people?person=rowan");
});

test("Short phone keyboards can select a valid shift and cannot open an invalid schedule target", async t => {
  const week = "#schedule/week/2026-12-14";
  const routes = [week, week + "/add", "#schedule/week/2026-02-31", "#settings", "https://outside.invalid/" + week];
  const { page, dialog, input, result } = await searchWindow(t, { width: 320, height: 460 }, () => ({
    results: routes.map((route, i) => ({ kind: "shift", id: "staff." + (i + 1), title: "River · Café", route }))
  }));
  await input.fill("shifts tomorrow");
  const shift = result("shift:staff.1");
  await shift.waitFor();
  assert.equal(await dialog.locator('[data-search-result^="shift:"]').count(), 1);
  await input.press("ArrowDown");
  assert.ok(await shift.evaluate(node => node === document.activeElement));
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  const box = await shift.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 461 && box.height >= 44);
  await page.keyboard.press("Enter");
  const open = dialog.locator('a[data-search="open"]');
  await open.waitFor();
  assert.equal(await open.getAttribute("href"), week);
  await page.keyboard.press("Escape");
  assert.ok(await shift.evaluate(node => node === document.activeElement));
});

test("Quick searches keep the name editable, and individual filters can be removed on a phone", async t => {
  const { page, dialog, input, button, result, requests } = await searchWindow(t, { width:390,height:820 }, ({q}) => ({
    results:q.includes("Indigo") && q.includes("overdue") ? [invoice] : []
  }));
  await button("Overdue invoices").click();
  await button("Remove Overdue").waitFor();
  assert.equal(await input.inputValue(), "");
  await input.fill("Indigo");
  await result("invoice:713").waitFor();
  assert.equal(requests.at(-1).q,"Indigo status:overdue");
  await button("Search filters").click();
  await dialog.locator('[name="min"]').fill("10");
  await dialog.locator('[name="max"]').fill("175");
  await dialog.locator('[name="range"]').selectOption("last month");
  await button("Apply filters").click();
  await result("invoice:713").waitFor();
  assert.equal(await input.inputValue(),"Indigo");
  assert.equal(requests.at(-1).q, "Indigo status:overdue min:£10.00 max:£175.00 last month");
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.WS_ADMIN_SEARCH_SHOTS) await page.screenshot({path:process.env.WS_ADMIN_SEARCH_SHOTS + "/filters-applied.png",animations:"disabled"});
  await button("Remove Last month").click();
  await result("invoice:713").waitFor();
  assert.equal(requests.at(-1).q, "Indigo status:overdue min:£10.00 max:£175.00");
  await page.evaluate(() => document.documentElement.setAttribute("data-hide-figures",""));
  await dialog.locator('[data-remove-filter="total"]').waitFor({state:"detached"});
  await result("invoice:713").waitFor();
  assert.equal(requests.at(-1).q,"Indigo status:overdue");
  assert.ok(requests.at(-1).hidden);
  assert.doesNotMatch(await dialog.innerText(), /£/);
  await button("Remove Overdue").click();
  await result("invoice:713").waitFor({state:"detached"});
  assert.equal(await input.inputValue(),"Indigo");
});

test("The filters panel recognises interpreted phrases and clearing the query clears the badge", async t => {
  const { dialog,input,button,result } = await searchWindow(t,{ width:1366,height:820 },() => ({
    results:[invoice], criteria:{text:"Indigo",status:"overdue",intent:"invoice",minPence:10001},
    dates:{from:"2026-12-14",to:"2026-12-14"}
  }));
  await input.fill("overdue invoices Indigo over £100 14 Dec");
  await result("invoice:713").waitFor();
  await input.press("Alt+f");
  assert.equal(await dialog.locator('[name="min"]').inputValue(),"100.01");
  assert.equal(await dialog.locator('[name="status"]').inputValue(),"overdue");
  assert.equal(await dialog.locator('[name="from"]').inputValue(),"2026-12-14");
  await button("Cancel").click();
  await button("Clear search").click();
  assert.equal(await button("Reset filters").isVisible(),false);
  assert.equal(await dialog.locator(".admin-search-chips").count(),0);
});

test("The action finder works across categories without a record search", async t => {
  const { dialog,input,button,result,requests } = await searchWindow(t,{ width:1366,height:820 },() => ({results:[]}));
  await button("Actions").click();
  await result("page:action/theme").waitFor();
  assert.equal(await input.inputValue(),">");
  await button("Search filters").click();
  await dialog.locator('select[name="scope"]').selectOption("money");
  await button("Apply filters").click();
  await input.fill(">theme");
  await result("page:action/theme").waitFor();
  assert.equal(await dialog.locator("[data-search-result]").count(),1);
  assert.equal(await dialog.locator('select[name="scope"]').inputValue(),"all");
  assert.deepEqual(requests,[]);
});

test("Changing dates or removing an assignment filter keeps the search in the rota", async t => {
  const shift = { kind:"shift",id:"cafe.1",title:"Rowan · Café",route:"#schedule/week/2026-12-14" };
  const {input,dialog,button,result,requests} = await searchWindow(t,{width:390,height:840},({q}) => ({
    results:[shift], criteria:{intent:"shift",text:q.includes("Rowan")?"Rowan":"",status:q.includes("open-shift")?"open-shift":undefined},
    dates:{from:"2026-12-14",to:"2026-12-20"}
  }));
  await input.fill("shifts Rowan next week");
  await result("shift:cafe.1").waitFor();
  await button("Search filters").click();
  await dialog.locator('[name="range"]').selectOption("this week");
  await button("Apply filters").click();
  await result("shift:cafe.1").waitFor();
  assert.equal(requests.at(-1).scope,"people");
  assert.equal(requests.at(-1).q,"shifts Rowan this week");
  await button("Reset filters").click();
  await button("Clear search").click();
  await button("Open shifts").click();
  await result("shift:cafe.1").waitFor();
  await button("Remove Open shifts").click();
  await result("shift:cafe.1").waitFor();
  assert.equal(requests.at(-1).q,"shifts this week");
});

test("An edit made during a slow search replaces the interpreted status and keeps the name", async t => {
  let release;
  const blocked = new Promise(resolve => {release=resolve;});
  const {input,dialog,button,result,requests} = await searchWindow(t,{width:1366,height:820},async ({q}) => {
    if (q.startsWith("overdue invoices")) await blocked;
    return { results:[invoice], criteria:{intent:"invoice",text:"Indigo",status:"overdue"} };
  });
  await input.fill("overdue invoices Indigo");
  await button("Search filters").click();
  await dialog.locator('[name="status"]').selectOption("settled");
  assert.ok(await button("Apply filters").isDisabled());
  release();
  await button("Apply filters").click();
  await result("invoice:713").waitFor();
  assert.equal(requests.at(-1).q,"Indigo status:settled");
});

for (const width of [320,1366]) {
  test(`Search starts compact with all pages and lookup tools still available at ${width}px`, async t => {
    const {dialog,button,input,requests,result} = await searchWindow(t,{width,height:768},() => ({results:[]}));
    const header = await dialog.locator(".admin-search-head").boundingBox();
    assert.ok(header.height <= 84);
    assert.equal(await dialog.locator('[data-search-prefix]:visible,select:visible').count(),0);
    assert.equal(await dialog.locator("[data-example]").count(),4);
    assert.equal(await dialog.locator("[data-search-result]").count(),6);
    assert.ok(await button("Search filters").isVisible());
    await button("All pages").click();
    assert.ok(await dialog.locator("[data-search-result]").count()>30);
    await input.fill("version build");
    await result("page:settings/about").waitFor();
    assert.equal(requests.length,0);
    await button("Search filters").click();
    await button("Order reference").waitFor();
    await button("Cancel").click();
    assert.equal(await input.inputValue(),"version build");
    await button("Reset filters").click();
    assert.equal(await input.inputValue(),"version build");
    assert.equal(await dialog.locator('select[name="scope"]').inputValue(),"all");
  });
}
