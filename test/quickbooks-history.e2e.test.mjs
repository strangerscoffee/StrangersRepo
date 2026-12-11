import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ROOT } from "./harness.mjs";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = "/api/admin/wholesale/quickbooks";
const historyPath = root + "/history";
const id = "09042c14-1de7-48d1-8808-97098bcf56cc";
const now = Date.UTC(2026, 11, 1, 9);
const withheld = Array.from({ length: 33 }, (_, index) => ({
  kind: "Invoice", number: `REVIEW-${index + 1}`, day: "2025-01-25", remoteCustomer: `${197 + index}`,
  reason: "No confirmed Live customer link for this business", disposition: "unmatched",
}));
const excluded = [...withheld, ...["conflict", "duplicate", "unsupported"].map(disposition => ({
  ...withheld[0], number: disposition.toUpperCase(), disposition,
}))];

async function fixture(context) {
  const requests = [], failNext = new Map(), delayNext = new Map();
  const state = { company: "Strangers Coffee Live", connected: true, connectionVersion: 5, mappingVersion: 2, linkVersion: 3,
    realmId:'1234567890', automation:{enabled:false,version:0}, active: null, version: 8, insights: false, customers: false, draft: null };
  let interrupted = false;
  const respond = (route, response, status = 200) => route.fulfill({ status, json: response });
  await context.route(`**${historyPath}**`, async route => {
    const request = route.request(), url = new URL(request.url());
    const path = url.pathname.slice(historyPath.length), method = request.method();
    const payload = request.postDataJSON();
    requests.push({ method, path, scope: url.searchParams.get("environment"), payload });
    if (url.searchParams.get("environment") !== "production") return respond(route, { message: "Live required" }, 400);
    if (delayNext.has(path)) {
      const gate = delayNext.get(path);
      delayNext.delete(path);
      await gate;
    }
    if (failNext.has(path)) {
      const status = failNext.get(path);
      failNext.delete(path);
      return respond(route, { message: "Service error" }, status);
    }
    if (path === "/automation") {
      assert.equal(method,"POST");
      assert.equal(payload.realmId,state.realmId);
      assert.equal(payload.connectionVersion,state.connectionVersion);
      assert.equal(payload.ifVersion,state.automation.version);
      state.automation = {enabled:payload.enabled,version:state.automation.version+1,from:payload.from,
        lastSuccess:now,release:{count:1,previousPublishedAt:now-86400000},summary:{checked:38,matched:30,duplicate:6,withheld:2,unmatched:1,conflict:1,unsupported:0,uploaded:4}};
    } else if (path === "/start") {
      state.draft = { id: "preview", ...payload, createdAt: now, state: "reading", checked: 0, stage: "Invoices" };
    } else if (path === "/next" && !interrupted) {
      interrupted = true;
      state.draft.checked = 12;
      return respond(route, { message: "QuickBooks paused the read." }, 503);
    } else if (path === "/next") {
      state.draft = { ...state.draft, state: "ready", stage: "Reviewed", checked: 39,
        counts: { matched: 3, unmatched: 33, conflict: 1, duplicate: 1, unsupported: 1 },
        matchedAccounts: 2, unmatchedAccounts: 33, firstDay: "2025-01-08", lastDay: "2025-12-15",
        netPence: 8000, headerPence: 12000, linePence: 12000, unreconciled: 1, review: excluded.slice(0, 30), reviewTotal: excluded.length };
    } else if (path === "/review") {
      assert.equal(url.searchParams.get("id"), state.draft.id);
      assert.equal(url.searchParams.get("offset"), "30");
      return respond(route, { review: excluded.slice(30), reviewTotal: excluded.length, nextOffset: null });
    } else if (path === "/withheld") {
      assert.equal(method,"GET");
      assert.equal(url.searchParams.get("id"),state.active.id);
      const release={count:1,previousPublishedAt:now-86400000};
      const group={businessId:null,business:null,customerName:"North Street:Market",customerRef:"797",
        reasonCode:"unconfirmed",reason:"No verified match to a saved wholesale business.",count:1,knownNetPence:-4250,unknownAmounts:0};
      const unpriced={...group,reasonCode:"unsupported:Unverified total",reason:"Unverified total",knownNetPence:null,unknownAmounts:1};
      if (url.searchParams.get("view")==="documents") {
        assert.equal(url.searchParams.get("customerRef"),"797");
        const credit=url.searchParams.get("reasonCode")===group.reasonCode;
        return respond(route,{release,total:1,nextOffset:null,withheldCount:1,knownNetPence:credit?-4250:null,unknownAmounts:credit?0:1,
          documents:[{kind:credit?"CreditMemo":"Invoice",id:"302",number:"N-302",day:"2025-02-05",customerRef:"797",netPence:credit?-4250:null}]});
      }
      return respond(route,{release,total:2,nextOffset:null,withheldCount:2,knownNetPence:-4250,unknownAmounts:1,groups:[group,unpriced]});
    } else if (path === "/matches") {
      assert.equal(method, "GET");
      const run = state.draft || state.active;
      assert.equal(url.searchParams.get("id"), run.id);
      const query = url.searchParams.get("q") || "";
      const offset = Number(url.searchParams.get("offset"));
      const rows = Array.from({ length: 31 }, (_, index) => ({ kind: "SalesReceipt", number: `MATCH-${index + 1}`, day: "2025-02-05",
        remoteCustomer: "794", localId: id, business: "Market Hall Coffee and Kitchen", netPence: 3250 }));
      const matches = rows.filter(row => !query || [row.remoteCustomer, row.localId, row.business, row.number].some(value => value === query));
      return respond(route, { matches: matches.slice(offset, offset + 30), total: matches.length, nextOffset: offset + 30 < matches.length ? offset + 30 : null });
    } else if (path === "/customer-link") {
      assert.equal(method, "PUT");
      assert.deepEqual(payload, { localId: id, quickbooksId: "197", ifVersion: 2, connectionVersion: 5, linkVersion: 3, confirmed: true });
      state.linkVersion++;
      state.draft = { ...state.draft, id: "recalculated", counts: { ...state.draft.counts, matched: 4, unmatched: 32 }, matchedAccounts: 3,
        netPence: 10000, review: excluded.slice(1, 31), reviewTotal: excluded.length - 1 };
    } else if (path === "/publish") {
      assert.deepEqual(payload, { id: "recalculated" });
      state.active = { ...state.draft, publishedAt: now };
      state.draft = null;
      state.insights = false;
      state.customers = false;
      state.version++;
    } else if (path === "/visibility") {
      assert.equal(payload.id, state.active.id);
      if (payload.version !== state.version) return respond(route, { message: "Visibility has changed" }, 409);
      state.insights = payload.insights;
      state.customers = payload.customers;
      state.version++;
    }
    return respond(route, state);
  });
  await context.route("**/api/admin/wholesale/customers?*", route => respond(route, {
    customers: [{ id, business: "Market Hall Coffee and Kitchen" }], nextCursor: null,
  }));
  return { state, requests, failNext, delayNext };
}

