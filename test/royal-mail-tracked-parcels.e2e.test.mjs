import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { ROOT, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const api = "/api/admin/wholesale/royal-mail/tracked-parcels";
const trackingRoute = "/admin#wholesale/royal-mail/tracking";
const settingsRoute = "/admin#settings/royal-mail";
const bookingKey = "fixture-tracking-account";
const splitOrder = "WS-6B2341C8B2914A2B8AB12026F68A5D14";
const firstBox = "PK741526314GB";
const secondBox = "PK741526328GB";
const blockedParcel = "PK741526331GB";
const legacyParcel = "PK741526345GB";
const newParcel = "PK741526359GB";

async function fixture(t) {
  const worker = await build({
    stdin: { resolveDir: ROOT, contents: `
      import site from "./src/index";
      export { LiveHub } from "./src/index";
      export default {
        fetch(request, env, ctx) {
          return site.fetch(request, { ...env, ROYAL_MAIL_BROWSER: {
            quickAction() { throw Error("Reading saved tracking must not contact the carrier"); }
          } }, ctx);
        }
      };` },
    bundle: true, write: false, format: "esm", platform: "browser", external: ["cloudflare:*"],
  });
  const name = "tracked-parcels";
  const text = value => ({ type: "text", value });
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name, compatibilityDate: "2026-10-01",
    manifest: { modulesRoot: ROOT, mainModule: "index.js", modules: { "index.js": { type: "esm", contents: worker.outputFiles[0].text } } },
    assets: { directory: ROOT + "/public", runWorkerFirst: true, hasUserWorker: true },
    exports: { LiveHub: { type: "durable-object", storage: "sqlite" } },
    env: { ASSETS: { type: "assets" }, DB: { type: "d1", name }, FILES: { type: "kv", id: name },
      LIVE: { type: "durable-object", worker: name, exportName: "LiveHub" }, SETUP_CODE: text(SETUP_CODE),
      WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: text(bookingKey), WHOLESALE_ROYAL_MAIL_SERVICE_CODE: text("TPS48"),
      WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: text("yes") },
  }, dev: { outboundService: { type: "fetcher", handler() { throw Error("Unexpected outbound request"); } } } }] });
  t.after(() => runtime.dispose());
  const { origin } = await runtime.ready;
  const setup = await fetch(origin + "/api/auth/setup", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: "tracking.admin", name: "Robin Green", password: "fixture-tracking-password", code: SETUP_CODE }) });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.getSetCookie().find(value => /^sfbb_session=[^;]+;/.test(value)).split(";")[0];
  return { origin, cookie, db: await runtime.getD1Database("DB") };
}

