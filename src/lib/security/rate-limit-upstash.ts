import { cache, hashKey } from '@/lib/cache/upstash';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  resetAt: number;
}

export async function enforceRateLimit(params: {
  key: string;
  limit: number;
  windowSec: number;
  bucket?: string;
}): Promise<{
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  resetAt: number;
}> {
  const { key, limit, windowSec, bucket = 'general' } = params;
  const hashedKey = hashKey(key);
  const redisKey = `ratelimit:${params.bucket || 'general'}:${hashKey(params.key)}`;
  const resetAt = Date.now() + params.windowSec * 1000;

  const count = await cache.incr(`ratelimit:${params.bucket || 'general'}:${hashKey(params.key)}`);
  if (count === 1) await cache.pexpire(key, params.windowSec * 1000);

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSec: Math.ceil((await cache.ttl(key)) / 1000),
    resetAt,
    limit,
  };
}