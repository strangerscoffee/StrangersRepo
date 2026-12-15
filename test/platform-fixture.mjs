import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { writePlatformConfigs } from "../scripts/platform-worker-configs.mjs";

export const setupCode = "platform-lab-setup-code";
export const staff = "https://staffstrangerscoffee.com";
export const admin = "https://admin.staffstrangerscoffee.com";
export const rota = "https://rota.staffstrangerscoffee.com";
export const trade = "https://strangerscoffee.trade";
export const consumer = "https://preview.staffstrangerscoffee.com";
export const origins = { staff, admin, rota, trade, consumer };

export async function startPlatform(t, { hostSessions = false, metricsSurface } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "strangers-platform-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writePlatformConfigs(directory, undefined, hostSessions);
  const entries = await readdir(directory);
  assert.deepEqual(entries, ["admin.json", "authority.json", "consumer.json", "rota.json", "staff.json", "trade.json"]);
  const configs = Object.fromEntries(await Promise.all(entries.map(async file => [
    basename(file, ".json"), JSON.parse(await readFile(join(directory, file), "utf8")),
  ])));
  const external = [];
  const workers = await Promise.all(Object.entries(configs).map(async ([surface, config]) => {
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
    assert.equal(config.triggers, undefined);
    const { outputFiles } = await build({ entryPoints: [resolve(directory, config.main)], bundle: true, write: false,
      format: "esm", platform: "browser", external: ["cloudflare:*"], target: "es2022" });
    const worker = {
      config: {
        name: config.name,
        compatibilityDate: config.compatibility_date,
        manifest: { modulesRoot: directory, mainModule: "worker.mjs", modules: {
          "worker.mjs": { type: "esm", contents: outputFiles[0].text },
        } },
      },
      dev: { outboundService: { type: "fetcher", handler(request) {
        external.push(new URL(request.url).hostname);
        throw new Error("Unexpected external request from isolated platform fixture.");
      } } },
    };
    if (surface !== "authority") {
      for (const binding of ["assets", "durable_objects", "d1_databases", "kv_namespaces", "vars", "queues", "analytics_engine_datasets"]) assert.equal(config[binding], undefined);
      worker.config.env = Object.fromEntries(config.services.map(service => [
        service.binding, { type: "worker", worker: service.service, exportName: service.entrypoint },
      ]));
      if (surface === metricsSurface) worker.config.env.FRONT_METRICS = { type: "analytics-engine-dataset", name: "platform_fixture" };
      return worker;
    }
    const entrypoints = new Set(Object.values(configs).flatMap(entry => (entry.services ?? []).map(service => service.entrypoint)));
    Object.assign(worker.config, {
      assets: { directory: resolve(directory, config.assets.directory), hasUserWorker: true, runWorkerFirst: true },
      exports: {
        ...Object.fromEntries([...entrypoints].map(name => [name, { type: "worker" }])),
        ...Object.fromEntries(config.durable_objects.bindings.map(binding => [binding.class_name, { type: "durable-object", storage: "sqlite" }])),
      },
      env: {
        ASSETS: { type: "assets" },
        ...Object.fromEntries(config.d1_databases.map(db => [db.binding, { type: "d1", name: db.database_name, id: db.database_id }])),
        ...Object.fromEntries(config.kv_namespaces.map(kv => [kv.binding, { type: "kv", id: kv.id }])),
        ...Object.fromEntries(config.durable_objects.bindings.map(binding => [binding.name, { type: "durable-object", worker: config.name, exportName: binding.class_name }])),
        ...Object.fromEntries(Object.entries({ ...config.vars, SETUP_CODE: setupCode }).map(([key, value]) => [key, { type: "text", value }])),
      },
    });
    return worker;
  }));
  // Miniflare's Node service proxy reserves Origin. Dispatch real browser
  // headers through a fixture-only ingress which selects the test's target.
  const probe = { config: {
    name: "fixture-ingress", compatibilityDate: configs.authority.compatibility_date,
    manifest: { modulesRoot: directory, mainModule: "fixture.mjs", modules: { "fixture.mjs": { type: "esm", contents: `
      export default { fetch(request, env) {
        const forwarded = new Request(request, { redirect: "manual" });
        const target = forwarded.headers.get("x-fixture-target");
        forwarded.headers.delete("x-fixture-target");
        return env[target].fetch(forwarded);
      } };
    ` } } },
    env: {
      ...Object.fromEntries(Object.entries(configs).map(([name, config]) => [name, { type: "worker", worker: config.name }])),
      ...Object.fromEntries(configs.admin.services.map(service => [`bound-${service.binding}`, { type: "worker", worker: service.service, exportName: service.entrypoint }])),
    },
  } };
  const runtime = new Miniflare({ workers: [probe, ...workers], cf: false, telemetry: { enabled: false } });
  t.after(() => runtime.dispose());
  const call = (surface, path, { method = "GET", cookie, body, origin = origins[surface], headers = {}, url = origins[surface] + path } = {}) => runtime.dispatchFetch(url, {
    method, redirect: "manual", headers: { ...(origin && { origin }), "x-fixture-target": surface, ...(cookie && { cookie }), ...(body && { "content-type": "application/json" }), ...headers },
    ...(body && { body: JSON.stringify(body) }),
  });
  const expect = async (status, surface, path, options) => {
    const response = await call(surface, path, options);
    assert.equal(response.status, status, `${surface} ${path}: ${response.status === status ? "" : await response.text()}`);
    return response;
  };
  return { expect, call, external, runtime, configs };
}

export function session(response, name, domain) {
  const headers = response.headers.getSetCookie();
  const cookie = headers.find(value => value.startsWith(name + "=") && (domain ? value.includes(`Domain=${domain}`) : !value.includes("Domain=")) && !value.includes("Max-Age=0"));
  assert.ok(cookie, `${name} has its expected scope`);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  return cookie.split(";")[0];
}
