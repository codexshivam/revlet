'use server';

import { accountErasureRef } from '@/lib/account-erasure';
import crypto from 'crypto';
import { adminAuth, adminDb } from '@/firebase/admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import {
  ORG_ADMIN_PERMISSION,
  ALL_DOMAINS,
  BUILT_IN_PERMISSION_GROUPS,
  MAIL_ADMIN_PERMISSIONS,
  normalizeStoredDomainScope,
  type DomainScope,
  ADMIN_ALL_PERMISSIONS,
  SERVICE_PERMISSION_OPTIONS,
} from '@/lib/team-permissions';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { verifyStepUpToken } from '@/lib/mfa';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { getEnrolledFactorCounts } from '@/lib/mfa-store';
import { sendRevletAlertEmail } from '@/lib/revlet-alerts';
import { assertStepUpMfa, verifyUserAccountAccess } from './auth-helper';
import { actionFailure } from '@/lib/security/api-error';

const ALLOWED_SERVICE_PERMISSIONS = new Set<string>(
  SERVICE_PERMISSION_OPTIONS.map((opt) => opt.id)
);
const ALLOWED_ALL_PERMISSIONS = new Set<string>([
  ...ALLOWED_SERVICE_PERMISSIONS,
  ...ADMIN_ALL_PERMISSIONS,
]);

const PRIVILEGED_PERMISSIONS = new Set<string>([
  ORG_ADMIN_PERMISSION,
  'Email: Admin',
  'Security: Admin',
  'Compliance: Admin',
  'HelpDesk: Admin',
]);

function isPrivilegedGrant(perms: string[]): boolean {
  return perms.some((p) => PRIVILEGED_PERMISSIONS.has(p));
}

function sanitizeAndValidatePermissions(rawPerms: string[]): { valid: boolean; perms: string[]; invalid?: string[] } {
  const cleaned = Array.from(new Set((rawPerms || []).map((p) => String(p || '').trim()).filter(Boolean).filter(permission => !permission.startsWith('DNS:'))));
  const invalid = cleaned.filter((p) => !ALLOWED_ALL_PERMISSIONS.has(p));
  if (invalid.length > 0) {
    return { valid: false, perms: [], invalid };
  }
  return { valid: true, perms: cleaned };
}

function escapeEmailFieldKey(email: string): string {
  return email
    .toLowerCase()
    .trim()
    .replace(/[~*/\[\].]/g, '__DOT__');
}

async function writeTeamAuditLog(
  orgIds: string[],
  entry: {
    action: string;
    actorUid: string;
    actorEmail: string;
    targetEmail?: string;
    targetUid?: string | null;
    memberId?: string;
    details?: Record<string, any>;
  }
) {
  const uniqueOrgIds = Array.from(new Set(orgIds.filter(Boolean)));
  if (uniqueOrgIds.length === 0) return;
  try {
    const orgSnaps = await Promise.all(
      uniqueOrgIds.map((orgId) => adminDb.collection('organizations').doc(orgId).get())
    );
    const paidOrgIds = orgSnaps
      .filter((snap) => snap.exists && resolveOrgPlanTier(snap.data()) === 'pro')
      .map((snap) => snap.id);
    if (paidOrgIds.length === 0) return;

    const batch = adminDb.batch();
    for (const orgId of paidOrgIds) {
      const logRef = adminDb.collection('organizations').doc(orgId).collection('teamAuditLogs').doc();
      const logData: Record<string, any> = {
        ...entry,
        orgId,
        timestamp: FieldValue.serverTimestamp(),
        createdAt: new Date().toISOString(),
      };
      if (isRetentionEnabled('teamAuditLogs')) {
        const days = getRetentionDays('teamAuditLogs');
        logData.expireAt = Timestamp.fromMillis(Date.now() + days * 24 * 60 * 60 * 1000);
      }
      batch.set(logRef, logData);
    }
    await batch.commit();
  } catch (err) {
    console.error('[team] Failed to write team audit log:', err);
  }
}

function hashInviteToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

function getInviteBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || 'https://app.revlet.me').trim().replace(/\/$/, '');
}

async function verifyCaller(idToken: string) {
  if (!idToken) throw new Error('Unauthorized: Missing credentials.');
  const decoded = await adminAuth.verifyIdToken(idToken, true);
  return {
    uid: decoded.uid,
    email: (decoded.email || '').toLowerCase().trim(),
    emailVerified: decoded.email_verified === true,
    isSuperAdmin: (decoded as any).admin === true,
    name: decoded.name || decoded.email || 'Organization Owner',
  };
}

/**
 * Verifies whether a UID is the organization owner OR holds an Active, UID-bound
 * authoritative organizations/{orgId}/members/{uid} record with ORG_ADMIN_PERMISSION.
 */
function isActiveWorkspaceAdmin(member: FirebaseFirestore.DocumentData | undefined) {
  if (!member || member.status !== 'Active' || normalizeStoredDomainScope(member.domainScope).mode !== 'all') return false;
  const permissions = Array.isArray(member.permissions) ? member.permissions : [];
  return permissions.includes('*') || permissions.includes(ORG_ADMIN_PERMISSION) ||
    (Array.isArray(member.roleGroupIds) && member.roleGroupIds.includes('SUPER_ADMIN'));
}

async function resolveInviteWorkspaces(
  tx: FirebaseFirestore.Transaction,
  orgIds: string[],
  offer: FirebaseFirestore.DocumentData,
  inviteeUid: string,
) {
  if ((await tx.get(accountErasureRef(inviteeUid))).exists) return [];
  const inviterUid = String(offer.invitedByUid || offer.ownerId || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(inviterUid)) return [];
  const validIds = [...new Set(orgIds)].filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id));
  const scope = normalizeStoredDomainScope(offer.domainScope);
  const roleIds: unknown[] = Array.isArray(offer.roleGroupIds) ? offer.roleGroupIds : [];
  if ((scope.mode === 'specific' || roleIds.length) && validIds.length !== 1) return [];
  if (scope.mode === 'specific' && (!scope.domains.length || scope.domains.length > 30 || roleIds.includes('SUPER_ADMIN'))) return [];
  if (roleIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id))) return [];

  const authorized: string[] = [];
  let platformAdmin: boolean | undefined;
  for (const id of validIds) {
    const ref = adminDb.collection('organizations').doc(id);
    const [org, inviter, existing] = await tx.getAll(
      ref, ref.collection('members').doc(inviterUid), ref.collection('members').doc(inviteeUid),
    );
    if (!org.exists || org.get('ownerId') === inviteeUid || existing.exists ||
        ['suspended', 'pending deletion'].includes(String(org.get('status')).toLowerCase())) continue;
    if (org.get('ownerId') !== inviterUid && !isActiveWorkspaceAdmin(inviter.data())) {
      platformAdmin ??= await adminAuth.getUser(inviterUid).then(
        user => !user.disabled && user.customClaims?.admin === true, () => false);
      if (!platformAdmin) continue;
    }
    const customRoles = (roleIds as string[]).filter(role => !Object.hasOwn(BUILT_IN_PERMISSION_GROUPS, role));
    if (customRoles.length) {
      const roles = await tx.getAll(...customRoles.map(role => ref.collection('permissionGroups').doc(role)));
      if (roles.some(role => !role.exists)) continue;
    }
    if (scope.mode === 'specific') {
      const domains = await tx.getAll(...scope.domains.map(domain => ref.collection('domains').doc(domain)));
      const bindings = await tx.getAll(...scope.domains.map(domain => adminDb.collection('mailDomainBindings').doc(domain)));
      if (domains.some((domain, index) => domain.get('domain') !== domain.id ||
          !['active', 'verified'].includes(domain.get('status')) || bindings[index].get('orgId') !== id ||
          bindings[index].get('domainId') !== domain.id ||
          !['active', 'verified'].includes(bindings[index].get('status')))) continue;
    }
    authorized.push(id);
  }
  return authorized;
}

async function uidHasOrgAdmin(orgId: string, orgData: any, uid: string): Promise<boolean> {
  if (!orgData || !uid) return false;
  if (orgData.ownerId === uid) return true;

  const memberSnap = await adminDb
    .collection('organizations')
    .doc(orgId)
    .collection('members')
    .doc(uid)
    .get();
  return isActiveWorkspaceAdmin(memberSnap.data());
}

async function callerHasOrgAdmin(
  orgId: string,
  orgData: any,
  caller: { uid: string; email: string; emailVerified: boolean; isSuperAdmin?: boolean }
): Promise<boolean> {
  if (!orgData) return false;
  if (caller.isSuperAdmin || orgData.ownerId === caller.uid) return true;
  if (!caller.emailVerified || !caller.email) return false;
  return uidHasOrgAdmin(orgId, orgData, caller.uid);
}

