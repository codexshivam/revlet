'use server';

import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess, assertStepUpMfa } from './auth-helper';
import { updateDevices } from '@/lib/mail-app-passwords';
import { allowedDomains, validDocumentId } from '@/lib/migrations/access';
import { assertActiveMailDomainBinding, reserveMailRoutingChange, logMailAuditEvent,
  syncStalwartSharedMailboxPrincipal } from '@/lib/mail-internal';
import { syncStalwartGroupPrincipal } from '@/lib/email/groups';
import { offboardingAddresses, retainedMembers } from '@/lib/email/offboarding';
import type { SharedMailboxDelegate } from './email-governance';

async function review(token: string, orgId: string, uid: string) {
  if (!validDocumentId(orgId) || !validDocumentId(uid)) throw Error('Invalid mailbox');
  const auth = await verifyUserOrgAccess(token, orgId, undefined, 'Email: Admin', { fresh: true });
  if (allowedDomains(auth.domainScope)) throw Error('Organization-wide access required');
  const domain = await assertActiveMailDomainBinding(orgId, auth.orgData);
  const org = adminDb.collection('organizations').doc(orgId);
  const mailbox = org.collection('mailUsers').doc(uid);
  const user = await mailbox.get();
  if (user.get('status') !== 'suspended') throw Error('Suspend this mailbox first');
  const email = user.get('primaryEmail');
  const addresses = offboardingAddresses(email, user.get('aliases') || [], domain);
  const [groups, shared, devices] = await Promise.all([
    org.collection('mailGroups').select('name', 'groupEmail', 'memberEmails').get(),
    org.collection('mailSharedMailboxes').select('displayName', 'email', 'delegates').get(),
    mailbox.collection('appPasswords').count().get(),
  ]);
  const changes = groups.docs.flatMap(doc => {
    const members: string[] = doc.get('memberEmails') || [];
    const memberEmails = retainedMembers(members, m => m, addresses);
    if (members.length === memberEmails.length) return [];
    const groupEmail = doc.get('groupEmail');
    offboardingAddresses(groupEmail, [], domain);
    return [{ doc, groupEmail, memberEmails }];
  });
  const grants = shared.docs.flatMap(doc => {
    const existing: SharedMailboxDelegate[] = doc.get('delegates') || [];
    const delegates = retainedMembers(existing, d => d.email, addresses);
    if (delegates.length === existing.length) return [];
    const address = doc.get('email');
    offboardingAddresses(address, [], domain);
    return [{ doc, address, delegates }];
  });
  const preview = { email: String(email), devices: devices.data().count,
    groups: changes.map(c => String(c.groupEmail)), shared: grants.map(c => String(c.address)) };
  return { preview, changes, grants, mailbox, auth };
}

export async function previewOffboarding(token: string, orgId: string, uid: string) {
  return (await review(token, orgId, uid)).preview;
}

export async function finishOffboarding(token: string, orgId: string, uid: string, confirmation: string, stepUp: string) {
  if (!validDocumentId(orgId) || !validDocumentId(uid)) throw Error('Invalid identifiers');
  const actor = await verifyUserOrgAccess(token, orgId, undefined, 'Email: Admin', { fresh: true });
  assertStepUpMfa(actor.uid, stepUp);
  const release = await reserveMailRoutingChange(orgId);
  try {
    const { preview, changes, grants, mailbox } = await review(token, orgId, uid);
    if (confirmation !== JSON.stringify(preview)) throw Error('Review the updated permissions');
    const now = Date.now();
    const updatedAt = new Date(now).toISOString();
    await mailbox.update({ offboardingPending: true, offboardedAt: updatedAt,
      sessionsRevokedAt: now, sessionRevokedAt: now });
    await logMailAuditEvent({ orgId, actorUid: actor.uid, action: 'MAIL_OFFBOARDING_STARTED', target: uid });
    await updateDevices(orgId, uid, { revoke: 'all' });
    // Commit each confirmed provider change separately. Retrying skips completed removals.
    for (const { doc, address, delegates } of grants) {
      await syncStalwartSharedMailboxPrincipal({ email: address, displayName: doc.get('displayName') || address, delegates });
      await doc.ref.update({ delegates, updatedAt }, { lastUpdateTime: doc.updateTime });
    }
    for (const { doc, groupEmail, memberEmails } of changes) {
      await syncStalwartGroupPrincipal({ groupEmail, name: doc.get('name'), memberEmails });
      await doc.ref.update({ memberEmails, updatedAt, routingStatus: 'active' }, { lastUpdateTime: doc.updateTime });
    }
    await mailbox.update({ offboardingPending: false });
    await logMailAuditEvent({ orgId, actorUid: actor.uid, action: 'MAIL_OFFBOARDING_COMPLETED',
      target: uid, metadata: { groups: changes.length, shared: grants.length, devices: preview.devices } });
  } finally {
    await release();
  }
}
