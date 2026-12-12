import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ROOT } from "./harness.mjs";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const path = "/api/admin/wholesale/quickbooks/history";
const localId = "fc58969b-6110-4b16-acc4-b5ec899d67da";
const at = Date.UTC(2026,10,28,11,30);
const scope = {realmId:"70012345",connectionVersion:5,mappingVersion:8,linkVersion:9};

async function records(context) {
  const actions = [], aliases = [], issues = new Map();
  const company = { ...scope,company:"Strangers Demo Coffee Ltd",connected:true,version:5,active:null,draft:null,automation:{version:2,enabled:false} };
  const sales = {status:"difference",providerPence:30000,comparedPence:27500,excludedPence:2500,differencePence:0,absoluteDifferencePence:2000,
    differenceCustomers:2,unknownDocuments:0,explanation:"The individual customer amounts differ by £10 in each direction."};
  const receivables = {status:"incomplete",providerPence:52500,comparedPence:null,excludedPence:null,differencePence:null,
    explanation:"A dated local balance is unavailable for this period.",providerControl:{status:"balanced",comparedPence:52500,
    differencePence:0,absoluteDifferencePence:0,differenceCustomers:0}};
  const status = { ...scope,connected:true,automationEnabled:true,aliases:{total:0},
    feed:{pending:3,lastSignedReceivedAt:at,lastEventAt:at-172800000,lastProcessedAt:at-60000,
      oldestPendingAgeMs:39*3600000,waitingForCapture:true,retryAt:null,checkpoints:[
        {entity:"Invoice",catchupStatus:"overdue",overdue:true,lastSignedReceivedAt:at,lastCatchupAt:at-2*86400000,
          lastCatchupThrough:at-2*86400000,pending:3,pendingOverdue:true,oldestPendingAgeMs:39*3600000},
        {entity:"SalesReceipt",catchupStatus:"current",lastCatchupAt:at,lastCatchupThrough:at,lastSignedReceivedAt:null},
        {entity:"Customer",catchupStatus:"capture",awaitingCapture:true},
        {entity:"Payment",catchupStatus:"backoff",retryAt:at+3600000},
        {entity:"CreditMemo",catchupStatus:"waiting"},{entity:"RefundReceipt",catchupStatus:"waiting"}]},
    shadow:{phase:"difference",baselineAt:at-8*86400000,checkedAt:at,cleanFrom:null,eligibleAt:null,
      checked:132,different:0,deferred:2,pending:1,mergeCases:1,mergeDocuments:3},
    reports:{state:"ready",period:{from:"2026-10-01",to:"2026-10-31"},checkedAt:at,retryAt:null,message:"",sales,receivables,
      availablePeriods:["2026-10","2026-09"],differences:[{customerRef:"199",metric:"sales",differencePence:1000},{customerRef:"700",metric:"sales",differencePence:-1000}]}
  };
  await context.route("**" + path + "**", async route => {
    const req = route.request(), address = new URL(req.url()), method = req.method(), sub = address.pathname.slice(path.length);
    assert.equal(address.searchParams.get("environment"),"production");
    actions.push([method,sub]);
    const issue = issues.get(sub);
    if (issue) {
      issues.delete(sub);
      if (issue instanceof Promise) await issue;
      else { await route.fulfill({status:issue,json:{message:issue === 409 ? "The saved link changed. Refresh the current links." : "History checks are temporarily unavailable."}}); return; }
    }
    let result;
    if (!sub || sub === "/progress") result = company;
    else if (sub === "/reliability") {
      if (address.searchParams.get("month") === "2026-09") {
        result = {...status,reports:{...status.reports,period:{from:"2026-09-01",to:"2026-09-30"},sales:{...sales,status:"balanced",
          providerPence:1000,comparedPence:1000,excludedPence:0,differencePence:0,absoluteDifferencePence:0,differenceCustomers:0,
          explanation:"Customer totals agree for September."},receivables:{...receivables,status:"difference",providerPence:5000,
          comparedPence:5000,excludedPence:0,differencePence:0,absoluteDifferencePence:0,differenceCustomers:0,providerControl:undefined,
          explanation:"2 captured document values differ from the dated QuickBooks detail."},differences:[]}};
      } else result = status;
    } else if (sub === "/aliases" && method === "GET") result = {...company,rows:[...aliases],nextOffset:null};
    else if (sub === "/alias-customer" && method === "GET") {
      assert.equal(address.searchParams.get("quickbooksId"),"321");
      result = {...company,quickbooksId:"321",displayName:"St Anne’s Coffee / North branch",active:false,child:true};
    } else if (sub === "/aliases" && ["PUT","DELETE"].includes(method)) {
      assert.deepEqual(req.postDataJSON(),{localId,quickbooksId:"321",realmId:scope.realmId,connectionVersion:5,ifVersion:8,linkVersion:company.linkVersion,confirmed:true});
      if (method === "PUT") aliases.push({localId,business:"Norwich Coffee & Tea",quickbooksId:"321",displayName:"St Anne’s Coffee / North branch",source:"reviewed",verifiedAt:at});
      else aliases.splice(0);
      company.linkVersion++;
      status.linkVersion = company.linkVersion;
      status.aliases.total=aliases.length;
      result = {localId,quickbooksId:"321",linkVersion:company.linkVersion};
    } else throw new Error("Unexpected Admin history action " + method + " " + sub);
    await route.fulfill({status:200,json:result});
  });
  await context.route("**/api/admin/wholesale/customers?*", route => route.fulfill({status:200,json:{customers:[{id:localId,business:"Norwich Coffee & Tea"}],nextCursor:null}}));
  return {actions,status,company,issues};
}

