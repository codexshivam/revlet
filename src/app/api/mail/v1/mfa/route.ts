import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { mailboxMfa, sealSecrets } from '@/lib/mail-mfa-record';
import { decryptToken } from '@/lib/security/encryption';
import { z } from 'zod';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

const secret = z.string().regex(/^[A-Z2-7]{16,128}$/).nullable();
const recordSchema = z.object({
  totpEnabled: z.boolean(), totpSecret: secret, totpPendingSecret: secret,
  totpEnrollment: z.object({ sessionId: z.string().min(1).max(128), expiresAt: z.number() }).nullable().optional(),
  lastTotpStep: z.number().int().nonnegative().nullable(),
  passkeys: z.array(z.object({
    id: z.string().min(1).max(2048), label: z.string().max(256), createdAt: z.string().max(64),
    publicKeySpki: z.string().max(8192).optional(), publicKeyAlgorithm: z.number().optional(),
    coseKey: z.string().max(8192).optional(), signCount: z.number().int().nonnegative().optional(),
  })).max(64),
  pendingChallenge: z.object({ challenge: z.string().max(128), type: z.enum(['get', 'create']), sessionId: z.string().min(1).max(128).optional(), expiresAt: z.number() }).nullable(),
  secondaryEmail: z.string().email().max(254).nullable(), secondaryEmailVerified: z.boolean(),
  pendingEmail: z.string().email().max(254).nullable(),
  secondaryOtpHash: z.string().max(128).nullable(), secondaryOtpExpiresAt: z.number().nullable(),
  secondaryOtpSessionId: z.string().min(1).max(128).nullable().optional(),
  backupCodes: z.array(z.object({ hash: z.string().max(128), usedAt: z.string().max(64).optional() })).max(32),
});

async function resolveMailbox(orgId: string, userId: string, email: string) {
  if (![orgId, userId].every(id => typeof id === 'string' && id && !id.includes('/'))) return null;
  const org = adminDb.collection('organizations').doc(orgId);
  const [o, u] = await adminDb.getAll(org, org.collection('mailUsers').doc(userId));
  if (!o.exists || o.get('mailServiceActive') !== true || String(o.get('status')).toLowerCase() === 'suspended' ||
      u.get('status') !== 'active' || u.get('deleted') || String(u.get('primaryEmail')).toLowerCase() !== email) return null;
  return { org, enforceMfa: Boolean(o.get('enforceMfa')) };
}

export async function GET(req: NextRequest) {
  await loadRuntimeSecret('TOKEN_ENCRYPTION_SECRET');
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const orgId = (req.nextUrl.searchParams.get('orgId') || '').trim();
    const email = (req.nextUrl.searchParams.get('email') || '').toLowerCase().trim();
    if (!orgId || !email) {
      return NextResponse.json({ ok: false, error: 'orgId and email are required' }, { status: 400 });
    }

    const userId = req.nextUrl.searchParams.get('userId') || '';
    const mailbox = await resolveMailbox(orgId, userId, email);
    if (!mailbox) return NextResponse.json({ ok: false }, { status: 403 });
    const { enforceMfa } = mailbox;
    const record = await mailboxMfa(mailbox.org, userId, email) || null;
    for (const key of ['totpSecret', 'totpPendingSecret']) {
      if (record?.[key]) record[key] = decryptToken(record[key]);
    }

    return NextResponse.json({
      ok: true,
      enforceMfa,
      record,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Failed to read MFA record' },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest) {
  await loadRuntimeSecret('TOKEN_ENCRYPTION_SECRET');
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : '';
    const email = typeof body.email === 'string' ? body.email.toLowerCase().trim() : '';
    const record = body.record && typeof body.record === 'object' ? body.record : null;

    if (!orgId || !email || !record) {
      return NextResponse.json(
        { ok: false, error: 'orgId, email, and record are required' },
        { status: 400 }
      );
    }

    const mailbox = await resolveMailbox(orgId, body.userId, email);
    if (!mailbox) return NextResponse.json({ ok: false }, { status: 403 });
    const parsed = recordSchema.safeParse(record);
    if (!parsed.success || !Number.isSafeInteger(body.version)) return NextResponse.json({ ok: false }, { status: 400 });
    const ref = mailbox.org.collection('mailUserMfa').doc(body.userId);
    const saved = await adminDb.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if ((snap.data()?.version ?? 0) !== body.version) return false;
      tx.set(ref, { ...sealSecrets(parsed.data), email, mailboxId: body.userId, version: body.version + 1, updatedAt: new Date().toISOString() });
      return true;
    });
    if (!saved) return NextResponse.json({ ok: false, error: 'Security settings changed. Retry.' }, { status: 409 });
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Failed to persist MFA record' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  await loadRuntimeSecret('TOKEN_ENCRYPTION_SECRET');
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === 'string' ? body.action : '';

    if (action === 'send_email_otp') {
      const accountEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const targetEmail =
        typeof body.targetEmail === 'string' ? body.targetEmail.trim().toLowerCase() : '';
      const code = typeof body.code === 'string' ? body.code.trim() : '';

      if (!await resolveMailbox(body.orgId, body.userId, accountEmail)) return NextResponse.json({ ok: false }, { status: 403 });
      const strictEmailRe = /^[^\s@,;<>()[\]\\]+@[^\s@,;<>()[\]\\]+\.[^\s@,;<>()[\]\\]{2,}$/;
      if (!targetEmail || targetEmail.length > 254 || !strictEmailRe.test(targetEmail) || !/^\d{6}$/.test(code)) {
        return NextResponse.json(
          { ok: false, error: 'Valid targetEmail and 6-digit code are required' },
          { status: 400 }
        );
      }

      const sendRes = await sendRevletAccountEmail({
        to: targetEmail,
        subject: `${code} is your RevletMail verification code`,
        title: 'Verification Required',
        subtitle: 'Use this 6-digit verification code to verify your recovery email or complete 2-Step Verification in RevletMail.',
        otpCode: code,
        summaryLines: [
          'Enter the 6-digit verification code below in your active RevletMail session.',
          'For your security, this one-time code expires in 10 minutes.',
        ],
        details: [
          ...(accountEmail ? [{ label: 'Mailbox Account', value: accountEmail }] : []),
          { label: 'Recovery Email', value: targetEmail },
        ],
      });

      if (!sendRes.sent) {
        return NextResponse.json(
          { ok: false, sent: false, error: 'Failed to send verification code.' },
          { status: 502 }
        );
      }

      return NextResponse.json({
        ok: true,
        sent: true,
      });
    }

    return NextResponse.json({ ok: false, error: 'Unsupported action' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Failed to dispatch MFA email' },
      { status: 500 }
    );
  }
}
