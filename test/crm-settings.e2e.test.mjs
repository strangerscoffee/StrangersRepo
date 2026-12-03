import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { admin, startEditorFixture, openLocalBrowser } from "./editor-integration-fixture.mjs";

test("the native Admin CRM starts off, persists keyboard switch changes and renders a branded email without queueing", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture,browser,{width:393,height:852},true);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(admin + "/#crm/messages");
  await page.getByRole("heading",{name:"Customer settings",exact:true}).waitFor();
  const registry = await fixture.request(admin,"/api/admin/crm/features","GET",undefined,fixture.cookie);
  assert.equal(registry.status,200);
  const {features} = await registry.json();
  assert.equal(await page.getByRole("switch",{checked:false}).count(),features.length);
  assert.equal(await page.getByRole("switch",{checked:true}).count(),0);
  for (const id of ["workspace","messages","channel.email","occasion.general"]) {
    const control=page.locator('[id="crm-switch-' + id + '"]');
    await control.focus();
    await control.press("Space");
    await page.locator('[id="crm-switch-' + id + '"][aria-checked="true"]').waitFor();
  }
  await page.reload();
  await page.getByRole("heading",{name:"Customer settings",exact:true}).waitFor();
  assert.equal(await page.getByRole("switch",{checked:true}).count(),4);
  await page.goto(admin + "/#crm/messages");
  const email = page.frameLocator('iframe[title="Email preview"]');
  await email.getByText("Strangers Coffee Company",{exact:true}).first().waitFor();
  const image = email.locator("img").last();
  await image.waitFor();
  assert.ok((await image.getAttribute("src"))?.startsWith("data:image/jpeg"));
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const db=await fixture.runtime.getD1Database("DB");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first("n"),0);
});

test("an audience of preview customers shows the reason each is held without offering delivery", async t => {
  const fixture = await startEditorFixture({bindings:{
    CRM_EMAIL_FROM:{type:"text",value:"CRM <crm@staffstrangerscoffee.com>"},
    RESEND_API_KEY:{type:"text",value:"local-fixture"},
  }});
  t.after(()=>fixture.stop());
  const call = (path,method,body) => fixture.request(admin,"/api/admin/crm"+path,method,body,fixture.cookie);
  for (const flag of ["workspace","sources.consumer","segments","drafts","messages","delivery","campaigns","channel.email","occasion.general"]) {
    assert.ok((await call("/features/"+flag,"PUT",{enabled:true})).ok);
  }
  const db = await fixture.runtime.getD1Database("DB");
  await db.prepare("UPDATE crm_sources SET active_generation=1,generation=1,last_sync_at=? WHERE id='consumer'").bind(Date.now()).run();
  await db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json)
    VALUES('consumer',1,'demo-customer','Preview customer','preview customer','active',0,'[]')`).run();
  assert.ok((await call("/drafts","POST",{segmentId:"all-customers",subject:"Roastery news",body:"New coffees from Norwich."})).ok);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  const context=await openLocalBrowser(fixture,browser,{width:1280,height:900},true);
  const page=await context.newPage();
  await page.goto(admin+"/#crm/drafts");
  await page.getByText("Roastery news",{exact:true}).click();
  await page.getByText("Review and approve audience",{exact:true}).click();
  await page.getByLabel("Delivery channel",{exact:true}).selectOption("email");
  await page.getByRole("button",{name:"Review audience",exact:true}).click();
  await page.getByText("1 matched · 0 eligible · 1 held").waitFor();
  assert.ok(await page.getByText("Preview customer",{exact:true}).isVisible());
  assert.equal(await page.getByRole("button",{name:/Queue for/}).count(),0);
});
