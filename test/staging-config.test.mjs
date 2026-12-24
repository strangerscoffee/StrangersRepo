// The staging site's settings (scripts/deploy-staging.mjs): nothing of the live site's in them, every refusal, and
// that only a staging build behaves as staging. Run with `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRun, checkStaging, cleanEnvironment, readLogin, readProduction, STAGING_BRANCH, stagingConfig, waitForStaging } from "../scripts/deploy-staging.mjs";
import { ROOT } from "./harness.mjs";
import { bundleWorker, LOGIN, ORIGIN, pair, PASSWORD, startStaging } from "./staging-fixture.mjs";

const production = await readProduction();
const HOST = new URL(ORIGIN).hostname;
const make = (change = () => {}) => { const config = stagingConfig(production, LOGIN.kept); change(config); return config; };
const refused = (message, change, env) => assert.throws(() => checkStaging(make(change), production, env), message);
const cli = (args, env = {}) => spawnSync(process.execPath, [ROOT + "/scripts/deploy-staging.mjs", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });

const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=work", ...args], { stdio: "ignore" });
/** The scripts and settings in a folder of their own, with stand-ins for Wrangler and the asset build that note what
 *  they were given in seen.jsonl. */
async function copy(t) {
  const folder = await mkdtemp(join(tmpdir(), "strangers-staging-deploy-")), app = join(folder, "app");
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(app, "scripts"), { recursive: true }); await mkdir(join(app, "node_modules/wrangler/bin"), { recursive: true });
  for (const file of ["scripts/deploy-staging.mjs", "scripts/staging-login.mjs", "scripts/worker-branch-preview.mjs", "wrangler.jsonc"]) await cp(join(ROOT, file), join(app, file));
  await writeFile(join(app, "staging-login.json"), JSON.stringify(LOGIN.kept));
  await symlink(join(ROOT, "node_modules/typescript"), join(app, "node_modules/typescript"));
  const note = `const [, script, ...args] = process.argv, file = args[args.indexOf("--config") + 1];
    fs.appendFileSync("seen.jsonl", JSON.stringify({ script: script.split("/").pop(), args, env: process.env, tty: !!process.stdout.isTTY, ...(args.includes("--config") ? { config: JSON.parse(fs.readFileSync(file, "utf8")) } : {}) }) + "\\n");`;
  await writeFile(join(app, "scripts/build-assets.mjs"), 'import fs from "node:fs";' + note);
  await writeFile(join(app, "node_modules/wrangler/bin/wrangler.js"), 'const fs = require("node:fs");' + note + 'const config = JSON.parse(fs.readFileSync(file, "utf8"));console.log("Uploaded", process.env.CLOUDFLARE_API_TOKEN, config.vars.STAGING_LOGIN_SALT, config.vars.STAGING_LOGIN_HASH.slice(0, 35) + "...");');
  return { folder, app };
}
/** A module that answers for the Cloudflare account and for staging's address, and refuses every other request. */
const standIn = ({ api, sha }) => new URL("data:text/javascript," + encodeURIComponent(`
  const answers = ${JSON.stringify(api)}, account = "https://api.cloudflare.com/client/v4/accounts/${"0".repeat(32)}/";
  globalThis.fetch = async (url, options = {}) => {
    url = String(url);
    if (url === ${JSON.stringify(ORIGIN + "/")}) return new Response('<meta name="sc-release" content="${sha}"><form action="/staging/door"><input name="password">', { status: 401 });
    const path = url.slice(account.length);
    if (!url.startsWith(account) || (options.method ?? "GET") !== "GET" || !(path in answers)) throw new Error("Unexpected request: " + path);
    if (options.redirect !== "error" || options.headers.authorization !== "Bearer made-up-token-value") throw new Error("Unexpected credentials");
    let answer = answers[path];
    if (answer?.next) answer = answer.next.length > 1 ? answer.next.shift() : answer.next[0];
    if (answer?.result_info) return Response.json({ success: true, ...answer });
    return typeof answer === "number" ? Response.json({ success: false, errors: [{ code: 10000 }] }, { status: answer }) : Response.json({ success: true, result: answer });
  };`)).href;

test("staging has its own Worker, one address, its own database and files, and nothing of the live site's", () => {
  const config = checkStaging(make(), production, {});
  assert.equal(config.name, "strangers-staging");
  assert.deepEqual(config.d1_databases, [{ binding: "DB", database_name: "strangers-staging" }]);
  assert.deepEqual(config.kv_namespaces, [{ binding: "FILES" }]);
  assert.deepEqual(config.triggers, { crons: [] });
  assert.equal(config.workers_dev, false); assert.equal(config.preview_urls, false);
  assert.deepEqual(config.routes, [{ pattern: "dev.staffstrangerscoffee.com", custom_domain: true }]);
  // With none of these the site serves everything at one address. Live keeps all four.
  for (const name of ["ROTA_HOST", "ADMIN_HOST", "PREVIEW_HOST", "LEGACY_PREVIEW_HOST"]) { assert.equal(name in config.vars, false, name); assert.ok(production.vars[name], name); }
  assert.equal(config.vars.COOKIE_DOMAIN, "dev.staffstrangerscoffee.com");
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
  assert.deepEqual(stagingConfig(next, LOGIN.kept), stagingConfig(production, LOGIN.kept));
});

