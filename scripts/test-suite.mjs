import { spawnSync } from 'node:child_process';
import { globSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const suites = {
  api: ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', '--test', '--test-concurrency=2'],
  browser: ['--test', '--test-concurrency=3'],
};

export function suiteFiles(suite, cwd = process.cwd()) {
  if (!Object.hasOwn(suites, suite)) throw new Error('Choose the api or browser test suite.');
  const files = globSync('test/*.test.mjs', { cwd }).filter(file => /[/.\\]e2e\.test\.mjs$/.test(file) === (suite === 'browser'));
  if (suite === 'api') files.push(...globSync('integrations/*/test/*.test.mjs', { cwd }));
  if (!files.length) throw new Error('No test files found for ' + suite);
  return files.sort();
}

// Source size estimates the work in each file. Add a fixed startup cost so that
// a shard of short files doesn't spend most of the run starting fresh servers.
// No runtime history, cache contents or machine-specific timings affect selection.
export function splitSuite(files, count) {
  if (!Number.isSafeInteger(count) || count < 1 || count > files.length) throw new Error('Invalid shard count.');
  const shards = Array.from({ length: count }, () => ({ files: [], weight: 0 }));
  const tasks = [...files].sort().map(file => ({ file, weight: statSync(file).size + 12 * 1024 }));
  for (const task of tasks.sort((a, b) => b.weight - a.weight)) {
    const shard = shards.reduce((lightest, next) => next.weight < lightest.weight ? next : lightest);
    shard.files.push(task.file);
    shard.weight += task.weight;
  }
  return shards;
}

function run(suite, shard, args) {
  let files = suiteFiles(suite);
  if (shard !== undefined) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
    if (!match || Number(match[1]) > Number(match[2])) throw new Error('Expected a test shard such as 1/4.');
    files = splitSuite(files, Number(match[2]))[Number(match[1]) - 1].files;
    console.log(`Running ${suite} shard ${shard} with ${files.length} files`);
  }
  // scripts/test-record.mjs also wants the results in a file. Only this run writes there, not the tests' own processes.
  const results = process.env.STRANGERS_TEST_RESULTS;
  delete process.env.STRANGERS_TEST_RESULTS;
  const reporters = results ? ['--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=' + new URL('test-record-reporter.mjs', import.meta.url).href, '--test-reporter-destination=' + results] : [];
  const result = spawnSync(process.execPath, [...suites[suite], ...reporters, ...files, ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The protected workflow supplies Node's --test-shard flag. Apply it once
  // here so the child runner never splits an already balanced set of files.
  const options = process.env.NODE_OPTIONS ?? '';
  const shardFlag = /(?:^|\s)--test-shard=(\d+\/\d+)(?=\s|$)/;
  const inherited = options.match(shardFlag);
  if (inherited) process.env.NODE_OPTIONS = options.replace(shardFlag, '').trim();
  run(process.argv[2], process.env.STRANGERS_TEST_SHARD ?? inherited?.[1], process.argv.slice(3));
}
