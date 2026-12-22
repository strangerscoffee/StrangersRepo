// Is this branch ready to go live? A plain-English report for the owner, and exit code 1 if anything isn't ready
// (docs/staging.md, "Going live"). It only looks: it never merges, pushes, opens a pull request or deploys, and takes
// no option that would. The owner says yes first, and a person does it.
//
//   npm run go-live:check -- --url                        read which version staging is serving
//   npm run go-live:check -- --staging-release=abcdef12   or say it: the Build in staging's Admin → Settings
//   npm run go-live:check -- --expect=vars.NEW_SETTING    a change to the live settings that was meant (repeatable)
//
// --url reads https://dev.staffstrangerscoffee.com only, and needs its passcode in STAGING_PASSCODE.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import { compareMigrations, readMigrations } from './go-live-migrations.mjs';
import { git, readRecord, recordProblem, SUITES, uncommitted } from './test-record.mjs';

const STAGING = 'dev.staffstrangerscoffee.com';
// Besides wrangler.jsonc: what builds the live site and puts it up, and what tests and merges a pull request.
// test/go-live.test.mjs finds any script these use that isn't here.
const LIVE_FILES = /^(?:scripts\/(?:deploy-production|migrate-d1|workspace-bindings|provider-worker-bindings|build-assets|package-branded-retail|verify-release-assets|browser-asset-graphs|admin-browser-assets|test-suite|test-record-reporter)\.mjs|\.github\/workflows\/.+)$/;
const LIVE_SCRIPTS = ['test', 'test:e2e', 'typecheck', 'build', 'deploy', 'deploy:production', 'migrations:apply', 'preview:worker', 'preinstall', 'install', 'postinstall', 'prepare'];

const ok = (text, notes = []) => ({ ready: true, text, notes });
const no = (text, notes = []) => ({ ready: false, text, notes });
const short = commit => commit.slice(0, 8);
const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

const succeeds = (root, args) => { try { git(root, args); return true; } catch { return false; } };

/** The files of one commit, read from git so nothing uncommitted is looked at. */
function commitFiles(root, commit) {
  const paths = new Set(git(root, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean)), read = new Map();
  return {
    paths,
    read(path) {
      if (!paths.has(path)) return null;
      if (!read.has(path)) read.set(path, git(root, ['show', `${commit}:${path}`]));
      return read.get(path);
    },
  };
}

/* ---------- the branch ---------- */

export function checkBranch(root, commit) {
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (branch === 'HEAD') return no('No branch is checked out, so there is nothing to send live.');
  if (branch === 'main') return no('This is main, which is already the live site. Check the staging branch instead.');
  const files = uncommitted(root);
  if (files.length) return no(`${count(files.length, 'file has', 'files have')} changes that aren't committed.`, files.slice(0, 10).map(line => line.slice(3)));
  let onGitHub;
  try { onGitHub = git(root, ['ls-remote', 'origin', `refs/heads/${branch}`], { timeout: 30000 }).split('\t')[0].trim(); }
  catch { return no('GitHub couldn\'t be reached, so nobody can say whether this is pushed. Try again.'); }
  if (!onGitHub) return no(`${branch} isn't on GitHub. Push it first.`);
  if (onGitHub !== commit) return no(`GitHub has a different version of ${branch} (${short(onGitHub)}). Push or pull so the two match.`);
  return ok(`Everything is committed and pushed (${branch}, ${short(commit)}).`);
}

/** `base` is the live commit to compare with: main as GitHub has it now, or as last fetched if that isn't here. */
export function checkMain(root, commit) {
  const fetched = succeeds(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}']) ? git(root, ['rev-parse', 'refs/remotes/origin/main']).trim() : null;
  let main;
  try { main = git(root, ['ls-remote', 'origin', 'refs/heads/main'], { timeout: 30000 }).split('\t')[0].trim(); }
  catch { return { base: fetched, ...no('GitHub couldn\'t be reached, so main couldn\'t be compared. Try again.') }; }
  if (!main) return { base: fetched, ...no('GitHub has no main branch to compare with.') };
  const here = succeeds(root, ['cat-file', '-e', main + '^{commit}']);
  if (!here || !succeeds(root, ['merge-base', '--is-ancestor', main, commit])) {
    return { base: here ? main : fetched, ...no(`The live site has changes this branch hasn't got (main is at ${short(main)}). Bring main into this branch, then test it again.`) };
  }
  return { base: main, ...ok(`It includes everything already live (main, ${short(main)}).`) };
}

