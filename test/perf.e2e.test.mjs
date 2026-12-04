// What an open page costs: files linked by fingerprint (kept by the browser for a year, so opening the page again
// fetches none of them), and an idle diary asking nothing while its live line is open (it's told of changes), or
// only the one-number change check when it isn't. Periodic identity verification protects private data in both modes.
// Run with `npm run test:e2e` (needs Playwright).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

let srv, browser, ADMIN;
before(async () => {
  srv = await startServer();
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
  await fetch(srv.base + "/api/db/set", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "settings/main", data: { units: [], opening: [{ id: "o1", t: "Hands washed" }], closing: [], weekly: [], closedDays: [], info: {}, startDate: "2020-01-01", startSet: true } }) });
  await fetch(srv.base + "/api/db/set", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "maintenance/m1", data: { title: "Door", status: "open", priority: "soon", reportedBy: "web:Will Owner", reportedAt: 1, at: 1, log: [] } }) });
});
after(async () => { await browser?.close(); await srv?.stop(); });

test("opening the diary again fetches no scripts or styles; an idle diary only asks the change check", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const [name, value] = ADMIN.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  const seen = [];
  page.on("request", (r) => seen.push(new URL(r.url()).pathname));
  await page.goto(srv.base + "/");
  await page.locator("#openList label", { hasText: "Hands washed" }).waitFor();
  // A second visit: the page itself and data, but no .js or .css from the network (transferSize 0: the browser's cache).
  await page.goto(srv.base + "/");
  await page.locator("#openList label", { hasText: "Hands washed" }).waitFor();
  const fromNet = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => /\.(js|css)(\?|$)/.test(e.name) && e.transferSize > 0).map((e) => e.name + " " + e.transferSize));
  assert.deepEqual(fromNet, [], "scripts and styles come from the browser's cache");
  // An idle live diary needs no operational polls or lookups. The privacy guard still verifies identity every
  // 15 seconds; whether that tick falls in this 12-second observation depends on page-startup time.
  await page.waitForFunction(() => window.SC && SC.live().open(), null, { timeout: 10000 });
  await page.waitForTimeout(1500);
  seen.length = 0;
  await page.waitForTimeout(12000);
  const api = seen.filter((p) => p.startsWith("/api/"));
  assert.deepEqual(api.filter(path => path !== "/api/auth/me"), [], "an idle live diary makes no operational requests");
  assert.ok(api.length <= 1, "at most one scheduled identity verification in twelve idle seconds: " + api.join(", "));
  // The change-counter endpoint is busy, but an actual write still arrives through the socket.
  let limitedReads = 0;
  const releaseCheck = Promise.withResolvers();
  await page.route("**/api/changes", async route => {
    limitedReads++;
    await releaseCheck.promise;
    return route.fulfill({ status: 503, headers: { "Retry-After": "60" }, json: {} });
  });
  const checking = page.waitForRequest(r => new URL(r.url()).pathname === "/api/changes");
  const limited = page.waitForResponse(r => new URL(r.url()).pathname === "/api/changes" && r.status() === 503);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await checking;
  const t0 = Date.now();
  await fetch(srv.base + "/api/db/update", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "settings/main", patch: { opening: [{ id: "o1", t: "Hands washed" }, { id: "o2", t: "Fridges checked" }] } }) });
  try {
    await page.locator("#openList label", { hasText: "Fridges checked" }).waitFor({ timeout: 10000 });
  } finally { releaseCheck.resolve(); }
  assert.ok(Date.now() - t0 < 4000, `arrived in ${Date.now() - t0} ms`);
  await limited;
  await fetch(srv.base + "/api/db/update", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "settings/main", patch: { opening: [{ id: "o1", t: "Hands washed" }, { id: "o2", t: "Fridge temperature recorded" }] } }) });
  await page.getByText("Fridge temperature recorded", { exact: true }).waitFor({ timeout: 10000 });
  assert.equal(limitedReads, 1, "a pushed revision fetches the affected subscriptions directly");
  // Without the live line (say it's blocked, or the server is restarting), a page asks every few seconds as before,
  // and still gets changes.
  const ctx2 = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  await ctx2.addCookies([{ name, value, url: srv.base }]);
  await ctx2.routeWebSocket(/\/api\/live$/, (ws) => ws.close());
  const p2 = await ctx2.newPage();
  const seen2 = [];
  p2.on("request", (r) => seen2.push(new URL(r.url()).pathname));
  await p2.goto(srv.base + "/");
  await p2.locator("#openList label", { hasText: "Hands washed" }).waitFor();
  seen2.length = 0;
  await p2.waitForTimeout(7000);
  assert.ok(seen2.some((x) => x === "/api/changes" || x === "/api/db/poll"), "polling: " + seen2.join(", "));
  await fetch(srv.base + "/api/db/update", { method: "POST", headers: { "content-type": "application/json", cookie: ADMIN }, body: JSON.stringify({ path: "settings/main", patch: { opening: [{ id: "o1", t: "Hands washed" }, { id: "o3", t: "Floors swept" }] } }) });
  await p2.locator("#openList label", { hasText: "Floors swept" }).waitFor({ timeout: 15000 });
  await ctx2.close();
  await ctx.close();
});

