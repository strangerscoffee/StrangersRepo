import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { chromium } = createRequire(import.meta.url)("playwright");
const tracker = "https://www.royalmail.com/track-your-item";
const trackingNumber = "AA123456789GB";
const trackingUrl = `${tracker}#/tracking-results/${trackingNumber}`;
const otherTrackingNumber = "AA987654321GB";
let browser;
let observeRoyalMailPublicPage;

before(async () => {
  const worker = await build({
    entryPoints: [fileURLToPath(new URL("../src/royalMailPublicPage.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
  });
  ({ observeRoyalMailPublicPage } = await import(`data:text/javascript;base64,${
    Buffer.from(worker.outputFiles[0].text).toString("base64")}`));
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => { await browser?.close(); });

function result(reference, status) {
  return `<section class="tracking-information">
    <h2 class="status-description">${status}</h2>
    <div class="tracking-details"><div class="tracking-detail">
      <span class="tracking-number-label">Tracking number:</span><span>${reference}</span>
    </div></div>
  </section>`;
}

function carrierDocument({ directResult = "", prefill = "", overlay = "", showFormRoute = false } = {}) {
  return `<!doctype html><html lang="en"><title>Track your item</title>
    <div id="rml_track_and_trace">
      <form class="track-and-trace-form">
        <label for="barcode-input">Your reference number*</label>
        <input id="barcode-input" type="text" value="${prefill}">
        <button id="submit" type="submit">Track your delivery</button>
      </form>
      ${directResult}
    </div>
    ${overlay}
    <script>
      window.fixtureActions = [];
      ${showFormRoute ? 'history.replaceState(null, "", "#/");' : ""}
      document.querySelector("#truste-consent-required")?.addEventListener("click", () => {
        window.fixtureActions.push(["decline"]);
        document.querySelector("#truste-consent-track").remove();
      });
      document.querySelector("form").addEventListener("submit", event => {
        event.preventDefault();
        const reference = document.querySelector("#barcode-input").value;
        window.fixtureActions.push(["submit", reference]);
        if (reference === ${JSON.stringify(trackingNumber)}) {
          history.replaceState(null, "", ${JSON.stringify(trackingUrl)});
          document.querySelector("#rml_track_and_trace").innerHTML = ${JSON.stringify(result(trackingNumber, "We've got it"))};
        }
      });
    </script></html>`;
}

async function observeFixture(t, body, { status = 200, headers = {} } = {}) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  await context.route("**/*", route => {
    if (route.request().url().split("#", 1)[0] !== tracker || !route.request().isNavigationRequest()) {
      return route.abort();
    }
    return route.fulfill({ status, headers, contentType: "text/html", body });
  });
  const calls = [];
  const observation = await observeRoyalMailPublicPage({
    quickAction() { calls.push("scrape"); throw new Error("Unexpected scrape fallback"); },
    async script(source, options) {
      calls.push(options.library);
      const run = new Function(`return (${source})`)();
      const view = await run({ page });
      return Response.json({ success: true, result: view }, { headers: { "cf-browser-session-id": "fixture-session" } });
    },
    async closeSession(id) { calls.push(id); },
  }, trackingNumber, { useFormScript: true });
  assert.deepEqual(calls, ["playwright", "fixture-session"]);
  return { observation, actions: await page.evaluate(() => window.fixtureActions) };
}

test("reads an exact delivered result without submitting the form", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({ directResult: result(trackingNumber, "Delivered") }));
  assert.deepEqual(observation, { kind: "observed", status: "delivered", laterCustody: true });
  assert.deepEqual(actions, []);
});

test("fills a blank carrier field and submits the recognised form once", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({ showFormRoute: true }));
  assert.deepEqual(observation, { kind: "observed", status: "in-transit", royalMailHasParcel: true });
  assert.deepEqual(actions, [["submit", trackingNumber]]);
});

test("declines the visible optional-cookie overlay and submits the prefilled form once", async t => {
  const overlay = `<div id="truste-consent-track" style="position:fixed;inset:0;background:white">
    <div id="truste-consent-content">Optional cookies</div>
    <button id="truste-consent-required" type="button">Decline all</button>
  </div>`;
  const { observation, actions } = await observeFixture(t, carrierDocument({ prefill: trackingNumber, overlay, showFormRoute: true }));
  assert.deepEqual(observation, { kind: "observed", status: "in-transit", royalMailHasParcel: true });
  assert.deepEqual(actions, [["decline"], ["submit", trackingNumber]]);
});

test("rejects a result for another parcel without submitting the form", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({ directResult: result(otherTrackingNumber, "Delivered") }));
  assert.deepEqual(observation, { kind: "unavailable", reason: "reference-mismatch" });
  assert.deepEqual(actions, []);
});

test("leaves a visible CAPTCHA untouched", async t => {
  const overlay = '<iframe title="CAPTCHA" width="280" height="110"></iframe>';
  const { observation, actions } = await observeFixture(t, carrierDocument({ overlay, showFormRoute: true }));
  assert.deepEqual(observation, { kind: "blocked", source: "carrier" });
  assert.deepEqual(actions, []);
});

test("honours a carrier rate limit before touching the form", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({ showFormRoute: true }), {
    status: 429,
    headers: { "retry-after": "275" },
  });
  assert.deepEqual(observation, { kind: "rate-limited", source: "carrier", retryAfterMs: 275_000 });
  assert.deepEqual(actions, []);
});
