import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startEditorFixture, openLocalBrowser, admin } from "./editor-integration-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

test("Admin 2.0 connects preferences, notifications and the existing editors across five hubs", {timeout:100000}, async t => {
  const fixture = await startEditorFixture();
  let browser;
  t.after(async () => { await browser?.close(); await fixture.stop(); });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  // A fresh installation sends Customers to setup until the directory is enabled.
  for (const key of ["workspace", "customers"]) {
    const response = await fixture.request(admin, `/api/admin/crm/features/${key}`, "PUT", {enabled:true}, fixture.cookie);
    assert.ok(response.ok, await response.text());
  }
  const ctx = await openLocalBrowser(fixture,browser,{width:1440,height:950},true);
  const p = await ctx.newPage();
  p.setDefaultTimeout(12000);
  const faults = [];
  p.on("pageerror", error => faults.push(error.message));
  const click = selector => p.locator(selector).click();
  const close = () => p.keyboard.press("Escape");
  const ready = async () => {
    await p.locator("#main:not([aria-busy=true]) h1").first().waitFor();
    await p.evaluate(() => document.fonts.ready);
    const problems = await p.evaluate(() => ({
      leak:/\b(undefined|NaN)\b/.test(document.body.innerText),
      overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth),
      missing:Array.from(document.images).filter(i => i.complete && i.naturalWidth===0).map(i=>i.src)
    }));
    assert.deepEqual(problems,{leak:false,overflow:0,missing:[]}, p.url());
    assert.deepEqual(faults,[]);
  };
  await p.goto(admin + "/#overview");
  await ready();
  assert.equal(await p.locator(".ov-metric").count(),4);
  await click('.admin-bell:visible');
  await p.locator('.admin-notice-heading').waitFor();
  if (await p.locator('[data-sheet="read"]').count()) {
    const count = await p.locator(".admin-notices button").count();
    await click('[data-sheet="read"]');
    assert.equal(await p.locator(".admin-unread:visible").count(),0);
    assert.equal(await p.locator(".admin-notices button").count(),count);
  }
  await close();
  await p.setViewportSize({width:1280,height:660});
  const scroll = p.locator(".side-scroll");
  await p.locator(".side-scroll.has-after").waitFor();
  await scroll.evaluate(el => el.scrollTop = el.scrollHeight);
  await p.locator(".side-scroll.has-before:not(.has-after)").waitFor();
  await click("#sideShortcuts");
  await p.locator(".ov-picker input").first().check();
  await click('.ov-picker button[type="submit"]');
  await p.locator("#sideShortcuts:focus").waitFor();
  await p.setViewportSize({width:1440,height:950});
  await click('#sideNav [data-act="admin-personalise"]');
  await p.selectOption('[name="theme"]','dark');
  await p.selectOption('[name="focus"]','people');
  await p.uncheck('[value="customers"][name=cards]');
  await click('.admin-preferences [type=submit]');
  await p.locator(".ov-metrics .ov-metric").nth(2).waitFor();
  await p.waitForFunction(() => document.querySelectorAll(".ov-metric").length===3);
  await p.reload();
  await ready();
  assert.equal(await p.locator('html').getAttribute('data-theme'),'dark');
  assert.equal(await p.locator('.ov-metric').first().getAttribute('id'),'ov-card-people');
  assert.equal(await p.locator(".ov-metric").count(),3);
  await p.setViewportSize({width:393,height:852});
  for (const [key,hash] of [["crm","#crm/customers"],["wholesale","#wholesale/orders/all"],["roasting","#roasting"],["schedule","#schedule"],["overview","#overview"]]) {
    await click(`#tabBar [data-go="${key}"]`);
    await p.waitForURL(url=>url.hash===hash);
    await ready();
    if (key === "crm") await p.locator(".crm-directory-controls").first().waitFor();
    assert.equal(await p.locator('#tabBar [aria-current=page]').getAttribute('data-go'),key);
  }
  await click(".admin-new:visible");
  assert.match(await p.locator('#sheet a[href*="/orders"]').getAttribute('href'),/^#wholesale\/orders\/new$/);
  await click('#sheet [data-sheet=roast]');
  await p.locator('#sheet form').first().waitFor();
  assert.equal(new URL(p.url()).hash,'#roasting');
  await close();
  await click('#mobileFindPage');
  await p.locator('.admin-page-finder').waitFor();
  await p.fill("#adminPageQuery","Add person");
  await click('[data-search-result="page:new/member"]');
  await p.locator("#sheet #fName").waitFor();
  assert.equal(new URL(p.url()).hash,"#people");
  await close();
  await click("#adminMenu");
  await ready();
  await click('#main [data-act="admin-personalise"]');
  assert.equal(await p.locator('[name="focus"]').inputValue(),"people");
  await close();
  assert.deepEqual(faults,[]);
});