/**
 * Lists organizations the caller can manage (owned or Admin-invited) and their team members.
 */
export async function listTeamManagementData(idToken: string) {
  try {
    const caller = await verifyCaller(idToken);

    const [ownedSnap, memberSnap] = await Promise.all([
      adminDb.collection('organizations').where('ownerId', '==', caller.uid).get(),
      adminDb.collection('organizations').where('memberIds', 'array-contains', caller.uid).get(),
    ]);

    const orgMap = new Map<string, any>();
    for (const doc of ownedSnap.docs) {
      const data = doc.data();
      if (data.status !== 'Pending Deletion') {
        orgMap.set(doc.id, { id: doc.id, name: data.name, domain: data.domain, ownerId: data.ownerId });
      }
    }
    if (memberSnap) {
      for (const doc of memberSnap.docs) {
        const data = doc.data();
        if (data.status !== 'Pending Deletion' && (await callerHasOrgAdmin(doc.id, data, caller))) {
          orgMap.set(doc.id, { id: doc.id, name: data.name, domain: data.domain, ownerId: data.ownerId });
        }
      }
    }

    const manageableOrgs = Array.from(orgMap.values());
    const manageableOrgIds = new Set(manageableOrgs.map((o) => o.id));

    if (manageableOrgIds.size === 0) {
      return { success: true, data: { orgs: [], members: [] } };
    }

    // Fetch teamMembers owned by caller OR referencing any manageable org (chunked to avoid 10-item limits)
    const memberDocsMap = new Map<string, any>();
    const orgIdList = Array.from(manageableOrgIds);
    const orgIdChunks: string[][] = [];
    for (let i = 0; i < orgIdList.length; i += 10) {
      orgIdChunks.push(orgIdList.slice(i, i + 10));
    }

    const byOwnerSnap = await adminDb.collection('teamMembers').where('ownerId', '==', caller.uid).get();
    const byOrgSnaps = await Promise.all(
      orgIdChunks.map((chunk) =>
        adminDb.collection('teamMembers').where('organizationIds', 'array-contains-any', chunk).get()
      )
    );

    for (const snap of [byOwnerSnap, ...byOrgSnaps]) {
      for (const doc of snap.docs) {
        const data = doc.data();
        if ((data.email || '').toLowerCase().trim() === caller.email) continue;
        const rawOrgIds: string[] = Array.isArray(data.organizationIds)
          ? data.organizationIds
          : data.organizationId
          ? [data.organizationId]
          : [];
        // Strictly scope returned orgs & permissions to organizations this caller can manage
        const visibleOrgIds = rawOrgIds.filter((oid) => manageableOrgIds.has(oid));
        if (visibleOrgIds.length === 0) continue;

        const scopedOrgPerms: Record<string, string[]> = {};
        for (const oid of visibleOrgIds) {
          if (Array.isArray(data.orgPermissions?.[oid])) {
            scopedOrgPerms[oid] = data.orgPermissions[oid];
          } else if (Array.isArray(data.permissions)) {
            scopedOrgPerms[oid] = data.permissions;
          }
        }
        const scopedFlatPerms = Array.from(new Set(Object.values(scopedOrgPerms).flat()));

        memberDocsMap.set(doc.id, {
          id: doc.id,
          email: data.email,
          organizationId: visibleOrgIds[0],
          organizationIds: visibleOrgIds,
          permissions: scopedFlatPerms,
          orgPermissions: scopedOrgPerms,
          accessMode: scopedFlatPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'services',
          status: data.status || 'Pending',
          invitedBy: data.invitedBy,
        });
      }
    }

    return {
      success: true,
      data: {
        orgs: manageableOrgs,
        members: Array.from(memberDocsMap.values()),
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load team management data.' };
  }
}

/**
 * Invites a team member to one or more owned organizations with granular service-level permissions.
 * Only organization owners can invite team members.
 */
export async function inviteTeamMember(
  idToken: string,
  params: {
    email: string;
    organizationIds: string[];
    accessMode?: 'admin' | 'services';
    permissions: string[];
    orgPermissions?: Record<string, string[]>;
    stepUpToken?: string;
    roleGroupId?: string;
    domainIds?: string[];
  }
) {
  try {
    const caller = await verifyCaller(idToken);

    // Rate limit: 5 invites per minute per UID
    const inviteRl = await enforceRateLimit({ key: `invite:${caller.uid}`, limit: 5, windowSec: 60, bucket: 'invite' });
    if (!inviteRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${inviteRl.retryAfterSec} seconds.` };
    }

    const targetEmail = (params.email || '').toLowerCase().trim();
    const orgIds = Array.from(new Set((params.organizationIds || []).filter(Boolean)));
    const usePermissionGroup = Boolean(params.roleGroupId);
    const fallbackAccessMode: 'admin' | 'services' = params.accessMode === 'admin' ? 'admin' : 'services';

    if (orgIds.length > 30 || orgIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
      return { success: false, error: 'Select valid workspaces.' };
    }
    if (params.domainIds !== undefined && (!Array.isArray(params.domainIds) || (params.domainIds.length && !usePermissionGroup))) {
      return { success: false, error: 'Select a permission group to limit access to specific domains.' };
    }

    let fallbackPermissions: string[];
    if (fallbackAccessMode === 'admin') {
      fallbackPermissions = [...ADMIN_ALL_PERMISSIONS];
    } else {
      const check = sanitizeAndValidatePermissions(params.permissions || []);
      if (!check.valid) {
        return { success: false, error: `Invalid permissions requested: ${check.invalid?.join(', ')}` };
      }
      fallbackPermissions = check.perms.filter((p) => p !== ORG_ADMIN_PERMISSION);
    }

    // Build normalized per-organization permissions map safely (prevents prototype/wildcard injection)
    const resolvedOrgPermMap = new Map<string, string[]>();
    for (const oid of orgIds) {
      if (oid === '__proto__' || oid === 'constructor' || oid === 'prototype') continue;
      const rawPerms =
        params.orgPermissions && Object.prototype.hasOwnProperty.call(params.orgPermissions, oid)
          ? params.orgPermissions[oid]
          : fallbackPermissions;
      const check = sanitizeAndValidatePermissions(rawPerms || []);
      if (!check.valid) {
        return { success: false, error: `Invalid permissions requested: ${check.invalid?.join(', ')}` };
      }
      const isOrgAdmin = check.perms.includes(ORG_ADMIN_PERMISSION);
      resolvedOrgPermMap.set(
        oid,
        isOrgAdmin
          ? [...ADMIN_ALL_PERMISSIONS]
          : check.perms.filter((p) => p !== ORG_ADMIN_PERMISSION)
      );
    }
    const resolvedOrgPermissions: Record<string, string[]> = Object.fromEntries(resolvedOrgPermMap);
    const permissions = Array.from(new Set(Object.values(resolvedOrgPermissions).flat()));
    const accessMode: 'admin' | 'services' = permissions.includes(ORG_ADMIN_PERMISSION)
      ? 'admin'
      : 'services';

    if (!targetEmail || !targetEmail.includes('@')) {
      return { success: false, error: 'Please enter a valid work email address.' };
    }
    if (targetEmail === caller.email) {
      return { success: false, error: 'You cannot invite your own account email.' };
    }
    if (orgIds.length === 0) {
      return { success: false, error: 'Select at least one organization.' };
    }
    for (const oid of orgIds) {
      if (!usePermissionGroup && (resolvedOrgPermissions[oid] || []).length === 0) {
        return { success: false, error: 'Select at least one permission for each selected organization.' };
      }
    }

    // Require Step-Up MFA when granting any privileged admin permission
    if (usePermissionGroup || isPrivilegedGrant(permissions)) {
      assertStepUpMfa(caller.uid, params.stepUpToken);
    }

    // Verify caller is owner or Org Admin for EVERY selected organization
    // and ensure the invitee is not already the owner of any selected organization
    const orgDocs = await Promise.all(
      orgIds.map((id) => adminDb.collection('organizations').doc(id).get())
    );
    for (const orgDoc of orgDocs) {
      if (!orgDoc.exists) {
        return { success: false, error: 'One or more selected organizations no longer exist.' };
      }
      const orgData = orgDoc.data() || {};
      if (!(await callerHasOrgAdmin(orgDoc.id, orgData, caller))) {
        return {
          success: false,
          error: 'Only an organization owner or Admin can invite team members.',
        };
      }
      const ownerEmail = String(orgData.ownerEmail || '').toLowerCase().trim();
      if (ownerEmail && ownerEmail === targetEmail) {
        return {
          success: false,
          error: `${targetEmail} is already the owner of ${orgData.name || orgData.domain || orgDoc.id}.`,
        };
      }
    }

    let domainScope: DomainScope = ALL_DOMAINS;
    let roleGroupIds: string[] = [];
    if (params.roleGroupId) {
      const roleId = params.roleGroupId;
      if (orgIds.length !== 1 || permissions.length || !/^[A-Za-z0-9_-]{1,100}$/.test(roleId)) {
        return { success: false, error: 'Select one workspace and one permission group.' };
      }
      const account = orgDocs[0].ref;
      if (!Object.hasOwn(BUILT_IN_PERMISSION_GROUPS, roleId) && !(await account.collection('permissionGroups').doc(roleId).get()).exists) {
        return { success: false, error: 'Permission group is unavailable.' };
      }
      const domainIds = [...new Set(params.domainIds ?? [])];
      if (domainIds.length) {
        if (roleId === 'SUPER_ADMIN' || domainIds.length > 30 ||
            domainIds.some(id => typeof id !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(id))) {
          return { success: false, error: 'Select valid domains for this role.' };
        }
        const records = await Promise.all(domainIds.map(id => account.collection('domains').doc(id).get()));
        if (records.some(record => record.get('domain') !== record.id || !['active', 'verified'].includes(record.get('status')))) {
          return { success: false, error: 'Select verified domains in this workspace.' };
        }
        domainScope = { mode: 'specific', domainIds, domains: [...domainIds] };
      }
      roleGroupIds = [roleId];
    }

    // Prevent duplicate Pending/Active/Suspended teamMembers records for overlapping organizations
    const existingSnap = await adminDb
      .collection('teamMembers')
      .where('email', '==', targetEmail)
      .limit(25)
      .get();
    const nowMs = Date.now();
    for (const existingDoc of existingSnap.docs) {
      const ed = existingDoc.data() || {};
      if (ed.revoked === true) continue;
      if (ed.status === 'Pending' && typeof ed.expiresAt === 'number' && ed.expiresAt < nowMs) {
        continue;
      }
      const existingOrgIds: string[] = Array.isArray(ed.organizationIds)
        ? ed.organizationIds
        : ed.organizationId
        ? [ed.organizationId]
        : [];
      const overlap = orgIds.find((oid) => existingOrgIds.includes(oid));
      if (overlap) {
        const statusLabel = ed.status || 'existing';
        return {
          success: false,
          error: `${targetEmail} already has a ${statusLabel.toLowerCase()} record for one of the selected organizations. Edit or resend the existing record instead.`,
        };
      }
    }

    // Resolve caller display name from users collection if available
    let ownerDisplayName = caller.name;
    try {
      const callerUserDoc = await adminDb.collection('users').doc(caller.uid).get();
      const callerDisplay = callerUserDoc.data()?.displayName;
      if (callerDisplay) ownerDisplayName = callerDisplay;
    } catch {
      // Fallback to token name/email
    }

    // Every invitation is created as an explicit Pending offer with an opaque token.
    // Never silently merge into or expand an existing Active membership.
    const initialStatus: 'Pending' = 'Pending';
    const rawToken = crypto.randomBytes(24).toString('base64url');
    const inviteTokenHash = hashInviteToken(rawToken);
    const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const inviteUrl = `${getInviteBaseUrl()}/invite/${rawToken}`;

    const createdRef = await adminDb.collection('teamMembers').add({
      email: targetEmail,
      organizationIds: orgIds,
      organizationId: orgIds[0],
      ownerId: caller.uid,
      ownerName: ownerDisplayName,
      invitedByUid: caller.uid,
      invitedBy: caller.email,
      accessMode,
      permissions,
      orgPermissions: resolvedOrgPermissions,
      ...(roleGroupIds.length && { roleGroupIds, domainScope }),
      status: initialStatus,
      inviteTokenHash,
      expiresAt,
      expireAt: Timestamp.fromMillis(expiresAt),
      revoked: false,
      invitedAt: FieldValue.serverTimestamp(),
    });
    const memberId = createdRef.id;

    await writeTeamAuditLog(orgIds, {
      action: 'team.invite',
      actorUid: caller.uid,
      actorEmail: caller.email,
      targetEmail,
      memberId,
      details: { accessMode, permissions, orgPermissions: resolvedOrgPermissions },
    });

    let emailSent = false;
    try {
      const orgNames = orgDocs
        .map((d) => String(d.data()?.name || d.data()?.domain || d.id))
        .join(', ');
      const mailRes = await sendRevletAlertEmail({
        to: targetEmail,
        subject: `You've been invited to join ${orgNames} on Revlet`,
        title: 'Workspace Invitation',
        subtitle: 'Join Workspace on Revlet',
        summaryLines: [
          `${ownerDisplayName} (${caller.email}) invited you to join ${orgNames} on Revlet.`,
          'Open the invitation link below to review the offered permissions and accept.',
        ],
        details: [
          { label: 'Workspaces', value: orgNames },
          { label: 'Invited By', value: caller.email },
          { label: 'Access Mode', value: accessMode === 'admin' ? 'Administrator' : 'Scoped Services' },
          { label: 'Expires In', value: '7 days' },
        ],
        ctaUrl: inviteUrl,
        ctaLabel: 'Review & Accept Invitation',
      });
      emailSent = Boolean(mailRes);
    } catch {
      emailSent = false;
    }

    return {
      success: true,
      data: {
        id: memberId,
        email: targetEmail,
        status: initialStatus,
        organizationIds: orgIds,
        permissions,
        inviteUrl,
        emailSent,
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to invite team member.' };
  }
}

/**
 * Suspends or reactivates a team member across all allocated organizations.
 */
export async function updateTeamMemberStatus(
  idToken: string,
  memberId: string,
  newStatus: 'Active' | 'Suspended',
  stepUpToken?: string
) {
  try {
    const caller = await verifyCaller(idToken);
    const memberRef = adminDb.collection('teamMembers').doc(memberId);
    const memberDoc = await memberRef.get();
    if (!memberDoc.exists) {
      return { success: false, error: 'Team member record not found.' };
    }

    const data = memberDoc.data()!;
    const targetEmail = (data.email || '').toLowerCase().trim();
    if (data.memberUid === caller.uid || (caller.email && targetEmail === caller.email)) {
      return { success: false, error: 'You cannot modify your own team membership status.' };
    }

    assertStepUpMfa(caller.uid, stepUpToken);

    const orgIds: string[] = Array.isArray(data.organizationIds)
      ? data.organizationIds
      : data.organizationId
      ? [data.organizationId]
      : [];

    const orgDocs = await Promise.all(
      orgIds.map((id) => adminDb.collection('organizations').doc(id).get())
    );
    const adminChecks = await Promise.all(
      orgDocs.map((docSnap) =>
        docSnap.exists ? callerHasOrgAdmin(docSnap.id, docSnap.data(), caller) : Promise.resolve(false)
      )
    );
    const managedOrgIds = orgDocs
      .filter((docSnap, idx) => docSnap.exists && adminChecks[idx])
      .map((docSnap) => docSnap.id);

    if (managedOrgIds.length === 0) {
      return { success: false, error: 'Only an organization owner or Admin can modify team member status.' };
    }

    const managesAllOrgs = managedOrgIds.length === orgIds.length;
    if (!managesAllOrgs && newStatus === 'Active') {
      return {
        success: false,
        error: 'Only an owner or Admin of all assigned organizations can reactivate this multi-organization record.',
      };
    }

    // If reactivating a user who never accepted/bound a UID, keep as Pending
    const resolvedStatus: 'Active' | 'Pending' | 'Suspended' =
      newStatus === 'Active' && !data.memberUid ? 'Pending' : newStatus;

    const permKey = `memberPermissions.${escapeEmailFieldKey(targetEmail)}`;

    // Atomically update teamMembers, organizations.{memberIds,memberEmails}, and
    // authoritative organizations/{orgId}/members/{uid} in a single transaction.
    await adminDb.runTransaction(async (tx) => {
      const freshMember = await tx.get(memberRef);
      if (!freshMember.exists) {
        throw new Error('Team member record not found.');
      }
      const fd = freshMember.data() || {};
      const memberUid = typeof fd.memberUid === 'string' && fd.memberUid ? fd.memberUid : null;

      if (managesAllOrgs) {
        tx.update(memberRef, {
          status: resolvedStatus,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      for (const orgId of managedOrgIds) {
        const orgRef = adminDb.collection('organizations').doc(orgId);
        const orgMemberRef = memberUid ? orgRef.collection('members').doc(memberUid) : null;
        if (resolvedStatus === 'Suspended' || resolvedStatus === 'Pending') {
          tx.update(orgRef, {
            memberEmails: FieldValue.arrayRemove(targetEmail),
            ...(memberUid ? { memberIds: FieldValue.arrayRemove(memberUid) } : {}),
          });
          if (orgMemberRef) {
            tx.set(
              orgMemberRef,
              {
                uid: memberUid,
                email: targetEmail,
                status: resolvedStatus,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }
        } else {
          const orgPerms = fd.orgPermissions?.[orgId] || fd.permissions || [];
          tx.update(orgRef, {
            memberEmails: FieldValue.arrayUnion(targetEmail),
            ...(memberUid ? { memberIds: FieldValue.arrayUnion(memberUid) } : {}),
            [permKey]: orgPerms,
          });
          if (orgMemberRef) {
            tx.set(
              orgMemberRef,
              {
                uid: memberUid,
                email: targetEmail,
                status: 'Active',
                permissions: orgPerms,
                roleGroupIds: Array.isArray(fd.roleGroupIds) ? fd.roleGroupIds : [],
                domainScope: normalizeStoredDomainScope(fd.domainScope),
                accessMode: fd.accessMode || 'services',
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }
        }
      }
    });

    await writeTeamAuditLog(managedOrgIds, {
      action: resolvedStatus === 'Suspended' ? 'team.suspend' : 'team.activate',
      actorUid: caller.uid,
      actorEmail: caller.email,
      targetEmail,
      targetUid: data.memberUid || null,
      memberId,
      details: { previousStatus: data.status, newStatus: resolvedStatus, scopedOrgIds: managedOrgIds },
    });

    if (targetEmail) {
      try {
        const orgNames = orgDocs
          .filter((d) => d.exists && managedOrgIds.includes(d.id))
          .map((d) => String(d.data()?.name || d.data()?.domain || d.id))
          .join(', ') || 'Revlet Workspace';
        const isSuspended = resolvedStatus === 'Suspended';
        await sendRevletAlertEmail({
          to: targetEmail,
          subject: `Your Revlet workspace access has been ${isSuspended ? 'suspended' : 'restored'}`,
          title: isSuspended ? 'Team Access Suspended' : 'Team Access Restored',
          subtitle: 'Workspace Access & Security',
          summaryLines: [
            isSuspended
              ? `Your access to ${orgNames} has been suspended by an organization administrator.`
              : `Your access to ${orgNames} has been restored.`,
          ],
          details: [
            { label: 'Organizations', value: orgNames },
            { label: 'Status', value: resolvedStatus },
            { label: 'Updated By', value: caller.email || caller.name },
          ],
          ctaUrl: `${getInviteBaseUrl()}/account/home`,
          ctaLabel: 'Open Revlet Console',
        });
      } catch {
        // Non-blocking status notification
      }
    }

    return { success: true, data: { status: resolvedStatus } };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update member status.' };
  }
}

/**
 * Updates a team member's allocated organizations and service-level permissions.
 */
export async function updateTeamMemberAccess(
  idToken: string,
  memberId: string,
  params: {
    organizationIds: string[];
    accessMode?: 'admin' | 'services';
    permissions: string[];
    orgPermissions?: Record<string, string[]>;
    stepUpToken?: string;
  }
) {
  try {
    const caller = await verifyCaller(idToken);
    const memberRef = adminDb.collection('teamMembers').doc(memberId);
    const memberDoc = await memberRef.get();
    if (!memberDoc.exists) {
      return { success: false, error: 'Team member record not found.' };
    }

    const data = memberDoc.data()!;
    const targetEmail = (data.email || '').toLowerCase().trim();
    if (data.memberUid === caller.uid || (caller.email && targetEmail === caller.email)) {
      return { success: false, error: 'You cannot modify your own permissions.' };
    }

    const prevOrgIds: string[] = Array.isArray(data.organizationIds)
      ? data.organizationIds
      : data.organizationId
      ? [data.organizationId]
      : [];
    const prevFlatPerms: string[] = Array.isArray(data.permissions) ? data.permissions : [];

    const nextOrgIds = Array.from(new Set((params.organizationIds || []).filter(Boolean)));
    const fallbackAccessMode: 'admin' | 'services' = params.accessMode === 'admin' ? 'admin' : 'services';

    let fallbackPermissions: string[];
    if (fallbackAccessMode === 'admin') {
      fallbackPermissions = [...ADMIN_ALL_PERMISSIONS];
    } else {
      const check = sanitizeAndValidatePermissions(params.permissions || []);
      if (!check.valid) {
        return { success: false, error: `Invalid permissions requested: ${check.invalid?.join(', ')}` };
      }
      fallbackPermissions = check.perms.filter((p) => p !== ORG_ADMIN_PERMISSION);
    }

    const resolvedOrgPermMap = new Map<string, string[]>();
    for (const oid of nextOrgIds) {
      if (oid === '__proto__' || oid === 'constructor' || oid === 'prototype') continue;
      const rawPerms =
        params.orgPermissions && Object.prototype.hasOwnProperty.call(params.orgPermissions, oid)
          ? params.orgPermissions[oid]
          : fallbackPermissions;
      const check = sanitizeAndValidatePermissions(rawPerms || []);
      if (!check.valid) {
        return { success: false, error: `Invalid permissions requested: ${check.invalid?.join(', ')}` };
      }
      const isOrgAdmin = check.perms.includes(ORG_ADMIN_PERMISSION);
      resolvedOrgPermMap.set(
        oid,
        isOrgAdmin
          ? [...ADMIN_ALL_PERMISSIONS]
          : check.perms.filter((p) => p !== ORG_ADMIN_PERMISSION)
      );
    }
    const resolvedOrgPermissions: Record<string, string[]> = Object.fromEntries(resolvedOrgPermMap);
    const nextPermissions = Array.from(new Set(Object.values(resolvedOrgPermissions).flat()));
    const accessMode: 'admin' | 'services' = nextPermissions.includes(ORG_ADMIN_PERMISSION)
      ? 'admin'
      : 'services';

    if (nextOrgIds.length === 0) {
      return { success: false, error: 'Select at least one organization.' };
    }
    for (const oid of nextOrgIds) {
      if ((resolvedOrgPermissions[oid] || []).length === 0) {
        return { success: false, error: 'Select at least one permission for each selected organization.' };
      }
    }

    const assignedRoles = Array.isArray(data.roleGroupIds) ? data.roleGroupIds : [];
    const assignedScope = normalizeStoredDomainScope(data.domainScope);
    if ((assignedRoles.length || assignedScope.mode === 'specific') &&
        (nextOrgIds.length !== prevOrgIds.length || nextOrgIds.some(id => !prevOrgIds.includes(id)))) {
      return { success: false, error: 'A scoped role must stay in its original workspace.' };
    }
    // Role grants remain scoped when the administrator edits their additional permissions.
    if (isPrivilegedGrant(nextPermissions) || isPrivilegedGrant(prevFlatPerms) || assignedRoles.length) {
      assertStepUpMfa(caller.uid, params.stepUpToken);
    }

    // Authorize EVERY added, kept, AND removed organization before modifying grants
    const removedOrgIds = prevOrgIds.filter((oid) => !nextOrgIds.includes(oid));
    const allAffectedOrgIds = Array.from(new Set([...nextOrgIds, ...removedOrgIds]));
    const allAffectedOrgDocs = await Promise.all(
      allAffectedOrgIds.map((id) => adminDb.collection('organizations').doc(id).get())
    );
    const affectedOrgMap = new Map(allAffectedOrgDocs.map((d) => [d.id, d]));

    for (const docSnap of allAffectedOrgDocs) {
      if (!docSnap.exists) {
        if (nextOrgIds.includes(docSnap.id)) {
          return { success: false, error: 'One or more selected organizations no longer exist.' };
        }
        continue;
      }
      if (!(await callerHasOrgAdmin(docSnap.id, docSnap.data(), caller))) {
        return {
          success: false,
          error: 'Only an organization owner or Admin can modify or revoke access for each affected organization.',
        };
      }
    }

    // Prevent MFA bypass via post-acceptance privilege escalation:
    // if promoting an Active member to any privileged permission they did not already hold,
    // require that the target user has at least one enrolled MFA factor.
    const newlyGrantedPrivileged = nextPermissions.some(
      (p) => PRIVILEGED_PERMISSIONS.has(p) && !prevFlatPerms.includes(p)
    );
    if (newlyGrantedPrivileged && data.memberUid) {
      const targetMfa = await getEnrolledFactorCounts(data.memberUid);
      if (targetMfa.totalFactors === 0) {
        return {
          success: false,
          error:
            'Cannot promote this member to a privileged admin role until they enroll 2-Step Verification in Account Settings.',
        };
      }
    }

    const nextOrgDocs = nextOrgIds
      .map((id) => affectedOrgMap.get(id))
      .filter((d): d is FirebaseFirestore.DocumentSnapshot => Boolean(d && d.exists));

    const permKey = `memberPermissions.${escapeEmailFieldKey(targetEmail)}`;

    // Atomically update teamMembers AND sync active org memberships against fresh state (prevents TOCTOU)
    await adminDb.runTransaction(async (tx) => {
      const freshSnap = await tx.get(memberRef);
      if (!freshSnap.exists) {
        throw new Error('Team member record not found.');
      }
      const freshData = freshSnap.data() || {};
      if (freshSnap.updateTime && !freshSnap.updateTime.isEqual(memberDoc.updateTime!)) {
        throw new Error('This membership changed. Reload and try again.');
      }
      const freshStatus = freshData.status;
      const freshMemberUid = typeof freshData.memberUid === 'string' && freshData.memberUid ? freshData.memberUid : null;

      tx.update(memberRef, {
        organizationIds: nextOrgIds,
        organizationId: nextOrgIds[0],
        accessMode,
        permissions: nextPermissions,
        orgPermissions: resolvedOrgPermissions,
        updatedAt: FieldValue.serverTimestamp(),
      });

      if (freshStatus === 'Active' && freshMemberUid) {
        for (const oldId of removedOrgIds) {
          const oldDoc = affectedOrgMap.get(oldId);
          if (oldDoc?.exists) {
            tx.update(oldDoc.ref, {
              memberIds: FieldValue.arrayRemove(freshMemberUid),
              memberEmails: FieldValue.arrayRemove(targetEmail),
              [permKey]: FieldValue.delete(),
            });
            tx.delete(oldDoc.ref.collection('members').doc(freshMemberUid));
          }
        }
        for (const orgDoc of nextOrgDocs) {
          const orgPerms = resolvedOrgPermissions[orgDoc.id] || nextPermissions;
          tx.update(orgDoc.ref, {
            memberIds: FieldValue.arrayUnion(freshMemberUid),
            memberEmails: FieldValue.arrayUnion(targetEmail),
            [permKey]: orgPerms,
          });
          tx.set(
            orgDoc.ref.collection('members').doc(freshMemberUid),
            {
              uid: freshMemberUid,
              email: targetEmail,
              status: 'Active',
              permissions: orgPerms,
              roleGroupIds: assignedRoles,
              domainScope: assignedScope,
              accessMode,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
      }
    });

    await writeTeamAuditLog(allAffectedOrgIds, {
      action: 'team.update_access',
      actorUid: caller.uid,
      actorEmail: caller.email,
      targetEmail,
      targetUid: data.memberUid || null,
      memberId,
      details: {
        beforeOrgIds: prevOrgIds,
        afterOrgIds: nextOrgIds,
        beforePermissions: prevFlatPerms,
        afterPermissions: nextPermissions,
      },
    });

    if (targetEmail) {
      try {
        const orgNames = nextOrgDocs
          .filter((d) => d.exists)
          .map((d) => String(d.data()?.name || d.data()?.domain || d.id))
          .join(', ');
        await sendRevletAlertEmail({
          to: targetEmail,
          subject: 'Your Revlet workspace permissions have been updated',
          title: 'Workspace Access Updated',
          subtitle: 'Team Permissions & Access',
          summaryLines: [
            'An administrator updated your organization assignments and permissions on Revlet.',
          ],
          details: [
            { label: 'Organizations', value: orgNames || 'Assigned Workspaces' },
            { label: 'Access Mode', value: accessMode === 'admin' ? 'Administrator' : 'Scoped Services' },
            { label: 'Updated By', value: caller.email || caller.name },
          ],
          ctaUrl: `${getInviteBaseUrl()}/account/home`,
          ctaLabel: 'View Workspaces',
        });
      } catch {
        // Non-blocking access update email
      }
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update member access.' };
  }
}

/**
 * Permanently deletes a team member (or revokes their access from the organizations
 * the caller administers when the record spans multiple organizations).
 */
export async function deleteTeamMember(idToken: string, memberId: string, stepUpToken?: string) {
  try {
    const caller = await verifyCaller(idToken);
    const memberRef = adminDb.collection('teamMembers').doc(memberId);
    const memberDoc = await memberRef.get();
    if (!memberDoc.exists) {
      return { success: false, error: 'Team member record not found.' };
    }

    const data = memberDoc.data()!;
    const targetEmail = (data.email || '').toLowerCase().trim();
    if (data.memberUid === caller.uid || (caller.email && targetEmail === caller.email)) {
      return { success: false, error: 'You cannot remove your own team membership here.' };
    }

    assertStepUpMfa(caller.uid, stepUpToken);

    const orgIds: string[] = Array.isArray(data.organizationIds)
      ? data.organizationIds
      : data.organizationId
      ? [data.organizationId]
      : [];

    const orgDocs = await Promise.all(
      orgIds.map((id) => adminDb.collection('organizations').doc(id).get())
    );
    const delAdminChecks = await Promise.all(
      orgDocs.map((docSnap) =>
        docSnap.exists ? callerHasOrgAdmin(docSnap.id, docSnap.data(), caller) : Promise.resolve(false)
      )
    );
    const managedOrgIds = orgDocs
      .filter((docSnap, idx) => docSnap.exists && delAdminChecks[idx])
      .map((docSnap) => docSnap.id);

    if (managedOrgIds.length === 0) {
      return { success: false, error: 'Only an organization owner or Admin can remove team members.' };
    }

    const permKey = `memberPermissions.${escapeEmailFieldKey(targetEmail)}`;

    await adminDb.runTransaction(async (tx) => {
      const freshSnap = await tx.get(memberRef);
      if (!freshSnap.exists) return;
      const fd = freshSnap.data() || {};
      const freshOrgIds: string[] = Array.isArray(fd.organizationIds)
        ? fd.organizationIds
        : fd.organizationId
        ? [fd.organizationId]
        : [];
      const remainingOrgIds = freshOrgIds.filter((oid) => !managedOrgIds.includes(oid));
      const freshMemberUid = typeof fd.memberUid === 'string' && fd.memberUid ? fd.memberUid : null;

      if (remainingOrgIds.length === 0) {
        tx.delete(memberRef);
      } else {
        const nextOrgPerms = { ...(fd.orgPermissions || {}) };
        for (const removedId of managedOrgIds) {
          delete nextOrgPerms[removedId];
        }
        const nextFlatPerms = Array.from(new Set(Object.values(nextOrgPerms).flat() as string[]));
        tx.update(memberRef, {
          organizationIds: remainingOrgIds,
          organizationId: remainingOrgIds[0],
          orgPermissions: nextOrgPerms,
          permissions: nextFlatPerms,
          accessMode: nextFlatPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'services',
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      // Only touch organization membership arrays/subdocs if this record was actually bound to a UID
      // (prevents deleting an unbound Pending invite from corrupting an active member's metadata).
      if (freshMemberUid) {
        for (const orgId of managedOrgIds) {
          const orgRef = adminDb.collection('organizations').doc(orgId);
          tx.update(orgRef, {
            memberEmails: FieldValue.arrayRemove(targetEmail),
            memberIds: FieldValue.arrayRemove(freshMemberUid),
            [permKey]: FieldValue.delete(),
          });
          tx.delete(orgRef.collection('members').doc(freshMemberUid));
        }
      }
    });

    await writeTeamAuditLog(managedOrgIds, {
      action: 'team.delete',
      actorUid: caller.uid,
      actorEmail: caller.email,
      targetEmail,
      targetUid: data.memberUid || null,
      memberId,
      details: { removedOrgIds: managedOrgIds, previousStatus: data.status },
    });

    if (targetEmail) {
      try {
        const orgNames = orgDocs
          .filter((d) => d.exists && managedOrgIds.includes(d.id))
          .map((d) => String(d.data()?.name || d.data()?.domain || d.id))
          .join(', ') || 'Revlet Workspace';
        await sendRevletAlertEmail({
          to: targetEmail,
          subject: 'Your Revlet workspace access has been revoked',
          title: 'Workspace Access Revoked',
          subtitle: 'Team Access & Security',
          summaryLines: [
            `Your team access to ${orgNames} has been removed by an organization administrator.`,
          ],
          details: [
            { label: 'Organizations', value: orgNames },
            { label: 'Actioned By', value: caller.email || caller.name },
          ],
          ctaUrl: `${getInviteBaseUrl()}/support`,
          ctaLabel: 'Contact Support',
        });
      } catch {
        // Non-blocking revocation email
      }
    }

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to delete team member.' };
  }
}

/**
 * Rotates an invitation's opaque token and resends the invitation email.
 */
export async function resendTeamInvitation(idToken: string, memberId: string) {
  try {
    const caller = await verifyCaller(idToken);

    // Rate limit: 5 invite resends per minute per UID
    const resendRl = await enforceRateLimit({ key: `invite-resend:${caller.uid}`, limit: 5, windowSec: 60, bucket: 'invite-resend' });
    if (!resendRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${resendRl.retryAfterSec} seconds.` };
    }

    const memberRef = adminDb.collection('teamMembers').doc(memberId);
    const memberSnap = await memberRef.get();
    if (!memberSnap.exists) {
      return { success: false, error: 'Invitation not found.' };
    }
    const data = memberSnap.data()!;
    if (data.status !== 'Pending') {
      return { success: false, error: 'Only pending invitations can be resent.' };
    }
    const orgIds: string[] = Array.isArray(data.organizationIds)
      ? data.organizationIds
      : data.organizationId
      ? [data.organizationId]
      : [];
    const orgDocs = await Promise.all(
      orgIds.map((id) => adminDb.collection('organizations').doc(id).get())
    );
    for (const docSnap of orgDocs) {
      if (!docSnap.exists || !(await callerHasOrgAdmin(docSnap.id, docSnap.data(), caller))) {
        return { success: false, error: 'Unauthorized to resend this invitation.' };
      }
    }

    const rawToken = crypto.randomBytes(24).toString('base64url');
    const inviteTokenHash = hashInviteToken(rawToken);
    const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const inviteUrl = `${getInviteBaseUrl()}/invite/${rawToken}`;

    await memberRef.update({
      inviteTokenHash,
      expiresAt,
      expireAt: Timestamp.fromMillis(expiresAt),
      revoked: false,
      updatedAt: FieldValue.serverTimestamp(),
    });

    await writeTeamAuditLog(orgIds, {
      action: 'team.resend_invite',
      actorUid: caller.uid,
      actorEmail: caller.email,
      targetEmail: String(data.email || '').toLowerCase().trim(),
      memberId,
    });

    let emailSent = false;
    try {
      const orgNames = orgDocs
        .map((d) => String(d.data()?.name || d.data()?.domain || d.id))
        .join(', ');
      const mailRes = await sendRevletAlertEmail({
        to: data.email,
        subject: `Reminder: You've been invited to join ${orgNames} on Revlet`,
        title: 'Workspace Invitation Reminder',
        subtitle: 'Join Workspace on Revlet',
        summaryLines: [
          `${data.ownerName || caller.name} (${caller.email}) invited you to join ${orgNames} on Revlet.`,
          'Open the link below to review and accept your workspace invitation.',
        ],
        details: [
          { label: 'Workspaces', value: orgNames },
          { label: 'Invited By', value: caller.email },
          { label: 'Expires In', value: '7 days' },
        ],
        ctaUrl: inviteUrl,
        ctaLabel: 'Review & Accept Invitation',
      });
      emailSent = Boolean(mailRes);
    } catch {
      emailSent = false;
    }

    return { success: true, data: { inviteUrl, emailSent } };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to resend invitation.' };
  }
}

/**
 * Read-only lookup of a specific opaque invitation token for the /invite/[token] Join Workspace page.
 */
export async function getInvitationByToken(rawToken: string) {
  try {
    if (typeof rawToken !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(rawToken)) {
      return { success: true, data: { state: 'not_found' as const } };
    }
    const tokenHash = hashInviteToken(rawToken);
    const snap = await adminDb
      .collection('teamMembers')
      .where('inviteTokenHash', '==', tokenHash)
      .limit(1)
      .get();

    if (snap.empty) {
      return { success: true, data: { state: 'not_found' as const } };
    }

    const doc = snap.docs[0];
    const d = doc.data();
    if (d.revoked === true || d.status === 'Suspended' || d.status === 'Inactive') {
      return { success: true, data: { state: 'revoked' as const } };
    }
    if (d.status === 'Active') {
      // Do not expose member email, orgId, or current live permissions to unauthenticated callers
      return {
        success: true,
        data: {
          state: 'accepted' as const,
        },
      };
    }
    if (typeof d.expiresAt !== 'number' || d.expiresAt <= Date.now()) {
      return { success: true, data: { state: 'expired' as const } };
    }

    const orgIds: string[] = Array.isArray(d.organizationIds)
      ? d.organizationIds
      : d.organizationId
      ? [d.organizationId]
      : [];
    const orgDocs = await Promise.all(
      orgIds.map((id) => adminDb.collection('organizations').doc(id).get())
    );
    const orgs = orgDocs
      .filter((o) => o.exists)
      .map((o) => ({
        id: o.id,
        name: String(o.data()?.name || o.data()?.domain || o.id),
        domain: String(o.data()?.domain || ''),
        permissions: Array.isArray(d.orgPermissions?.[o.id])
          ? (d.orgPermissions[o.id] as string[])
          : Array.isArray(d.permissions)
          ? (d.permissions as string[])
          : [],
      }));

    if (orgs.length === 0) {
      return { success: true, data: { state: 'revoked' as const } };
    }

    const isPrivileged = (Array.isArray(d.roleGroupIds) && d.roleGroupIds.length > 0) || orgs.some((o) => isPrivilegedGrant(o.permissions));

    return {
      success: true,
      data: {
        state: 'valid' as const,
        inviteId: doc.id,
        email: String(d.email || '').toLowerCase().trim(),
        inviterName: String(d.ownerName || d.invitedBy || 'Workspace Admin'),
        inviterEmail: String(d.invitedBy || ''),
        isPrivileged,
        orgs,
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not load invitation details.' };
  }
}

/**
 * Explicitly accepts a specific invitation token in a transaction.
 * Requires a revocation-checked verified email matching the invitation and
 * validates the inviter's current authority (owner OR delegated Org Admin) for each org.
 */
export async function acceptInvitationByToken(
  idToken: string,
  rawToken: string,
  stepUpToken?: string
) {
  try {
    const caller = await verifyCaller(idToken);

    // Rate limit: 10 invitation acceptances per minute per UID
    const acceptRl = await enforceRateLimit({ key: `invite-accept:${caller.uid}`, limit: 10, windowSec: 60, bucket: 'invite-accept' });
    if (!acceptRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${acceptRl.retryAfterSec} seconds.` };
    }

    if (!caller.email || !caller.emailVerified) {
      return {
        success: false,
        error: 'Please verify your email address before accepting this workspace invitation.',
      };
    }
    if (!rawToken || rawToken.trim().length < 16) {
      return { success: false, error: 'Invalid invitation link.' };
    }

    const tokenHash = hashInviteToken(rawToken);
    const snap = await adminDb
      .collection('teamMembers')
      .where('inviteTokenHash', '==', tokenHash)
      .limit(1)
      .get();

    if (snap.empty) {
      return { success: false, error: 'This invitation link is invalid or has expired.' };
    }

    const inviteRef = snap.docs[0].ref;
    const preData = snap.docs[0].data();

    if ((preData.email || '').toLowerCase().trim() !== caller.email) {
      return {
        success: false,
        error: 'Sign in with the verified address that received this invitation.',
      };
    }

    const candidateOrgIds: string[] = Array.isArray(preData.organizationIds)
      ? preData.organizationIds
      : preData.organizationId
      ? [preData.organizationId]
      : [];

    // Already accepted by this user: idempotently reopen the workspace
    if (preData.status === 'Active' && preData.memberUid === caller.uid) {
      const primaryOrgId = candidateOrgIds[0];
      const primaryPerms: string[] = Array.isArray(preData.orgPermissions?.[primaryOrgId])
        ? preData.orgPermissions[primaryOrgId]
        : Array.isArray(preData.permissions)
        ? preData.permissions
        : [];
      return {
        success: true,
        data: { orgIds: candidateOrgIds, primaryOrgId, primaryPerms, alreadyAccepted: true },
      };
    }

    await loadRuntimeSecret('MFA_SIGNING_SECRET');
    const mfaCounts = await getEnrolledFactorCounts(caller.uid);

    const txResult = await adminDb.runTransaction(async (tx) => {
      const freshSnap = await tx.get(inviteRef);
      if (!freshSnap.exists) throw new Error('Invitation no longer exists.');
      const d = freshSnap.data() || {};

      if (d.inviteTokenHash !== tokenHash) {
        throw new Error('This invitation link has been superseded. Use the latest invitation email.');
      }
      if (d.revoked === true || d.status === 'Suspended' || d.status === 'Inactive') {
        throw new Error('This invitation has been revoked.');
      }
      if (typeof d.expiresAt !== 'number' || d.expiresAt <= Date.now()) {
        throw new Error('This invitation has expired. Ask your admin to resend it.');
      }
      if ((d.email || '').toLowerCase().trim() !== caller.email) {
        throw new Error('Signed-in email does not match this invitation.');
      }

      const freshOrgIds: string[] = Array.isArray(d.organizationIds)
        ? d.organizationIds
        : d.organizationId
        ? [d.organizationId]
        : [];
      if (freshOrgIds.length === 0) {
        throw new Error('Invitation has no target workspaces.');
      }

      if (d.status === 'Active') {
        if (d.memberUid && d.memberUid !== caller.uid) {
          throw new Error('This invitation was already claimed by another account.');
        }
        const primaryOrgId = freshOrgIds[0];
        const primaryPerms: string[] = Array.isArray(d.orgPermissions?.[primaryOrgId])
          ? d.orgPermissions[primaryOrgId]
          : Array.isArray(d.permissions)
          ? d.permissions
          : [];
        return { orgIds: freshOrgIds, primaryOrgId, primaryPerms, alreadyAccepted: true };
      }

      // Enforce MFA on the freshly read offered permissions inside the transaction.
      // Privileged invitees with zero enrolled factors must enroll MFA first.
      const freshOfferedPerms = Array.from(
        new Set(
          freshOrgIds.flatMap((oid) =>
            Array.isArray(d.orgPermissions?.[oid])
              ? (d.orgPermissions[oid] as string[])
              : Array.isArray(d.permissions)
              ? (d.permissions as string[])
              : []
          )
        )
      );
      if (isPrivilegedGrant(freshOfferedPerms) || (Array.isArray(d.roleGroupIds) && d.roleGroupIds.length)) {
        if (mfaCounts.totalFactors === 0) {
          throw new Error(
            'MFA_ENROLLMENT_REQUIRED: Enable 2-Step Verification in Account Settings before accepting a privileged workspace role.'
          );
        }
        if (!verifyStepUpToken(stepUpToken, caller.uid)) {
          throw new Error(
            'MFA_STEP_UP_REQUIRED: Complete 2-Step Verification to accept this privileged role.'
          );
        }
      }

      const authorizedOrgIds = await resolveInviteWorkspaces(tx, freshOrgIds, d, caller.uid);

      if (authorizedOrgIds.length === 0) {
        throw new Error('The inviter no longer has permission to grant access to this workspace.');
      }

      // Clear inviteTokenHash and expireAt upon acceptance so old invite links cannot be replayed
      // or queried to disclose live permissions, and accepted memberships are never TTL-deleted.
      tx.update(inviteRef, {
        status: 'Active',
        memberUid: caller.uid,
        organizationIds: authorizedOrgIds,
        organizationId: authorizedOrgIds[0],
        inviteTokenHash: FieldValue.delete(),
        expireAt: FieldValue.delete(),
        activatedAt: FieldValue.serverTimestamp(),
        acceptedAt: FieldValue.serverTimestamp(),
      });

      const permKey = `memberPermissions.${escapeEmailFieldKey(caller.email)}`;
      for (const orgId of authorizedOrgIds) {
        const orgRef = adminDb.collection('organizations').doc(orgId);
        const orgPerms = Array.isArray(d.orgPermissions?.[orgId])
          ? d.orgPermissions[orgId]
          : Array.isArray(d.permissions)
          ? d.permissions
          : [];
        tx.update(orgRef, {
          memberIds: FieldValue.arrayUnion(caller.uid),
          memberEmails: FieldValue.arrayUnion(caller.email),
          ...(orgPerms.length > 0 ? { [permKey]: orgPerms } : {}),
        });
        tx.set(
          orgRef.collection('members').doc(caller.uid),
          {
            uid: caller.uid,
            email: caller.email,
            status: 'Active',
            permissions: orgPerms,
            roleGroupIds: Array.isArray(d.roleGroupIds) ? d.roleGroupIds : [],
            domainScope: normalizeStoredDomainScope(d.domainScope),
            accessMode: orgPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'services',
            joinedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      const primaryOrgId = authorizedOrgIds[0];
      const primaryPerms: string[] = Array.isArray(d.orgPermissions?.[primaryOrgId])
        ? d.orgPermissions[primaryOrgId]
        : Array.isArray(d.permissions)
        ? d.permissions
        : [];

      return { orgIds: authorizedOrgIds, primaryOrgId, primaryPerms, alreadyAccepted: false };
    });

    const { orgIds: acceptedOrgIds, primaryOrgId, primaryPerms } = txResult;

    await Promise.all(acceptedOrgIds.map((oid) => invalidateOrgCache(oid)));

    await writeTeamAuditLog(acceptedOrgIds, {
      action: 'team.accept_invite',
      actorUid: caller.uid,
      actorEmail: caller.email,
      targetEmail: caller.email,
      targetUid: caller.uid,
      memberId: inviteRef.id,
      details: { orgIds: acceptedOrgIds, primaryPerms },
    });

    return {
      success: true,
      data: {
        orgIds: acceptedOrgIds,
        primaryOrgId,
        primaryPerms,
        alreadyAccepted: false,
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not accept invitation.' };
  }
}

/**
 * Lists all valid Pending invitations for the signed-in verified user so Account Home
 * can display a Pending Invitations banner with individual Join or deliberate Join All.
 */
export async function listMyPendingInvitations(idToken: string) {
  try {
    const caller = await verifyCaller(idToken);
    if (!caller.email || !caller.emailVerified) {
      return { success: true, data: [] as Array<any> };
    }
    const snap = await adminDb
      .collection('teamMembers')
      .where('email', '==', caller.email)
      .where('status', '==', 'Pending')
      .limit(20)
      .get();

    const now = Date.now();
    const results: Array<{
      id: string;
      inviterName: string;
      isPrivileged: boolean;
      orgs: Array<{ id: string; name: string; domain: string; permissions: string[] }>;
    }> = [];

    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.revoked === true) continue;
      if (typeof d.expiresAt === 'number' && d.expiresAt < now) continue;

      const orgIds: string[] = Array.isArray(d.organizationIds)
        ? d.organizationIds
        : d.organizationId
        ? [d.organizationId]
        : [];
      const orgDocs = await Promise.all(
        orgIds.map((oid) => adminDb.collection('organizations').doc(oid).get())
      );
      const orgs = orgDocs
        .filter((o) => o.exists)
        .map((o) => ({
          id: o.id,
          name: String(o.data()?.name || o.data()?.domain || o.id),
          domain: String(o.data()?.domain || ''),
          permissions: Array.isArray(d.orgPermissions?.[o.id])
            ? (d.orgPermissions[o.id] as string[])
            : Array.isArray(d.permissions)
            ? (d.permissions as string[])
            : [],
        }));
      if (orgs.length === 0) continue;

      results.push({
        id: doc.id,
        inviterName: String(d.ownerName || d.invitedBy || 'Workspace Admin'),
        isPrivileged: (Array.isArray(d.roleGroupIds) && d.roleGroupIds.length > 0) || orgs.some((o) => isPrivilegedGrant(o.permissions)),
        orgs,
      });
    }

    return { success: true, data: results };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Could not load pending invitations.' };
  }
}

/**
 * Deliberately accepts one or all pending invitations for the signed-in verified user
 * (supports individual Join or Join All from Account Home).
 */
export async function acceptPendingInvitations(
  idToken: string,
  inviteIds?: string[],
  stepUpToken?: string
) {
  try {
    const caller = await verifyCaller(idToken);
    if (!caller.email || !caller.emailVerified) {
      return { success: false, error: 'Email verification is required before joining workspaces.' };
    }

    const snap = await adminDb
      .collection('teamMembers')
      .where('email', '==', caller.email)
      .where('status', '==', 'Pending')
      .limit(20)
      .get();

    const targetDocs = snap.docs.filter((doc) => {
      const d = doc.data();
      if (d.revoked === true) return false;
      if (typeof d.expiresAt !== 'number' || d.expiresAt <= Date.now()) return false;
      if (inviteIds && inviteIds.length > 0 && !inviteIds.includes(doc.id)) return false;
      return true;
    });

    if (targetDocs.length === 0) {
      return { success: false, error: 'No pending invitations available to accept.' };
    }

    // Pre-fetch enrolled MFA factor count once (immutable inside transaction)
    await loadRuntimeSecret('MFA_SIGNING_SECRET');
    const mfaCounts = await getEnrolledFactorCounts(caller.uid);
    const hasValidStepUp = verifyStepUpToken(stepUpToken, caller.uid);

    const joinedOrgIds: string[] = [];
    let firstPerms: string[] = [];

    for (const docSnap of targetDocs) {
      const claimResult = await adminDb.runTransaction(async (tx) => {
        const fresh = await tx.get(docSnap.ref);
        if (!fresh.exists) return { orgIds: [] as string[], primaryPerms: [] as string[] };
        const d = fresh.data() || {};
        if (d.status !== 'Pending' || d.revoked === true) {
          return { orgIds: [] as string[], primaryPerms: [] as string[] };
        }
        if (typeof d.expiresAt !== 'number' || d.expiresAt <= Date.now()) {
          return { orgIds: [] as string[], primaryPerms: [] as string[] };
        }
        if ((d.email || '').toLowerCase().trim() !== caller.email) {
          return { orgIds: [] as string[], primaryPerms: [] as string[] };
        }

        const candidateOrgIds: string[] = Array.isArray(d.organizationIds)
          ? d.organizationIds
          : d.organizationId
          ? [d.organizationId]
          : [];
        const allPerms = candidateOrgIds.flatMap((oid) =>
          Array.isArray(d.orgPermissions?.[oid])
            ? (d.orgPermissions[oid] as string[])
            : Array.isArray(d.permissions)
            ? (d.permissions as string[])
            : []
        );

        // Re-check privileged MFA requirements inside transaction against fresh permissions (prevents TOCTOU)
        if (isPrivilegedGrant(allPerms) || (Array.isArray(d.roleGroupIds) && d.roleGroupIds.length)) {
          if (mfaCounts.totalFactors === 0) {
            throw new Error(
              'MFA_ENROLLMENT_REQUIRED: Enable 2-Step Verification in Account Settings before accepting privileged workspace access.'
            );
          }
          if (!hasValidStepUp) {
            throw new Error(
              'MFA_STEP_UP_REQUIRED: Complete 2-Step Verification to accept privileged workspace access.'
            );
          }
        }

        const authorizedOrgIds = await resolveInviteWorkspaces(tx, candidateOrgIds, d, caller.uid);
        if (authorizedOrgIds.length === 0) {
          return { orgIds: [] as string[], primaryPerms: [] as string[] };
        }

        tx.update(docSnap.ref, {
          status: 'Active',
          memberUid: caller.uid,
          organizationIds: authorizedOrgIds,
          organizationId: authorizedOrgIds[0],
          inviteTokenHash: FieldValue.delete(),
          expireAt: FieldValue.delete(),
          activatedAt: FieldValue.serverTimestamp(),
          acceptedAt: FieldValue.serverTimestamp(),
        });

        const permKey = `memberPermissions.${escapeEmailFieldKey(caller.email)}`;
        for (const orgId of authorizedOrgIds) {
          const orgRef = adminDb.collection('organizations').doc(orgId);
          const orgPerms = Array.isArray(d.orgPermissions?.[orgId])
            ? d.orgPermissions[orgId]
            : Array.isArray(d.permissions)
            ? d.permissions
            : [];
          tx.update(orgRef, {
            memberIds: FieldValue.arrayUnion(caller.uid),
            memberEmails: FieldValue.arrayUnion(caller.email),
            ...(orgPerms.length > 0 ? { [permKey]: orgPerms } : {}),
          });
          tx.set(
            orgRef.collection('members').doc(caller.uid),
            {
              uid: caller.uid,
              email: caller.email,
              status: 'Active',
              permissions: orgPerms,
              roleGroupIds: Array.isArray(d.roleGroupIds) ? d.roleGroupIds : [],
              domainScope: normalizeStoredDomainScope(d.domainScope),
              accessMode: orgPerms.includes(ORG_ADMIN_PERMISSION) ? 'admin' : 'services',
              joinedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        const primaryPerms: string[] = Array.isArray(d.orgPermissions?.[authorizedOrgIds[0]])
          ? d.orgPermissions[authorizedOrgIds[0]]
          : Array.isArray(d.permissions)
          ? d.permissions
          : [];
        return { orgIds: authorizedOrgIds, primaryPerms };
      });

      if (claimResult.orgIds.length > 0) {
        if (firstPerms.length === 0) {
          firstPerms = claimResult.primaryPerms;
        }
        joinedOrgIds.push(...claimResult.orgIds);
        await writeTeamAuditLog(claimResult.orgIds, {
          action: 'team.accept_pending_invite',
          actorUid: caller.uid,
          actorEmail: caller.email,
          targetEmail: caller.email,
          targetUid: caller.uid,
          memberId: docSnap.id,
          details: { orgIds: claimResult.orgIds, primaryPerms: claimResult.primaryPerms },
        });
      }
    }

    const uniqueOrgIds = Array.from(new Set(joinedOrgIds));
    if (uniqueOrgIds.length === 0) {
      return { success: false, error: 'None of the selected invitations could be accepted.' };
    }

    await Promise.all(uniqueOrgIds.map((oid) => invalidateOrgCache(oid)));

    return {
      success: true,
      data: {
        orgIds: uniqueOrgIds,
        primaryOrgId: uniqueOrgIds[0],
        primaryPerms: firstPerms,
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to accept pending invitations.' };
  }
}

/**
 * Read-only check for pending invitations (replaces silent background auto-claim).
 */
export async function checkAndClaimInvitations(idToken: string) {
  try {
    const caller = await verifyCaller(idToken);
    if (!caller.email || !caller.emailVerified) {
      return { success: true, data: { hasInvitations: false, orgIds: [] as string[] } };
    }
    const snap = await adminDb
      .collection('teamMembers')
      .where('email', '==', caller.email)
      .where('status', '==', 'Pending')
      .limit(10)
      .get();

    const nowMs = Date.now();
    const pendingOrgIds = snap.docs.flatMap((d) => {
      const data = d.data();
      if (data.revoked === true) return [];
      if (typeof data.expiresAt === 'number' && data.expiresAt < nowMs) return [];
      return Array.isArray(data.organizationIds)
        ? data.organizationIds
        : data.organizationId
        ? [data.organizationId]
        : [];
    });

    return {
      success: true,
      data: {
        hasInvitations: pendingOrgIds.length > 0,
        orgIds: Array.from(new Set(pendingOrgIds)),
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to check invitations.' };
  }
}

export async function listPermissionGroups(idToken: string, accountId: string) {
  try {
    await verifyUserAccountAccess(idToken, accountId, ORG_ADMIN_PERMISSION);
    const account = adminDb.collection('organizations').doc(accountId);
    const [custom, domains] = await Promise.all([
      account.collection('permissionGroups').get(),
      account.collection('domains').where('status', 'in', ['verified', 'active']).get(),
    ]);
    return {
      success: true as const,
      data: {
        groups: [
          ...Object.entries(BUILT_IN_PERMISSION_GROUPS).map(([id, group]) => ({
            id, name: group.label, description: '', permissions: [...group.permissions], isSystem: true,
          })),
          ...custom.docs.map(doc => ({
            id: doc.id, name: String(doc.get('name') || ''), description: String(doc.get('description') || ''),
            permissions: (Array.isArray(doc.get('permissions')) ? doc.get('permissions') : []) as string[], isSystem: false,
          })),
        ],
        domains: domains.docs.map(doc => doc.id).sort(),
      },
    };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not load permission groups.', 'team');
  }
}

export async function savePermissionGroup(
  idToken: string,
  accountId: string,
  input: { id?: string; name: string; description: string; permissions: string[] },
  stepUpToken?: string,
) {
  try {
    const { uid, email } = await verifyUserAccountAccess(idToken, accountId, ORG_ADMIN_PERMISSION);
    assertStepUpMfa(uid, stepUpToken);
    const name = input.name?.trim();
    const permissions = [...new Set(input.permissions)];
    if (!name || name.length > 80 || typeof input.description !== 'string' || input.description.length > 300 ||
        !permissions.length || !permissions.every(permission => MAIL_ADMIN_PERMISSIONS.includes(permission))) {
      return { success: false, error: 'Enter a name and select valid permissions.' };
    }
    if (input.id && (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.id) || Object.hasOwn(BUILT_IN_PERMISSION_GROUPS, input.id))) {
      return { success: false, error: 'System permission groups cannot be edited.' };
    }
    const groups = adminDb.collection('organizations').doc(accountId).collection('permissionGroups');
    const group = input.id ? groups.doc(input.id) : groups.doc();
    const now = new Date().toISOString();
    const data = { id: group.id, name, description: input.description.trim(), permissions, isSystem: false, updatedAt: now };
    if (input.id) await group.update(data);
    else await group.create({ ...data, createdBy: uid, createdAt: now });
    await writeTeamAuditLog([accountId], { action: 'team.permission_group_saved', actorUid: uid, actorEmail: email || '', details: { id: group.id, permissions } });
    return { success: true as const };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not save the permission group.', 'team');
  }
}

export async function deletePermissionGroup(idToken: string, accountId: string, groupId: string, stepUpToken?: string) {
  try {
    const { uid, email } = await verifyUserAccountAccess(idToken, accountId, ORG_ADMIN_PERMISSION);
    assertStepUpMfa(uid, stepUpToken);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(groupId) || Object.hasOwn(BUILT_IN_PERMISSION_GROUPS, groupId)) {
      return { success: false, error: 'System permission groups cannot be deleted.' };
    }
    await adminDb.collection('organizations').doc(accountId).collection('permissionGroups').doc(groupId).delete();
    await writeTeamAuditLog([accountId], { action: 'team.permission_group_deleted', actorUid: uid, actorEmail: email || '', details: { id: groupId } });
    return { success: true as const };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not delete the permission group.', 'team');
  }
}