/* ---------- staging ---------- */

/** The commit staging says it is serving, read through its passcode page. */
export async function readStagingRelease(address, passcode, request = fetch) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.port || url.username || (url.hostname !== STAGING && !url.hostname.endsWith('.' + STAGING))) throw new Error(`--url only reads https://${STAGING}.`);
  if (!passcode) throw new Error('Put staging\'s passcode in STAGING_PASSCODE to use --url, or give --staging-release instead.');
  const get = (path, init) => request(new URL(path, url.origin), { redirect: 'manual', signal: AbortSignal.timeout(20000), ...init });
  const door = await get('/staging/door', { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ passcode, next: '/signin' }).toString() });
  const pass = door.headers.getSetCookie().map(cookie => cookie.split(';')[0]).find(cookie => /^dev_staging_door=./.test(cookie));
  await door.body?.cancel();
  if (door.status !== 303 || !pass) throw new Error(door.status === 401 ? 'Staging didn\'t accept the passcode.' : `Staging didn't open (it answered ${door.status}).`);
  // On an address without a sign-in page of its own this is a redirect, so ask the diary's.
  const page = await request(new URL('/signin', `https://${STAGING}`), { redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { cookie: pass, accept: 'text/html' } });
  const found = page.status === 200 ? [...(await page.text()).matchAll(/<meta name="sc-release" content="([a-f0-9]{40})">/g)] : [];
  if (found.length !== 1) throw new Error('Staging\'s sign-in page doesn\'t say which version it is.');
  return found[0][1];
}

export function checkStagingRelease(commit, release) {
  if (!release) return no('Nobody has said which version staging is serving. Add --url, or --staging-release= with the Build shown in staging\'s Admin → Settings.');
  if (release.error) return no(`Staging's version couldn't be read. ${release.error}`);
  const value = String(release).trim().toLowerCase();
  if (!/^[a-f0-9]{8,40}$/.test(value)) return no('The staging release must be the Build code from staging: 8 or more of the characters 0-9 and a-f.');
  if (!commit.startsWith(value)) return no(`Staging is serving ${short(value)}, not ${short(commit)}. Wait for its build to finish, or deploy it, then try it there.`);
  return ok(`Staging is serving exactly this version (${short(commit)}).`);
}

/* ---------- the tests ---------- */

/** `paths` are the commit's own files. The runner (scripts/test-suite.mjs) isn't asked, as it may be what changed. */
export function checkRecords(root, commit, paths) {
  const all = [...paths].filter(path => /^(?:test|integrations\/[^/]+\/test)\/[^/]+\.test\.mjs$/.test(path));
  return Object.keys(SUITES).map(suite => {
    const files = all.filter(path => (path.startsWith('test/') && path.endsWith('.e2e.test.mjs')) === (suite === 'browser'));
    const record = readRecord(root, commit, suite), problem = recordProblem(record, { commit, suite, files });
    if (problem) return no(problem);
    const { counts, skipped } = record;
    return ok(`${record.command} passed on this version: ${counts.passed} tests in ${record.files.length} files.`,
      skipped.length ? [`${count(skipped.length, 'test')} not run, as on the live version: ${skipped.join('; ')}`] : []);
  });
}

