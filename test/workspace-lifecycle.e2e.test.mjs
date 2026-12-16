// Real browser with deterministic tab timing, plus an isolated local Worker for Admin.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SETUP_CODE, startServer } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const core = fileURLToPath(new URL("../public/shared/core.js", import.meta.url));
let browser;
before(async () => { browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}); });
after(async () => { await browser?.close(); });

async function tab(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("http://work.test/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><main>Private</main>" }));
  await page.goto("http://work.test/");
  const time = Date.UTC(2026, 11, 16);
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 1000);
  await page.evaluate(() => {
    window.proofs = 0;
    window.channels = [];
    window.WebSocket = class {
      constructor() { channels.push(this); }
      send() {}
      push(docs) { this.onmessage({ data: JSON.stringify({ docs, accounts: 0, rota: 0 }) }); }
      close() { this.closed = true; this.onclose(); }
    };
    window.fetch = async (url, init) => {
      if (url === "/api/changes") return Response.json({ docs: 0, accounts: 0, rota: 0 });
      const headers = new Headers(init?.headers);
      const grant = headers.has("x-sc-order-access") ? window.orderAccess : undefined;
      if (headers.has("x-sc-session-check")) {
        proofs++;
        if (window.holdProof) await holdProof.promise;
      }
      return Response.json({ user: { id: "one", role: "staff" } }, {
        headers: grant ? { "x-sc-order-access": grant } : {},
      });
    };
  });
  await page.addScriptTag({ path: core });
  await page.evaluate(() => { SC.recheckOnPageshow(); return SC.startSession(); });
  return page;
}

test("suspension conceals a non-Admin workspace until a proof started on return", async t => {
  const page = await tab(t);
  await page.evaluate(async () => {
    const privateReply = await fetch("/api/db/poll");
    window.holdProof = Promise.withResolvers();
    window.check = SC.ensureSession({ force: true });
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.released = false;
    privateReply.clone().json().then(() => { released = true; });
    holdProof.resolve();
  });
  await page.clock.runFor(45000);
  assert.equal(await page.locator("main").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => [proofs, released]), [2, false]);
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.clock.runFor(1);
  assert.deepEqual(await page.evaluate(async () => [await check, proofs, released]), [true, 3, true]);
  assert.equal(await page.locator("main").isVisible(), true);
});

test("fresh verification resets the tab heartbeat", async t => {
  const page = await tab(t);
  await page.clock.runFor(12000);
  assert.equal(await page.evaluate(() => SC.ensureSession({ force: true })), true);
  await page.clock.runFor(14999);
  assert.equal(await page.evaluate(() => proofs), 2);
  await page.clock.runFor(1);
  assert.equal(await page.evaluate(() => proofs), 3);
});

test("only a current order desk proof can update its grant", async t => {
  const page = await tab(t);
  await page.evaluate(async () => {
    window.access = [];
    addEventListener("sc:order-access", event => access.push(event.detail));
    window.orderAccess = "1";
    await SC.ensureSession({ force: true });
    history.pushState(null, "", "/orders");
    await SC.ensureSession({ force: true });
    window.holdProof = Promise.withResolvers();
    window.pending = SC.ensureSession({ force: true });
    dispatchEvent(new Event("blur"));
    window.orderAccess = "0";
    holdProof.resolve();
  });
  assert.deepEqual(await page.evaluate(() => access), [true]);
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await page.clock.runFor(1);
  assert.deepEqual(await page.evaluate(async () => { await pending; return access; }), [true, false]);
});

test("live bursts schedule one redraw, retain the newest revision during work and cancel on disposal", async t => {
  const page = await tab(t);
  await page.evaluate(() => {
    window.drawn = [];
    window.gate = Promise.withResolvers();
    window.dispose = SC.watchChanges(15000, c => c.docs, () => true, async key => {
      drawn.push(key);
      await gate.promise;
    });
    for (let i = 1; i <= 100; i++) channels[0].push(i);
  });
  await page.clock.runFor(200);
  assert.deepEqual(await page.evaluate(() => drawn), [100]);
  await page.evaluate(() => { channels[0].push(101); channels[0].push(102); });
  await page.clock.runFor(500);
  assert.deepEqual(await page.evaluate(() => drawn), [100]);
  await page.evaluate(() => gate.resolve());
  await page.clock.runFor(200);
  assert.deepEqual(await page.evaluate(() => drawn), [100, 102]);
  await page.evaluate(() => { channels[0].push(103); dispose(); });
  await page.clock.runFor(500);
  assert.deepEqual(await page.evaluate(() => [drawn, channels[0].closed]), [[100, 102], true]);
});

test("a live refresh waits for an action begun during the redraw delay and replays the newest change once", async t => {
  const page = await tab(t);
  await page.evaluate(() => {
    window.drawn = [];
    window.actionPending = false;
    window.dispose = SC.watchChanges(15000, c => c.docs, () => !actionPending, key => drawn.push(key));
    channels[0].push(11);
    window.actionPending = true;
  });
  await page.clock.runFor(200);
  await page.evaluate(() => channels[0].push(12));
  await page.clock.runFor(200);
  assert.deepEqual(await page.evaluate(() => drawn), []);
  await page.evaluate(() => {
    window.actionPending = false;
    document.dispatchEvent(new Event("focusout"));
    document.dispatchEvent(new Event("close"));
  });
  await page.clock.runFor(500);
  assert.deepEqual(await page.evaluate(() => drawn), [12]);
  await page.evaluate(() => dispose());
});

test("persisted pages close their socket and resume a single live subscription", async t => {
  const page = await tab(t);
  await page.evaluate(() => {
    window.frames = [];
    SC.live(change => frames.push(change.docs));
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    channels[0].push(1);
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    channels[1].push(2);
  });
  assert.deepEqual(await page.evaluate(() => [channels.length, channels[0].closed, frames]), [2, true, [2]]);
});

test("Admin reuses an Overview only when its server tag is current and drops it on a tab switch", { timeout: 60000 }, async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const page = await browser.newPage();
  t.after(() => page.close());
  const setup = await page.request.post(server.base + "/api/auth/setup", {
    data: { name: "Test Owner", username: "owner", password: "admin-pass-123", code: SETUP_CODE },
  });
  assert.equal(setup.status(), 200);
  const ready = page.locator('#main[aria-busy="false"] .admin-overview');
  const overview = () => page.waitForResponse(reply => new URL(reply.url()).pathname === "/api/admin/overview");
  const [first] = await Promise.all([overview(), page.goto(server.base + "/admin#overview")]);
  await ready.waitFor();
  const tag = first.headers().etag;
  assert.ok(tag);
  const refresh = async () => {
    const [response] = await Promise.all([overview(), page.locator("#ov-refresh").click()]);
    await ready.waitFor();
    assert.equal(await page.locator("#ov-refresh-error").textContent(), "");
    return response;
  };
  const second = await refresh();
  assert.equal(second.request().headers()["if-none-match"], tag);
  assert.equal(second.status(), 304);
  await page.evaluate(() => { dispatchEvent(new Event("blur")); dispatchEvent(new Event("focus")); });
  await page.locator("html:not([data-sc-session-locked])").waitFor();
  const fresh = await refresh();
  assert.equal(fresh.request().headers()["if-none-match"], undefined);
  assert.equal(fresh.status(), 200);
});