async function seed(db) {
  const bundled = await build({ stdin: { resolveDir: ROOT, contents: 'export { shippingFingerprint } from "./src/wholesaleRoyalMail";' },
    bundle: true, write: false, format: "esm", platform: "node" });
  const { shippingFingerprint } = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].contents).toString("base64"));
  const account = createHash("sha256").update(bookingKey).digest("base64");
  const now = Date.now();
  const minutesAgo = n => now - n * 60_000;
  const orders = [
    { id: splitOrder, business: "Alder Yard Café", minutes: 2120, boxes: [
      { number: firstBox, checks: [[150, "rate-limited"], [135, "awaiting"], [65, "in-transit"],
        [50, "blocked", "carrier"], [28, "rate-limited", "carrier"], [8, "rate-limited", "browser"]] },
      { number: secondBox, checks: [[16, "rate-limited", "carrier"]] },
    ] },
    { id: "WS-EB50D19DE8FA4C28A45985FED3B60C41", business: "Elm Court Deli", minutes: 2200,
      boxes: [{ number: blockedParcel, checks: [[32, "blocked", "carrier"]] }] },
    { id: "WS-AC5DB4437B554B188CC4C83E64BED8B9", business: "Market Street Café", minutes: 2400,
      boxes: [{ number: legacyParcel, checks: [[40, "rate-limited"]] }] },
    { id: "WS-2A9B46F3DE014575B20F68741F093C8A", business: "North Quay Kitchen", minutes: 3000,
      boxes: [{ number: "PK741520915GB", checks: [[42, "delivered"]] }] },
    { id: "WS-3A9B46F3DE014575B20F68741F093C8A", business: "Lark Café", minutes: 3010,
      boxes: [{ number: newParcel, checks: [] }] },
    ...Array.from({ length: 56 }, (_, index) => ({
      id: "WS-" + (index+1).toString(16).toUpperCase().padStart(32,"0"),
      business: "Older wholesale parcel " + (index+1), minutes: 3200+index,
      boxes: [{ number: "PK741528" + (index+100) + "GB", checks: [] }],
    })),
  ];
  const insert = db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)");
  const statements = [];
  let provider = 8000;
  for (const { id, business, minutes, boxes } of orders) {
    const at = minutesAgo(minutes);
    const customerId = crypto.randomUUID();
    const order = { business, customerId, delivery: "Delivery", status: "Dispatched", preview: false, createdAt: at,
      dispatchedAt: at + 60_000, trackingUrl: boxes.length > 1 ? "" : "https://www.royalmail.com/track-your-item#/tracking-results/" + boxes[0].number,
      grams: 4000, packs: 4, pence: 7600, lines: [] };
    const fingerprint = await shippingFingerprint(order);
    statements.push(insert.bind("customer", customerId, JSON.stringify({ business, status: "Active" }), at));
    statements.push(insert.bind("order", id, JSON.stringify(order), at));
    if (boxes.length > 1) statements.push(db.prepare(`INSERT INTO wholesale_royal_mail_box_plans(order_id,revision,weights,shipping_fingerprint)
      VALUES(?,'packing','[2200,2200]',?)`).bind(id, fingerprint));
    for (const [index, box] of boxes.entries()) {
      const shipment = boxes.length > 1 ? id + "-B" + (index + 1) : id;
      const operation = "fixture-" + ++provider;
      statements.push(db.prepare(`INSERT INTO wholesale_royal_mail_shipments
        (order_id,state,operation,order_version,provider_id,tracking_number,booking_connection,weight_grams,requested_at,
         label_downloaded_at,updated_at,shipping_fingerprint) VALUES(?,'dispatched',?,1,?,?,?,2200,?,?,?,?)`)
        .bind(shipment, operation, provider, box.number, account, at, at + (boxes.length - index) * 1000, at, fingerprint));
      if (box.checks.length) statements.push(db.prepare(`INSERT INTO wholesale_royal_mail_public_tracking
        (shipment_id,booking_operation,provider_id,number,booking_connection,next_at) VALUES(?,?,?,?,?,?)`)
        .bind(shipment, operation, provider, box.number, account, now));
      for (const [minutes, status, source] of box.checks) {
        const timestamp = minutesAgo(minutes);
        statements.push(db.prepare("UPDATE wholesale_royal_mail_public_tracking SET lease='fixture-check' WHERE shipment_id=?").bind(shipment));
        if (status === "rate-limited" || status === "blocked") {
          statements.push(db.prepare(`UPDATE wholesale_royal_mail_public_tracking SET checked_at=?,last_result=?,
            failure_source=?,next_at=?,lease=NULL WHERE shipment_id=?`).bind(timestamp, status, source ?? null, minutesAgo(-30), shipment));
        } else {
          statements.push(db.prepare(`UPDATE wholesale_royal_mail_public_tracking SET checked_at=?,last_result='observed',
            status=?,observed_at=?,status_since_at=?,failure_source=NULL,lease=NULL WHERE shipment_id=?`)
            .bind(timestamp, status, timestamp, timestamp, shipment));
        }
      }
    }
  }
  statements.push(db.prepare(`INSERT INTO wholesale_royal_mail_public_monitor(id,pause_until,pause_reason)
    VALUES(1,?,'browser-rate-limited') ON CONFLICT(id) DO UPDATE SET
    pause_until=excluded.pause_until,pause_reason=excluded.pause_reason`).bind(minutesAgo(-45)));
  await db.batch(statements);
}

