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
  const [count, ttl, allowed] = await cache.eval<number[], [number, number, number]>(
    `local count = tonumber(redis.call('GET', KEYS[1]) or '0')
     local ttl = redis.call('TTL', KEYS[1])
     if ttl < 0 then
       redis.call('SET', KEYS[1], 1, 'EX', ARGV[1])
       return {1, tonumber(ARGV[1]), 1}
     end
     if count >= tonumber(ARGV[2]) then return {count, ttl, 0} end
     return {redis.call('INCR', KEYS[1]), ttl, 1}`,
    [redisKey], [windowSec, limit],
  );

  return {
    allowed: allowed === 1,
    remaining: Math.max(0, limit - count),
    retryAfterSec: allowed === 1 ? 0 : Math.max(1, ttl),
    resetAt: Date.now() + ttl * 1000,
    limit,
  };
}
