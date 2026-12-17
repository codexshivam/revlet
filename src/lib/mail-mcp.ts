import 'server-only';
import { adminDb } from '@/firebase/admin';
import { isLiveToken, matchesMailbox, readPolicy } from './mail-mcp-policy';

export function accessRef(orgId: string) {
  return adminDb.collection('organizations').doc(orgId).collection('mailMcpSettings').doc('access');
}

export async function canDispatchMcp(tx: FirebaseFirestore.Transaction, job: FirebaseFirestore.DocumentData) {
  const policy = accessRef(job.orgId);
  const org = policy.parent.parent!;
  const [settings, credential, tenant, mailbox] = await tx.getAll(
    policy, adminDb.collection('mcpTokens').doc(job.mcpTokenHash), org, org.collection('mailUsers').doc(job.actorUid),
  );
  const data = credential.data();
  return readPolicy(settings.get('policy'), settings.exists) === 'allow'
    && data?.orgId === job.orgId && data?.uid === job.actorUid && data?.email === job.ownerEmail
    && isLiveToken(data, Date.now()) && data?.scopes.includes('mail:send')
    && matchesMailbox({ email: job.ownerEmail, createdAt: data?.createdAt }, tenant.data(), mailbox.data());
}
