import { ALL_DOMAINS, BUILT_IN_PERMISSION_GROUPS, MAIL_ADMIN_PERMISSIONS, normalizeStoredDomainScope, permitsDomains, type DomainScope } from '@/lib/team-permissions';
import { prepareCryptoSecrets } from '@/lib/security/secret-loader';
import { AppError } from '@/lib/security/api-error';
import { adminAuth, adminDb, isFirebaseAdminConfigured } from '@/firebase/admin';
import { verifyStepUpToken } from '@/lib/mfa';
import { getCached } from '@/lib/cache/upstash';

export function assertStepUpMfa(uid: string, stepUpToken?: string | null): void {
  const verified = verifyStepUpToken(stepUpToken, uid);
  if (!verified) {
    throw new AppError('MFA_STEP_UP_REQUIRED', 403, 'MFA_STEP_UP_REQUIRED: Please complete Step-Up MFA verification to continue.');
  }
}

export type VerifiedUserOrg = {
  uid: string;
  email?: string;
  isOwner: boolean;
  isMember: boolean;
  permissions: string[];
  domainScope: DomainScope;
  orgData: any;
};

export function hasOrgPermission(
  permissions: string[],
  required?: string | string[]
): boolean {
  if (!required) return true;
  if (permissions.includes('*') || permissions.includes('Org: Admin')) return true;
  const reqList = Array.isArray(required) ? required : [required];
  return reqList.some((r) => permissions.includes(r));
}

/**
 * Validates the caller's Firebase session and asserts permissions for the target organization.
 * Prevents IDOR and privilege escalation across tenants.
 */
