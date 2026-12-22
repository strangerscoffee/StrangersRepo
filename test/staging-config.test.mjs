// The staging site's settings (scripts/deploy-staging.mjs): nothing of the live site's in them, every refusal, and
// that only a staging build behaves as staging. Run with `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkStaging, readProduction, stagingConfig, stagingSecrets } from "../scripts/deploy-staging.mjs";
import { ROOT } from "./harness.mjs";
import { bundleWorker } from "./staging-fixture.mjs";

const production = await readProduction();
const make = (change = () => {}) => { const config = stagingConfig(production); change(config); return config; };
const refused = (message, change, env) => assert.throws(() => checkStaging(make(change), production, env), message);
const cli = (args, env = {}) => spawnSync(process.execPath, [ROOT + "/scripts/deploy-staging.mjs", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });

test("staging has its own Worker, addresses, database and files, and nothing of the live site's", () => {
  const config = checkStaging(make(), production, {});
  assert.equal(config.name, "strangers-staging");
  assert.deepEqual(config.d1_databases, [{ binding: "DB", database_name: "strangers-staging" }]);
  assert.deepEqual(config.kv_namespaces, [{ binding: "FILES" }]);
  assert.deepEqual(config.triggers, { crons: [] });
  assert.equal(config.workers_dev, false); assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes.map((r) => r.pattern), ["dev", "rota.dev", "admin.dev", "trade.dev", "shop.dev"].map((h) => h + ".staffstrangerscoffee.com"));
  for (const key of ["browser", "ai", "queues", "services", "send_email", "secrets_store_secrets", "tail_consumers", "r2_buckets", "build", "env"]) assert.equal(key in config, false, key);

  // No live variable's value, store or address appears anywhere, apart from the settings the two share on purpose.
  const text = JSON.stringify(config);
  for (const [name, value] of Object.entries(production.vars)) {
    if (name in config.vars) { if (name !== "WRITE_LIMIT_PER_15_MIN") assert.notEqual(config.vars[name], value, name); }
    else { assert.ok(!text.includes(name), name); if (String(value).length > 5) assert.ok(!text.includes(JSON.stringify(value)), name + "'s value"); }
  }
  for (const { pattern } of production.routes) assert.ok(!text.includes(`"${pattern}"`), pattern);
  for (const store of [...production.d1_databases, ...production.kv_namespaces]) for (const [key, value] of Object.entries(store)) if (/name|id$/.test(key)) assert.ok(!text.includes(value), value);
  assert.doesNotMatch(text, /whatsapp|quickbooks_client|royal|slack|zettle|@/i);
  // What must stay the same as live.
  for (const key of ["compatibility_date", "assets", "durable_objects", "migrations", "version_metadata", "observability"]) assert.deepEqual(config[key], production[key], key);
});

test("a new setting in the live config isn't carried into staging", () => {
  const next = { ...production, ai: { binding: "AI" }, browser: { binding: "BROWSER" }, queues: { producers: [{ queue: "live" }] }, services: [{ binding: "X", service: "live" }], vars: { ...production.vars, NEW_PROVIDER_ID: "123456789" } };
  assert.deepEqual(stagingConfig(next), stagingConfig(production));
});

