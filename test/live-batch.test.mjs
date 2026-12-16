import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveBatch } from '../src/liveBatch.ts';

test('250 notifications share one read, preserving the broadest subscriber scope', async () => {
  const reads = [];
  const batch = new LiveBatch(async trade => { reads.push(trade); }, async () => {});
  await Promise.all(Array.from({ length: 250 }, (_, i) => batch.enqueue(i !== 101)));
  assert.deepEqual(reads, [false]);
  await Promise.all([batch.enqueue(true), batch.enqueue(true)]);
  assert.deepEqual(reads, [false, true]);
});

test('a change during a slow read cannot be lost, superseded or delivered out of order', async () => {
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  const events = [];
  const batch = new LiveBatch(async trade => {
    if (trade) { started.resolve(); await held.promise; }
    events.push(trade);
  }, async () => {});
  const first = batch.enqueue(true);
  await started.promise;
  const second = batch.enqueue(false);
  assert.notEqual(first, second);
  assert.equal(batch.enqueue(true), second);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  held.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, [true, false]);
});

test('a failed snapshot is reported to all its callers and does not poison later notifications', async () => {
  let count = 0;
  const batch = new LiveBatch(async () => {
    if (++count === 1) throw new Error('read failed');
  }, async () => {});
  await Promise.all([assert.rejects(batch.enqueue(true), /read failed/), assert.rejects(batch.enqueue(false), /read failed/)]);
  await batch.enqueue(true);
  assert.equal(count, 2);
});
