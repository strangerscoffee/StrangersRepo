import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {admin, openLocalBrowser, startEditorFixture} from "./editor-integration-fixture.mjs";

const daily = ["Today", "Directory", "Follow-ups"];
const groups = {
  Campaigns: [["Segments", "#crm/segments"], ["Drafts", "#crm/drafts"], ["Messages", "#crm/messages"]],
  Tools: [["Customer activity", "#crm/activity"], ["Data health", "#crm/health"], ["Customer settings", "#settings/crm"]],
};

test("Customers navigation keeps daily work accessible on phones and moves into the Admin sidebar on desktop", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  async function setFeature(id, enabled) {
    const response = await fixture.request(admin, "/api/admin/crm/features/" + id, "PUT", {enabled}, fixture.cookie);
    assert.equal(response.status, 200, id);
  }
  for (const id of ["workspace", "overview", "customers", "followups", "sources.wholesale", "segments", "drafts", "messages", "activity"]) {
    await setFeature(id, true);
  }
  const db = await fixture.runtime.getD1Database("DB");
  const now = Date.now();
  const yesterday = new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/London", year:"numeric", month:"2-digit", day:"2-digit"}).format(now - 86_400_000);
  const order = {customerId:"market-hall", status:"New", preview:false, createdAt:now, dispatchDate:yesterday, standing:{every:1}};
  await db.batch([
    db.prepare("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=? WHERE id='wholesale'").bind(now),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('wholesale',1,'market-hall','Market Hall Coffee','market hall coffee','active',1,'[]')"),
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order','WS-NAVIGATION',?,1,?)").bind(JSON.stringify(order), now),
  ]);
  const context = await openLocalBrowser(fixture, browser, {width:320, height:844}, true);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(admin + "/#crm");
  const main = page.getByRole("main");
  const primary = main.getByRole("navigation", {name:"Customer sections", exact:true});
  const menu = page.getByRole("button", {name:"Customer menu", exact:true});
  const dialog = page.getByRole("dialog", {name:"Customer menu", exact:true});
  const sidebar = page.locator("#sideNav");
  const desktop = sidebar.getByRole("navigation", {name:"Customer sections", exact:true});
  const attention = main.getByRole("heading", {name:/Needs attention/i});
  const overview = main.getByRole("heading", {name:"Customer overview", exact:true});
  await main.getByText("Market Hall Coffee", {exact:true}).waitFor();
  assert.ok(await attention.isVisible());
  assert.ok(await overview.isVisible());
  const overviewHandle = await overview.elementHandle();
  assert.ok(await attention.evaluate((heading, following) =>
    Boolean(heading.compareDocumentPosition(following) & Node.DOCUMENT_POSITION_FOLLOWING), overviewHandle));
  await overviewHandle.dispose();
  const profiles = main.locator(".crm-number").filter({has:page.getByRole("link",{name:/Browse .* customer profiles/})});
  await profiles.click({position:{x:10,y:10}});
  await page.waitForURL("**/#crm/customers");
  await page.goBack();
  await overview.waitFor();

  for (const width of [320, 390, 768, 1023]) {
    await page.setViewportSize({width, height:844});
    await primary.getByRole("link", {name:"Directory", exact:true}).waitFor();
    assert.deepEqual(await primary.getByRole("link").allTextContents(), daily);
    const singleRow = await primary.getByRole("link").evaluateAll(links => {
      const bounds = links.map(link => link.getBoundingClientRect());
      return bounds.every(rect => Math.abs(rect.top - bounds[0].top) < 1 && rect.height >= 44);
    });
    assert.ok(singleRow, "daily links fit one accessible row at " + width);
    assert.ok(await menu.isVisible());
    assert.equal(await sidebar.isVisible(), false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "overflow at " + width);
  }

  await page.setViewportSize({width:390, height:844});
  await menu.focus();
  await menu.press("Enter");
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
  for (const [group, destinations] of Object.entries(groups)) {
    assert.ok(await dialog.getByText(group, {exact:true}).isVisible());
    for (const [name, href] of destinations) {
      assert.equal(await dialog.getByRole("link", {name, exact:true}).getAttribute("href"), href);
    }
  }
  assert.equal(await dialog.getByRole("link").count(), 6);
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.ok(await menu.evaluate(button => document.activeElement === button));
  await menu.click();
  await dialog.getByRole("link", {name:"Data health", exact:true}).click();
  await page.waitForURL("**/#crm/health");
  await dialog.waitFor({state:"hidden"});
  await main.getByRole("heading", {name:"Data health", exact:true}).first().waitFor();
  await page.goBack();
  await main.getByText("Market Hall Coffee", {exact:true}).waitFor();
  assert.equal(new URL(page.url()).hash, "#crm");

  await menu.click();
  await page.setViewportSize({width:1024, height:844});
  await dialog.waitFor({state:"hidden"});
  assert.equal(await menu.isVisible(), false);
  assert.equal(await primary.isVisible(), false);
  assert.ok(await sidebar.getByRole("button", {name:"Customers", exact:true}).isVisible());
  for (const name of daily) assert.ok(await desktop.getByRole("link", {name, exact:true}).isVisible());
  const customerButton = sidebar.getByRole("button", {name:"Customers", exact:true});
  await customerButton.click();
  assert.equal(await customerButton.getAttribute("aria-expanded"), "false");
  assert.equal(await desktop.isVisible(), false);
  await customerButton.click();
  assert.ok(await desktop.isVisible());
  const campaigns = desktop.getByText("Campaigns", {exact:true});
  await campaigns.click();
  await desktop.getByRole("link", {name:"Segments", exact:true}).click();
  await page.waitForURL("**/#crm/segments");
  await desktop.locator('a[href="#crm/segments"][aria-current="page"]').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await setFeature("followups", false);
  await setFeature("drafts", false);
  await page.goto(admin + "/#crm");
  await page.reload();
  await overview.waitFor();
  assert.equal(await sidebar.getByRole("link", {name:"Follow-ups", exact:true}).count(), 0);
  await page.setViewportSize({width:390, height:844});
  await primary.getByRole("link", {name:"Today", exact:true}).waitFor();
  assert.equal(await primary.getByRole("link", {name:"Follow-ups", exact:true}).count(), 0);
  await menu.click();
  assert.equal(await dialog.getByRole("link", {name:"Drafts", exact:true}).count(), 0);
  assert.ok(await dialog.getByRole("link", {name:"Segments", exact:true}).isVisible());
});
