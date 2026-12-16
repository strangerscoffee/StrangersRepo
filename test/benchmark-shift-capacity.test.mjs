import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, summary } from '../scripts/benchmark-shift-capacity.mjs';

test('shift benchmark runs bounded workloads and never accepts a deployment URL', () => {
  assert.deepEqual(plan([]), { sizes: [10,150], rounds: 3, conditional: true, burst: false });
  assert.deepEqual(plan(['--burst']), { sizes: [250], rounds: 1, conditional: true, burst: true });
  assert.deepEqual(plan(['--smoke', '--legacy']), { sizes: [10], rounds: 1, conditional: false, burst: false });
  assert.equal(plan(['--minutes=480']).minutes, 480);
  assert.deepEqual(plan(['--people=250']).sizes, [10, 250]);
  assert.deepEqual(plan(['--minutes=1', '--people=200']).sizes, [10, 200]);
  for (const args of [['--people=251'], ['--people=25'], ['--people=0'], ['--people=NaN'], ['--people=40','--burst']])
    assert.throws(() => plan(args));
  for (const args of [['--minutes=0'], ['--minutes=481'], ['--minutes=1', '--smoke'], ['--burst', '--rounds=1'], ['--rounds=0'], ['--rounds=11'], ['--rounds=2.5'],
    ['--burst', '--smoke'], ['https://example.test'], ['--url=https://example.test']]) {
    assert.throws(() => plan(args));
  }
});

test('shift benchmark reports nearest-rank latencies and accounts separately for failed requests', () => {
  const results = Array.from({ length: 100 }, (_, i) => ({ ms: 100 - i, bytes: 42 }));
  assert.deepEqual(summary([...results, { ms: 0, error: 'HTTP 500', bytes: 0 }]),
    { requests: 101, errors: 1, p50ms: 50, p95ms: 95, p99ms: 99, bytes: 4200 });
  assert.deepEqual(summary([{ error: 'timeout', bytes: 0 }]),
    { requests: 1, errors: 1, p50ms: null, p95ms: null, p99ms: null, bytes: 0 });
});
