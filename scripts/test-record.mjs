// Runs the whole test suites and keeps a record of the result for the commit they ran on, for the go-live check
// (scripts/go-live.mjs, docs/staging.md).
//
//   npm run test:record                 npm test, then npm run test:e2e
//   npm run test:record -- api          npm test only
//   npm run test:record -- browser      npm run test:e2e only
//
// The records are kept inside .git, so they can't be committed. Each names its commit, whether anything was
// uncommitted before or after, every test file that ran, and the counts. Anything short of a complete, passing run of
// that exact commit is refused by recordProblem below.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { suiteFiles } from './test-suite.mjs';

export const SUITES = {
  api: { command: 'npm test', args: ['test'] },
  browser: { command: 'npm run test:e2e', args: ['run', 'test:e2e'] },
};
const VERSION = 1;

/** Git without its habit of refreshing files in .git while only looking. */
export const git = (root, args, options) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
});
export const uncommitted = root => git(root, ['status', '--porcelain', '--untracked-files=normal']).split('\n').filter(Boolean);
const head = root => git(root, ['rev-parse', 'HEAD']).trim();

export const recordPath = (root, commit, suite) =>
  join(resolve(root, git(root, ['rev-parse', '--git-common-dir']).trim()), 'strangers-tests', `${commit}-${suite}.json`);

// Catches a cut-off or hand-edited file. It isn't a signature.
const seal = record => createHash('sha256').update('strangers-test-record\0' + JSON.stringify({ ...record, seal: undefined })).digest('hex');

export function readRecord(root, commit, suite) {
  try { return JSON.parse(readFileSync(recordPath(root, commit, suite), 'utf8')); } catch (error) { return error.code === 'ENOENT' ? null : {}; }
}

/** Why a record doesn't show that the whole suite passed on this commit, or null when it does. */
export function recordProblem(record, { commit, suite, files }) {
  const { command } = SUITES[suite];
  if (!record) return `${command} has no record for this commit. Run npm run test:record -- ${suite}.`;
  const again = ` Run npm run test:record -- ${suite} again.`;
  if (record.version !== VERSION || record.seal !== seal(record)) return `The record of ${command} is damaged or was edited.${again}`;
  if (record.commit !== commit || record.suite !== suite) return `The record of ${command} is for something else.${again}`;
  if (record.dirty) return `${command} ran with changes that weren't committed, so it doesn't show that this commit works.${again}`;
  const { counts } = record;
  if (!counts) return `${command} didn't finish.${again}`;
  if (record.exitCode !== 0 || !record.passed || counts.failed || counts.cancelled || !(counts.passed > 0)) {
    return `${command} failed: ${counts.failed} of ${counts.tests} tests${record.failed.length ? ` (${record.failed.slice(0, 3).join('; ')}${record.failed.length > 3 ? '; …' : ''})` : ''}. Put them right first.`;
  }
  const missing = files.filter(file => !record.files.includes(file));
  if (missing.length || !files.length) return `${command} left out ${missing.length} test files (${missing.slice(0, 3).join(', ')}).${again}`;
  return null;
}

export function recordSuite(suite, root) {
  const { command, args } = SUITES[suite];
  const commit = head(root), before = uncommitted(root);
  if (before.length) console.warn(`${before.length} files aren't committed, so this run won't count towards going live.`);
  const path = recordPath(root, commit, suite);
  rmSync(path, { force: true }); // an earlier pass must not stand for a run that is stopped part way
  const work = mkdtempSync(join(tmpdir(), 'strangers-test-record-'));
  const results = join(work, 'results.json'), startedAt = new Date().toISOString();
  try {
    const run = spawnSync('npm', args, { cwd: root, stdio: 'inherit', env: { ...process.env, STRANGERS_TEST_RESULTS: results } });
    if (run.error) throw run.error;
    const saved = existsSync(results) ? JSON.parse(readFileSync(results, 'utf8') || '{}') : {};
    const { counts = null, files = [], failed = [], skipped = [] } = saved;
    const record = {
      version: VERSION, suite, command, commit, dirty: before.length > 0 || uncommitted(root).length > 0 || head(root) !== commit,
      startedAt, finishedAt: new Date().toISOString(), node: process.version, exitCode: run.status,
      passed: run.status === 0 && counts !== null && counts.failed === 0 && counts.cancelled === 0 && counts.passed > 0,
      counts, files: files.map(file => relative(root, file)).sort(), failed, skipped,
    };
    record.seal = seal(record);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path + '.new', JSON.stringify(record, null, 1));
    renameSync(path + '.new', path);
    return record;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function main(args) {
  const suites = args.length ? args : Object.keys(SUITES);
  if (suites.some(suite => !Object.hasOwn(SUITES, suite))) throw new Error('Use api, browser, or nothing for both. Tests can\'t be picked out for a record.');
  const narrowed = process.env.STRANGERS_TEST_SHARD || /--test-(?:shard|name-pattern|skip-pattern|only)/.exec(process.env.NODE_OPTIONS ?? '')?.[0];
  if (narrowed) throw new Error('A record needs the whole suite. Remove STRANGERS_TEST_SHARD, or the test choice in NODE_OPTIONS.');
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  for (const suite of suites) {
    const record = recordSuite(suite, root);
    const problem = recordProblem(record, { commit: record.commit, suite, files: suiteFiles(suite, root) });
    console.log(problem ?? `Recorded: ${record.command} passed for ${record.commit.slice(0, 8)}, ${record.counts.passed} tests in ${record.files.length} files.`);
    if (problem) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
