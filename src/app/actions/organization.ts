'use server';

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { assertStepUpMfa, verifyUserOrgAccess } from './auth-helper';
import { adminAuth, adminDb } from '@/firebase/admin';
import { ORG_ADMIN_PERMISSION } from '@/lib/team-permissions';
import { callStalwartJmap, dispatchStalwartApi } from '@/lib/mail-internal';
import { validateDomain } from '@/lib/domain-validation';
import {
  resolveOrganizationOwnerEmail,
  sendRevletAlertEmail,
} from '@/lib/revlet-alerts';

const MAX_OWNED_ORGS_PER_USER = 25;

/**
 * Unified server action for creating a new organization workspace across
 * Sign-Up, Account Home, and the Org Switcher. Validates and normalizes
 * the domain, enforces per-user quotas & domain binding checks, and
 * populates required contact & membership fields atomically.
 */
export async function createOrganizationWorkspace(
  idToken: string,
  input: {
    name: string;
    domain: string;
    contactName?: string;
    contactEmail?: string;
    contactPhone?: string;
    currentEmail?: string;
    address?: string;
    phone?: string;
    description?: string;
  }
) {
  if (!idToken) return { success: false, error: 'Authentication required.' };
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;
    const ownerEmail = (decoded.email || '').toLowerCase().trim();
    const ownerName = (decoded.name || ownerEmail.split('@')[0] || 'Account Owner').trim();

    const cleanName = (input.name || '').trim().slice(0, 120);
    if (!cleanName) {
      return { success: false, error: 'Organization name is required.' };
    }

    const domainCheck = validateDomain(input.domain || '');
    if (!domainCheck.valid) {
      return { success: false, error: domainCheck.error || 'A valid root domain (e.g. example.com) is required.' };
    }
    const cleanDomain = domainCheck.domain;

    // Check existing owned organizations (quota, email verification for additional orgs, duplicate domain)
    const ownedSnap = await adminDb
      .collection('organizations')
      .where('ownerId', '==', uid)
      .get();

    if (ownedSnap.size >= MAX_OWNED_ORGS_PER_USER) {
      return {
        success: false,
        error: `You have reached the maximum limit of ${MAX_OWNED_ORGS_PER_USER} owned organizations.`,
      };
    }

    if (ownedSnap.size >= 1 && decoded.email_verified !== true) {
      return {
        success: false,
        error: 'Please verify your account email address before registering additional organizations.',
      };
    }

    const alreadyOwnedSameDomain = ownedSnap.docs.some(
      (d) => String(d.data()?.domain || '').toLowerCase() === cleanDomain
    );
    if (alreadyOwnedSameDomain) {
      return {
        success: false,
        error: `You already have an organization registered for ${cleanDomain}.`,
      };
    }

    // Prevent claiming a domain that is already actively bound to another tenant's mail service
    const mailBindingSnap = await adminDb.collection('mailDomainBindings').doc(cleanDomain).get();
    if (mailBindingSnap.exists) {
      const boundOrgId = String(mailBindingSnap.data()?.orgId || '');
      if (boundOrgId) {
        return {
          success: false,
          error: `The domain ${cleanDomain} is already verified and active under another organization.`,
        };
      }
    }

    const uniqueSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const prefix = cleanName.replace(/[^a-zA-Z0-9]/g, '').substring(0, 3).toUpperCase() || 'ORG';
    const orgCode = `${prefix}-${uniqueSuffix}`;

    const contactName = (input.contactName || ownerName).trim().slice(0, 120);
    const contactEmail = (input.contactEmail || ownerEmail).toLowerCase().trim().slice(0, 254);
    const currentEmail = (input.currentEmail || '').toLowerCase().trim().slice(0, 254);

    const docRef = adminDb.collection('organizations').doc();
    const batch = adminDb.batch();
    batch.set(docRef, {
      ownerId: uid,
      ownerName,
      ownerEmail: ownerEmail || null,
      memberIds: [uid],
      memberEmails: ownerEmail ? [ownerEmail] : [],
      name: cleanName,
      domain: cleanDomain,
      code: orgCode,
      contactName,
      contactEmail,
      contactPhone: (input.contactPhone || '').trim().slice(0, 40),
      currentEmail,
      address: (input.address || '').trim().slice(0, 240),
      phone: (input.phone || '').trim().slice(0, 40),
      description: (input.description || '').trim().slice(0, 500),
      status: 'Active',
      mailServiceActive: false,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    // Atomically write authoritative UID-keyed owner membership subdoc
    batch.set(docRef.collection('members').doc(uid), {
      uid,
      email: ownerEmail || null,
      role: 'owner',
      permissions: ['*'],
      status: 'Active',
      joinedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();

    return {
      success: true,
      data: {
        id: docRef.id,
        name: cleanName,
        domain: cleanDomain,
        code: orgCode,
      },
    };
  } catch (error: any) {
    return { success: false, error: error?.message || 'Failed to create organization.' };
  }
}

/**
 * Validated server action for updating editable organization metadata.
 * Restricted to organization owner or platform SuperAdmin.
 */
export async function updateOrganizationWorkspace(
  idToken: string,
  orgId: string,
  input: {
    name: string;
    address?: string;
    phone?: string;
    currentEmail?: string;
    contactName?: string;
    contactPhone?: string;
    contactEmail?: string;
    description?: string;
  }
) {
  if (!idToken || !orgId) {
    return { success: false, error: 'Authentication and organization ID are required.' };
  }
  try {
    const authResult = await verifyUserOrgAccess(idToken, orgId, undefined, [ORG_ADMIN_PERMISSION]);
    if (!authResult.isOwner) {
      return { success: false, error: 'Only the organization owner can update organization details.' };
    }

    const cleanName = (input.name || '').trim().slice(0, 120);
    if (!cleanName) {
      return { success: false, error: 'Organization name is required.' };
    }

    const cleanCurrentEmail = (input.currentEmail || '').toLowerCase().trim().slice(0, 254);
    const cleanContactEmail = (input.contactEmail || '').toLowerCase().trim().slice(0, 254);
    if (cleanCurrentEmail && !cleanCurrentEmail.includes('@')) {
      return { success: false, error: 'General contact email must be a valid email address.' };
    }
    if (cleanContactEmail && !cleanContactEmail.includes('@')) {
      return { success: false, error: 'Primary contact email must be a valid email address.' };
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    await orgRef.update({
      name: cleanName,
      address: (input.address || '').trim().slice(0, 240),
      phone: (input.phone || '').trim().slice(0, 40),
      currentEmail: cleanCurrentEmail,
      contactName: (input.contactName || '').trim().slice(0, 120),
      contactPhone: (input.contactPhone || '').trim().slice(0, 40),
      contactEmail: cleanContactEmail,
      description: (input.description || '').trim().slice(0, 500),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { success: true };
  } catch (error: any) {
    return { success: false, error: error?.message || 'Failed to update organization.' };
  }
}

/**
 * Allows a non-owner member to cleanly leave a shared organization workspace.
 */
export async function leaveOrganizationWorkspace(idToken: string, orgId: string) {
  if (!idToken || !orgId) {
    return { success: false, error: 'Authentication and organization ID are required.' };
  }
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;
    const email = (decoded.email || '').toLowerCase().trim();

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();
    if (!orgSnap.exists) {
      return { success: false, error: 'Organization not found.' };
    }
    const orgData = orgSnap.data() || {};
    if (orgData.ownerId === uid) {
      return { success: false, error: 'Organization owners cannot leave their own organization. Delete it instead.' };
    }

    const permKey = email ? `memberPermissions.${email.replace(/\./g, '__DOT__')}` : null;
    const teamSnap = await adminDb.collection('teamMembers').where('memberUid', '==', uid).get();

    await adminDb.runTransaction(async (tx) => {
      const orgUpdate: Record<string, any> = {
        memberIds: FieldValue.arrayRemove(uid),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (email) {
        orgUpdate.memberEmails = FieldValue.arrayRemove(email);
      }
      if (permKey) {
        orgUpdate[permKey] = FieldValue.delete();
      }
      tx.update(orgRef, orgUpdate);
      tx.delete(orgRef.collection('members').doc(uid));

      for (const tDoc of teamSnap.docs) {
        const tData = tDoc.data() || {};
        const orgIds: string[] = Array.isArray(tData.organizationIds)
          ? tData.organizationIds
          : tData.organizationId
            ? [tData.organizationId]
            : [];
        if (!orgIds.includes(orgId)) continue;
        const remaining = orgIds.filter((id) => id !== orgId);
        if (remaining.length === 0) {
          tx.delete(tDoc.ref);
        } else {
          const nextOrgPerms = { ...(tData.orgPermissions || {}) };
          delete nextOrgPerms[orgId];
          const nextFlatPerms = Array.from(new Set(Object.values(nextOrgPerms).flat() as string[]));
          tx.update(tDoc.ref, {
            organizationIds: remaining,
            organizationId: remaining[0],
            orgPermissions: nextOrgPerms,
            permissions: nextFlatPerms,
            accessMode: nextFlatPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'custom',
          });
        }
      }
    });

    return { success: true };
  } catch (error: any) {
    return { success: false, error: error?.message || 'Failed to leave organization.' };
  }
}

/**
 * Reconciles active UID-bound organizations/{orgId}/members/{uid} subcollection grants
 * into each parent organization's memberIds array so the realtime workspace picker
 * never hides a shared organization during migration.
 */
export async function reconcileUserOrgMemberships(idToken: string) {
  if (!idToken) return { success: false, reconciledCount: 0 };
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;
    const membersSnap = await adminDb
      .collectionGroup('members')
      .where('uid', '==', uid)
      .where('status', '==', 'Active')
      .limit(50)
      .get();

    let reconciledCount = 0;
    for (const mDoc of membersSnap.docs) {
      const orgRef = mDoc.ref.parent.parent;
      if (!orgRef || orgRef.parent.id !== 'organizations') continue;
      const orgSnap = await orgRef.get();
      if (!orgSnap.exists) continue;
      const memberIds: string[] = Array.isArray(orgSnap.data()?.memberIds)
        ? orgSnap.data()!.memberIds
        : [];
      if (!memberIds.includes(uid)) {
        await orgRef.update({ memberIds: FieldValue.arrayUnion(uid) });
        reconciledCount++;
      }
    }
    return { success: true, reconciledCount };
  } catch {
    return { success: false, reconciledCount: 0 };
  }
}

export async function deleteOrganization(
  idToken: string,
  orgId: string,
  stepUpToken?: string
) {
  if (!idToken || !orgId) {
    return { success: false, error: 'Missing required parameters' };
  }

  try {
    const authResult = await verifyUserOrgAccess(idToken, orgId);
    if (!authResult.isOwner) {
      return { success: false, error: 'Unauthorized: Only the organization owner can delete this organization.' };
    }

    assertStepUpMfa(authResult.uid, stepUpToken);

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();
    if (!orgSnap.exists) {
      return { success: false, error: 'Organization not found.' };
    }
    const orgData = orgSnap.data() || {};
    const orgName = String(orgData.name || orgData.domain || orgId);
    const orgDomain = String(orgData.domain || 'N/A');
    const ownerEmail =
      (authResult.email ? authResult.email.toLowerCase().trim() : null) ||
      (await resolveOrganizationOwnerEmail(orgData));

    const domain = String(orgData.domain || '').toLowerCase().replace(/\.$/, '').trim();

    // Refuse deletion if any active Legal Hold protects this organization's mail data
    const activeHoldsSnap = await orgRef
      .collection('mailLegalHolds')
      .where('status', '==', 'active')
      .limit(1)
      .get();
    if (!activeHoldsSnap.empty) {
      return {
        success: false,
        error: 'This organization has an active Legal Hold and cannot be deleted until all holds are released.',
      };
    }

    // Mark workspace Pending Deletion before starting cleanup (preserve previous status for rollback on failure)
    const previousStatus = String(orgData.status || 'Active');
    await orgRef.update({
      status: 'Pending Deletion',
      deletionRequestedAt: new Date().toISOString(),
      deletionRequestedBy: authResult.email || authResult.uid,
      updatedAt: FieldValue.serverTimestamp(),
    });

    // 1. Query associated team members and ALL organization subcollections
    const [
      membersLegacySnap,
      membersArraySnap,
      orgMembersSubSnap,
      mailUsersSnap,
      mailGroupsSnap,
      mailSharedSnap,
      mailUserMfaSnap,
      mailUserSettingsSnap,
      mailOusSnap,
      mailHoldsSnap,
      mailDlpSnap,
      mailTransportSnap,
      mailQuarantineSnap,
      mailQuotaSubsSnap,
      mailScheduledSnap,
      mailAuditLogsSnap,
      billingEventsSnap,
      dnsSnapshotsSnap,
      dnsAuditLogsSnap,
      teamAuditLogsSnap,
      secretsSnap,
      privateSecretsSnap,
      snsEventsSnap,
    ] = await Promise.all([
      adminDb.collection('teamMembers').where('organizationId', '==', orgId).get(),
      adminDb.collection('teamMembers').where('organizationIds', 'array-contains', orgId).get(),
      orgRef.collection('members').get(),
      orgRef.collection('mailUsers').get(),
      orgRef.collection('mailGroups').get(),
      orgRef.collection('mailSharedMailboxes').get(),
      orgRef.collection('mailUserMfa').get(),
      orgRef.collection('mailUserSettings').get(),
      orgRef.collection('mailOrgUnits').get(),
      orgRef.collection('mailLegalHolds').get(),
      orgRef.collection('mailDlpRules').get(),
      orgRef.collection('mailTransportRules').get(),
      orgRef.collection('mailQuarantine').get(),
      orgRef.collection('mailQuotaSubmissions').get(),
      orgRef.collection('mailScheduledMessages').get(),
      orgRef.collection('mailAuditLogs').get(),
      orgRef.collection('billingProcessedEvents').get(),
      orgRef.collection('dns_snapshots').get(),
      orgRef.collection('dnsAuditLogs').get(),
      orgRef.collection('teamAuditLogs').get(),
      orgRef.collection('secrets').get(),
      orgRef.collection('privateSecrets').get(),
      orgRef.collection('snsProcessedEvents').get(),
    ]);

    // 2. Only deprovision Stalwart principals/domain if THIS organization owns the verified mail domain binding!
    let ownsMailBinding = false;
    if (domain) {
      const bindingSnap = await adminDb.collection('mailDomainBindings').doc(domain).get();
      if (bindingSnap.exists) {
        ownsMailBinding = bindingSnap.data()?.orgId === orgId;
      } else if (orgData.mailServiceActive === true) {
        const otherActive = await adminDb
          .collection('organizations')
          .where('domain', '==', domain)
          .where('mailServiceActive', '==', true)
          .get();
        ownsMailBinding = !otherActive.docs.some((d) => d.id !== orgId);
      }
    }

    if (ownsMailBinding && domain) {
      for (const uDoc of mailUsersSnap.docs) {
        const primaryEmail = (uDoc.data().primaryEmail || '').toLowerCase().trim();
        if (primaryEmail && primaryEmail.endsWith(`@${domain}`)) {
          await dispatchStalwartApi('DELETE', `/api/principal/${encodeURIComponent(primaryEmail)}`).catch(() => null);
        }
      }
      try {
        const mlRes = await callStalwartJmap([
          ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
        ]);
        const mlList: any[] = mlRes.find((r) => r[0] === 'x:MailingList/get')?.[1]?.list || [];
        const domainMls = mlList
          .filter((m) => (m.emailAddress || '').toLowerCase().endsWith(`@${domain}`))
          .map((m) => m.id)
          .filter(Boolean);
        if (domainMls.length > 0) {
          const mlDelRes = await callStalwartJmap([
            ['x:MailingList/set', { accountId: 'b', destroy: domainMls }, 'delMls'],
          ]);
          const mlNotDestroyed = mlDelRes.find((r) => r[0] === 'x:MailingList/set' && r[2] === 'delMls')?.[1]?.notDestroyed;
          if (mlNotDestroyed && Object.keys(mlNotDestroyed).length > 0) {
            throw new Error('Mail server failed to remove one or more domain mailing lists.');
          }
        }
        const domRes = await callStalwartJmap([
          ['x:Domain/get', { accountId: 'b', ids: null }, 'domList'],
        ]);
        const domList: any[] = domRes.find((r) => r[0] === 'x:Domain/get')?.[1]?.list || [];
        const matchedDom = domList.find((d) => (d.name || '').toLowerCase() === domain);
        if (matchedDom?.id) {
          const domDelRes = await callStalwartJmap([
            ['x:Domain/set', { accountId: 'b', destroy: [matchedDom.id] }, 'delDom'],
          ]);
          const domNotDestroyed = domDelRes.find((r) => r[0] === 'x:Domain/set' && r[2] === 'delDom')?.[1]?.notDestroyed;
          if (domNotDestroyed && Object.keys(domNotDestroyed).length > 0) {
            throw new Error('Mail server failed to remove the organization domain principal.');
          }
        }
      } catch (stalwartErr: any) {
        // Revert status so the organization remains visible in Account Home for retry
        await orgRef
          .update({
            status: previousStatus,
            deletionRequestedAt: FieldValue.delete(),
            deletionRequestedBy: FieldValue.delete(),
            updatedAt: FieldValue.serverTimestamp(),
          })
          .catch(() => {});
        return {
          success: false,
          error: stalwartErr?.message || 'Mail server cleanup failed; organization bindings were preserved for retry.',
        };
      }
    }

    // Release verified domain and DNS zone bindings if owned by this org
    if (domain && ownsMailBinding) {
      const mailBindingRef = adminDb.collection('mailDomainBindings').doc(domain);
      await adminDb.runTransaction(async (tx) => {
        const snap = await tx.get(mailBindingRef);
        if (snap.exists && snap.data()?.orgId === orgId) {
          tx.delete(mailBindingRef);
        }
      });
    }
    if (orgData.cloudflareZoneId) {
      const zoneBindingRef = adminDb.collection('system_zone_bindings').doc(String(orgData.cloudflareZoneId));
      await adminDb.runTransaction(async (tx) => {
        const snap = await tx.get(zoneBindingRef);
        if (snap.exists && snap.data()?.orgId === orgId) {
          tx.delete(zoneBindingRef);
        }
      });
    }

    // 3. Collect all Firestore batch operations (preserving multi-org teamMembers)
    const ops: Array<(batch: FirebaseFirestore.WriteBatch) => void> = [];

    const seenMemberDocs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    for (const d of [...membersLegacySnap.docs, ...membersArraySnap.docs]) {
      seenMemberDocs.set(d.id, d);
    }
    for (const memberDoc of seenMemberDocs.values()) {
      const mData = memberDoc.data();
      const currentOrgIds: string[] = Array.isArray(mData.organizationIds)
        ? mData.organizationIds
        : mData.organizationId
        ? [mData.organizationId]
        : [];
      const remainingOrgIds = currentOrgIds.filter((id) => id !== orgId);
      if (remainingOrgIds.length === 0) {
        ops.push((b) => b.delete(memberDoc.ref));
      } else {
        const rawOrgPerms =
          mData.orgPermissions && typeof mData.orgPermissions === 'object'
            ? (mData.orgPermissions as Record<string, string[]>)
            : {};
        const nextOrgPermissions: Record<string, string[]> = Object.fromEntries(
          Object.entries(rawOrgPerms).filter(
            ([k]) => k !== orgId && k !== '__proto__' && k !== 'constructor' && k !== 'prototype'
          )
        );
        const nextFlatPerms = Array.from(new Set(Object.values(nextOrgPermissions).flat()));
        const nextAccessMode = nextFlatPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'services';
        ops.push((b) =>
          b.update(memberDoc.ref, {
            organizationIds: remainingOrgIds,
            organizationId: remainingOrgIds[0],
            orgPermissions: nextOrgPermissions,
            permissions: nextFlatPerms,
            accessMode: nextAccessMode,
          })
        );
      }
    }

    const subRefs = [
      ...orgMembersSubSnap.docs.map((d) => d.ref),
      ...mailUsersSnap.docs.map((d) => d.ref),
      ...mailGroupsSnap.docs.map((d) => d.ref),
      ...mailSharedSnap.docs.map((d) => d.ref),
      ...mailUserMfaSnap.docs.map((d) => d.ref),
      ...mailUserSettingsSnap.docs.map((d) => d.ref),
      ...mailOusSnap.docs.map((d) => d.ref),
      ...mailHoldsSnap.docs.map((d) => d.ref),
      ...mailDlpSnap.docs.map((d) => d.ref),
      ...mailTransportSnap.docs.map((d) => d.ref),
      ...mailQuarantineSnap.docs.map((d) => d.ref),
      ...mailQuotaSubsSnap.docs.map((d) => d.ref),
      ...mailScheduledSnap.docs.map((d) => d.ref),
      ...mailAuditLogsSnap.docs.map((d) => d.ref),
      ...billingEventsSnap.docs.map((d) => d.ref),
      ...dnsSnapshotsSnap.docs.map((d) => d.ref),
      ...dnsAuditLogsSnap.docs.map((d) => d.ref),
      ...teamAuditLogsSnap.docs.map((d) => d.ref),
      ...secretsSnap.docs.map((d) => d.ref),
      ...privateSecretsSnap.docs.map((d) => d.ref),
      ...snsEventsSnap.docs.map((d) => d.ref),
    ];
    for (const ref of subRefs) {
      ops.push((b) => b.delete(ref));
    }

    // Delete the organization document itself
    ops.push((b) => b.delete(orgRef));

    // Commit in <= 400-operation chunks to stay well under Firestore's 500-op batch limit
    for (let i = 0; i < ops.length; i += 400) {
      const batch = adminDb.batch();
      for (const applyOp of ops.slice(i, i + 400)) {
        applyOp(batch);
      }
      await batch.commit();
    }

    if (ownerEmail) {
      try {
        await sendRevletAlertEmail({
          to: ownerEmail,
          subject: `[Revlet] Organization Deleted: ${orgName}`,
          title: 'Organization Deleted',
          subtitle: 'Account & Organization Activity',
          summaryLines: [
            `Your organization "${orgName}" and its associated team memberships and mail directory records have been permanently deleted.`,
          ],
          details: [
            { label: 'Organization', value: orgName },
            { label: 'Domain', value: orgDomain },
            { label: 'Actioned By', value: ownerEmail },
            { label: 'Timestamp', value: new Date().toISOString() },
          ],
          ctaUrl: 'https://app.revlet.me/account/home',
          ctaLabel: 'Open Account Home',
        });
      } catch {
        // Non-blocking confirmation email
      }
    }

    return { success: true };
  } catch (error: any) {
    console.error('Error deleting organization:', error);
    return { success: false, error: error.message || 'Failed to delete organization' };
  }
}
