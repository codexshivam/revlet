import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import {
  buildOtpAuthUri,
  createMfaSessionToken,
  createStepUpToken,
  generateTotpSecret,
  hashOtpCode,
  verifyMfaSessionToken,
  verifyOtpHash,
  verifyStepUpToken,
  verifyTotpCodeStep,
} from '@/lib/mfa';
import {
  isValidCredentialId,
  resolveExpectedRpId,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
} from '@/lib/webauthn-verify';
import {
  checkUserEnforceMfa,
  decryptMfaSecret,
  encryptMfaSecret,
  getEnrolledFactorCounts,
  getPrivateMfaRef,
  readPrivateMfaState,
} from '@/lib/mfa-store';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';

const MFA_SESSION_COOKIE = 'revlet_mfa_session';
const MAX_MFA_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const STRICT_EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;

function getEffectiveFailedAttempts(data: Record<string, any>, nowMs: number): number {
  if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil <= nowMs) {
    return 0;
  }
  return Number(data.mfaFailedAttempts) || 0;
}

function countFactorsFromSnapshot(
  privData: Record<string, any>,
  passkeyCount: number
): number {
  const hasTotp = Boolean(
    privData.totpEnabled && (privData.totpSecretEncrypted?.ciphertext || privData.totpSecret)
  );
  const hasSecondary = Boolean(privData.secondaryEmailVerified && privData.secondaryEmail);
  return (hasTotp ? 1 : 0) + passkeyCount + (hasSecondary ? 1 : 0);
}

async function sendMfaStatusEmail(params: {
  to: string;
  enabled: boolean;
}): Promise<void> {
  if (!params.to || !params.to.includes('@')) return;
  const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://app.revlet.me')
    .trim()
    .replace(/\/$/, '');

  await sendRevletAccountEmail(
    params.enabled
      ? {
          to: params.to,
          subject: '2-Step Verification (MFA) enrolled on your Revlet account',
          title: 'MFA Enrollment Confirmed',
          subtitle: `2-Step Verification (MFA) has been enabled on your Revlet account (${params.to}).`,
          summaryLines: [
            'Your Revlet account on app.revlet.me is now protected with Multi-Factor Authentication (MFA).',
            'If you did not enable 2-Step Verification, please review your security settings immediately.',
          ],
          ctaLabel: 'Manage Security Settings',
          ctaUrl: `${baseUrl}/management/settings`,
          regards: 'Regards, Revlet Account Team',
          securityNote:
            '2-Step Verification has already been enabled on your account. If you did not make this change, review your security settings immediately and contact hello@revlet.me.',
          details: [
            { label: 'Account Email', value: params.to },
            { label: 'Portal', value: 'app.revlet.me' },
            { label: 'Action Type', value: 'MFA Enrolled' },
          ],
        }
      : {
          to: params.to,
          subject: '2-Step Verification (MFA) disabled on your Revlet account',
          title: 'MFA Disabled',
          subtitle: `All 2-Step Verification (MFA) factors have been removed from your Revlet account (${params.to}).`,
          summaryLines: [
            'All Multi-Factor Authentication (MFA) factors have been removed from your Revlet account on app.revlet.me.',
            'If you did not disable 2-Step Verification, please secure your account and re-enable MFA immediately.',
          ],
          ctaLabel: 'Manage Security Settings',
          ctaUrl: `${baseUrl}/management/settings`,
          regards: 'Regards, Revlet Account Team',
          securityNote:
            'All 2-Step Verification factors have already been removed from your account. If you did not authorize this change, reset your password, re-enable MFA immediately, and contact hello@revlet.me.',
          details: [
            { label: 'Account Email', value: params.to },
            { label: 'Portal', value: 'app.revlet.me' },
            { label: 'Action Type', value: 'MFA Disabled' },
          ],
        }
  );
}

function setMfaSessionCookie(
  req: NextRequest,
  res: NextResponse,
  uid: string,
  email: string,
  method: 'totp' | 'passkey' | 'secondary_email' | 'firebase_mfa',
  ver = 0
): NextResponse {
  const isHttps =
    req.nextUrl.protocol === 'https:' ||
    req.headers.get('x-forwarded-proto') === 'https';
  const fourteenDays = 14 * 24 * 3600;
  const sessionToken = createMfaSessionToken({ uid, email, method, ver }, fourteenDays);
  res.cookies.set({
    name: MFA_SESSION_COOKIE,
    value: sessionToken,
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax',
    path: '/',
    maxAge: fourteenDays,
  });
  return res;
}

async function authenticateBearer(req: NextRequest) {
  const authHeader = req.headers.get('authorization') || '';
  const idToken = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!idToken) {
    throw new Error('Unauthorized: Missing credentials.');
  }
  // Revocation-aware token verification
  return await adminAuth.verifyIdToken(idToken, true);
}

