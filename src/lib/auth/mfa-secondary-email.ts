import { log } from '@/lib/observability/logger';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { createStepUpToken, hashOtpCode, verifyOtpHash } from '@/lib/mfa';
import { checkUserEnforceMfa, getEnrolledFactorCounts } from '@/lib/mfa-store';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';
import { MAX_MFA_ATTEMPTS, LOCKOUT_MS, STRICT_EMAIL_REGEX, getEffectiveFailedAttempts, countFactorsFromSnapshot, sendMfaStatusEmail, setMfaSessionCookie, hasValidStepUp } from './mfa-shared';
import { type MfaActionContext } from './mfa-action-context';
import { type PrivateMfaState } from '@/lib/mfa-store';

export async function handleSecondaryEmail(context: MfaActionContext): Promise<NextResponse | undefined> {
  const { body, req, uid, email, userRef, privRef } = context;
  const { action } = body;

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

    const claim = { id: crypto.randomUUID(), expiresAt: Date.now() + 90_000 };
    const claimed = await adminDb.runTransaction(async tx => {
      const snapshot = await tx.get(privRef);
      const state = snapshot.data() || {};
      const now = Date.now();
      if (Number(state.mfaLockedUntil) > now) {
        return { error: `Too many failed MFA attempts. Try again in ${Math.ceil((state.mfaLockedUntil - now) / 60_000)} minute(s).`, status: 429 };
      }
      if (String(state.secondaryEmail || '').trim().toLowerCase() !== savedEmail) {
        return { error: 'Your recovery email changed. Try again.', status: 409 };
      }
      if (Number(state.secondaryOtpDispatch?.expiresAt) > now || now - (Number(state.secondaryOtpSentAt) || 0) < 60_000) {
        return { error: 'Please wait before requesting another verification code.', status: 429 };
      }
      tx.set(privRef, { secondaryOtpDispatch: claim }, { merge: true });
      return null;
    });
    if (claimed) return NextResponse.json({ ok: false, error: claimed.error }, { status: claimed.status });

    const code = String(crypto.randomInt(100000, 1000000));
    let accepted = false;
    let saved = false;
    try {
      const receipt = await sendRevletAccountEmail({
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
      accepted = receipt.sent;
    } finally {
      saved = await adminDb.runTransaction(async tx => {
        const snapshot = await tx.get(privRef);
        if (snapshot.get('secondaryOtpDispatch.id') !== claim.id) return false;
        const now = Date.now();
        tx.set(privRef, {
          secondaryOtpDispatch: FieldValue.delete(),
          ...(accepted && {
            pendingSecondaryEmail: isChangingRecoveryEmail ? sendTo : FieldValue.delete(),
            secondaryOtpHash: hashOtpCode(uid, code),
            secondaryOtpExpiresAt: now + 10 * 60_000,
            secondaryOtpSentAt: now,
          }),
        }, { merge: true });
        return accepted;
      });
    }

    if (!saved) {
      return NextResponse.json(
        { ok: false, error: 'Could not issue a verification code. Please try again.' },
        { status: accepted ? 409 : 502 }
      );
    }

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
      const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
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
          secondaryOtpDispatch: FieldValue.delete(),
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
        log('error', '[mfa] Failed to send MFA disabled email (Secondary Email):', { action: 'mfa-secondary-email', error: mailErr });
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
      const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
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
          secondaryOtpDispatch: FieldValue.delete(),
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
        log('error', '[mfa] Failed to send MFA enrollment email (Secondary Email):', { action: 'mfa-secondary-email', error: mailErr });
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
  return undefined;
}
