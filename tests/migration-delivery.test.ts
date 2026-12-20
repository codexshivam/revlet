import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveCheckpoint, exhaustedDelivery } from '../src/lib/migrations/delivery';

test('exhaustion fails exactly one mailbox and exposes batch retry only after all tasks settle', () => {
  const now = Date.now();
  const enqueuedAt = new Date(now - 300_000).toISOString();
  const task = { status: 'syncing', enqueuedAt, workerLeaseId: 'previous', workerHeartbeatAt: enqueuedAt };
  const batch = { status: 'running', stats: { totalMailboxes: 2, completedMailboxes: 1, failedMailboxes: 0 } };
  const update = exhaustedDelivery(batch, task, enqueuedAt, now);
  assert.ok(typeof update === 'object');
  assert.equal(update.batch.status, 'completed_with_errors');
  assert.equal(update.batch['stats.failedMailboxes'], 1);
  assert.equal(update.task.status, 'failed');
  assert.equal(update.task.workerLeaseId, null);
  assert.equal(exhaustedDelivery(batch, update.task, enqueuedAt, now), 'skip');
  assert.equal(exhaustedDelivery(batch, task, new Date(now).toISOString(), now), 'skip');
  assert.equal(exhaustedDelivery(batch, { ...task, workerHeartbeatAt: new Date(now).toISOString() }, enqueuedAt, now), 'busy');
  for (const status of ['paused', 'cancelled', 'completed']) {
    assert.equal(exhaustedDelivery({ ...batch, status }, task, enqueuedAt, now), 'skip');
  }
  const partial = exhaustedDelivery({ ...batch, stats: { ...batch.stats, totalMailboxes: 3 } }, task, enqueuedAt, now);
  assert.ok(typeof partial === 'object' && !partial.batch.status);
});

test('archive checkpoint accepts filtered offsets and rejects impossible counters', () => {
  const data = { offset: 15, migratedMessages: 10, skippedDuplicates: 2, migratedBytes: 234 };
  assert.deepEqual(archiveCheckpoint({ ...data, extra: true }), data);
  for (const offset of [11, -1, 2.3, Infinity, '15']) assert.equal(archiveCheckpoint({ ...data, offset }), null);
});
