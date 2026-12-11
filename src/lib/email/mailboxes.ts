import { emailDomain, isActiveAccountDomain } from './account-domains';
import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { enqueueDeviceSync, processDeviceSync } from '@/lib/mail-app-passwords';
import { adminDb } from '@/firebase/admin';
import { assertAccountDomainScope, assertStepUpMfa, verifyUserAccountAccess } from '@/app/actions/auth-helper';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { validateAndSanitizeInput, stripScripts } from '@/lib/security/sanitize';
import { hashMailPasswordAsync } from '@/lib/security/mail-crypto';
import { assertActiveMailDomainBinding, isEmailAddressTakenInOrg, reserveMailRoutingChange, logMailAuditEvent, syncStalwartUserPrincipal } from '@/lib/mail-internal';
import { type MailUserRecord } from './types';
import { FOURTEEN_DAYS_MS, toIsoSafe, validateEmailLocalPart, validateMailPassword } from './shared';

import { MAX_MAILBOXES_PER_ORG } from '@/lib/revenuecat-plans';

export async function listMailUsers(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: Read', 'Email: Read', 'Email: Add', 'Email: Admin'], { scopedDirectoryRead: true });
    const colRef = adminDb.collection('organizations').doc(orgId).collection('mailUsers');
    const snap = await colRef.get();

    const nowMs = Date.now();
    const users: MailUserRecord[] = [];

    // Strictly read-only: never delete expired mailboxes or Stalwart principals during
    // a directory read. Permanent deletion is handled exclusively by the legal-hold-aware purge worker.
    for (const doc of snap.docs) {
      const d = doc.data();
      if (domainScope.mode === 'specific' && ![d.primaryEmail, ...(Array.isArray(d.aliases) ? d.aliases : [])]
        .every(address => typeof address === 'string' && domainScope.domains.includes(emailDomain(address)))) continue;
      if (d.status === 'deleted' && d.recoverableUntil) {
        const expiryMs = new Date(d.recoverableUntil).getTime();
        if (!Number.isNaN(expiryMs) && expiryMs <= nowMs) {
          continue;
        }
      }

      users.push({
        id: doc.id,
        firstName: d.firstName || '',
        lastName: d.lastName || '',
        displayName: d.displayName || `${d.firstName || ''} ${d.lastName || ''}`.trim(),
        primaryEmail: d.primaryEmail || '',
        aliases: Array.isArray(d.aliases) ? d.aliases : [],
        orgUnitPath: d.orgUnitPath || '/',
        status: d.status || 'active',
        createdAt: toIsoSafe(d.createdAt),
        updatedAt: toIsoSafe(d.updatedAt),
        deletedAt: d.deletedAt ? toIsoSafe(d.deletedAt) : null,
        recoverableUntil: d.recoverableUntil ? toIsoSafe(d.recoverableUntil) : null,
      });
    }

    users.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return { success: true, data: users };
  } catch (error: any) {
    return actionFailure(error, 'Failed to list email accounts.', 'email-service');
  }
}

