// Deploys the private staging copy of the site (README-deploy.md, "Staging"): a separate Worker, "strangers-staging",
// at dev.staffstrangerscoffee.com, with its own database, files and live-update objects and no way to reach live
// data or a provider. Its config is made from wrangler.jsonc each time, so the two can't drift apart.
//
// The live project's branch builds run it for each push to staging's branch (npm run preview:worker, which hands over to
// deployBranch here). By hand:
//
//   npm run deploy:staging                  build the browser files and deploy
//   npm run deploy:staging -- --dry-run     build everything, deploy nothing
//   npm run deploy:staging -- --print       show the config, build nothing
//
// It needs no secrets of its own: staging's login is in staging-login.json, as a salt and hash (scripts/staging-login.mjs
// makes a new one).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { accountReader, cloudflareAccount, liveWorkerForStaff, storageId } from './worker-branch-preview.mjs';

const NAME = 'strangers-staging';
/** Pushes to this branch update staging. No other branch does. */
export const STAGING_BRANCH = 'claude/dazzling-gauss-7jzj6o';
export const DOMAIN = 'dev.staffstrangerscoffee.com';
// The diary first: local dev uses the first route's hostname.
const HOSTS = { COOKIE_DOMAIN: DOMAIN, ROTA_HOST: 'rota.' + DOMAIN, ADMIN_HOST: 'admin.' + DOMAIN, PREVIEW_HOST: 'trade.' + DOMAIN, LEGACY_PREVIEW_HOST: 'shop.' + DOMAIN };
// Everything taken from wrangler.jsonc. Anything else there (providers, queues, services, schedules) stays out.
const CARRIED = ['main', 'compatibility_date', 'compatibility_flags', 'version_metadata', 'assets', 'durable_objects', 'migrations', 'observability'];
const VARS = { WRITE_LIMIT_PER_15_MIN: '600', ...HOSTS, RESEND_API_KEY: 'staging-outbox' };

function refuse(condition, message) {
  if (condition) throw new Error('Staging was not deployed. ' + message);
}

/** `login` is staging's built-in login from staging-login.json. `files` is only for a file store left behind by a first
 *  deploy that didn't finish. */
export function stagingConfig(production, login, files) {
  const config = Object.fromEntries(CARRIED.filter(key => production[key] !== undefined).map(key => [key, structuredClone(production[key])]));
  return {
    name: NAME, ...config,
    workers_dev: false, preview_urls: false,
    // A constant in the build itself: no variable or secret can switch it on in the live Worker (src/staging.ts).
    define: { STRANGERS_STAGING: 'true' },
    d1_databases: [{ binding: 'DB', database_name: NAME }],
    kv_namespaces: [{ binding: 'FILES', ...(files ? { id: files } : {}) }], // Cloudflare makes one for this Worker on its first deploy
    vars: { ...VARS, STAGING_LOGIN_SALT: login?.salt, STAGING_LOGIN_HASH: login?.hash },
    routes: Object.values(HOSTS).map(pattern => ({ pattern, custom_domain: true })),
    triggers: { crons: [] },
  };
}

