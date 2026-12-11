'use server';

import { accountErasureRef } from '@/lib/account-erasure';
import crypto from 'crypto';
import { domainToASCII } from 'node:url';
import { headers } from 'next/headers';
import { after } from 'next/server';
import { sendWelcomeEmail } from '@/lib/auth/welcome-email';
import { z } from 'zod';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { normalizeDomain } from '@/lib/domain-validation';
import { hashMailPasswordAsync } from '@/lib/security/mail-crypto';
import { validateEmailLocalPart, validateMailPassword } from '@/lib/email/shared';
import { FieldValue } from 'firebase-admin/firestore';
import { assertStepUpMfa, verifyUserOrgAccess } from './auth-helper';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { adminAuth, adminDb } from '@/firebase/admin';
import { ORG_ADMIN_PERMISSION, escapeEmailFieldKey } from '@/lib/team-permissions';
import { callStalwartJmap, dispatchStalwartApi } from '@/lib/mail-internal';
import { enforceRateLimit } from "@/lib/security/rate-limit";
import { validateDomain } from '@/lib/domain-validation';
import { TERMS_VERSION, PRIVACY_VERSION } from '@/lib/compliance';
import {
  callAwsSesV2Api,
  resolveOrganizationOwnerEmail,
  sendRevletAlertEmail,
} from '@/lib/revlet-alerts';

const STRICT_EMAIL_REGEX = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;
const PHONE_REGEX = /^\+?[0-9\s\-()]{7,20}$/;

type WorkspaceInput = {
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
};

type WorkspaceResult = { success: true; data: { id: string; name: string; domain: string; code: string } } |
  { success: false; error: string };

export async function createOrganizationWorkspace(idToken: string, input: WorkspaceInput): Promise<WorkspaceResult> {
  if (!idToken) return { success: false, error: 'Authentication required.' };
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const limit = await enforceRateLimit({ key: decoded.uid, bucket: 'createWorkspace', limit: 5, windowSec: 60 });
    if (!limit.allowed) return { success: false, error: 'Too many attempts. Try again in a minute.' };
    return await provisionWorkspace(decoded.uid, decoded.email || '', decoded.name || '', input);
  } catch {
    return { success: false, error: 'Could not create the workspace. Try again.' };
  }
}

