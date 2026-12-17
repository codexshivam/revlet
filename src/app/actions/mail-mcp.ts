'use server';

import { verifyUserOrgAccess, assertStepUpMfa } from './auth-helper';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { accessRef } from '@/lib/mail-mcp';
import { policySchema, readPolicy, type Policy } from '@/lib/mail-mcp-policy';

export async function mailMcpAccess(idToken: string, orgId: string, policy?: Policy, stepUp?: string) {
  if (!/^[\w-]{1,128}$/.test(orgId)) throw new Error('Invalid organization.');
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, ['Security: Admin', 'Org: Admin']);
  const access = accessRef(orgId);
  const rate = await enforceRateLimit({ bucket: 'mcpAdmin', key: actor.uid, limit: 20, windowSec: 60 });
  if (!rate.allowed) throw new Error('Please wait before trying again.');
  if (policy !== undefined) {
    assertStepUpMfa(actor.uid, stepUp);
    const value = policySchema.parse(policy);
    await access.set({ policy: value, updatedBy: actor.uid, updatedAt: Date.now() });
  }
  const settings = await access.get();
  return {
    policy: readPolicy(settings.get('policy'), settings.exists),
  };
}
