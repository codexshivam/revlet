import { log } from '@/lib/observability/logger';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { isValidCredentialId, resolveExpectedRpId, verifyPasskeyRegistration } from '@/lib/webauthn-verify';
import { checkUserEnforceMfa, getEnrolledFactorCounts } from '@/lib/mfa-store';
import { countFactorsFromSnapshot, sendMfaStatusEmail, setMfaSessionCookie, hasValidStepUp } from './mfa-shared';
import { type MfaActionContext } from './mfa-action-context';
import { type PrivateMfaState } from '@/lib/mfa-store';

export async function handlePasskey(context: MfaActionContext): Promise<NextResponse | undefined> {
  const { body, req, decoded, uid, email, userRef, privRef } = context;
  const { action } = body;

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
        log('error', '[mfa] Failed to send MFA enrollment email (Passkey):', { action: 'mfa-passkey', error: mailErr });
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
      const data = (freshPriv.exists ? freshPriv.data() : {}) as PrivateMfaState;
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
        log('error', '[mfa] Failed to send MFA disabled email (Passkey):', { action: 'mfa-passkey', error: mailErr });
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
  return undefined;
}
