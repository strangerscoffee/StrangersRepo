// The staging build of the site (src/staging.ts) in a local Workers runtime, from the config that would be deployed.
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { ROOT, SETUP_CODE } from "./harness.mjs";
import { readProduction, stagingConfig } from "../scripts/deploy-staging.mjs";

export const PASSCODE = "made-up-staging-passcode";
export const origins = {
  diary: "https://dev.staffstrangerscoffee.com", rota: "https://rota.dev.staffstrangerscoffee.com", admin: "https://admin.dev.staffstrangerscoffee.com",
  wholesale: "https://trade.dev.staffstrangerscoffee.com", shop: "https://shop.dev.staffstrangerscoffee.com",
};

export const bundleWorker = (define) => build({
  absWorkingDir: ROOT, entryPoints: ["src/index.ts"], bundle: true, write: false, metafile: true, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], define,
});

const text = (value) => ({ type: "text", value });

/** `vars` stand in for Worker secrets as well. `passcode: null` leaves STAGING_PASSCODE out. */
export async function startStaging({ passcode = PASSCODE, vars = {}, https = false } = {}) {
  const config = stagingConfig(await readProduction());
  const { outputFiles: [bundle] } = await bundleWorker(config.define);
  const outside = [], logs = [];
  const options = (code) => ({
    host: "127.0.0.1", port: 0, https, cf: false, telemetry: { enabled: false },
    handleStructuredLogs: (entry) => { logs.push(String(entry.message)); },
    workers: [{
      config: {
        name: config.name, compatibilityDate: config.compatibility_date,
        manifest: { modulesRoot: ROOT, mainModule: "staging-fixture.mjs", modules: { "staging-fixture.mjs": { type: "esm", contents: bundle.text } } },
        assets: { directory: ROOT + "/public", runWorkerFirst: true, hasUserWorker: true },
        exports: Object.fromEntries(config.durable_objects.bindings.map((b) => [b.class_name, { type: "durable-object", storage: "sqlite" }])),
        env: {
          ASSETS: { type: "assets" }, DB: { type: "d1", name: config.d1_databases[0].database_name }, FILES: { type: "kv", id: "staging-files" },
          ...Object.fromEntries(config.durable_objects.bindings.map((b) => [b.name, { type: "durable-object", worker: config.name, exportName: b.class_name }])),
          ...Object.fromEntries(Object.entries({ ...config.vars, SETUP_CODE, ...(code === null ? {} : { STAGING_PASSCODE: code }), ...vars }).map(([k, v]) => [k, text(v)])),
        },
      },
      // Anything that gets past the guard lands here instead of the internet, and fails the tests.
      dev: { outboundService: { type: "fetcher", handler(request) { outside.push(new URL(request.url).host); throw new Error("Staging reached outside."); } } },
    }],
  });
  const runtime = new Miniflare(options(passcode));
  await runtime.ready;

  let door = "";
  const fetchAt = (url, { cookie = door, headers = {}, ...init } = {}) =>
    runtime.dispatchFetch(url, { redirect: "manual", ...init, headers: { ...(cookie ? { cookie } : {}), ...headers } });
  const enter = (code, { origin = origins.diary, next = "/", headers = {} } = {}) => fetchAt(origin + "/staging/door", {
    method: "POST", cookie: "", headers: { origin, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ passcode: code, next }).toString(),
  });
  const json = async (method, url, body, cookie = door, headers = {}) => {
    const response = await fetchAt(url, { method, cookie, headers: { origin: new URL(url).origin, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text(); let data; try { data = JSON.parse(raw); } catch { /* not JSON */ }
    return { response, status: response.status, data, raw };
  };
  return {
    runtime, outside, logs, fetchAt, enter, json,
    get door() { return door; },
    async open() { const r = await enter(passcode); door = pair(r, "dev_staging_door"); return door; },
    async setPasscode(code) { await runtime.setOptions(options(code)); },
    db: () => runtime.getD1Database("DB"),
    stop: () => runtime.dispose(),
  };
}

/** One cookie a response sets (not one it clears), as name=value. */
export function pair(response, name) {
  return response.headers.getSetCookie().filter((c) => c.startsWith(name + "=") && !/max-age=0/i.test(c)).pop()?.split(";")[0];
}
