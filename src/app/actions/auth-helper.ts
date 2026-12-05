import { adminAuth, adminDb, isFirebaseAdminConfigured } from '@/firebase/admin';
import { decryptToken } from '@/lib/security/encryption';
import { verifyStepUpToken } from '@/lib/mfa';
import { getCached } from '@/lib/cache/upstash';

export function assertStepUpMfa(uid: string, stepUpToken?: string | null): void {
  const verified = verifyStepUpToken(stepUpToken, uid);
  if (!verified) {
    throw new Error('MFA_STEP_UP_REQUIRED: Please complete Step-Up MFA verification to continue.');
  }
}

export type VerifiedUserOrg = {
  uid: string;
  email?: string;
  isOwner: boolean;
  isMember: boolean;
  permissions: string[];
  orgData: any;
  cfToken?: string;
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
  expectedZoneId?: string,
  requiredPermissions?: string | string[],
  options?: { allowPendingDeletion?: boolean }
): Promise<VerifiedUserOrg> {
  if (!idToken || !orgId) {
    throw new Error("Unauthorized: Missing credentials.");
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
    throw new Error(`Authentication failed: ${err?.message || "Invalid or expired session token."}`);
  }

  // Cache org config (immutable reference data, 60s TTL)
  const orgConfig = await getCached(`org:config:${orgId}`, async () => {
    const doc = await adminDb.collection('organizations').doc(orgId).get();
    return doc.data();
  }, 60);

  const orgData = orgConfig;
  const orgDoc = adminDb.collection('organizations').doc(orgId);
  if (!orgData) {
    throw new Error("Organization not found.");
  }

  if (orgData?.status === 'Pending Deletion') {
    throw new Error("This organization is currently being deleted and cannot be modified.");
  }

  const userEmail = decodedToken.email?.toLowerCase().trim();
  const isSuperAdmin = (decodedToken as any).admin === true;
  const isOwner = orgData?.ownerId === decodedToken.uid;

  let isMember = false;
  let permissions: string[] = [];

  if (!decodedToken.uid) {
    throw new Error("Invalid token: missing UID.");
  }

  if (decodedToken.uid === orgData?.ownerId) {
    // Owner has all permissions
    return {
      uid: decodedToken.uid,
      email: decodedToken.email,
      isOwner: true,
      isMember: true,
      permissions: ['*'],
      orgData,
      cfToken: undefined,
    };
  }

  if (!decodedToken.email || decodedToken.email_verified !== true) {
    throw new Error("Unauthorized: Email verification is required to access shared organizations.");
  }

  // Authoritative UID-keyed membership record: organizations/{orgId}/members/{uid}
  const memberDocRef = adminDb.collection('organizations').doc(orgId).collection('members').doc(decodedToken.uid);
  const memberDocSnap = await memberDocRef.get();
  if (memberDocSnap.exists) {
    const mData = memberDocSnap.data() || {};
    if (mData.status === 'Suspended' || mData.status === 'Inactive') {
      throw new Error("Unauthorized: Your access to this organization has been suspended.");
    }
    if (mData.status === 'Active') {
      permissions = Array.isArray(mData.permissions) ? mData.permissions : [];
    }
  }

  if (!permissions.length) {
    throw new Error("Unauthorized: Access denied to this organization.");
  }

  if (requiredPermissions && !hasOrgPermission(permissions, requiredPermissions)) {
    throw new Error("Unauthorized: Insufficient organization permissions for this action.");
  }

  let cfToken: string | undefined = undefined;
  let secretData: any = null;
  const shouldLoadDnsCredentials =
    expectedZoneId !== undefined ||
    !requiredPermissions ||
    (Array.isArray(requiredPermissions) ? requiredPermissions : [requiredPermissions])
      .some((permission) => permission.startsWith('DNS:'));

  if (shouldLoadDnsCredentials) {
    let encryptedTokenEnvelope = orgData?.cloudflareTokenEncrypted;
    try {
      const secretSnap = await adminDb
        .collection('organizations')
        .doc(orgId)
        .collection('secrets')
        .doc('cloudflare')
        .get();
      if (secretSnap.exists && secretSnap.data()?.ciphertext) {
        secretData = secretSnap.data();
        encryptedTokenEnvelope = secretData;
      }
    } catch (e: any) {
      console.warn("[Auth Helper] Failed to read Cloudflare secret subdoc:", e?.message);
    }

    if (encryptedTokenEnvelope?.ciphertext) {
      try {
        cfToken = decryptToken(encryptedTokenEnvelope);
      } catch (e: any) {
        console.error("[Auth Helper] Failed to decrypt organization Cloudflare token:", e?.message);
      }
    }
  }

  // Derive effective DNS mode while supporting legacy orgs created before dnsMode was persisted:
  // - Server-only secrets/cloudflare subdoc => 'byot'
  // - Legacy managed org with cloudflareZoneId + dnsRequested => 'managed'
  const hasServerByotSecret = Boolean(secretData?.ciphertext || orgData?.cloudflareTokenAudit?.zoneId);
  const resolvedDnsMode: 'byot' | 'managed' | null =
    orgData?.dnsMode === 'byot' || hasServerByotSecret
      ? 'byot'
      : orgData?.dnsMode === 'managed' || (Boolean(orgData?.cloudflareZoneId) && Boolean(orgData?.dnsRequested))
      ? 'managed'
      : null;

  if (expectedZoneId !== undefined) {
    if (!expectedZoneId || !orgData?.cloudflareZoneId || orgData.cloudflareZoneId !== expectedZoneId) {
      throw new Error("Unauthorized: Target zone does not match organization.");
    }
    if (!resolvedDnsMode) {
      throw new Error("Unauthorized: Organization does not have a verified server-managed DNS binding.");
    }
    if (resolvedDnsMode === 'byot' && secretData?.zoneId && secretData.zoneId !== expectedZoneId) {
      throw new Error("Unauthorized: Stored BYOT credential is not bound to this zone.");
    }
    // Lazily backfill dnsMode on legacy organizations so future checks are direct
    if (!orgData?.dnsMode && resolvedDnsMode) {
      adminDb.collection('organizations').doc(orgId).update({ dnsMode: resolvedDnsMode }).catch(() => {});
    }
  }

  // Strictly scope credential resolution to the organization's dnsMode:
  // BYOT orgs MUST NEVER fall back to the platform Cloudflare token.
  if (resolvedDnsMode === 'byot') {
    if (!cfToken && shouldLoadDnsCredentials) {
      throw new Error("Cloudflare BYOT credential is unavailable for this organization. Please reconnect your token.");
    }
  } else if (!cfToken && shouldLoadDnsCredentials && process.env.CLOUDFLARE_DNS_TOKEN) {
    cfToken = process.env.CLOUDFLARE_DNS_TOKEN.trim();
  }

  return {
    uid: decodedToken.uid,
    email: decodedToken.email,
    isOwner: false,
    isMember: true,
    permissions,
    orgData,
    cfToken,
  };
}

async function getCachedOrgConfig(orgId: string) {
  return getCached(`org:config:${orgId}`, async () => {
    const doc = await adminDb.collection('organizations').doc(orgId).get();
    return doc.data();
  }, 60);
}