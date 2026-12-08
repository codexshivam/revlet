import { NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { createStepUpToken, verifyOtpHash } from '@/lib/mfa';
import { isValidCredentialId, verifyPasskeyAssertion } from '@/lib/webauthn-verify';
import { decryptMfaSecret } from '@/lib/mfa-store';
import { MAX_MFA_ATTEMPTS, LOCKOUT_MS, getEffectiveFailedAttempts, setMfaSessionCookie, verifyFreshTotpStep } from './mfa-shared';
import { type MfaActionContext } from './mfa-action-context';
import { type PrivateMfaState } from '@/lib/mfa-store';

export async function handleStepUp(context: MfaActionContext): Promise<NextResponse | undefined> {
  const { body, req, decoded, uid, email, userRef, privRef } = context;
  const { action } = body;

  if (action === 'step_up_verify') {
    const { method } = body;
    const nowMs = Date.now();

    if (method === 'totp') {
      const code = typeof body.code === 'string' ? body.code : '';
      const totpResult = await adminDb.runTransaction(async (tx) => {
        const freshPriv = await tx.get(privRef);
        const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
        if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil > nowMs) {
          return { status: 'locked' as const, retryAfterSec: Math.ceil((data.mfaLockedUntil - nowMs) / 1000) };
        }
        const resolvedTotpSecret = decryptMfaSecret(data.totpSecretEncrypted, data.totpSecret);
        if (!data.totpEnabled || !resolvedTotpSecret) {
          return { status: 'not_enrolled' as const };
        }
        const matchedStep = verifyFreshTotpStep(resolvedTotpSecret, code, data.lastTotpStep);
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
        const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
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
      const secondFactor = decoded.firebase?.sign_in_second_factor;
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
  return undefined;
}
