import { Redis } from '@upstash/redis';
import { ensureMigrationWorkerRunning } from './ecs-trigger';

export interface MigrationQueueJob {
  type: 'SYNC_MAILBOX' | 'DELTA_SYNC_MAILBOX' | 'CONTROL_SIGNAL';
  orgId: string;
  batchId: string;
  taskId?: string;
  signal?: 'PAUSE' | 'RESUME' | 'CANCEL';
  enqueuedAt: string;
}

const REDIS_QUEUE_KEY = 'revlet:migration:jobs';

function getRedisClient(): Redis | null {
  const url = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) return null;
  return new Redis({ url, token });
}

export function requireMigrationQueue(): Redis {
  const redis = getRedisClient();
  if (!redis) throw new Error('Migration Redis queue is not configured.');
  return redis;
}

export async function enqueueMigrationJobs(jobs: MigrationQueueJob[]) {
  const redis = requireMigrationQueue();
  if (!jobs.length) return { transport: 'redis' as const, enqueued: 0 };
  // Publish all chunks together so a failed later request cannot strand a partial batch.
  const transaction = redis.multi();
  for (let i = 0; i < jobs.length; i += 100) {
    transaction.rpush(REDIS_QUEUE_KEY, ...jobs.slice(i, i + 100).map(job => JSON.stringify(job)));
  }
  await transaction.exec();
  // Ensure the on-demand ECS migration worker is spun up if it was idle (desiredCount=0).
  ensureMigrationWorkerRunning().catch((err) => {
    console.warn('[revlet-migrator] On-demand ECS trigger notice:', err);
  });
  return { transport: 'redis' as const, enqueued: jobs.length };
}