test("it refuses anything that could touch the live site", () => {
  refused(/live Worker/, (c) => { c.name = production.name; });
  refused(/must be called strangers-staging/, (c) => { c.name = "something-else"; });
  for (const { pattern } of production.routes) refused(/live address/, (c) => { c.routes[2].pattern = pattern; });
  for (const pattern of ["example.com", "staging.staffstrangerscoffee.com", "xdev.staffstrangerscoffee.com", "dev.staffstrangerscoffee.com.example.com", "dev.staffstrangerscoffee.com/*", "*.dev.staffstrangerscoffee.com"]) refused(/not dev\.staffstrangerscoffee\.com or an address under it/, (c) => { c.routes[1].pattern = pattern; });
  refused(/plain custom domain/, (c) => { c.routes[1] = { pattern: "rota.dev.staffstrangerscoffee.com", zone_name: "staffstrangerscoffee.com" }; });
  refused(/no addresses/, (c) => { c.routes = []; });
  refused(/live database/, (c) => { c.d1_databases[0].database_name = production.d1_databases[0].database_name; });
  // Live ids aren't in wrangler.jsonc (Cloudflare provisions them), but would be refused if they were.
  const withIds = { ...production, d1_databases: [{ binding: "DB", database_name: "live", database_id: "live-db" }], kv_namespaces: [{ binding: "FILES", id: "live-kv" }] };
  assert.throws(() => checkStaging(make((c) => { c.d1_databases[0].database_id = "live-db"; }), withIds, {}), /live database/);
  assert.throws(() => checkStaging(make((c) => { c.kv_namespaces[0].id = "live-kv"; }), withIds, {}), /live file store/);
  refused(/another Worker/, (c) => { c.durable_objects.bindings[0].script_name = production.name; });
  refused(/another Worker/, (c) => { c.migrations.push({ tag: "x", transferred_classes: [{ from: "LiveHub", from_script: production.name, to: "LiveHub" }] }); });
  refused(/scheduled/, (c) => { c.triggers.crons.push("*/5 * * * *"); });
  refused(/workers\.dev/, (c) => { c.workers_dev = true; });
  refused(/staging switch/, (c) => { c.define = {}; });
  for (const key of ["ai", "browser", "queues", "services", "send_email"]) refused(new RegExp(`"${key}" doesn't belong`), (c) => { c[key] = {}; });
  refused(/variable WHATSAPP_PHONE_NUMBER_ID doesn't belong/, (c) => { c.vars.WHATSAPP_PHONE_NUMBER_ID = "1"; });
  refused(/variable RESEND_API_KEY doesn't belong/, (c) => { c.vars.RESEND_API_KEY = "re_made_up"; });
});

test("it refuses a build set up for the live site, and works on the staging branch", () => {
  const ci = { WORKERS_CI: "1", WORKERS_CI_BRANCH: "staging", WRANGLER_CI_OVERRIDE_NAME: "strangers-staging" };
  assert.doesNotThrow(() => checkStaging(make(), production, ci));
  refused(/main branch is the live site/, undefined, { ...ci, WORKERS_CI_BRANCH: "main" });
  refused(/which branch/, undefined, { ...ci, WORKERS_CI_BRANCH: "" });
  refused(/replace the live Worker/, undefined, { ...ci, WRANGLER_CI_OVERRIDE_NAME: production.name });
  refused(/must be called/, undefined, { ...ci, WRANGLER_CI_OVERRIDE_NAME: "another" });
  refused(/CLOUDFLARE_ENV/, undefined, { CLOUDFLARE_ENV: "production" });
  for (const name of ["RESEND_API_KEY", "QUICKBOOKS_CLIENT_ID", "SLACK_ORDERS_WEBHOOK_URL", "WHATSAPP_APP_ID", "ZETTLE_API_KEY", "WHOLESALE_ROYAL_MAIL_API_KEY", "STRANGERS_ENABLE_QUEUES", "STRANGERS_MANAGED_SCHEMA", "STRANGERS_D1_DATABASE_ID", "STRANGERS_ROYAL_MAIL_WORKER"]) {
    assert.throws(() => checkStaging(make(), production, { [name]: "secret-value" }), (e) => e.message.includes(name) && !e.message.includes("secret-value"), name);
  }
});

test("the command prints the config, and refuses other options and the main branch before building anything", () => {
  const printed = cli(["--print"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout), stagingConfig(production));
  for (const [args, env, message] of [[["--name", "x"], {}, /Use only --dry-run or --print/], [["--env=production"], {}, /Use only/], [[], { WORKERS_CI: "1", WORKERS_CI_BRANCH: "main" }, /main branch is the live site/]]) {
    const run = cli(args, env);
    assert.equal(run.status, 1); assert.match(run.stderr, message); assert.doesNotMatch(run.stderr, /\n\s+at /);
  }
});

test("a settings file Wrangler reads by itself can't rename the Worker after the checks", async (t) => {
  // The real script in a folder of its own, with a stand-in for Wrangler that says what it was given.
  const folder = await mkdtemp(join(tmpdir(), "strangers-staging-deploy-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "scripts")); await mkdir(join(folder, "node_modules/wrangler/bin"), { recursive: true });
  for (const file of ["scripts/deploy-staging.mjs", "wrangler.jsonc"]) await cp(join(ROOT, file), join(folder, file));
  await symlink(join(ROOT, "node_modules/typescript"), join(folder, "node_modules/typescript"));
  await writeFile(join(folder, "scripts/build-assets.mjs"), "");
  await writeFile(join(folder, "node_modules/wrangler/bin/wrangler.js"), 'console.log(process.env.WRANGLER_CI_OVERRIDE_NAME);');
  const run = (env = {}) => spawnSync(process.execPath, [join(folder, "scripts/deploy-staging.mjs"), "--dry-run"], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  // Named here, so no file Wrangler reads can name another.
  for (const env of [{}, { WORKERS_CI: "1", WORKERS_CI_BRANCH: "staging", WRANGLER_CI_OVERRIDE_NAME: "strangers-staging" }]) {
    const { status, stdout, stderr } = run(env);
    assert.equal(status, 0, stderr); assert.equal(stdout, "strangers-staging\n");
  }
  for (const [file, line] of [[".env", "WRANGLER_CI_OVERRIDE_NAME=strangers-kitchen-diary"], [".env.local", "export WRANGLER_CI_OVERRIDE_NAME = 'strangers-kitchen-diary'"], [".env.production", "A=1\nCLOUDFLARE_ENV=production"]]) {
    await writeFile(join(folder, file), line + "\n");
    const { status, stdout, stderr } = run();
    assert.equal(status, 1, file); assert.equal(stdout, ""); assert.match(stderr, new RegExp(`Remove (?:WRANGLER_CI_OVERRIDE_NAME|CLOUDFLARE_ENV) from ${file.replaceAll(".", "\\.")}\\.\n$`)); assert.doesNotMatch(stderr, /strangers-kitchen-diary/);
    await rm(join(folder, file));
  }
  await writeFile(join(folder, ".env"), "CLOUDFLARE_ACCOUNT_ID=made-up\n# WRANGLER_CI_OVERRIDE_NAME=x\n");
  assert.equal(run().status, 0, "anything else in one is fine");
});

test("the passcode and setup code reach Wrangler in a private file, and nowhere else", async (t) => {
  const passcode = "made-up-passcode-1", setup = "made-up-setup-code-".repeat(2);
  assert.equal(stagingSecrets({}), null, "the ones saved before stay");
  assert.deepEqual(stagingSecrets({ STAGING_PASSCODE: passcode + "\n", STAGING_SETUP_CODE: setup }), { STAGING_PASSCODE: passcode, SETUP_CODE: setup });
  for (const [env, message] of [[{ STAGING_PASSCODE: passcode }, /SETUP_CODE must be at least 32/], [{ STAGING_SETUP_CODE: setup }, /PASSCODE must be at least 12/], [{ STAGING_PASSCODE: "short", STAGING_SETUP_CODE: setup }, /at least 12/], [{ STAGING_PASSCODE: setup, STAGING_SETUP_CODE: setup }, /must be different/]]) {
    assert.throws(() => stagingSecrets(env), (e) => message.test(e.message) && !e.message.includes("made-up"));
  }

  // The real script, committed in a folder of its own, with stand-ins that say what they were given.
  const folder = await mkdtemp(join(tmpdir(), "strangers-staging-codes-")), temp = join(folder, "temp"), app = join(folder, "app");
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(temp); await mkdir(join(app, "scripts"), { recursive: true }); await mkdir(join(app, "node_modules/wrangler/bin"), { recursive: true });
  for (const file of ["scripts/deploy-staging.mjs", "wrangler.jsonc"]) await cp(join(ROOT, file), join(app, file));
  await symlink(join(ROOT, "node_modules/typescript"), join(app, "node_modules/typescript"));
  await writeFile(join(app, "scripts/build-assets.mjs"), 'console.log("assets " + Object.keys(process.env).filter(k => k.startsWith("STAGING_")).length);');
  await writeFile(join(app, "node_modules/wrangler/bin/wrangler.js"), `const fs = require("fs"), a = process.argv, i = a.indexOf("--secrets-file");
    console.log("env " + Object.keys(process.env).filter(k => k.startsWith("STAGING_")).length);
    if (i < 0) console.log("no codes");
    else { const f = a[i + 1]; console.log((fs.statSync(f).mode & 0o777).toString(8) + " " + (fs.statSync(require("path").dirname(f)).mode & 0o777).toString(8) + " " + Object.keys(JSON.parse(fs.readFileSync(f))).join()); }
    if (process.env.FAIL) process.exit(1);`);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: app });
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "x");
  const run = (args, env) => spawnSync(process.execPath, [join(app, "scripts/deploy-staging.mjs"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: temp, ...env } });
  const codes = { STAGING_PASSCODE: passcode, STAGING_SETUP_CODE: setup };
  for (const [args, env, status, output] of [
    [[], codes, 0, "assets 0\nenv 0\n600 700 STAGING_PASSCODE,SETUP_CODE\n"],
    [[], { ...codes, FAIL: "1" }, 1, "assets 0\nenv 0\n600 700 STAGING_PASSCODE,SETUP_CODE\n"],
    [[], {}, 0, "assets 0\nenv 0\nno codes\n"],
    [["--dry-run"], codes, 0, "assets 0\nenv 0\nno codes\n"],
  ]) {
    const done = run(args, env);
    assert.equal(done.status, status, done.stderr); assert.equal(done.stdout, output);
    assert.doesNotMatch(done.stderr, /made-up/); assert.deepEqual(await readdir(temp), [], "nothing left behind");
  }
});

test("the live config and its deploy command have no staging switch", async () => {
  assert.equal(production.define, undefined);
  for (const file of ["wrangler.jsonc", "scripts/deploy-production.mjs"]) assert.doesNotMatch(await readFile(ROOT + "/" + file, "utf8"), /STRANGERS_STAGING/, file);
  // One module reads it.
  assert.equal(execFileSync("grep", ["-rl", "STRANGERS_STAGING", "src", "public"], { cwd: ROOT, encoding: "utf8" }).trim(), "src/staging.ts");
});

test("neither build can open a socket or send mail through Cloudflare, and the live one holds no staging address", async () => {
  const [live, staging] = await Promise.all([bundleWorker(undefined), bundleWorker(make().define)]);
  for (const build of [live, staging]) {
    const outside = new Set(Object.values(build.metafile.outputs).flatMap((o) => o.imports).filter((i) => i.external).map((i) => i.path));
    assert.deepEqual([...outside], ["cloudflare:workers"]);
  }
  assert.match(live.outputFiles[0].text, /STAGING = typeof STRANGERS_STAGING !== "undefined"/, "decided by the build");
});
