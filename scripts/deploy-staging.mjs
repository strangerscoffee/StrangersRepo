// Deploys the private staging copy of the site (README-deploy.md, "Staging"): a separate Worker, "strangers-staging",
// at dev.staffstrangerscoffee.com, with its own database, files and live-update objects and no way to reach live
// data or a provider. Its config is made from wrangler.jsonc each time, so the two can't drift apart.
//
//   npm run deploy:staging                  build the browser files and deploy
//   npm run deploy:staging -- --dry-run     build everything, deploy nothing
//   npm run deploy:staging -- --print       show the config, build nothing
//
// The publisher project's "Deploy staging" GitHub workflow runs it for one reviewed commit (docs/staging.md). Given
// STAGING_PASSCODE and STAGING_SETUP_CODE, it also saves them as the Worker's STAGING_PASSCODE and SETUP_CODE secrets.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const NAME = 'strangers-staging';
const DOMAIN = 'dev.staffstrangerscoffee.com';
// The diary first: local dev uses the first route's hostname.
const HOSTS = { COOKIE_DOMAIN: DOMAIN, ROTA_HOST: 'rota.' + DOMAIN, ADMIN_HOST: 'admin.' + DOMAIN, PREVIEW_HOST: 'trade.' + DOMAIN, LEGACY_PREVIEW_HOST: 'shop.' + DOMAIN };
// Everything taken from wrangler.jsonc. Anything else there (providers, queues, services, schedules) stays out.
const CARRIED = ['main', 'compatibility_date', 'compatibility_flags', 'version_metadata', 'assets', 'durable_objects', 'migrations', 'observability'];
const VARS = { WRITE_LIMIT_PER_15_MIN: '600', ...HOSTS, RESEND_API_KEY: 'staging-outbox' };

function refuse(condition, message) {
  if (condition) throw new Error('Staging was not deployed. ' + message);
}

export function stagingConfig(production) {
  const config = Object.fromEntries(CARRIED.filter(key => production[key] !== undefined).map(key => [key, structuredClone(production[key])]));
  return {
    name: NAME, ...config,
    workers_dev: false, preview_urls: false,
    // A constant in the build itself: no variable or secret can switch it on in the live Worker (src/staging.ts).
    define: { STRANGERS_STAGING: 'true' },
    d1_databases: [{ binding: 'DB', database_name: NAME }],
    kv_namespaces: [{ binding: 'FILES' }], // Cloudflare makes one for this Worker on its first deploy
    vars: { ...VARS },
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
    refuse(env.WORKERS_CI_BRANCH === 'main', 'The main branch is the live site. Connect staging to its own branch.');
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
  for (const [key, value] of Object.entries(config.vars ?? {})) refuse(VARS[key] !== value, `The variable ${key} doesn't belong in staging's settings.`);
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

/** Wrangler reads these files by itself, after the checks above, so neither setting may be in one. */
export function checkEnvFiles(folder) {
  for (const file of readdirSync(folder).filter(name => /^\.env(?:\.|$)/.test(name)).sort()) {
    const found = /^\s*(?:export\s+)?(WRANGLER_CI_OVERRIDE_NAME|CLOUDFLARE_ENV)\s*[=:]/m.exec(readFileSync(`${folder}/${file}`, 'utf8'));
    refuse(found, `Remove ${found?.[1]} from ${file}.`);
  }
}

/** The two codes staging needs, as Worker secrets. Neither given: the ones saved before stay. Never prints a value. */
export function stagingSecrets({ STAGING_PASSCODE: passcode, STAGING_SETUP_CODE: setup }) {
  if (!passcode && !setup) return null;
  refuse(!passcode || passcode.trim().length < 12, 'STAGING_PASSCODE must be at least 12 characters.');
  refuse(!setup || setup.trim().length < 32, 'STAGING_SETUP_CODE must be at least 32 characters.');
  refuse(passcode.trim() === setup.trim(), 'STAGING_PASSCODE and STAGING_SETUP_CODE must be different.');
  return { STAGING_PASSCODE: passcode.trim(), SETUP_CODE: setup.trim() };
}

export async function readProduction() {
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  return config;
}

async function main(args) {
  // Wrangler's own options could change the name, addresses or variables, so none are passed on.
  const unknown = args.filter(arg => !['--dry-run', '--print'].includes(arg));
  refuse(unknown.length, `Use only --dry-run or --print, not ${unknown.join(' ')}.`);
  const production = await readProduction();
  const deploying = !args.length && !process.env.WORKERS_CI;
  const uncommitted = deploying ? execFileSync('git', ['status', '--porcelain'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }) : '';
  const config = checkStaging(stagingConfig(production), production, process.env, uncommitted);
  if (args.includes('--print')) return console.log(JSON.stringify(config, null, 2));

  const secrets = args.includes('--dry-run') ? null : stagingSecrets(process.env);
  process.chdir(new URL('..', import.meta.url).pathname);
  checkEnvFiles('.');
  const path = './.wrangler.staging-' + process.pid + '.json';
  const built = './public/_releases', keep = existsSync(built);
  // Neither the asset build nor Wrangler needs the codes in its environment.
  const { STAGING_PASSCODE, STAGING_SETUP_CODE, ...env } = process.env;
  let codes;
  try {
    execFileSync(process.execPath, ['scripts/build-assets.mjs'], { stdio: 'inherit', env });
    await writeFile(path, JSON.stringify(config));
    if (secrets) {
      codes = await mkdtemp(join(tmpdir(), 'strangers-staging-')); // a folder only this user can open
      await writeFile(join(codes, 'codes.json'), JSON.stringify(secrets), { mode: 0o600 });
    }
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--config', path, ...(codes ? ['--secrets-file', join(codes, 'codes.json')] : []), ...args], {
      // Which Worker, said again where no .env file can change it.
      stdio: 'inherit', env: { ...env, WRANGLER_CI_OVERRIDE_NAME: NAME },
    });
  } finally {
    await rm(path, { force: true });
    if (codes) await rm(codes, { recursive: true, force: true });
    // Left behind, these copies would be served in local runs instead of the files being worked on.
    if (!keep) await rm(built, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