test("More keeps the inbox open across badge refreshes and finds the same destinations as the dock", {timeout:70000}, async t => {
  const fixture = await startEditorFixture();
  const sick = Promise.withResolvers(), overview = Promise.withResolvers();
  let browser;
  t.after(async () => {
    sick.resolve(); overview.resolve();
    await browser?.close(); await fixture.stop();
  });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  const ctx = await openLocalBrowser(fixture,browser,{width:390,height:844},true);
  const p = await ctx.newPage();
  p.setDefaultTimeout(10000);
  const errors = [];
  p.on("pageerror", error => errors.push(error.message));
  await p.route("**/api/admin/sickness/new", async route => {
    await sick.promise;
    await route.fulfill({json:{count:2}});
  });
  await p.route("**/api/admin/overview", async route => {
    await overview.promise;
    await route.fallback();
  });
  await p.goto(admin + "/#more", {waitUntil:"domcontentloaded"});
  await p.locator("#main .more-work").waitFor();
  const work = await p.locator("#main .more-work").elementHandle();
  await p.locator(".admin-bell:visible").click();
  await p.locator('#sheet [role="status"]').filter({hasText:/Loading/}).waitFor();
  sick.resolve();
  await p.locator('#main [data-go="sickness"] .badge').waitFor();
  assert.equal(await work.evaluate(el => el.isConnected), true);
  assert.match(await p.locator("#adminMenu").getAttribute("aria-description"), /2 new sickness forms/);
  overview.resolve();
  await p.locator(".admin-notice-heading").waitFor();
  assert.match(await p.locator(".admin-notices").innerText(), /2 new sickness forms/);
  await p.keyboard.press("Escape");
  await p.locator("#mobileFindPage").click();
  for (const [query,key] of [["Today","overview"],["Customers","crm/customers"],["Orders","wholesale/orders/all"],
      ["Roastery","roasting"],["People","schedule"],["Theme","action/theme"],["My shortcuts","action/shortcuts"]]) {
    await p.fill("#adminPageQuery",query);
    await p.locator(`[data-search-result="page:${key}"]`).waitFor();
    assert.equal(await p.locator("[data-search-result]").first().getAttribute("data-search-result"),"page:"+key,query);
  }
  await p.keyboard.press("Escape");
  await p.setViewportSize({width:320,height:600});
  await p.goto(admin + "/#settings/display");
  await p.locator('#main [data-act="admin-personalise"]').click();
  const prefs = p.locator(".admin-preferences");
  for (const card of await prefs.locator('input[name="cards"]').all()) await card.uncheck();
  await prefs.locator('button[type="submit"]').click();
  await prefs.getByRole("alert").waitFor();
  const actions = await prefs.locator("footer .btn").evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect();
    return [r.width,r.height,r.top,r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth];
  }));
  assert.equal(actions.length,2);
  assert.deepEqual(actions[0],actions[1]);
  assert.equal(actions[0][3],true);
  assert.deepEqual(errors,[]);
});
