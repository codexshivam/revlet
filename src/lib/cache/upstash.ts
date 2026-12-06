import { Redis } from '@upstash/redis';
import crypto from 'crypto';

export const cache = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

export const CACHE_TTL = {
  dnsRecords: 300,      // 5 min
  orgConfig: 60,        // 1 min
  userProfile: 300,     // 5 min
  dmarcStats: 3600,     // 1 hour
  stalwartQueue: 30,    // 30 sec
  auth: 60,             // auth config only
} as const;

export function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export async function invalidateOrgCache(orgId: string): Promise<void> {
  if (!orgId || !process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return;
  try {
    await cache.del(`org:doc:${orgId}`);
  } catch {
    // Non-fatal cache invalidation error
  }
}

export async function getCached<T>(key: string, fetcher: () => Promise<T>, ttl: number): Promise<T> {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return fetcher();
  }
  try {
    const cached = await cache.get<T>(key);
    if (cached !== null && cached !== undefined) {
      return typeof cached === 'string' ? (JSON.parse(cached) as T) : cached;
    }
  } catch {
    // Fall through to fetcher on cache error
  }
  const data = await fetcher();
  try {
    if (data !== null && data !== undefined) {
      await cache.set(key, data, { ex: Math.floor(ttl) });
    }
  } catch {
    // Non-fatal cache write error
  }
  return data;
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