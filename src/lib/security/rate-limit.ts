import { adminDb } from '@/firebase/admin';
import crypto from 'crypto';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
  resetAt: number;
}

function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/**
 * Enforces a sliding-window rate limit using Firestore transactions.
 * Keys are hashed before storage — raw IPs/emails are never persisted.
 * Uses the existing `system/rateLimits/{bucket}/{hash}` document pattern.
 */
export async function enforceRateLimit(params: {
  key: string;                      // raw identifier (UID or hashed IP)
  limit: number;                  // max requests per window
  windowSec: number;              // window size in seconds
  bucket?: string;                // Firestore sub-collection bucket (default 'general')
}): Promise<RateLimitResult> {
  const { key, limit, windowSec, bucket = 'general' } = params;
  const hashedKey = hashKey(key);
  const ref = adminDb.collection('system').doc('rateLimits').collection(bucket).doc(hashedKey);
  const now = Date.now();
  const windowMs = windowSec * 1000;
  const resetAt = now + windowMs;

  const result = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.data();
    const expired = !prev || now >= Number(prev.resetAt || 0);
    const nextReset = expired ? resetAt : Number(prev.resetAt || 0);
    const count = expired ? 0 : Number(prev.count || 0);

    if (count >= limit) {
      return { allowed: false, remaining: 0, retryAfterSec: Math.ceil((nextReset - now) / 1000), resetAt: nextReset };
    }

    tx.set(
      ref,
      {
        count: count + 1,
        resetAt: nextReset,
        expireAt: new Date(nextReset + windowMs), // Firestore TTL: auto-delete after window + slack
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return { allowed: true, remaining: limit - count - 1, retryAfterSec: 0, resetAt: nextReset };
  });

  return {
    allowed: result.allowed,
    limit,
    remaining: result.remaining,
    retryAfterSec: result.retryAfterSec,
    resetAt: result.resetAt,
  };
}