/** Everything that must be true before staging is deployed. Throws, saying what to change. */
export function checkStaging(config, production, env = {}, uncommitted = '') {
  // Staging says which commit it is serving, and going live relies on that (scripts/go-live.mjs). A Workers Builds
  // checkout is always one commit.
  refuse(uncommitted.trim() && !env.WORKERS_CI, 'Commit your changes first, so staging is exactly the version it says it is.');
  // Workers Builds makes Wrangler use the connected Worker's name instead of the one in the config.
  const target = env.WRANGLER_CI_OVERRIDE_NAME ?? config.name;
  refuse(target === production.name || config.name === production.name, `It would replace the live Worker "${production.name}". Connect this build to the ${NAME} Worker.`);
  refuse(target !== NAME || config.name !== NAME, `The Worker must be called ${NAME}, not "${target}".`);
  refuse(env.CLOUDFLARE_ENV, 'Remove the CLOUDFLARE_ENV build variable.');
  if (env.WORKERS_CI) {
    refuse(!env.WORKERS_CI_BRANCH, 'Workers Builds did not say which branch this is (WORKERS_CI_BRANCH).');
    refuse(env.WORKERS_CI_BRANCH === 'main', 'The main branch is the live site. Staging has its own branch.');
    refuse(env.WORKERS_CI_BRANCH !== STAGING_BRANCH, `Only ${STAGING_BRANCH} updates staging.`);
  }

  const liveHosts = new Set((production.routes ?? []).map(route => (route.pattern ?? route).toLowerCase()));
  refuse(!config.routes?.length, 'It has no addresses.');
  for (const route of config.routes) {
    const host = String(route.pattern ?? route).toLowerCase();
    refuse(liveHosts.has(host), `${host} is a live address.`);
    refuse(!/^[a-z0-9.-]+$/.test(host) || (host !== DOMAIN && !host.endsWith('.' + DOMAIN)), `${host} is not ${DOMAIN} or an address under it.`);
    refuse(route.custom_domain !== true || Object.keys(route).length !== 2, `${host} must be a plain custom domain.`);
  }

  const stores = (list, keys) => new Set((list ?? []).flatMap(item => keys.map(key => item[key]).filter(Boolean)));
  for (const [kind, key, ids] of [['database', 'd1_databases', ['database_name', 'database_id', 'preview_database_id']], ['file store', 'kv_namespaces', ['id', 'preview_id']]]) {
    const live = stores(production[key], ids);
    for (const store of stores(config[key], ids)) refuse(live.has(store), `It would use the live ${kind} (${store}).`);
  }

  // Only what is listed here may be in the config at all.
  const allowed = new Set(['name', 'workers_dev', 'preview_urls', 'define', 'd1_databases', 'kv_namespaces', 'vars', 'routes', 'triggers', ...CARRIED]);
  for (const key of Object.keys(config)) refuse(!allowed.has(key), `"${key}" doesn't belong in staging's settings.`);
  const { STAGING_LOGIN_SALT: salt, STAGING_LOGIN_HASH: hash, ...vars } = config.vars ?? {};
  refuse(typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt) || typeof hash !== 'string' || !/^p10000:[a-f0-9]{64}$/.test(hash),
    'staging-login.json must hold the salt and hash of its login. Make a new login with npm run staging:login.');
  for (const [key, value] of Object.entries(vars)) refuse(VARS[key] !== value, `The variable ${key} doesn't belong in staging's settings.`);
  refuse(!isDeepStrictEqual(config.define, { STRANGERS_STAGING: 'true' }), 'The staging switch is missing from the build.');
  refuse(config.triggers?.crons?.length !== 0, 'Staging has no scheduled runs.');
  refuse(config.workers_dev !== false || config.preview_urls !== false, 'Staging has no workers.dev or preview addresses.');
  for (const binding of config.durable_objects?.bindings ?? []) refuse(binding.script_name || binding.environment, `${binding.name} belongs to another Worker.`);
  for (const migration of config.migrations ?? []) refuse(migration.transferred_classes, 'It would take objects from another Worker.');

  // Settings made for the live build, or a provider's, in this build's environment.
  const stray = Object.keys(env).filter(name => env[name] && (
    /^(?:QUICKBOOKS|WHATSAPP|RESEND|ZETTLE|CRM|RETAIL|WHOLESALE|CONSUMER_ADMIN|EMAIL_ORDERS)_/.test(name) ||
    /^SLACK_(?:ORDERS|CAFE|ASG|ROASTERY)_/.test(name) ||
    /^STRANGERS_(?:ENABLE|MANAGED|D1|SCHEDULED|WORKSPACE_METRICS|PUBLIC_TRACKING|ROYAL_MAIL|DISPATCH_EMAIL|SLACK)/.test(name)));
  refuse(stray.length, `Remove these build variables, which are for the live site: ${stray.sort().join(', ')}.`);
  return config;
}