async function checkFit(page) {
  const measures = await page.locator("#sheet").evaluate(node => [node,node.querySelector(".wi-body"),document.documentElement]
    .map(el => ({width:el.clientWidth,scroll:el.scrollWidth})));
  assert.ok(measures.every(el=>el.scroll <= el.width + 1), JSON.stringify(measures));
}

test("Admin verifies monthly controls and read-only billing aliases at phone and desktop widths", {timeout:120000}, async t => {
  const src = join(ROOT,"public"), assets = await mkdtemp(join(tmpdir(),"history-checks-ui-"));
  t.after(()=>rm(assets,{recursive:true,force:true}));
  await cp(src,assets,{recursive:true,filter:file=>![join(src,"_releases"),join(src,"._releases-build")].includes(file)});
  const server = await startEditorFixture({assetsDirectory:assets});
  t.after(()=>server.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  for (const width of [390,1440]) {
    const context = await openLocalBrowser(server,browser,{width,height:width === 390 ? 844 : 960},true,{hasTouch:width === 390});
    try {
      const {actions,status,issues} = await records(context), page = await context.newPage(), errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      await page.emulateMedia({colorScheme:width === 390 ? "dark" : "light",reducedMotion:"reduce"});
      await page.goto(admin + "/#payment-hub/reconciliation?tool=quickbooks");
      await page.getByRole("button",{name:"Open QuickBooks activity",exact:true}).click();
      await page.getByRole("button",{name:"Live customer history"}).click();
      const main = page.getByRole("dialog",{name:"QuickBooks customer history",exact:true});
      const open = main.getByRole("button",{name:/Review history checks/});
      await open.waitFor();
      assert.equal(await page.evaluate(()=>typeof window.WholesaleQuickBooksHistoryChecks),"undefined");
      assert.ok(actions.every(([,sub])=>sub !== "/reliability"));
      await open.click();
      const view = page.getByRole("dialog",{name:"History checks",exact:true});
      await view.getByRole("heading",{name:"Monthly comparison"}).waitFor();
      assert.equal(actions.filter(([,s])=>s==="/aliases").length,0,"aliases load only on demand");
      await checkFit(page);
      const sales = view.locator(".qb-comparison").filter({has:page.getByRole("heading",{name:"Accrual sales · excluding VAT"})});
      await sales.getByText(/£20.00/).waitFor();
      await sales.getByText("View amounts",{exact:true}).click();
      assert.match(await sales.innerText(),/Net difference\s+£0.00/);
      const balances = view.locator(".qb-comparison").filter({has:page.getByRole("heading",{name:"Receivables at month end"})});
      assert.equal(await balances.getByText("View amounts",{exact:true}).count(),0,"an incomplete local A/R cannot display comparison totals");
      await balances.getByText("Incomplete",{exact:true}).waitFor();
      await balances.getByText("QuickBooks balance check",{exact:true}).click();
      assert.match(await balances.innerText(),/Customer Balance and A\/R Ageing agree/);
      assert.equal(await balances.getByText("£525.00",{exact:true}).count(),2,"both QuickBooks reports show their own closing balance");
      const catcher = view.getByText("Daily catch-up checks",{exact:true});
      await catcher.click();
      await view.getByText("Waiting for a complete history check",{exact:true}).waitFor();
      const feed = view.getByRole("region",{name:"QuickBooks updates",exact:true});
      const invoice = feed.getByRole("listitem").filter({has:page.getByText("Invoices",{exact:true})});
      const receipts = feed.getByRole("listitem").filter({has:page.getByText("Sales receipts",{exact:true})});
      await invoice.getByText("Catch-up overdue",{exact:true}).waitFor();
      await invoice.getByText(/3 updates waiting · oldest 39 hours/).waitFor();
      assert.match(await invoice.innerText(),/Last signed notification.+28 Nov/);
      await receipts.getByText("Catch-up current",{exact:true}).waitFor();
      await receipts.getByText("No signed notification observed",{exact:true}).waitFor();
      await receipts.getByText(/Catch-up covers changes through/).waitFor();
      await feed.getByText("Waiting to retry",{exact:true}).waitFor();
      assert.equal(await feed.getByRole("listitem").count(),6);
      await view.getByText("Private verification",{exact:true}).click();
      await view.getByText("Awaiting the next complete comparison",{exact:true}).waitFor();
      await view.getByText("1 QuickBooks customer merge is awaiting ownership verification.",{exact:true}).waitFor();
      await view.getByText(/3 known sales documents stay private/).waitFor();
      await view.getByText(/Automatic links require proof of ownership, a full month of checks and reconciled sales and receivables/).waitFor();
      await checkFit(page);
      status.shadow.mergeDocuments=0;
      await view.getByLabel("Reporting month").selectOption("2026-09");
      await sales.getByText("Balanced",{exact:true}).waitFor();
      await view.getByText(/Earlier sales with uncertain ownership stay private/).waitFor();
      assert.equal(await view.getByText(/0 known sales documents/).count(),0);
      await balances.getByText("Difference",{exact:true}).waitFor();
      await balances.getByText(/2 captured document values differ/).waitFor();
      assert.equal(await balances.getByText(/in customer differences/).count(),0,"offsetting invoice values are explained without a £0 discrepancy headline");
      assert.equal(await view.getByLabel("Reporting month").inputValue(),"2026-09");
      issues.set("/reliability",503);
      await view.getByLabel("Reporting month").selectOption({label:"Latest check"});
      await view.getByRole("alert").getByText(/temporarily unavailable/).waitFor();
      assert.equal(await view.getByLabel("Reporting month").inputValue(),"2026-09","the visible month stays paired with its amounts on failure");
      status.shadow.mergeDocuments=3;
      await view.getByLabel("Reporting month").selectOption({label:"Latest check"});
      await sales.getByText("Difference",{exact:true}).waitFor();
      if (process.env.QB_SETTINGS_SCREENSHOTS) {
        await view.locator("details[open]").evaluateAll(items=>items.forEach(item=>item.open=false));
        await view.locator(".wi-body").evaluate(node=>node.scrollTop=0);
        await mkdir(process.env.QB_SETTINGS_SCREENSHOTS,{recursive:true});
        await page.screenshot({path:join(process.env.QB_SETTINGS_SCREENSHOTS,width===390 ? "phone.png" : "desktop.png")});
        await view.getByText("Private verification",{exact:true}).click();
        await view.locator('[data-check-details="verification"]').evaluate(node=>node.scrollIntoView({block:"start"}));
        await page.screenshot({path:join(process.env.QB_SETTINGS_SCREENSHOTS,width===390 ? "phone-verification.png" : "desktop-verification.png")});
      }
      await view.getByRole("button",{name:"Manage historical links"}).click();
      const list = page.getByRole("dialog",{name:"Historical customer links",exact:true});
      await list.getByRole("button",{name:"Add historical link"}).click();
      const add = page.getByRole("dialog",{name:"Add historical link",exact:true});
      await add.getByLabel("QuickBooks customer ID").fill("321");
      await add.getByRole("button",{name:"Look up customer"}).click();
      await add.getByRole("heading",{name:"St Anne’s Coffee / North branch"}).waitFor();
      await add.getByText(/Inactive · Sub-customer/).waitFor();
      await add.getByRole("button",{name:"Choose a wholesale business"}).click();
      await page.getByRole("button",{name:/Norwich Coffee & Tea/}).click();
      await add.getByRole("button",{name:"Save historical link"}).click();
      assert.equal(actions.filter(([m,s])=>m==="PUT" && s==="/aliases").length,0);
      await add.getByLabel(/I have verified/).check();
      await add.getByRole("button",{name:"Save historical link"}).click();
      await list.getByRole("status").getByText("Historical link saved.").waitFor();
      await list.getByRole("button",{name:/Review link for Norwich Coffee/}).click();
      const remove = page.getByRole("dialog",{name:"Review historical link"});
      await remove.getByText(localId,{exact:true}).waitFor();
      await checkFit(page);
      await remove.getByRole("button",{name:"Back to links"}).click();
      assert.ok(actions.every(([m])=>m !== "DELETE"));
      await list.getByRole("button",{name:/Review link for Norwich Coffee/}).click();
      await remove.getByLabel("Remove this historical customer link.").check();
      await remove.getByRole("button",{name:"Remove link",exact:true}).click();
      await list.getByRole("status").getByText("Historical link removed.").waitFor();
      await list.getByRole("button",{name:"Back to history checks"}).click();
      await view.getByText("0 verified links").waitFor();
      const completedReport = status.reports;
      status.reports = {...completedReport,state:"retrying",checkedAt:null,retryAt:at+60000,availablePeriods:[],
        sales:null,receivables:null,differences:[],message:"QuickBooks could not complete the first month-end check. Strangers will try again automatically."};
      await view.getByRole("button",{name:"Refresh checks"}).click();
      await view.getByText(/could not complete the first month-end check/).waitFor();
      await view.getByText(/Next retry 28 Nov 2026/).waitFor();
      assert.equal(await view.locator(".qb-comparison").count(),0,"a first failed month cannot show previous figures");
      status.reports = {...completedReport,state:"rechecking",changedAt:at+60000,recheckingPeriods:["2026-10"],
        message:"This period needs a fresh comparison. Automatic customer links require the updated figures."};
      await view.getByRole("button",{name:"Refresh checks"}).click();
      await view.getByText("Rechecking",{exact:true}).waitFor();
      await view.getByText(/Recheck pending since 28 Nov 2026/).waitFor();
      const previous=view.locator('[data-check-details="previous-comparison"]');
      await previous.getByText(/Previous comparison · 28 Nov 2026/).waitFor();
      assert.equal(await sales.isVisible(),false,"the historical result does not appear as a current comparison");
      await previous.locator("summary").first().click();
      await sales.getByText("Difference",{exact:true}).waitFor();
      await checkFit(page);
      status.reports = completedReport;
      const pending=Promise.withResolvers();
      issues.set("/reliability",pending.promise);
      const started=page.waitForRequest(req=>req.url().includes("/history/reliability"));
      await view.getByRole("button",{name:"Refresh checks"}).click();
      await started;
      await view.getByRole("button",{name:"Back to history",exact:true}).click();
      pending.resolve();
      await main.waitFor();
      assert.equal(await open.evaluate(el=>el===document.activeElement),true);
      if (width === 390) {
        status.realmId="different-company";
        await open.click();
        await page.getByRole("dialog",{name:"History has changed"}).waitFor();
      } else {
        await open.click();
        await view.getByRole("heading",{name:"Monthly comparison"}).waitFor();
        issues.set("/reliability",403);
        await view.getByRole("button",{name:"Refresh checks"}).click();
        await page.getByRole("dialog",{name:"Admin access required"}).waitFor();
      }
      assert.equal(await page.getByRole("heading",{name:"Monthly comparison"}).count(),0);
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
});