export async function createMailUser(
  idToken: string,
  orgId: string,
  payload: {
    firstName: string;
    lastName: string;
    emailPrefix: string;
    domain?: string;
    password: string;
    orgUnitPath?: string;
  }
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: Write', 'Email: Add', 'Email: Admin'], { scopedDirectoryRead: true });
    const primaryDomain = await assertActiveMailDomainBinding(orgId, orgData);
    const domain = payload.domain?.trim().toLowerCase() || primaryDomain;
    assertAccountDomainScope(domainScope, [domain]);
    const firstCheck = validateAndSanitizeInput(payload.firstName || '', 'First name', {
      required: true,
      maxLength: 64,
    });
    if (!firstCheck.isValid) {
      return { success: false, error: firstCheck.error };
    }

    const lastCheck = validateAndSanitizeInput(payload.lastName || '', 'Last name', {
      required: false,
      maxLength: 64,
    });
    if (!lastCheck.isValid) {
      return { success: false, error: lastCheck.error };
    }

    const prefixCheck = validateEmailLocalPart(payload.emailPrefix, 'Email username');
    if (!prefixCheck.valid) {
      return { success: false, error: prefixCheck.error };
    }

    const passwordError = validateMailPassword(payload.password);
    if (passwordError) {
      return { success: false, error: passwordError };
    }

    const colRef = adminDb.collection('organizations').doc(orgId).collection('mailUsers');

    const primaryEmail = `${prefixCheck.prefix}@${domain}`;
    releaseRouting = await reserveMailRoutingChange(orgId, [primaryEmail]);
    if (domain !== primaryDomain) {
      const account = await adminDb.collection('organizations').doc(orgId).get();
      if (!await isActiveAccountDomain(account, domain) ||
          (await account.ref.collection('domains').doc(domain).get()).get('role') !== 'secondary') {
        return { success: false, error: 'Choose an active secondary domain for this mailbox.' };
      }
    }
    const capacity = await colRef.count().get();
    if (capacity.data().count >= MAX_MAILBOXES_PER_ORG) {
      return { success: false, error: 'This workspace has reached its mailbox limit.' };
    }
    const conflictError = await isEmailAddressTakenInOrg(orgId, primaryEmail);
    if (conflictError) {
      return { success: false, error: conflictError };
    }

    const firstName = firstCheck.sanitized;
    const lastName = lastCheck.sanitized;
    const displayName = `${firstName} ${lastName}`.trim();
    const orgUnitPath = stripScripts(payload.orgUnitPath || '/', { maxLength: 64 }) || '/';
    const now = new Date().toISOString();

    const passwordHash = await hashMailPasswordAsync(payload.password);

    // Provision principal in Stalwart Mail Server first so collisions fail closed before Firestore writes
    const stalwartAccountId = await syncStalwartUserPrincipal({
      primaryEmail,
      displayName,
      orgUnitPath,
      aliases: [],
      domain,
      isCatchAllTarget: false,
      isCreate: true,
    });

    if (!stalwartAccountId) throw new Error('Mail server did not confirm mailbox creation.');

    const docRef = await colRef.add({
      firstName,
      lastName,
      displayName,
      primaryEmail,
      primaryDomain: domain,
      aliasDomains: [],
      passwordHash,
      stalwartAccountId,
      aliases: [],
      orgUnitPath,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      recoverableUntil: null,
    });

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_USER_CREATED',
      target: primaryEmail,
      metadata: { userId: docRef.id, orgUnitPath },
    });

    return {
      success: true,
      data: {
        id: docRef.id,
        firstName,
        lastName,
        displayName,
        primaryEmail,
        aliases: [],
        orgUnitPath,
        status: 'active' as const,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        recoverableUntil: null,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to create email account.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function updateMailUserAccount(
  idToken: string,
  orgId: string,
  userId: string,
  payload: { firstName: string; lastName: string; orgUnitPath?: string }
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: Write', 'Email: Admin'], { scopedDirectoryRead: true });
    const domain = await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);

    const firstCheck = validateAndSanitizeInput(payload.firstName || '', 'First name', {
      required: true,
      maxLength: 64,
    });
    if (!firstCheck.isValid) {
      return { success: false, error: firstCheck.error };
    }

    const lastCheck = validateAndSanitizeInput(payload.lastName || '', 'Last name', {
      required: false,
      maxLength: 64,
    });
    if (!lastCheck.isValid) {
      return { success: false, error: lastCheck.error };
    }

    const userRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(userId);

    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
    assertAccountDomainScope(domainScope, [userData.primaryEmail, ...(Array.isArray(userData.aliases) ? userData.aliases : [])]
      .map(address => typeof address === 'string' ? emailDomain(address) : ''));
    if (userData.status === 'deleted') {
      return { success: false, error: 'Deleted email accounts cannot be edited. Recover the account first.' };
    }
    const isDisabled = userData.status === 'suspended';
    const firstName = firstCheck.sanitized;
    const lastName = lastCheck.sanitized;
    const displayName = `${firstName} ${lastName}`.trim();
    const orgUnitPath = payload.orgUnitPath
      ? stripScripts(payload.orgUnitPath, { maxLength: 64 }) || '/'
      : userData.orgUnitPath || '/';
    const updatedAt = new Date().toISOString();

    await syncStalwartUserPrincipal({
      primaryEmail: userData.primaryEmail,
      displayName,
      orgUnitPath,
      aliases: Array.isArray(userData.aliases) ? userData.aliases : [],
      domain,
      isCatchAllTarget: !isDisabled && orgData.mailCatchAllUserId === userId,
      disabled: isDisabled,
      paused: userData.status === 'paused',
      expectedPrincipalId: userData.stalwartAccountId || null,
    });

    await userRef.update({
      firstName,
      lastName,
      displayName,
      orgUnitPath,
      updatedAt,
    });

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_USER_UPDATED',
      target: userData.primaryEmail,
      metadata: { userId, displayName, orgUnitPath },
    });

    return {
      success: true,
      data: { firstName, lastName, displayName, orgUnitPath, updatedAt },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to update account details.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function resetMailUserPassword(
  idToken: string,
  orgId: string,
  userId: string,
  newPassword: string,
  stepUpToken?: string
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: ResetPassword', 'Email: Admin'], { scopedDirectoryRead: true });
    assertStepUpMfa(uid, stepUpToken);
    await assertActiveMailDomainBinding(orgId, orgData);
    const passwordError = validateMailPassword(newPassword);
    if (passwordError) {
      return { success: false, error: passwordError };
    }

    const userRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(userId);

    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
    assertAccountDomainScope(domainScope, [userData.primaryEmail, ...(Array.isArray(userData.aliases) ? userData.aliases : [])]
      .map(address => typeof address === 'string' ? emailDomain(address) : ''));
    if (userData.status === 'deleted') {
      return { success: false, error: 'Deleted email accounts cannot have their password reset. Recover the account first.' };
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    await userRef.update({
      passwordHash: await hashMailPasswordAsync(newPassword),
      updatedAt: nowIso,
      passwordUpdatedAt: nowIso,
      passwordUpdatedBy: email,
      sessionRevokedAt: nowMs,
      sessionsRevokedAt: nowMs,
    });

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_USER_PASSWORD_RESET',
      target: userData.primaryEmail,
      metadata: { userId },
    });

    return { success: true };
  } catch (error: any) {
    return actionFailure(error, 'Failed to reset password.', 'email-service');
  }
}