async function screenshot(page, name) {
  const dir = process.env.WHOLESALE_SCREENSHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, name + ".png"), animations: "disabled" });
}

test("Admin tracks saved parcel updates and history from the shipping register", async t => {
  const { origin, cookie, db } = await fixture(t);
  await seed(db);
  const list = await fetch(origin + api, { headers: { cookie } });
  assert.equal(list.status, 200, await list.clone().text());
  const { parcels, monitor } = await list.json();
  assert.equal(parcels.length, 30);
  const first = parcels.find(p => p.trackingNumber === firstBox);
  assert.equal(first.shipmentId, splitOrder + "-B1");
  assert.equal(first.lastResult, "rate-limited");
  assert.equal(first.failureSource, "browser");
  assert.ok(first.checkedAt > first.observedAt);
  const firstCheck = parcels.find(p => p.trackingNumber === newParcel);
  assert.equal(firstCheck.checkedAt, null);
  assert.equal(firstCheck.nextCheckAt, null);
  assert.equal(firstCheck.firstCheckAt, Math.ceil(monitor.pauseUntil / (15*60_000)) * (15*60_000));
  const formatted = await fetch(origin + api + "?" + new URLSearchParams({q:"pk-741 526 314-gb"}), { headers: { cookie } });
  assert.deepEqual((await formatted.json()).parcels.map(p => p.trackingNumber), [firstBox]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const [name, value] = cookie.split("=");
  const open = async (viewport, mobile = false) => {
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme: "dark", locale: "en-GB" });
    await context.addCookies([{ name, value, url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    return page;
  };
  const desktop = await open({ width: 1440, height: 980 });
  await desktop.clock.install();
  await desktop.goto(origin + "/admin#wholesale/royal-mail/settings");
  await desktop.waitForURL(origin + settingsRoute);
  const card = desktop.locator("section").filter({ has: desktop.getByRole("heading", { name: "Strangers parcel tracking", exact: true }) });
  await card.getByRole("button", { name: "View tracked parcels" }).click();
  await desktop.waitForURL(origin + trackingRoute);
  const heading = page => page.getByRole("heading", { name: "Strangers tracking", exact: true });
  await heading(desktop).waitFor();
  const row = (page, number) => page.locator("[data-parcel-row]").filter({ hasText: number });
  const limitSource = parcel => parcel.locator(".rt-metadata").getByText("Limit imposed by", { exact: true }).locator("..");
  const box = row(desktop, firstBox);
  await box.getByText("Alder Yard Café", { exact: true }).waitFor();
  assert.match(await box.innerText(), /Box 1 of 2/i);
  assert.ok((await box.innerText()).includes(splitOrder));
  await limitSource(box).getByText("Cloudflare Browser Run", { exact: true }).waitFor();
  const carrierBox = row(desktop, secondBox);
  assert.match(await carrierBox.innerText(), /Box 2 of 2/i);
  await limitSource(carrierBox).getByText("Royal Mail", { exact: true }).waitFor();
  const blocked = row(desktop, blockedParcel);
  await limitSource(blocked).getByText("Royal Mail", { exact: true }).waitFor();
  const legacy = row(desktop, legacyParcel);
  await legacy.getByText("Tracking unconfirmed", { exact: true }).waitFor();
  await limitSource(legacy).getByText("Source not recorded", { exact: true }).waitFor();
  await desktop.getByText("Automatic tracking paused", { exact: true }).waitFor();
  await desktop.getByText(/Cloudflare Browser Run limited the check rate/).waitFor();
  await box.getByText("Eligible for retry from", { exact: true }).waitFor();
  assert.equal(first.nextCheckAt, monitor.pauseUntil);
  const checkedTimes = await box.locator(".rt-metadata time").evaluateAll(times => times.map(time => time.dateTime));
  assert.deepEqual(checkedTimes, [first.checkedAt, first.observedAt, first.nextCheckAt].map(stamp => new Date(stamp).toISOString()));
  await desktop.getByText("North Quay Kitchen", { exact: true }).waitFor();
  await desktop.getByText("Delivered", { exact: true }).waitFor();
  assert.equal(await limitSource(row(desktop, "PK741520915GB")).count(), 0);
  await row(desktop, newParcel).getByText("Eligible for first check from", { exact: true }).waitFor();
  await screenshot(desktop, "desktop");
  const loadMore = desktop.getByRole("button", { name: "Load more parcels", exact: true });
  await loadMore.click();
  await desktop.getByText("60 parcels shown", { exact: true }).waitFor();
  await row(desktop, newParcel).evaluate(node => node.scrollIntoView({ block: "center" }));
  const desktopCheckAt = Date.now() - 1000;
  await db.prepare(`INSERT INTO wholesale_royal_mail_public_tracking
    (shipment_id,booking_operation,provider_id,number,booking_connection,next_at,checked_at,last_result,status,observed_at)
    SELECT order_id,operation,provider_id,tracking_number,booking_connection,?,?,'observed','in-transit',?
    FROM wholesale_royal_mail_shipments WHERE order_id=?`).bind(desktopCheckAt+60_000,desktopCheckAt,desktopCheckAt,firstCheck.shipmentId).run();
  const poll = desktop.waitForRequest(request => new URL(request.url()).searchParams.has("refreshShipmentId"));
  await desktop.clock.fastForward(60_100);
  assert.equal(new URL((await poll).url()).searchParams.getAll("refreshShipmentId").length, 50);
  await row(desktop, newParcel).locator(".pill").getByText("In transit", { exact: true }).waitFor();
  assert.equal(await desktop.locator("[data-parcel-row]").count(), 60);
  await loadMore.click();
  await desktop.getByText("62 parcels", { exact: true }).waitFor();

  const phone = await open({ width: 390, height: 844 }, true);
  await phone.goto(origin + trackingRoute);
  await heading(phone).waitFor();
  const phoneBox = row(phone, firstBox);
  await limitSource(phoneBox).getByText("Cloudflare Browser Run", { exact: true }).waitFor();
  await screenshot(phone, "mobile");
  const history = phone.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === api && url.searchParams.get("shipmentId") === first.shipmentId;
  });
  await phoneBox.getByText("Check history", { exact: true }).click();
  const response = await history;
  assert.equal(response.status(), 200);
  assert.equal(new URL(response.url()).searchParams.get("bookingToken"), first.bookingToken);
  const { checks } = await response.json();
  assert.deepEqual(checks.map(check => [check.lastResult, check.status, check.failureSource]), [
    ["rate-limited", null, "browser"], ["rate-limited", null, "carrier"], ["blocked", null, "carrier"],
    ["observed", "in-transit", null], ["observed", "awaiting", null], ["rate-limited", null, null],
  ]);
  const log = phoneBox.getByRole("list", { name: "Recorded checks" });
  await log.getByText("Cloudflare Browser Run rate limit", { exact: true }).waitFor();
  await log.getByText("Royal Mail rate limit", { exact: true }).waitFor();
  await log.getByText("Royal Mail blocked the check", { exact: true }).waitFor();
  const legacyCheck = log.getByRole("listitem").filter({ hasText: "Tracking check rate limited" });
  await legacyCheck.getByText("Source not recorded", { exact: true }).waitFor();
  await log.getByText("In transit", { exact: true }).waitFor();
  assert.equal(await row(phone, secondBox).locator("details[open]").count(), 0);
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await phoneBox.evaluate(node => node.scrollIntoView({ block: "center" }));
  await screenshot(phone, "mobile-history");
  const trackLink = phoneBox.getByRole("link", { name: "Track on Royal Mail" });
  assert.equal(await trackLink.getAttribute("href"), "https://www.royalmail.com/track-your-item#/tracking-results/" + firstBox);
  assert.equal(await trackLink.getAttribute("target"), "_blank");
  const searchInput = phone.getByLabel("Order or tracking number");
  await searchInput.fill("Unsubmitted search");
  const historySummary = phoneBox.getByText("Check history", { exact: true });
  await historySummary.focus();
  await phone.evaluate(() => window.dispatchEvent(new Event("blur")));
  const newCheckAt = Date.now() - 1000;
  await db.batch([
    db.prepare("UPDATE wholesale_royal_mail_public_tracking SET lease='fixture-check' WHERE shipment_id=?").bind(first.shipmentId),
    db.prepare(`UPDATE wholesale_royal_mail_public_tracking SET checked_at=?,last_result='observed',status='out-for-delivery',
      observed_at=?,status_since_at=?,failure_source=NULL,lease=NULL WHERE shipment_id=?`).bind(newCheckAt,newCheckAt,newCheckAt,first.shipmentId),
  ]);
  await phone.evaluate(() => window.dispatchEvent(new Event("focus")));
  await phoneBox.locator(".pill").getByText("Out for delivery", { exact: true }).waitFor();
  await log.getByText("Out for delivery", { exact: true }).waitFor();
  assert.equal(await log.getByRole("listitem").count(), 7);
  assert.ok(await historySummary.evaluate(node => node === document.activeElement));
  assert.equal(await searchInput.inputValue(), "Unsubmitted search");
  await db.prepare(`UPDATE wholesale_royal_mail_public_monitor SET pause_until=? WHERE id=1`).bind(Date.now() - 1000).run();
  await phone.getByRole("button", { name: "Reload saved tracking results" }).click();
  await phone.getByText("Automatic tracking paused", { exact: true }).waitFor({state:"hidden"});
  assert.equal(await phoneBox.locator("details[open]").count(), 1);
  const replacement = "PK741526362GB";
  await db.prepare(`UPDATE wholesale_royal_mail_shipments SET operation='fixture-replacement',provider_id=9000,
    tracking_number=? WHERE order_id=?`).bind(replacement,first.shipmentId).run();
  await phone.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  const replacementRow = row(phone,replacement);
  await replacementRow.locator(".pill").getByText("Awaiting first check", { exact: true }).waitFor();
  assert.equal(await phoneBox.count(), 0);
  assert.equal(await replacementRow.locator("details[open]").count(), 0);
  assert.equal(await replacementRow.getByRole("link", { name: "Track on Royal Mail" }).getAttribute("href"),
    "https://www.royalmail.com/track-your-item#/tracking-results/" + replacement);
  await phone.getByLabel("Order or tracking number").fill("PK000000001GB");
  await phone.getByRole("button", { name: "Search", exact: true }).click();
  await phone.locator("#wTrackedParcels").getByRole("status").filter({ hasText: /No.*parcels/i }).waitFor();
  assert.equal(await phone.locator("[data-parcel-row]").count(), 0);
  await phone.locator("#wTrackingBack").click();
  await phone.waitForURL(origin + settingsRoute);

  await desktop.goBack();
  await desktop.waitForURL(origin + settingsRoute);
  await card.getByRole("button", { name: "View tracked parcels" }).waitFor();
  // Re-entering after a failed read must not show the previous set of customer results.
  await desktop.route("**" + api + "*", route => route.fulfill({ status: 503,
    json: { code: "temporary", message: "Tracking is temporarily unavailable." } }), { times: 1 });
  await card.getByRole("button", { name: "View tracked parcels" }).click();
  await desktop.getByRole("alert").filter({ hasText: /unavailable|load/i }).waitFor();
  assert.equal(await desktop.locator("[data-parcel-row]").count(), 0);
  assert.equal(await desktop.getByText("Alder Yard Café", { exact: true }).count(), 0);
  await desktop.getByRole("button", { name: "Try again", exact: true }).click();
  await row(desktop, replacement).waitFor();
  assert.equal((await fetch(origin + api)).status, 401);
});
