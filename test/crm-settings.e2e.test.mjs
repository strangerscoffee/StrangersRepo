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
  await page.getByRole("heading",{name:"CRM settings",exact:true}).waitFor();
  assert.equal(await page.getByRole("switch",{checked:false}).count(),33);
  for (const id of ["workspace","messages","channel.email","occasion.general"]) {
    const control=page.locator('[id="crm-switch-' + id + '"]');
    await control.focus();
    await control.press("Space");
    await page.locator('[id="crm-switch-' + id + '"][aria-checked="true"]').waitFor();
  }
  await page.reload();
  await page.getByRole("heading",{name:"CRM settings",exact:true}).waitFor();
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
