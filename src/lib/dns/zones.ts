import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { assertStepUpMfa, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { cfFetch } from './cloudflare-client';
import { adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { encryptToken } from '@/lib/security/encryption';
import { FieldValue } from 'firebase-admin/firestore';
import { fetchAllZoneRecords, logDnsAuditEvent } from './shared';
import { sanitizeDNSRecordsForFirestore } from './snapshots';

async function claimZoneBindingTransaction(params: {
  zoneId: string;
  orgId: string;
  domain: string;
  mode: 'managed' | 'byot';
  uid: string;
  accountId?: string;
  orgUpdate: Record<string, any>;
  secretWrite?: Record<string, any>;
}) {
  const bindingRef = adminDb.collection('system_zone_bindings').doc(params.zoneId);
  const orgRef = adminDb.collection('organizations').doc(params.orgId);

  await adminDb.runTransaction(async (tx) => {
    const [bindingSnap, orgSnap] = await Promise.all([tx.get(bindingRef), tx.get(orgRef)]);
    if (bindingSnap.exists && bindingSnap.data()?.orgId && bindingSnap.data()?.orgId !== params.orgId) {
      throw new Error('This Cloudflare zone is already bound to another Revlet organization.');
    }

    // Release any previous zone binding owned by this org if re-binding to a different zone
    const prevZoneId = orgSnap.exists ? orgSnap.data()?.cloudflareZoneId : null;
    if (prevZoneId && prevZoneId !== params.zoneId) {
      const prevBindingRef = adminDb.collection('system_zone_bindings').doc(String(prevZoneId));
      const prevBindingSnap = await tx.get(prevBindingRef);
      if (prevBindingSnap.exists && prevBindingSnap.data()?.orgId === params.orgId) {
        tx.delete(prevBindingRef);
      }
    }

    tx.set(
      bindingRef,
      {
        zoneId: params.zoneId,
        orgId: params.orgId,
        domain: params.domain,
        mode: params.mode,
        ...(params.accountId ? { accountId: params.accountId } : {}),
        claimedByUid: params.uid,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    tx.update(orgRef, params.orgUpdate);
    if (params.secretWrite) {
      tx.set(orgRef.collection('secrets').doc('cloudflare'), params.secretWrite);
    }
  });
}

export async function getZoneDetails(idToken: string, orgId: string, zoneId: string) {
  if (!zoneId) return { success: false, error: 'No Zone ID provided' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Read', 'DNS: Edit', 'DNS: Admin']);
    const data = await cfFetch(`/zones/${zoneId}`, {}, verified.cfToken);
    return {
      success: true,
      data: {
        status: data.result.status,
        nameServers: data.result.name_servers,
        originalNameServers: data.result.original_name_servers,
        paused: data.result.paused,
        type: data.result.type,
      }
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to fetch domain details', 'dns-service');
  }
}

export async function createZone(
  idToken: string,
  orgId: string,
  domainName: string,
  stepUpToken?: string
) {
  if (!domainName) return { success: false, error: 'No domain name provided' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, undefined, ['DNS: Admin']);
    if (!verified.isOwner) {
      return { success: false, error: 'Only organization owners can provision managed DNS zones.' };
    }

    // Rate limit: 5 zone operations per minute per UID
    const zoneRl = await enforceRateLimit({ key: `zone:${verified.uid}`, limit: 5, windowSec: 60, bucket: 'zone' });
    if (!zoneRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${zoneRl.retryAfterSec} seconds.` };
    }

    assertStepUpMfa(verified.uid, stepUpToken);

    if (verified.orgData?.dnsMode === 'byot' || verified.orgData?.cloudflareTokenAudit?.zoneId) {
      return {
        success: false,
        error: 'Disconnect your existing Cloudflare BYOT token before activating managed DNS.',
      };
    }

    const targetDomain = verified.orgData?.domain?.toLowerCase()?.trim();
    if (!targetDomain) {
      throw new Error('Organization does not have a primary domain configured.');
    }
    if (targetDomain !== domainName.toLowerCase().trim()) {
      throw new Error(`Domain "${domainName}" does not match the active organization domain.`);
    }

    const platformToken = (process.env.CLOUDFLARE_DNS_TOKEN || '').trim();
    if (!platformToken) {
      throw new Error('Platform Cloudflare DNS token is not configured.');
    }

    // 1. Resolve Account ID from environment or Cloudflare API
    let accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (!accountId) {
      try {
        const accountsData = await cfFetch('/accounts', {}, platformToken);
        accountId = accountsData.result?.[0]?.id;
      } catch {
        // Scoped tokens might not have permission to list accounts directly
      }
    }

    if (!accountId) {
      throw new Error("No Cloudflare account found. Ensure CLOUDFLARE_ACCOUNT_ID is set in your environment.");
    }

    // 2. Prevent unverified adoption of pre-existing Cloudflare zones:
    // Only reuse an existing zone if THIS organization already holds the verified binding.
    const cleanDomain = domainName.toLowerCase().trim();
    const persistManagedBinding = async (zoneId: string, nameServers: string[]) => {
      await claimZoneBindingTransaction({
        zoneId,
        orgId,
        domain: cleanDomain,
        mode: 'managed',
        uid: verified.uid,
        accountId,
        orgUpdate: {
          cloudflareZoneId: zoneId,
          cloudflareZoneName: cleanDomain,
          dnsMode: 'managed',
          dnsRequested: true,
          nameservers: nameServers,
          updatedAt: new Date().toISOString(),
        },
      });
    };

    const existingRes = await cfFetch(`/zones?name=${encodeURIComponent(cleanDomain)}`, {}, platformToken);
    const existingZone = Array.isArray(existingRes.result)
      ? existingRes.result.find((z: any) => z.name?.toLowerCase().trim() === cleanDomain)
      : null;

    if (existingZone) {
      const existingBindingSnap = await adminDb.collection('system_zone_bindings').doc(existingZone.id).get();
      const alreadyOwnedByThisOrg =
        verified.orgData?.cloudflareZoneId === existingZone.id ||
        (existingBindingSnap.exists && existingBindingSnap.data()?.orgId === orgId);

      if (!alreadyOwnedByThisOrg) {
        return {
          success: false,
          error:
            `A Cloudflare zone for "${cleanDomain}" already exists and cannot be adopted without verified ownership. Connect your own scoped Cloudflare API token (BYOT) to prove domain control.`,
        };
      }

      const ns = existingZone.name_servers || [];
      await persistManagedBinding(existingZone.id, ns);
      await invalidateOrgCache(orgId);
      await logDnsAuditEvent({
        orgId,
        actorUid: verified.uid,
        actorEmail: verified.email,
        action: 'DNS_ZONE_LINKED_MANAGED',
        zoneId: existingZone.id,
        target: cleanDomain,
      });
      return {
        success: true,
        data: {
          id: existingZone.id,
          nameServers: ns,
        },
      };
    }

    // 3. Create a fresh zone and transactionally reserve the binding
    const zoneData = await cfFetch('/zones', {
      method: 'POST',
      body: JSON.stringify({
        name: cleanDomain,
        account: { id: accountId },
        type: 'full'
      }),
    }, platformToken);

    const createdNs = zoneData.result.name_servers || [];
    await persistManagedBinding(zoneData.result.id, createdNs);
    await invalidateOrgCache(orgId);
    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_ZONE_CREATED_MANAGED',
      zoneId: zoneData.result.id,
      target: cleanDomain,
    });

    return {
      success: true,
      data: {
        id: zoneData.result.id,
        nameServers: createdNs
      }
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to connect domain', 'dns-service');
  }
}

export async function verifyAndConnectCloudflareToken(
  idToken: string,
  orgId: string,
  apiToken: string,
  stepUpToken?: string
) {
  if (!apiToken?.trim()) {
    return { success: false, error: 'Cloudflare API Token is required.' };
  }
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId);
    if (!verified.isOwner) {
      return { success: false, error: 'Only organization owners can connect an edge API token.' };
    }

    // Rate limit: 5 token connections per minute per UID
    const cfRl = await enforceRateLimit({ key: `cloudflare-token:${verified.uid}`, limit: 5, windowSec: 60, bucket: 'cloudflare-token' });
    if (!cfRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${cfRl.retryAfterSec} seconds.` };
    }

    assertStepUpMfa(verified.uid, stepUpToken);

    const cleanToken = apiToken.trim();
    const domain = verified.orgData?.domain?.toLowerCase()?.trim();
    if (!domain) {
      return { success: false, error: 'Organization does not have a primary domain configured.' };
    }

    // Step 1: Live Token Verification via GET /user/tokens/verify
    const verifyRes = await cfFetch('/user/tokens/verify', {}, cleanToken);
    if (!verifyRes || verifyRes.result?.status !== 'active') {
      return {
        success: false,
        error: 'Cloudflare token verification failed. Please verify the token is active and not expired.'
      };
    }
    const expiresOn = verifyRes.result?.expires_on || null;

    // Step 2: Query matching zone via GET /zones?name=... (avoids 20-zone default pagination miss)
    const zonesRes = await cfFetch(`/zones?name=${encodeURIComponent(domain)}&per_page=50`, {}, cleanToken);
    let zones: any[] = Array.isArray(zonesRes.result) ? zonesRes.result : [];
    let matchedZone = zones.find((z: any) => z.name?.toLowerCase().trim() === domain);

    if (!matchedZone) {
      const fallbackRes = await cfFetch('/zones?per_page=50', {}, cleanToken);
      zones = Array.isArray(fallbackRes.result) ? fallbackRes.result : [];
      if (zones.length === 0) {
        return {
          success: false,
          error: 'The provided token has no Zone access. Please ensure "Zone: Zone (Read)" and "Zone: DNS (Edit)" permissions are assigned to your zone.'
        };
      }
      matchedZone = zones.find((z: any) => z.name?.toLowerCase().trim() === domain);
    }

    if (!matchedZone) {
      const accessibleNames = zones.map((z: any) => z.name).slice(0, 3).join(', ');
      return {
        success: false,
        error: `Token does not have access to zone "${domain}". Accessible zones on this token: ${accessibleNames || 'none'}. Please ensure your token Zone Resources includes "${domain}".`
      };
    }

    // Step 2b: Verify the token actually has DNS Read permissions on this zone before persisting
    try {
      await cfFetch(`/zones/${matchedZone.id}/dns_records?per_page=1`, {}, cleanToken);
    } catch {
      return {
        success: false,
        error:
          'This token can see the zone but lacks "Zone: DNS (Read/Edit)" permission. Update the token permissions in Cloudflare and try again.',
      };
    }

    // Step 3: Envelope Encryption using AES-256-GCM
    const encrypted = encryptToken(cleanToken);

    // Step 4: Transactionally claim zone binding, release any prior binding, and store encrypted secret atomically
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const verifiedAt = new Date().toISOString();
    const tokenAuditMeta = {
      masked: encrypted.masked,
      verifiedAt,
      expiresOn,
      zoneId: matchedZone.id,
      zoneName: matchedZone.name,
      zoneStatus: matchedZone.status,
      scopedZoneCount: zones.length
    };

    await claimZoneBindingTransaction({
      zoneId: matchedZone.id,
      orgId,
      domain: matchedZone.name || domain,
      mode: 'byot',
      uid: verified.uid,
      accountId: matchedZone.account?.id,
      orgUpdate: {
        cloudflareZoneId: matchedZone.id,
        cloudflareZoneName: matchedZone.name,
        dnsMode: 'byot',
        cloudflareTokenAudit: tokenAuditMeta,
        cloudflareTokenEncrypted: FieldValue.delete(),
        dnsRequested: true,
        updatedAt: verifiedAt,
      },
      secretWrite: {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        tag: encrypted.tag,
        ...tokenAuditMeta,
      },
    });
    await invalidateOrgCache(orgId);

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_BYOT_TOKEN_CONNECTED',
      zoneId: matchedZone.id,
      target: matchedZone.name || domain,
      metadata: { masked: encrypted.masked },
    });

    // Step 5: Automatically create a complete paginated baseline snapshot with zone metadata
    try {
      const { records: allRawRecords, isComplete } = await fetchAllZoneRecords(matchedZone.id, cleanToken);
      const initialRecords = sanitizeDNSRecordsForFirestore(allRawRecords);

      await orgRef.collection('dns_snapshots').add({
        createdAt: new Date().toISOString(),
        reason: 'Initial BYOT connection baseline',
        zoneId: matchedZone.id,
        domain: matchedZone.name || domain,
        schemaVersion: 2,
        isComplete,
        recordCount: initialRecords.length,
        records: initialRecords,
        createdById: verified.uid
      });
    } catch (snapErr) {
      log('warn', '[BYOT] Initial snapshot baseline warning:', { action: 'zones', error: snapErr });
    }

    return {
      success: true,
      data: {
        zoneId: matchedZone.id,
        zoneName: matchedZone.name,
        zoneStatus: matchedZone.status,
        nameServers: matchedZone.name_servers,
        masked: encrypted.masked,
        expiresOn,
        scopedZoneCount: zones.length
      }
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to verify and connect Cloudflare token.', 'dns-service');
  }
}

export async function disconnectCloudflareToken(
  idToken: string,
  orgId: string,
  stepUpToken?: string
) {
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId);
    if (!verified.isOwner) {
      return { success: false, error: 'Only organization owners can disable DNS management.' };
    }

    // Rate limit: 5 token disconnects per minute per UID
    const dcRl = await enforceRateLimit({ key: `cloudflare-disconnect:${verified.uid}`, limit: 5, windowSec: 60, bucket: 'cloudflare-disconnect' });
    if (!dcRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${dcRl.retryAfterSec} seconds.` };
    }

    assertStepUpMfa(verified.uid, stepUpToken);

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const secretRef = orgRef.collection('secrets').doc('cloudflare');

    // Atomically clear organization binding, stored Cloudflare secret, and zone reservation
    // in a single Firestore transaction so partial state cannot linger.
    await adminDb.runTransaction(async (tx) => {
      const freshOrgSnap = await tx.get(orgRef);
      if (!freshOrgSnap.exists) {
        throw new Error('Organization not found.');
      }
      const prevZoneId = freshOrgSnap.data()?.cloudflareZoneId;
      if (prevZoneId) {
        const bindingRef = adminDb.collection('system_zone_bindings').doc(String(prevZoneId));
        const bindingSnap = await tx.get(bindingRef);
        if (bindingSnap.exists && bindingSnap.data()?.orgId === orgId) {
          tx.delete(bindingRef);
        }
      }

      tx.delete(secretRef);
      tx.update(orgRef, {
        cloudflareTokenEncrypted: FieldValue.delete(),
        cloudflareTokenAudit: FieldValue.delete(),
        cloudflareZoneId: FieldValue.delete(),
        cloudflareZoneName: FieldValue.delete(),
        cloudflareTokenVerifiedAt: FieldValue.delete(),
        cloudflareTokenExpiresOn: FieldValue.delete(),
        cloudflareTokenScopedZone: FieldValue.delete(),
        dnsMode: FieldValue.delete(),
        dnsRequested: FieldValue.delete(),
        nameservers: FieldValue.delete(),
        updatedAt: new Date().toISOString(),
      });
    });
    await invalidateOrgCache(orgId);

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_SERVICE_DISCONNECTED',
      zoneId: verified.orgData?.cloudflareZoneId || null,
      target: verified.orgData?.cloudflareZoneName || verified.orgData?.domain || orgId,
    });

    return { success: true };
  } catch (error: any) {
    return actionFailure(error, 'Failed to disable DNS service.', 'dns-service');
  }
}

export async function verifyDnsTokenPermissions(idToken: string, orgId: string, zoneId: string) {
  if (!zoneId) return { success: true, data: { valid: false, message: 'No active zone configured.' } };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Read', 'DNS: Edit', 'DNS: Admin']);
    const token = verified.cfToken;
    if (!token) {
      return {
        success: true,
        data: {
          valid: false,
          message: 'No active access credentials found. Please reconnect your DNS service.',
        },
      };
    }

    // 1. Verify token is active and not expired
    const verifyRes = await cfFetch('/user/tokens/verify', {}, token);
    if (!verifyRes?.result || verifyRes.result.status !== 'active') {
      return {
        success: true,
        data: {
          valid: false,
          message: 'Access credentials are inactive or expired. DNS modifications have been disabled.',
        },
      };
    }

    // 2. Verify Zone Read and DNS Records access
    await Promise.all([
      cfFetch(`/zones/${zoneId}`, {}, token),
      cfFetch(`/zones/${zoneId}/dns_records?per_page=1`, {}, token),
    ]);

    return { success: true, data: { valid: true } };
  } catch (error: any) {
    return {
      success: true,
      data: {
        valid: false,
        message: actionFailure(error, 'Required DNS permissions are missing or invalid. Actions are disabled.', 'dns.verify-permissions').error,
      },
    };
  }
}