/** Wrangler reads these files by itself, after the checks above, so none may hold a setting of its own. A build has none. */
export function checkEnvFiles(folder, building) {
  for (const file of readdirSync(folder).filter(name => /^\.env(?:\.|$)/.test(name)).sort()) {
    refuse(building, `Remove ${file} from the repository.`);
    const found = /^\s*(?:export\s+)?((?:WRANGLER|CLOUDFLARE)_(?!ACCOUNT_ID\b|API_TOKEN\b)\w+)\s*[=:]/m.exec(readFileSync(`${folder}/${file}`, 'utf8'));
    refuse(found, `Remove ${found?.[1]} from ${file}.`);
  }
}

export async function readProduction() {
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  return config;
}

/** Undefined if the file is missing or isn't JSON, which checkStaging refuses. */
export async function readLogin() {
  try { return JSON.parse(await readFile(new URL('../staging-login.json', import.meta.url), 'utf8')); } catch { return undefined; }
}

/* ---------- what is in the Cloudflare account ---------- */

/** Wrangler in a build moves an address that belongs to another Worker without asking, so this looks first. A read that
 *  fails stops the deploy. `read` gets a path of the account and what to call it. Gives back the id of a file store an
 *  unfinished first deploy left behind, which Wrangler would otherwise try to make again. */
export async function checkAccount(read) {
  const live = liveWorkerForStaff(await read('workers/domains?enabled=true&hostname=staffstrangerscoffee.com', 'the live site\'s address'));
  refuse(live === NAME, `${NAME} has the live site's address.`);
  for (const host of Object.values(HOSTS)) {
    const domains = await read('workers/domains?hostname=' + host, `which Worker has ${host}`);
    refuse(!Array.isArray(domains), `Cloudflare didn't say which Worker has ${host}.`);
    const other = domains.find(domain => String(domain?.hostname).toLowerCase() === host && domain.service !== NAME);
    refuse(other, `${host} belongs to another Worker (${other?.service}).`);
  }

  const stores = worker => (worker?.bindings ?? []).flatMap(binding => [storageId(binding, 'd1'), storageId(binding, 'kv_namespace')]).filter(Boolean);
  const site = await read(`workers/scripts/${encodeURIComponent(live)}/settings`, 'the live site\'s database and files');
  const kept = new Set(stores(site));
  refuse(!['d1', 'kv_namespace'].every(type => site?.bindings?.some(binding => storageId(binding, type))), 'Cloudflare didn\'t say which database and files the live site uses.');
  const free = (id, what) => refuse(!id || kept.has(String(id).toLowerCase()), `Staging's ${what} is the live site's.`);

  const database = await read(`d1/database/${NAME}`, 'staging\'s database', true); // by name, as Wrangler looks for it
  if (database) free(database.uuid, 'database');
  const staging = await read(`workers/scripts/${NAME}/settings`, 'staging\'s own settings', true);
  for (const id of stores(staging)) free(id, 'database or file store');
  if (staging?.bindings?.some(binding => storageId(binding, 'kv_namespace'))) return undefined; // Wrangler keeps using that one
  const files = await read('storage/kv/namespaces?per_page=100', 'the file stores');
  refuse(!Array.isArray(files), 'Cloudflare didn\'t say which file stores there are.');
  const left = files.find(store => store.title === `${NAME}-files`);
  if (left) free(left.id, 'file store');
  return left?.id;
}

/* ---------- running Wrangler ---------- */

// All that Wrangler, Node and the asset build are given. In the live project's build the rest is set for the live
// Worker: WRANGLER_CI_OVERRIDE_NAME and WRANGLER_CI_MATCH_TAG would point this at it.
const PASSED = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'WORKERS_CI', 'WORKERS_CI_BRANCH', 'WORKERS_CI_COMMIT_SHA'];
const SET = { CI: '1', WRANGLER_SEND_METRICS: 'false' };

