import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { build } from "esbuild";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const offlineName = "strangers-platform-lab-authority";
const compatibilityDate = "2026-10-01";
const classes = { LIVE: "LiveHub", CONSUMER_EDITOR: "ConsumerEditorStore", QUICKBOOKS_RECEIPTS: "QuickBooksReceiptAlarm" };
const privateIngress = { workers_dev: false, preview_urls: false, routes: [] };
const json = value => JSON.stringify(value, null, 2) + "\n";
const run = promisify(execFile);

async function contracts() {
  const { outputFiles } = await build({
    entryPoints: [resolve(root, "src/platform/routes.ts")], bundle: true, write: false,
    format: "esm", platform: "node", target: "node22",
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
}

function fronts(authority, { serviceEntrypoints, surfaceServices }, { prefix = `${authority.name}-edge`, metricsDataset } = {}) {
  return Object.fromEntries(Object.entries(surfaceServices).map(([surface, services]) => [surface, {
    ...privateIngress,
    name: `${prefix}-${surface}`,
    main: resolve(root, `src/platform/${surface}.ts`),
    compatibility_date: authority.compatibility_date,
    ...(authority.account_id && { account_id: authority.account_id }),
    services: services.map(binding => ({ binding, service: authority.name, entrypoint: serviceEntrypoints[binding] })),
    ...(metricsDataset && { analytics_engine_datasets: [{ binding: "FRONT_METRICS", dataset: metricsDataset }] }),
  }]));
}

function requiredHostVars(hosts) {
  return { ROTA_HOST: hosts.rota, ADMIN_HOST: hosts.admin, PREVIEW_HOST: hosts.trade, LEGACY_PREVIEW_HOST: hosts.consumer, COOKIE_DOMAIN: hosts.staff };
}

async function requireAssets(assetsDir) {
  if (!(await stat(assetsDir)).isDirectory()) throw new Error("Assets must be a complete public assets directory.");
}

async function writeConfigs(outDir, configs) {
  await mkdir(outDir, { recursive: true });
  const localPath = path => "./" + relative(outDir, path);
  await Promise.all(Object.entries(configs).map(([name, config]) => writeFile(resolve(outDir, `${name}.json`), json({
    ...config,
    main: localPath(config.main),
    ...(config.assets && { assets: { ...config.assets, directory: localPath(config.assets.directory) } }),
  }))));
}

export async function writePlatformConfigs(outDir, assetsDir = resolve(root, "public"), hostSessions = false) {
  const definitions = await contracts();
  await requireAssets(assetsDir);
  const authority = {
    ...privateIngress,
    name: offlineName,
    main: resolve(root, "src/platform/offline-authority.ts"),
    compatibility_date: compatibilityDate,
    assets: { directory: assetsDir, binding: "ASSETS", run_worker_first: true },
    d1_databases: [{ binding: "DB", database_name: "strangers-platform-lab-db", database_id: "00000000-0000-4000-8000-000000000001" }],
    kv_namespaces: [{ binding: "FILES", id: "00000000000000000000000000000001" }],
    durable_objects: { bindings: Object.entries(classes).map(([name, class_name]) => ({ name, class_name })) },
    migrations: [{ tag: "lab-v1", new_sqlite_classes: Object.values(classes) }],
    vars: { ...requiredHostVars(definitions.surfaceHosts), ...(hostSessions && { STAFF_HOST_SESSIONS: "1" }) },
  };
  const workers = { ...fronts(authority, definitions, { prefix: "strangers-platform-lab" }), authority };
  await writeConfigs(outDir, workers);
  return Object.keys(workers);
}

function verifyAuthority(config, hosts) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(config.name ?? "") || !/^[a-f0-9]{32}$/i.test(config.account_id ?? "")) {
    throw new Error("Supply the existing authority Worker name and an explicit Cloudflare account_id.");
  }
  const database = config.d1_databases?.find(binding => binding.binding === "DB");
  const files = config.kv_namespaces?.find(binding => binding.binding === "FILES");
  if (!database?.database_name || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(database.database_id ?? "") || !/^[a-f0-9]{32}$/i.test(files?.id ?? "")) {
    throw new Error("Supply explicit IDs for the authority's provisioned DB and FILES bindings.");
  }
  for (const [name, className] of Object.entries(classes)) {
    const binding = config.durable_objects?.bindings?.find(entry => entry.name === name);
    if (binding?.class_name !== className || binding.script_name || binding.environment || !config.migrations?.some(migration => migration.new_sqlite_classes?.includes(className))) {
      throw new Error(`Preserve ${name}, its local class ${className} and the class's SQLite migration history.`);
    }
  }
  for (const [name, value] of Object.entries(requiredHostVars(hosts))) {
    if (config.vars?.[name] !== value) throw new Error(`Set ${name}=${value} in the authority config.`);
  }
}

