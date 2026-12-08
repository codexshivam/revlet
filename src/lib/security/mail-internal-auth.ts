import { loadRuntimeSecret } from './secret-loader';
import crypto from 'crypto';
import type { NextRequest } from 'next/server';

function timingSafeMatch(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Verifies the Bearer token against REVLET_MAIL_INTERNAL_SECRET, and
 * optionally REVLET_MAIL_INTERNAL_SECRET_PREVIOUS for zero-downtime key rotation.
 */
export async function verifyMailInternalSecret(
  req: NextRequest | Request,
  extraAllowedSecrets: Array<string | undefined> = []
): Promise<boolean> {
  const authHeader = req.headers.get('authorization') || '';
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const bearerToken = match?.[1] || '';
  if (!bearerToken) return false;

  const { current, previous } = await loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET');
  const allowed = [
    current,
    previous,
    ...extraAllowedSecrets,
  ]
    .map((s) => (s || '').trim())
    .filter((s) => s.length > 0);

  if (allowed.length === 0) return false;
  return allowed.some((secret) => timingSafeMatch(bearerToken, secret));
}
