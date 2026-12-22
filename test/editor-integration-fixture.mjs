import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, Response as WorkerResponse } from "miniflare";
import { ROOT, SETUP_CODE } from "./harness.mjs";
import { products } from "../public/consumer-preview/assets/products.js";

export const admin = "https://admin.staffstrangerscoffee.com";
export const retail = "https://preview.staffstrangerscoffee.com";
export const wholesale = "https://strangerscoffee.trade";
const diary = "https://staffstrangerscoffee.com";
export const editorPath = "/api/admin/consumer/editor";
const plain = value => ({ type: "text", value });

// All three production hostnames are dispatched inside one temporary Worker, so
// they share the editor binding. No request reaches the deployed sites.
// The picture check (scripts/pictures/site.mjs) runs another copy of the project from root, with its own build
// options for a fixed clock and its own stand-in for outside services.
export async function startEditorFixture({ retailWorker, root = ROOT, assetsDirectory = root + "/public", bindings = {}, setupAdmin = true, buildOptions = {}, outbound } = {}) {
  const { outputFiles: [bundle] } = await build({
    absWorkingDir: root, entryPoints: ["src/index.ts"], bundle: true, write: false,
    format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], ...buildOptions,
  });
  const name = "consumer-editor-integration";
  const runtime = new Miniflare({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [{
      config: {
        name, compatibilityDate: "2026-10-01",
        manifest: { modulesRoot: root, mainModule: "editor-fixture.mjs", modules: { "editor-fixture.mjs": { type: "esm", contents: bundle.text } } },
        assets: { directory: assetsDirectory, runWorkerFirst: true, hasUserWorker: true },
        exports: {
          LiveHub: { type: "durable-object", storage: "sqlite" },
          ConsumerEditorStore: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          DB: { type: "d1", name: "editor-fixture-db" }, FILES: { type: "kv", id: "editor-fixture-files" },
          ASSETS: { type: "assets" }, LIVE: { type: "durable-object", worker: name, exportName: "LiveHub" },
          CONSUMER_EDITOR: { type: "durable-object", worker: name, exportName: "ConsumerEditorStore" },
          ADMIN_HOST: plain(new URL(admin).host), PREVIEW_HOST: plain(new URL(wholesale).host),
          LEGACY_PREVIEW_HOST: plain(new URL(retail).host), COOKIE_DOMAIN: plain(new URL(diary).host),
          SETUP_CODE: plain(SETUP_CODE), ...bindings,
        },
      },
      // Stub optional account and stock reads. Catch any attempt to place an
      // order or contact an integration in the editor preview.
      dev: { outboundService: retailWorker ? { type: "worker", worker: retailWorker.config.name } : { type: "fetcher", handler: outbound ?? (request => {
        if (new URL(request.url).pathname === "/consumer-bridge/catalogue" && request.method === "GET") {
          return WorkerResponse.json({ products: products.map(product => ({...product, available:true})) });
        }
        if (new URL(request.url).pathname === "/consumer-bridge/availability" && request.method === "GET") {
          return WorkerResponse.json({ unavailable: [] });
        }
        return WorkerResponse.json({ message: "Local fixture" }, {status: 503});
      }) } },
    }, ...(retailWorker ? [retailWorker] : [])],
  });
  const request = (origin, path, method = "GET", body, cookie, headers = {}) => runtime.dispatchFetch(origin + path, {
    method, redirect: "manual", headers: {
      ...(body === undefined ? {} : {"content-type": "application/json", origin}),
      ...(cookie ? {cookie} : {}), ...headers,
    }, ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  try {
    let cookie;
    if (setupAdmin) {
      const setup = await request(diary, "/api/auth/setup", "POST", {
        name: "Editor Reviewer", username: "editor.reviewer", password: "fixture-editor-password", code: SETUP_CODE,
      });
      cookie = setup.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value))?.split(";")[0];
      if (!setup.ok || !cookie) throw new Error("Could not create local reviewer: " + setup.status);
    }
    const contexts = new Set();
    const pending = new Set();
    let stopping = false, stopped;
    async function routeBrowser(context, handler) {
      if (stopping) throw new Error("The local browser fixture is closing.");
      contexts.add(context);
      let closed = false;
      context.once("close", () => { closed = true; contexts.delete(context); });
      await context.route("**/*", async route => {
        if (stopping || closed) {
          await route.abort("aborted").catch(() => {});
          return;
        }
        const task = handler(route);
        pending.add(task);
        try { await task; }
        catch (error) {
          // Playwright can close a context before its last intercepted request
          // settles. A Worker error in an active browser must still fail the test.
          if (!closed) throw error;
        } finally { pending.delete(task); }
      });
    }
    function stop() {
      if (stopped) return stopped;
      stopping = true;
      stopped = (async () => {
        try {
          // Keep the local-only route installed throughout shutdown. Reading the
          // response body and delivering it also require a live Miniflare instance.
          await Promise.allSettled([...pending]);
          await Promise.all([...contexts].map(context => context.close()));
        } finally { await runtime.dispose(); }
      })();
      return stopped;
    }
    return { runtime, request, cookie, routeBrowser, stop };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

export async function openLocalBrowser(fixture, browser, viewport, signedIn = false, {hasTouch = false, isMobile = false} = {}) {
  const context = await browser.newContext({viewport, hasTouch, isMobile, serviceWorkers: "block"});
  if (signedIn) {
    const [name, value] = fixture.cookie.split("=");
    await context.addCookies([{name, value, url: admin, httpOnly: true, secure: true, sameSite: "Lax"}]);
  }
  await context.routeWebSocket("**/*", route => route.close());
  await fixture.routeBrowser(context, async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== retail && !(signedIn && url.origin === admin)) return route.abort("blockedbyclient");
    const response = await fixture.runtime.dispatchFetch(url.href, {
      method: req.method(), headers: await req.allHeaders(),
      ...(req.postDataBuffer() ? {body: req.postDataBuffer()} : {}), redirect: "manual",
    });
    const headers = Object.fromEntries(response.headers);
    delete headers["content-length"];
    delete headers["content-encoding"];
    await route.fulfill({status: response.status, headers, body: Buffer.from(await response.arrayBuffer())});
  });
  return context;
}

