// The staging build of the site (src/staging.ts) in a local Workers runtime, from the config that would be deployed.
import { createHash, randomBytes } from "node:crypto";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { ROOT } from "./harness.mjs";
import { readProduction, stagingConfig } from "../scripts/deploy-staging.mjs";

export const makeKey = () => randomBytes(24).toString("base64url");
export const sha256 = (key) => createHash("sha256").update(key).digest("hex");
export const KEY = makeKey();
export const origins = {
  diary: "https://dev.staffstrangerscoffee.com", rota: "https://rota.dev.staffstrangerscoffee.com", admin: "https://admin.dev.staffstrangerscoffee.com",
  wholesale: "https://trade.dev.staffstrangerscoffee.com", shop: "https://shop.dev.staffstrangerscoffee.com",
};

export const bundleWorker = (define) => build({
  absWorkingDir: ROOT, entryPoints: ["src/index.ts"], bundle: true, write: false, metafile: true, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], define,
});

const text = (value) => ({ type: "text", value });

export const LINK = `${origins.diary}/staging/open#${KEY}`;

/** `vars` stand in for Worker secrets as well. `assets` is the folder of site files. */
export async function startStaging({ vars = {}, https = false, assets = ROOT + "/public" } = {}) {
  const config = stagingConfig(await readProduction(), sha256(KEY));
  const { outputFiles: [bundle] } = await bundleWorker(config.define);
  const outside = [], logs = [];
  const options = (hash) => ({
    host: "127.0.0.1", port: 0, https, cf: false, telemetry: { enabled: false },
    handleStructuredLogs: (entry) => { logs.push(String(entry.message)); },
    workers: [{
      config: {
        name: config.name, compatibilityDate: config.compatibility_date,
        manifest: { modulesRoot: ROOT, mainModule: "staging-fixture.mjs", modules: { "staging-fixture.mjs": { type: "esm", contents: bundle.text } } },
        assets: { directory: assets, runWorkerFirst: true, hasUserWorker: true },
        exports: Object.fromEntries(config.durable_objects.bindings.map((b) => [b.class_name, { type: "durable-object", storage: "sqlite" }])),
        env: {
          ASSETS: { type: "assets" }, DB: { type: "d1", name: config.d1_databases[0].database_name }, FILES: { type: "kv", id: "staging-files" },
          ...Object.fromEntries(config.durable_objects.bindings.map((b) => [b.name, { type: "durable-object", worker: config.name, exportName: b.class_name }])),
          ...Object.fromEntries(Object.entries({ ...config.vars, STAGING_LINK_SHA256: hash, ...vars }).filter(([, v]) => v !== null).map(([k, v]) => [k, text(v)])),
        },
      },
      // Anything that gets past the guard lands here instead of the internet, and fails the tests.
      dev: { outboundService: { type: "fetcher", handler(request) { outside.push(new URL(request.url).host); throw new Error("Staging reached outside."); } } },
    }],
  });
  const runtime = new Miniflare(options(sha256(KEY)));
  await runtime.ready;

  let door = "";
  const fetchAt = (url, { cookie = door, headers = {}, ...init } = {}) =>
    runtime.dispatchFetch(url, { redirect: "manual", ...init, headers: { ...(cookie ? { cookie } : {}), ...headers } });
  const enter = (link, { origin = origins.diary, next = "/", headers = {} } = {}) => fetchAt(origin + "/staging/door", {
    method: "POST", cookie: "", headers: { origin, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ link, next }).toString(),
  });
  const json = async (method, url, body, cookie = door, headers = {}) => {
    const response = await fetchAt(url, { method, cookie, headers: { origin: new URL(url).origin, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text(); let data; try { data = JSON.parse(raw); } catch { /* not JSON */ }
    return { response, status: response.status, data, raw };
  };
  return {
    runtime, outside, logs, fetchAt, enter, json,
    get door() { return door; },
    async open() { const r = await enter(KEY); door = pair(r, "dev_staging_door"); return door; },
    /** `null` leaves it out. */
    async setLinkHash(hash) { await runtime.setOptions(options(hash)); },
    db: () => runtime.getD1Database("DB"),
    stop: () => runtime.dispose(),
  };
}

/** One cookie a response sets (not one it clears), as name=value. */
export function pair(response, name) {
  return response.headers.getSetCookie().filter((c) => c.startsWith(name + "=") && !/max-age=0/i.test(c)).pop()?.split(";")[0];
}
