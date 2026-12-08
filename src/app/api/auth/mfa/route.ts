import { prepareCryptoSecrets } from '@/lib/security/secret-loader';
import { log } from '@/lib/observability/logger';
import { NextRequest, NextResponse } from 'next/server';
import { adminAuth, adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { verifyMfaSessionToken } from '@/lib/mfa';
import { checkUserEnforceMfa, getPrivateMfaRef, readPrivateMfaState } from '@/lib/mfa-store';
import { mfaActionRate, mfaRequestSchema } from '@/lib/auth/mfa-request';
import { readBoundedJson } from '@/lib/security/request-json';
import { isSameOriginMfaRequest, LEGACY_MFA_SESSION_COOKIE, MFA_SESSION_COOKIE, secureMfaCookie } from '@/lib/security/mfa-cookie';
import { handleTotp } from '@/lib/auth/mfa-totp';
import { handlePasskey } from '@/lib/auth/mfa-passkey';
import { handleSecondaryEmail } from '@/lib/auth/mfa-secondary-email';
import { handleStepUp } from '@/lib/auth/mfa-step-up';

async function authenticateBearer(req: NextRequest) {
  const idToken = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '')?.[1];
  if (!idToken || idToken.length > 16_384) return null;
  try {
    return await adminAuth.verifyIdToken(idToken, true);
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const decoded = await authenticateBearer(req);
  if (!decoded) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });

  try {
    await prepareCryptoSecrets();
    const userRef = adminDb.collection('users').doc(decoded.uid);
    const [mfaState, passkeysSnap, enforceMfa, authUser] = await Promise.all([
      readPrivateMfaState(decoded.uid),
      userRef.collection('mfaPasskeys').get(),
      checkUserEnforceMfa(decoded.uid),
      adminAuth.getUser(decoded.uid).catch(() => null),
    ]);

    const passkeys = passkeysSnap.docs.map((d) => ({
      id: d.id,
      label: d.data().label || 'Passkey',
      createdAt: d.data().createdAt || '',
    }));

    const totpEnabled = Boolean(mfaState.totpEnabled && mfaState.totpSecret);
    const secondaryEmailVerified = Boolean(mfaState.secondaryEmailVerified && mfaState.secondaryEmail);
    const hasEnrolledMfa = totpEnabled || passkeys.length > 0 || secondaryEmailVerified;

    const mfaCookie = req.cookies.get(MFA_SESSION_COOKIE)?.value;
    const sessionPayload = verifyMfaSessionToken(mfaCookie, decoded.uid);
    const currentVersion = Number(mfaState.mfaSessionVersion) || 0;
    const tokensValidAfterMs = authUser?.tokensValidAfterTime
      ? Date.parse(authUser.tokensValidAfterTime)
      : 0;
    const mfaSessionVerified = Boolean(
      sessionPayload &&
        (sessionPayload.ver ?? 0) === currentVersion &&
        (!tokensValidAfterMs || sessionPayload.iat >= tokensValidAfterMs)
    );

    return NextResponse.json({
      ok: true,
      hasEnrolledMfa,
      enforceMfa,
      mfaSessionVerified,
      mfa: {
        totpEnabled,
        passkeys,
        secondaryEmail: mfaState.secondaryEmail || '',
        secondaryEmailVerified,
      },
    });
  } catch (err: any) {
    log('error', '[mfa] Failed to load MFA status:', { action: 'mfa', error: err });
    return NextResponse.json(
      { ok: false, error: 'Unable to load MFA verification status.' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  if (!isSameOriginMfaRequest(req)) return NextResponse.json({ ok: false }, { status: 403 });
  try {
    const decoded = await authenticateBearer(req);
    if (!decoded) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    await prepareCryptoSecrets();
    const uid = decoded.uid;
    const email = (decoded.email || '').toLowerCase();

    const json = await readBoundedJson(req, 48 * 1024);
    if (!json.ok) return json.response;
    const parsed = mfaRequestSchema.safeParse(json.data);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'Invalid MFA request.' }, { status: 400 });
    }
    const body = parsed.data;
    const { action } = body;
    const rate = mfaActionRate(action);
    const rl = await enforceRateLimit({ key: uid, ...rate, windowSec: 60 });
    if (!rl.allowed) {
      return NextResponse.json(
        { ok: false, error: 'Rate limited', retryAfterSec: rl.retryAfterSec },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
      );
    }

    const userRef = adminDb.collection('users').doc(uid);
    const privRef = getPrivateMfaRef(uid);

    const context = { req, body, decoded, uid, email, userRef, privRef };
    const result = action.startsWith('totp_') ? await handleTotp(context)
      : action.startsWith('passkey_') ? await handlePasskey(context)
        : action.startsWith('secondary_email_') ? await handleSecondaryEmail(context)
          : await handleStepUp(context);
    if (result) return result;
    return NextResponse.json({ ok: false, error: 'Unsupported action.' }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'CHALLENGE_EXPIRED') {
      return NextResponse.json({ ok: false, error: 'Passkey challenge expired.' }, { status: 400 });
    }
    if (msg === 'DUPLICATE_PASSKEY') {
      return NextResponse.json({ ok: false, error: 'This passkey is already registered on your account.' }, { status: 409 });
    }
    if (msg === 'UNKNOWN_PASSKEY') {
      return NextResponse.json({ ok: false, error: 'Unrecognized passkey credential.' }, { status: 403 });
    }
    if (msg.startsWith('VERIFY_FAILED:')) {
      return NextResponse.json({ ok: false, error: msg.slice('VERIFY_FAILED:'.length) }, { status: 403 });
    }
    if (msg.toLowerCase().includes('unauthorized') || msg.toLowerCase().includes('revoked')) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }
    log('error', '[mfa] Unexpected POST error:', { action: 'mfa', error: err });
    return NextResponse.json(
      { ok: false, error: 'Verification request could not be completed.' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  if (!isSameOriginMfaRequest(req)) return NextResponse.json({ ok: false }, { status: 403 });
  const res = NextResponse.json({ ok: true });
  res.cookies.set({ name: MFA_SESSION_COOKIE, value: '', maxAge: 0, path: '/', secure: secureMfaCookie, httpOnly: true, sameSite: 'lax' });
  if (secureMfaCookie) res.cookies.delete(LEGACY_MFA_SESSION_COOKIE);
  res.cookies.delete('revlet_session_hint');
  res.cookies.delete('revlet_last_org');
  return res;
}
