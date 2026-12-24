'use server';

import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { assertStepUpMfa, verifyUserOrgAccess } from './auth-helper';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { adminAuth, adminDb } from '@/firebase/admin';
import { ORG_ADMIN_PERMISSION, escapeEmailFieldKey } from '@/lib/team-permissions';
import { callStalwartJmap, dispatchStalwartApi } from '@/lib/mail-internal';
import { validateDomain } from '@/lib/domain-validation';
import { TERMS_VERSION, PRIVACY_VERSION } from '@/lib/compliance';
import {
  resolveOrganizationOwnerEmail,
  sendRevletAlertEmail,
} from '@/lib/revlet-alerts';

const MAX_OWNED_ORGS_PER_USER = 25;
const STRICT_EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
const PHONE_REGEX = /^\+?[0-9\s\-()]{7,20}$/;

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
    legalAccepted?: boolean;
    termsVersion?: string;
    privacyVersion?: string;
  }
) {
  if (!idToken) return { success: false, error: 'Authentication required.' };
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;
    const ownerEmail = (decoded.email || '').toLowerCase().trim();
    const ownerName = (decoded.name || ownerEmail.split('@')[0] || 'Account Owner').trim();

    // T2: Require explicit terms + age acceptance (contract basis, not consent)
    if (!input.legalAccepted) {
      return { success: false, error: 'You must accept the Terms of Service and Privacy Policy to continue.' };
    }

    const cleanName = (input.name || '').trim().slice(0, 120);
    if (!cleanName || cleanName.length < 3) {
      return { success: false, error: 'Organization name must be at least 3 characters.' };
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
    const contactPhone = (input.contactPhone || '').trim().slice(0, 40);

    if (contactEmail && !STRICT_EMAIL_REGEX.test(contactEmail)) {
      return { success: false, error: 'Primary contact email must be a valid email address.' };
    }
    if (currentEmail && !STRICT_EMAIL_REGEX.test(currentEmail)) {
      return { success: false, error: 'General contact email must be a valid email address.' };
    }
    if (contactPhone && !PHONE_REGEX.test(contactPhone)) {
      return { success: false, error: 'Contact phone number must be 7–20 digits.' };
    }

    // Determine trial eligibility: strictly one organization per user account receives the 14-day Standard trial
    const userRef = adminDb.collection('users').doc(uid);
    const userSnap = await userRef.get();
    const userData = userSnap.data() || {};

    let isEligibleForTrial = false;
    if (!userData.trialClaimed && !userData.trialOrgId) {
      const existingTrialOrgs = await adminDb
        .collection('organizations')
        .where('ownerId', '==', uid)
        .where('mailBillingProvider', '==', 'trial')
        .limit(1)
        .get();
      if (existingTrialOrgs.empty) {
        isEligibleForTrial = true;
      }
    }

    const TRIAL_DAYS = 14;
    const trialExpiresAt = isEligibleForTrial
      ? new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString()
      : null;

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
      mailPlanTier: isEligibleForTrial ? 'standard' : null,
      mailBillingStatus: isEligibleForTrial ? 'active' : 'inactive',
      mailBillingProvider: isEligibleForTrial ? 'trial' : null,
      mailBillingExpiresAt: trialExpiresAt,
      mailMonthlyLimit: isEligibleForTrial ? 1000 : 0,
      mailDailyLimit: isEligibleForTrial ? 100 : 0,
      mailOveragesEnabled: false,
      ...(isEligibleForTrial && {
        mailTrialStartedAt: FieldValue.serverTimestamp(),
      }),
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

    if (isEligibleForTrial) {
      batch.set(
        userRef,
        {
          trialClaimed: true,
          trialOrgId: docRef.id,
          trialClaimedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    await batch.commit();

    // T2: Persist terms acceptance on the user doc (server-only field, clients cannot write it)
    await userRef.set(
      {
        legal: {
          termsVersion: input.termsVersion || TERMS_VERSION,
          privacyVersion: input.privacyVersion || PRIVACY_VERSION,
          acceptedAt: FieldValue.serverTimestamp(),
          minAgeConfirmed: true,
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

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
    const authResult = await verifyUserOrgAccess(idToken, orgId);
    if (!authResult.isOwner) {
      return { success: false, error: 'Only the organization owner can update organization details.' };
    }

    const cleanName = (input.name || '').trim().slice(0, 120);
    if (!cleanName || cleanName.length < 3) {
      return { success: false, error: 'Organization name must be at least 3 characters.' };
    }

    const cleanCurrentEmail = (input.currentEmail || '').toLowerCase().trim().slice(0, 254);
    const cleanContactEmail = (input.contactEmail || '').toLowerCase().trim().slice(0, 254);
    const cleanContactPhone = (input.contactPhone || '').trim().slice(0, 40);
    if (cleanCurrentEmail && !STRICT_EMAIL_REGEX.test(cleanCurrentEmail)) {
      return { success: false, error: 'General contact email must be a valid email address.' };
    }
    if (cleanContactEmail && !STRICT_EMAIL_REGEX.test(cleanContactEmail)) {
      return { success: false, error: 'Primary contact email must be a valid email address.' };
    }
    if (cleanContactPhone && !PHONE_REGEX.test(cleanContactPhone)) {
      return { success: false, error: 'Contact phone number must be 7–20 digits.' };
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const batch = adminDb.batch();
    batch.update(orgRef, {
      name: cleanName,
      address: (input.address || '').trim().slice(0, 240),
      phone: (input.phone || '').trim().slice(0, 40),
      currentEmail: cleanCurrentEmail,
      contactName: (input.contactName || '').trim().slice(0, 120),
      contactPhone: cleanContactPhone,
      contactEmail: cleanContactEmail,
      description: (input.description || '').trim().slice(0, 500),
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(orgRef.collection('teamAuditLogs').doc(), {
      action: 'org.update_metadata',
      orgId,
      actorUid: authResult.uid,
      actorEmail: authResult.email || '',
      details: { name: cleanName, contactEmail: cleanContactEmail, currentEmail: cleanCurrentEmail },
      timestamp: FieldValue.serverTimestamp(),
      createdAt: new Date().toISOString(),
    });
    await batch.commit();
    await invalidateOrgCache(orgId);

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
    const [orgSnap, memberSubSnap] = await Promise.all([
      orgRef.get(),
      orgRef.collection('members').doc(uid).get(),
    ]);
    if (!orgSnap.exists) {
      return { success: false, error: 'Organization not found.' };
    }
    const orgData = orgSnap.data() || {};
    if (orgData.status === 'Pending Deletion') {
      return { success: false, error: 'This organization is currently being deleted.' };
    }
    if (orgData.ownerId === uid) {
      return { success: false, error: 'Organization owners cannot leave their own organization. Delete it instead.' };
    }

    const memberIds: string[] = Array.isArray(orgData.memberIds) ? orgData.memberIds : [];
    if (!memberSubSnap.exists && !memberIds.includes(uid)) {
      return { success: false, error: 'You are not a member of this organization.' };
    }

    const storedMemberEmail = String(memberSubSnap.data()?.email || '').toLowerCase().trim();
    const emailsToRemove = Array.from(new Set([email, storedMemberEmail].filter(Boolean)));

    const [teamByUidSnap, teamByEmailSnap] = await Promise.all([
      adminDb.collection('teamMembers').where('memberUid', '==', uid).get(),
      email && decoded.email_verified === true
        ? adminDb.collection('teamMembers').where('email', '==', email).get()
        : Promise.resolve(null),
    ]);
    const teamDocRefs = new Map<string, FirebaseFirestore.DocumentReference>();
    for (const d of teamByUidSnap.docs) teamDocRefs.set(d.id, d.ref);
    if (teamByEmailSnap) {
      for (const d of teamByEmailSnap.docs) {
        const dd = d.data() || {};
        if (!dd.memberUid || dd.memberUid === uid) {
          teamDocRefs.set(d.id, d.ref);
        }
      }
    }
    const refsList = Array.from(teamDocRefs.values());

    await adminDb.runTransaction(async (tx) => {
      const freshTeamSnaps = await Promise.all(refsList.map((ref) => tx.get(ref)));

      const orgUpdate: Record<string, any> = {
        memberIds: FieldValue.arrayRemove(uid),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (emailsToRemove.length > 0) {
        orgUpdate.memberEmails = FieldValue.arrayRemove(...emailsToRemove);
        for (const em of emailsToRemove) {
          orgUpdate[`memberPermissions.${escapeEmailFieldKey(em)}`] = FieldValue.delete();
        }
      }
      tx.update(orgRef, orgUpdate);
      tx.delete(orgRef.collection('members').doc(uid));

      for (const freshSnap of freshTeamSnaps) {
        if (!freshSnap.exists) continue;
        const tData = freshSnap.data() || {};
        const orgIds: string[] = Array.isArray(tData.organizationIds)
          ? tData.organizationIds
          : tData.organizationId
            ? [tData.organizationId]
            : [];
        if (!orgIds.includes(orgId)) continue;
        const remaining = orgIds.filter((id) => id !== orgId);
        if (remaining.length === 0) {
          tx.delete(freshSnap.ref);
        } else {
          const nextOrgPerms = { ...(tData.orgPermissions || {}) };
          delete nextOrgPerms[orgId];
          const nextFlatPerms = Array.from(new Set(Object.values(nextOrgPerms).flat() as string[]));
          tx.update(freshSnap.ref, {
            organizationIds: remaining,
            organizationId: remaining[0],
            orgPermissions: nextOrgPerms,
            permissions: nextFlatPerms,
            accessMode: nextFlatPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'services',
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }

      tx.set(orgRef.collection('teamAuditLogs').doc(), {
        action: 'team.member_left',
        orgId,
        actorUid: uid,
        actorEmail: email,
        targetUid: uid,
        targetEmail: email,
        timestamp: FieldValue.serverTimestamp(),
        createdAt: new Date().toISOString(),
      });
    });

    await invalidateOrgCache(orgId);

    return { success: true };
  } catch (error: any) {
    return { success: false, error: error?.message || 'Failed to leave organization.' };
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
    const authResult = await verifyUserOrgAccess(idToken, orgId, undefined, undefined, {
      allowPendingDeletion: true,
    });
    if (!authResult.isOwner) {
      return { success: false, error: 'Unauthorized: Only the organization owner can delete this organization.' };
    }

    assertStepUpMfa(authResult.uid, stepUpToken);

    const orgRef = adminDb.collection('organizations').doc(orgId);

    // Atomically check active Legal Holds and claim deletion lock inside one transaction
    const claimResult = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(orgRef);
      if (!snap.exists) {
        throw new Error('Organization not found.');
      }
      const data = snap.data() || {};
      if (data.status === 'Pending Deletion') {
        throw new Error('Deletion is already in progress for this organization.');
      }
      const holdsSnap = await tx.get(
        orgRef.collection('mailLegalHolds').where('status', '==', 'active').limit(1)
      );
      if (!holdsSnap.empty || Number(data.activeLegalHoldCount || 0) > 0) {
        throw new Error('LEGAL_HOLD_ACTIVE: This organization has an active Legal Hold and cannot be deleted until all holds are released.');
      }
      const prevStatus = String(data.status || 'Active');
      tx.update(orgRef, {
        status: 'Pending Deletion',
        deletionRequestedAt: new Date().toISOString(),
        deletionRequestedBy: authResult.email || authResult.uid,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { orgData: data, previousStatus: prevStatus };
    });

    await invalidateOrgCache(orgId);

    const { orgData, previousStatus } = claimResult;
    const orgName = String(orgData.name || orgData.domain || orgId);
    const orgDomain = String(orgData.domain || 'N/A');
    const ownerEmail =
      (await resolveOrganizationOwnerEmail(orgData)) ||
      (authResult.email ? authResult.email.toLowerCase().trim() : null);
    const domain = String(orgData.domain || '').toLowerCase().replace(/\.$/, '').trim();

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
      securityEventsSnap,
      deliveryEventsSnap,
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
      mailMcpSettingsSnap,
      mailRoutingResSnap,
      billingPrivateSnap,
      mailSettingsWritersSnap,
      mailSettingsCommitsSnap,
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
      orgRef.collection('mailSecurityEvents').get(),
      orgRef.collection('mailDeliveryEvents').get(),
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
      orgRef.collection('mailMcpSettings').get(),
      orgRef.collection('mailRoutingReservations').get(),
      orgRef.collection('billingPrivate').get(),
      orgRef.collection('mailSettingsWriters').get(),
      orgRef.collection('mailSettingsCommits').get(),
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
      const mailboxEmails = Array.from(
        new Set([
          ...mailUsersSnap.docs.map((uDoc) => String(uDoc.data().primaryEmail || '').toLowerCase().trim()),
          ...mailSharedSnap.docs.map((sDoc) => String(sDoc.data().email || sDoc.data().primaryEmail || '').toLowerCase().trim()),
        ].filter((e) => e && e.endsWith(`@${domain}`)))
      );
      for (const principalEmail of mailboxEmails) {
        await dispatchStalwartApi('DELETE', `/api/principal/${encodeURIComponent(principalEmail)}`).catch(() => null);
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

    // Clean up any top-level mailSnoozes linked to this org's mailboxes
    const orgSnoozesSnap = await adminDb
      .collection('mailSnoozes')
      .where('orgId', '==', orgId)
      .limit(200)
      .get()
      .catch(() => null);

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
      ...securityEventsSnap.docs.map(d => d.ref),
      ...deliveryEventsSnap.docs.map(d => d.ref),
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
      ...mailMcpSettingsSnap.docs.map((d) => d.ref),
      ...mailRoutingResSnap.docs.map((d) => d.ref),
      ...billingPrivateSnap.docs.map((d) => d.ref),
      ...mailSettingsWritersSnap.docs.map((d) => d.ref),
      ...mailSettingsCommitsSnap.docs.map((d) => d.ref),
    ];

    // Also delete migrationBatches (+ mailboxes & errors), migrationArchives (+ Storage), and nested mailAppPasswords
    const [migBatchesSnap, migArchivesSnap] = await Promise.all([
      orgRef.collection('migrationBatches').get(),
      orgRef.collection('migrationArchives').get(),
    ]);
    for (const mbDoc of migBatchesSnap.docs) {
      const [tasksSnap, errsSnap] = await Promise.all([
        mbDoc.ref.collection('mailboxes').get(),
        mbDoc.ref.collection('errors').get(),
      ]);
      for (const t of tasksSnap.docs) subRefs.push(t.ref);
      for (const e of errsSnap.docs) subRefs.push(e.ref);
      subRefs.push(mbDoc.ref);
    }
    if (!migArchivesSnap.empty) {
      const { getStorage } = await import('firebase-admin/storage');
      const bucketName =
        process.env.FIREBASE_STORAGE_BUCKET ||
        process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
        `${process.env.FIREBASE_PROJECT_ID || 'revlet'}.firebasestorage.app`;
      const bucket = getStorage().bucket(bucketName);
      await Promise.all(
        migArchivesSnap.docs.map((ad) =>
          bucket.file(String(ad.get('storagePath'))).delete({ ignoreNotFound: true }).catch(() => {})
        )
      );
      for (const ad of migArchivesSnap.docs) subRefs.push(ad.ref);
    }
    for (const uDoc of mailUsersSnap.docs) {
      const appPwSnap = await uDoc.ref.collection('appPasswords').get().catch(() => null);
      if (appPwSnap) for (const ap of appPwSnap.docs) subRefs.push(ap.ref);
    }
    for (const ref of subRefs) {
      ops.push((b) => b.delete(ref));
    }

    // Delete the organization document itself + any top-level mailSnoozes
    if (orgSnoozesSnap && !orgSnoozesSnap.empty) {
      for (const sDoc of orgSnoozesSnap.docs) {
        ops.push((b) => b.delete(sDoc.ref));
      }
    }
    ops.push((b) => b.delete(orgRef));

    // Commit in <= 400-operation chunks to stay well under Firestore's 500-op batch limit
    for (let i = 0; i < ops.length; i += 400) {
      const batch = adminDb.batch();
      for (const applyOp of ops.slice(i, i + 400)) {
        applyOp(batch);
      }
      await batch.commit();
    }

    await invalidateOrgCache(orgId);

    // Record immutable platform-level organization deletion audit receipt
    await adminDb
      .collection('system')
      .doc('orgDeletionLogs')
      .collection('records')
      .add({
        orgId,
        orgName,
        domain: orgDomain,
        actorUid: authResult.uid,
        actorEmail: authResult.email || null,
        ownerId: orgData.ownerId || null,
        deletedSubdocsCount: subRefs.length,
        deletedAt: new Date().toISOString(),
        timestamp: FieldValue.serverTimestamp(),
      })
      .catch(() => {});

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
            { label: 'Actioned By', value: authResult.email || ownerEmail },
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
