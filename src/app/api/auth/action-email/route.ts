import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { z } from 'zod';
import { readBoundedJson } from '@/lib/security/request-json';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/firebase/admin';
import { verifyStepUpToken } from '@/lib/mfa';
import { getEnrolledFactorCounts, getPrivateMfaRef, readPrivateMfaState } from '@/lib/mfa-store';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';
import { isTurnstileConfigured, verifyTurnstileToken } from '@/lib/turnstile';
import { enforceRateLimit } from '@/lib/security/rate-limit';

const STRICT_EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;

function resolveActionBaseUrl(req: NextRequest): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
  if (configured && configured.startsWith('https://')) {
    return configured;
  }
  if (process.env.NODE_ENV !== 'production') {
    const host = (req.headers.get('host') || '').trim();
    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
      return `http://${host}`;
    }
  }
  return 'https://app.revlet.me';
}

function rewriteFirebaseActionLink(
  rawLink: string,
  baseUrl: string,
  fallbackMode: string,
  continuePath: string
): string {
  try {
    const parsed = new URL(rawLink);
    const mode = parsed.searchParams.get('mode') || fallbackMode;
    const oobCode = parsed.searchParams.get('oobCode') || '';
    const lang = parsed.searchParams.get('lang') || 'en';
    const customUrl = new URL('/auth/action', baseUrl);
    customUrl.searchParams.set('mode', mode);
    customUrl.searchParams.set('oobCode', oobCode);
    customUrl.searchParams.set('continueUrl', `${baseUrl}${continuePath}`);
    customUrl.searchParams.set('lang', lang);
    return customUrl.toString();
  } catch {
    return rawLink;
  }
}