async function packageWorkers(configDir, bundleDir, names) {
  const results = await Promise.allSettled(names.map(name => run(process.execPath, [
    resolve(root, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run",
    "--config", resolve(configDir, `${name}.json`), "--outdir", resolve(bundleDir, name),
  ], { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } })));
  const failed = names.filter((_, i) => results[i].status === "rejected");
  if (failed.length) throw new Error(`Wrangler dry-run packaging failed for: ${failed.join(", ")}. ${results.find(result => result.status === "rejected").reason.message}`);
  for (const name of names) console.log(`Wrangler dry-run passed for ${name}`);
}

export async function writePlatformTarget(outDir, sourceFile, assetsDir, packageTarget = false, metricsDataset) {
  if (metricsDataset !== undefined && (typeof metricsDataset !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(metricsDataset))) {
    throw new Error("Use an Analytics Engine dataset name with a leading letter and up to 63 more letters, digits or underscores.");
  }
  const definitions = await contracts();
  const { config, error } = ts.parseConfigFileTextToJson(sourceFile, await readFile(sourceFile, "utf8"));
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  verifyAuthority(config, definitions.surfaceHosts);
  assetsDir ??= resolve(dirname(sourceFile), config.assets?.directory ?? "public");
  await requireAssets(assetsDir);
  // Use an effective root config. Environment overlays, preview settings and
  // custom build hooks could otherwise change the identity of the package.
  const { $schema, env, previews, build: customBuild, route, ...reviewed } = config;
  const authority = {
    ...reviewed, ...privateIngress,
    main: resolve(root, "src/platform/authority.ts"),
    assets: { ...config.assets, directory: assetsDir, binding: "ASSETS", run_worker_first: true },
  };
  const workers = { ...fronts(authority, definitions, { metricsDataset }), authority };
  await mkdir(outDir, { recursive: true });
  await writeFile(resolve(outDir, "target-plan.json"), json({
    purpose: "Local packaging and review. This file is not a Wrangler configuration.",
    hosts: { ...definitions.surfaceHosts, "staff-www": `www.${definitions.surfaceHosts.staff}`, "trade-www": `www.${definitions.surfaceHosts.trade}` },
    workers,
  }));
  if (!packageTarget) return;

  const scratch = await mkdtemp(join(tmpdir(), "strangers-platform-package-"));
  try {
    await writeConfigs(scratch, workers);
    await packageWorkers(scratch, resolve(outDir, "bundles"), Object.keys(workers));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    "out-dir": { type: "string" }, "assets-dir": { type: "string" }, "host-sessions": { type: "boolean" },
    "package-lab": { type: "boolean" }, "target-config": { type: "string" }, "package-target": { type: "boolean" },
    "metrics-dataset": { type: "string" },
  } });
  const target = values["target-config"];
  const lab = values["package-lab"];
  if ((!values["out-dir"] && !lab) || ((values["package-target"] || values["metrics-dataset"] !== undefined) && !target) || (target && (lab || values["host-sessions"]))) {
    throw new Error("Usage: node scripts/platform-worker-configs.mjs [--out-dir <directory>] [--assets-dir <directory>] [--host-sessions] [--package-lab | --target-config <reviewed-wrangler-config> [--package-target] [--metrics-dataset <dataset>]]");
  }
  const outDir = values["out-dir"] && resolve(values["out-dir"]);
  const assetsDir = values["assets-dir"] && resolve(values["assets-dir"]);
  if (target) {
    await writePlatformTarget(outDir, resolve(target), assetsDir, values["package-target"], values["metrics-dataset"]);
    console.log(`Wrote the platform target plan${values["package-target"] ? " and dry-run bundles" : ""} to ${outDir}`);
  } else if (lab) {
    const directory = outDir ?? await mkdtemp(join(tmpdir(), "strangers-platform-lab-"));
    try {
      const configDir = join(directory, "config");
      const names = await writePlatformConfigs(configDir, assetsDir, values["host-sessions"]);
      await packageWorkers(configDir, join(directory, "bundles"), names);
      if (outDir) console.log(`Wrote the offline Worker configurations and dry-run bundles to ${outDir}`);
    } finally {
      if (!outDir) await rm(directory, { recursive: true, force: true });
    }
  } else {
    await writePlatformConfigs(outDir, assetsDir, values["host-sessions"]);
    console.log(`Wrote six offline Worker configurations to ${outDir}`);
  }
}
