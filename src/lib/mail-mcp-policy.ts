import { z } from 'zod';
import { hasMailAccess } from './revenuecat-plans';

export const policySchema = z.enum(['allow', 'draft-only', 'disabled']);
export type Policy = z.infer<typeof policySchema>;
export const scopes = z.array(z.enum([
  'mail:read', 'mail:draft', 'mail:directory', 'mail:shared', 'mail:write', 'mail:send',
])).min(1).max(6);

export function readPolicy(value: unknown, exists: boolean): Policy {
  if (!exists) return 'draft-only';
  return policySchema.safeParse(value).data ?? 'disabled';
}

export function effectiveScopes(granted: string[], policy: Policy) {
  if (policy === 'disabled') return [];
  return granted.filter(scope => policy === 'allow' || !['mail:send', 'mail:write'].includes(scope));
}

export function isLiveToken(token: FirebaseFirestore.DocumentData | undefined, now: number) {
  return !!token && token.revokedAt === null &&
    (token.expiresAt === null || Number.isSafeInteger(token.expiresAt) && token.expiresAt > now) &&
    scopes.safeParse(token.scopes).success;
}

export function matchesMailbox(token: { email: string; createdAt: number }, org?: FirebaseFirestore.DocumentData, user?: FirebaseFirestore.DocumentData) {
  return org?.mailServiceActive === true && hasMailAccess(org) && !['suspended', 'pending deletion'].includes(String(org.status).toLowerCase())
    && user?.status === 'active' && !user.deleted && user.primaryEmail?.trim().toLowerCase() === token.email
    && token.createdAt > Math.max(user.sessionsRevokedAt || 0, user.sessionRevokedAt || 0);
}

export function refreshDecision(grant: FirebaseFirestore.DocumentData, clientId: string, resource: string, previous: string, now: number) {
  if (!isLiveToken(grant, now) || !grant.expiresAt || grant.clientId !== clientId || grant.resource !== resource ||
      !Array.isArray(grant.refreshHistory) || !grant.refreshHistory.includes(previous)) return 'invalid';
  return grant.refreshHash === previous && grant.refreshHistory.length < 2048 ? 'rotate' : 'revoke';
}