export async function POST(req: NextRequest) {
  try {
    const json = await readBoundedJson(req, 16 * 1024);
    if (!json.ok) return json.response;
    const parsed = z.object({
      type: z.enum(['password_reset', 'password_updated', 'welcome', 'verify_email', 'change_email']),
      email: z.string().max(254).optional(),
      newEmail: z.string().max(254).optional(),
      displayName: z.string().max(256).optional(),
      turnstileToken: z.string().max(2048).nullish(),
      stepUpToken: z.string().max(4096).optional(),
    }).safeParse(json.data);
    if (!parsed.success) return NextResponse.json({ ok: false, error: 'Invalid email action request.' }, { status: 400 });
    const body = parsed.data;
    const { type } = body;
    const baseUrl = resolveActionBaseUrl(req);

    // 1. Password Reset Email (Public, initiated from /login — Turnstile + per-email cooldown + non-enumerating)
    if (type === 'password_reset') {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !STRICT_EMAIL_REGEX.test(email)) {
        return NextResponse.json(
          { ok: false, error: 'Please provide a valid email address.' },
          { status: 400 }
        );
      }

      const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : '';
      if (process.env.NODE_ENV === 'production' || isTurnstileConfigured()) {
        if (!turnstileToken) {
          return NextResponse.json(
            { ok: false, error: 'Please complete the security verification challenge.' },
            { status: 400 }
          );
        }
        const xffParts = (req.headers.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const clientIp =
          req.headers.get('cf-connecting-ip')?.trim() ||
          xffParts[xffParts.length - 1] ||
          undefined;
        const tsCheck = await verifyTurnstileToken({
          token: turnstileToken,
          clientIp,
          expectedAction: 'password_reset',
        });
        if (!tsCheck.ok) {
          return NextResponse.json(
            { ok: false, error: 'Security verification failed. Please retry.' },
            { status: 403 }
          );
        }
      }

      // Per-email 60-second cooldown to prevent inbox bombing / SES exhaustion
      const emailHash = crypto.createHash('sha256').update(email).digest('hex').slice(0, 32);
      const rateRef = adminDb.collection('system').doc('authRateLimits').collection('passwordReset').doc(emailHash);
      const reserved = await adminDb.runTransaction(async (tx) => {
        const snap = await tx.get(rateRef);
        const now = Date.now();
        if (now - (Number(snap.get('lastSentAt')) || 0) < 60_000) return false;
        tx.set(rateRef, { lastSentAt: now, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return true;
      });
      if (!reserved) return NextResponse.json({ ok: true, sent: true });

      try {
        const rawLink = await adminAuth.generatePasswordResetLink(email, {
          url: `${baseUrl}/login`,
          handleCodeInApp: false,
        });
        const actionUrl = rewriteFirebaseActionLink(rawLink, baseUrl, 'resetPassword', '/login');

        const sendResult = await sendRevletAccountEmail({
          to: email,
          subject: 'Reset your Revlet account password',
          title: 'Password Reset Request',
          subtitle: `A password reset was requested for your Revlet administrative account (${email}).`,
          summaryLines: [
            'Click the button below to choose a new password for your Revlet account.',
            'For your security, this single-use link expires in 1 hour. If you did not request a password reset, no changes have been made to your account.',
          ],
          ctaLabel: 'Reset Account Password',
          ctaUrl: actionUrl,
          details: [
            { label: 'Account Email', value: email },
            { label: 'Action Type', value: 'Password Reset' },
            { label: 'Portal', value: 'app.revlet.me' },
          ],
        });
        if (!sendResult.sent) console.warn("[action-email] Password reset delivery failed.");
      } catch (resetErr: any) {
        const errCode = resetErr?.errorInfo?.code || resetErr?.code || '';
        if (errCode !== 'auth/user-not-found') {
          console.error('[action-email] password_reset dispatch error:', errCode || resetErr?.message);
        }
      }

      // Always return 200 to prevent account enumeration
      return NextResponse.json({ ok: true, sent: true });
    }

    // 1b. Password Updated Confirmation Email (Requires recent auth_time or recent password reset, deduplicated)
    if (type === 'password_updated') {
      const authHeader = req.headers.get('authorization') || '';
      const idToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      let targetEmail = '';
      let targetUid = '';

      if (idToken) {
        const decoded = await adminAuth.verifyIdToken(idToken, true);
        const authAgeSec = Math.floor(Date.now() / 1000) - Number(decoded.auth_time || 0);
        if (authAgeSec > 600) {
          return NextResponse.json(
            { ok: false, error: 'Recent authentication required to dispatch password change alert.' },
            { status: 403 }
          );
        }
        targetUid = decoded.uid;
        targetEmail = (decoded.email || '').trim().toLowerCase();
      } else {
        // Unauthenticated post-reset confirmation: strictly rate-limited and always
        // returns an identical 200 response to avoid account or reset-timing oracles.
        const xffParts = (req.headers.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const clientIp = req.headers.get('cf-connecting-ip')?.trim() || xffParts[xffParts.length - 1] || 'unknown';
        const ipRl = await enforceRateLimit({ key: `pw-updated:ip:${clientIp}`, bucket: 'action_email', limit: 10, windowSec: 3600 });
        if (!ipRl.allowed) {
          return NextResponse.json({ ok: true, sent: true });
        }

        const requestedEmail =
          typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!requestedEmail || requestedEmail.length > 254 || !STRICT_EMAIL_REGEX.test(requestedEmail)) {
          return NextResponse.json({ ok: true, sent: true });
        }
        const emailHash = crypto.createHash('sha256').update(requestedEmail).digest('hex').slice(0, 32);
        const emailRl = await enforceRateLimit({ key: `pw-updated:em:${emailHash}`, bucket: 'action_email', limit: 3, windowSec: 3600 });
        if (!emailRl.allowed) {
          return NextResponse.json({ ok: true, sent: true });
        }

        let userRecord;
        try {
          userRecord = await adminAuth.getUserByEmail(requestedEmail);
        } catch {
          return NextResponse.json({ ok: true, sent: true });
        }
        const validAfterMs = userRecord.tokensValidAfterTime
          ? Date.parse(userRecord.tokensValidAfterTime)
          : 0;
        if (!validAfterMs || Date.now() - validAfterMs > 3 * 60 * 1000) {
          return NextResponse.json({ ok: true, sent: true });
        }
        targetUid = userRecord.uid;
        targetEmail = (userRecord.email || requestedEmail).trim().toLowerCase();
      }

      if (!targetEmail || !targetUid) {
        return NextResponse.json(
          { ok: false, error: 'Account email is required.' },
          { status: 400 }
        );
      }

      // Deduplicate password-updated alerts within a 2-minute window and bump mfaSessionVersion
      // so existing MFA session cookies on other devices are invalidated after a password change.
      const state = await readPrivateMfaState(targetUid);
      if (state.lastPasswordAlertAt && Date.now() - state.lastPasswordAlertAt < 2 * 60 * 1000) {
        return NextResponse.json({ ok: true, sent: true, deduplicated: true });
      }
      // Always bump mfaSessionVersion on password change so existing MFA cookies are invalidated
      await getPrivateMfaRef(targetUid).set(
        {
          mfaSessionVersion: FieldValue.increment(1),
        },
        { merge: true }
      );

      const sendResult = await sendRevletAccountEmail({
        to: targetEmail,
        subject: 'Your Revlet account password was updated',
        title: 'Password Updated',
        subtitle: `The password for your Revlet account (${targetEmail}) on app.revlet.me was recently changed.`,
        summaryLines: [
          'This is a security confirmation that your Revlet account password has been updated.',
          'If you made this change, no further action is needed. If you did not update your password, please reset it immediately or contact support.',
        ],
        ctaLabel: 'Review Account Security',
        ctaUrl: `${baseUrl}/management/settings`,
        regards: 'Regards, Revlet Account Team',
        securityNote:
          'Your account password has already been changed. If you did not authorize this update, reset your password immediately and contact hello@revlet.me.',
        details: [
          { label: 'Account Email', value: targetEmail },
          { label: 'Portal', value: 'app.revlet.me' },
          { label: 'Action Type', value: 'Password Updated' },
        ],
      });

      if (sendResult.sent) {
        await getPrivateMfaRef(targetUid).set(
          { lastPasswordAlertAt: Date.now() },
          { merge: true }
        );
      }

      return NextResponse.json(
        sendResult.sent
          ? { ok: true, sent: true }
          : { ok: false, sent: false, error: 'Failed to dispatch password updated email.' },
        { status: sendResult.sent ? 200 : 502 }
      );
    }

    // Authenticated actions below require a revocation-checked Firebase ID token
    const authHeader = req.headers.get('authorization') || '';
    const idToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!idToken) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const currentEmail = (decoded.email || '').trim().toLowerCase();

    // 2a. Welcome Email on Account Creation (one-time per UID, strictly bound to verified token email)
    if (type === 'welcome') {
      const targetEmail = currentEmail;
      if (!targetEmail) {
        return NextResponse.json(
          { ok: false, error: 'Account email is required.' },
          { status: 400 }
        );
      }

      const privRef = getPrivateMfaRef(decoded.uid);
      const privSnap = await privRef.get();
      if (privSnap.data()?.welcomeEmailSentAt) {
        return NextResponse.json({ ok: true, sent: true, deduplicated: true });
      }

      const displayName = (
        (typeof body.displayName === 'string' && body.displayName.trim()) ||
        (typeof decoded.name === 'string' && decoded.name.trim()) ||
        targetEmail
      ).slice(0, 120);

      const sendResult = await sendRevletAccountEmail({
        to: targetEmail,
        subject: 'Welcome to Revlet (app.revlet.me)',
        title: 'Welcome to Revlet',
        subtitle: `Your Revlet administrative account (${targetEmail}) has been created on app.revlet.me.`,
        summaryLines: [
          `Hi ${displayName},`,
          'Welcome to Revlet! Your account on app.revlet.me is now active. You can register your organization, configure DNS and email routing, and manage team security from your control plane.',
        ],
        ctaLabel: 'Open Revlet Console',
        ctaUrl: `${baseUrl}/account/home`,
        regards: 'Regards, Revlet Account Team',
        securityNote:
          'An account was registered using this email address on app.revlet.me. If you did not create this account, contact hello@revlet.me immediately so we can secure or close it.',
        details: [
          { label: 'Account Email', value: targetEmail },
          { label: 'Portal', value: 'app.revlet.me' },
          { label: 'Action Type', value: 'Account Created' },
        ],
      });

      if (sendResult.sent) {
        await privRef.set({ welcomeEmailSentAt: Date.now() }, { merge: true });
      }

      return NextResponse.json(
        sendResult.sent
          ? { ok: true, sent: true }
          : { ok: false, sent: false, error: 'Failed to dispatch welcome email.' },
        { status: sendResult.sent ? 200 : 502 }
      );
    }

    // 2. Verify Primary Account Email (always bound to verified token email, rate-limited per UID)
    if (type === 'verify_email') {
      const targetEmail = currentEmail;
      if (!targetEmail) {
        return NextResponse.json(
          { ok: false, error: 'Account email is required.' },
          { status: 400 }
        );
      }

      const privRef = getPrivateMfaRef(decoded.uid);
      const privSnap = await privRef.get();
      const lastVerifySentAt = Number(privSnap.data()?.lastVerifyEmailSentAt || 0);
      if (Date.now() - lastVerifySentAt < 60_000) {
        return NextResponse.json(
          { ok: false, error: 'Please wait at least 60 seconds before requesting another verification email.' },
          { status: 429 }
        );
      }

      const rawLink = await adminAuth.generateEmailVerificationLink(targetEmail, {
        url: `${baseUrl}/account/home`,
        handleCodeInApp: false,
      });
      const actionUrl = rewriteFirebaseActionLink(rawLink, baseUrl, 'verifyEmail', '/account/home');

      const sendResult = await sendRevletAccountEmail({
        to: targetEmail,
        subject: 'Verify your Revlet account email address',
        title: 'Confirm Your Email Address',
        subtitle: 'Complete verification for your Revlet administrative account.',
        summaryLines: [
          `Welcome to Revlet. Please confirm that ${targetEmail} is your primary administrative email address by clicking the button below.`,
        ],
        ctaLabel: 'Verify Email Address',
        ctaUrl: actionUrl,
        details: [
          { label: 'Account Email', value: targetEmail },
          { label: 'Action Type', value: 'Email Verification' },
        ],
      });

      if (sendResult.sent) {
        await privRef.set({ lastVerifyEmailSentAt: Date.now() }, { merge: true });
      }

      return NextResponse.json(
        sendResult.sent
          ? { ok: true, sent: true }
          : { ok: false, sent: false, error: 'Failed to dispatch verification email.' },
        { status: sendResult.sent ? 200 : 502 }
      );
    }

    // 3. Verify & Change Primary Administrative Email (Requires fresh auth_time + fresh MFA step-up if enrolled)
    if (type === 'change_email') {
      const newEmail =
        typeof body.newEmail === 'string' ? body.newEmail.trim().toLowerCase() : '';
      if (!newEmail || newEmail.length > 254 || !STRICT_EMAIL_REGEX.test(newEmail) || !currentEmail) {
        return NextResponse.json(
          { ok: false, error: 'A valid new email address is required.' },
          { status: 400 }
        );
      }

      // Per-UID 60-second cooldown
      const privRef = getPrivateMfaRef(decoded.uid);
      const privSnap = await privRef.get();
      const lastChangeSentAt = Number(privSnap.data()?.lastChangeEmailSentAt || 0);
      if (Date.now() - lastChangeSentAt < 60_000) {
        return NextResponse.json(
          { ok: false, error: 'Please wait at least 60 seconds before requesting another email change.' },
          { status: 429 }
        );
      }

      // Enforce recent reauthentication (within 10 minutes)
      const authAgeSec = Math.floor(Date.now() / 1000) - Number(decoded.auth_time || 0);
      if (!decoded.auth_time || authAgeSec > 600) {
        return NextResponse.json(
          { ok: false, error: 'REAUTH_REQUIRED: Please re-enter your current password to confirm this email change.' },
          { status: 403 }
        );
      }

      // Enforce fresh MFA step-up proof for MFA-enrolled accounts
      const counts = await getEnrolledFactorCounts(decoded.uid);
      if (counts.totalFactors > 0) {
        await loadRuntimeSecret('MFA_SIGNING_SECRET');
        const stepUpToken = typeof body.stepUpToken === 'string' ? body.stepUpToken : '';
        if (!verifyStepUpToken(stepUpToken, decoded.uid)) {
          return NextResponse.json(
            { ok: false, error: 'MFA_STEP_UP_REQUIRED: Complete 2-Step Verification before changing your account email.' },
            { status: 403 }
          );
        }
      }

      const rawLink = await adminAuth.generateVerifyAndChangeEmailLink(
        currentEmail,
        newEmail,
        {
          url: `${baseUrl}/management/settings`,
          handleCodeInApp: false,
        }
      );
      const actionUrl = rewriteFirebaseActionLink(
        rawLink,
        baseUrl,
        'verifyAndChangeEmail',
        '/management/settings'
      );

      const sendResult = await sendRevletAccountEmail({
        to: newEmail,
        subject: 'Confirm your new Revlet administrative email',
        title: 'Confirm Email Address Change',
        subtitle: `A request was made to update your Revlet login email from ${currentEmail} to ${newEmail}.`,
        summaryLines: [
          `Click the button below to confirm ownership of ${newEmail} and complete your administrative email update.`,
          'Your current login email will remain active until this link is confirmed.',
        ],
        ctaLabel: 'Confirm New Email Address',
        ctaUrl: actionUrl,
        details: [
          { label: 'Current Email', value: currentEmail },
          { label: 'New Email', value: newEmail },
          { label: 'Action Type', value: 'Email Change Confirmation' },
        ],
      });

      // Notify the existing email address of the pending email-change request
      if (sendResult.sent) {
        await privRef.set({ lastChangeEmailSentAt: Date.now() }, { merge: true });
        try {
          await sendRevletAccountEmail({
            to: currentEmail,
            subject: 'Email address change requested on your Revlet account',
            title: 'Security Notice: Email Change Requested',
            subtitle: `A confirmation link was sent to ${newEmail} to update your Revlet login email.`,
            summaryLines: [
              `If you requested this change, confirm it from ${newEmail}.`,
              'If you did not request this change, update your password and review your 2-Step Verification settings immediately.',
            ],
            ctaLabel: 'Review Account Security',
            ctaUrl: `${baseUrl}/management/settings`,
            securityNote:
              'An email-change request is pending on your account. If you did not initiate this request, change your password immediately and contact hello@revlet.me.',
            details: [
              { label: 'Current Email', value: currentEmail },
              { label: 'Requested New Email', value: newEmail },
            ],
          });
        } catch (alertErr) {
          console.error('[action-email] change_email security notice failed:', alertErr);
        }
      }

      return NextResponse.json(
        sendResult.sent
          ? { ok: true, sent: true }
          : { ok: false, sent: false, error: 'Failed to dispatch email change confirmation.' },
        { status: sendResult.sent ? 200 : 502 }
      );
    }

    return NextResponse.json(
      { ok: false, error: 'Unsupported auth email action type.' },
      { status: 400 }
    );
  } catch (err: any) {
    const code = err?.errorInfo?.code || err?.code || '';
    if (code === 'auth/user-not-found') {
      // Return generic success on password reset / recovery to prevent account enumeration
      return NextResponse.json({ ok: true, sent: true });
    }
    if (code === 'auth/email-already-exists') {
      return NextResponse.json(
        { ok: false, error: 'This email address is already in use by another account.', code },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { ok: false, error: 'Could not process authentication email request.', code },
      { status: 400 }
    );
  }
}
