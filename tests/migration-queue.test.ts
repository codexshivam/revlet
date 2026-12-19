import assert from 'node:assert/strict';
import test from 'node:test';
import { enqueueMigrationJobs, type MigrationQueueJob } from '../src/lib/migrations/queue-client';

test('migration publishes all chunks in order through one Redis transaction', async (t) => {
  // This test file runs in its own process. All requests terminate in the mock.
  process.env.UPSTASH_REDIS_REST_URL = 'https://queue.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  const requests: string[][][] = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://queue.example.test/multi-exec');
    const commands = JSON.parse(String(init.body));
    requests.push(commands);
    return Response.json(commands.map(() => ({result: 1})));
  });
  const jobs: MigrationQueueJob[] = Array.from({length: 201}, (_, i) => ({
    orgId: 'studio', batchId: 'import', taskId: String(i),
    type: 'SYNC_MAILBOX', enqueuedAt: '2026-12-01T12:00:00Z',
  }));
  assert.equal((await enqueueMigrationJobs([])).enqueued, 0);
  assert.equal((await enqueueMigrationJobs(jobs)).enqueued, jobs.length);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].map(cmd => cmd.length - 2), [100, 100, 1]);
  assert.deepEqual(requests[0].flatMap(cmd => cmd.slice(2).map(item => JSON.parse(item))), jobs);
  mock.mock.mockImplementation(async () => Response.json([{error: 'fixture failure'}]));
  await assert.rejects(enqueueMigrationJobs(jobs.slice(0, 1)));
});
