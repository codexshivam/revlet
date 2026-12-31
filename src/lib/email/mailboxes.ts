import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { enqueueDeviceSync, processDeviceSync } from '@/lib/mail-app-passwords';
import { adminDb } from '@/firebase/admin';
import { assertStepUpMfa, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { validateAndSanitizeInput, stripScripts } from '@/lib/security/sanitize';
import { hashMailPasswordAsync } from '@/lib/security/mail-crypto';
import { assertActiveMailDomainBinding, isEmailAddressTakenInOrg, reserveMailRoutingChange, logMailAuditEvent, syncStalwartUserPrincipal } from '@/lib/mail-internal';
import { REVLET_MAIL_PLANS, resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { type MailUserRecord } from './types';
import { FOURTEEN_DAYS_MS, toIsoSafe, validateEmailLocalPart, validateMailPassword } from './shared';

const MAX_MAILBOXES_PER_ORG = 1000;

export async function listMailUsers(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Read', 'Email: Add', 'Email: Admin']);
    const colRef = adminDb.collection('organizations').doc(orgId).collection('mailUsers');
    const snap = await colRef.get();

    const nowMs = Date.now();
    const users: MailUserRecord[] = [];

    // Strictly read-only: never delete expired mailboxes or Stalwart principals during
    // a directory read. Permanent deletion is handled exclusively by the legal-hold-aware purge worker.
    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.accountType === 'agent') {
        continue;
      }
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
    password: string;
    orgUnitPath?: string;
  }
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Add', 'Email: Admin']);
    const domain = await assertActiveMailDomainBinding(orgId, orgData);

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
    const planSpec = REVLET_MAIL_PLANS[resolveOrgPlanTier(orgData)];
    if (planSpec.combinedInboxLimit !== null) {
      const activeSnap = await colRef.where('status', '==', 'active').get();
      if (activeSnap.size >= planSpec.combinedInboxLimit) {
        return {
          success: false,
          error: `Your ${planSpec.name} plan includes up to ${planSpec.combinedInboxLimit} combined inboxes (human + agent). Upgrade to Standard or Pro for unlimited inboxes.`,
        };
      }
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

    const docRef = await colRef.add({
      firstName,
      lastName,
      displayName,
      primaryEmail,
      passwordHash: await hashMailPasswordAsync(payload.password),
      stalwartAccountId: stalwartAccountId || null,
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
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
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
    if (userData.status === 'deleted') {
      return { success: false, error: 'Deleted email accounts cannot be edited. Recover the account first.' };
    }
    const isDisabled = userData.status !== 'active';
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
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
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
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    assertStepUpMfa(uid, stepUpToken);
    await assertActiveMailDomainBinding(orgId, orgData);

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const userRef = orgRef.collection('mailUsers').doc(userId);
    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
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
  suspend: boolean
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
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
    if (userData.status === 'deleted') {
      return { success: false, error: 'Deleted email accounts cannot be suspended or unsuspended. Use account recovery instead.' };
    }
    if (!suspend && userData.offboardingPending) {
      return { success: false, error: 'Finish removing employee access before reactivation.' };
    }
    const nextStatus = suspend ? 'suspended' : 'active';
    const nowMs = Date.now();
    const updatedAt = new Date(nowMs).toISOString();

    const wasCatchAll = orgData.mailCatchAllUserId === userId;
    const stalwartAccountId = await syncStalwartUserPrincipal({
      primaryEmail: userData.primaryEmail,
      displayName: userData.displayName || userData.firstName,
      orgUnitPath: userData.orgUnitPath || '/',
      aliases: Array.isArray(userData.aliases) ? userData.aliases : [],
      domain,
      isCatchAllTarget: !suspend && wasCatchAll,
      disabled: suspend,
      expectedPrincipalId: userData.stalwartAccountId || null,
    });

    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(userRef, {
      status: nextStatus,
      updatedAt,
      ...(stalwartAccountId && stalwartAccountId !== userData.stalwartAccountId ? { stalwartAccountId } : {}),
      ...(suspend ? { sessionRevokedAt: nowMs, sessionsRevokedAt: nowMs } : {}),
    });
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId, [], userId);
    await lifecycleBatch.commit();
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'mailboxes' }));

    // If this account was the catch-all fallback and is now suspended, clear catch-all
    if (suspend && wasCatchAll) {
      await adminDb.collection('organizations').doc(orgId).update({
        mailCatchAllUserId: null,
        mailCatchAllEmail: null,
      });
      await invalidateOrgCache(orgId);
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: suspend ? 'MAIL_USER_SUSPENDED' : 'MAIL_USER_REACTIVATED',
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
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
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
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId, [], userId);
    await lifecycleBatch.commit();
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'mailboxes' }));

    if (orgData.mailCatchAllUserId === userId) {
      await adminDb.collection('organizations').doc(orgId).update({
        mailCatchAllUserId: null,
        mailCatchAllEmail: null,
      });
      await invalidateOrgCache(orgId);
    }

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
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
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
      expectedPrincipalId: data.stalwartAccountId || null,
    });

    const updatedAt = new Date().toISOString();
    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(userRef, {
      status: 'active',
      deletedAt: null,
      recoverableUntil: null,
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
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Add', 'Email: Admin']);
    const domain = await assertActiveMailDomainBinding(orgId, orgData);

    releaseRouting = await reserveMailRoutingChange(orgId, rows.map(row => row.emailPrefix + '@' + domain));
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const colRef = orgRef.collection('mailUsers');
    const [existingUsersSnap, existingGroupsSnap, existingSharedSnap] = await Promise.all([
      colRef.get(),
      orgRef.collection('mailGroups').get(),
      orgRef.collection('mailSharedMailboxes').get(),
    ]);

    const planSpec = REVLET_MAIL_PLANS[resolveOrgPlanTier(orgData)];
    if (planSpec.combinedInboxLimit !== null) {
      const activeCount = existingUsersSnap.docs.filter((d) => d.data()?.status === 'active').length;
      if (activeCount + rows.length > planSpec.combinedInboxLimit) {
        return {
          success: false,
          error: `Your ${planSpec.name} plan includes up to ${planSpec.combinedInboxLimit} combined inboxes (human + agent). Upgrade to Standard or Pro to bulk import more accounts.`,
        };
      }
    }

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
    for (const gDoc of existingGroupsSnap.docs) {
      const gEmail = gDoc.data().groupEmail;
      if (gEmail) {
        takenEmails.add(String(gEmail).toLowerCase().trim());
      }
    }
    for (const sDoc of existingSharedSnap.docs) {
      const sEmail = sDoc.data().email;
      if (sEmail) {
        takenEmails.add(String(sEmail).toLowerCase().trim());
      }
    }

    let currentCount = existingUsersSnap.size;

    const createdUsers: MailUserRecord[] = [];
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowLabel = `Row ${i + 1}`;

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
      const passwordHash = await hashMailPasswordAsync(row.password);

      let stalwartAccountId: string | null = null;
      try {
        stalwartAccountId = await syncStalwartUserPrincipal({
          primaryEmail,
          displayName,
          orgUnitPath,
          aliases: [],
          domain,
          isCatchAllTarget: false,
          isCreate: true,
        });
      } catch (providerErr: any) {
        errors.push(`${rowLabel} (${primaryEmail}): Mail server rejected mailbox creation.`);
        continue;
      }

      const docRef = await colRef.add({
        firstName,
        lastName,
        displayName,
        primaryEmail,
        passwordHash,
        stalwartAccountId: stalwartAccountId || null,
        aliases: [],
        orgUnitPath,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        recoverableUntil: null,
      });

      takenEmails.add(primaryEmail);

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
