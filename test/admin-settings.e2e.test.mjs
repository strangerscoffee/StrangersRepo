import assert from "node:assert/strict";
import {after, before, test} from "node:test";
import {mkdir} from "node:fs/promises";
import {chromium} from "playwright";
import {admin, retail, openLocalBrowser, startEditorFixture} from "./editor-integration-fixture.mjs";

let fixture, browser;
const settings = "/api/admin/consumer/settings";
// Only the remote storefront is simulated. Authentication, Admin APIs and D1 run in the test Worker.
const storefront = `
let available = true;
export default {async fetch(request) {
  const route = new URL(request.url).pathname;
  if (route === "/api/control/consumer" && request.method === "GET")
    return Response.json({connected:true, settings:{acceptOrders:available}, orders:[{contact:"fixture-private"}], customers:[{name:"Fixture customer"}]});
  if (route === "/api/control/consumer/settings" && request.method === "PUT") {
    available = (await request.json()).acceptOrders;
    return Response.json({acceptOrders:available});
  }
  if (route === "/api/control/consumer/collection") return Response.json({cafes:[{
    id:"market",name:"Market café",address:"Market Place",version:1,
    regular:{weekday:{opens:"08:00",closes:"16:00"},saturday:null,sunday:null},exceptions:{}
  }]});
  return Response.json({}, {status:404});
}};
`;
before(async () => {
  fixture = await startEditorFixture({retailWorker:{config:{name:"settings-test-storefront", compatibilityDate:"2026-10-01",
    manifest:{mainModule:"retail.mjs", modules:{"retail.mjs":{type:"esm",contents:storefront}}}}}});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function capture(page, name) {
  if (!process.env.SETTINGS_SHOT_DIR) return;
  await mkdir(process.env.SETTINGS_SHOT_DIR, {recursive:true});
  await page.locator("#toast").waitFor({state:"hidden"});
  await page.mouse.move(2,2);
  await page.screenshot({path:process.env.SETTINGS_SHOT_DIR + "/" + name + ".png", animations:"disabled"});
}

test("Admin Settings opens from More, searches, edits and returns to the directory on a phone", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:390,height:844}, true, {hasTouch:true});
  t.after(() => context.close());
  const page = await context.newPage(), errors = [], mutations = [];
  page.setDefaultTimeout(7000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", req => {if (req.url().includes("/api/admin/") && req.method() !== "GET") mutations.push(req.method());});
  await page.goto(admin + "/#more");
  await page.locator('#main [data-go="settings"]').click();
  const directory = page.getByRole("navigation", {name:"Settings categories"});
  await directory.waitFor();
  assert.equal(await directory.getByRole("link").count(), 19);
  await capture(page,"settings-iphone");
  const search = page.getByRole("searchbox", {name:"Search settings"});
  await search.fill("VAT");
  assert.equal(await directory.getByRole("link").count(), 1);
  await search.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForURL(url => url.hash === "#settings/invoices");
  await page.getByRole("switch", {name:"Invoice dispatched orders"}).waitFor();
  assert.equal(await directory.isVisible(), false);
  for (const width of [320,390,430]) {
    await page.setViewportSize({width,height:844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Fits " + width + " px");
    const edit = page.getByRole("button",{name:"Edit invoice details",exact:true});
    const button = await edit.boundingBox(), card = await edit.locator("xpath=ancestor::section[1]").boundingBox();
    assert.ok(button.width >= 100 && button.height <= 70 && button.x + button.width <= card.x + card.width, "Edit button fits its card at " + width + " px");
  }
  await page.setViewportSize({width:390,height:844});
  await capture(page,"settings-iphone-invoicing");
  await page.getByRole("link", {name:"Settings", exact:true}).click();
  await directory.waitFor();
  assert.equal(await search.inputValue(), "VAT");
  await page.waitForFunction(() => document.activeElement.dataset.setting === "invoices");
  const invoiceLink = directory.getByRole("link", {name:"Invoicing", exact:true});
  assert.equal(await invoiceLink.evaluate(link => link.tabIndex), 0, "returning to the directory keeps the link in tab order");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await invoiceLink.evaluate(link => link === document.activeElement), true);
  await search.fill("no such setting");
  await page.getByText("No matching settings.").waitFor();
  await page.getByRole("button", {name:"Clear search",exact:true}).click();
  assert.equal(await directory.getByRole("link").count(), 19);
  assert.equal(await search.evaluate(input => document.activeElement === input), true);
  await search.fill("banner");
  await directory.getByRole("link", {name:"Wholesale announcement"}).click();
  await page.getByRole("button", {name:"Edit announcement"}).click();
  const form = page.locator("#wAnnForm");
  await form.getByLabel("Heading (optional)").fill("Collection hours");
  await form.getByLabel("Message", {exact:true}).fill("The roastery opens at nine.");
  assert.deepEqual(mutations, []);
  await page.getByRole("dialog").getByRole("button", {name:"Save",exact:true}).click();
  await form.waitFor({state:"detached"});
  await page.getByText("Collection hours", {exact:true}).waitFor();
  const saved = await (await fixture.request(admin,"/api/admin/wholesale/announcement","GET",undefined,fixture.cookie)).json();
  assert.equal(saved.title,"Collection hours");
  assert.equal(saved.enabled,false);
  await page.goBack();
  await search.waitFor();
  assert.equal(await search.inputValue(),"banner");
  assert.deepEqual(mutations,["PUT"]);
  assert.deepEqual(errors,[]);
});

test("Desktop deep links open the same editors and only the selected function is read", async t => {
  const context = await openLocalBrowser(fixture,browser,{width:1440,height:960},true);
  t.after(() => context.close());
  const page = await context.newPage(), reads = [], errors = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", req => {if(req.method() === "GET") reads.push(new URL(req.url()).pathname);});
  await page.goto(admin + "/#settings");
  await page.getByRole("heading",{name:"My account",exact:true}).waitFor();
  assert.ok(!reads.some(path => /^\/api\/admin\/(consumer|wholesale|crm|people|backups)$/u.test(path)));
  const directory = page.getByRole("navigation",{name:"Settings categories"});
  await directory.getByRole("link",{name:"Invoicing",exact:true}).click();
  await page.getByRole("switch",{name:"Invoices for customers"}).waitFor();
  assert.ok(await directory.isVisible());
  await directory.evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
  const search = page.getByRole("searchbox",{name:"Search settings"});
  const searchBox = await search.boundingBox();
  assert.ok(searchBox.y >= 0 && searchBox.y + searchBox.height < 220, "Search stays visible when browsing lower categories");
  await page.setViewportSize({width:1440,height:600});
  assert.ok(await directory.evaluate(nav => { nav.scrollTop = nav.scrollHeight; return nav.scrollTop > 0; }));
  await search.fill("a");
  assert.ok(await directory.evaluate(nav => nav.scrollHeight > nav.clientHeight && nav.scrollTop === 0), "new search starts at first results in the scrollable rail");
  await search.press("ArrowDown");
  assert.ok(await directory.getByRole("link").first().evaluate(link => link === document.activeElement));
  await search.fill("");
  await page.setViewportSize({width:1440,height:960});
  await capture(page,"settings-desktop");
  await directory.getByRole("link",{name:"Staff access",exact:true}).click();
  await page.getByRole("button",{name:"Wholesale access",exact:true}).first().click();
  await page.getByRole("dialog",{name:"Wholesale orders access"}).waitFor();
  await page.getByRole("button",{name:"Cancel",exact:true}).click();
  const teamPath = "/api/admin/settings/team";
  assert.ok(!reads.includes("/api/admin/people"));
  const team = await (await fixture.request(admin,teamPath,"GET",undefined,fixture.cookie)).json();
  assert.deepEqual(Object.keys(team.people[0]).sort(), ["emailPrefs","hasEmail","id","name","role","weeklySites"]);
  assert.equal((await fixture.request(admin,teamPath)).status,401);
  assert.equal((await fixture.request(retail,teamPath,"GET",undefined,fixture.cookie)).status,404);
  await page.goto(admin + "/#crm/settings");
  await page.getByRole("heading",{name:"Customer settings",exact:true}).waitFor();
  assert.equal(new URL(page.url()).hash,"#settings/crm");
  const {features} = await (await fixture.request(admin,"/api/admin/crm/features","GET",undefined,fixture.cookie)).json();
  const switches = page.getByRole("switch",{checked:false});
  assert.deepEqual(await switches.evaluateAll(nodes => nodes.map(node => node.id).sort()),
    features.map(feature => "crm-switch-" + feature.id).sort());
  assert.equal(await page.getByRole("switch",{checked:true}).count(),0);
  await directory.getByRole("link",{name:"QuickBooks",exact:true}).click();
  await page.getByRole("button",{name:"Manage QuickBooks",exact:true}).click();
  await page.locator('#qbConnectionForm [data-sheet="wi-back"]').first().click();
  await page.getByRole("button",{name:"Manage QuickBooks",exact:true}).waitFor();
  assert.equal(new URL(page.url()).hash,"#settings/quickbooks");
  await directory.getByRole("link",{name:"Storefront checkout",exact:true}).click();
  await page.getByRole("button",{name:"Pause checkout",exact:true}).click();
  await page.getByRole("dialog").getByRole("button",{name:"Pause checkout",exact:true}).click();
  await page.getByRole("button",{name:"Resume checkout",exact:true}).waitFor();
  assert.deepEqual(await (await fixture.request(admin,settings,"GET",undefined,fixture.cookie)).json(), {connected:true, settings:{acceptOrders:false}});
  assert.equal((await fixture.request(admin,settings)).status,401);
  assert.equal((await fixture.request(retail,settings,"GET",undefined,fixture.cookie)).status,404);
  assert.ok(!reads.includes("/api/admin/consumer"));
  assert.deepEqual(errors,[]);
});

test("every settings function opens on a phone, and draft edits preserve concurrent work", async t => {
  const context = await openLocalBrowser(fixture,browser,{width:375,height:812},true,{hasTouch:true});
  t.after(() => context.close());
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(7000);
  page.on("pageerror", e => errors.push(e.message));
  await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await page.goto(admin + "/#settings");
  await page.getByRole("searchbox",{name:"Search settings"}).waitFor();
  const links = await page.locator(".as-setting").evaluateAll(anchors => anchors.map(a => a.hash));
  assert.equal(links.length,19);
  for (const hash of links) {
    await page.goto(admin + "/" + hash);
    await page.locator(`#main[aria-busy="false"] .admin-settings[data-setting-page="${hash.split("/")[1]}"]`).waitFor();
    assert.equal(await page.locator('.as-detail').isVisible(),true,hash);
    assert.equal(await page.getByText("Setting unavailable",{exact:true}).count(),0,hash);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), hash + " fits a phone");
  }
  await page.goto(admin + "/#settings/roasting");
  await page.getByRole("button",{name:"Edit batch settings"}).click();
  await page.getByLabel("Green coffee per batch (kg)").fill("12");
  await page.getByRole("dialog").getByRole("button",{name:"Save",exact:true}).click();
  await page.getByText("12 kg",{exact:true}).waitFor();
  await page.goto(admin + "/#settings/appearance");
  const theme = page.getByRole("combobox",{name:"Theme",exact:true});
  await theme.selectOption("sage");
  await page.getByRole("button",{name:"Save to draft"}).click();
  await page.getByText("Theme saved to the draft.").waitFor();
  const editor = "/api/admin/consumer/editor";
  const readDraft = async () => (await fixture.request(admin,editor,"GET",undefined,fixture.cookie)).json();
  const saved = await readDraft();
  assert.equal(saved.draft.theme,"sage");
  const published = await (await fixture.request(admin,editor+"/published","GET",undefined,fixture.cookie)).json();
  assert.equal(published.document.theme,"heritage");
  const competing = await fixture.request(admin,editor,"PUT",{revision:saved.revision,document:{...saved.draft,theme:"espresso"}},fixture.cookie);
  assert.equal(competing.status,200);
  await theme.selectOption("oat");
  await page.getByRole("button",{name:"Save to draft"}).click();
  await page.getByRole("button",{name:"Reload draft"}).click();
  await page.waitForFunction(() => document.querySelector("#consumerTheme")?.value === "espresso");
  assert.equal((await readDraft()).draft.theme,"espresso");
  await page.goto(admin + "/#consumer/collection");
  await page.locator("#consumerCollectionCafe").waitFor();
  assert.equal(new URL(page.url()).hash,"#settings/collection");
  await page.goto(admin + "/#settings/royal-mail");
  await page.getByRole("switch",{name:"New Royal Mail bookings"}).waitFor();
  await capture(page,"settings-iphone-shipping-dark");
  assert.deepEqual(errors,[]);
});

