import assert from "node:assert/strict";
import { applyAdminSearchFilters } from "./admin-workspace-helpers.mjs";
import { mkdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

const path = "/api/admin/system-health";
const hour = 60 * 60_000;
let fixture, browser, db, files;
const request = () => fixture.request(admin, path, "GET", undefined, fixture.cookie);
const card = (page, title) => page.getByRole("region", { name: title, exact: true });

before(async () => {
  fixture = await startEditorFixture();
  db = await fixture.runtime.getD1Database("DB");
  files = await fixture.runtime.getKVNamespace("FILES");
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function capture(page, name) {
  const dir = process.env.HEALTH_SHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.evaluate(async () => { await Promise.allSettled(document.getAnimations().map(a => a.finished)); });
  await page.screenshot({ path: dir + "/" + name + ".png", animations: "disabled" });
}

async function backup(id, at) {
  await files.put("backup:" + id, "private backup contents", { metadata: { id, at, by: "Private Operator", docs: 12, bytes: 512 } });
}

test("System health requires an admin session, allows GET only and identifies missing evidence", async () => {
  assert.ok([401,403].includes((await fixture.request(admin, path)).status));
  assert.equal((await fixture.request("https://staffstrangerscoffee.com", path, "GET", undefined, fixture.cookie)).status, 404);
  assert.equal((await fixture.request(admin, path, "POST", {}, fixture.cookie)).status, 405);
  const create = await fixture.request(admin, "/api/admin/users", "POST", {
    username: "health.staff", name: "Health Staff", password: "test-health-password", role: "staff",
  }, fixture.cookie);
  assert.ok(create.ok, await create.text());
  const login = await fixture.request("https://staffstrangerscoffee.com", "/api/auth/change", "POST", {
    username: "health.staff", password: "test-health-password", newPassword: "test-health-new-password",
  });
  assert.ok(login.ok);
  const staffCookie = login.headers.getSetCookie().find(value => /^sfbb_session=[\w-]+/.test(value))?.split(";")[0];
  assert.ok(staffCookie);
  assert.equal((await fixture.request(admin, path, "GET", undefined, staffCookie)).status, 403);

  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { checks } = await response.json();
  assert.deepEqual(Object.fromEntries(Object.entries(checks).map(([key, value]) => [key, value.state])), {
    backups: "unknown", orders: "limited", quickbooks: "unknown", receipts: "unknown",
    notifications: "limited", background: "limited", shipping: "unknown",
  });
  assert.match(checks.orders.detail, /0 to prepare · 0 ready/);
});

test("Saved evidence is scoped, aged and safe to return when an unrelated source fails", async () => {
  const now = Date.now();
  await backup("old-fixture", now - 40 * hour);
  const statuses = [
    ["live-order", "New", false, null], ["ready-order", "Ready", false, null],
    ["preview-order", "New", true, null], ["deleted-order", "Preparing", false, now],
    ["completed-order", "Dispatched", false, null],
  ];
  await db.batch([
    ...statuses.map(([id, status, preview, deletedAt]) => db.prepare("INSERT INTO wholesale_preview (kind,id,data,version,updated_at) VALUES ('order',?,?,1,?)")
      .bind(id, JSON.stringify({ status, preview, deletedAt, createdAt: now - hour, business: "Private Customer" }), now)),
    db.prepare("UPDATE quickbooks_settings SET active_environment='production' WHERE id=1"),
    db.prepare("UPDATE quickbooks_connections SET status='connected',realm_id='9234567890',token_data='private-token',updated_at=? WHERE environment='production'").bind(now - 5 * hour),
    db.prepare("INSERT INTO quickbooks_reconciliation(environment,realm_id,checkpoint) VALUES (?,?,?),(?,?,?)")
      .bind("production", "9234567890", new Date(now - hour).toISOString(), "sandbox", "other-realm", new Date(now - 60_000).toISOString()),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      SELECT environment,realm_id,generation,version,'cdc',?,? FROM quickbooks_connections WHERE environment='production'`).bind(now - 2 * hour, now - 60_000),
    db.prepare("INSERT INTO wholesale_email_outbox(event_key,order_id,payload,state,created_at,next_attempt_at,last_error) VALUES ('pending','live-order','private payload','unknown',?,?,'private explanation')").bind(now, now),
    db.prepare("INSERT INTO email_delivery_messages VALUES ('mail',NULL,'private@example.invalid','Private Recipient','Private Subject','wholesale','private message',?)").bind(now - 30_000),
    db.prepare("INSERT INTO errors VALUES ('E-fixture','server','worker','scheduled / five-minute jobs','Fixture job did not complete.','private traceback','',NULL,?,?,3)").bind(now - hour, now - 10_000),
    db.prepare("INSERT INTO wholesale_royal_mail_tracking_checks_history (booking_connection,shipment_id,booking_operation,provider_id,number,checked_at,last_result,status,customer_name) VALUES ('private-connection','live-order','book',1,'private-tracking-number',?,'observed','in-transit','Private Customer')").bind(now - 20_000),
  ]);
  const result = await request();
  assert.equal(result.status, 200);
  const snapshot = await result.json();
  assert.ok(snapshot.checkedAt >= now);
  assert.deepEqual(Object.fromEntries(Object.entries(snapshot.checks).map(([key, value]) => [key, value.state])), {
    backups: "stale", orders: "limited", quickbooks: "stale", receipts: "current",
    notifications: "attention", background: "attention", shipping: "limited",
  });
  assert.equal(snapshot.checks.backups.evidence.at, now - 40 * hour);
  assert.match(snapshot.checks.orders.detail, /1 to prepare · 1 ready/);
  assert.match(snapshot.checks.background.detail, /1 distinct scheduled error report/);
  assert.doesNotMatch(JSON.stringify(snapshot), /private|live-order|E-fixture|9234567890/i);

  await db.prepare("UPDATE qb_payment_sync SET connection_version=connection_version-1").run();
  assert.equal((await (await request()).json()).checks.receipts.state, "unknown");
  await db.prepare("UPDATE qb_payment_sync SET connection_version=connection_version+1").run();

  await db.prepare("UPDATE wholesale_email_outbox SET state='skipped',next_attempt_at=? WHERE event_key='pending'").bind(now - hour).run();
  assert.equal((await (await request()).json()).checks.notifications.state, "limited");
  await db.prepare("UPDATE wholesale_email_outbox SET state='queued' WHERE event_key='pending'").run();
  assert.match((await (await request()).json()).checks.notifications.detail, /15 minutes after/);
  await db.prepare("UPDATE wholesale_email_outbox SET state='retry',next_attempt_at=? WHERE event_key='pending'").bind(now + hour).run();
  const retry = (await (await request()).json()).checks.notifications;
  assert.match(retry.detail, /retrying/);
  assert.doesNotMatch(retry.detail, /15 minutes after/);

  await db.prepare("UPDATE wholesale_royal_mail_public_monitor SET pause_reason='private failure',pause_until=? WHERE id=1").bind(now + hour).run();
  assert.equal((await (await request()).json()).checks.shipping.state, "attention");
  await db.prepare("UPDATE wholesale_royal_mail_public_monitor SET pause_reason=NULL,pause_until=0 WHERE id=1").run();

  await db.prepare("ALTER TABLE wholesale_royal_mail_tracking_checks_history RENAME TO health_test_hidden_history").run();
  try {
    const partial = await request();
    assert.equal(partial.status, 200);
    const { checks } = await partial.json();
    assert.equal(checks.shipping.state, "unavailable");
    assert.deepEqual(checks.backups, snapshot.checks.backups);
    assert.deepEqual(checks.orders, snapshot.checks.orders);
  } finally {
    await db.prepare("ALTER TABLE health_test_hidden_history RENAME TO wholesale_royal_mail_tracking_checks_history").run();
  }
});

for (const [device, width, height] of [["desktop", 1440, 940], ["phone", 390, 844]]) {
  test(`System health is discoverable and read-only on ${device}`, async t => {
    const phone = device === "phone";
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch: phone });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    if (phone) await page.emulateMedia({ colorScheme: "dark" });
    const requests = [], errors = [];
    page.on("request", req => {
      const url = new URL(req.url());
      if (url.pathname.startsWith("/api/admin/")) requests.push([req.method(), url.pathname]);
    });
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(admin + "/#settings");
    await page.getByRole("searchbox", { name: "Search settings" }).waitFor();
    assert.equal(requests.filter(([, url]) => url === path).length, 0);
    if (phone) await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("button", { name: "System health", exact: true }).click();
    await page.getByRole("heading", { name: "System health", exact: true }).waitFor();
    await card(page, "Wholesale orders").getByText(/1 to prepare · 1 ready/).waitFor();
    assert.equal(requests.filter(([, url]) => url === path).length, 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(await page.locator(".health-card .pill").allTextContents(),
      ["Needs attention", "Needs attention", "Stale", "Stale", "Limited evidence", "Limited evidence", "Current"]);
    await capture(page, device + "-system-health");
    if (phone) {
      await page.setViewportSize({ width: 320, height: 700 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.setViewportSize({ width, height });
      const lastAction = page.locator(".health-card").last().getByRole("link");
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const action = await lastAction.boundingBox(), nav = await page.locator("#tabBar").boundingBox();
      assert.ok(action && nav && action.y + action.height <= nav.y, "the last action clears the fixed navigation");
      await capture(page, "phone-system-health-end");
    }

    await card(page, "Background jobs").getByRole("button", { name: "View recorded errors" }).click();
    await page.getByRole("button", { name: "Errors", exact: true, pressed: true }).waitFor();
    await page.getByText("Fixture job did not complete.", { exact: true }).first().waitFor();
    await page.goBack();
    await card(page, "Royal Mail tracking").waitFor();
    await card(page, "Notifications").getByRole("link", { name: "Staff notification settings" }).click();
    await page.getByRole("heading", { name: "Rota emails" }).waitFor();
    assert.equal(new URL(page.url()).hash, "#settings/notifications");
    await page.locator(".as-content").getByRole("link", { name: /System health/ }).click();
    await card(page, "Notifications").waitFor();
    assert.equal(new URL(page.url()).hash, "#system-health");
    await page.getByRole("button", { name: "Search Admin", exact: true }).click();
    const search = page.getByRole("dialog", { name: "Search Admin" });
    await applyAdminSearchFilters(search, {scope:"pages"});
    await search.getByRole("searchbox", { name: "Search Admin" }).fill("system health");
    await search.getByRole("button", { name: /^System health/ }).click();
    await card(page, "Backups").getByRole("link", { name: "View backups" }).click();
    await page.getByRole("heading", { name: "Backups & exports", exact: true }).first().waitFor();
    if (!phone) {
      await page.goBack();
      await card(page, "Notifications").getByRole("button", { name: "Review notification delivery" }).click();
      await page.getByRole("region", { name: "Notification delivery" }).waitFor();
      await page.goBack();
      const parcelRead = page.waitForResponse(response => response.url().includes("/royal-mail/tracked-parcels?"));
      await card(page, "Royal Mail tracking").getByRole("link", { name: "Review parcel tracking" }).click();
      assert.equal((await parcelRead).status(), 200);
      await page.getByRole("search", { name: "Search tracked parcels" }).waitFor();

      await page.goBack();
      const receiptLink = card(page, "QuickBooks receipt sync").getByRole("link", { name: "Review receipt sync" });
      await receiptLink.click();
      await page.locator("#phPaymentCoverage [data-sync-environment='production']").waitFor();
      await page.evaluate(() => { location.hash = "#payment-hub/payments?tool=receipt-sync&env=production"; });
      await page.waitForURL(url => new URLSearchParams(url.hash.split("?")[1]).get("env") === "production");
      await db.prepare("UPDATE quickbooks_settings SET active_environment='sandbox' WHERE id=1").run();
      try {
        await page.goBack();
        await page.goBack();
        await card(page, "QuickBooks receipt sync").getByText(/Sandbox QuickBooks/).waitFor();
        await receiptLink.click();
        await page.locator("#phPaymentCoverage [data-sync-environment='sandbox']").waitFor();
      } finally {
        await db.prepare("UPDATE quickbooks_settings SET active_environment='production' WHERE id=1").run();
      }
    }
    assert.deepEqual(requests.filter(([method]) => method !== "GET"), []);
    assert.deepEqual(errors, []);
  });
}

test("A failed refresh preserves the snapshot and a retry replaces it, once per activation", async t => {
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 }, true, { hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#system-health");
  const backups = card(page, "Backups");
  await backups.getByText("Stale", { exact: true }).waitFor();
  const refresh = page.getByRole("button", { name: "Refresh checks", exact: true });
  const release = Promise.withResolvers();
  let refreshes = 0;
  await page.route("**" + path, async route => {
    refreshes++;
    if (refreshes !== 1) return route.fallback();
    await release.promise;
    await route.fulfill({ status: 503, json: { message: "Fixture read failure." } });
  });
  try {
    const requested = page.waitForRequest(req => req.url().endsWith(path));
    await refresh.focus();
    await page.keyboard.press("Enter");
    await requested;
    await page.keyboard.press("Enter");
    assert.equal(await refresh.getAttribute("aria-disabled"), "true");
    assert.equal(await backups.getByText("Stale", { exact: true }).isVisible(), true);
  } finally { release.resolve(); }
  await page.getByRole("alert").filter({ hasText: "The previous snapshot is still shown." }).waitFor();
  assert.equal(refreshes, 1);
  assert.equal(await refresh.evaluate(node => node === document.activeElement), true);
  await capture(page, "phone-refresh-failure");
  await backup("fresh-fixture", Date.now() - 30_000);
  await page.keyboard.press("Enter");
  await backups.getByText("Current", { exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement.dataset.act === "system-health-refresh");
  assert.equal(await page.locator("#systemHealthRefreshError").textContent(), "");
  assert.equal(refreshes, 2);
});

test("System health exposes current, failed, missing and stale job outcomes on a phone", async () => {
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO scheduled_job_health VALUES ('dispatch-emails',?,'failure',?,?,?)")
      .bind(now - 120_000, now - 119_000, now - 420_000, now - 119_000),
    db.prepare("INSERT INTO scheduled_job_health VALUES ('standing-recovery',?,'success',?,?,NULL)")
      .bind(now - hour, now - hour + 20, now - hour + 20),
    db.prepare("INSERT INTO scheduled_job_health VALUES ('staff-emails',?,'success',?,?,NULL)")
      .bind(now - 60_000, now - 59_000, now - 59_000),
  ]);
  const { checks } = await (await request()).json();
  const jobs = Object.fromEntries(checks.background.jobs.map(job => [job.id, job]));
  assert.equal(jobs["dispatch-emails"].lastSuccess, now - 420_000);
  assert.equal(jobs["dispatch-emails"].lastFailure, now - 119_000);
  assert.equal(jobs["standing-recovery"].state, "stale");
  assert.equal(jobs["staff-emails"].state, "current");
  assert.equal(jobs.backup.state, "missing");
  const context = await openLocalBrowser(fixture, browser, { width: 393, height: 852 }, true, { hasTouch: true });
  const page = await context.newPage();
  try {
    await page.goto(admin + "/#system-health");
    const outcomes = card(page, "Background jobs").locator(".health-job-runs");
    await outcomes.getByText("Scheduled job outcomes").click();
    const failure = outcomes.locator("li", { hasText: "Dispatch emails" });
    await failure.getByText("Failed", { exact: true }).waitFor();
    assert.equal(await failure.locator("time").count(), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await capture(page, "phone-scheduled-job-outcomes");
  } finally { await context.close(); }
});
