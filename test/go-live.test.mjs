// The go-live check (scripts/go-live.mjs) and the test records it relies on, on small made-up git repositories, each
// with its own local "GitHub". Nothing here reaches the internet. Run with `npm test`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildLive, checkStagingRelease, goLiveReport, liveChanges, printReport, readOptions, readStagingRelease, stagingInCode, stagingInUse } from '../scripts/go-live.mjs';
import { compareMigrations, readMigrations } from '../scripts/go-live-migrations.mjs';
import { recordPath, recordProblem } from '../scripts/test-record.mjs';
import { checkStaging, readProduction, stagingConfig } from '../scripts/deploy-staging.mjs';
import { ROOT } from './harness.mjs';

const work = mkdtempSync(join(tmpdir(), 'strangers-go-live-test-'));
after(() => rmSync(work, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
for (const name of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'STRANGERS_TEST_SHARD', 'STAGING_PASSCODE']) delete env[name];

const SCHEMA = `import { TABLE, migrateTabs } from "./tabs";
const SCHEMA = ["CREATE TABLE docs (id TEXT)"];
const MIGRATIONS: { id: number; name: string; run(env: any): Promise<void> }[] = [
  { id: 1, name: "First", run: async env => { await env.DB.prepare(TABLE).run(); } },
  { id: 2, name: "Tabs", run: migrateTabs },
  { id: 3, name: "Later", run: async env => { const { LATER } = await import("./later"); await env.DB.batch(LATER); } },
];
`;
const FILES = {
  'src/schema.ts': SCHEMA,
  'src/tabs.ts': 'const COLUMN = "at INTEGER";\nexport const TABLE = `CREATE TABLE first (${COLUMN})`;\nexport async function migrateTabs(env: any) { await env.DB.prepare("CREATE TABLE tabs (id TEXT)").run(); }\nexport const unrelated = 1;\n',
  'src/later.ts': 'export const LATER = ["CREATE TABLE later (id TEXT)"];\nexport const other = 2;\n',
  'wrangler.jsonc': '{ // the live site\n "name": "live", "vars": { "HOST": "example.com", "WHATSAPP_ID": "123456" }, "routes": [{ "pattern": "example.com" }] }\n',
  'package.json': JSON.stringify({ private: true, type: 'module', scripts: {
    'deploy:production': 'node scripts/deploy-production.mjs', test: `node ${ROOT}/scripts/test-suite.mjs api`, 'test:e2e': `node ${ROOT}/scripts/test-suite.mjs browser`,
  } }),
  'scripts/deploy-production.mjs': '// puts it live\n',
  '.github/workflows/test.yml': 'name: Tests\n',
  'test/one.test.mjs': 'import test from "node:test";\ntest("one works", () => {});\ntest("a benchmark", { skip: process.env.BENCH !== "1" }, () => {});\n',
  'test/two.test.mjs': 'import test from "node:test";\ntest("two works", () => {});\n',
  'test/page.e2e.test.mjs': 'import test from "node:test";\ntest("the page works", () => {});\n',
};

let made = 0;
/** A clone on the branch "staging", which its own local GitHub also has, level with main. */
function repository() {
  const dir = join(work, String(++made)), root = join(dir, 'site');
  mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = files => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
  const commit = (files = {}, { push = true } = {}) => {
    write(files); git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'Change'); if (push) git('push', '-q', 'origin', 'HEAD');
    return git('rev-parse', 'HEAD');
  };
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'github.git')], { env });
  git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', join(dir, 'github.git'));
  commit(FILES);
  git('checkout', '-q', '-b', 'staging'); commit({ 'public/page.js': 'new look\n' });
  const record = (args = [], extra = {}) => spawnSync(process.execPath, [ROOT + '/scripts/test-record.mjs', ...args], { cwd: root, encoding: 'utf8', env: { ...env, ...extra } });
  const head = () => git('rev-parse', 'HEAD');
  const report = async (options = {}) => {
    const result = await goLiveReport(root, { release: head(), liveBuild: async () => ({ ready: true, text: 'Live build', notes: [] }), ...options });
    return { ...result, problems: result.results.filter(r => !r.ready).map(r => [r.text, ...r.notes].join(' ')), text: printReport(result) };
  };
  return { dir, root, git, write, commit, record, head, report };
}
const source = (change = {}) => { const files = { ...FILES, ...change }; return readMigrations(path => files[path] ?? null); };
const compared = change => compareMigrations(source(), source(change));