test("it refuses anything that could touch the live site", () => {
  refused(/live Worker/, (c) => { c.name = production.name; });
  refused(/must be called strangers-staging/, (c) => { c.name = "something-else"; });
  for (const { pattern } of production.routes) refused(/live address/, (c) => { c.routes[0].pattern = pattern; });
  for (const pattern of ["example.com", "staging.staffstrangerscoffee.com", "xdev.staffstrangerscoffee.com", "dev.staffstrangerscoffee.com.example.com", "dev.staffstrangerscoffee.com/*", "*.dev.staffstrangerscoffee.com", "rota.dev.staffstrangerscoffee.com", "shop.dev.staffstrangerscoffee.com"]) {
    refused(/not dev\.staffstrangerscoffee\.com\./, (c) => { c.routes[0].pattern = pattern; });
    refused(/must have one address/, (c) => { c.routes.push({ pattern, custom_domain: true }); });
  }
  refused(/plain custom domain/, (c) => { c.routes[0] = { pattern: "dev.staffstrangerscoffee.com", zone_name: "staffstrangerscoffee.com" }; });
  for (const routes of [[], undefined]) refused(/must have one address/, (c) => { c.routes = routes; });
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
  for (const name of ["ROTA_HOST", "ADMIN_HOST", "PREVIEW_HOST", "LEGACY_PREVIEW_HOST"]) refused(new RegExp(`variable ${name} doesn't belong`), (c) => { c.vars[name] = "rota.dev.staffstrangerscoffee.com"; });
  refused(/variable RESEND_API_KEY doesn't belong/, (c) => { c.vars.RESEND_API_KEY = "re_made_up"; });
});

test("it refuses a build set up for the live site or on another branch, and works on staging's own", () => {
  const ci = { WORKERS_CI: "1", WORKERS_CI_BRANCH: STAGING_BRANCH, WRANGLER_CI_OVERRIDE_NAME: "strangers-staging" };
  assert.doesNotThrow(() => checkStaging(make(), production, ci));
  refused(/main branch is the live site/, undefined, { ...ci, WORKERS_CI_BRANCH: "main" });
  refused(/Only claude\/dazzling-gauss-7jzj6o updates staging/, undefined, { ...ci, WORKERS_CI_BRANCH: "staging" });
  refused(/which branch/, undefined, { ...ci, WORKERS_CI_BRANCH: "" });
  refused(/replace the live Worker/, undefined, { ...ci, WRANGLER_CI_OVERRIDE_NAME: production.name });
  refused(/must be called/, undefined, { ...ci, WRANGLER_CI_OVERRIDE_NAME: "another" });
  refused(/CLOUDFLARE_ENV/, undefined, { CLOUDFLARE_ENV: "production" });
  for (const name of ["RESEND_API_KEY", "QUICKBOOKS_CLIENT_ID", "SLACK_ORDERS_WEBHOOK_URL", "WHATSAPP_APP_ID", "ZETTLE_API_KEY", "WHOLESALE_ROYAL_MAIL_API_KEY", "STRANGERS_ENABLE_QUEUES", "STRANGERS_MANAGED_SCHEMA", "STRANGERS_D1_DATABASE_ID", "STRANGERS_ROYAL_MAIL_WORKER"]) {
    assert.throws(() => checkStaging(make(), production, { [name]: "secret-value" }), (e) => e.message.includes(name) && !e.message.includes("secret-value"), name);
  }
});

test("the command prints the config, and refuses other options and the main branch before building anything", async () => {
  const printed = cli(["--print"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout), stagingConfig(production, await readLogin()));
  for (const [args, env, message] of [[["--name", "x"], {}, /Use only --dry-run or --print/], [["--env=production"], {}, /Use only/], [[], { WORKERS_CI: "1", WORKERS_CI_BRANCH: "main" }, /main branch is the live site/]]) {
    const run = cli(args, env);
    assert.equal(run.status, 1); assert.match(run.stderr, message); assert.doesNotMatch(run.stderr, /\n\s+at /);
  }
});

const hands = { PATH: process.env.PATH, HOME: process.env.HOME };
const run = (app, script, args = [], env = {}, answers) => spawnSync(process.execPath, [...(answers ? ["--import", standIn(answers)] : []), join(app, "scripts", script), ...args], { cwd: app, encoding: "utf8", timeout: 60_000, env: { ...hands, ...env } });
const seen = async (app) => (await readFile(join(app, "seen.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("a settings file Wrangler reads by itself can't change anything after the checks", async (t) => {
  const { app } = await copy(t), dry = (env) => run(app, "deploy-staging.mjs", ["--dry-run"], env);
  const first = dry(); assert.equal(first.status, 0, first.stderr);
  for (const [file, line] of [[".env", "WRANGLER_CI_OVERRIDE_NAME=strangers-kitchen-diary"], [".env.local", "export WRANGLER_CI_OVERRIDE_NAME = 'strangers-kitchen-diary'"], [".env.production", "A=1\nCLOUDFLARE_ENV=production"], [".env", "WRANGLER_CI_MATCH_TAG=abc"], [".env", "CLOUDFLARE_API_BASE_URL=https://example.com"]]) {
    await writeFile(join(app, file), line + "\n");
    const before = (await seen(app)).length, { status, stderr } = dry();
    assert.equal(status, 1, file); assert.match(stderr, new RegExp(`Remove (?:WRANGLER|CLOUDFLARE)_\\w+ from ${file.replaceAll(".", "\\.")}\\.\n$`)); assert.doesNotMatch(stderr, /strangers-kitchen-diary/);
    assert.equal((await seen(app)).length, before, "nothing was built");
    await rm(join(app, file));
  }
  await writeFile(join(app, ".env"), "CLOUDFLARE_ACCOUNT_ID=made-up\n# WRANGLER_CI_OVERRIDE_NAME=x\n");
  assert.equal(dry().status, 0, "anything else in one is fine by hand");
});

test("the login is the only new setting, and without a good one nothing is deployed", async (t) => {
  const { salt, hash } = LOGIN.kept;
  assert.deepEqual([make().vars.STAGING_LOGIN_SALT, make().vars.STAGING_LOGIN_HASH], [salt, hash]);
  const bad = [undefined, null, {}, { salt }, { hash }, { salt: salt + "0", hash }, { salt: "g" + salt.slice(1), hash }, { salt: salt + "\n", hash }, { salt: [salt], hash }, { salt, hash: hash.slice(7) }, { salt, hash: hash.replace("p10000", "p1") }, { salt, hash: hash + "0" }, { salt, hash: PASSWORD }];
  for (const login of bad) assert.throws(() => checkStaging(stagingConfig(production, login), production, {}), /staging-login\.json must hold/, JSON.stringify(login));
  const { app } = await copy(t);
  for (const text of [null, "", "{", "null", "[]", ...bad.slice(2, 4).map((login) => JSON.stringify(login))]) {
    if (text === null) await rm(join(app, "staging-login.json")); else await writeFile(join(app, "staging-login.json"), text);
    const { status, stdout, stderr } = run(app, "deploy-staging.mjs", ["--dry-run"]);
    assert.equal(status, 1, String(text)); assert.equal(stdout, ""); assert.match(stderr, /^Staging was not deployed\. staging-login\.json must hold/); assert.deepEqual(await seen(app), [], "nothing is built");
  }
  // The one in the repository is well formed.
  assert.doesNotThrow(() => checkStaging(stagingConfig(production, JSON.parse(readFileSync(ROOT + "/staging-login.json", "utf8"))), production, {}));
});

test("a new password is saved privately outside the repository, never shown, only its salt and hash are kept, and it signs in", async (t) => {
  const { folder, app } = await copy(t), file = join(folder, "login.txt"), kept = () => readFile(join(app, "staging-login.json"), "utf8");
  const make = (...args) => run(app, "staging-login.mjs", args);
  const before = await kept();
  await symlink(app, join(folder, "way-in")); await symlink(join(folder, "elsewhere"), join(folder, "pointer"));
  // Another copy of the repository: a clone has a .git folder, and a second worktree a .git file.
  git("init", join(folder, "clone")); git("-C", join(folder, "clone"), "commit", "--allow-empty", "-m", "x"); git("-C", join(folder, "clone"), "worktree", "add", join(folder, "worktree"));
  await mkdir(join(folder, "worktree/docs"));
  for (const [args, message] of [[[], /Give one path/], [["--help"], /Give one path/], [[file, "x"], /Give one path/], [["login.txt"], /outside the repository/], [[join(app, "docs", "..", "login.txt")], /outside the repository|doesn't exist/],
    [[join(app, "scripts", "login.txt")], /outside the repository/], [[join(folder, "way-in", "login.txt")], /outside the repository/], [[join(folder, "none", "login.txt")], /doesn't exist/],
    ...["clone", "clone/.git", "worktree", "worktree/docs"].map((inside) => [[join(folder, inside, "login.txt")], /outside the repository/]),
    [[join(folder, "pointer")], /already a file/]]) {
    const refused = make(...args);
    assert.equal(refused.status, 1, args.join()); assert.match(refused.stderr, message); assert.equal(refused.stdout, "");
    assert.equal(await kept(), before);
  }
  const made = make(file);
  assert.equal(made.status, 0, made.stderr);
  const [, password] = /^Username: strangers\nPassword: ((?:[a-hjkmnp-z2-9]{5}-){2}[a-hjkmnp-z2-9]{5})\n$/.exec(await readFile(file, "utf8"));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const said = made.stdout + made.stderr + await kept();
  assert.ok(!said.includes(password) && !said.includes(password.replaceAll("-", ""))); assert.ok(made.stdout.includes(file));
  const login = JSON.parse(await kept());
  assert.deepEqual(Object.keys(login), ["salt", "hash"]);
  assert.doesNotThrow(() => checkStaging(stagingConfig(production, login), production, {}));
  // The site's own password check agrees, on the closed page and on Staff Login.
  const site = await startStaging();
  try {
    await site.setLogin(login);
    const opened = await site.enter(password); assert.equal(opened.status, 303);
    const door = pair(opened, "dev_staging_door");
    assert.equal((await site.json("POST", ORIGIN + "/api/auth/login", { username: "strangers", password }, door)).status, 200);
    assert.equal((await site.enter(PASSWORD)).status, 401);
  } finally { await site.stop(); }

  const after = await kept(), again = make(file);
  assert.equal(again.status, 1); assert.match(again.stderr, /already a file/); assert.equal(await kept(), after); assert.ok((await readFile(file, "utf8")).includes(password));
  assert.equal(make(join(folder, "second.txt")).status, 0); assert.notEqual(await kept(), after);
});

/* ---------- the live project's branch build ---------- */

const ACCOUNT = "0".repeat(32), TOKEN = "made-up-token-value";
// The build as Cloudflare runs it: everything is set up for the live Worker.
const hostile = {
  WORKERS_CI: "1", WORKERS_CI_BRANCH: STAGING_BRANCH, CI: "true", CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN,
  WRANGLER_CI_OVERRIDE_NAME: "strangersrepo", WRANGLER_CI_MATCH_TAG: "1234567890abcdef1234567890abcdef", WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: "1", WRANGLER_OUTPUT_FILE_DIRECTORY: "/tmp/x", WRANGLER_API_ENVIRONMENT: "x",
  CLOUDFLARE_ENV: "production", CLOUDFLARE_API_KEY: "k", CLOUDFLARE_EMAIL: "e", CF_API_TOKEN: "t", NODE_OPTIONS: "", STRANGERS_D1_DATABASE_ID: "live-db", STRANGERS_PREVIEW_WORKER_NAME: "strangersrepo", SETUP_CODE: "s", RESEND_API_KEY: "r",
};
/** The Cloudflare account before staging exists: live has its addresses, and nothing else is there. */
const empty = {
  "workers/domains?enabled=true&hostname=staffstrangerscoffee.com": [{ enabled: true, hostname: "staffstrangerscoffee.com", service: "strangersrepo" }],
  ["workers/domains?hostname=" + HOST]: [],
  "workers/scripts/strangersrepo/settings": { bindings: [{ type: "d1", name: "DB", id: "LIVE-DB" }, { type: "kv_namespace", name: "FILES", namespace_id: "live-files" }] },
  "d1/database/strangers-staging": 404, "workers/scripts/strangers-staging/settings": 404, "storage/kv/namespaces?per_page=100": [{ id: "live-files", title: "strangersrepo-files" }],
};
/** And once it does. */
const there = {
  ...empty, ["workers/domains?hostname=" + HOST]: [{ enabled: true, hostname: HOST, service: "strangers-staging" }],
  "d1/database/strangers-staging": { uuid: "staging-db", name: "strangers-staging" },
  "workers/scripts/strangers-staging/settings": { bindings: [{ type: "d1", name: "DB", id: "staging-db" }, { type: "kv_namespace", name: "FILES", namespace_id: "staging-files" }] },
};
/** A repository on staging's branch, as the build checks it out. */
async function checkout(t) {
  const made = await copy(t);
  git("init", made.app); git("-C", made.app, "add", "scripts", "wrangler.jsonc", "staging-login.json"); git("-C", made.app, "commit", "-m", "x");
  const sha = execFileSync("git", ["-C", made.app, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { ...made, sha, build: (answers, env = {}, args = []) => run(made.app, "worker-branch-preview.mjs", args, { ...hostile, WORKERS_CI_COMMIT_SHA: sha, ...env }, { api: answers, sha }) };
}

test("a push to staging's branch deploys strangers-staging and nothing else, however the live project's build is set up", async (t) => {
  const { app, sha, build } = await checkout(t);
  for (const answers of [empty, there]) {
    await rm(join(app, "seen.jsonl"), { force: true });
    const { status, stdout, stderr } = build(answers);
    assert.equal(status, 0, stdout + stderr);
    const [assets, wrangler, ...more] = await seen(app);
    assert.deepEqual(more, []);
    const kept = { PATH: hands.PATH, HOME: hands.HOME, CI: "1", WRANGLER_SEND_METRICS: "false", WORKERS_CI: "1", WORKERS_CI_BRANCH: STAGING_BRANCH, WORKERS_CI_COMMIT_SHA: sha, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };
    assert.deepEqual(assets, { script: "build-assets.mjs", args: [], env: kept, tty: false });
    const { config, ...given } = wrangler, [, , file] = given.args;
    assert.match(file, /^\.\/\.wrangler\.staging-\d+\.json$/);
    assert.deepEqual(given, { script: "wrangler.js", args: ["deploy", "--config", file], env: { ...kept, CLOUDFLARE_API_TOKEN: TOKEN }, tty: false });
    assert.deepEqual(config, JSON.parse(JSON.stringify(make())));
    assert.equal(config.name, "strangers-staging"); assert.deepEqual(config.routes.map((route) => route.pattern), [HOST]);
    assert.match(stdout, new RegExp(`STAGING IS READY \\(${sha.slice(0, 8)}\\)\nhttps://dev\\.staffstrangerscoffee\\.com\n$`));
    for (const secret of [TOKEN, ACCOUNT, LOGIN.kept.salt, LOGIN.kept.hash.slice(0, 20), LOGIN.kept.hash.slice(7, 20)]) assert.ok(!(stdout + stderr).includes(secret));
    assert.equal(readdirSync(app).some((name) => name.startsWith(".wrangler.staging")), false, "cleared up");
  }
  await rm(join(app, "seen.jsonl"));
  const checked = build(there, {}, ["--check"]);
  assert.equal(checked.status, 0, checked.stderr); assert.match(checked.stdout, /Nothing was deployed/); assert.deepEqual(await seen(app), []);
});

test("Cloudflare's usual branch command deploys staging too, and always stops before the live Worker", async (t) => {
  assert.equal(production.build.command, "node scripts/build-assets.mjs --workers-ci", "what Wrangler runs first");
  const { app, sha } = await checkout(t);
  await cp(join(ROOT, "scripts/build-assets.mjs"), join(app, "scripts/wrangler-build.mjs"));
  const wranglerBuild = (answers, env = {}) => run(app, "wrangler-build.mjs", ["--workers-ci"], { ...hostile, NODE_OPTIONS: "--import=" + standIn({ api: answers, sha }), WORKERS_CI_COMMIT_SHA: sha, ...env });
  const done = wranglerBuild(empty);
  assert.equal(done.status, 1, "a pass would let Wrangler upload the branch to the live Worker");
  assert.match(done.stdout, /STAGING IS READY/); assert.match(done.stderr, /Staging is done\. Cloudflare marks this build as failed only because nothing was sent to the live site\.\n$/);
  const given = await seen(app);
  assert.deepEqual(given.map((one) => one.script), ["build-assets.mjs", "wrangler.js"]);
  assert.equal(given[1].config.name, "strangers-staging"); assert.equal("WRANGLER_CI_OVERRIDE_NAME" in given[1].env, false);

  await rm(join(app, "seen.jsonl"));
  const taken = wranglerBuild({ ...there, ["workers/domains?hostname=" + HOST]: [{ hostname: HOST, service: "strangersrepo" }] });
  assert.equal(taken.status, 1); assert.match(taken.stderr, /STAGING NEEDS ATTENTION/); assert.doesNotMatch(taken.stderr, /Staging is done/);
  const other = wranglerBuild(there, { WORKERS_CI_BRANCH: "review/example" });
  assert.equal(other.status, 1); assert.match(other.stderr, /Set the Workers Builds Preview command/);
  assert.deepEqual(await seen(app), []);
});

test("a file store left by a first run that didn't finish is used, not made again", async (t) => {
  const { app, build } = await checkout(t);
  const { status, stderr } = build({ ...empty, "storage/kv/namespaces?per_page=100": [{ id: "left-behind", title: "strangers-staging-files" }] });
  assert.equal(status, 0, stderr);
  assert.deepEqual((await seen(app))[1].config.kv_namespaces, [{ binding: "FILES", id: "left-behind" }]);

  // The Worker was there, but had no file store yet.
  const left = { "storage/kv/namespaces?per_page=100": [{ id: "left-behind", title: "strangers-staging-files" }] }, own = "workers/scripts/strangers-staging/settings";
  for (const [bindings, stores] of [[[], [{ binding: "FILES", id: "left-behind" }]], [there[own].bindings, [{ binding: "FILES" }]]]) {
    await rm(join(app, "seen.jsonl"));
    const again = build({ ...there, ...left, [own]: { bindings } });
    assert.equal(again.status, 0, again.stderr); assert.deepEqual((await seen(app))[1].config.kv_namespaces, stores);
  }
});

test("other databases in the account don't stop a first run", async (t) => {
  // However Cloudflare counts them: staging's is asked for by its own name.
  const { app, build } = await checkout(t), others = { result: [], result_info: { total_count: 3 } };
  const { status, stderr } = build({ ...empty, "d1/database?name=strangers-staging": others, "d1/database": others });
  assert.equal(status, 0, stderr); assert.equal((await seen(app)).length, 2);
});

test("nothing is built or deployed if an address, database or file store is another Worker's, or Cloudflare can't say", async (t) => {
  const { app, build } = await checkout(t);
  const address = "workers/domains?hostname=" + HOST, live = "workers/scripts/strangersrepo/settings", d1 = "d1/database/strangers-staging", own = "workers/scripts/strangers-staging/settings";
  const cases = [
    [{ [address]: [{ hostname: HOST, service: "strangersrepo" }] }, /not deployed\. dev\.staffstrangerscoffee\.com belongs to another Worker \(strangersrepo\)/],
    [{ [address]: [{ hostname: "Dev.staffstrangerscoffee.com", service: "something-else", enabled: false }] }, /belongs to another Worker \(something-else\)/],
    [{ "workers/domains?enabled=true&hostname=staffstrangerscoffee.com": [{ enabled: true, hostname: "staffstrangerscoffee.com", service: "strangers-staging" }] }, /has the live site's address/],
    [{ "workers/domains?enabled=true&hostname=staffstrangerscoffee.com": [] }, /Could not identify the deployed production Worker/],
    [{ [d1]: { uuid: "live-db", name: "strangers-staging" } }, /Staging's database is the live site's/],
    [{ [d1]: { name: "strangers-staging" } }, /Staging's database/],
    [{ [own]: { bindings: [{ type: "kv_namespace", name: "FILES", namespace_id: "LIVE-FILES" }] } }, /is the live site's/],
    [{ [own]: 404, "storage/kv/namespaces?per_page=100": [{ id: "live-files", title: "strangers-staging-files" }] }, /Staging's file store is the live site's/],
    [{ [live]: { bindings: [{ type: "d1", name: "DB", id: "live-db" }] } }, /which database and files the live site uses/],
    [{ [d1]: 403 }, /edit the token strangersrepo builds with, and add: Account, D1, Edit/],
    ...Object.keys(there).filter((path) => path !== d1).map((path) => [{ [path]: 403 }, /Cloudflare could not read .* \(HTTP 403/]),
    [{ [live]: 404 }, /could not read the live site's database and files/], [{ [d1]: [] }, /Staging's database/], [{ [d1]: 500 }, /could not read staging's database/], [{ [address]: null }, /which Worker has dev\./],
  ];
  for (const [change, message] of cases) {
    const base = "storage/kv/namespaces?per_page=100" in change ? empty : there;
    const { status, stdout, stderr } = build({ ...base, ...change });
    assert.equal(status, 1, JSON.stringify(change) + stdout); assert.match(stderr, message);
    assert.match(stderr, /STAGING NEEDS ATTENTION\. The live site was not touched\./); assert.doesNotMatch(stderr, /\n\s+at /);
    assert.deepEqual(await seen(app), [], JSON.stringify(change));
  }
});

test("an address taken while the browser files were being built still stops it", async (t) => {
  const { app, build } = await checkout(t), address = "workers/domains?hostname=" + HOST;
  const { status, stderr } = build({ ...there, [address]: { next: [there[address], [{ hostname: HOST, service: "strangersrepo" }]] } });
  assert.equal(status, 1); assert.match(stderr, /belongs to another Worker/);
  assert.deepEqual((await seen(app)).map((one) => one.script), ["build-assets.mjs"]);
});

test("the last look refuses any other config, argument or setting", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "strangers-staging-run-")), file = join(folder, "config.json");
  t.after(() => rm(folder, { recursive: true, force: true }));
  const env = cleanEnvironment({ ...hands, ...hostile, WORKERS_CI_COMMIT_SHA: "0".repeat(40) }, { account: ACCOUNT, token: TOKEN });
  const look = async ({ change = () => {}, args = ["deploy", "--config", file], extra = {}, files } = {}) => {
    const config = make(); change(config); await writeFile(file, JSON.stringify(config));
    return checkRun({ file, args, env: { ...env, ...extra } }, production, LOGIN.kept, files);
  };
  await look();
  for (const change of [(c) => { c.name = "strangersrepo"; }, (c) => { c.vars.ROTA_HOST = "rota.dev.staffstrangerscoffee.com"; }, (c) => { c.routes.push({ pattern: "extra.dev.staffstrangerscoffee.com", custom_domain: true }); }, (c) => { c.vars.EXTRA = "1"; }, (c) => { c.kv_namespaces[0].id = "other"; }, (c) => { c.account_id = "x"; }]) await assert.rejects(look({ change }), /changed after they were checked/);
  for (const args of [["deploy"], ["deploy", "--config", "wrangler.jsonc"], ["deploy", "--config", file, "--name", "strangersrepo"], ["versions", "upload", "--config", file], ["deploy", "--config", file, "--dry-run"]]) await assert.rejects(look({ args }), /something else to do/, args.join(" "));
  for (const [name, value] of Object.entries({ WRANGLER_CI_OVERRIDE_NAME: "strangersrepo", WRANGLER_CI_MATCH_TAG: "x", CLOUDFLARE_ENV: "x", NODE_OPTIONS: "--import x", WRANGLER_SEND_METRICS: "true", SETUP_CODE: "s" })) await assert.rejects(look({ extra: { [name]: value } }), new RegExp("don't belong in staging's build: " + name), name);
  await assert.rejects(look({ files: "left-behind" }), /changed after/);
});

test("a settings file in the repository stops a branch build, and so does a mistake in staging's login", async (t) => {
  const { app, build } = await checkout(t);
  await writeFile(join(app, ".env"), "A=1\n");
  const first = build(there); assert.equal(first.status, 1); assert.match(first.stderr, /Remove \.env from the repository/);
  await rm(join(app, ".env")); await writeFile(join(app, "staging-login.json"), "{}");
  const second = build(there); assert.equal(second.status, 1); assert.match(second.stderr, /staging-login\.json must hold/);
  assert.deepEqual(await seen(app), []);
});

test("main and every other branch never reach staging", async (t) => {
  const { app, build } = await checkout(t);
  const main = build(there, { WORKERS_CI_BRANCH: "main" });
  assert.equal(main.status, 1); assert.match(main.stderr, /require a feature branch/);
  for (const branch of ["review/example", STAGING_BRANCH + "x", STAGING_BRANCH.toUpperCase(), "staging", "claude"]) {
    const { status, stderr, stdout } = build(there, { WORKERS_CI_BRANCH: branch });
    assert.equal(status, 1); assert.match(stdout, /Checking isolated Preview settings for strangersrepo/); assert.match(stderr, /read the Preview base configuration for strangersrepo/, branch);
  }
  assert.deepEqual(await seen(app), []);
  // By hand, on a computer that happens to be on the branch, preview:worker is still a branch preview.
  assert.match(build(there, { WORKERS_CI: "" , WORKERS_CI_BRANCH: STAGING_BRANCH }).stdout, /Checking isolated Preview settings/);
});

test("when Wrangler fails, the last lines say what to do, without a secret", async (t) => {
  const { app, build } = await checkout(t);
  const fail = async (text) => { await writeFile(join(app, "node_modules/wrangler/bin/wrangler.js"), `console.log(process.env.CLOUDFLARE_API_TOKEN, process.env.CLOUDFLARE_ACCOUNT_ID); console.error(${JSON.stringify(text)}); process.exit(1);`); return build(empty); };
  for (const [text, words] of [
    ["A request to the Cloudflare API (/accounts/x/d1/database) failed.\n  Authentication error [code: 10000]", "Account, D1, Edit"],
    ["A request to the Cloudflare API (/accounts/x/storage/kv/namespaces) failed.\n  Authentication error [code: 10000]", "Account, Workers KV Storage, Edit"],
    ["A request to the Cloudflare API (/accounts/x/workers/scripts/strangers-staging/domains/records) failed.\n  Authentication error [code: 10000]", "Zone, Workers Routes, Edit"],
    ["A request to the Cloudflare API (/accounts/x/workers/scripts/strangers-staging) failed.\n  Authentication error [code: 10000]", "Account, Workers Scripts, Edit"],
    ["Uncaught SyntaxError", "The lines above say what went wrong. Show them to Claude."],
  ]) {
    const { status, stdout, stderr } = await fail(text);
    assert.equal(status, 1); assert.ok(stdout.includes(text.split("\n")[0])); assert.ok(stderr.trim().split("\n").at(-1).includes(words), stderr);
    assert.match(stderr, /STAGING NEEDS ATTENTION\. The live site was not touched\.\nStaging was not deployed\./);
    assert.ok(!(stdout + stderr).includes(TOKEN) && !(stdout + stderr).includes(ACCOUNT)); assert.doesNotMatch(stderr, /\n\s+at /);
  }
  // It puts the version on staging first, and the address and schedule after.
  const late = await fail("Uploaded 3 of 5 assets\nUploaded strangers-staging (4.08 sec)\nA request to the Cloudflare API (/accounts/x/workers/scripts/strangers-staging/domains/records) failed.\n  Authentication error [code: 10000]");
  assert.equal(late.status, 1); assert.doesNotMatch(late.stderr, /was not deployed/);
  assert.match(late.stderr, /not touched\.\nThe new version is on staging, but setting it up didn't finish\. .*Zone, Workers Routes, Edit/);
  assert.match((await fail("Uploaded 3 of 5 assets\nfailed")).stderr, /Staging was not deployed/);
});

test("after deploying it waits for the address to show this version's sign-in form", async () => {
  const sha = "a".repeat(40), page = (release, status = 401) => new Response(`<meta name="sc-release" content="${release}"><form action="/staging/door"><input name="password">`, { status });
  const wait = async (answer, tries = 3) => { const pauses = [], asked = []; const wrong = await waitForStaging(sha, { tries, pause: async (ms) => { pauses.push(ms); }, request: async (url) => { asked.push(url); return answer(pauses.length); } }); return { wrong, pauses, asked }; };
  assert.deepEqual(await wait(() => page(sha)), { wrong: null, pauses: [], asked: [ORIGIN + "/"] });
  // The new version and a new certificate both take a moment.
  const slow = await wait((turn) => { if (turn === 0) throw new Error("certificate"); return page(turn === 1 ? "b".repeat(40) : sha); });
  assert.deepEqual([slow.wrong, slow.pauses.length], [null, 2]);
  for (const never of [() => { throw new Error("certificate"); }, () => new Response("", { status: 525 })]) {
    const { wrong, pauses, asked } = await wait(never);
    assert.deepEqual([wrong, pauses.length, asked.length], [{ waiting: true }, 2, 3]);
  }
  assert.match((await wait(() => page("b".repeat(40)))).wrong.why, /another version/);
  assert.match((await wait(() => new Response("Staging is closed", { status: 503 }))).wrong.why, /answered 503 without the sign-in form/);
  assert.match((await wait(() => page(sha, 200))).wrong.why, /answered 200/);
});

test("deploying by hand makes the same checks and gives Wrangler the same clean settings", async (t) => {
  const { app, sha } = await checkout(t), env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN };
  git("-C", app, "add", "-A"); git("-C", app, "commit", "-m", "all");
  const head = execFileSync("git", ["-C", app, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(); assert.notEqual(head, sha);
  await writeFile(join(app, ".git/info/exclude"), "seen.jsonl\n");
  const done = run(app, "deploy-staging.mjs", [], env, { api: there, sha: head });
  assert.equal(done.status, 0, done.stderr); assert.match(done.stdout, /STAGING IS READY/);
  assert.deepEqual((await seen(app))[1].env, { ...hands, CI: "1", WRANGLER_SEND_METRICS: "false", ...env });
  await rm(join(app, "seen.jsonl"));
  assert.match(run(app, "deploy-staging.mjs", [], env, { api: { ...there, "workers/domains?hostname=dev.staffstrangerscoffee.com": [{ hostname: "dev.staffstrangerscoffee.com", service: "strangersrepo" }] }, sha: head }).stderr, /belongs to another Worker/);
  assert.match(run(app, "deploy-staging.mjs", [], { ...env, WRANGLER_CI_OVERRIDE_NAME: "strangersrepo" }, { api: there, sha: head }).stderr, /must be called strangers-staging/);
  await writeFile(join(app, "wrangler.jsonc"), "\n" + await readFile(join(app, "wrangler.jsonc"), "utf8"));
  const dirty = run(app, "deploy-staging.mjs", [], env, { api: there, sha: head });
  assert.equal(dirty.status, 1); assert.deepEqual(await seen(app), []);
});

test("no secret is asked for: the scripts, the site and the guides mention no passcode or private link", async () => {
  const files = ["scripts/deploy-staging.mjs", "scripts/go-live.mjs", "src/staging.ts", "src/stagingPages.ts", "src/http.ts", "docs/staging.md", "README-deploy.md"];
  for (const file of [...files, "CLAUDE.md"]) assert.doesNotMatch(await readFile(`${ROOT}/${file}`, "utf8"), /STAGING_PASSCODE|STAGING_SETUP_CODE|staging'?s? passcode/i, file);
  for (const file of [...files, "CLAUDE.md", "scripts/worker-branch-preview.mjs", "package.json", "public/signin.html", "public/signin.js"]) assert.doesNotMatch(await readFile(`${ROOT}/${file}`, "utf8"), /STAGING_LINK|staging[-:]link|private link|staging\/open/i, file);
  assert.doesNotMatch(await readFile(ROOT + "/scripts/deploy-staging.mjs", "utf8"), /secrets-file/);
});

test("the live config and its deploy command have no staging switch", async () => {
  assert.equal(production.define, undefined);
  for (const file of ["wrangler.jsonc", "scripts/deploy-production.mjs"]) assert.doesNotMatch(await readFile(ROOT + "/" + file, "utf8"), /STRANGERS_STAGING/, file);
  // One module reads it.
  assert.equal(execFileSync("grep", ["-rl", "STRANGERS_STAGING", "src", "public"], { cwd: ROOT, encoding: "utf8" }).trim(), "src/staging.ts");
});

test("on the live site every address is what it was, and its handlers are the site's own", async () => {
  const live = await import("../src/staging.ts"), addresses = {
    staff: "https://staffstrangerscoffee.com", rota: "https://rota.staffstrangerscoffee.com", admin: "https://admin.staffstrangerscoffee.com",
    wholesale: "https://strangerscoffee.trade", shop: "https://preview.staffstrangerscoffee.com", publicShop: "https://strangerscoffee.com",
  };
  assert.equal(live.STAGING, false);
  assert.deepEqual(live.siteOrigins, addresses); assert.deepEqual(live.siteLinks, addresses);
  assert.equal(globalThis.strangersShopOrigin, undefined);
  const site = { fetch() {}, scheduled() {}, queue() {}, email() {} };
  assert.equal(live.stagingSite(site), site);
  assert.deepEqual(production.routes.map((route) => route.pattern).sort(), ["admin.staffstrangerscoffee.com", "preview.staffstrangerscoffee.com", "rota.staffstrangerscoffee.com", "staffstrangerscoffee.com", "strangerscoffee.trade", "www.staffstrangerscoffee.com", "www.strangerscoffee.trade"]);
});

test("neither build can open a socket or send mail through Cloudflare, and the live one holds no staging address", async () => {
  const [live, staging] = await Promise.all([bundleWorker(undefined), bundleWorker(make().define)]);
  for (const build of [live, staging]) {
    const outside = new Set(Object.values(build.metafile.outputs).flatMap((o) => o.imports).filter((i) => i.external).map((i) => i.path));
    assert.deepEqual([...outside], ["cloudflare:workers"]);
  }
  assert.match(live.outputFiles[0].text, /STAGING = typeof STRANGERS_STAGING !== "undefined"/, "decided by the build");
});
