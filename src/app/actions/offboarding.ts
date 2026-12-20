'use server';

import {FieldValue,Timestamp} from 'firebase-admin/firestore';
import {invalidateOrgCache} from '@/lib/cache/upstash';
import { adminDb } from '@/firebase/admin';
import { hasOrgPermission, verifyUserOrgAccess, assertStepUpMfa } from './auth-helper';
import { updateDevices } from '@/lib/mail-app-passwords';
import { allowedDomains, validDocumentId } from '@/lib/migrations/access';
import { assertActiveMailDomainBinding, reserveMailRoutingChange, logMailAuditEvent,
  syncStalwartSharedMailboxPrincipal } from '@/lib/mail-internal';
import { syncStalwartGroupPrincipal } from '@/lib/email/groups';
import { detachOrganization, offboardingAddresses, retainedMembers } from '@/lib/email/offboarding';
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
  const [members,teams,holds,groups, shared, devices] = await Promise.all([
    org.collection('members').where('email','==',email).get(),
    adminDb.collection('teamMembers').where('email','==',email).get(),
    org.collection('mailLegalHolds').where('status','==','active').limit(1).get(),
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
  const linked=teams.docs.filter(d=>(d.get('organizationIds')||[d.get('organizationId')]).includes(orgId));
  const accessIds=[...new Set([...members.docs.map(d=>d.id),...linked.map(d=>d.get('memberUid')).filter(Boolean)])].sort();
  if(accessIds.includes(auth.uid)||accessIds.includes(auth.orgData.ownerId)||auth.email?.toLowerCase()===email)
    throw Error('Owner and self-offboarding require separate review');
  const teamIds=linked.map(d=>d.id).sort();
  if ((accessIds.length||teamIds.length) && !hasOrgPermission(auth.permissions,'Org: Admin'))
    throw Error('Organization administrator required to remove team access');
  const preview = {accessIds,teamIds,holdReview:!holds.empty,email: String(email), devices: devices.data().count,
    groups: changes.map(c => String(c.groupEmail)), shared: grants.map(c => String(c.address)) };
  return { preview, changes, grants, mailbox, auth, org, linked, user };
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
    const { preview, changes, grants, mailbox, org, linked, user } = await review(token, orgId, uid);
    if (confirmation !== JSON.stringify(preview)) throw Error('Review the updated permissions');
    const now = Date.now();
    const updatedAt = new Date(now).toISOString();
    await adminDb.runTransaction(async tx=>{
      const tenant=await tx.get(org);
      const person=await tx.get(mailbox);
      if (!person.updateTime?.isEqual(user.updateTime!) || person.get('status')!=='suspended') throw Error('Mailbox changed');
      if (preview.accessIds.length || linked.length) {
        if (tenant.get('ownerId')!==actor.uid) {
          const grant=await tx.get(org.collection('members').doc(actor.uid));
          if (grant.get('status')!=='Active' || allowedDomains(grant.get('domainScope')) ||
            !hasOrgPermission(grant.get('permissions')||[],'Org: Admin')) throw Error('Permission changed');
        }
        const docs=await Promise.all(linked.map(d=>tx.get(d.ref)));
        const members=await Promise.all(preview.accessIds.map(id=>tx.get(org.collection('members').doc(id))));
        for(const member of members) {
          if (member.id===tenant.get('ownerId') || member.id===actor.uid ||
              (member.exists && member.get('email')!==preview.email)) throw Error('Membership changed');
        }
        docs.forEach((doc,i)=>{
          if (!doc.updateTime?.isEqual(linked[i].updateTime) || doc.get('email')!==preview.email) throw Error('Review membership changes');
          const patch=detachOrganization(doc.data()!,orgId);
          if(patch) tx.update(doc.ref,{...patch,updatedAt:FieldValue.serverTimestamp()});
          else tx.delete(doc.ref);
        });
        for(const member of members) tx.delete(member.ref);
        if(preview.accessIds.length) tx.update(org,{memberIds:FieldValue.arrayRemove(...preview.accessIds),
          memberEmails:FieldValue.arrayRemove(preview.email),
          ['memberPermissions.'+preview.email.replace(/[~*/\[\].]/g,'__DOT__')]:FieldValue.delete()});
        tx.create(org.collection('mailAuditLogs').doc(),{action:'OFFBOARD_TEAM_ACCESS_REMOVED',actorUid:actor.uid,
          createdAt:updatedAt,timestamp:Timestamp.fromMillis(now),target:uid,expireAt:Timestamp.fromMillis(now+30*86400000)});
      }
      tx.update(mailbox,{offboardingPending:true,offboardedAt:updatedAt,role:'MEMBER',
        sessionsRevokedAt:now,sessionRevokedAt:now});
    });
    await invalidateOrgCache(orgId);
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