function hasValidStepUp(body: any, uid: string): boolean {
  const token = typeof body?.stepUpToken === 'string' ? body.stepUpToken : '';
  return Boolean(verifyStepUpToken(token, uid));
}

export async function GET(req: NextRequest) {
  let decoded: Awaited<ReturnType<typeof authenticateBearer>>;
  try {
    decoded = await authenticateBearer(req);
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Unauthorized' },
      { status: 401 }
    );
  }

  try {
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
    console.error('[mfa] Failed to load MFA status:', err);
    return NextResponse.json(
      { ok: false, error: 'Unable to load MFA verification status.' },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const decoded = await authenticateBearer(req);
    const uid = decoded.uid;
    const email = (decoded.email || '').toLowerCase();

    // Rate limit: 10 MFA requests per minute per UID
    const rl = await enforceRateLimit({ key: `mfa:${uid}`, limit: 10, windowSec: 60, bucket: 'mfa' });
    if (!rl.allowed) {
      return NextResponse.json(
        { ok: false, error: 'Rate limited', retryAfterSec: rl.retryAfterSec },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
      );
    }

    const userRef = adminDb.collection('users').doc(uid);
    const privRef = getPrivateMfaRef(uid);
    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === 'string' ? body.action : '';

    if (action === 'totp_setup') {
      const counts = await getEnrolledFactorCounts(uid);
      if (counts.totalFactors > 0 && !hasValidStepUp(body, uid)) {
        return NextResponse.json(
          { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before modifying authenticator setup.' },
          { status: 403 }
        );
      }
      const secret = generateTotpSecret();
      await privRef.set(
        {
          totpPendingSecret: FieldValue.delete(),
          totpPendingSecretEncrypted: encryptMfaSecret(secret),
        },
        { merge: true }
      );
      return NextResponse.json({
        ok: true,
        secret,
        otpauthUri: buildOtpAuthUri(email || uid, secret, 'Revlet'),
      });
    }

    if (action === 'totp_enable') {
      const code = typeof body.code === 'string' ? body.code : '';
      const nowMs = Date.now();
      const counts = await getEnrolledFactorCounts(uid);
      const enableResult = await adminDb.runTransaction(async (tx) => {
        const freshPriv = await tx.get(privRef);
        const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
        if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
          return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
        }
        const pendingSecret = decryptMfaSecret(data.totpPendingSecretEncrypted, data.totpPendingSecret);
        const matchedStep = pendingSecret ? verifyTotpCodeStep(pendingSecret, code) : null;
        if (!pendingSecret || matchedStep === null) {
          const nextAttempts = getEffectiveFailedAttempts(data, nowMs) + 1;
          tx.set(
            privRef,
            {
              mfaFailedAttempts: nextAttempts,
              ...(nextAttempts >= MAX_MFA_ATTEMPTS ? { mfaLockedUntil: nowMs + LOCKOUT_MS } : {}),
            },
            { merge: true }
          );
          return { status: 'invalid' as const, locked: nextAttempts >= MAX_MFA_ATTEMPTS };
        }
        tx.set(
          privRef,
          {
            totpSecret: FieldValue.delete(),
            totpSecretEncrypted: encryptMfaSecret(pendingSecret),
            totpEnabled: true,
            totpPendingSecret: FieldValue.delete(),
            totpPendingSecretEncrypted: FieldValue.delete(),
            lastTotpStep: matchedStep,
            mfaFailedAttempts: 0,
            mfaLockedUntil: null,
          },
          { merge: true }
        );
        return { status: 'ok' as const, version: Number(data.mfaSessionVersion) || 0 };
      });

      if (enableResult.status === 'locked') {
        return NextResponse.json(
          { ok: false, error: `Too many failed MFA attempts. Try again in ${Math.ceil(enableResult.retryAfterSec / 60)} minute(s).` },
          { status: 429 }
        );
      }
      if (enableResult.status === 'invalid') {
        return NextResponse.json(
          {
            ok: false,
            error: enableResult.locked
              ? 'Too many failed MFA attempts. Account MFA verification locked for 15 minutes.'
              : 'Invalid 6-digit authenticator code.',
          },
          { status: enableResult.locked ? 429 : 400 }
        );
      }

      const hadEnrolledMfa = counts.totalFactors > 0;
      if (!hadEnrolledMfa) {
        try {
          await sendMfaStatusEmail({ to: email, enabled: true });
        } catch (mailErr) {
          console.error('[mfa] Failed to send MFA enrollment email (TOTP):', mailErr);
        }
      }
      return setMfaSessionCookie(req, NextResponse.json({ ok: true }), uid, email, 'totp', enableResult.version);
    }

    if (action === 'totp_disable') {
      const code = typeof body.code === 'string' ? body.code : '';
      const nowMs = Date.now();
      const enforceMfa = await checkUserEnforceMfa(uid);
      const stepUpOk = hasValidStepUp(body, uid);

      const disableResult = await adminDb.runTransaction(async (tx) => {
        const [freshPriv, pkSnap] = await Promise.all([
          tx.get(privRef),
          tx.get(userRef.collection('mfaPasskeys')),
        ]);
        const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
        const totalBefore = countFactorsFromSnapshot(data, pkSnap.size);

        if (!stepUpOk) {
          if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
            return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
          }
          const secret = decryptMfaSecret(data.totpSecretEncrypted, data.totpSecret);
          const matchedStep = secret && code ? verifyTotpCodeStep(secret, code) : null;
          const lastStep = typeof data.lastTotpStep === 'number' ? data.lastTotpStep : -1;
          if (!code) {
            return { status: 'step_up_required' as const };
          }
          if (matchedStep === null || matchedStep <= lastStep) {
            const nextAttempts = getEffectiveFailedAttempts(data, nowMs) + 1;
            tx.set(
              privRef,
              {
                mfaFailedAttempts: nextAttempts,
                ...(nextAttempts >= MAX_MFA_ATTEMPTS ? { mfaLockedUntil: nowMs + LOCKOUT_MS } : {}),
              },
              { merge: true }
            );
            return { status: 'invalid' as const, locked: nextAttempts >= MAX_MFA_ATTEMPTS };
          }
        }

        if (enforceMfa && totalBefore <= 1) {
          return { status: 'enforce_mfa_blocked' as const };
        }

        tx.set(
          privRef,
          {
            totpEnabled: false,
            totpSecret: FieldValue.delete(),
            totpSecretEncrypted: FieldValue.delete(),
            totpPendingSecret: FieldValue.delete(),
            totpPendingSecretEncrypted: FieldValue.delete(),
            mfaFailedAttempts: 0,
            mfaLockedUntil: null,
            mfaSessionVersion: FieldValue.increment(1),
          },
          { merge: true }
        );
        const totalAfter = countFactorsFromSnapshot({ ...data, totpEnabled: false }, pkSnap.size);
        return { status: 'ok' as const, totalBefore, totalAfter };
      });

      if (disableResult.status === 'locked') {
        return NextResponse.json(
          { ok: false, error: `Too many failed MFA attempts. Try again in ${Math.ceil(disableResult.retryAfterSec / 60)} minute(s).` },
          { status: 429 }
        );
      }
      if (disableResult.status === 'step_up_required') {
        return NextResponse.json(
          { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before disabling authenticator.' },
          { status: 403 }
        );
      }
      if (disableResult.status === 'invalid') {
        return NextResponse.json(
          {
            ok: false,
            error: disableResult.locked
              ? 'Too many failed MFA attempts. Account MFA verification locked for 15 minutes.'
              : 'Invalid or already-used authenticator code.',
          },
          { status: disableResult.locked ? 429 : 400 }
        );
      }
      if (disableResult.status === 'enforce_mfa_blocked') {
        return NextResponse.json(
          { ok: false, error: 'Your organization enforces 2-Step Verification. Enroll another factor before removing your last one.' },
          { status: 403 }
        );
      }

      if (disableResult.totalBefore > 0 && disableResult.totalAfter === 0) {
        try {
          await sendMfaStatusEmail({ to: email, enabled: false });
        } catch (mailErr) {
          console.error('[mfa] Failed to send MFA disabled email (TOTP):', mailErr);
        }
      }
      return NextResponse.json({ ok: true });
    }

    if (action === 'passkey_register_options') {
      const [counts, existingPasskeys] = await Promise.all([
        getEnrolledFactorCounts(uid),
        userRef.collection('mfaPasskeys').get(),
      ]);
      if (counts.totalFactors > 0 && !hasValidStepUp(body, uid)) {
        return NextResponse.json(
          { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before registering a new passkey.' },
          { status: 403 }
        );
      }
      const challenge = crypto.randomBytes(32).toString('base64url');
      const challengeExpiresAt = Date.now() + 5 * 60 * 1000;
      await userRef.collection('mfaChallenges').doc(challenge).set({
        challenge,
        type: 'create',
        expiresAt: challengeExpiresAt,
        expireAt: Timestamp.fromMillis(challengeExpiresAt),
      });
      const rpId = resolveExpectedRpId(req);
      return NextResponse.json({
        ok: true,
        challenge,
        rp: { name: 'Revlet', id: rpId },
        user: {
          id: Buffer.from(uid, 'utf8').toString('base64url'),
          name: email || uid,
          displayName: decoded.name || email || 'Revlet User',
        },
        excludeCredentials: existingPasskeys.docs.map((d) => ({
          id: d.id,
          type: 'public-key',
        })),
      });
    }

    if (action === 'passkey_register_verify') {
      const credentialId = typeof body.credentialId === 'string' ? body.credentialId : '';
      const clientDataJSON = typeof body.clientDataJSON === 'string' ? body.clientDataJSON : '';
      const publicKeySpki = typeof body.publicKeySpki === 'string' ? body.publicKeySpki : '';
      const publicKeyAlgorithm = typeof body.publicKeyAlgorithm === 'number' ? body.publicKeyAlgorithm : 0;
      const authenticatorData = typeof body.authenticatorData === 'string' ? body.authenticatorData : '';
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : 'Security Passkey';

      if (!isValidCredentialId(credentialId) || !clientDataJSON || !publicKeySpki || !authenticatorData) {
        return NextResponse.json({ ok: false, error: 'Invalid passkey payload.' }, { status: 400 });
      }
      const counts = await getEnrolledFactorCounts(uid);
      let parsedChallenge = '';
      try {
        const parsed = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
        if (typeof parsed?.challenge === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(parsed.challenge)) {
          parsedChallenge = parsed.challenge;
        }
      } catch {
        // Fallback handled below
      }
      if (!parsedChallenge) {
        return NextResponse.json({ ok: false, error: 'Invalid passkey challenge.' }, { status: 400 });
      }
      const chRef = userRef.collection('mfaChallenges').doc(parsedChallenge);
      const pkRef = userRef.collection('mfaPasskeys').doc(credentialId);

      // Atomically consume registration challenge and persist credential (rejecting overwrite)
      await adminDb.runTransaction(async (tx) => {
        const [chSnap, pkSnap] = await Promise.all([tx.get(chRef), tx.get(pkRef)]);
        const chData = chSnap.data();
        if (!chData || chData.type !== 'create' || chData.expiresAt < Date.now()) {
          throw new Error('CHALLENGE_EXPIRED');
        }
        if (pkSnap.exists) {
          throw new Error('DUPLICATE_PASSKEY');
        }
        const regCheck = verifyPasskeyRegistration({
          req,
          expectedChallenge: chData.challenge,
          credentialId,
          clientDataJSON,
          publicKeySpki,
          publicKeyAlgorithm,
          authenticatorData,
        });
        if (!regCheck.ok) {
          throw new Error(`VERIFY_FAILED:${regCheck.error}`);
        }
        tx.delete(chRef);
        tx.set(pkRef, {
          credentialId,
          label,
          publicKeySpki,
          publicKeyAlgorithm,
          signCount: regCheck.signCount,
          createdAt: new Date().toISOString(),
        });
      });

      if (counts.totalFactors === 0) {
        try {
          await sendMfaStatusEmail({ to: email, enabled: true });
        } catch (mailErr) {
          console.error('[mfa] Failed to send MFA enrollment email (Passkey):', mailErr);
        }
      }
      const version = Number(counts.state.mfaSessionVersion) || 0;
      return setMfaSessionCookie(req, NextResponse.json({ ok: true }), uid, email, 'passkey', version);
    }

    if (action === 'passkey_remove') {
      const credentialId = typeof body.credentialId === 'string' ? body.credentialId : '';
      if (!isValidCredentialId(credentialId)) {
        return NextResponse.json({ ok: false, error: 'Valid credentialId required.' }, { status: 400 });
      }
      if (!hasValidStepUp(body, uid)) {
        return NextResponse.json(
          { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before removing a passkey.' },
          { status: 403 }
        );
      }
      const enforceMfa = await checkUserEnforceMfa(uid);
      const pkRef = userRef.collection('mfaPasskeys').doc(credentialId);

      const removeResult = await adminDb.runTransaction(async (tx) => {
        const [freshPriv, pkSnap] = await Promise.all([
          tx.get(privRef),
          tx.get(userRef.collection('mfaPasskeys')),
        ]);
        const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
        const targetExists = pkSnap.docs.some((d) => d.id === credentialId);
        const totalBefore = countFactorsFromSnapshot(data, pkSnap.size);
        if (targetExists && enforceMfa && totalBefore <= 1) {
          return { status: 'enforce_mfa_blocked' as const };
        }
        if (targetExists) {
          tx.delete(pkRef);
          tx.set(privRef, { mfaSessionVersion: FieldValue.increment(1) }, { merge: true });
        }
        const totalAfter = countFactorsFromSnapshot(data, targetExists ? pkSnap.size - 1 : pkSnap.size);
        return { status: 'ok' as const, totalBefore, totalAfter };
      });

      if (removeResult.status === 'enforce_mfa_blocked') {
        return NextResponse.json(
          { ok: false, error: 'Your organization enforces 2-Step Verification. Enroll another factor before removing your last one.' },
          { status: 403 }
        );
      }
      if (removeResult.totalBefore > 0 && removeResult.totalAfter === 0) {
        try {
          await sendMfaStatusEmail({ to: email, enabled: false });
        } catch (mailErr) {
          console.error('[mfa] Failed to send MFA disabled email (Passkey):', mailErr);
        }
      }
      return NextResponse.json({ ok: true });
    }

    if (action === 'passkey_assert_options') {
      const passkeysSnap = await userRef.collection('mfaPasskeys').get();
      if (passkeysSnap.empty) {
        return NextResponse.json(
          { ok: false, error: 'No passkeys registered on this account.' },
          { status: 400 }
        );
      }
      const challenge = crypto.randomBytes(32).toString('base64url');
      const challengeExpiresAt = Date.now() + 5 * 60 * 1000;
      await userRef.collection('mfaChallenges').doc(challenge).set({
        challenge,
        type: 'get',
        expiresAt: challengeExpiresAt,
        expireAt: Timestamp.fromMillis(challengeExpiresAt),
      });
      return NextResponse.json({
        ok: true,
        challenge,
        rpId: resolveExpectedRpId(req),
        allowCredentials: passkeysSnap.docs.map((d) => ({
          id: d.id,
          type: 'public-key',
        })),
      });
    }

    if (action === 'secondary_email_send') {
      const rawTarget = typeof body.secondaryEmail === 'string' ? body.secondaryEmail.trim().toLowerCase() : '';
      const targetEmail = rawTarget && rawTarget.length <= 254 && STRICT_EMAIL_REGEX.test(rawTarget) ? rawTarget : '';
      const counts = await getEnrolledFactorCounts(uid);
      const savedEmail = (counts.state.secondaryEmail || '').toLowerCase().trim();
      const isChangingRecoveryEmail = Boolean(targetEmail && targetEmail !== savedEmail);
      if (isChangingRecoveryEmail && counts.totalFactors > 0 && !hasValidStepUp(body, uid)) {
        return NextResponse.json(
          { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before changing your recovery email.' },
          { status: 403 }
        );
      }
      const sendTo = targetEmail || savedEmail;
      if (!sendTo || sendTo.length > 254 || !STRICT_EMAIL_REGEX.test(sendTo)) {
        return NextResponse.json(
          { ok: false, error: 'Valid secondary email address is required.' },
          { status: 400 }
        );
      }
      if (email && sendTo === email) {
        return NextResponse.json(
          { ok: false, error: 'Recovery email must be different from your primary account email.' },
          { status: 400 }
        );
      }

      const nowMs = Date.now();
      const privSnap = await privRef.get();
      const privData = (privSnap.exists ? privSnap.data() : {}) as Record<string, any>;
      if (typeof privData.mfaLockedUntil === 'number' && privData.mfaLockedUntil > nowMs) {
        return NextResponse.json(
          { ok: false, error: `Too many failed MFA attempts. Try again in ${Math.ceil((privData.mfaLockedUntil - nowMs) / 60000)} minute(s).` },
          { status: 429 }
        );
      }
      const lastSentAt = Number(privData.secondaryOtpSentAt) || 0;
      if (nowMs - lastSentAt < 60_000) {
        return NextResponse.json(
          { ok: false, error: 'Please wait 60 seconds before requesting another verification code.' },
          { status: 429 }
        );
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const sendRes = await sendRevletAccountEmail({
        to: sendTo,
        subject: `${code} is your Revlet verification code`,
        title: 'Verification Required',
        subtitle: 'Use this 6-digit verification code to verify your recovery email or complete 2-Step Verification.',
        otpCode: code,
        summaryLines: [
          'Enter the 6-digit verification code below in your active Revlet session.',
          'For your security, this one-time code expires in 10 minutes.',
        ],
        details: [
          { label: 'Account', value: email || uid },
          { label: 'Recovery Email', value: sendTo },
        ],
      });

      if (!sendRes.sent) {
        return NextResponse.json(
          { ok: false, error: 'Failed to send verification code. Please try again.' },
          { status: 502 }
        );
      }

      await privRef.set(
        {
          ...(isChangingRecoveryEmail
            ? { pendingSecondaryEmail: targetEmail }
            : {}),
          secondaryOtpHash: hashOtpCode(uid, code),
          secondaryOtpExpiresAt: nowMs + 10 * 60 * 1000,
          secondaryOtpSentAt: nowMs,
        },
        { merge: true }
      );

      return NextResponse.json({ ok: true, sentTo: sendTo });
    }

    if (action === 'secondary_email_remove') {
      if (!hasValidStepUp(body, uid)) {
        return NextResponse.json(
          { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before removing your recovery email.' },
          { status: 403 }
        );
      }
      const enforceMfa = await checkUserEnforceMfa(uid);
      const removeRes = await adminDb.runTransaction(async (tx) => {
        const [freshPriv, pkSnap] = await Promise.all([
          tx.get(privRef),
          tx.get(userRef.collection('mfaPasskeys')),
        ]);
        const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
        const totalBefore = countFactorsFromSnapshot(data, pkSnap.size);
        if (enforceMfa && totalBefore <= 1) {
          return { status: 'enforce_mfa_blocked' as const };
        }
        tx.set(
          privRef,
          {
            secondaryEmail: FieldValue.delete(),
            pendingSecondaryEmail: FieldValue.delete(),
            secondaryEmailVerified: false,
            secondaryOtpHash: FieldValue.delete(),
            secondaryOtpExpiresAt: FieldValue.delete(),
            mfaSessionVersion: FieldValue.increment(1),
          },
          { merge: true }
        );
        const totalAfter = countFactorsFromSnapshot({ ...data, secondaryEmailVerified: false }, pkSnap.size);
        return { status: 'ok' as const, totalBefore, totalAfter };
      });

      if (removeRes.status === 'enforce_mfa_blocked') {
        return NextResponse.json(
          { ok: false, error: 'Your organization enforces 2-Step Verification. Enroll another factor before removing your last one.' },
          { status: 403 }
        );
      }
      if (removeRes.totalBefore > 0 && removeRes.totalAfter === 0) {
        try {
          await sendMfaStatusEmail({ to: email, enabled: false });
        } catch (mailErr) {
          console.error('[mfa] Failed to send MFA disabled email (Secondary Email):', mailErr);
        }
      }
      return NextResponse.json({ ok: true });
    }

    if (action === 'secondary_email_verify') {
      const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '').trim() : '';
      const counts = await getEnrolledFactorCounts(uid);
      const nowMs = Date.now();

      const txOutcome = await adminDb.runTransaction(async (tx) => {
        const freshPriv = await tx.get(privRef);
        const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
        if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
          return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
        }
        if (
          !data.secondaryOtpHash ||
          !data.secondaryOtpExpiresAt ||
          data.secondaryOtpExpiresAt < nowMs
        ) {
          return { status: 'expired' as const };
        }
        if (!verifyOtpHash(uid, code, data.secondaryOtpHash)) {
          const nextAttempts = getEffectiveFailedAttempts(data, nowMs) + 1;
          tx.set(
            privRef,
            {
              mfaFailedAttempts: nextAttempts,
              ...(nextAttempts >= MAX_MFA_ATTEMPTS ? { mfaLockedUntil: nowMs + LOCKOUT_MS } : {}),
            },
            { merge: true }
          );
          return { status: 'invalid' as const, locked: nextAttempts >= MAX_MFA_ATTEMPTS };
        }
        const promotedEmail = String(data.pendingSecondaryEmail || data.secondaryEmail || '');
        tx.set(
          privRef,
          {
            ...(promotedEmail ? { secondaryEmail: promotedEmail } : {}),
            pendingSecondaryEmail: FieldValue.delete(),
            secondaryEmailVerified: true,
            secondaryOtpHash: null,
            secondaryOtpExpiresAt: null,
            mfaFailedAttempts: 0,
            mfaLockedUntil: null,
          },
          { merge: true }
        );
        return {
          status: 'ok' as const,
          wasAlreadyVerified: Boolean(data.secondaryEmailVerified && !data.pendingSecondaryEmail),
          secondaryEmail: promotedEmail,
          version: Number(data.mfaSessionVersion) || 0,
        };
      });

      if (txOutcome.status === 'locked') {
        return NextResponse.json(
          { ok: false, error: `Too many failed MFA attempts. Try again in ${Math.ceil(txOutcome.retryAfterSec / 60)} minute(s).` },
          { status: 429 }
        );
      }
      if (txOutcome.status === 'expired') {
        return NextResponse.json(
          { ok: false, error: 'Verification code expired. Please request a new one.' },
          { status: 400 }
        );
      }
      if (txOutcome.status === 'invalid') {
        return NextResponse.json(
          {
            ok: false,
            error: txOutcome.locked
              ? 'Too many failed MFA attempts. Account MFA verification locked for 15 minutes.'
              : 'Invalid 6-digit email verification code.',
          },
          { status: txOutcome.locked ? 429 : 400 }
        );
      }

      const hadEnrolledMfa = counts.totalFactors > 0;
      if (!hadEnrolledMfa) {
        try {
          await sendMfaStatusEmail({
            to: email || txOutcome.secondaryEmail || '',
            enabled: true,
          });
        } catch (mailErr) {
          console.error('[mfa] Failed to send MFA enrollment email (Secondary Email):', mailErr);
        }
      }
      // Do NOT mint stepUpToken when newly confirming a recovery address if other MFA factors existed
      if (!txOutcome.wasAlreadyVerified && hadEnrolledMfa) {
        return NextResponse.json({ ok: true });
      }
      const stepUpToken = createStepUpToken({ uid, email, method: 'secondary_email' });
      return setMfaSessionCookie(
        req,
        NextResponse.json({ ok: true, stepUpToken, expiresInSeconds: 300 }),
        uid,
        email,
        'secondary_email',
        txOutcome.version
      );
    }

    if (action === 'step_up_verify') {
      const method = body.method as 'totp' | 'passkey' | 'secondary_email' | 'firebase_mfa';
      const nowMs = Date.now();

      if (method === 'totp') {
        const code = typeof body.code === 'string' ? body.code : '';
        const totpResult = await adminDb.runTransaction(async (tx) => {
          const freshPriv = await tx.get(privRef);
          const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
          if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
            return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
          }
          const resolvedTotpSecret = decryptMfaSecret(data.totpSecretEncrypted, data.totpSecret);
          if (!data.totpEnabled || !resolvedTotpSecret) {
            return { status: 'not_enrolled' as const };
          }
          const matchedStep = verifyTotpCodeStep(resolvedTotpSecret, code);
          const lastStep = typeof data.lastTotpStep === 'number' ? data.lastTotpStep : -1;
          if (matchedStep === null || matchedStep <= lastStep) {
            const nextAttempts = getEffectiveFailedAttempts(data, nowMs) + 1;
            tx.set(
              privRef,
              {
                mfaFailedAttempts: nextAttempts,
                ...(nextAttempts >= MAX_MFA_ATTEMPTS ? { mfaLockedUntil: nowMs + LOCKOUT_MS } : {}),
              },
              { merge: true }
            );
            return { status: 'invalid' as const, locked: nextAttempts >= MAX_MFA_ATTEMPTS };
          }
          tx.set(
            privRef,
            { mfaFailedAttempts: 0, mfaLockedUntil: null, lastTotpStep: matchedStep },
            { merge: true }
          );
          return { status: 'ok' as const, version: Number(data.mfaSessionVersion) || 0 };
        });

        if (totpResult.status === 'locked') {
          return NextResponse.json(
            { ok: false, error: `Too many failed MFA attempts. Try again in ${Math.ceil(totpResult.retryAfterSec / 60)} minute(s).` },
            { status: 429 }
          );
        }
        if (totpResult.status === 'not_enrolled') {
          return NextResponse.json(
            { ok: false, error: 'Authenticator App is not enrolled on this account.' },
            { status: 400 }
          );
        }
        if (totpResult.status === 'invalid') {
          return NextResponse.json(
            {
              ok: false,
              error: totpResult.locked
                ? 'Too many failed MFA attempts. Account MFA verification locked for 15 minutes.'
                : 'Invalid or already-used authenticator code.',
            },
            { status: totpResult.locked ? 429 : 400 }
          );
        }
        const stepUpToken = createStepUpToken({ uid, email, method: 'totp' });
        return setMfaSessionCookie(
          req,
          NextResponse.json({ ok: true, stepUpToken, expiresInSeconds: 300 }),
          uid,
          email,
          'totp',
          totpResult.version
        );
      }

      if (method === 'passkey') {
        const credentialId = typeof body.credentialId === 'string' ? body.credentialId : '';
        const clientDataJSON = typeof body.clientDataJSON === 'string' ? body.clientDataJSON : '';
        const authenticatorData = typeof body.authenticatorData === 'string' ? body.authenticatorData : '';
        const signature = typeof body.signature === 'string' ? body.signature : '';

        if (!isValidCredentialId(credentialId)) {
          return NextResponse.json({ ok: false, error: 'Invalid passkey credential ID.' }, { status: 400 });
        }

        let parsedChallenge = '';
        try {
          const parsed = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
          if (typeof parsed?.challenge === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(parsed.challenge)) {
            parsedChallenge = parsed.challenge;
          }
        } catch {
          // Handled below
        }
        if (!parsedChallenge) {
          return NextResponse.json({ ok: false, error: 'Invalid passkey challenge.' }, { status: 400 });
        }
        const chRef = userRef.collection('mfaChallenges').doc(parsedChallenge);
        const pkRef = userRef.collection('mfaPasskeys').doc(credentialId);

        // Atomic challenge consumption + monotonic signCount update; never swallow write errors
        const version = await adminDb.runTransaction(async (tx) => {
          const [chSnap, pkSnap, freshPriv] = await Promise.all([
            tx.get(chRef),
            tx.get(pkRef),
            tx.get(privRef),
          ]);
          const chData = chSnap.data();
          if (!chData || chData.type !== 'get' || chData.expiresAt < Date.now()) {
            throw new Error('CHALLENGE_EXPIRED');
          }
          if (!pkSnap.exists) {
            throw new Error('UNKNOWN_PASSKEY');
          }
          const pkData = pkSnap.data() || {};
          const assertCheck = verifyPasskeyAssertion({
            req,
            expectedChallenge: chData.challenge,
            passkey: {
              id: pkSnap.id,
              label: pkData.label || 'Passkey',
              createdAt: pkData.createdAt || '',
              publicKeySpki: pkData.publicKeySpki,
              publicKeyAlgorithm: pkData.publicKeyAlgorithm,
              signCount: pkData.signCount,
            },
            clientDataJSON,
            authenticatorData,
            signature,
          });
          if (!assertCheck.ok) {
            throw new Error(`VERIFY_FAILED:${assertCheck.error}`);
          }
          tx.delete(chRef);
          tx.set(pkRef, { signCount: assertCheck.nextSignCount }, { merge: true });
          return Number(freshPriv.data()?.mfaSessionVersion) || 0;
        });

        const stepUpToken = createStepUpToken({ uid, email, method: 'passkey' });
        return setMfaSessionCookie(
          req,
          NextResponse.json({ ok: true, stepUpToken, expiresInSeconds: 300 }),
          uid,
          email,
          'passkey',
          version
        );
      }

      if (method === 'secondary_email') {
        const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '').trim() : '';
        const recResult = await adminDb.runTransaction(async (tx) => {
          const freshPriv = await tx.get(privRef);
          const data = (freshPriv.exists ? freshPriv.data() : {}) as Record<string, any>;
          if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
            return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
          }
          if (!data.secondaryEmailVerified) {
            return { status: 'not_verified' as const };
          }
          if (
            !data.secondaryOtpHash ||
            !data.secondaryOtpExpiresAt ||
            data.secondaryOtpExpiresAt < nowMs ||
            !verifyOtpHash(uid, code, data.secondaryOtpHash)
          ) {
            const nextAttempts = getEffectiveFailedAttempts(data, nowMs) + 1;
            tx.set(
              privRef,
              {
                mfaFailedAttempts: nextAttempts,
                ...(nextAttempts >= MAX_MFA_ATTEMPTS ? { mfaLockedUntil: nowMs + LOCKOUT_MS } : {}),
              },
              { merge: true }
            );
            return { status: 'invalid' as const, locked: nextAttempts >= MAX_MFA_ATTEMPTS };
          }
          tx.set(
            privRef,
            {
              secondaryOtpHash: null,
              secondaryOtpExpiresAt: null,
              mfaFailedAttempts: 0,
              mfaLockedUntil: null,
            },
            { merge: true }
          );
          return { status: 'ok' as const, version: Number(data.mfaSessionVersion) || 0 };
        });

        if (recResult.status === 'locked') {
          return NextResponse.json(
            { ok: false, error: `Too many failed MFA attempts. Try again in ${Math.ceil(recResult.retryAfterSec / 60)} minute(s).` },
            { status: 429 }
          );
        }
        if (recResult.status === 'not_verified') {
          return NextResponse.json(
            { ok: false, error: 'Secondary email is not verified.' },
            { status: 400 }
          );
        }
        if (recResult.status === 'invalid') {
          return NextResponse.json(
            {
              ok: false,
              error: recResult.locked
                ? 'Too many failed MFA attempts. Account MFA verification locked for 15 minutes.'
                : 'Invalid or expired email code.',
            },
            { status: recResult.locked ? 429 : 400 }
          );
        }
        const stepUpToken = createStepUpToken({ uid, email, method: 'secondary_email' });
        return setMfaSessionCookie(
          req,
          NextResponse.json({ ok: true, stepUpToken, expiresInSeconds: 300 }),
          uid,
          email,
          'secondary_email',
          recResult.version
        );
      }

      if (method === 'firebase_mfa') {
        const secondFactor = (decoded as any).firebase?.sign_in_second_factor;
        const authTime = typeof decoded.auth_time === 'number' ? decoded.auth_time : 0;
        if (!secondFactor) {
          return NextResponse.json(
            { ok: false, error: 'Second factor verification is not active in this session.' },
            { status: 400 }
          );
        }
        if (!authTime || Math.floor(Date.now() / 1000) - authTime > 300) {
          return NextResponse.json(
            { ok: false, error: 'Recent second-factor authentication is required. Please verify an MFA factor.' },
            { status: 403 }
          );
        }
        const privSnap = await privRef.get();
        const version = Number(privSnap.data()?.mfaSessionVersion) || 0;
        const stepUpToken = createStepUpToken({ uid, email, method: 'firebase_mfa' });
        return setMfaSessionCookie(
          req,
          NextResponse.json({ ok: true, stepUpToken, expiresInSeconds: 300 }),
          uid,
          email,
          'firebase_mfa',
          version
        );
      }

      return NextResponse.json({ ok: false, error: 'Unsupported verification method.' }, { status: 400 });
    }

    return NextResponse.json({ ok: false, error: 'Unsupported action.' }, { status: 400 });
  } catch (err: any) {
    const msg = String(err?.message || '');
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
    console.error('[mfa] Unexpected POST error:', err);
    return NextResponse.json(
      { ok: false, error: 'Verification request could not be completed.' },
      { status: 500 }
    );
  }
}

export async function DELETE() {
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(MFA_SESSION_COOKIE);
  res.cookies.delete('revlet_session_hint');
  res.cookies.delete('revlet_last_org');
  return res;
}