export async function resetMailUserMfa(
  idToken: string,
  orgId: string,
  userId: string,
  stepUpToken?: string
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: ResetPassword', 'Email: Admin'], { scopedDirectoryRead: true });
    assertStepUpMfa(uid, stepUpToken);
    await assertActiveMailDomainBinding(orgId, orgData);

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const userRef = orgRef.collection('mailUsers').doc(userId);
    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
    assertAccountDomainScope(domainScope, [userData.primaryEmail, ...(Array.isArray(userData.aliases) ? userData.aliases : [])]
      .map(address => typeof address === 'string' ? emailDomain(address) : ''));
    const targetEmail = (userData.primaryEmail || '').toLowerCase().trim();
    if (!targetEmail) {
      return { success: false, error: 'Mailbox email address is missing.' };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const resetBatch = adminDb.batch();
    const mfaCollection = orgRef.collection('mailUserMfa');
    const legacyRef = mfaCollection.doc(encodeURIComponent(targetEmail));
    if (legacyRef.id !== userId) resetBatch.delete(legacyRef);
    resetBatch.set(orgRef
      .collection('mailUserMfa')
      .doc(userId), {
        version: nowMs,
        email: targetEmail,
        totpEnabled: false,
        totpSecret: null,
        totpPendingSecret: null,
        passkeys: [],
        pendingChallenge: null,
        secondaryEmail: null,
        secondaryEmailVerified: false,
        secondaryOtpHash: null,
        secondaryOtpExpiresAt: null,
        backupCodes: [],
        updatedAt: nowIso,
        adminResetAt: nowIso,
        adminResetBy: email,
      });

    resetBatch.update(userRef, {
      sessionRevokedAt: nowMs,
      sessionsRevokedAt: nowMs,
      updatedAt: nowIso,
    });
    await resetBatch.commit();

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_USER_MFA_RESET',
      target: targetEmail,
      metadata: { userId },
    });

    return { success: true, email: targetEmail };
  } catch (error: any) {
    return actionFailure(error, 'Failed to remove MFA settings.', 'email-service');
  }
}

