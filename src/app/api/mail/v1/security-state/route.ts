import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { z } from 'zod';
import { readBoundedJson } from '@/lib/security/request-json';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

const docId = z.string().min(1).max(511).regex(/^[^/]+$/).refine(id => id !== '.' && id !== '..');
const sessionFields = { orgId: docId, userId: docId, jti: docId };
const limitFields = {
  key: z.string().min(1).max(1024),
  maxRequests: z.number().int().min(1).max(100),
  windowMs: z.number().int().min(1000).max(3600000),
};
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const securityStateSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('limit'), ...limitFields }),
  z.object({ action: z.literal('clear-limit'), ...limitFields, windowEnd: timestamp }),
  z.object({ action: z.literal('revoke'), ...sessionFields, exp: timestamp }),
  z.object({ action: z.literal('check'), ...sessionFields, iat: timestamp }),
]);

// Only the authenticated mail service may change shared throttles and revocations.
export async function POST(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) return NextResponse.json({ ok: false }, { status: 401 });
  const json = await readBoundedJson(req, 8 * 1024);
  if (!json.ok) return json.response;
  const parsed = securityStateSchema.safeParse(json.data);
  if (!parsed.success) return NextResponse.json({ ok: false }, { status: 400 });
  const body = parsed.data;
  const { action } = body;
  if (action === 'limit' || action === 'clear-limit') {
    const { key, maxRequests, windowMs } = body;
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
  const org = adminDb.collection('organizations').doc(orgId);
  const user = org.collection('mailUsers').doc(userId);
  const revoked = user.collection('revokedMailSessions').doc(jti);
  if (action === 'revoke') {
    // Pending and upgraded cookies share a session ID and may have different expirations.
    const expiresAt = Math.max(body.exp, Date.now() + 30 * 86400_000);
    await revoked.set({ expiresAt: new Date(expiresAt) });
    return NextResponse.json({ ok: true });
  }
  if (action === 'check') {
    const [o, u, r] = await adminDb.getAll(org, user, revoked);
    const active = o.get('mailServiceActive') === true && String(o.get('status')).toLowerCase() !== 'suspended' &&
      u.get('status') === 'active' && !u.get('deleted') && !r.exists &&
      body.iat > Math.max(u.get('sessionsRevokedAt') || 0, u.get('sessionRevokedAt') || 0);
    const status = String(u.get('status') || '');
    const reason = !active && (status === 'paused' || status === 'suspended') ? status : undefined;
    return NextResponse.json({ active, enforceMfa: Boolean(o.get('enforceMfa')), reason });
  }
  return NextResponse.json({ ok: false }, { status: 400 });
}