test("payroll and shift exports use the available panel width inside Settings", async t => {
  const context = await openLocalBrowser(fixture,browser,{width:1440,height:900},true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#settings/data");
  const exports = page.locator(".backup-exports");
  await exports.waitFor();
  for (const width of [320,390,768,1024,1440]) {
    await page.setViewportSize({width,height:900});
    const check = await exports.evaluate(panel => {
      const bounds = node => node.getBoundingClientRect();
      const period = panel.querySelector('[aria-label="Payroll period"]'), payroll = period.closest(".item");
      const dates = [...panel.querySelectorAll(".export-dates input")];
      return {
        periodFits: bounds(period).right <= bounds(payroll.querySelector(".tx")).right + 1,
        datesFit: dates.every(input => bounds(input).width >= 128 && bounds(input).right <= bounds(panel).right),
        fits: document.documentElement.scrollWidth <= innerWidth + 1
      };
    });
    assert.deepEqual(check,{periodFits:true,datesFit:true,fits:true},`exports at ${width}px`);
  }
});

test("loading another settings page preserves later directory input and keyboard focus", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:1280, height:800}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#settings");
  const search = page.getByRole("searchbox", {name:"Search settings"});
  const staff = page.getByRole("link", {name:"Staff access", exact:true});
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/admin/settings/team", async route => { await gate; await route.fallback(); });
  try {
    await staff.click();
    await page.locator('.as-detail[aria-busy="true"]').waitFor();
    assert.equal(await page.locator('.as-detail[aria-busy="true"]').getAttribute("aria-label"), "Staff access");
    await search.fill("mail");
    await search.evaluate(input => input.setSelectionRange(1, 3, "backward"));
  } finally { release(); }
  await page.getByRole("button", {name:"Edit account"}).first().waitFor();
  assert.deepEqual(await search.evaluate(input => [document.activeElement === input, input.value,
    input.selectionStart, input.selectionEnd, input.selectionDirection]), [true,"mail",1,3,"backward"]);
  await page.keyboard.type("X");
  assert.equal(await search.inputValue(), "mXl");
});

