// Optional workspace test. Build revlet-migrator first, then run inside revlet
// with node --import tsx --test tests/migration-worker.integration.cjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('signed worker lifecycle through the real console callback with in-memory storage', async t => {
  const { ControlPlaneClient } = await import('../../revlet-migrator/dist/control-plane-client.js');
  const { processJob } = await import('../../revlet-migrator/dist/process-job.js');
  const { MAX_ATTEMPTS } = await import('../../revlet-migrator/dist/queue.js');
  const secret = randomUUID();
  process.env.MIGRATION_WORKER_HMAC_SECRET = secret;
  const enqueuedAt = new Date().toISOString();
  const job = { orgId: 'org', taskId: 'task', batchId: 'batch', type: 'SYNC_MAILBOX', enqueuedAt };
  const batch = { status: 'queued', sourceType: 'imap', stats: {
    totalMailboxes: 1, failedMailboxes: 0, completedMailboxes: 0,
  } };
  const task = { status: 'queued', enqueuedAt, targetUserId: 'user', targetEmail: 'a@example.test' };
  const rows = { batch, task, org: { mailServiceActive: true }, user: {
    primaryEmail: task.targetEmail, status: 'active', stalwartAccountId: 'account',
  }, migration_batch: {}, 'example.test': { orgId: 'org' } };
  const snapshot = id => ({ id, exists: !!rows[id], data: () => ({ ...rows[id] }),
    get: key => key.split('.').reduce((v,k) => v?.[k], rows[id]) });
  const nonces = new Set();
  function doc(id) {
    return { id, collection, get: async () => snapshot(id), create: async () => {
      assert.ok(!nonces.has(id));
      nonces.add(id);
    } };
  }
  function collection() { return { doc }; }
  const adminDb = { collection, runTransaction: async fn => fn({
    getAll: async (...refs) => refs.map(ref => snapshot(ref.id)),
    get: ref => snapshot(ref.id),
    update: (ref, fields) => {
      for (const [path, value] of Object.entries(fields)) {
        const parts = path.split('.');
        const key = parts.pop();
        parts.reduce((o,k) => o[k], rows[ref.id])[key] = value;
      }
    },
  }) };
  for (const [name, exports] of Object.entries({
    '@/firebase/admin': { adminDb },
    '@/lib/mail-internal': { findStalwartAccountByEmail: async () => ({ id: 'account' }) },
    '@/lib/security/encryption': { decryptToken: () => '{}' },
    '@/lib/security/secret-loader': { prepareCryptoSecrets: async () => {} },
  })) {
    const filename = require.resolve(name);
    require.cache[filename] = { exports, loaded: true, filename };
  }
  const { POST } = require('../src/app/api/migrations/worker-callback/route.ts');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://fixture.test/api/migrations/worker-callback');
    return POST(new Request(url, options));
  });
  const receipt = randomUUID();
  const cp = new ControlPlaneClient({ workerHmacSecret: secret, controlPlaneUrl: 'https://fixture.test' }, receipt);
  const lease = await cp.leaseTask('org', 'batch', 'task', enqueuedAt);
  assert.equal(lease.task.targetAccountId, 'account');
  await cp.heartbeat('org','batch','task');
  const archive = { offset: 3, migratedMessages: 1, skippedDuplicates: 0, migratedBytes: 77 };
  await cp.reportProgress({ ...job, status: 'syncing', progress: archive, watermark: { archive } });
  assert.deepEqual(task.watermark.archive, archive);
  assert.equal(batch.stats.migratedBytes, 77);
  const deadLetters = [];
  const redis = { eval: async (_, keys, args) => deadLetters.push([keys[4], args[0]]) };
  const exhaust = () => processJob(job, cp, redis, receipt, MAX_ATTEMPTS + 1, new AbortController().signal);
  await assert.rejects(exhaust, /Inactive lease/);
  assert.equal(deadLetters.length, 0);
  task.workerHeartbeatAt = new Date(Date.now() - 200_000).toISOString();
  assert.equal(await exhaust(), 'dead_lettered');
  assert.deepEqual(deadLetters, [['revlet:migration:dlq', receipt]]);
  assert.equal(batch.status, 'completed_with_errors');
  assert.equal(task.status, 'failed');
  await cp.reportExhausted('org', 'batch', 'task', enqueuedAt);
  assert.equal(batch.stats.failedMailboxes, 1);
  // Simulate the console's retry transition and redelivery of an old event.
  const retry = new Date(Date.now() + 1000).toISOString();
  Object.assign(task, { status: 'queued', enqueuedAt: retry });
  batch.status = 'running';
  batch.stats.failedMailboxes = 0;
  await cp.reportExhausted('org', 'batch', 'task', enqueuedAt);
  assert.equal(task.status, 'queued');
  const next = await cp.leaseTask('org', 'batch', 'task', retry);
  assert.deepEqual(next.task.watermark.archive, archive);
  await cp.reportProgress({ ...job, status: 'synced', progress: archive });
  assert.equal(batch.status, 'synced_awaiting_cutover');
  assert.equal(batch.stats.migratedMessages, 1);
  assert.equal(batch.stats.completedMailboxes, 1);
});