test("change watchers share slow reads, respect Retry-After and release a closed subscription", async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.clock.install({ time: new Date("2026-12-04T10:00:00Z") });
  await page.route("**/poll-test", route => route.fulfill({ contentType: "text/html", body: "<!DOCTYPE html><title>Polling</title>" }));
  await page.goto(srv.base + "/poll-test");
  await page.clock.pauseAt(new Date("2026-12-04T10:01:00Z"));
  await page.evaluate(() => {
    window.polls = [];
    window.fetch = (url, { signal }) => new Promise((resolve, reject) => {
      if (url !== "/api/changes") throw new Error("Unexpected request: " + url);
      polls.push({ resolve, signal });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    window.WebSocket = class {
      constructor() { window.socket = this; }
      open() { this.onopen(); }
      push(docs) { this.onmessage({ data: JSON.stringify({ docs, accounts: 0, rota: 0 }) }); }
      close() { this.closed = true; this.onclose(); }
      send() {}
    };
  });
  await page.addScriptTag({ path: fileURLToPath(new URL("../public/shared/core.js", import.meta.url)) });
  await page.evaluate(() => {
    window.observed = [[], []];
    window.stopWatching = observed.map(log => SC.watchChanges(1000, c => { log.push(c.docs); return c.docs; }, () => true, () => {}, true));
    socket.open();
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    polls[0].resolve(new Response(new ReadableStream({ start(controller) { window.body = controller; } })));
  });
  await page.clock.runFor(4000);
  assert.equal(await page.evaluate(() => polls.length), 1, "startup, two watchers, timer and wake share even a slow body");
  await page.evaluate(() => {
    socket.push(4); socket.push(5);
    body.enqueue(new TextEncoder().encode('{"docs":3,"accounts":0,"rota":0}')); body.close();
  });
  assert.deepEqual(await page.evaluate(() => observed), [[4, 5], [4, 5]], "a late HTTP revision cannot undo a pushed revision");

  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  for (const [status, headers, wait] of [
    [503, { "Retry-After": "4" }, 4000],
    [429, { Date: "Thu, 01 Jan 2026 00:00:00 GMT", "Retry-After": "Thu, 01 Jan 2026 00:00:06 GMT" }, 6000],
    [503, { "Retry-After": "invalid" }, 5000],
    [429, {}, 5000],
  ]) {
    const count = await page.evaluate(([status, headers]) => {
      polls.at(-1).resolve(new Response(null, { status, headers }));
      return polls.length;
    }, [status, headers]);
    await page.evaluate(() => {
      socket.close(); window.dispatchEvent(new Event("online")); socket.open();
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.runFor(wait - 1);
    assert.equal(await page.evaluate(() => polls.length), count, `${status} pauses even on reconnect`);
    await page.clock.runFor(1);
    assert.equal(await page.evaluate(() => polls.length), count + 1, "one request resumes at the next eligible tick");
  }
  await page.evaluate(() => { stopWatching[0](); socket.push(6); });
  assert.deepEqual(await page.evaluate(() => observed), [[4, 5], [4, 5, 6]], "the remaining watcher still receives pushes");
  const count = await page.evaluate(() => {
    stopWatching[1](); stopWatching[1]();
    window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange"));
    return polls.length;
  });
  await page.clock.runFor(65000);
  assert.deepEqual(await page.evaluate(() => [polls.length, polls.at(-1).signal.aborted, socket.closed]), [count, true, true]);
});
