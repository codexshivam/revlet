'use server';

import { verifyUserOrgAccess, assertStepUpMfa } from './auth-helper';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { accessRef, mcpEvent } from '@/lib/mail-mcp';
import { policySchema, readPolicy, type Policy } from '@/lib/mail-mcp-policy';
import { adminDb } from '@/firebase/admin';

export async function mailMcpAccess(idToken: string, orgId: string, policy?: Policy, stepUp?: string) {
  if (!/^[\w-]{1,128}$/.test(orgId)) throw new Error('Invalid organization.');
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, ['Security: Admin', 'Org: Admin']);
  const access = accessRef(orgId);
  const log = access.parent.parent!.collection('mailAuditLogs');
  const rate = await enforceRateLimit({ bucket: 'mcpAdmin', key: actor.uid, limit: 20, windowSec: 60 });
  if (!rate.allowed) throw new Error('Please wait before trying again.');
  if (policy !== undefined) {
    assertStepUpMfa(actor.uid, stepUp);
    const value = policySchema.parse(policy);
    await adminDb.batch()
      .set(access, { policy: value, updatedBy: actor.uid, updatedAt: Date.now() })
      .create(log.doc(), mcpEvent(actor.uid, actor.email || '', 'POLICY', value))
      .commit();
  }
  const [settings, events] = await Promise.all([
    access.get(),
    log.where('source', '==', 'mcp').orderBy('createdAt', 'desc').limit(20).get().catch(() => null),
  ]);
  return {
    policy: readPolicy(settings.get('policy'), settings.exists),
    events: events?.docs.map(doc => ({
      id: doc.id, action: String(doc.get('action')), target: String(doc.get('target')),
      actor: String(doc.get('actorEmail')), date: String(doc.get('createdAt')),
    })) ?? null,
  };
}
