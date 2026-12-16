import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitSuite, suiteFiles } from '../scripts/test-suite.mjs';

test('all CI shards together run exactly the full API and browser suites once', () => {
  const expected = {
    api: ['test/!(*.e2e|e2e).test.mjs', 'integrations/*/test/*.test.mjs'],
    browser: ['test/e2e.test.mjs', 'test/*.e2e.test.mjs'],
  };
  for (const [suite, patterns] of Object.entries(expected)) {
    const files = suiteFiles(suite);
    const shards = splitSuite(files, 4);
    assert.deepEqual(files, patterns.flatMap(pattern => globSync(pattern)).sort());
    assert.deepEqual(shards.flatMap(shard => shard.files).sort(), files);
    assert.deepEqual(splitSuite(files.reverse(), 4), shards);
    assert.ok(shards.every(shard => shard.files.length > 0));
  }
  assert.throws(() => splitSuite([], 4), /Invalid shard/);
  assert.throws(() => suiteFiles('unknown'), /test suite/);
});

test('the shard launcher propagates test failures and rejects invalid shard numbers', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'strangers-shard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'test', 'first.e2e.test.mjs'), 'throw new Error("fixture test failure");');
  writeFileSync(join(cwd, 'test', 'second.e2e.test.mjs'), 'console.log("fixture passed");');
  const script = fileURLToPath(new URL('../scripts/test-suite.mjs', import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = shard => spawnSync(process.execPath, [script, 'browser'], {
    cwd, env: { ...env, STRANGERS_TEST_SHARD: shard }, encoding: 'utf8',
  });
  const failed = run('1/2');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /fixture test failure/);
  assert.doesNotMatch(failed.stdout, /fixture passed/);
  assert.equal(run('2/2').status, 0);
  delete env.STRANGERS_TEST_SHARD;
  const fromWorkflow = spawnSync(process.execPath, [script, 'browser'], {
    cwd, env: { ...env, NODE_OPTIONS: '--no-warnings --test-shard=2/2' }, encoding: 'utf8',
  });
  assert.equal(fromWorkflow.status, 0, fromWorkflow.stderr);
  assert.match(fromWorkflow.stdout, /fixture passed/);
  assert.doesNotMatch(fromWorkflow.stdout, /fixture test failure/);
  assert.match(run('3/2').stderr, /Expected a test shard/);
});