// Hold the hashchange after its paired popstate, then deliver it on a later frame.
export async function holdHashChange(page, destination) {
  await page.evaluate(hash => {
    const previous = location.hash;
    function hold(event) {
      if (new URL(event.oldURL).hash !== previous || new URL(event.newURL).hash !== hash) return;
      event.stopImmediatePropagation();
      window.removeEventListener("hashchange", hold, true);
      window.heldHashChange = { oldURL: event.oldURL, newURL: event.newURL };
    }
    window.addEventListener("hashchange", hold, true);
  }, destination);
  return async () => {
    await page.waitForFunction(() => window.heldHashChange);
    await page.evaluate(() => {
      const change = window.heldHashChange;
      delete window.heldHashChange;
      window.dispatchEvent(new HashChangeEvent("hashchange", change));
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  };
}

// Hit the visible container through the scaled iframe without clicking an editable child.
export async function clickBackground(page, container, {touch = false} = {}) {
  await container.scrollIntoViewIfNeeded();
  const point = await container.evaluate(node => {
    const doc = node.ownerDocument, frame = doc.defaultView.frameElement;
    const rect = node.getBoundingClientRect(), bounds = frame.getBoundingClientRect();
    const scaleX = bounds.width/frame.offsetWidth, scaleY = bounds.height/frame.offsetHeight;
    const maxX = Math.min(rect.right,frame.clientWidth) - 2, maxY = Math.min(rect.bottom,frame.clientHeight) - 2;
    for (let y = Math.max(rect.top,0)+2; y < maxY; y += 6) {
      for (let x = Math.max(rect.left,0)+2; x < maxX; x += 6) {
        const hostX = bounds.left+x*scaleX, hostY = bounds.top+y*scaleY;
        if (doc.elementFromPoint(x,y)?.closest('[data-consumer-editable]') === node &&
            frame.ownerDocument.elementFromPoint(hostX,hostY) === frame) return {x:hostX,y:hostY};
      }
    }
    return null;
  });
  assert.ok(point,'the rendered container has clickable background');
  if (touch) await page.touchscreen.tap(point.x,point.y);
  else await page.mouse.click(point.x,point.y);
}
