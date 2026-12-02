import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

const collection = () => adminDb.collection('mailSnoozes');
const MAX_SNOOZE_ATTEMPTS = 10;

function authorized(req: NextRequest) {
  const secret = process.env.REVLET_MAIL_INTERNAL_SECRET?.trim();
  const header = req.headers.get('authorization');
  if (!secret || !header?.startsWith('Bearer ')) return false;
  const expected = Buffer.from(secret);
  const actual = Buffer.from(header.slice(7));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const denied = () => NextResponse.json({ ok: false }, { status: 401 });
const invalid = () => NextResponse.json({ ok: false }, { status: 400 });

export async function POST(req: NextRequest) {
  if (!authorized(req)) return denied();
  const body = await req.json().catch(() => null);
  if (!body || typeof body.accountId !== 'string' || body.accountId.length > 256 || !body.accountId
    || !Array.isArray(body.emailIds) || !body.emailIds.length || body.emailIds.length > 250
    || !body.emailIds.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256)
    || !Number.isSafeInteger(body.until) || body.until <= Date.now()
    || body.until > Date.now() + 366 * 86_400_000) return invalid();
  const batch = adminDb.batch();
  const expireAt = new Date(body.until + 30 * 86_400_000);
  // Give the mailbox move time to commit before the first scheduled check.
  const checkAt = Math.max(body.until, Date.now() + 60_000);
  for (const emailId of new Set<string>(body.emailIds)) {
    const id = createHash('sha256').update(JSON.stringify([body.accountId, emailId, body.until])).digest('hex');
    batch.set(collection().doc(id), { accountId: body.accountId, emailId, until: body.until, checkAt, expireAt });
  }
  await batch.commit();
  return NextResponse.json({ ok: true });
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return denied();
  const now = Date.now();
  const due = await collection().where('checkAt', '<=', now).orderBy('checkAt').limit(24).get();
  const claimed = (
    await Promise.all(
      due.docs.map(({ ref }) =>
        adminDb.runTransaction(async (tx) => {
          const fresh = await tx.get(ref);
          if (!fresh.exists) return null;
          const d = fresh.data() || {};
          if (typeof d.checkAt === 'number' && d.checkAt > now) return null;
          const prevAttempts = Number(d.attempts || 0);
          if (prevAttempts >= MAX_SNOOZE_ATTEMPTS) {
            tx.delete(ref);
            return null;
          }
          const claimId = randomUUID();
          const attempts = prevAttempts + 1;
          tx.update(ref, {
            status: 'dispatching',
            claimId,
            attempts,
            checkAt: now + 5 * 60_000,
          });
          return { ...d, id: fresh.id, status: 'dispatching', claimId, attempts };
        })
      )
    )
  ).filter(Boolean);
  return NextResponse.json({ ok: true, jobs: claimed });
}

export async function PATCH(req: NextRequest) {
  if (!authorized(req)) return denied();
  const body = await req.json().catch(() => null);
  if (!body || typeof body.id !== 'string' || !/^[a-f0-9]{64}$/.test(body.id)
    || typeof body.complete !== 'boolean') return invalid();
  const claimId = typeof body.claimId === 'string' ? body.claimId : '';
  const ref = collection().doc(body.id);
  const outcome = await adminDb.runTransaction(async (tx) => {
    const item = await tx.get(ref);
    if (!item.exists) return 'ok' as const;
    const d = item.data() || {};
    if (String(d.claimId || '') !== claimId || !claimId) {
      return 'conflict' as const;
    }
    if (body.complete) {
      tx.delete(ref);
      return 'ok' as const;
    }
    const attempts = Number(d.attempts || 1);
    if (attempts >= MAX_SNOOZE_ATTEMPTS) {
      tx.delete(ref);
      return 'ok' as const;
    }
    const backoffMinutes = Math.min(30, 2 ** Math.min(attempts, 5));
    tx.update(ref, {
      status: 'pending',
      claimId: null,
      checkAt: Date.now() + backoffMinutes * 60_000,
    });
    return 'ok' as const;
  });
  if (outcome === 'conflict') {
    return NextResponse.json({ ok: false, error: 'Claim mismatch' }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}
