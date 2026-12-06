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
  const redisKey = `ratelimit:${bucket}:${hashKey(key)}`;
  const [count, ttl] = await cache.eval<[number], [number, number]>(
    `local count = redis.call('INCR', KEYS[1])
     local ttl = redis.call('TTL', KEYS[1])
     if ttl < 0 then
       redis.call('EXPIRE', KEYS[1], ARGV[1])
       ttl = tonumber(ARGV[1])
     end
     return {count, ttl}`,
    [redisKey], [windowSec],
  );

  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSec: ttl,
    resetAt: Date.now() + ttl * 1000,
    limit,
  };
}
