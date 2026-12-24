// The staging build of the site (src/staging.ts) in a local Workers runtime, from the config that would be deployed.
import { pbkdf2Sync, randomBytes, randomInt } from "node:crypto";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { ROOT } from "./harness.mjs";
import { readProduction, stagingConfig } from "../scripts/deploy-staging.mjs";

/** A login like the ones scripts/staging-login.mjs makes. `kept` is what staging-login.json would hold. */
export function makeLogin() {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789", salt = randomBytes(16).toString("hex");
  const password = Array.from({ length: 3 }, () => Array.from({ length: 5 }, () => letters[randomInt(letters.length)]).join("")).join("-");
  return { password, kept: { salt, hash: "p10000:" + pbkdf2Sync(password, salt, 10000, 32, "sha256").toString("hex") } };
}
export const LOGIN = makeLogin(), PASSWORD = LOGIN.password;
export const ORIGIN = "https://dev.staffstrangerscoffee.com";
/** The six addresses, as the owner asked for them. */
export const places = {
  diary: ORIGIN + "/", orders: ORIGIN + "/orders", rota: ORIGIN + "/rota/", admin: ORIGIN + "/admin", wholesale: ORIGIN + "/wholesale/", shop: ORIGIN + "/shop/",
};

export const bundleWorker = (define) => build({
  absWorkingDir: ROOT, entryPoints: ["src/index.ts"], bundle: true, write: false, metafile: true, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], define,
});

const text = (value) => ({ type: "text", value });

/** `vars` stand in for Worker secrets as well. `assets` is the folder of site files. */
export async function startStaging({ vars = {}, https = false, assets = ROOT + "/public" } = {}) {
  const config = stagingConfig(await readProduction(), LOGIN.kept);
  const { outputFiles: [bundle] } = await bundleWorker(config.define);
  const outside = [], logs = [];
  const options = ({ salt, hash }) => ({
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
          ...Object.fromEntries(Object.entries({ ...config.vars, STAGING_LOGIN_SALT: salt, STAGING_LOGIN_HASH: hash, ...vars }).filter(([, v]) => v != null).map(([k, v]) => [k, text(v)])),
        },
      },
      // Anything that gets past the guard lands here instead of the internet, and fails the tests.
      dev: { outboundService: { type: "fetcher", handler(request) { outside.push(new URL(request.url).host); throw new Error("Staging reached outside."); } } },
    }],
  });
  const runtime = new Miniflare(options(LOGIN.kept));
  await runtime.ready;

  let door = "", admin = "";
  const fetchAt = (url, { cookie = door, headers = {}, ...init } = {}) =>
    runtime.dispatchFetch(url, { redirect: "manual", ...init, headers: { ...(cookie ? { cookie } : {}), ...headers } });
  const enter = (password, { username = "strangers", origin = ORIGIN, next = "/", headers = {} } = {}) => fetchAt(origin + "/staging/door", {
    method: "POST", cookie: "", headers: { origin, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ username, password, next }).toString(),
  });
  const json = async (method, url, body, cookie = door, headers = {}) => {
    const response = await fetchAt(url, { method, cookie, headers: { origin: new URL(url).origin, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text(); let data; try { data = JSON.parse(raw); } catch { /* not JSON */ }
    return { response, status: response.status, data, raw };
  };
  return {
    runtime, outside, logs, fetchAt, enter, json,
    get door() { return door; },
    /** Signs in at the door: `door` is its cookie by itself, and `admin` has staging's admin signed in as well. */
    async open() { const r = await enter(PASSWORD); door = pair(r, "dev_staging_door"); admin = door + "; " + pair(r, "dev_sfbb_session"); return door; },
    get admin() { return admin; },
    /** A salt or hash left out isn't set. */
    async setLogin(kept) { await runtime.setOptions(options(kept)); },
    db: () => runtime.getD1Database("DB"),
    stop: () => runtime.dispose(),
  };
}

/** One cookie a response sets (not one it clears), as name=value. */
export function pair(response, name) {
  return response.headers.getSetCookie().filter((c) => c.startsWith(name + "=") && !/max-age=0/i.test(c)).pop()?.split(";")[0];
}

/** What went wrong on a browser's pages: a script or console error, a file that didn't load, or anything asked for
 *  from an address other than staging's. */
export function watch(context) {
  const faults = [], files = ["stylesheet", "script", "image", "font", "media", "manifest"];
  const on = (request) => { try { return request.frame().url(); } catch { return "a closed page"; } };
  context.on("weberror", (error) => faults.push(`${error.page()?.url()} ${error.error().message}`));
  context.on("console", (message) => {
    // The browser's own line for a refused request: what matters of those is checked below.
    if (/^Failed to load resource/.test(message.text())) return;
    if (message.type() === "error" || /Content Security Policy/i.test(message.text())) faults.push(`${message.page()?.url()} ${message.text()}`);
  });
  context.on("request", (request) => { const { protocol, origin } = new URL(request.url()); if (/^http/.test(protocol) && origin !== ORIGIN) faults.push(`${on(request)} asked for ${request.url()}`); });
  // Not 503: that is a provider staging refuses to call (shop accounts, support enquiries), and the pages say so.
  context.on("response", (response) => { if (response.status() === 500 || response.status() >= 400 && files.includes(response.request().resourceType())) faults.push(`${on(response.request())} ${response.status()} ${response.url()}`); });
  context.on("requestfailed", (request) => { if (request.failure()?.errorText !== "net::ERR_ABORTED") faults.push(`${on(request)} ${request.failure()?.errorText} ${request.url()}`); });
  return faults;
}
