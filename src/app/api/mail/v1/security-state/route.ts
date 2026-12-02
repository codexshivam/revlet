import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

function verifyInternalServiceSecret(req: NextRequest): boolean {
  const configuredSecret = (process.env.REVLET_MAIL_INTERNAL_SECRET || '').trim();
  if (!configuredSecret) return false;

  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!bearerToken) return false;

  try {
    const a = Buffer.from(configuredSecret, 'utf8');
    const b = Buffer.from(bearerToken, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// Only the authenticated mail service may change shared throttles and revocations.
export async function POST(req: NextRequest) {
  if (!verifyInternalServiceSecret(req)) return NextResponse.json({ ok: false }, { status: 401 });
  const body = await req.json();
  const { action, key, maxRequests, windowMs } = body;
  if ((action === 'limit' || action === 'clear-limit') && typeof key === 'string' && key.length <= 1024 &&
      Number.isInteger(maxRequests) && maxRequests > 0 && maxRequests <= 100 &&
      Number.isInteger(windowMs) && windowMs >= 1000 && windowMs <= 3600000) {
    const id = crypto.createHash('sha256').update(key).digest('hex');
    const ref = adminDb.collection('mailRateLimits').doc(id);
    const result = await adminDb.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (action === 'clear-limit') {
        if (snap.exists && snap.get('resetAt') === body.windowEnd) tx.delete(ref);
        return { allowed: true, retryAfterSec: 0 };
      }
      const now = Date.now();
      const prev = snap.data();
      const expired = !prev || now >= prev.resetAt;
      const resetAt = expired ? now + windowMs : prev.resetAt;
      const count = expired ? 0 : prev.count;
      if (count >= maxRequests) return { allowed: false, retryAfterSec: Math.ceil((resetAt - now) / 1000) };
      tx.set(ref, { count: count + 1, resetAt, expiresAt: new Date(resetAt) });
      return { allowed: true, retryAfterSec: 0, windowEnd: resetAt };
    });
    return NextResponse.json(result);
  }
  const { orgId, userId, jti } = body;
  if (![orgId, userId, jti].every(v => typeof v === 'string' && v && v.length < 512 && !v.includes('/')))
    return NextResponse.json({ ok: false }, { status: 400 });
  const org = adminDb.collection('organizations').doc(orgId);
  const user = org.collection('mailUsers').doc(userId);
  const revoked = user.collection('revokedMailSessions').doc(jti);
  if (action === 'revoke' && Number.isSafeInteger(body.exp)) {
    // Pending and upgraded cookies share a session ID and may have different expirations.
    const expiresAt = Math.max(body.exp, Date.now() + 30 * 86400_000);
    await revoked.set({ expiresAt: new Date(expiresAt) });
    return NextResponse.json({ ok: true });
  }
  if (action === 'check') {
    const [o, u, r] = await adminDb.getAll(org, user, revoked);
    const active = o.get('mailServiceActive') === true && String(o.get('status')).toLowerCase() !== 'suspended' &&
      u.get('status') === 'active' && !u.get('deleted') && !r.exists &&
      Number.isSafeInteger(body.iat) && body.iat > Math.max(u.get('sessionsRevokedAt') || 0, u.get('sessionRevokedAt') || 0);
    return NextResponse.json({ active, enforceMfa: Boolean(o.get('enforceMfa')) });
  }
  return NextResponse.json({ ok: false }, { status: 400 });
}
