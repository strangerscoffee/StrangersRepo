import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const { chromium } = createRequire(import.meta.url)("playwright");
const core = fileURLToPath(new URL("../public/shared/core.js", import.meta.url));

test("timings ride existing staff proofs only, without identifiers, extra requests, or opt-out leakage", async t => {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://staff.test/**", route => route.fulfill({ contentType: "text/html", body: "<main>Private</main>" }));
  await page.goto("http://staff.test/orders?private=fixture");
  const time = Date.UTC(2026, 11, 16);
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 1000);
  await page.evaluate(() => {
    window.requests = [];
    window.enabled = false;
    Object.defineProperty(navigator, "doNotTrack", { get: () => "0" });
    Object.defineProperty(navigator, "globalPrivacyControl", { get: () => window.optOut });
    window.PerformanceObserver = class {
      static supportedEntryTypes = ["event"];
      constructor(callback) { window.observe = entries => callback({ getEntries: () => entries }); }
      observe() {}
      disconnect() { window.observe = null; }
    };
    performance.getEntriesByType = () => [{ loadEventEnd: 800 }];
    performance.getEntriesByName = () => [{ startTime: 400 }];
    window.fetch = async (url, init) => {
      const headers = new Headers(init.headers);
      const proof = headers.get("x-sc-session-check") === "1";
      requests.push({ url, proof, sample: headers.get("x-sc-workspace-sample") });
      if (url === "/api/db/offline") throw new TypeError("fixture error");
      if (url.startsWith("/api/db/")) return Response.json({ data: "fixture" }, { status: 502 });
      return Response.json({ user: { id: "fixture", role: "staff" } }, {
        headers: enabled && proof ? { "x-sc-workspace-metrics": "1" } : {},
      });
    };
  });
  await page.addScriptTag({ path: core });
  const check = () => page.evaluate(() => SC.ensureSession({ force: true }));
  await page.evaluate(() => SC.startSession());
  await page.clock.runFor(2000);
  await page.evaluate(() => { window.enabled = true; });
  assert.equal(await check(), true);
  await page.evaluate(async () => {
    observe([{ interactionId: 7, duration: 32 }, { interactionId: 0, duration: 999 }]);
    dispatchEvent(new ErrorEvent("error", { message: "fixture error" }));
    await fetch("/api/db/poll?private=fixture");
    try { await fetch("/api/db/offline"); } catch {}
  });
  await page.clock.runFor(2000);
  assert.equal(await check(), true);
  await page.evaluate(() => dispatchEvent(new ErrorEvent("error")));
  assert.equal(await check(), true);
  const seen = await page.evaluate(() => requests);
  assert.equal(seen.length, 7);
  assert.deepEqual(seen.filter(r => r.sample), [{ url: "/api/auth/me", proof: true, sample: "1.100.50.4.0.2.2.1" }]);
  await page.evaluate(() => { window.optOut = true; });
  await page.clock.runFor(65000);
  assert.equal(await check(), true);
  assert.equal(await page.evaluate(() => observe), null);
  assert.equal(await page.evaluate(() => requests.filter(r => r.sample).length), 1);
});

test("Admin keeps bounded, opt-in timings in this tab and discards them on privacy changes", async t => {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://admin.test/**", route => route.fulfill({ contentType:"text/html", body:"<main>Admin</main>" }));
  await page.goto("http://admin.test/");
  await page.evaluate(() => {
    window.sent = [];
    window.clockMs = 100;
    performance.now = () => clockMs;
    performance.getEntriesByType = () => [{ loadEventEnd: 1250 }];
    Object.defineProperty(navigator, "doNotTrack", { get: () => window.dnt ? "1" : "0" });
    Object.defineProperty(navigator, "globalPrivacyControl", { get: () => !!window.gpc });
    window.fetch = async (url, init) => {
      const headers = new Headers(init.headers);
      sent.push(headers.get("x-sc-workspace-sample"));
      if (url === "/api/auth/me") return Response.json({ user: { id:"fixture", role:"admin" } }, {
        headers: window.optIn ? { "x-sc-workspace-metrics":"1" } : {},
      });
      window.clockMs += window.delay;
      return Response.json({}, { status: window.failed ? 500 : 200 });
    };
  });
  await page.addScriptTag({ path:core });
  await page.evaluate(() => SC.startSession());
  const timings = () => page.evaluate(() => SC.tabTimings());
  assert.equal(await timings(), false);
  await page.evaluate(async () => {
    window.optIn = true;
    await SC.ensureSession({force:true});
  });
  assert.deepEqual(await timings(), { load:1250, page:[], read:[], write:[] });
  await page.evaluate(async () => {
    window.optIn = false;
    await SC.ensureSession({force:true});
  });
  assert.equal(await timings(), false);
  await page.evaluate(async () => {
    SC.tabTimings(true);
    const finish = SC.pageTimer();
    window.clockMs += 123;
    finish();
    for (window.delay = 1; delay <= 43; window.delay++) await fetch("/api/admin/people?id=private");
    window.delay = 68;
    await fetch("/api/admin/customer", { method:"PATCH", body:"private" });
    window.failed = true;
    await fetch("/api/admin/not-found");
    await fetch("/unprotected");
  });
  assert.deepEqual(await timings(), { load:1250, page:[123], read:Array.from({length:40}, (_,i) => i+4), write:[68] });
  assert.equal(await page.evaluate(() => sent.some(Boolean)), false);
  await page.evaluate(() => { window.dnt = true; });
  assert.equal(await timings(), null);
  await page.evaluate(() => { window.dnt = false; window.gpc = true; });
  assert.equal(await page.evaluate(() => SC.tabTimings(true)), null);
  await page.evaluate(() => { window.gpc = false; SC.tabTimings(false); });
  assert.equal(await timings(), false);
  await page.evaluate(async () => {
    window.optIn = true;
    await SC.ensureSession({force:true});
  });
  assert.equal(await timings(), false, "an explicit stop survives the next staff check");
});

test("Reliability uses disjoint p95 windows and separates this tab's warnings from service alerts", {timeout:45_000}, async t => {
  const { admin, openLocalBrowser, startEditorFixture } = await import("./editor-integration-fixture.mjs");
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:320,height:760}, true);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(admin + "/#reliability");
  const control = label => page.getByRole("button", {name:label, exact:true});
  await control("Start timing").click();
  await control("Stop and clear timings").waitFor();
  const warnings = await page.locator(".rel-stats").innerText();
  await page.evaluate(() => {
    let now = performance.now();
    const original = performance.now;
    try {
      performance.now = () => now;
      for (let i = 0; i < 40; i++) {
        const done = SC.pageTimer();
        now += i < 20 ? 100 : i === 39 ? 2500 : 180;
        done();
      }
    } finally { performance.now = original; }
  });
  await control("Run checks").click();
  await page.getByText("p95 180 ms").click();
  await page.getByText("Over 10% slower than the previous 20.").waitFor();
  await page.getByText(/Previous 20 at p95 100 ms/).waitFor();
  assert.equal(await page.locator(".rel-stats").innerText(), warnings);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await control("Stop and clear timings").click();
  await control("Start timing").waitFor();
  assert.equal(await page.evaluate(() => SC.tabTimings()), false);
  await context.close();
});
