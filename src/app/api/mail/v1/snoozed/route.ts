import { createHash, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

const collection = () => adminDb.collection('mailSnoozes');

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
  const due = await collection().where('checkAt', '<=', Date.now()).orderBy('checkAt').limit(24).get();
  return NextResponse.json({ ok: true, jobs: due.docs.map((doc) => ({ ...doc.data(), id: doc.id })) });
}

export async function PATCH(req: NextRequest) {
  if (!authorized(req)) return denied();
  const body = await req.json().catch(() => null);
  if (!body || typeof body.id !== 'string' || !/^[a-f0-9]{64}$/.test(body.id)
    || typeof body.complete !== 'boolean') return invalid();
  const ref = collection().doc(body.id);
  if (body.complete) {
    await ref.delete();
  } else {
    await adminDb.runTransaction(async (tx) => {
      const item = await tx.get(ref);
      if (item.exists) tx.update(ref, { checkAt: Date.now() + 60_000 });
    });
  }
  return NextResponse.json({ ok: true });
}