test("slow settings navigation honours a later category or sidebar focus", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:1280,height:800}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#settings");
  const directory = page.getByRole("navigation", {name:"Settings categories"});
  const access = directory.getByRole("link", {name:"Staff access", exact:true});
  const notifications = directory.getByRole("link", {name:"Staff notifications", exact:true});
  let gate;
  await page.route("**/api/admin/settings/team", async route => { await gate; await route.fallback(); });
  for (const [open, destination, ready] of [
    [access, notifications, page.getByRole("button", {name:"Edit account"}).first()],
    [notifications, page.locator("#whoBtn"), page.getByRole("heading", {name:"Rota emails"})],
  ]) {
    let release;
    gate = new Promise(resolve => { release = resolve; });
    try {
      await open.click();
      await page.locator('.as-detail[aria-busy="true"]').waitFor();
      await destination.focus();
    } finally { release(); }
    await ready.waitFor();
    assert.equal(await destination.evaluate(node => node === document.activeElement), true);
  }
});

test("retrying a settings detail keeps keyboard navigation in the recovered detail", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:390,height:844}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route("**/api/admin/settings/team", route => route.fulfill({status:503, json:{error:"Unavailable"}}), {times:1});
  await page.goto(admin + "/#settings/access");
  const retry = page.getByRole("button", {name:"Try again"});
  await retry.focus();
  await retry.press("Enter");
  await page.getByRole("button", {name:"Edit account"}).first().waitFor();
  const heading = page.getByRole("heading", {name:"Staff access", exact:true});
  assert.equal(await heading.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await page.getByRole("button", {name:"Edit account"}).first().evaluate(node => node === document.activeElement), true);
});
