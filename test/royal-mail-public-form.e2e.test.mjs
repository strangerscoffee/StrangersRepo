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
const cookieScriptUrl = "https://consent.example.invalid/cookies.js";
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

const optionalCookies = `<div id="truste-consent-track" style="position:fixed;inset:0;background:white">
  <div id="truste-consent-content">Optional cookies</div>
  <button id="truste-consent-required" type="button">Decline all</button>
</div>`;

function carrierDocument({ directResult = "", prefill = "", overlay = "", showFormRoute = false,
  disabled = false, prepare = "", renderDelay = 0, resultStatus = "We've got it", reload = false } = {}) {
  return `<!doctype html><html lang="en"><title>Track your item</title>
    <div id="rml_track_and_trace">
      <form class="track-and-trace-form">
        <label for="barcode-input">Your reference number*</label>
        <input id="barcode-input" type="text" value="${prefill}">
        <button id="submit" type="submit" ${disabled ? "disabled" : ""}>Track your delivery</button>
      </form>
      ${directResult}
    </div>
    ${overlay}
    <script>
      window.fixtureActions = [];
      ${showFormRoute ? 'history.replaceState(null, "", "#/");' : ""}
      document.addEventListener("click", event => {
        if (event.target.id === "truste-consent-required") {
          window.fixtureActions.push(["decline"]);
          document.querySelector("#truste-consent-track").remove();
        }
      });
      ${prepare}
      document.querySelector("form").addEventListener("submit", event => {
        event.preventDefault();
        const reference = document.querySelector("#barcode-input").value;
        window.fixtureActions.push(["submit", reference]);
        if (reference === ${JSON.stringify(trackingNumber)}) {
          history.replaceState(null, "", ${JSON.stringify(trackingUrl)});
          ${reload ? `sessionStorage.setItem("fixtureActions", JSON.stringify(window.fixtureActions));
          window.location.reload();
          return;` : ""}
          setTimeout(() => {
            document.querySelector("#rml_track_and_trace").innerHTML = ${JSON.stringify(result(trackingNumber, resultStatus))};
          }, ${renderDelay});
        }
      });
    </script></html>`;
}

async function observeFixture(t, body, { status = 200, headers = {}, cookieScript = "", reloadDocument = "" } = {}) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  let navigations = 0;
  await context.route("**/*", async route => {
    if (cookieScript && route.request().url() === cookieScriptUrl) {
      return route.fulfill({ contentType: "application/javascript", body: cookieScript });
    }
    if (route.request().url().split("#", 1)[0] !== tracker || !route.request().isNavigationRequest()) {
      return route.abort();
    }
    if (++navigations > 1 && reloadDocument) {
      await new Promise(resolve => setTimeout(resolve, 2100));
      return route.fulfill({ status, headers, contentType: "text/html", body: reloadDocument });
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
  return { observation, actions: await page.evaluate(() => window.fixtureActions ?? JSON.parse(sessionStorage.getItem("fixtureActions"))), navigations };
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
  const { observation, actions } = await observeFixture(t, carrierDocument({ prefill: trackingNumber, overlay: optionalCookies, showFormRoute: true }));
  assert.deepEqual(observation, { kind: "observed", status: "in-transit", royalMailHasParcel: true });
  assert.deepEqual(actions, [["decline"], ["submit", trackingNumber]]);
});

test("handles optional cookies that appear after the tracking form becomes usable", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({
    showFormRoute: true,
    prepare: `document.querySelector("#barcode-input").addEventListener("input", () => {
      const submit = document.querySelector("#submit");
      submit.style.pointerEvents = "none";
      const script = document.createElement("script");
      script.src = ${JSON.stringify(cookieScriptUrl)};
      script.addEventListener("load", () => { submit.style.pointerEvents = ""; });
      document.head.append(script);
    }, { once: true });`,
  }), { cookieScript: `
    document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(optionalCookies)});
    const decline = document.querySelector("#truste-consent-required");
    decline.disabled = true;
    setTimeout(() => { decline.disabled = false; }, 400);
  ` });
  assert.deepEqual(observation, { kind: "observed", status: "in-transit", royalMailHasParcel: true });
  assert.deepEqual(actions, [["decline"], ["submit", trackingNumber]]);
});

test("fills an editable reference while the submit button is disabled and waits for validation", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({
    showFormRoute: true,
    disabled: true,
    prepare: `document.querySelector("#barcode-input").addEventListener("input", event => {
      if (event.target.value === ${JSON.stringify(trackingNumber)}) {
        setTimeout(() => { document.querySelector("#submit").disabled = false; }, 400);
      }
    });`,
  }));
  assert.deepEqual(observation, { kind: "observed", status: "in-transit", royalMailHasParcel: true });
  assert.deepEqual(actions, [["submit", trackingNumber]]);
});

test("waits for the result after the carrier has entered the result route without resubmitting", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({ showFormRoute: true, renderDelay: 10_000 }));
  assert.deepEqual(observation, { kind: "observed", status: "in-transit", royalMailHasParcel: true });
  assert.deepEqual(actions, [["submit", trackingNumber]]);
});

test("reads a slow full navigation after submission without sending a second request", async t => {
  const document = `<!doctype html><html lang="en"><title>Track your item</title>
    <div id="rml_track_and_trace">${result(trackingNumber, "Delivered")}</div></html>`;
  const { observation, actions, navigations } = await observeFixture(t, carrierDocument({ showFormRoute: true, reload: true }), {
    reloadDocument: document,
  });
  assert.deepEqual(observation, { kind: "observed", status: "delivered", laterCustody: true });
  assert.deepEqual(actions, [["submit", trackingNumber]]);
  assert.equal(navigations, 2);
});

test("leaves an unfamiliar final status unconfirmed without resubmitting", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({ showFormRoute: true, resultStatus: "Tracking status pending" }));
  assert.deepEqual(observation, { kind: "unavailable", source: "parcel", reason: "status-unreadable" });
  assert.deepEqual(actions, [["submit", trackingNumber]]);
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

test("stops before submitting if verification appears after the reference is entered", async t => {
  const { observation, actions } = await observeFixture(t, carrierDocument({
    showFormRoute: true,
    prepare: `document.querySelector("#barcode-input").addEventListener("input", () => {
      document.body.insertAdjacentHTML("beforeend", '<iframe title="CAPTCHA" width="280" height="110"></iframe>');
    });`,
  }));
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