export async function toggleMailUserSuspend(
  idToken: string,
  orgId: string,
  userId: string,
  suspend: boolean | 'paused'
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: Suspend', 'Email: Admin'], { scopedDirectoryRead: true });
    const domain = await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);
    const userRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(userId);

    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
    assertAccountDomainScope(domainScope, [userData.primaryEmail, ...(Array.isArray(userData.aliases) ? userData.aliases : [])]
      .map(address => typeof address === 'string' ? emailDomain(address) : ''));
    if (userData.status === 'deleted') {
      return { success: false, error: 'Deleted email accounts cannot be suspended or unsuspended. Use account recovery instead.' };
    }
    if (typeof suspend !== 'boolean' && suspend !== 'paused') return { success: false, error: 'Invalid mailbox status.' };
    const nextStatus = suspend === 'paused' ? 'paused' : suspend ? 'suspended' : 'active';
    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();

    const currentOrg = await userRef.parent.parent!.get();
    const wasCatchAll = currentOrg.get('mailCatchAllUserId') === userId;
    const stalwartAccountId = await syncStalwartUserPrincipal({
      primaryEmail: userData.primaryEmail,
      displayName: userData.displayName || userData.firstName,
      orgUnitPath: userData.orgUnitPath || '/',
      aliases: Array.isArray(userData.aliases) ? userData.aliases : [],
      domain,
      isCatchAllTarget: nextStatus !== 'suspended' && wasCatchAll,
      disabled: nextStatus === 'suspended',
      paused: nextStatus === 'paused',
      requireExisting: nextStatus === 'active',
      expectedPrincipalId: userData.stalwartAccountId || null,
    });

    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(userRef, {
      status: nextStatus,
      updatedAt,
      ...(stalwartAccountId && stalwartAccountId !== userData.stalwartAccountId ? { stalwartAccountId } : {}),
      pausedAt: nextStatus === 'paused' ? updatedAt : null,
      suspendedAt: nextStatus === 'suspended' ? updatedAt : null,
      ...(nextStatus !== 'active' ? { sessionRevokedAt: nowMs, sessionsRevokedAt: nowMs } : {}),
    });
    const clearsCatchAll = nextStatus === 'suspended' && wasCatchAll;
    if (clearsCatchAll) {
      lifecycleBatch.update(currentOrg.ref, { mailCatchAllUserId: null, mailCatchAllEmail: null });
    }
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId, [], userId);
    await lifecycleBatch.commit();
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'mailboxes' }));
    if (clearsCatchAll) await invalidateOrgCache(orgId);

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: nextStatus === 'paused' ? 'MAIL_USER_PAUSED' : nextStatus === 'suspended' ? 'MAIL_USER_SUSPENDED' : 'MAIL_USER_REACTIVATED',
      target: userData.primaryEmail,
      metadata: { userId },
    });

    return {
      success: true,
      data: { status: nextStatus, updatedAt },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to update account suspension status.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function deleteMailUserAccount(idToken: string, orgId: string, userId: string) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: Delete', 'Email: Admin'], { scopedDirectoryRead: true });
    const domain = await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);
    const userRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(userId);

    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
    assertAccountDomainScope(domainScope, [userData.primaryEmail, ...(Array.isArray(userData.aliases) ? userData.aliases : [])]
      .map(address => typeof address === 'string' ? emailDomain(address) : ''));
    const nowMs = Date.now();
    const deletedAt = new Date(nowMs).toISOString();
    const recoverableUntil = new Date(nowMs + FOURTEEN_DAYS_MS).toISOString();
    if (userData.status === 'deleted') {
      return { success: true, data: {
        status: 'deleted' as const,
        deletedAt: userData.deletedAt,
        recoverableUntil: userData.recoverableUntil,
      } };
    }

    await syncStalwartUserPrincipal({
      primaryEmail: userData.primaryEmail,
      displayName: userData.displayName || userData.firstName,
      orgUnitPath: userData.orgUnitPath || '/',
      aliases: Array.isArray(userData.aliases) ? userData.aliases : [],
      domain,
      isCatchAllTarget: false,
      disabled: true,
      expectedPrincipalId: userData.stalwartAccountId || null,
    });

    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(userRef, {
      status: 'deleted',
      deletedAt,
      recoverableUntil,
      updatedAt: deletedAt,
      sessionRevokedAt: nowMs,
      sessionsRevokedAt: nowMs,
    });
    const currentOrg = await userRef.parent.parent!.get();
    const clearsCatchAll = currentOrg.get('mailCatchAllUserId') === userId;
    if (clearsCatchAll) {
      lifecycleBatch.update(currentOrg.ref, { mailCatchAllUserId: null, mailCatchAllEmail: null });
    }
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId, [], userId);
    await lifecycleBatch.commit();
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'mailboxes' }));
    if (clearsCatchAll) await invalidateOrgCache(orgId);

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_USER_DELETED_14D_RECOVERY',
      target: userData.primaryEmail,
      metadata: { userId, recoverableUntil },
    });

    return {
      success: true,
      data: {
        status: 'deleted' as const,
        deletedAt,
        recoverableUntil,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to delete email account.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function recoverMailUserAccount(idToken: string, orgId: string, userId: string) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Accounts: Delete', 'Email: Admin'], { scopedDirectoryRead: true });
    const domain = await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);
    const userRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(userId);

    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Account is no longer available for recovery.' };
    }

    const data = userDoc.data()!;
    assertAccountDomainScope(domainScope, [data.primaryEmail, ...(Array.isArray(data.aliases) ? data.aliases : [])]
      .map(address => typeof address === 'string' ? emailDomain(address) : ''));
    if (data.status !== 'deleted') return { success: false, error: 'Only deleted mailboxes can be recovered.' };
    const expiresAt = Date.parse(data.recoverableUntil);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      // Do not delete directly here; permanent deletion is handled by the retention
      // worker after verifying no active legal hold protects this mailbox.
      return {
        success: false,
        error:
          'The 14-day recovery window for this account has expired. Permanent deletion is handled automatically after legal-hold verification.',
      };
    }

    const stalwartAccountId = await syncStalwartUserPrincipal({
      primaryEmail: data.primaryEmail,
      displayName: data.displayName || data.firstName,
      orgUnitPath: data.orgUnitPath || '/',
      aliases: Array.isArray(data.aliases) ? data.aliases : [],
      domain,
      isCatchAllTarget: false,
      disabled: false,
      requireExisting: true,
      expectedPrincipalId: data.stalwartAccountId || null,
    });

    if (!stalwartAccountId || (data.stalwartAccountId && data.stalwartAccountId !== stalwartAccountId)) {
      throw new Error('The original mailbox could not be verified on the mail server.');
    }
    const updatedAt = new Date().toISOString();
    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(userRef, {
      status: 'active',
      deletedAt: null,
      recoverableUntil: null,
      pausedAt: null,
      suspendedAt: null,
      sessionRevokedAt: Date.now(),
      sessionsRevokedAt: Date.now(),
      updatedAt,
      ...(stalwartAccountId && stalwartAccountId !== data.stalwartAccountId ? { stalwartAccountId } : {}),
    });
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId, [], userId);
    await lifecycleBatch.commit();
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'mailboxes' }));

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_USER_RECOVERED',
      target: data.primaryEmail,
      metadata: { userId },
    });

    return {
      success: true,
      data: {
        status: 'active' as const,
        deletedAt: null,
        recoverableUntil: null,
        updatedAt,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to recover email account.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export interface BulkImportUserRow {
  firstName: string;
  lastName: string;
  emailPrefix: string;
  password: string;
  orgUnitPath?: string;
}

export async function bulkCreateMailUsers(
  idToken: string,
  orgId: string,
  rows: BulkImportUserRow[]
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  if (!Array.isArray(rows) || rows.length === 0) {
    return { success: false, error: 'No user rows provided for import.' };
  }
  if (rows.length > 200) {
    return { success: false, error: 'Bulk import is limited to 200 accounts per batch.' };
  }

  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId,
      ['Accounts: Write', 'Email: Add', 'Email: Admin'], { scopedDirectoryRead: true });
    const domain = await assertActiveMailDomainBinding(orgId, orgData);
    assertAccountDomainScope(domainScope, [domain]);

    releaseRouting = await reserveMailRoutingChange(orgId, rows.flatMap(row => typeof row?.emailPrefix === 'string' ? [row.emailPrefix + '@' + domain] : []));
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const colRef = orgRef.collection('mailUsers');
    const [existingUsersSnap, existingGroupsSnap, existingSharedSnap] = await Promise.all([
      colRef.get(),
      orgRef.collection('mailGroups').get(),
      orgRef.collection('mailSharedMailboxes').get(),
    ]);

    const takenEmails = new Set<string>();
    for (const uDoc of existingUsersSnap.docs) {
      const d = uDoc.data();
      // Treat all existing mailUsers docs (including soft-deleted/unpurged) as taken until actually purged.
      if (d.primaryEmail) {
        takenEmails.add(String(d.primaryEmail).toLowerCase().trim());
      }
      if (Array.isArray(d.aliases)) {
        for (const a of d.aliases) {
          if (a) takenEmails.add(String(a).toLowerCase().trim());
        }
      }
    }
    for (const doc of [...existingGroupsSnap.docs, ...existingSharedSnap.docs]) {
      const record = doc.data();
      for (const address of [record.groupEmail, record.email, ...(Array.isArray(record.aliases) ? record.aliases : []),
          ...(Array.isArray(record.routingPendingAliases) ? record.routingPendingAliases : [])]) {
        if (typeof address === 'string' && address.trim()) takenEmails.add(address.trim().toLowerCase());
      }
    }

    let currentCount = existingUsersSnap.size;

    const createdUsers: MailUserRecord[] = [];
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowLabel = `Row ${i + 1}`;
      if (!row || typeof row !== 'object') {
        errors.push(`${rowLabel}: Enter valid mailbox details.`);
        continue;
      }
      if (currentCount >= MAX_MAILBOXES_PER_ORG) {
        errors.push(`${rowLabel}: This workspace has reached its mailbox limit.`);
        continue;
      }

      const firstCheck = validateAndSanitizeInput(row.firstName || '', 'First name', {
        required: true,
        maxLength: 64,
      });
      if (!firstCheck.isValid) {
        errors.push(`${rowLabel}: ${firstCheck.error}`);
        continue;
      }

      const lastCheck = validateAndSanitizeInput(row.lastName || '', 'Last name', {
        required: false,
        maxLength: 64,
      });
      if (!lastCheck.isValid) {
        errors.push(`${rowLabel}: ${lastCheck.error}`);
        continue;
      }

      const prefixCheck = validateEmailLocalPart(row.emailPrefix || '', 'Email username');
      if (!prefixCheck.valid) {
        errors.push(`${rowLabel}: ${prefixCheck.error}`);
        continue;
      }

      const passwordError = validateMailPassword(row.password || '');
      if (passwordError) {
        errors.push(`${rowLabel} (${prefixCheck.prefix}): ${passwordError}`);
        continue;
      }

      const primaryEmail = `${prefixCheck.prefix}@${domain}`;
      if (takenEmails.has(primaryEmail)) {
        errors.push(`${rowLabel} (${primaryEmail}): Address "${primaryEmail}" is already assigned in this organization.`);
        continue;
      }

      const firstName = firstCheck.sanitized;
      const lastName = lastCheck.sanitized;
      const displayName = `${firstName} ${lastName}`.trim();
      const orgUnitPath = stripScripts(row.orgUnitPath || '/', { maxLength: 64 }) || '/';
      const now = new Date().toISOString();
      const docRef = colRef.doc();
      try {
        const passwordHash = await hashMailPasswordAsync(row.password);
        const stalwartAccountId = await syncStalwartUserPrincipal({
          primaryEmail, displayName, orgUnitPath, aliases: [], domain, isCatchAllTarget: false, isCreate: true,
        });
        if (!stalwartAccountId) throw new Error('Mail server did not confirm creation.');
        takenEmails.add(primaryEmail);
        await docRef.create({
          firstName, lastName, displayName, primaryEmail, primaryDomain: domain, aliasDomains: [],
          passwordHash, stalwartAccountId, aliases: [], orgUnitPath, status: 'active',
          createdAt: now, updatedAt: now, deletedAt: null, recoverableUntil: null,
        });
      } catch {
        errors.push(`${rowLabel} (${primaryEmail}): Mailbox creation could not be confirmed.`);
        continue;
      }

      createdUsers.push({
        id: docRef.id,
        firstName,
        lastName,
        displayName,
        primaryEmail,
        aliases: [],
        orgUnitPath,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        recoverableUntil: null,
      });
      currentCount++;
    }

    if (createdUsers.length > 0) {
      await logMailAuditEvent({
        orgId,
        actorUid: uid,
        actorEmail: email,
        action: 'MAIL_USERS_BULK_IMPORTED',
        target: domain,
        metadata: { createdCount: createdUsers.length, skippedCount: errors.length },
      });
    }

    return {
      success: true,
      data: {
        createdUsers,
        createdCount: createdUsers.length,
        skippedCount: errors.length,
        errors,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to import email accounts.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}
