import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { admin, startEditorFixture, openLocalBrowser } from "./editor-integration-fixture.mjs";

test("Today keeps daily actions available while optional CRM reads fail or retry", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  for (const id of ["workspace", "overview", "customers", "sources.consumer", "sources.wholesale", "account.people",
    "account.access", "followups", "account.support", "activity"]) {
    const res = await fixture.request(admin, "/api/admin/crm/features/" + id, "PUT", { enabled: true }, fixture.cookie);
    assert.equal(res.status, 200);
  }
  for (const width of [320, 1280]) {
    await t.test(String(width), async () => {
      const context = await openLocalBrowser(fixture, browser, { width, height: 852 }, true);
      let releaseSupport;
      const supportPending = new Promise(resolve => { releaseSupport = resolve; });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(8_000);
        let overviewReads = 0;
        let supportReads = 0;
        let activityReads = 0;
        await page.route(url => url.pathname === "/api/admin/crm/overview", route => ++overviewReads === 1
          ? route.fulfill({ status: 503, json: { message: "Fixture Today unavailable" } })
          : route.fulfill({ json: {
            sources: [
              { id: "wholesale", mode: "live", state: "stale", count: 24 },
              { id: "consumer", mode: "preview", state: "current", count: 8 },
            ],
            totalProfiles: 32, recentAccounts: 1,
            pending: { count: 12, items: [{ id: "wholesale:new", name: "New Café", appliedAt: Date.parse("2026-07-01") }] },
            followUps: [
              { id: "wholesale:bakery", name: "Daylight Bakery", type: "standing_order", reason: "Standing delivery due today", dueAt: Date.parse("2026-07-05") },
              { id: "wholesale:cafe", name: "Market Café", type: "invoice", reason: "Invoice payment overdue", dueAt: Date.parse("2026-07-04") },
            ],
          } }));
        await page.route(url => url.pathname === "/api/admin/crm/support/followups", async route => {
          if (++supportReads === 1) {
            await supportPending;
            return route.fulfill({ status: 503, json: { message: "Fixture support unavailable" } }).catch(() => {});
          }
          return route.fulfill({ json: { followUps: [{ id: "consumer:c1", name: "Ada Example",
            type: "consumer_support", reason: "Open support enquiry", item: "HELP-EXAMPLE", receivedAt: Date.parse("2026-07-02") }] } });
        });
        await page.route(url => url.pathname === "/api/admin/crm/activity", route => ++activityReads === 1
          ? route.fulfill({ status: 503, json: { message: "Fixture activity unavailable" } })
          : route.fulfill({ json: { activity: [] } }));
        await page.goto(admin + "/#crm");
        await page.getByRole("heading", { name: "Today unavailable" }).waitFor();
        // At 23:30 UTC it is already 5 July in the UK.
        await page.evaluate(() => { Date.now = () => Date.parse("2026-07-04T23:30:00Z"); });
        await page.getByRole("button", { name: "Try again" }).click();
        await page.getByText("Checking support enquiries…", { exact: true }).waitFor();
        assert.equal(await page.getByText("No follow-ups need attention.", { exact: true }).count(), 0);
        assert.equal(await page.getByRole("link", { name: "12 pending wholesale applications" }).getAttribute("href"),
          "#crm/customers?source=wholesale&status=pending");
        assert.equal(await page.getByRole("link", { name: "Browse 24 Wholesale profiles" }).getAttribute("href"),
          "#crm/customers?source=wholesale");
        await page.getByRole("link", { name: "Review data health" }).waitFor();
        releaseSupport();
        await page.getByRole("button", { name: "Retry support enquiries" }).click();
        const support = page.getByRole("link", { name: /Ada Example/ });
        await support.waitFor();
        assert.match(await support.innerText(), /Received/);
        assert.match(await page.getByRole("link", { name: /New Café/ }).innerText(), /Applied/);
        assert.match(await page.getByRole("link", { name: /Market Café/ }).innerText(), /Overdue/);
        assert.match(await page.getByRole("link", { name: /Daylight Bakery/ }).innerText(), /Due today/);
        assert.match(await page.getByRole("list", { name: "Customers needing attention" }).getByRole("link").first()
          .innerText(), /Market Café/);
        assert.equal(await page.getByRole("link", { name: "Upcoming orders" }).getAttribute("href"),
          "#crm/followups?category=orders&status=upcoming");
        const metricPositions = await page.locator(".crm-overview .crm-number").evaluateAll(items => items.map(item => item.offsetTop));
        assert.deepEqual(metricPositions.slice(0, 2), [metricPositions[0], metricPositions[0]]);
        if (width === 320) {
          const navLink = page.locator(".crm-nav").getByRole("link", { name: "Follow-ups" });
          assert.equal(await navLink.evaluate(link => {
            const range = document.createRange();
            range.selectNodeContents(link);
            return range.getClientRects().length;
          }), 1);
        }
        await page.getByRole("button", { name: "Retry activity" }).click();
        await page.getByText("No activity recorded.").waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const directoryRead = page.waitForRequest(request => {
          const url = new URL(request.url());
          return url.pathname === "/api/admin/crm/customers" && url.searchParams.get("source") === "wholesale"
            && url.searchParams.get("status") === "pending";
        });
        await page.getByRole("link", { name: "12 pending wholesale applications" }).click();
        await directoryRead;
      } finally {
        releaseSupport();
        await context.close();
      }
    });
  }
});