async function fit(page) {
  const fits = await page.locator("#sheet").evaluate(node => [node, node.querySelector(".wi-body")].every(el => el.scrollWidth <= el.clientWidth + 1)
    && document.documentElement.scrollWidth <= innerWidth + 1);
  assert.ok(fits, "history dialog and viewport fit without horizontal overflow");
}

test("Live history preview stays recoverable and publishing never enables either surface", { timeout: 90000 }, async () => {
  const source = join(ROOT, "public"), assetsDirectory = await mkdtemp(join(tmpdir(), "qb-history-ui-"));
  let server, browser;
  try {
    // Exercise the current source even if a previous release was built in this checkout.
    await cp(source, assetsDirectory, { recursive: true, filter: path => path !== join(source, "_releases") && path !== join(source, "._releases-build") });
    server = await startEditorFixture({ assetsDirectory });
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    for (const [width, colorScheme] of [[320, "dark"], [1440, "light"]]) {
      const context = await openLocalBrowser(server, browser, { width, height: 900 }, true, { hasTouch: width === 320 });
      try {
        const { state, requests, failNext, delayNext } = await fixture(context);
        const page = await context.newPage(), errors = [];
        await page.clock.install();
        page.on("pageerror", error => errors.push(error.message));
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await page.goto(admin + "/#settings/quickbooks");
        await page.getByRole("button", { name: "Manage QuickBooks" }).click();
        await page.locator("#qbConnectionForm").waitFor();
        assert.match(await page.locator("#qbConnectionForm .wi-head").innerText(), /Sandbox active for new exports/);
        assert.equal(await page.evaluate(() => typeof window.WholesaleQuickBooksHistory), "undefined");
        await page.getByRole("link", { name: "Open accounting activity in Payment Hub" }).click();
        await page.waitForURL(url => url.hash === "#payment-hub/reconciliation?tool=quickbooks");
        await page.getByRole("button", { name: "Open QuickBooks activity", exact: true }).click();
        await page.getByRole("button", { name: "Live customer history" }).click();
        const dialog = page.getByRole("dialog", { name: "QuickBooks customer history", exact: true });
        await dialog.waitFor();
        assert.match(await dialog.locator(".wi-head").innerText(), /Live · Strangers Coffee Live/);
        assert.ok(await page.evaluate(() => [...document.styleSheets].some(sheet => sheet.href && new URL(sheet.href).pathname.endsWith("/admin/quickbooks-history.css"))));
        const insights = dialog.getByRole("switch", { name: "Include in wholesale Insights" });
        const customers = dialog.getByRole("switch", { name: "Show in wholesale customer accounts" });
        assert.equal(await insights.isDisabled(), true);
        assert.equal(await customers.getAttribute("aria-checked"), "false");
        await fit(page);

        await dialog.getByLabel("Start date").fill("2025-01-01");
        await dialog.getByLabel("End date").fill("2025-12-31");
        await dialog.getByRole("button", { name: "Start preview" }).click();
        await dialog.getByText("QuickBooks paused the read.", { exact: false }).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Live customer history" }).click();
        await dialog.getByText("Invoices · 12 records checked").waitFor();
        await dialog.getByRole("button", { name: "Continue reading" }).click();
        await dialog.getByRole("heading", { name: "Preview reconciliation" }).waitFor();
        assert.match(await dialog.locator(".qb-history-review-grid").innerText(), /Eligible matched net sales\s+£80\.00/);
        assert.equal(requests.filter(r => r.path === "/matches").length, 0, "matches are fetched only when opened");
        const previewMatches = dialog.getByRole("region", { name: "Preview reconciliation" }).getByRole("button", { name: "Check matched transactions" });
        await previewMatches.click();
        const matches = page.getByRole("dialog", { name: "Matched transactions" });
        const firstMatch = matches.locator(".qb-history-match-row").first();
        assert.match(await firstMatch.innerText(), /Sales receipt · MATCH-1 · 5 Feb 2025/);
        assert.match(await firstMatch.innerText(), /QuickBooks customer ID\s+794/);
        assert.match(await firstMatch.innerText(), /Strangers ID\s+09042c14-1de7-48d1-8808-97098bcf56cc/);
        assert.match(await firstMatch.innerText(), /£32\.50/);
        await fit(page);
        failNext.set("/matches", 503);
        await matches.getByRole("button", { name: "Next page" }).click();
        await matches.getByRole("alert").getByText(/previous results are still shown/).waitFor();
        assert.match(await firstMatch.innerText(), /MATCH-1/);
        await matches.getByRole("button", { name: "Next page" }).click();
        await matches.getByText(/MATCH-31/).waitFor();
        await matches.getByLabel("Search matches").fill("MATCH-4");
        await matches.getByRole("button", { name: "Search", exact: true }).click();
        await matches.getByText("1–1 of 1 matched transaction", { exact: true }).waitFor();
        await matches.getByText(/MATCH-4/).waitFor();
        await matches.getByRole("button", { name: "Back to history" }).click();
        assert.equal(await previewMatches.evaluate(button => button === document.activeElement), true);
        await dialog.getByText("36 records excluded from publication", { exact: true }).click();
        await dialog.getByRole("button", { name: "Show more excluded records" }).click();
        await dialog.getByText("Invoice REVIEW-33", { exact: true }).waitFor();
        await dialog.getByText("Invoice DUPLICATE", { exact: true }).waitFor();
        await fit(page);

        const first = dialog.locator(".qb-history-review-row").first();
        await first.getByText(/Customer #197/).waitFor();
        await first.getByRole("button", { name: "Review customer link" }).click();
        await page.getByRole("button", { name: "Choose a wholesale business" }).click();
        await page.getByLabel("Search by business or contact").fill("Market Hall");
        await page.getByRole("button", { name: "Search", exact: true }).click();
        await page.getByRole("button", { name: /Market Hall Coffee and Kitchen/ }).click();
        await page.getByText("QuickBooks customer #197", { exact: true }).waitFor();
        await page.getByLabel("I confirm these records belong to the same business.").check();
        await page.getByRole("button", { name: "Save confirmed link" }).click();
        await dialog.getByText("Customer link confirmed. Review the updated preview.").waitFor();
        await dialog.getByRole("button", { name: "Review and publish" }).click();
        await page.getByLabel("I’ve reviewed the dates, customer links and records withheld.").check();
        await page.getByRole("button", { name: "Publish snapshot" }).click();
        await dialog.getByText("Snapshot published", { exact: true }).waitFor();
        assert.equal(await customers.getAttribute("aria-checked"), "false");
        assert.equal(await insights.getAttribute("aria-checked"), "false");
        const publishedMatches = dialog.getByRole("region", { name: "Visibility" }).getByRole("button", { name: "Check matched transactions" });
        await publishedMatches.click();
        await matches.getByText(/Sales receipt · MATCH-1 ·/).first().waitFor();
        const pending = Promise.withResolvers();
        delayNext.set("/matches", pending.promise);
        try {
          const before = requests.filter(r=>r.path==="/matches").length;
          const request = page.waitForRequest(req=>req.url().includes(historyPath+"/matches"));
          await matches.getByRole("button", {name:"Next page"}).click();
          await request;
          await matches.getByText("Loading matched transactions…").waitFor();
          await matches.getByRole("button", {name:"Search",exact:true}).click();
          assert.equal(requests.filter(r=>r.path==="/matches").length, before+1);
          await page.keyboard.press("Escape");
          await dialog.waitFor();
        } finally { pending.resolve(); }
        assert.equal(await publishedMatches.evaluate(button => button === document.activeElement), true);

        await insights.focus();
        await page.keyboard.press("Space");
        await dialog.getByText("History visibility updated.").waitFor();
        assert.equal(await insights.getAttribute("aria-checked"), "true");
        assert.equal(await customers.getAttribute("aria-checked"), "false");
        assert.equal(state.customers, false);
        const automatic = dialog.getByRole("switch",{name:"Automatic history"});
        await automatic.focus();
        await page.keyboard.press("Space");
        await dialog.getByText("Automatic history enabled.").waitFor();
        assert.equal(await automatic.getAttribute("aria-checked"),"true");
        assert.equal(await dialog.getByRole("heading",{name:"Customer ownership"}).count(),0);
        const results = dialog.getByRole("region", {name:"Published history"});
        await results.getByText("38 documents checked").waitFor();
        assert.equal(await results.locator(".qb-history-outcomes").first().locator("div").count(), 3);
        await results.getByText("4 of the 30 matched documents also appear in uploaded reports.").waitFor();
        await results.getByText("1 previously withheld document matched in the latest automatic check.").waitFor();
        const withheldButton=results.getByRole("button",{name:"Withheld",exact:true});
        await withheldButton.click();
        const held=page.getByRole("dialog",{name:"Withheld documents",exact:true});
        await held.getByText("2 documents withheld").waitFor();
        await fit(page);
        const credit=held.getByRole("button",{name:/No verified match/});
        await credit.click();
        const detail=page.getByRole("dialog",{name:"North Street:Market",exact:true});
        await detail.getByText("Credit note · N-302").waitFor();
        await fit(page);
        const amount=detail.getByText("−£42.50",{exact:true}).or(detail.getByText("-£42.50",{exact:true}));
        assert.equal(await amount.evaluate(el=>getComputedStyle(el).whiteSpace),"nowrap");
        await detail.getByRole("button",{name:"Back to accounts and reasons",exact:true}).last().click();
        await held.waitFor();
        await held.getByRole("button",{name:/Unverified total/}).click();
        await detail.getByText("Amount unavailable",{exact:true}).waitFor();
        await fit(page);
        await detail.getByRole("button",{name:"Back to accounts and reasons",exact:true}).last().click();
        await held.getByRole("button",{name:"Back to history",exact:true}).click();
        await dialog.waitFor();
        assert.equal(await withheldButton.evaluate(el=>el===document.activeElement),true);
        await results.getByText("Why records were withheld").click();
        assert.match(await results.locator("details").innerText(), /No verified customer match\s+1\s+Conflicting records\s+1/);
        await fit(page);
        await automatic.focus();
        assert.equal(await customers.getAttribute("aria-checked"),"false");
        const beforePolling=requests.length;
        state.draft={id:"daily-check",state:"reading",phase:"directory",stage:"Customer directory",checked:1500,
          savedInStage:100,stageTotal:420,createdAt:Date.now()};
        state.automation.lastProgress=Date.now();
        const verifiedPhase = await dialog.locator("[data-qh-phase]").innerText();
        failNext.set("/progress", 503);
        await page.clock.fastForward(31_000);
        await dialog.getByText(/Showing the last available status/).waitFor();
        assert.equal(await dialog.locator("[data-qh-phase]").innerText(), verifiedPhase);
        await page.clock.fastForward(31_000);
        assert.equal(requests.slice(beforePolling).filter(r=>r.path==="/progress").length, 1, "back off after a transient error");
        assert.equal(await page.evaluate(() => SC.ensureSession()), true);
        await page.clock.fastForward(31_000);
        await dialog.getByText("Reading the customer directory · 100 of 420 customers").waitFor();
        await dialog.getByText(/1,500 documents saved/).waitFor();
        assert.equal(await dialog.getByRole("progressbar").getAttribute("value"),"100");
        assert.equal(await dialog.getByRole("progressbar").getAttribute("max"),"420");
        assert.equal(await automatic.evaluate(el=>el===document.activeElement),true);
        assert.ok(requests.slice(beforePolling).every(r=>r.method==="GET"));
        state.active={...state.active,id:"automatically-published"};
        state.draft=null;
        state.version++;
        await page.clock.fastForward(31_000);
        await dialog.getByText("Last completed", {exact:false}).waitFor();
        assert.equal(await results.locator("details").getAttribute("open"), "");
        assert.equal(await automatic.evaluate(el=>el===document.activeElement),true);
        await fit(page);
        await page.keyboard.press("Escape");
        await dialog.waitFor({state:"hidden"});
        const closedCount=requests.filter(r=>r.path==="/progress").length;
        await page.clock.fastForward(31_000);
        assert.equal(requests.filter(r=>r.path==="/progress").length,closedCount);
        await page.getByRole("button",{name:"Live customer history"}).click();
        await dialog.getByText("4 of the 30 matched documents also appear in uploaded reports.").waitFor();
        state.automation.summary.uploaded = 5;
        const beforeRefresh = requests.filter(r=>r.path==="").length;
        await dialog.getByText("Refresh status",{exact:true}).click();
        await dialog.getByText("5 of the 30 matched documents also appear in uploaded reports.").waitFor();
        assert.equal(requests.filter(r=>r.path==="").length, beforeRefresh+1);
        await automatic.click();
        await dialog.getByText("Automatic history stopped.").waitFor();
        assert.equal(await automatic.getAttribute("aria-checked"),"false");
        await dialog.getByRole("heading",{name:"Customer ownership"}).waitFor();
        state.version++;
        await customers.click();
        await dialog.getByText("History changed in another window.", { exact: false }).waitFor();
        assert.equal(await customers.getAttribute("aria-checked"), "false");
        await customers.click();
        await dialog.getByText("History visibility updated.").waitFor();
        assert.equal(await customers.getAttribute("aria-checked"), "true");
        assert.equal(await insights.getAttribute("aria-checked"), "true");
        await fit(page);
        assert.ok(requests.every(row => row.scope === "production"));
        assert.equal(requests.filter(row => row.path === "/publish").length, 1);
        await publishedMatches.click();
        await matches.locator(".qb-history-match-row").first().waitFor();
        failNext.set("/matches", 403);
        await matches.getByRole("button",{name:"Next page"}).click();
        await page.getByRole("heading",{name:"Admin access required"}).waitFor();
        assert.equal(await page.locator("#sheet .qb-history-match-row").count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser?.close();
    await server?.stop();
    await rm(assetsDirectory, { recursive: true, force: true });
  }
});