export async function verifyUserOrgAccess(
  idToken: string,
  orgId: string,
  _legacyZoneId?: undefined,
  requiredPermissions?: string | string[],
  options?: { allowPendingDeletion?: boolean; targetDomains?: string[]; scopedDirectoryRead?: boolean }
): Promise<VerifiedUserOrg> {
  if (!idToken || !orgId) {
    throw new AppError("ACCESS_DENIED", 403, "Unauthorized: Missing credentials.");
  }

  // Pre-flight check: ensure Firebase Admin has credentials configured
  if (!isFirebaseAdminConfigured) {
    console.error("[Auth Helper] Missing Firebase Admin credentials in environment variables.");
    throw new Error("Configuration Error: Firebase Admin credentials are missing in your deployment environment variables.");
  }

  let decodedToken;
  try {
    // Check revocation so revoked sessions cannot perform protected mutations
    decodedToken = await adminAuth.verifyIdToken(idToken, true);
  } catch (err: any) {
    console.error("[Auth Helper] Token verification failed:", err?.message);
    throw new AppError('AUTHENTICATION_FAILED', 401, 'Authentication failed. Sign in again.', { cause: err });
  }

  const orgRef = adminDb.collection('organizations').doc(orgId);
  let orgData: FirebaseFirestore.DocumentData | null | undefined;
  try {
    orgData = await getCached(
      `org:doc:${orgId}`,
      async () => {
        const snap = await orgRef.get();
        return snap.exists ? (snap.data() ?? null) : null;
      },
      30
    );
  } catch (err: any) {
    console.error("[Auth Helper] Firestore organization lookup failed:", err?.message);
    throw new AppError('DATABASE_UNAVAILABLE', 503, 'Organization data is temporarily unavailable.', { cause: err });
  }

  if (!orgData) {
    throw new AppError("ORG_NOT_FOUND", 404, "Organization not found.");
  }
  if (orgData?.status === 'Pending Deletion' && !options?.allowPendingDeletion) {
    throw new AppError("ORG_DELETING", 409, "This organization is currently being deleted and cannot be modified.");
  }
  const userEmail = decodedToken.email?.toLowerCase().trim();
  const isSuperAdmin = decodedToken.admin === true;
  const isOwner = isSuperAdmin || orgData?.ownerId === decodedToken.uid;

  let domainScope = ALL_DOMAINS;
  let isMember = isOwner;
  let permissions: string[] = isOwner ? ['*'] : [];

  if (!isOwner) {
    if (!userEmail || decodedToken.email_verified !== true) {
      throw new AppError("ACCESS_DENIED", 403, "Unauthorized: Email verification is required to access shared organizations.");
    }

    // Authoritative UID-keyed membership record: organizations/{orgId}/members/{uid}
    const memberDocRef = orgRef.collection('members').doc(decodedToken.uid);
    const memberDocSnap = await memberDocRef.get();
    if (memberDocSnap.exists) {
      const mData = memberDocSnap.data() || {};
      if (mData.status === 'Suspended' || mData.status === 'Inactive') {
        throw new AppError("ACCESS_DENIED", 403, "Unauthorized: Your access to this organization has been suspended.");
      }
      if (mData.status === 'Active') {
        isMember = true;
        let legacyRoleGrant: FirebaseFirestore.DocumentData | undefined;
        if (mData.domainScope === undefined && mData.roleGroupIds === undefined &&
            Array.isArray(mData.permissions) && mData.permissions.length === 0) {
          // Older Account Home acceptance omitted the role and domain scope on the UID-bound member.
          const offers = await adminDb.collection('teamMembers').where('memberUid', '==', decodedToken.uid).get();
          const matches = offers.docs.map(doc => doc.data()).filter(offer => offer.status === 'Active' &&
            (Array.isArray(offer.organizationIds) ? offer.organizationIds.includes(orgId) : offer.organizationId === orgId) &&
            offer.revoked !== true && String(offer.email || '').trim().toLowerCase() === userEmail &&
            Array.isArray(offer.roleGroupIds) && offer.roleGroupIds.length > 0);
          if (matches.length === 1) legacyRoleGrant = matches[0];
        }
        domainScope = normalizeStoredDomainScope(mData.domainScope === undefined ? legacyRoleGrant?.domainScope : mData.domainScope);
        permissions = Array.isArray(mData.permissions)
          ? mData.permissions.filter((permission: unknown): permission is string => typeof permission === 'string' && !permission.startsWith('DNS:'))
          : [];
        const roleIds: string[] = Array.isArray(mData.roleGroupIds) ? mData.roleGroupIds : legacyRoleGrant?.roleGroupIds ?? [];
        for (const id of new Set(roleIds)) {
          if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) continue;
          if (Object.hasOwn(BUILT_IN_PERMISSION_GROUPS, id)) {
            const role = BUILT_IN_PERMISSION_GROUPS[id as keyof typeof BUILT_IN_PERMISSION_GROUPS];
            permissions.push(...role.permissions);
          } else {
            const group = await orgRef.collection('permissionGroups').doc(id).get();
            const grants: unknown[] = group.get('permissions') || [];
            if (Array.isArray(grants)) permissions.push(...grants.filter((grant): grant is string =>
              typeof grant === 'string' && MAIL_ADMIN_PERMISSIONS.includes(grant)));
          }
        }
        if (Array.isArray(mData.customPermissions)) {
          permissions.push(...mData.customPermissions.filter((grant: unknown) =>
            typeof grant === 'string' && MAIL_ADMIN_PERMISSIONS.includes(grant)));
        }
        if (domainScope.mode === 'specific') permissions = permissions.filter(permission => permission !== '*' && permission !== 'Org: Admin');
        permissions = [...new Set(permissions)];
      }
    }
  }

  if (!isOwner && !isMember) {
    throw new AppError("ACCESS_DENIED", 403, "Unauthorized: Access denied to this organization.");
  }

  if (!options?.scopedDirectoryRead) assertAccountDomainScope(domainScope, options?.targetDomains ?? []);

  if (requiredPermissions && !hasOrgPermission(permissions, requiredPermissions)) {
    throw new AppError("ACCESS_DENIED", 403, "Unauthorized: Insufficient organization permissions for this action.");
  }

  await prepareCryptoSecrets();

  return {
    uid: decodedToken.uid,
    email: decodedToken.email,
    isOwner,
    isMember,
    permissions,
    domainScope,
    orgData,
  };
}

export function assertAccountDomainScope(scope: DomainScope, domains: string[]) {
  if (!permitsDomains(scope, domains)) {
    throw new AppError('ACCESS_DENIED', 403, 'Your admin access does not cover this domain.');
  }
}

export async function verifyUserAccountAccess(
  idToken: string,
  accountId: string,
  required: string | string[],
  options?: { targetDomain?: string; targetDomains?: string[]; scopedDirectoryRead?: boolean },
) {
  const targetDomains = options?.targetDomains ?? (options?.targetDomain ? [options.targetDomain] : []);
  return verifyUserOrgAccess(idToken, accountId, undefined, required, {
    targetDomains,
    scopedDirectoryRead: options?.scopedDirectoryRead,
  });
}
