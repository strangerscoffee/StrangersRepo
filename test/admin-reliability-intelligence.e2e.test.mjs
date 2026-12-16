import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { chromium } from "playwright";
import { admin, startEditorFixture, openLocalBrowser } from "./editor-integration-fixture.mjs";
import { seedIntelligence, seedIntelligenceInvoices } from "./insights-workspace-fixture.mjs";

const screenshots = process.env.INTELLIGENCE_SHOTS;
const packageDir = process.env.INTELLIGENCE_PACKAGE;
async function snapshot(page, name) {
  const width = page.viewportSize().width;
  if (screenshots) {
    await mkdir(screenshots, {recursive:true});
    await page.locator("#toast").waitFor({state:"hidden"});
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.screenshot({path:screenshots+"/"+name+"-"+width+".png", animations:"disabled"});
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1), name+" fits "+width);
}

test("Admin moves between checks, releases, incidents and wholesale trends", async t => {
  const fixture = await startEditorFixture({assetsDirectory:packageDir});
  t.after(() => fixture.stop());
  const seed = await seedIntelligence(fixture);
  const { db } = seed;
  await seedIntelligenceInvoices(fixture,seed);
  const now = Date.now();
  const backup = await fixture.runtime.getKVNamespace("FILES");
  await backup.put("backup:local", "test fixture", {metadata:{id:"local",at:now-3600000,by:"Operator",docs:12,bytes:400}});
  await db.batch([
    db.prepare("INSERT INTO scheduled_job_health VALUES ('dispatch-emails',?,'failure',?,?,?)")
      .bind(now-120000,now-119000,now-420000,now-119000),
    db.prepare("INSERT INTO scheduled_job_health VALUES ('standing-recovery',?,'success',?,?,NULL)")
      .bind(now-3600000,now-3599000,now-3599000),
    db.prepare("INSERT INTO scheduled_job_health VALUES ('staff-emails',?,'success',?,?,NULL)")
      .bind(now-60000,now-59000,now-59000),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  for (const [width,height,theme] of [[1440,1000,"light"],[390,844,"dark"],[768,1024,"light"],[320,766,"dark"]]) {
    await t.test(String(width), async () => {
      const context = await openLocalBrowser(fixture,browser,{width,height},true,{hasTouch:width<1024});
      const page = await context.newPage();
      page.setDefaultTimeout(5500);
      await page.emulateMedia({colorScheme:theme});
      const errors = [];
      page.on("pageerror",e=>errors.push(e.message));
      const tab = name => page.locator(".rel-tabs").getByRole("button",{name});
      const account = page.locator(".ci-row").filter({hasText:"Harbour Bridge Coffee"});
      try {
        await page.goto(admin+"/#reliability");
        await tab("Services").waitFor();
        await snapshot(page,"reliability");
        await page.locator("[data-jobs]").click();
        assert.equal(await page.evaluate(()=>document.activeElement.textContent),"Scheduled jobs");
        assert.match(await page.locator("#rel-services").innerText(),/Failed/);
        assert.equal(await page.locator("#rel-services .rel-block:last-child > details").first().locator("summary .pill").innerText(),"Failed");
        await page.evaluate(()=>window.scrollTo(0,0));
        await page.locator("#rel-services summary").first().click();
        await page.locator("#rel-services details[open] .rel-detail").waitFor();
        await tab("Releases").click();
        await page.locator("#rel-releases").waitFor();
        if (packageDir) {
          assert.equal(await page.locator("#rel-releases .pill.ok").count(),7);
          await page.getByText("Matches",{exact:true}).waitFor();
        }
        await page.evaluate(()=>window.scrollTo(0,0));
        await snapshot(page,"releases");
        if (width === 390) {
          await page.route("**/api/admin/reliability", r=>r.fulfill({status:503,json:{message:"Try later"}}),{times:1});
          await page.locator('[data-act="rel-refresh"]').click();
          await page.getByText(/previous results are still shown/).waitFor();
          assert.equal(await tab("Releases").getAttribute("aria-pressed"),"true");
        }
        const incoming = page.waitForResponse(response => response.url().endsWith("/api/admin/reliability"));
        await page.locator('[data-act="rel-refresh"]').click();
        await incoming;
        await page.locator('#main[aria-busy=false]').waitFor();
        assert.equal(await tab("Releases").getAttribute("aria-pressed"),"true");
        await tab("Incidents").click();
        const report = page.locator(".rel-incident").first();
        assert.match(await report.innerText(),/E-[A-Z0-9]{6}/);
        await report.click();
        await page.waitForURL("**/#activity");
        await page.getByText("private report",{exact:true}).first().waitFor();
        await page.goto(admin+"/#crm/intelligence");
        await page.evaluate(()=>window.scrollTo(0,0));
        await account.waitFor();
        await snapshot(page,"intelligence");
        const sales = page.getByRole("region",{name:"Sales overview"});
        assert.equal(await sales.locator(".ci-total strong").innerText(),"£4,086.50");
        await sales.getByText(/1 order has no recorded price/).waitFor();
        await sales.getByRole("combobox",{name:"Sales period"}).selectOption("6");
        assert.equal(await sales.locator(".ci-total strong").innerText(),"£1,751.50");
        const weekly = sales.getByRole("slider",{name:"Inspect weekly sales"});
        await weekly.press("Home");
        assert.equal(await weekly.inputValue(),"0");
        assert.match(await weekly.getAttribute("aria-valuetext"),/£/);
        await weekly.press("End");
        assert.equal(await weekly.inputValue(),"5");
        assert.match(await weekly.getAttribute("aria-valuetext"),/Incomplete/);
        await sales.locator(".ci-tooltip").waitFor();
        assert.ok(await sales.evaluate(section=> {
          const tip=section.querySelector(".ci-tooltip").getBoundingClientRect();
          return tip.width>0 && tip.right<=section.getBoundingClientRect().right+1;
        }));
        await snapshot(page,"weekly-sales");
        await sales.locator("summary").click();
        assert.equal(await sales.locator(".ci-sales-weeks dd").count(),6);
        assert.equal(await sales.locator(".ci-sales-weeks dd").last().innerText(),"Incomplete");
        await page.locator(".ci-metric[data-signal=risk]").click();
        await page.getByText("2 accounts · At risk",{exact:true}).waitFor();
        assert.ok(await page.locator(".ci-metric[data-signal=risk]").evaluate(button=>button===document.activeElement));
        assert.equal(await sales.locator(".ci-total strong").innerText(),"£960.00");
        assert.equal(await sales.locator(".ci-split dd").last().innerText(),"2");
        await page.getByRole("searchbox",{name:"Search wholesale accounts"}).fill("bridge");
        await page.getByRole("button",{name:"Search accounts",exact:true}).click();
        await page.locator(".ci-notice").getByText(/1 account matching/).waitFor();
        assert.equal(await sales.locator(".ci-split dd").last().innerText(),"1");
        if (width === 390) {
          const downloading = page.waitForEvent("download");
          await page.getByRole("button",{name:"Export CSV",exact:true}).click();
          const f = await downloading;
          const lines = (await readFile(await f.path(),"utf8")).split("\r\n");
          assert.equal(lines.length,7);
          assert.match(lines.at(-1),/,1,0,195\.00$/);
        }
        await account.locator("summary").first().click();
        await account.locator(".ci-body").getByText("£1,200.00",{exact:true}).waitFor();
        await account.locator(".ci-weeks summary").click();
        assert.equal(await account.locator(".ci-weeks dd").count(),12);
        await snapshot(page,"account-trend");
        const panel = account.locator(".ci-contribution");
        await panel.locator("summary").click();
        await panel.getByText("£200.00",{exact:true}).waitFor();
        await panel.getByLabel("Product (£)").fill("90.50");
        await panel.getByLabel("Packing (£)").fill("9.50");
        assert.match(await panel.locator(".ci-estimate").innerText(),/Enter all three/);
        await panel.getByLabel("Delivery (£)").fill("0");
        await panel.getByText("£100.00",{exact:true}).waitFor();
        assert.match(await panel.locator(".ci-estimate").innerText(),/50%/);
        await panel.getByLabel("Delivery (£)").fill("120");
        await panel.getByText("-£20.00",{exact:true}).waitFor();
        await panel.scrollIntoViewIfNeeded();
        await snapshot(page,"contribution");
        await panel.getByLabel("Delivery (£)").fill("2.005");
        assert.match(await panel.locator(".ci-estimate").innerText(),/decimal places/);
        await page.evaluate(()=>document.documentElement.setAttribute("data-hide-figures",""));
        assert.equal(await panel.isVisible(),false);
        await page.evaluate(()=>document.documentElement.removeAttribute("data-hide-figures"));
        await panel.locator("summary").click();
        await panel.locator(".ci-costs").waitFor({state:"detached"});
        await account.getByRole("link",{name:"Add task"}).click();
        const dialog = page.locator("dialog.ac-dialog[open]");
        await dialog.waitFor();
        if (width === 1440) {
          await dialog.getByLabel("Task",{exact:true}).fill("Check new order schedule");
          await dialog.getByLabel("Owner",{exact:true}).fill("Alex");
          await dialog.getByLabel("Due date",{exact:true}).fill("2027-01-05");
          await dialog.getByRole("button",{name:"Save changes"}).click();
          await dialog.waitFor({state:"detached"});
          assert.equal((await db.prepare("SELECT COUNT(*) n FROM crm_account_records WHERE title='Check new order schedule'").first()).n,1);
        } else await dialog.getByRole("button",{name:"Cancel"}).click();
        await page.locator(".ac-top a").first().click();
        await account.locator(".ci-body").waitFor();
        // Some browsers deliver the companion hashchange in a later frame.
        assert.ok(await account.evaluate(async row => {
          window.dispatchEvent(new HashChangeEvent("hashchange", {newURL: location.href}));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return row.isConnected && row.open;
        }), "the delayed history event keeps the restored account open");
        assert.equal(await page.locator(".ci-tools input").inputValue(),"bridge");
        assert.equal(await page.locator(".ci-tools select").inputValue(),"risk");
        assert.equal(await sales.getByRole("combobox",{name:"Sales period"}).inputValue(),"6");
        await page.getByRole("button",{name:"Clear filters"}).click();
        await page.locator(".ci-notice").getByText("7 accounts · All accounts").waitFor();
        if (width === 390) {
          await db.prepare("UPDATE crm_sources SET error='fixture' WHERE id='wholesale'").run();
          try {
            await page.getByRole("combobox",{name:"Filter by trend"}).selectOption("incomplete");
            await sales.getByText(/The last refresh failed/).waitFor();
            assert.equal(await sales.locator(".ci-total strong").innerText(),"Unknown");
            assert.equal(await sales.locator(".ci-split dd").first().innerText(),"1");
          } finally {
            await db.prepare("UPDATE crm_sources SET error=NULL WHERE id='wholesale'").run();
          }
        }
        assert.deepEqual(errors,[]);
      } catch(error) {
        console.log(width, page.url(), errors, (await page.locator("#main").innerText()).slice(-850));
        throw error;
      } finally { await context.close(); }
    });
  }
});
