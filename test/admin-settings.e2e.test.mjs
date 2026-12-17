import assert from "node:assert/strict";
import { applyAdminSearchFilters } from "./admin-workspace-helpers.mjs";
import {after, before, test} from "node:test";
import {mkdir} from "node:fs/promises";
import {gzipSync} from "node:zlib";
import {chromium} from "playwright";
import {admin, retail, openLocalBrowser, startEditorFixture} from "./editor-integration-fixture.mjs";

let fixture, browser;
const settings = "/api/admin/consumer/settings";
const collectionSettings = "/api/admin/consumer/collection";
// Only the remote storefront is simulated. Authentication, Admin APIs and D1 run in the test Worker.
const storefront = `
let available = true;
const cafes = [
  {id:"market",name:"Market café",address:"Market Place"},
  {id:"harbour",name:"Harbour café",address:"Harbour Road"},
].map(cafe => ({...cafe,available:true,version:1,
  regular:{weekday:{opens:"08:00",closes:"16:00"},saturday:null,sunday:null},exceptions:{}}));
export default {async fetch(request) {
  const route = new URL(request.url).pathname;
  if (route === "/api/control/consumer" && request.method === "GET")
    return Response.json({connected:true, settings:{acceptOrders:available}, orders:[{contact:"fixture-private"}], customers:[{name:"Fixture customer"}]});
  if (route === "/api/control/consumer/settings" && request.method === "PUT") {
    available = (await request.json()).acceptOrders;
    return Response.json({acceptOrders:available});
  }
  if (route === "/api/control/consumer/collection") return Response.json({cafes});
  const cafe = cafes.find(cafe => route === "/api/control/consumer/collection/" + cafe.id);
  if (cafe && request.method === "PUT") {
    const {ifVersion, available, regular, exceptions} = await request.json();
    if (ifVersion !== cafe.version) return Response.json({message:"Collection hours changed. Reload saved settings."}, {status:409});
    Object.assign(cafe, {available, regular, exceptions, version:cafe.version + 1});
    return Response.json({cafe});
  }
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

async function waitForReveal(target) {
  await target.page().locator('#main[aria-busy="false"]').waitFor();
  await target.evaluate(async node => {
    // Measuring during a fractional translate can move the reported bounds.
    const reveals = [];
    for (; node; node = node.parentElement) {
      reveals.push(...node.getAnimations().filter(animation => animation.id === "sc-reveal"));
    }
    await Promise.allSettled(reveals.map(animation => animation.finished));
  });
}

const releaseVersion = "2026.12.12.0735";
const releaseHash = "1c1c3f6a" + "0".repeat(32);
async function releaseMarkers(page, version, release) {
  await page.route(admin + "/", async route => {
    const response = await fixture.request(admin, "/", "GET", undefined, fixture.cookie);
    const headers = Object.fromEntries(response.headers);
    delete headers["content-length"];
    delete headers["content-encoding"];
    const document = (await response.text()).replace(/<meta name="sc-(?:version|release)"[^>]*>/gi, "");
    await route.fulfill({status:response.status, headers, body:document.replace("</head>",
      `<meta name="sc-version" content="${version}"><meta name="sc-release" content="${release}"></head>`)});
  });
}

for (const [device, width, height] of [["phone",390,844], ["desktop",1440,960]]) {
  test(`About Strangers displays the loaded release and is searchable on ${device}`, async t => {
    const phone = device === "phone";
    const context = await openLocalBrowser(fixture,browser,{width,height},true,{hasTouch:phone});
    t.after(() => context.close());
    const page = await context.newPage(), requests = [];
    page.setDefaultTimeout(8000);
    await releaseMarkers(page, releaseVersion, releaseHash);
    await page.goto(admin + "/#settings");
    const settingsSearch = page.getByRole("searchbox", {name:"Search settings"});
    const directory = page.getByRole("navigation", {name:"Settings categories"});
    const aboutLink = directory.getByRole("link", {name:"About Strangers Version " + releaseVersion,exact:true});
    await aboutLink.waitFor();
    assert.equal(await directory.getByRole("link").last().getAttribute("href"), "#settings/about");
    assert.equal(await aboutLink.locator("xpath=ancestor::section[1]").getByRole("heading").textContent(), "System");
    await settingsSearch.fill("version");
    await aboutLink.waitFor();
    await capture(page, "settings-about-search-" + device);
    page.on("request", request => {
      if (new URL(request.url()).pathname.startsWith("/api/admin/")) requests.push(request.url());
    });
    await aboutLink.click();
    const heading = page.getByRole("heading", {name:"About Strangers",exact:true});
    await heading.waitFor();
    await page.waitForFunction(() => document.activeElement.matches(".as-detail-head h2"));
    const footer = page.locator(".as-about footer");
    assert.deepEqual(await footer.locator("dt").allTextContents(), ["Version", "Build"]);
    assert.deepEqual(await footer.locator("dd").allTextContents(), [releaseVersion, releaseHash.slice(0,8)]);
    assert.equal(await footer.locator("dd").first().evaluate(node => getComputedStyle(node).userSelect), "text");
    assert.deepEqual(requests, []);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(page, "settings-about-" + device);
    if (phone) {
      await page.getByRole("link", {name:"Settings",exact:true}).click();
      await aboutLink.waitFor();
      await page.waitForFunction(() => document.activeElement.dataset.setting === "about");
    } else {
      await page.goBack();
      await page.waitForURL(url => url.hash === "#settings");
    }
    assert.equal(await settingsSearch.inputValue(), "version");

    await page.getByRole("button",{name:"Search Admin",exact:true}).click();
    const global = page.getByRole("dialog",{name:"Search Admin"});
    await applyAdminSearchFilters(global, {scope:"pages"});
    await global.getByRole("searchbox",{name:"Search Admin"}).fill("version build");
    await global.getByRole("button",{name:/^About Strangers/}).click();
    await page.waitForURL(url => url.hash === "#settings/about");
    await footer.getByText(releaseVersion,{exact:true}).waitFor();
  });
}

test("About Strangers falls back to a valid build or reports an unavailable version", async t => {
  const context = await openLocalBrowser(fixture,browser,{width:320,height:700},true,{hasTouch:true});
  t.after(() => context.close());
  for (const [marker, build, expected] of [
    ["2026.02.30.0735",releaseHash,["Build",releaseHash.slice(0,8)]],
    ["2026.12.12.2460","unbuilt",["Version unavailable"]],
  ]) {
    const page = await context.newPage();
    try {
      await releaseMarkers(page,marker,build);
      await page.goto(admin + "/#settings/about");
      await page.getByRole("heading",{name:"About Strangers",exact:true}).waitFor();
      const fields = page.locator(".as-about footer").locator("dt, dd, p");
      assert.deepEqual(await fields.allTextContents(), expected);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    } finally {
      await page.close();
    }
  }
});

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
  assert.equal(await directory.getByRole("link").count(), 20);
  await capture(page,"settings-iphone");
  const search = page.getByRole("searchbox", {name:"Search settings"});
  await search.fill("VAT");
  assert.equal(await directory.getByRole("link").count(), 1);
  await page.getByText("1 setting found.", {exact:true}).waitFor();
  await search.press("ArrowDown");
  assert.equal(await directory.getByRole("link").evaluate(link => link === document.activeElement), true);
  await page.keyboard.press("ArrowUp");
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await search.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForURL(url => url.hash === "#settings/invoices");
  await page.getByRole("switch", {name:"Invoice dispatched orders"}).waitFor();
  assert.equal(await directory.isVisible(), false);
  for (const width of [320,390,430]) {
    await page.setViewportSize({width,height:844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Fits " + width + " px");
    const edit = page.getByRole("button",{name:"Edit invoice details",exact:true});
    await waitForReveal(edit);
    const button = await edit.boundingBox(), card = await edit.locator("xpath=ancestor::section[1]").boundingBox();
    assert.ok(button.width >= 100 && button.height <= 70 && button.x + button.width <= card.x + card.width, "Edit button fits its card at " + width + " px");
  }
  await page.setViewportSize({width:390,height:844});
  await capture(page,"settings-iphone-invoicing");
  await page.getByRole("link", {name:"Settings", exact:true}).click();
  await directory.waitFor();
  assert.equal(await search.inputValue(), "VAT");
  await page.waitForFunction(() => document.activeElement.dataset.setting === "invoices");
  const invoiceLink = directory.getByRole("link", {name:"Invoice settings", exact:true});
  assert.equal(await invoiceLink.evaluate(link => link.tabIndex), 0, "returning to the directory keeps the link in tab order");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await invoiceLink.evaluate(link => link === document.activeElement), true);
  await search.fill("no such setting");
  await page.getByText("No matching settings.").waitFor();
  await page.getByRole("button", {name:"Clear search",exact:true}).click();
  assert.equal(await directory.getByRole("link").count(), 20);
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
  for (const [name, hash] of [["Change password","#change"],["Passkeys","#passkeys"]]) {
    const signin = new URL(await page.getByRole("link", {name:new RegExp("^" + name)}).getAttribute("href"));
    assert.equal(signin.hash, hash);
    assert.equal(signin.searchParams.get("next"), admin + "/#settings/account");
  }
  const directory = page.getByRole("navigation",{name:"Settings categories"});
  await directory.getByRole("link",{name:"Invoice settings",exact:true}).click();
  await page.getByRole("switch",{name:"Invoices for customers"}).waitFor();
  assert.ok(await directory.isVisible());
  await directory.evaluate(nav => { nav.scrollTop = nav.scrollHeight; });
  const search = page.getByRole("searchbox",{name:"Search settings"});
  await waitForReveal(search);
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
  const access = page.getByRole("button",{name:"Wholesale access",exact:true}).first();
  await access.waitFor();
  await waitForReveal(access);
  assert.ok((await access.boundingBox()).height >= 44, "Desktop Settings actions support touch");
  assert.equal(await access.evaluate(button => getComputedStyle(button).borderTopLeftRadius), "10px");
  await access.click();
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
  assert.equal(links.length,20);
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

test("Settings can download older retained backups and keeps exports within reach on a phone", async t => {
  const files = await fixture.runtime.getKVNamespace("FILES");
  const ids = [];
  t.after(() => Promise.all(ids.map(id => files.delete("backup:" + id))));
  for (let index = 0; index < 12; index++) {
    const at = Date.UTC(2026, 10, 30 - index, 3, 17);
    const id = new Date(at).toISOString().replace(".000Z", "Z").replaceAll(":", "-");
    const copy = gzipSync(JSON.stringify({id}));
    await files.put("backup:" + id, copy, {metadata:{id, at, by:"daily", bytes:copy.length, docs:index}});
    ids.push(id);
  }
  const context = await openLocalBrowser(fixture, browser, {width:320,height:780}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#settings/data");
  const history = page.locator(".backup-history");
  const older = history.locator("summary");
  await older.waitFor();
  assert.equal(await older.innerText(), "Older backups (2)");
  const downloads = history.getByRole("link", {name:/Download backup from/});
  assert.equal(await downloads.count(), 10);
  await older.press("Enter");
  assert.equal(await downloads.count(), 12);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const oldest = downloads.last();
  assert.equal(await oldest.getAttribute("download"), "");
  const download = await fixture.request(admin, await oldest.getAttribute("href"), "GET", undefined, fixture.cookie);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"), /^attachment/);
  assert.deepEqual(await download.json(), {id:ids.at(-1)});
  await older.click();
  assert.equal(await downloads.count(), 10);
  assert.ok(await page.getByRole("button", {name:"Download all shifts CSV"}).isVisible());
});

test("shift exports fit Settings and both payroll period controls fit Payment Hub", async t => {
  const context = await openLocalBrowser(fixture,browser,{width:1440,height:900},true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#settings/data");
  const exports = page.locator(".backup-exports");
  const download = exports.getByRole("button", {name:"Download all shifts CSV", exact:true});
  const payrollLink = exports.getByRole("link", {name:"Payroll review and CSV"});
  const widths = [320,390,768,1024,1440];
  await payrollLink.waitFor();
  for (const width of widths) {
    await page.setViewportSize({width,height:900});
    await download.waitFor();
    const check = await exports.evaluate(panel => {
      const bounds = node => node.getBoundingClientRect();
      const dates = [...panel.querySelectorAll(".export-dates input")];
      const button = bounds(panel.querySelector('[data-act="shifts"]'));
      return {
        datesFit: dates.length === 2 && dates.every(input => bounds(input).width >= 128 && bounds(input).right <= bounds(panel).right),
        exportFits: button.width > 0 && button.right <= bounds(panel).right,
        fits: document.documentElement.scrollWidth <= innerWidth + 1
      };
    });
    assert.deepEqual(check,{datesFit:true,exportFits:true,fits:true},`shift exports at ${width}px`);
  }
  assert.equal(await payrollLink.getAttribute("href"), "#payment-hub/reconciliation?tool=payroll");
  await payrollLink.click();
  await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=payroll");
  const period = page.getByRole("group", {name:"Payroll period", exact:true});
  const review = page.getByRole("button", {name:"Review payroll", exact:true});
  await period.waitFor();
  assert.equal(await period.getByRole("button", {name:"Month", exact:true}).getAttribute("aria-pressed"), "true");
  for (const width of widths) {
    await page.setViewportSize({width,height:900});
    for (const [mode, name] of [["Month","Month"],["Week","Week of"]]) {
      const toggle = period.getByRole("button", {name:mode, exact:true});
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-pressed"), "true");
      await page.getByRole("combobox", {name, exact:true}).waitFor();
      const check = await period.evaluate(control => {
        const payroll = control.closest(".item");
        const bounds = node => node.getBoundingClientRect();
        const text = bounds(payroll.querySelector(".tx"));
        const selector = [...payroll.querySelectorAll("select")].find(select => bounds(select).width > 0);
        const selected = bounds(selector);
        const button = bounds(payroll.querySelector('[data-act="hours"]'));
        return {
          periodFits: bounds(control).right <= text.right + 1,
          selectorFits: selected.width > 0 && selected.right <= text.right + 1,
          reviewFits: button.width > 0 && button.right <= bounds(payroll).right + 1,
          fits: document.documentElement.scrollWidth <= innerWidth + 1
        };
      });
      assert.deepEqual(check,{periodFits:true,selectorFits:true,reviewFits:true,fits:true},`payroll ${mode.toLowerCase()} at ${width}px`);
    }
  }
  const week = await page.getByRole("combobox", {name:"Week of", exact:true}).inputValue();
  await review.click();
  await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=payroll&mode=week&period=" + week);
  await page.getByRole("region", {name:"Payroll sign-off"}).waitFor();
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

test("retrying a site setting keeps the linked site open and focused", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:390,height:844}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route("**/api/admin/sites", route => route.fulfill({status:503, json:{error:"Unavailable"}}), {times:1});
  const hash = "#settings/sites?site=cafe";
  await page.goto(admin + "/" + hash);
  const retry = page.getByRole("button", {name:"Try again"});
  await retry.waitFor();
  const entry = await page.evaluate(() => history.state.adminEntry);
  await retry.click();
  await page.locator('[data-preserve-open="site-cafe"][open] > summary:focus').waitFor();
  assert.equal(new URL(page.url()).hash, hash);
  assert.equal(await page.evaluate(() => history.state.adminEntry), entry);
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
  assert.equal(await page.getByRole("searchbox", {name:"Find staff by name or role"}).evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await page.getByRole("button", {name:"Edit account"}).first().evaluate(node => node === document.activeElement), true);
});

async function openCollectionSettings(t, viewport, hasTouch) {
  const context = await openLocalBrowser(fixture, browser, viewport, true, {hasTouch});
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(admin + "/#settings");
  await page.getByRole("link", {name:"Café collection", exact:true}).click();
  const cafe = page.locator("#consumerCollectionCafe");
  await cafe.waitFor();
  return {page, cafe, opens:page.getByLabel("Opens"), closes:page.getByLabel("Closes"),
    reload:page.getByRole("button", {name:"Reload saved settings"}),
    preview:page.getByRole("complementary", {name:"Customer preview"})};
}

async function readCafes() {
  const response = await fixture.request(admin,collectionSettings,"GET",undefined,fixture.cookie);
  assert.equal(response.status, 200);
  return (await response.json()).cafes;
}

async function changeSavedClosingTime(id, closes) {
  const cafe = (await readCafes()).find(cafe => cafe.id === id);
  cafe.regular.weekday.closes = closes;
  const response = await fixture.request(admin,collectionSettings + "/" + id,"PUT",{
    ifVersion:cafe.version, available:cafe.available, regular:cafe.regular, exceptions:cafe.exceptions,
  },fixture.cookie);
  assert.equal(response.status, 200);
  return (await response.json()).cafe;
}

test("a time-only collection draft can be reloaded before saving", async t => {
  const {page, opens, reload} = await openCollectionSettings(t, {width:390,height:844}, true);
  const writes = [];
  page.on("request", request => {
    if (request.method() === "PUT" && request.url().includes(collectionSettings)) writes.push(request.url());
  });
  await opens.fill("09:45");
  assert.ok(await reload.isVisible(), "editing only a time makes Reload saved settings available");
  assert.deepEqual(writes, []);
});

for (const [screen, width, height, savedMarketClose, savedHarbourClose, laterMarketClose] of [
  ["phone",390,844,"17:00","18:15","19:00"], ["desktop",1440,900,"17:30","18:45","19:30"],
]) {
  test("reloading one café preserves the other café’s draft and its conflict protection on " + screen, async t => {
    const {page, cafe, opens, reload, preview} = await openCollectionSettings(t, {width,height}, screen === "phone");
    await cafe.selectOption("harbour");
    await opens.fill("09:30");
    await cafe.selectOption("market");
    await opens.fill("09:45");
    await cafe.selectOption("harbour");
    await cafe.selectOption("market");
    const savedHarbour = await changeSavedClosingTime("harbour", savedHarbourClose);
    await changeSavedClosingTime("market", savedMarketClose);

    await page.route("**" + collectionSettings, route => route.fulfill({status:503, json:{message:"Collection hours unavailable."}}), {times:1});
    await reload.click();
    await page.getByRole("alert").filter({hasText:"Collection hours unavailable."}).waitFor();
    assert.equal(await opens.inputValue(), "09:45", "a failed reload keeps the selected café’s draft");
    await reload.click();
    await preview.getByText("08:00–" + savedMarketClose, {exact:true}).waitFor();
    assert.equal(await opens.inputValue(), "08:00", "a successful reload restores the selected café’s saved hours");

    await cafe.selectOption("harbour");
    assert.equal(await opens.inputValue(), "09:30", "reloading Market keeps the Harbour draft");
    const saved = page.waitForResponse(response => response.url().endsWith(collectionSettings + "/harbour") &&
      response.request().method() === "PUT");
    await page.getByRole("button", {name:"Save settings"}).click();
    assert.equal((await saved).status(), 409, "the Harbour draft was made before the other administrator’s change");
    assert.deepEqual((await readCafes()).find(cafe => cafe.id === "harbour"), savedHarbour);
  });

  test("later collection edits survive a slow reload on " + screen, async t => {
    const {page, cafe, opens, closes, reload, preview} = await openCollectionSettings(t, {width,height}, screen === "phone");
    await opens.fill("09:45");
    await cafe.selectOption("harbour");
    await cafe.selectOption("market");
    await changeSavedClosingTime("market", laterMarketClose);
    const release = Promise.withResolvers();
    await page.route("**" + collectionSettings, async route => {
      const cafes = await readCafes();
      await release.promise;
      await route.fulfill({json:{cafes}});
    }, {times:1});
    try {
      const requested = page.waitForRequest(request => request.url().endsWith(collectionSettings));
      await reload.click();
      await requested;
      await closes.fill("20:30");
      await closes.focus();
    } finally { release.resolve(); }
    await preview.getByText("08:00–" + laterMarketClose, {exact:true}).waitFor();
    assert.deepEqual(await closes.evaluate(input => [input.value, input === document.activeElement]), ["20:30",true]);
  });
}

test("Staff access filters loaded accounts locally and restores the search after an empty result", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:390,height:844}, true, {hasTouch:true});
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const reads = [];
  page.on("request", req => { if (req.url().endsWith("/api/admin/settings/team")) reads.push(req.method()); });
  await page.goto(admin + "/#settings");
  const settings = page.getByRole("searchbox", {name:"Search settings"});
  await settings.fill("Staff access");
  await settings.press("Enter");
  const search = page.getByRole("searchbox", {name:"Find staff by name or role"});
  const visible = page.locator("#asMembers .as-row:visible");
  await visible.first().waitFor();
  const total = await visible.count();
  const name = await visible.first().locator("b").textContent();
  await search.fill("no-such-person-123");
  assert.equal(await visible.count(), 0);
  await page.getByRole("button",{name:"Clear staff search"}).click();
  assert.equal(await visible.count(), total);
  assert.equal(await search.evaluate(node => node === document.activeElement),true);
  await search.fill(name.toUpperCase());
  await search.press("ArrowDown");
  assert.ok(await visible.first().getByRole("button",{name:"Edit account"}).evaluate(node => node === document.activeElement));
  for (const width of [320,390,820,1440]) {
    await page.setViewportSize({width,height:844});
    const [edit, access] = await Promise.all((await visible.first().getByRole("button").all()).map(b => b.boundingBox()));
    assert.ok(edit.height >= 44 && Math.abs(edit.height-access.height)<1 && Math.abs(edit.width-access.width)<1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  assert.deepEqual(reads, ["GET"]);
});

for (const width of [320, 1440]) test(`Settings jumps between categories and explains search matches at ${width}px`, async t => {
  const context = await openLocalBrowser(fixture, browser, {width,height:700}, true, {hasTouch:width < 760});
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.emulateMedia({colorScheme:width < 760 ? "dark" : "light", reducedMotion:"reduce"});
  await page.goto(admin + "/#settings");
  const nav = page.getByRole("navigation", {name:"Settings categories"});
  const search = page.getByRole("searchbox", {name:"Search settings"});
  await search.waitFor();
  assert.equal(await nav.locator('[aria-current=page]').count(), width === 320 ? 0 : 1);
  if (width === 1440) assert.equal(await nav.locator('[aria-current=page]').getAttribute("data-setting"), "account");
  await capture(page, "settings-browse-" + width);
  await page.getByRole("combobox", {name:"Jump to settings category"}).selectOption({label:"Delivery"});
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), "royal-mail");
  const first = await nav.locator('[data-setting="royal-mail"]').boundingBox();
  assert.ok(first.y > 0 && first.y + first.height < 630);
  assert.equal(new URL(page.url()).hash, "#settings");
  await page.keyboard.press("End");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), "about");
  await page.keyboard.press("Home");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), "account");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.type("slack");
  assert.equal(await nav.getByRole("link").count(), 2);
  const match = nav.getByRole("link", {name:"Wholesale notifications", exact:true});
  assert.match(await match.locator("small:visible").innerText(), /Slack/);
  await capture(page, "settings-matches-" + width);
  await search.press("ArrowDown");
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  assert.equal(await nav.getByRole("link").count(), 20);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (width === 1440) {
    await page.goto(admin + "/#settings/about");
    await page.locator(".as-about").waitFor();
    const box = await nav.locator('[aria-current=page]').boundingBox(), frame = await nav.boundingBox();
    assert.ok(box.y >= frame.y && box.y + box.height <= Math.min(frame.y + frame.height + 1, 700));
  }
});

test("Backups never report success for an unreadable save acknowledgement", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:390,height:800}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  let posts = 0;
  await page.route("**/api/admin/backups", route => {
    if (route.request().method() !== "POST") return route.fallback();
    posts++;
    if (posts === 1) return route.fulfill({status:200, contentType:"text/html", body:"<html>Reconnect</html>"});
    if (posts === 2) return route.fulfill({status:200, json:{}});
    return route.fulfill({status:303, headers:{location:"/backup-redirect"}});
  });
  await page.goto(admin + "/#settings/data");
  const save = page.getByRole("button", {name:"Back up now"});
  await save.click();
  await page.getByText(/Couldn’t confirm the change/).waitFor();
  assert.equal(posts,1);
  assert.equal(await save.isEnabled(),true);
  assert.equal(await page.getByText("Backup made",{exact:true}).count(),0);
  await save.click();
  await page.getByText(/Couldn’t confirm the backup/).waitFor();
  assert.equal(await save.isEnabled(),true);
  await page.route("**/backup-redirect", route => route.fulfill({json:{backup:{id:"wrong-endpoint"}}}));
  await save.click();
  await page.getByText(/Couldn’t confirm the change/).waitFor();
  assert.equal(posts,3);
  assert.equal(await save.isEnabled(),true);
  assert.equal(await page.getByText("Backup made",{exact:true}).count(),0);
});
