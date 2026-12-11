import { log } from '@/lib/observability/logger';
import { NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCodeStep } from '@/lib/mfa';
import { checkUserEnforceMfa, decryptMfaSecret, encryptMfaSecret, readPrivateMfaState } from '@/lib/mfa-store';
import { MAX_MFA_ATTEMPTS, LOCKOUT_MS, getEffectiveFailedAttempts, countFactorsFromSnapshot, sendMfaStatusEmail, setMfaSessionCookie, hasValidStepUp, verifyFreshTotpStep } from './mfa-shared';
import { type MfaActionContext } from './mfa-action-context';
import { type PrivateMfaState } from '@/lib/mfa-store';

export async function handleTotp(context: MfaActionContext): Promise<NextResponse | undefined> {
  const { body, decoded, req, uid, email, userRef, privRef } = context;
  const { action } = body;

  if (action === 'totp_setup') {
    await readPrivateMfaState(uid);
    const secret = generateTotpSecret();
    const stepUpVerified = hasValidStepUp(body, uid);
    const started = await adminDb.runTransaction(async tx => {
      const [current, passkeys] = await Promise.all([tx.get(privRef), tx.get(userRef.collection('mfaPasskeys'))]);
      const data = (current.data() || {}) as PrivateMfaState;
      if (countFactorsFromSnapshot(data, passkeys.size) > 0 && !stepUpVerified) return false;
      tx.set(privRef, {
        totpPendingSecret: FieldValue.delete(),
        totpPendingSecretEncrypted: encryptMfaSecret(secret),
        totpEnrollment: {
          authTime: decoded.auth_time, expiresAt: Date.now() + 10 * 60_000,
          version: Number(data.mfaSessionVersion) || 0, stepUpVerified,
        },
      }, { merge: true });
      return true;
    });
    if (!started) {
      return NextResponse.json(
        { ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing MFA factor before modifying authenticator setup.' },
        { status: 403 },
      );
    }
    return NextResponse.json({
      ok: true,
      secret,
      otpauthUri: buildOtpAuthUri(email || uid, secret, 'Revlet'),
    });
  }

  if (action === 'totp_enable') {
    const code = typeof body.code === 'string' ? body.code : '';
    const nowMs = Date.now();
    const enableResult = await adminDb.runTransaction(async (tx) => {
      const [freshPriv, passkeys] = await Promise.all([tx.get(privRef), tx.get(userRef.collection('mfaPasskeys'))]);
      const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
      if (!data.totpEnrollment || data.totpEnrollment.authTime !== decoded.auth_time || data.totpEnrollment.expiresAt <= nowMs ||
          data.totpEnrollment.version !== (Number(data.mfaSessionVersion) || 0)) {
        return { status: 'expired' as const };
      }
      const hadEnrolledMfa = countFactorsFromSnapshot(data, passkeys.size) > 0;
      if (hadEnrolledMfa && !data.totpEnrollment.stepUpVerified && !hasValidStepUp(body, uid)) {
        return { status: 'step_up_required' as const };
      }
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
          totpEnrollment: FieldValue.delete(),
          lastTotpStep: matchedStep,
          mfaFailedAttempts: 0,
          mfaLockedUntil: null,
        },
        { merge: true }
      );
      return { status: 'ok' as const, version: Number(data.mfaSessionVersion) || 0, hadEnrolledMfa };
    });

    if (enableResult.status === 'expired') {
      return NextResponse.json({ ok: false, error: 'Authenticator setup expired. Start setup again.' }, { status: 400 });
    }
    if (enableResult.status === 'step_up_required') {
      return NextResponse.json({ ok: false, error: 'MFA_STEP_UP_REQUIRED: Verify an existing factor first.' }, { status: 403 });
    }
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

    if (!enableResult.hadEnrolledMfa) {
      try {
        await sendMfaStatusEmail({ to: email, enabled: true });
      } catch (mailErr) {
        log('error', '[mfa] Failed to send MFA enrollment email (TOTP):', { action: 'mfa-totp', error: mailErr });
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
      const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
      const totalBefore = countFactorsFromSnapshot(data, pkSnap.size);

      if (!stepUpOk) {
        if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
          return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
        }
        const secret = decryptMfaSecret(data.totpSecretEncrypted, data.totpSecret);
        const matchedStep = verifyFreshTotpStep(secret, code, data.lastTotpStep);
        if (!code) {
          return { status: 'step_up_required' as const };
        }
        if (matchedStep === null) {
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
          totpEnrollment: FieldValue.delete(),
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
        log('error', '[mfa] Failed to send MFA disabled email (TOTP):', { action: 'mfa-totp', error: mailErr });
      }
    }
    return NextResponse.json({ ok: true });
  }
  return undefined;
}
