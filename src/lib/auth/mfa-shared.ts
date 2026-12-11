import type { PrivateMfaState } from "@/lib/mfa-store";

import { NextRequest, NextResponse } from 'next/server';
import { createMfaSessionToken, verifyStepUpToken, verifyTotpCodeStep } from '@/lib/mfa';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';
import { MFA_SESSION_COOKIE, secureMfaCookie } from '@/lib/security/mfa-cookie';

export const MAX_MFA_ATTEMPTS = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;
export const STRICT_EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;

export function getEffectiveFailedAttempts(data: PrivateMfaState, nowMs: number): number {
  if (typeof data.mfaLockedUntil === 'number' && data.mfaLockedUntil <= nowMs) {
    return 0;
  }
  return Number(data.mfaFailedAttempts) || 0;
}

export function countFactorsFromSnapshot(
  privData: PrivateMfaState,
  passkeyCount: number
): number {
  const hasTotp = Boolean(
    privData.totpEnabled && (privData.totpSecretEncrypted?.ciphertext || privData.totpSecret)
  );
  const hasSecondary = Boolean(privData.secondaryEmailVerified && privData.secondaryEmail);
  return (hasTotp ? 1 : 0) + passkeyCount + (hasSecondary ? 1 : 0);
}

export async function sendMfaStatusEmail(params: {
  to: string;
  enabled: boolean;
}): Promise<void> {
  if (!params.to || !params.to.includes('@')) return;
  const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://app.revlet.me')
    .trim()
    .replace(/\/$/, '');

  const result = await sendRevletAccountEmail(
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
  if (!result.sent) throw new Error("MFA status email delivery failed.");
}

export function setMfaSessionCookie(
  req: NextRequest,
  res: NextResponse,
  uid: string,
  email: string,
  method: 'totp' | 'passkey' | 'secondary_email' | 'firebase_mfa',
  ver = 0
): NextResponse {
  const fourteenDays = 14 * 24 * 3600;
  const sessionToken = createMfaSessionToken({ uid, email, method, ver }, fourteenDays);
  res.cookies.set({
    name: MFA_SESSION_COOKIE,
    value: sessionToken,
    httpOnly: true,
    secure: secureMfaCookie,
    sameSite: 'lax',
    path: '/',
    maxAge: fourteenDays,
  });
  return res;
}

export function hasValidStepUp(body: { stepUpToken?: string }, uid: string): boolean {
  const token = typeof body?.stepUpToken === 'string' ? body.stepUpToken : '';
  return Boolean(verifyStepUpToken(token, uid));
}

export function verifyFreshTotpStep(secret: string | null, code: string, previousStep?: number) {
  if (!secret || !code) return null;
  const step = verifyTotpCodeStep(secret, code);
  return step !== null && step > (previousStep ?? -1) ? step : null;
}