test('a complete branch is ready, and the check changes nothing', async () => {
  const site = repository();
  const ran = site.record();
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const state = () => [site.git('for-each-ref'), site.git('status', '--porcelain'), execFileSync('git', ['-C', join(site.dir, 'github.git'), 'for-each-ref'], { encoding: 'utf8' })];
  const before = state(), { ready, text } = await site.report();
  assert.equal(ready, true, text);
  assert.match(text, /Everything is ready\. Nothing has been sent live\.\nNext, the owner decides\./);
  assert.match(text, /npm test passed on this version: 2 tests in 2 files\.\n\s+1 test not run, as on the live version: a benchmark/);
  assert.match(text, /npm run test:e2e passed on this version: 1 tests in 1 files/);
  assert.deepEqual(state(), before);
  assert.equal(site.git('status', '--porcelain'), '', 'a record isn\'t something to commit');
});

test('the command reports and fails, and has no option that merges, pushes or deploys', () => {
  const site = repository();
  const run = (...args) => spawnSync(process.execPath, [ROOT + '/scripts/go-live.mjs', ...args], { cwd: site.root, encoding: 'utf8', env });
  const report = run();
  assert.equal(report.status, 1);
  assert.match(report.stdout, /NOT READY {2}Nobody has said which version staging is serving/);
  assert.match(report.stdout, /NOT READY {2}npm test has no record for this commit/);
  assert.match(report.stdout, /Not ready: \d things to put right\. Nothing has been sent live\./);
  for (const option of ['--merge', '--push', '--deploy', '--force', '--skip-tests', 'main', '--expect']) {
    const refused = run(option);
    assert.equal(refused.status, 1); assert.match(refused.stderr, /can't merge, push or deploy/); assert.equal(refused.stdout, '');
  }
  assert.throws(() => readOptions(['--url', '--staging-release=abcdef12']), /not both/);
  const code = readFileSync(ROOT + '/scripts/go-live.mjs', 'utf8') + readFileSync(ROOT + '/scripts/test-record.mjs', 'utf8');
  assert.doesNotMatch(code, /['"](?:push|commit|merge|fetch|pull|reset|stash)['"]|\bgh\b|api\.github|api\.cloudflare/);
});

test('the branch must be committed, pushed and level with the live site', async () => {
  const site = repository();
  const says = async pattern => { const { ready, problems } = await site.report(); assert.equal(ready, false); assert.ok(problems.some(p => pattern.test(p)), problems.join('\n')); };
  site.write({ 'src/new.ts': '1' }); await says(/1 file has changes that aren't committed\. src\/new\.ts/);
  site.commit({}, { push: false }); await says(/GitHub has a different version of staging/);
  site.git('push', '-q', 'origin', 'HEAD');
  // Someone else's change goes live, which this checkout hasn't fetched.
  const other = join(site.dir, 'other');
  execFileSync('git', ['clone', '-q', '-b', 'main', join(site.dir, 'github.git'), other], { env });
  writeFileSync(join(other, 'live.txt'), 'live'); execFileSync('git', ['-C', other, 'add', '-A'], { env }); execFileSync('git', ['-C', other, 'commit', '-qm', 'Live'], { env }); execFileSync('git', ['-C', other, 'push', '-q'], { env });
  await says(/The live site has changes this branch hasn't got/);
  site.git('fetch', '-q'); await says(/The live site has changes this branch hasn't got/);
  site.git('checkout', '-q', '-b', 'unpushed'); await says(/unpushed isn't on GitHub/);
  site.git('checkout', '-q', '--detach'); await says(/No branch is checked out/);
  site.git('checkout', '-q', 'main'); await says(/This is main, which is already the live site/);
  site.git('remote', 'set-url', 'origin', join(site.dir, 'gone.git')); site.git('checkout', '-q', 'staging'); await says(/GitHub couldn't be reached/);
});

test('staging must be serving exactly this commit', async () => {
  const commit = 'abcdef12' + '0'.repeat(32);
  assert.equal(checkStagingRelease(commit, commit).ready, true);
  assert.equal(checkStagingRelease(commit, 'ABCDEF12').ready, true, 'the Build shown in Admin → Settings');
  for (const wrong of ['abcdef1', 'abcdef13', 'latest', '', undefined, commit + '0', { error: 'No answer.' }]) assert.equal(checkStagingRelease(commit, wrong).ready, false, String(wrong));

  const asked = [];
  const staging = (release, passcode = 'made-up-passcode') => async (url, init) => {
    asked.push(String(url));
    if (init.method === 'POST') return new URLSearchParams(init.body).get('passcode') === passcode ? new Response(null, { status: 303, headers: { 'set-cookie': 'dev_staging_door=made-up; Path=/; HttpOnly' } }) : new Response('', { status: 401 });
    return init.headers.cookie === 'dev_staging_door=made-up' ? new Response(`<head>${release}</head>`) : new Response('', { status: 401 });
  };
  const marker = `<meta name="sc-release" content="${commit}">`, address = 'https://dev.staffstrangerscoffee.com';
  assert.equal(await readStagingRelease(address, 'made-up-passcode', staging(marker)), commit);
  assert.deepEqual(asked, [address + '/staging/door', address + '/signin']);
  await assert.rejects(readStagingRelease(address, 'another-passcode', staging(marker)), /didn't accept the passcode/);
  for (const page of ['', marker + marker, '<meta name="sc-release" content="abc">']) await assert.rejects(readStagingRelease(address, 'made-up-passcode', staging(page)), /doesn't say which version/);
  await assert.rejects(readStagingRelease(address, '', staging(marker)), /STAGING_PASSCODE/);
  asked.length = 0;
  for (const live of ['https://staffstrangerscoffee.com', 'https://strangerscoffee.trade', 'https://admin.staffstrangerscoffee.com', 'http://dev.staffstrangerscoffee.com', 'https://dev.staffstrangerscoffee.com.example.com']) {
    await assert.rejects(readStagingRelease(live, 'made-up-passcode', staging(marker)), /only reads https:\/\/dev\.staffstrangerscoffee\.com/);
  }
  assert.deepEqual(asked, [], 'a live address is never asked');
});

test('staging can\'t be put up by hand from uncommitted files', async () => {
  const production = await readProduction(), config = stagingConfig(production);
  assert.throws(() => checkStaging(config, production, {}, ' M src/index.ts\n'), /Commit your changes first/);
  assert.doesNotThrow(() => checkStaging(config, production, {}, ''));
  assert.doesNotThrow(() => checkStaging(config, production, { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'staging' }, ' M package-lock.json\n'));
});

test('only a complete, passing run of the exact commit counts', async () => {
  const site = repository();
  const problem = suite => { const files = suite === 'api' ? ['test/one.test.mjs', 'test/two.test.mjs'] : ['test/page.e2e.test.mjs']; const path = recordPath(site.root, site.head(), suite); let record = null; try { record = JSON.parse(readFileSync(path, 'utf8')); } catch { /* none */ } return recordProblem(record, { commit: site.head(), suite, files }); };
  const [api, browser] = [() => problem('api'), () => problem('browser')];

  assert.equal(site.record(['api']).status, 0);
  assert.equal(api(), null); assert.match(browser(), /npm run test:e2e has no record/);
  const path = recordPath(site.root, site.head(), 'api'), good = readFileSync(path, 'utf8');

  // Edited, cut short, or copied from another commit or suite.
  writeFileSync(path, good.replace('"dirty": false', '"dirty":  false').replace(/"passed": 2/, '"passed": 3')); assert.match(api(), /damaged or was edited/);
  writeFileSync(path, good.slice(0, 40)); assert.match((await site.report()).problems.join(), /damaged or was edited/);
  writeFileSync(path, good); assert.equal(api(), null);
  const other = recordPath(site.root, site.head(), 'browser'); writeFileSync(other, good); assert.match(browser(), /for something else/); rmSync(other);
  site.commit({ 'public/page.js': 'newer look\n' }); assert.match(api(), /no record/);
  writeFileSync(recordPath(site.root, site.head(), 'api'), good); assert.match(api(), /for something else/);

  // Uncommitted before the run, or changed by it.
  site.write({ 'public/page.js': 'not committed\n' });
  assert.equal(site.record(['api']).status, 1); assert.match(api(), /weren't committed/);
  site.commit({ 'test/two.test.mjs': 'import test from "node:test";\nimport { writeFileSync } from "node:fs";\ntest("two works", () => writeFileSync("left-behind.txt", ""));\n' });
  assert.equal(site.record(['api']).status, 1); assert.match(api(), /weren't committed/);
  rmSync(join(site.root, 'left-behind.txt'));

  // A failure, a file that won't load, and a run that dies part way (which must not leave an earlier pass standing).
  site.commit({ 'test/two.test.mjs': 'import test from "node:test";\ntest("two breaks", () => { throw new Error("no"); });\n' });
  assert.equal(site.record(['api']).status, 1); assert.match(api(), /npm test failed: 1 of 3 tests \(two breaks\)/);
  site.commit({ 'test/two.test.mjs': 'throw new Error("no");\n' });
  assert.equal(site.record(['api']).status, 1); assert.match(api(), /npm test failed/);
  const scripts = JSON.parse(FILES['package.json']);
  site.commit({ 'test/two.test.mjs': FILES['test/two.test.mjs'], 'package.json': JSON.stringify({ ...scripts, scripts: { ...scripts.scripts, test: 'test ! -e stop && ' + scripts.scripts.test } }), '.gitignore': 'stop\n' });
  assert.equal(site.record(['api']).status, 0); assert.equal(api(), null);
  site.write({ stop: '' });
  assert.equal(site.record(['api']).status, 1); assert.match(api(), /didn't finish/);
  rmSync(join(site.root, 'stop'));

  // Part of a suite can't be recorded.
  for (const [args, extra] of [[['test/one.test.mjs'], {}], [['api', '--test-name-pattern=one'], {}], [['api'], { STRANGERS_TEST_SHARD: '1/2' }], [['api'], { NODE_OPTIONS: '--test-shard=1/2' }]]) {
    const refused = site.record(args, extra);
    assert.equal(refused.status, 1); assert.match(refused.stderr, /can't be picked out|needs the whole suite/);
  }
  assert.equal(site.record(['api']).status, 0);
  site.commit({ 'test/three.test.mjs': FILES['test/two.test.mjs'] }); // a file the record has never seen
  const seen = JSON.parse(good);
  assert.match(recordProblem({ ...seen }, { commit: seen.commit, suite: 'api', files: ['test/one.test.mjs', 'test/three.test.mjs'] }), /left out 1 test files \(test\/three\.test\.mjs\)/);
});

test('a test switched off since the live version is found, and one already off is not', async () => {
  const site = repository();
  const off = async files => { site.commit(files); const { problems } = await site.report(); return problems.filter(p => /switched off/.test(p)).join(); };
  assert.equal(await off({ 'test/moved.test.mjs': FILES['test/one.test.mjs'], 'test/words.test.mjs': 'import test from "node:test";\n// test.only( and { skip: true }\ntest("words", () => { const code = "test.skip()"; list.skip(2); list.only; make({ skip: 1 }); });\n', 'test/one.test.mjs': '' }), '', 'moved, or only words');
  for (const [text, expected] of [
    ['test.only("two works", () => {});', /two\.test\.mjs: two works \(\.only\)/],
    ['test("two works", { only: true }, () => {});', /two works \(\.only\)/],
    ['test.skip("two works", () => {});', /two works \(\.skip\)/],
    ['test("two works", { skip: true }, () => {});', /two works \(\.skip\)/],
    ['test("two works", { "todo": "later" }, () => {});', /two works \(\.todo\)/],
    ['test("two works", t => { t.skip(); });', /two works \(\.skip\)/],
    ['describe("group", () => { it.skip("inside", () => {}); });', /inside \(\.skip\)/],
  ]) assert.match(await off({ 'test/two.test.mjs': 'import test, { describe, it } from "node:test";\n' + text }), expected, text);
  rmSync(join(site.root, 'test/two.test.mjs')); site.commit();
  assert.match((await site.report()).text, /Test files no longer there: test\/two\.test\.mjs/);
});

test('a test taken out of a file that stays is mentioned', async () => {
  const site = repository();
  const tests = async files => { site.commit(files); const { results } = await site.report(); return results.find(r => /switched off/.test(r.text)); };
  const kept = 'import test from "node:test";\n';
  assert.deepEqual((await tests({ 'test/two.test.mjs': kept + 'test("two works", () => { /* rewritten */ });\ntest("three works", () => {});\n' })).notes, []);
  const swapped = await tests({ 'test/two.test.mjs': kept + 'test("something else", () => {});\n// test("two works", () => {});\n' });
  assert.equal(swapped.ready, true, 'a test can be renamed, so a person looks');
  assert.deepEqual(swapped.notes, ['1 test no longer there under the same name. Ask why:', 'test/two.test.mjs: two works']);
  // Moved to another file, or named in the code of a loop.
  assert.deepEqual((await tests({ 'test/three.test.mjs': kept + 'test("two works", () => {});\nfor (const n of [1]) test(`number ${n}`, () => {});\n' })).notes, []);
  site.git('checkout', '-q', 'main'); site.commit({ 'test/two.test.mjs': kept + Array.from({ length: 30 }, (_, i) => `test("number ${i}", () => {});\n`).join('') });
  site.git('checkout', '-q', '-b', 'emptied'); const many = await tests({ 'test/two.test.mjs': kept });
  assert.match(many.notes[0], /^30 tests no longer there/); assert.equal(many.notes.at(-1), 'and 10 more'); assert.equal(many.notes.length, 22);
});

test('a changed test runner can\'t leave tests out unnoticed', async () => {
  // The branch has the check's own scripts, and its runner passes over a test that fails.
  const site = repository(), scripts = ['go-live', 'go-live-migrations', 'test-record', 'test-record-reporter', 'test-suite'];
  const runner = readFileSync(ROOT + '/scripts/test-suite.mjs', 'utf8'), sorted = 'return files.sort();';
  assert.ok(runner.includes(sorted));
  symlinkSync(join(ROOT, 'node_modules'), join(site.root, 'node_modules'));
  const pack = JSON.parse(FILES['package.json']);
  site.commit({
    ...Object.fromEntries(scripts.map(name => [`scripts/${name}.mjs`, readFileSync(`${ROOT}/scripts/${name}.mjs`, 'utf8')])),
    'scripts/test-suite.mjs': runner.replace(sorted, 'return files.filter(file => !/security/.test(file)).sort();'),
    'test/security.test.mjs': 'throw new Error("private data is showing");\n', '.gitignore': 'node_modules\n',
    'package.json': JSON.stringify({ ...pack, scripts: { ...pack.scripts, test: 'node scripts/test-suite.mjs api', 'test:e2e': 'node scripts/test-suite.mjs browser' } }),
  });
  const run = (script, ...args) => spawnSync(process.execPath, [join(site.root, `scripts/${script}.mjs`), ...args], { cwd: site.root, encoding: 'utf8', env });
  const recorded = run('test-record');
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  const { stdout } = run('go-live');
  assert.match(stdout, /NOT READY {2}npm test left out 1 test files \(test\/security\.test\.mjs\)/);
  assert.match(stdout, /NOT READY {2}The live site's own settings have changed/); assert.match(stdout, /scripts\/test-suite\.mjs added/);
});

test('shipped database changes stay as they are and new ones go at the end', async () => {
  const add = line => ({ 'src/schema.ts': SCHEMA.replace('\n];', `\n  ${line}\n];`) });
  assert.deepEqual(compared({}), { problems: [], added: [] });
  assert.deepEqual(compared({ 'src/schema.ts': SCHEMA.replace('  { id: 2', '\n  // a note\n    { id: 2'), 'src/tabs.ts': FILES['src/tabs.ts'].replace('unrelated = 1', 'unrelated = 3') }).problems, [], 'comments, layout and unrelated code');
  const next = compared(add('{ id: 4, name: "Next", run: async env => { await env.DB.prepare("CREATE TABLE next (id TEXT)").run(); } },'));
  assert.deepEqual([next.problems, next.added.map(m => [m.id, m.name, m.removes])], [[], [[4, 'Next', false]]]);
  for (const [change, expected] of [
    [{ 'src/schema.ts': SCHEMA.replace('prepare(TABLE)', 'prepare(TABLE + "")') }, /Migration 1 \(First\) was changed/],
    [{ 'src/tabs.ts': FILES['src/tabs.ts'].replace('at INTEGER', 'at TEXT') }, /Migration 1 \(First\) was changed/], // two steps away
    [{ 'src/tabs.ts': FILES['src/tabs.ts'].replace('TABLE tabs', 'TABLE tab') }, /Migration 2 \(Tabs\) was changed/],
    [{ 'src/later.ts': FILES['src/later.ts'].replace('later (', 'much_later (') }, /Migration 3 \(Later\) was changed/],
    [{ 'src/schema.ts': SCHEMA.replace('"Tabs"', '"Tab"') }, /Migration 2 \(Tabs\) is no longer in its place/],
    [{ 'src/schema.ts': SCHEMA.replace(/ {2}\{ id: 3.*\n/, '') }, /Migration 3 \(Later\) has been removed/],
    [{ 'src/schema.ts': SCHEMA.replace('docs (id TEXT)', 'docs (id TEXT, at INTEGER)') }, /starting tables .* new migration instead/],
    [add('{ id: 6, name: "Gap", run: migrateTabs },'), /Migration 6 \(Gap\) should be number 4/],
  ]) assert.match(compared(change).problems.join('\n'), expected);

  // However it is written: COLUMN can be left out, and the words can be apart.
  const removes = sql => compared(add(`{ id: 4, name: "Next", run: async env => { const T = "tabs"; await env.DB.batch([${sql}]); } },`)).added[0].removes;
  for (const sql of ['"ALTER TABLE tabs DROP COLUMN id"', '"ALTER TABLE tabs DROP id"', '"ALTER TABLE tabs RENAME id TO code"', '"alter table tabs rename to tallies"', '`ALTER TABLE ${T} DROP id`', '"ALTER TABLE " + T + " RENAME id TO code"',
    "`ALTER TABLE \"tabs\"\n  DROP id`", '"ALTER TABLE main.tabs DROP id"', '"DROP TABLE tabs"', '"DROP VIEW IF EXISTS tallies"']) assert.equal(removes(sql), true, sql);
  for (const sql of ['"ALTER TABLE tabs ADD COLUMN drop_at INTEGER"', '"ALTER TABLE tabs ADD at INTEGER", "DROP INDEX old_tabs"', '"ALTER TABLE tabs ADD a TEXT; DROP TRIGGER old"', '"CREATE TABLE next (id TEXT)"']) assert.equal(removes(sql), false, sql);

  const site = repository();
  site.commit(add('{ id: 4, name: "Tidy", run: async env => { await env.DB.prepare("ALTER TABLE tabs DROP COLUMN id").run(); } },'));
  assert.match((await site.report()).problems.join(), /Migration 4 \(Tidy\) removes or renames something.*--expect=migration:4/);
  const { text } = await site.report({ expect: ['migration:4'] });
  assert.match(text, /OK {9}1 new database change will run on the live site by itself.*\n\s+New: 4, Tidy/);
  site.commit({ 'src/schema.ts': 'export const nothing = 1;\n' });
  assert.match((await site.report()).problems.join(), /Couldn't find the list MIGRATIONS/);
});

test('this repository\'s own database changes can all be read', () => {
  const read = path => { try { return readFileSync(join(ROOT, path), 'utf8'); } catch { return null; } };
  const { migrations, tables } = readMigrations(read);
  assert.deepEqual(migrations.map(m => m.id), migrations.map((_, i) => i + 1));
  assert.ok(migrations.length >= 128); assert.ok(tables.length > 20);
  assert.ok(migrations.every(m => /\b(?:CREATE|ALTER|UPDATE|INSERT|DELETE)\b/.test(m.code)), 'each one\'s SQL is found, wherever it is kept');
  // docs/staging.md says going back to an older version keeps working, because nothing it uses is taken away.
  assert.deepEqual(migrations.filter(m => m.removes).map(m => m.id), []);
});

test('a change to how the live site is set up must be named', async () => {
  const site = repository();
  site.commit({
    'wrangler.jsonc': '{ "name": "live", "vars": { "HOST": "example.com", "WHATSAPP_ID": "654321", "NEW": "x" }, "define": { "A": "1" } }\n',
    '.github/workflows/test.yml': 'name: Nothing\n', 'scripts/deploy-production.mjs': '// different\n',
  });
  const names = ['.github/workflows/test.yml', 'define.A', 'routes', 'scripts/deploy-production.mjs', 'vars.NEW', 'vars.WHATSAPP_ID'];
  const { problems } = await site.report();
  const settings = problems.find(p => /own settings have changed/.test(p));
  for (const name of names) assert.ok(settings.includes(name), name);
  assert.match(settings, /routes removed/); assert.match(settings, /vars\.NEW added/);
  assert.doesNotMatch(settings, /654321|123456/, 'names, never values');
  assert.match((await site.report({ expect: names.slice(1) })).problems.join(), /test\.yml changed (?!\(expected)/);
  assert.match((await site.report({ expect: names })).text, /OK {9}The live site's settings changed only as expected/);
  site.commit({ ...FILES, 'wrangler.jsonc': '{\n  "routes": [{ "pattern": "example.com" }], "name": "live",\n  "vars": { "WHATSAPP_ID": "123456", "HOST": "example.com" }\n}\n' });
  assert.match((await site.report()).text, /The live site's settings are unchanged/, 'order and layout');
});

test('everything that builds the live site, or runs its tests, is among the files watched', () => {
  const found = new Set(), follow = path => {
    if (found.has(path)) return;
    found.add(path);
    for (const [, name] of readFileSync(join(ROOT, path), 'utf8').matchAll(/['"](?:\.\/|scripts\/)?([\w-]+\.mjs)['"]/g)) if (existsSync(join(ROOT, 'scripts', name))) follow('scripts/' + name);
  };
  follow('scripts/deploy-production.mjs'); follow('scripts/test-suite.mjs');
  assert.ok(found.size >= 9, [...found].join()); assert.ok(found.has('scripts/verify-release-assets.mjs'));
  const none = { paths: new Set(), read: () => null }, all = { paths: found, read: path => found.has(path) ? 'text' : null };
  assert.deepEqual(liveChanges(none, all).map(c => c.name).sort(), [...found].sort());
});

test('the real live build has staging switched off, and the check notices when it isn\'t', { timeout: 300_000 }, async () => {
  const commit = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const built = await buildLive(ROOT, commit);
  const reading = 'typeof STRANGERS_STAGING !== "undefined" && STRANGERS_STAGING === true';
  assert.equal(stagingInCode(built, built.code.includes(reading)), null);
  assert.equal(await stagingInUse(built), null);

  // Built as staging's is, with the switch decided.
  const { bundleWorker } = await import('./staging-fixture.mjs');
  const { outputFiles: [{ text: code }] } = await bundleWorker(stagingConfig(await readProduction()).define);
  assert.match(stagingInCode({ ...built, code }, true), /isn't as expected/);
  assert.match(await stagingInUse({ ...built, code }), /asked for staging's passcode/);
  assert.match(stagingInCode({ code: reading, config: { define: { X: '1' } } }, true), /sets build constants/);
  assert.match(stagingInCode({ code: reading + '; if (env.STRANGERS_STAGING) open();', config: {} }, true), /isn't as expected/);
  assert.match(stagingInCode({ code: reading, config: {} }, false), /isn't in this version/);
});
