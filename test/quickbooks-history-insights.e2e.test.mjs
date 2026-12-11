import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { test } from "node:test";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";
import { accountA, seedAccountingInsights } from "./quickbooks-history-insights-fixture.mjs";

test("reviewed accounting trends, exact coffee volumes and account selection work in Insights on desktop and mobile", async t => {
  const fixture = await startEditorFixture({ assetsDirectory: process.env.STRANGERS_ASSETS_DIRECTORY });
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const { enable } = await seedAccountingInsights(db);
  await enable(true);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const output = process.env.QUICKBOOKS_INSIGHTS_SCREENSHOTS;
  if (output) await mkdir(output,{recursive:true});
  for (const [name,width,height] of [["desktop",1440,920],["phone",390,844]]) {
    const context = await openLocalBrowser(fixture,browser,{width,height},true,{hasTouch:name==="phone"});
    try {
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror",error=>errors.push(error.message));
      await page.goto(admin+"/#wholesale/insights/accounting");
      await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=accounting");
      await page.getByRole("heading",{name:"Reviewed QuickBooks accounting"}).waitFor();
      assert.equal(await page.locator('[data-act="wh-ins-csv"]').count(),0,"legacy sales exports stay in the sales workspace");
      const totals = page.getByRole("group",{name:"Accounting totals"});
      await totals.getByText("£250.00",{exact:true}).waitFor();
      await totals.getByText("+£130.00",{exact:true}).waitFor();
      const monthly = page.getByRole("region",{name:"Net sales by transaction month"});
      assert.match(await monthly.getByRole("row",{name:/^Feb/}).innerText(),/-£30\.00/);
      const products = page.getByRole("region",{name:"Confirmed coffee products"});
      assert.equal(await products.locator("tbody tr").count(),1);
      await products.getByText("2.75 kg",{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,name);
      if (output) await page.screenshot({path:output+"/"+name+".png",fullPage:true,animations:"disabled"});

      await page.getByRole("button",{name:"Next reviewed year"}).click();
      await totals.getByText("Unavailable",{exact:true}).waitFor();
      assert.match(await monthly.getByRole("row",{name:/^Mar/}).innerText(),/Partial.*12 Mar/);
      await monthly.getByRole("row",{name:/^Apr/}).getByText("Outside review",{exact:true}).waitFor();
      await page.getByRole("button",{name:"Previous reviewed year"}).click();
      await totals.getByText("£250.00",{exact:true}).waitFor();

      await page.getByRole("button",{name:"All matched accounts"}).click();
      const picker = page.getByRole("heading",{name:"Find a wholesale account"});
      await picker.waitFor();
      await page.getByRole("searchbox",{name:"Search reviewed accounts"}).fill("twin");
      const selected = page.locator('[data-sheet="accounting-account"][data-id="'+accountA+'"]');
      await selected.click();
      await totals.getByText("£170.00",{exact:true}).waitFor();
      await products.getByText("1.75 kg",{exact:true}).waitFor();
      const filter = page.getByRole("button",{name:"Twin Cafés",exact:true});
      await filter.waitFor();
      await page.getByRole("button",{name:"Hide figures",exact:true}).click();
      const report = page.locator(".ins-workspace");
      await page.getByText("Report figures and account names are hidden on this screen.").waitFor();
      await page.getByRole("button",{name:"Hidden account",exact:true}).waitFor();
      assert.equal(await totals.getByText("£170.00",{exact:true}).isVisible(), false);
      assert.doesNotMatch(await report.ariaSnapshot(), /Twin Cafés|£\d|1\.75 kg/);
      await page.getByRole("button",{name:"Hidden account",exact:true}).click();
      const pickerSheet = page.locator("#sheet");
      await pickerSheet.getByRole("button",{name:"Hidden account",exact:true}).first().waitFor();
      assert.doesNotMatch(await pickerSheet.ariaSnapshot(), /Twin Cafés|Account reference/);
      await pickerSheet.getByRole("button",{name:"Close",exact:true}).click();
      await page.getByRole("button",{name:"Figures hidden",exact:true}).click();
      await filter.waitFor();
      assert.match(await report.ariaSnapshot(), /Twin Cafés|£170\.00/);
      if (name==="phone") {
        await enable(false);
        await page.getByRole("link",{name:"Back to Reconciliation",exact:true}).click();
        await page.getByRole("link",{name:"Reports",exact:true}).click();
        await page.getByRole("heading",{name:"Reporting and payroll",exact:true}).waitFor();
        assert.equal(await page.getByRole("link",{name:"QuickBooks accounting",exact:true}).count(),0);
        await page.getByRole("heading",{name:"Reviewed QuickBooks accounting"}).waitFor({state:"hidden"});
      }
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
});

test("the accounting account picker keeps keyboard focus on its All accounts action while search finishes", async t => {
  const fixture = await startEditorFixture({ assetsDirectory: process.env.STRANGERS_ASSETS_DIRECTORY });
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  await (await seedAccountingInsights(db)).enable(true);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const output = process.env.ACCOUNT_PICKER_SCREENSHOTS;
  if (output) await mkdir(output, { recursive: true });
  for (const [name,width,height] of [["phone",390,844],["desktop",1440,920]]) await t.test(name, async () => {
    const context = await openLocalBrowser(fixture,browser,{width,height},true,{hasTouch:name==="phone"});
    let start, release;
    const requested = new Promise(resolve => { start = resolve; });
    const hold = new Promise(resolve => { release = resolve; });
    try {
      const page = await context.newPage();
      await page.route("**/api/admin/wholesale/insights/accounting/accounts?*", async route => {
        if (new URL(route.request().url()).searchParams.get("q") === "twin") { start(); await hold; }
        await route.fallback();
      });
      await page.goto(admin+"/#payment-hub/reconciliation");
      await page.getByRole("link",{name:"Reports",exact:true}).click();
      await page.getByRole("link",{name:"QuickBooks accounting",exact:true}).click();
      await page.getByRole("button",{name:"All matched accounts",exact:true}).click();
      const search = page.getByRole("searchbox",{name:"Search reviewed accounts"});
      await search.fill("twin");
      await requested;
      const all = page.locator('#sheet').getByRole("button",{name:"All matched accounts",exact:true});
      await search.press("Tab");
      assert.equal(await all.evaluate(el=>el===document.activeElement),true,"keyboard reaches All while results are loading");
      await all.evaluate(el=>{ window.fixtureAllAccounts = el; });
      release();
      await page.locator('[data-sheet="accounting-account"][data-id="'+accountA+'"]').waitFor();
      if (output) await page.screenshot({path:output+"/"+name+".png",animations:"disabled"});
      assert.equal(await all.evaluate(el=>el===document.activeElement && el===window.fixtureAllAccounts),true,"the fresh matches do not replace or blur All matched accounts");
      assert.equal(await all.evaluate(el => {
        const outline = getComputedStyle(el);
        return outline.outlineStyle !== "none" && parseFloat(outline.outlineWidth) > 0
          && parseFloat(outline.outlineOffset) + parseFloat(outline.outlineWidth) <= 0;
      }), true, "the visible focus outline fits inside the scroll list");
      await page.keyboard.press("Enter");
      await page.getByRole("heading",{name:"Find a wholesale account"}).waitFor({state:"hidden"});
      await page.getByRole("group",{name:"Accounting totals"}).getByText("£250.00",{exact:true}).waitFor();
    } finally { release(); await context.close(); }
  });
});