// Every test in a file by name, and every .only, .skip and .todo, whether written as test.skip(…), t.skip() or
// { skip: … }. Read as code, so the same words in a string don't count.
function readTests(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS), found = [], titles = [];
  const starts = name => /^(?:test|it|describe|suite|t|ctx|context)$/.test(name);
  const root = node => { while (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node)) node = node.expression; return node.getText(source); };
  const title = call => { const first = call.arguments[0]; return first && ts.isStringLiteralLike(first) ? first.text : `line ${source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1}`; };
  const visit = node => {
    if (ts.isCallExpression(node)) {
      const { expression: called } = node, own = ts.isPropertyAccessExpression(called) ? called.name.text : '';
      const [name] = node.arguments;
      if (name && (ts.isStringLiteralLike(name) || ts.isTemplateExpression(name)) && starts(root(called)) && (!own || /^(?:test|it|describe|suite|only|skip|todo)$/.test(own))) {
        titles.push(ts.isTemplateExpression(name) ? name.getText(source).slice(1, -1) : name.text);
      }
      if (/^(?:only|skip|todo)$/.test(own) && starts(root(called))) {
        const inside = ts.findAncestor(node.parent, parent => ts.isCallExpression(parent) && starts(root(parent.expression)));
        found.push([own, inside && !node.arguments.some(ts.isFunctionLike) ? title(inside) : title(node)]);
      }
      if (starts(root(called))) for (const argument of node.arguments) if (ts.isObjectLiteralExpression(argument)) for (const option of argument.properties) {
        const name = option.name?.getText(source).replace(/['"]/g, '');
        if (/^(?:only|skip|todo)$/.test(name) && option.initializer?.kind !== ts.SyntaxKind.FalseKeyword) found.push([name, title(node)]);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { marks: found, titles };
}

const isTest = path => /^(?:test|integrations\/[^/]+\/test)\/.+\.[cm]?[jt]s$/.test(path);

export function checkTests(before, after) {
  // A file that is the same in both has nothing to say.
  const all = (files, other) => [...files.paths].filter(path => isTest(path) && files.read(path) !== other.read(path)).map(path => ({ path, ...readTests(path, files.read(path)) }));
  const [was, is] = [all(before, after), all(after, before)];
  const list = files => files.flatMap(({ path, marks }) => marks.map(([kind, title]) => ({ path, kind, title })));
  const now = list(is), earlier = list(was).map(({ kind, title }) => kind + '\0' + title);
  const wrong = now.filter(({ kind, title }) => {
    const at = earlier.indexOf(kind + '\0' + title);
    if (at >= 0) earlier.splice(at, 1);
    return kind === 'only' || at < 0;
  });
  const gone = [...before.paths].filter(path => /\.test\.mjs$/.test(path) && isTest(path) && !after.paths.has(path));
  const notes = gone.length ? [`Test files no longer there: ${gone.join(', ')}`] : [];
  // Taken out of a file that is still there. One moved to another file isn't gone.
  const named = is.flatMap(file => file.titles);
  const missing = was.flatMap(({ path, titles }) => titles.filter(title => {
    const at = named.indexOf(title);
    if (at >= 0) named.splice(at, 1);
    return at < 0 && after.paths.has(path);
  }).map(title => `${path}: ${title}`));
  if (missing.length) notes.push(`${count(missing.length, 'test')} no longer there under the same name. Ask why:`, ...missing.slice(0, 20), ...(missing.length > 20 ? [`and ${missing.length - 20} more`] : []));
  if (wrong.length) return no('Some tests are switched off that run for the live version.', [...wrong.map(({ path, kind, title }) => `${path}: ${title} (.${kind})`), ...notes]);
  return ok('No test has been switched off since the live version.', notes);
}

/* ---------- the database and the live settings ---------- */

export function checkMigrations(before, after, expected) {
  let result;
  try { result = compareMigrations(readMigrations(before.read), readMigrations(after.read)); } catch (error) { return no(error.message); }
  const { problems, added } = result;
  for (const { id, name, removes } of added) {
    if (removes && !expected.has(`migration:${id}`)) problems.push(`Migration ${id} (${name}) removes or renames something, so the version that is live now might not work if you went back to it. If that is meant, add --expect=migration:${id}.`);
  }
  const notes = added.map(({ id, name }) => `New: ${id}, ${name}`);
  if (problems.length) return no('The database changes need putting right.', [...problems, ...notes]);
  return ok(added.length ? `${count(added.length, 'new database change')} will run on the live site by itself. None that has already run was touched.` : 'No database changes.', notes);
}

function settings(value, path = '', out = new Map()) {
  if (value && typeof value === 'object' && !Array.isArray(value)) for (const [key, inner] of Object.entries(value)) settings(inner, path ? `${path}.${key}` : key, out);
  else out.set(path, value);
  return out;
}

/** Each change to how the live site is set up or put live. Names only: a value could be a private id. */
export function liveChanges(before, after) {
  const read = files => {
    const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', files.read('wrangler.jsonc') ?? '{}');
    if (error || !config) throw new Error('wrangler.jsonc can\'t be read.');
    const { scripts = {} } = JSON.parse(files.read('package.json') ?? '{}');
    for (const name of LIVE_SCRIPTS) if (scripts[name] !== undefined) config['npm run ' + name] = scripts[name];
    const values = settings(config);
    for (const path of files.paths) if (LIVE_FILES.test(path)) values.set(path, files.read(path));
    return values;
  };
  const was = read(before), is = read(after);
  return [...new Set([...was.keys(), ...is.keys()])].filter(name => !isDeepStrictEqual(was.get(name), is.get(name)))
    .map(name => ({ name, how: !was.has(name) ? 'added' : !is.has(name) ? 'removed' : 'changed' }));
}

export function checkLiveSettings(before, after, expected) {
  let changes;
  try { changes = liveChanges(before, after); } catch (error) { return no(error.message); }
  const notes = changes.map(({ name, how }) => `${name} ${how}${expected.has(name) ? ' (expected)' : ''}`);
  const surprises = changes.filter(({ name }) => !expected.has(name));
  if (surprises.length) return no('The live site\'s own settings have changed. Check each one with the owner, then name the ones that are meant.',
    [...notes, `If all of these are meant, add ${surprises.map(({ name }) => /\s/.test(name) ? `"--expect=${name}"` : `--expect=${name}`).join(' ')}`]);
  return ok(changes.length ? 'The live site\'s settings changed only as expected.' : 'The live site\'s settings are unchanged.', notes);
}

/* ---------- the live build ---------- */

/** Builds the live Worker for a commit in a copy of the repository, without deploying it or touching this checkout. */
export async function buildLive(root, commit) {
  const work = await mkdtemp(join(tmpdir(), 'strangers-go-live-')), copy = join(work, 'site'), out = join(work, 'out');
  try {
    git(root, ['clone', '--quiet', '--shared', '--no-checkout', root, copy]);
    git(copy, ['checkout', '--quiet', '--detach', commit]);
    await symlink(join(root, 'node_modules'), join(copy, 'node_modules'));
    // Nothing from this computer reaches the build: no Cloudflare sign-in, so it couldn't deploy, and no setting of ours.
    const env = { PATH: process.env.PATH, HOME: work, XDG_CONFIG_HOME: work, TMPDIR: work, CI: '1', WRANGLER_SEND_METRICS: 'false' };
    const run = spawnSync(process.execPath, ['scripts/deploy-production.mjs', '--dry-run', '--outdir', out], { cwd: copy, env, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
    if (run.status !== 0) throw new Error((run.stderr || run.stdout || String(run.error)).trim().split('\n').slice(-6).join('\n'));
    const files = (await readdir(out)).filter(name => /\.m?js$/.test(name));
    if (files.length !== 1) throw new Error(`Expected one built file, found ${files.length}.`);
    const { config } = ts.parseConfigFileTextToJson('wrangler.jsonc', await readFile(join(copy, 'wrangler.jsonc'), 'utf8'));
    return { code: await readFile(join(out, files[0]), 'utf8'), config };
  } finally { await rm(work, { recursive: true, force: true }); }
}

/** Reads the build: the staging switch must still be there undecided, which the live site takes as off. */
export function stagingInCode({ code, config }, hasStaging) {
  if (config.define && Object.keys(config.define).length) return 'wrangler.jsonc sets build constants ("define"), which is how staging is switched on.';
  const uses = code.match(/\bSTRANGERS_STAGING\b/g)?.length ?? 0;
  if (!hasStaging) return uses ? 'The live build mentions the staging switch, but the staging code isn\'t in this version.' : null;
  const reads = code.match(/\btypeof STRANGERS_STAGING !== "undefined" && STRANGERS_STAGING === true\b/g)?.length ?? 0;
  return reads === 1 && uses === 2 ? null : 'The staging switch isn\'t as expected in the live build: it may have been switched on, or be read somewhere new.';
}

/** Starts the live build on this computer, with staging's own settings added, and sees that it still acts as live. */
export async function stagingInUse({ code, config }) {
  const { Miniflare } = await import('miniflare');
  const text = value => ({ type: 'text', value: String(value) }), objects = config.durable_objects.bindings;
  const site = config.vars.COOKIE_DOMAIN;
  const runtime = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, handleStructuredLogs() {},
    workers: [{
      config: {
        name: config.name, compatibilityDate: config.compatibility_date,
        manifest: { modulesRoot: '/', mainModule: 'live.mjs', modules: { 'live.mjs': { type: 'esm', contents: code } } },
        exports: Object.fromEntries(objects.map(({ class_name }) => [class_name, { type: 'durable-object', storage: 'sqlite' }])),
        env: {
          DB: { type: 'd1', name: 'go-live-check' }, FILES: { type: 'kv', id: 'go-live-check' },
          ...Object.fromEntries(objects.map(({ name, class_name }) => [name, { type: 'durable-object', worker: config.name, exportName: class_name }])),
          ...Object.fromEntries(Object.entries({ ...config.vars, STRANGERS_STAGING: 'true', STAGING_PASSCODE: 'made-up-staging-passcode' }).map(([name, value]) => [name, text(value)])),
        },
      },
      dev: { outboundService: { type: 'fetcher', handler() { throw new Error('The go-live check reaches nothing outside.'); } } },
    }],
  });
  try {
    const get = (path, init) => runtime.dispatchFetch(`https://${site}${path}`, { redirect: 'manual', ...init });
    const api = await get('/api/auth/me'), body = await api.text();
    const door = await get('/staging/door', { method: 'POST', headers: { origin: `https://${site}`, 'content-type': 'application/x-www-form-urlencoded' }, body: 'passcode=made-up-staging-passcode' });
    await door.arrayBuffer();
    if (/staging/i.test(body) || !(api.headers.get('content-type') || '').includes('json')) return 'The live build asked for staging\'s passcode.';
    if (door.status === 303 || door.headers.getSetCookie().some(cookie => cookie.startsWith('dev_'))) return 'The live build answered at staging\'s door.';
    return null;
  } finally { await runtime.dispose(); }
}

export async function checkLiveBuild(root, commit, after) {
  try {
    const built = await buildLive(root, commit);
    const problem = stagingInCode(built, after.paths.has('src/staging.ts')) ?? await stagingInUse(built);
    return problem ? no(problem) : ok('The live build was made as a trial and holds no staging behaviour.');
  } catch (error) { return no('The live build couldn\'t be made or started.', String(error.message).split('\n').slice(-6)); }
}

/* ---------- the report ---------- */

/** `liveBuild` is only replaced in tests, whose small repositories have no Worker to build. */
export async function goLiveReport(root, { release, expect = [], liveBuild = checkLiveBuild } = {}) {
  const commit = git(root, ['rev-parse', 'HEAD']).trim(), expected = new Set(expect);
  const main = checkMain(root, commit);
  const after = commitFiles(root, commit);
  const results = [checkBranch(root, commit), main, checkStagingRelease(commit, release), ...checkRecords(root, commit, after.paths)];
  if (main.base) {
    // Against the point the branch left main when it is behind, so main's own newer changes aren't blamed on it.
    const from = main.ready ? main.base : succeeds(root, ['merge-base', main.base, commit]) ? git(root, ['merge-base', main.base, commit]).trim() : main.base;
    const before = commitFiles(root, from);
    results.push(checkTests(before, after), checkMigrations(before, after, expected), checkLiveSettings(before, after, expected));
  } else results.push(no('The tests, database changes and live settings couldn\'t be compared, because main isn\'t here. Fetch it first.'));
  results.push(await liveBuild(root, commit, after));
  return { commit, results, ready: results.every(result => result.ready) };
}

export function printReport({ commit, results, ready }) {
  const lines = [`Ready to go live? Version ${short(commit)}`, ''];
  for (const { ready: good, text, notes } of results) {
    lines.push(`${good ? 'OK       ' : 'NOT READY'}  ${text}`);
    for (const note of notes) lines.push(...String(note).split('\n').map(line => `             ${line}`));
  }
  const left = results.filter(result => !result.ready).length;
  lines.push('', ready ? 'Everything is ready. Nothing has been sent live.' : `Not ready: ${count(left, 'thing')} to put right. Nothing has been sent live.`);
  if (ready) lines.push('Next, the owner decides. After a clear yes, a person opens a pull request into main. Marking it ready for',
    'review is what sends it live: it merges by itself once Tests passes, and all the live sites update together.');
  return lines.join('\n');
}

export function readOptions(args, env = {}) {
  const options = { expect: [] };
  for (const arg of args) {
    const [, name, value] = /^--([a-z-]+)(?:=(.+))?$/s.exec(arg) ?? [];
    if (name === 'url') options.url = value ?? `https://${STAGING}`;
    else if (name === 'staging-release' && value) options.release = value;
    else if (name === 'expect' && value) options.expect.push(value);
    else throw new Error(`Use only --url, --staging-release=… or --expect=…, not ${arg}. This check can't merge, push or deploy.`);
  }
  if (options.url && options.release) throw new Error('Use --url or --staging-release, not both.');
  return { ...options, passcode: env.STAGING_PASSCODE };
}

async function main(args) {
  const { url, release, expect, passcode } = readOptions(args, process.env);
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const serving = url ? await readStagingRelease(url, passcode).catch(error => ({ error: error.message })) : release;
  const report = await goLiveReport(root, { release: serving, expect });
  console.log(printReport(report));
  if (!report.ready) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