async function provisionWorkspace(
  uid: string,
  email: string,
  displayName: string,
  input: WorkspaceInput,
  signup?: { recoveryEmail: string; mailboxPasswordHash: string },
): Promise<WorkspaceResult> {
  const ownerEmail = email.toLowerCase().trim();
  const ownerName = (displayName || ownerEmail.split('@')[0] || 'Account Owner').trim();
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

  const accounts = adminDb.collection('organizations');
  const docRef = accounts.doc();
  const domainRef = docRef.collection('domains').doc(cleanDomain);
  const bindingRef = adminDb.collection('mailDomainBindings').doc(cleanDomain);
  const verificationToken = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const outcome = await adminDb.runTransaction(async tx => {
    const erasure = await tx.get(accountErasureRef(uid));
    if (erasure.exists) return { error: 'This account is being deleted.' };
    const existing = await tx.get(accounts.where('ownerId', '==', uid).limit(2));
    if (existing.size === 1 && existing.docs[0].get('domain') === cleanDomain) {
      const account = existing.docs[0];
      if (['suspended', 'pending deletion'].includes(String(account.get('status')).toLowerCase())) {
        return { error: 'Your existing workspace is unavailable.' };
      }
      return { id: account.id, name: account.get('name') as string, code: account.get('code') as string };
    }
    if (!existing.empty) return { error: 'You already own a RevletMail workspace.' };
    const binding = await tx.get(bindingRef);
    if (binding.exists) return { error: 'This domain is already verified by another workspace.' };
    tx.create(docRef, {
      ownerId: uid,
      ownerName,
      ownerEmail: ownerEmail || null,
      ...(signup && { recoveryEmail: signup.recoveryEmail }),
      memberIds: [uid],
      memberEmails: ownerEmail ? [ownerEmail] : [],
      name: cleanName,
      domain: cleanDomain,
      primaryDomain: cleanDomain,
      primaryDomainId: cleanDomain,
      revenueCatAppUserId: docRef.id,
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
      mailPlanTier: 'free',
      mailMonthlyLimit: 1000,
      mailDailyLimit: 100,
      mailOveragesEnabled: false,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    // Atomically write authoritative UID-keyed owner membership subdoc
    tx.create(docRef.collection('members').doc(uid), {
      uid,
      email: ownerEmail || null,
      role: 'owner',
      permissions: ['*'],
      roleGroupIds: ['SUPER_ADMIN'],
      domainScope: { mode: 'all', domainIds: [], domains: [] },
      status: 'Active',
      joinedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.create(domainRef, {
      id: cleanDomain, domain: cleanDomain, role: 'primary', status: 'pending_verification',
      verificationToken, ownershipVerifiedAt: null,
      dnsStatus: { ownershipTxt: false, mx: false, spf: false, dkim: false, dmarc: false, lastCheckedAt: null },
      dkimMode: 'byodkim', dkimSelector: '', dkimPublicKey: '', dkimTokens: [],
      sesIdentityCreated: false, stalwartDomainId: null, catchAllUserId: null, catchAllEmail: null,
      createdAt: now, updatedAt: now,
    });
    if (signup) {
      const [firstName, ...lastNames] = ownerName.split(/\s+/);
      tx.create(docRef.collection('mailUsers').doc(uid), {
        firstName, lastName: lastNames.join(' '), displayName: ownerName,
        status: 'active', role: 'ORG_ADMIN', orgUnitPath: '/',
        primaryEmail: ownerEmail, primaryDomain: cleanDomain, aliases: [], aliasDomains: [],
        passwordHash: signup.mailboxPasswordHash, stalwartProvisioned: false,
        createdAt: now, updatedAt: now, deletedAt: null, recoverableUntil: null,
      });
    }
    const userRef = adminDb.collection('users').doc(uid);
    tx.set(userRef,
      {
        ...(signup && {
          email: ownerEmail, displayName: ownerName, recoveryEmail: signup.recoveryEmail,
          createdAt: FieldValue.serverTimestamp(),
        }),
        legal: {
          termsVersion: TERMS_VERSION,
          privacyVersion: PRIVACY_VERSION,
          acceptedAt: FieldValue.serverTimestamp(),
          minAgeConfirmed: true,
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { id: docRef.id, name: cleanName, code: orgCode };
  });
  if ("error" in outcome || !outcome.id) return { success: false, error: outcome.error || "Could not create the workspace." };

  return {
    success: true,
    data: {
      id: outcome.id,
      name: outcome.name,
      domain: cleanDomain,
      code: outcome.code,
    },
  };
}

const consumerDomains = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com']);

function workspaceSignupDomain(input: string) {
  const result = validateDomain(domainToASCII(normalizeDomain(input)));
  if (!result.valid) return { error: result.error || 'Enter a valid domain name.' };
  if ([...consumerDomains].some(domain => result.domain === domain || result.domain.endsWith(`.${domain}`))) {
    return { error: 'Enter a domain your business owns.' };
  }
  return { domain: result.domain };
}

async function signupIp() {
  const request = await headers();
  return (request.get('cf-connecting-ip') || request.get('x-forwarded-for') || '')
    .split(',')[0].trim() || 'unknown';
}

export async function checkWorkspaceSignupDomain(input: string): Promise<{ domain?: string; error?: string }> {
  if (typeof input !== 'string' || input.length > 253) return { error: 'Enter a valid domain name.' };
  const candidate = workspaceSignupDomain(input);
  if (!candidate.domain) return candidate;
  try {
    const limit = await enforceRateLimit({ key: await signupIp(), bucket: 'signupDomain', limit: 30, windowSec: 60 });
    if (!limit.allowed) return { error: 'Too many domain checks. Try again in a minute.' };
    const binding = await adminDb.collection('mailDomainBindings').doc(candidate.domain).get();
    return binding.exists ? { error: 'This domain is already verified by another workspace.' } : candidate;
  } catch {
    return { error: 'Could not check the domain. Try again.' };
  }
}

export async function completeWorkspaceSignup(input: unknown): Promise<
  { success: true; data: { email: string; workspaceId: string } } | { success: false; error: string }
> {
  const parsed = z.object({
    workspaceName: z.string().trim().min(3).max(120),
    adminName: z.string().trim().min(1).max(120),
    recoveryEmail: z.string().trim().email().max(254),
    domain: z.string().min(1).max(253),
    localPart: z.string().min(1).max(64),
    password: z.string().min(12).max(128),
    legalAccepted: z.literal(true),
    turnstileToken: z.string().min(1).max(2048),
  }).safeParse(input);
  if (!parsed.success) return { success: false, error: 'Check your account information and try again.' };
  const data = parsed.data;
  const { domain, error } = workspaceSignupDomain(data.domain);
  if (!domain) return { success: false, error: error || "Enter a valid domain." };
  const local = validateEmailLocalPart(data.localPart, 'Admin username');
  if (!local.valid) return { success: false, error: local.error || "Enter a valid admin username." };
  const email = `${local.prefix}@${domain}`;
  const recoveryEmail = data.recoveryEmail.toLowerCase();
  if (recoveryEmail.endsWith(`@${domain}`)) {
    return { success: false, error: 'Use a recovery email that already receives mail on a different domain.' };
  }
  const passwordError = validateMailPassword(data.password);
  if (passwordError) return { success: false, error: passwordError };

  const notifyWorkspaceOwner = (accountId: string) => {
    after(async () => {
      try {
        const result = await sendWelcomeEmail({
          uid: accountId,
          to: recoveryEmail,
          baseUrl: 'https://app.revlet.me',
        });
        if (result === 'failed') console.error('[workspace signup] Welcome email was not accepted.');
      } catch (error) {
        console.error('[workspace signup] Welcome email failed:', error instanceof Error ? error.name : 'Unknown error');
      }
    });
  };
  let uid: string | undefined;
  try {
    const ip = await signupIp();
    const limit = await enforceRateLimit({ key: ip, bucket: 'workspaceSignup', limit: 5, windowSec: 60 });
    if (!limit.allowed) return { success: false, error: 'Too many attempts. Try again in a minute.' };
    const challenge = await verifyTurnstileToken({ token: data.turnstileToken, expectedAction: 'signup', clientIp: ip });
    if (!challenge.ok) return { success: false, error: challenge.error || "Complete the security check again." };
    if ((await adminDb.collection('mailDomainBindings').doc(domain).get()).exists) {
      return { success: false, error: 'This domain is already verified by another workspace.' };
    }
    const mailboxPasswordHash = await hashMailPasswordAsync(data.password);
    const account = await adminAuth.createUser({ email, password: data.password, displayName: data.adminName });
    uid = account.uid;
    const workspace = await provisionWorkspace(uid, email, data.adminName, {
      name: data.workspaceName, domain, currentEmail: recoveryEmail, contactEmail: recoveryEmail, legalAccepted: true,
    }, { recoveryEmail, mailboxPasswordHash });
    if (!workspace.success) {
      await adminAuth.deleteUser(uid);
      return workspace;
    }
    notifyWorkspaceOwner(account.uid);
    return { success: true, data: { email, workspaceId: workspace.data.id } };
  } catch (error: unknown) {
    const code = (error as { code?: string } | null)?.code;
    if (uid) {
      const owner = await adminDb.collection('organizations').where('ownerId', '==', uid).limit(1).get().catch(() => null);
      if (owner?.empty) await adminAuth.deleteUser(uid).catch(() => {});
      if (owner && !owner.empty) {
        notifyWorkspaceOwner(uid);
        return { success: true, data: { email, workspaceId: owner.docs[0].id } };
      }
    }
    return { success: false, error: code === 'auth/email-already-exists'
      ? 'This admin email is already registered. Sign in or choose another address.'
      : 'Could not create the workspace. Try again.' };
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

    // Atomically claim deletion lock inside a transaction so concurrent calls cannot race
    const claimResult = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(orgRef);
      if (!snap.exists) {
        throw new Error('Organization not found.');
      }
      const data = snap.data() || {};
      if (data.status === 'Pending Deletion') {
        throw new Error('Deletion is already in progress for this organization.');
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
      mailQuotaSubsSnap,
      mailDomainUsageSnap,
      mailScheduledSnap,
      mailAuditLogsSnap,
      billingEventsSnap,
      domainsSnap,
      permissionGroupsSnap,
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
      orgRef.collection('mailDomainUsage').get(),
      orgRef.collection('mailScheduledMessages').get(),
      orgRef.collection('mailAuditLogs').get(),
      orgRef.collection('billingProcessedEvents').get(),
      orgRef.collection('domains').get(),
      orgRef.collection('permissionGroups').get(),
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

    const additionalBindings = await Promise.all(domainsSnap.docs
      .filter(record => record.id !== domain)
      .map(record => adminDb.collection('mailDomainBindings').doc(record.id).get()));
    const ownedBindings = additionalBindings.filter(binding => binding.get('orgId') === orgId);
    const ownedDomains = [...new Set([...(ownsMailBinding && domain ? [domain] : []), ...ownedBindings.map(binding => binding.id)])];
    for (const domain of ownedDomains) {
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
        const ownedBinding = ownedBindings.find(binding => binding.id === domain);
        if (ownedBinding?.get('sesIdentityCreated') === true) {
          const response = await callAwsSesV2Api('DELETE', `/v2/email/identities/${encodeURIComponent(domain)}`);
          if (!response.ok && response.status !== 404) throw new Error('Could not remove the workspace sending identity.');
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

    // Release domain bindings only after provider cleanup succeeds.
    for (const domain of ownedDomains) {
      const binding = adminDb.collection('mailDomainBindings').doc(domain);
      await adminDb.runTransaction(async tx => {
        if ((await tx.get(binding)).get('orgId') === orgId) tx.delete(binding);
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
      ...mailDomainUsageSnap.docs.map((d) => d.ref),
      ...mailQuotaSubsSnap.docs.map((d) => d.ref),
      ...mailScheduledSnap.docs.map((d) => d.ref),
      ...mailAuditLogsSnap.docs.map((d) => d.ref),
      ...billingEventsSnap.docs.map((d) => d.ref),
      ...domainsSnap.docs.map((d) => d.ref),
      ...permissionGroupsSnap.docs.map((d) => d.ref),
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