export function cleanEnvironment(env, { account, token } = {}) {
  return { ...Object.fromEntries(PASSED.filter(name => env[name]).map(name => [name, env[name]])), ...SET,
    ...(token ? { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } : {}) };
}

/** The last look, at exactly what Wrangler is about to be given. */
export function checkRun({ file, args, env }, production, login, files, extra = []) {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  refuse(!isDeepStrictEqual(config, JSON.parse(JSON.stringify(stagingConfig(production, login, files)))), 'Its settings changed after they were checked.');
  refuse(!isDeepStrictEqual(args, ['deploy', '--config', file, ...extra]), 'Wrangler would have been given something else to do.');
  const unknown = Object.keys(env).filter(name => ![...PASSED, 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'].includes(name) && SET[name] !== env[name]);
  refuse(unknown.length, `These settings don't belong in staging's build: ${unknown.sort().join(', ')}.`);
  checkStaging(config, production, env);
}

/** What to do about a Wrangler run that failed, in words for the owner. */
export function whyItFailed(output) {
  const denied = /\[code: (?:10000|10001|9106|9109|10405|7403)\]|authentication error|not authori[sz]ed|unauthori[sz]ed|forbidden|must have a valid `id`/i.test(output);
  if (!denied) return 'The lines above say what went wrong. Show them to Claude.';
  const [, permission] = [[/\/d1\/|type d1/, 'Account, D1, Edit'], [/\/storage\/kv\/|type kv_namespace/, 'Account, Workers KV Storage, Edit'],
    [/\/domains|\/routes|\/zones\//, 'Zone, Workers Routes, Edit'], [/./, 'Account, Workers Scripts, Edit']].find(([path]) => path.test(output));
  return tokenHelp(permission);
}
const tokenHelp = permission => `Cloudflare didn't allow it. Open My Profile, API Tokens, edit the token strangersrepo builds with, and add: ${permission}. Then ask Claude to update staging again.`;

/** Waits for all five addresses to show the sign-in form of this version. Gives back the ones that don't, and why. */
export async function waitForStaging(sha, { request = fetch, pause = delay, tries = 20 } = {}) {
  const look = async host => {
    let response, html;
    try {
      response = await request(`https://${host}/`, { redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { accept: 'text/html' } });
      html = await response.text();
    } catch { return { host, waiting: true }; }
    if (response.status >= 520) return { host, waiting: true }; // Cloudflare itself, before the address is ready
    if (response.status !== 401 || !html.includes('action="/staging/door"') || !html.includes('name="password"')) return { host, why: `it answered ${response.status} without the sign-in form` };
    return html.includes(`<meta name="sc-release" content="${sha}">`) ? null : { host, why: 'it shows another version' };
  };
  let left = Object.values(HOSTS).map(host => ({ host }));
  for (let i = 0; i < tries && left.length; i++) {
    if (i) await pause(10_000);
    left = (await Promise.all(left.map(({ host }) => look(host)))).filter(Boolean);
  }
  return left;
}

async function build(config, production, login, { env, args = [], account } = {}) {
  const file = './.wrangler.staging-' + process.pid + '.json';
  const built = './public/_releases', keep = existsSync(built);
  const { CLOUDFLARE_API_TOKEN: token, ...unsigned } = env;
  try {
    const assets = spawnSync(process.execPath, ['scripts/build-assets.mjs'], { stdio: 'inherit', env: unsigned });
    refuse(assets.status !== 0, 'The browser files couldn\'t be built. The lines above say why. Show them to Claude.');
    const files = account && await checkAccount(account);
    if (files) config = checkStaging(stagingConfig(production, login, files), production, env);
    await writeFile(file, JSON.stringify(config));
    const run = ['deploy', '--config', file, ...args];
    checkRun({ file, args: run, env }, production, login, files, args);
    // Its output is kept from being a terminal, so it asks nothing, and cleaned before anyone sees it.
    const { status, error, stdout, stderr } = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...run], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
    const output = [token, env.CLOUDFLARE_ACCOUNT_ID, login.salt, login.hash].filter(Boolean).reduce((text, secret) => text.replaceAll(secret, '…'), `${stdout ?? ''}${stderr ?? ''}`)
      .replace(/p10000:[\w.]+/g, '…'); // Wrangler shortens the hash when it lists the variables
    console.log(output.trim());
    // Wrangler puts the new version on staging first, and sets its addresses after.
    if (error || status !== 0) throw new Error((new RegExp(`^Uploaded ${NAME}\\b`, 'm').test(output) ? 'The new version is on staging, but setting it up didn\'t finish. ' : 'Staging was not deployed. ') + whyItFailed(output));
  } finally {
    await rm(file, { force: true });
    // Left behind, these copies would be served in local runs instead of the files being worked on.
    if (!keep) await rm(built, { recursive: true, force: true });
  }
}

/** Both ways of deploying: `env` is what the checks look at, and only a clean copy of it reaches Wrangler. */
async function deploy(sha, production, login, checking) {
  const who = cloudflareAccount(), env = cleanEnvironment(process.env, who);
  const config = checkStaging(stagingConfig(production, login), production, env);
  const reader = accountReader(who.account, who.token, '');
  const read = (path, what, optional) => reader(path, what, optional).catch(error => {
    refuse(/HTTP 40[13]\b/.test(error.message) && path.startsWith('d1/'), tokenHelp('Account, D1, Edit'));
    refuse(true, error.message);
  });
  await checkAccount(read);
  if (checking) return console.log('Staging\'s settings and addresses are its own. Nothing was deployed.');
  await build(config, production, login, { env, account: read });
  console.log('\nCloudflare has the new version. Waiting for staging\'s addresses to show it (a few minutes at most).');
  const left = await waitForStaging(sha), wrong = left.filter(({ why }) => why);
  if (wrong.length) throw new Error(`Staging was deployed, but isn't right yet.\n${wrong.map(({ host, why }) => `${host}: ${why}.`).join('\n')}\nShow this to Claude.`);
  if (left.length) return console.log(`\nSTAGING IS UPDATED (${sha.slice(0, 8)}), but not every address answers yet:\n${left.map(({ host }) => host).join('\n')}\nNew addresses can take a while the first time. Try https://${DOMAIN} in 15 minutes.`);
  console.log(`\nSTAGING IS READY (${sha.slice(0, 8)})\nhttps://${DOMAIN}`);
}

/** For a push to staging's branch, from scripts/worker-branch-preview.mjs. */
export async function deployBranch(sha, checking) {
  process.chdir(new URL('..', import.meta.url).pathname);
  try {
    checkEnvFiles('.', true);
    await deploy(sha, await readProduction(), await readLogin(), checking);
  } catch (error) { // the last lines of the build, which is what a screenshot shows
    throw new Error(`\nSTAGING NEEDS ATTENTION. The live site was not touched.\n${error.message}`);
  }
}

async function main(args) {
  // Wrangler's own options could change the name, addresses or variables, so none are passed on.
  const unknown = args.filter(arg => !['--dry-run', '--print'].includes(arg));
  refuse(unknown.length, `Use only --dry-run or --print, not ${unknown.join(' ')}.`);
  const production = await readProduction(), login = await readLogin();
  const git = (...command) => execFileSync('git', command, { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  const uncommitted = args.length || process.env.WORKERS_CI ? '' : git('status', '--porcelain');
  const config = checkStaging(stagingConfig(production, login), production, process.env, uncommitted);
  if (args.includes('--print')) return console.log(JSON.stringify(config, null, 2));

  process.chdir(new URL('..', import.meta.url).pathname);
  checkEnvFiles('.');
  if (args.length) return build(config, production, login, { env: cleanEnvironment(process.env), args });
  await deploy(git('rev-parse', 'HEAD').trim(), production, login);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
