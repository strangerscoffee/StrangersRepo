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
