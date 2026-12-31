'use server';

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { FieldValue } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { assertStepUpMfa, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { actionFailure, AppError } from '@/lib/security/api-error';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { encryptToken } from '@/lib/security/encryption';
import { createMailUser } from '@/lib/email/mailboxes';
import { REVLET_MAIL_PLANS, resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { allowedDomains, permitsBatch, validDocumentId } from '@/lib/migrations/access';
import {
  assertActiveMailDomainBinding,
  logMailAuditEvent,
} from '@/lib/mail-internal';
import { validateMigrationCsv } from '@/lib/migrations/csv-parser';
import { probeImapConnection } from '@/lib/migrations/imap-probe';
import { requireMigrationQueue, enqueueMigrationJobs, type MigrationQueueJob } from '@/lib/migrations/queue-client';
import { sanitizeHeaderString, validateSafeImapHost } from '@/lib/migrations/ssrf-guard';
import {
  LaunchMigrationBatchSchema,
  type LaunchMigrationBatchInput,
  type MigrationBatchRecord,
  type MigrationCompletionCertificate,
  type MigrationErrorRecord,
  type MigrationMailboxTask,
} from '@/lib/migrations/types';

const MAIL_MX_HOST = (process.env.MAIL_MX_HOST || 'mx.revlet.me').toLowerCase().trim();
const GOOGLE_DWD_CLIENT_ID = (process.env.REVLET_GOOGLE_DWD_CLIENT_ID || '').trim();
const GOOGLE_DWD_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

async function migrationAccess(idToken: string, orgId: string, manage: boolean, ...batch: [] | [string]) {
  const [batchId] = batch;
  if (!validDocumentId(orgId) || (batch.length && !validDocumentId(batchId))) {
    throw new AppError('INVALID_INPUT', 400, 'Invalid organization or batch ID.');
  }
  const auth = await verifyUserOrgAccess(idToken, orgId, undefined,
    manage ? ['Migration: Manage'] : ['Migration: Read', 'Migration: Manage']);
  const scope = allowedDomains(auth.domainScope);
  if (batchId) {
    const snap = await adminDb.collection('organizations').doc(orgId).collection('migrationBatches').doc(batchId).get();
    if (!snap.exists || !permitsBatch(scope, snap.get('targetDomains'))) {
      throw new AppError('ACCESS_DENIED', 403, 'Migration batch unavailable.');
    }
    if (manage && ['completed', 'cancelled'].includes(snap.get('status'))) {
      throw new AppError('INVALID_STATE', 409, 'Migration batch is closed.');
    }
  }
  return { ...auth, scope };
}

async function resolveOrgActiveDomains(orgId: string, orgData: Record<string, unknown>, scope: Set<string> | null) {
  const primary = await assertActiveMailDomainBinding(orgId, orgData);
  const bindings = await adminDb.collection('mailDomainBindings').where('orgId', '==', orgId).get();
  const domains = new Set([primary, ...bindings.docs.map(doc => doc.id)]);
  return [...domains].filter(domain => !scope || scope.has(domain));
}

async function assertRate(uid: string, bucket: string, limit: number, windowSec = 60) {
  const res = await enforceRateLimit({ key: uid, bucket, limit, windowSec });
  if (!res.allowed) {
    throw new AppError(
      'RATE_LIMITED',
      429,
      `Too many requests. Please wait ${res.retryAfterSec}s before trying again.`
    );
  }
}

export async function listMigrationBatchesAction(idToken: string, orgId: string) {
  try {
    const { scope, isOwner, permissions, orgData } = await migrationAccess(idToken, orgId, false);
    const snap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('migrationBatches')
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();

    const batches: MigrationBatchRecord[] = snap.docs.filter(doc => permitsBatch(scope, doc.get("targetDomains"))).map((doc) => ({
      ...(doc.data() as Omit<MigrationBatchRecord, 'id'>),
      id: doc.id,
    }));

    const canConfigure = !scope && (isOwner || permissions.includes('Org: Admin'));
    const canManage = isOwner || permissions.includes('Org: Admin') || permissions.includes('Migration: Manage');
    return { success: true as const, data: batches, canManage,
      selfImport: canConfigure ? orgData.allowUserSelfMigration === true : null };
  } catch (error) {
    return actionFailure(error, 'Failed to list mail migration batches.', 'mail-migration');
  }
}

export async function setSelfImportPolicyAction(idToken: string, orgId: string, enabled: boolean, token: string) {
  try {
    const { uid, email, isOwner, permissions, scope } = await migrationAccess(idToken, orgId, true);
    if (scope || !(isOwner || permissions.includes('Org: Admin')) || typeof enabled !== 'boolean') {
      throw new AppError('ACCESS_DENIED', 403, 'Organization administrator access required.');
    }
    assertStepUpMfa(uid, token);
    await assertRate(uid, 'migration_policy', 5);
    await adminDb.collection('organizations').doc(orgId).update({ allowUserSelfMigration: enabled });
    await invalidateOrgCache(orgId);
    await logMailAuditEvent({ orgId, actorUid: uid, actorEmail: email, action: 'migration.policy.updated',
      target: orgId, metadata: { enabled } });
    return { success: true as const };
  } catch (error) {
    return actionFailure(error, 'Could not change the import policy.', 'mail-migration');
  }
}

export async function getMigrationBatchDetailAction(
  idToken: string,
  orgId: string,
  batchId: string,
  options?: { statusFilter?: string; search?: string; limit?: number; cursor?: string }
) {
  try {
    await migrationAccess(idToken, orgId, false, batchId);
    const batchRef = adminDb.collection('organizations').doc(orgId).collection('migrationBatches').doc(batchId);
    const batchSnap = await batchRef.get();
    if (!batchSnap.exists) {
      throw new AppError('NOT_FOUND', 404, 'Migration batch not found.');
    }

    const batch = { ...(batchSnap.data() as Omit<MigrationBatchRecord, 'id'>), id: batchSnap.id };
    const pageLimit = Math.min(500, Math.max(10, Number(options?.limit || 100)));

    const hasStatusFilter = Boolean(options?.statusFilter && options.statusFilter !== 'all');
    let mbQuery: FirebaseFirestore.Query = hasStatusFilter
      ? batchRef.collection('mailboxes').where('status', '==', options!.statusFilter).limit(pageLimit + 1)
      : batchRef.collection('mailboxes').orderBy('sourceEmail').limit(pageLimit + 1);
    if (options?.cursor) {
      if (hasStatusFilter) {
        if (validDocumentId(options.cursor)) {
          const cursorSnap = await batchRef.collection('mailboxes').doc(options.cursor).get();
          if (cursorSnap.exists) {
            mbQuery = mbQuery.startAfter(cursorSnap);
          }
        }
      } else {
        mbQuery = mbQuery.startAfter(options.cursor);
      }
    }

    const [mbSnap, errSnap] = await Promise.all([
      mbQuery.get(),
      batchRef.collection('errors').orderBy('createdAt', 'desc').limit(200).get(),
    ]);

    const hasMore = mbSnap.docs.length > pageLimit;
    const pageDocs = hasMore ? mbSnap.docs.slice(0, pageLimit) : mbSnap.docs;
    const nextCursor = hasMore
      ? hasStatusFilter
        ? pageDocs[pageDocs.length - 1]?.id || null
        : String(pageDocs[pageDocs.length - 1]?.get('sourceEmail') || '')
      : null;

    let mailboxes: MigrationMailboxTask[] = pageDocs.map((d) => ({
      ...(d.data() as Omit<MigrationMailboxTask, 'id'>),
      id: d.id,
    }));

    if (hasStatusFilter) {
      mailboxes.sort((a, b) => a.sourceEmail.localeCompare(b.sourceEmail));
    }
    if (options?.search) {
      const q = options.search.toLowerCase().trim();
      mailboxes = mailboxes.filter(
        (m) => m.sourceEmail.toLowerCase().includes(q) || m.targetEmail.toLowerCase().includes(q)
      );
    }

    const errors: MigrationErrorRecord[] = errSnap.docs.map((d) => ({
      ...(d.data() as Omit<MigrationErrorRecord, 'id'>),
      id: d.id,
    }));

    return { success: true as const, data: { batch, mailboxes, errors, nextCursor, hasMore } };
  } catch (error) {
    return actionFailure(error, 'Failed to load migration batch details.', 'mail-migration');
  }
}

export async function discoverOrgMailboxesForMigrationAction(idToken: string, orgId: string) {
  try {
    const { orgData, scope } = await migrationAccess(idToken, orgId, false);

    const [activeDomains, usersSnap] = await Promise.all([
      resolveOrgActiveDomains(orgId, orgData, scope),
      adminDb.collection('organizations').doc(orgId).collection('mailUsers').get(),
    ]);

    const existingMailboxes = usersSnap.docs
      .map((doc) => {
        const d = doc.data();
        return {
          id: doc.id,
          primaryEmail: String(d.primaryEmail || '').toLowerCase(),
          displayName: String(d.displayName || ''),
          status: String(d.status || 'active'),
        };
      })
      .filter((u) => activeDomains.includes(u.primaryEmail.split('@')[1]) && u.status === 'active');

    return {
      success: true as const,
      data: {
        activeDomains,
        existingMailboxes,
        googleDwd: {
          managedAvailable: Boolean(GOOGLE_DWD_CLIENT_ID),
          clientId: GOOGLE_DWD_CLIENT_ID || null,
          scope: GOOGLE_DWD_SCOPE,
        },
      },
    };
  } catch (error) {
    return actionFailure(error, 'Failed to discover organization mailboxes.', 'mail-migration');
  }
}

export async function testImapConnectionAction(
  idToken: string,
  orgId: string,
  input: {
    host: string;
    port: number;
    tlsMode: 'tls' | 'starttls';
    username?: string;
    password?: string;
    masterUser?: string;
  }
) {
  try {
    const { uid, email } = await migrationAccess(idToken, orgId, true);
    await assertRate(uid, 'migration_test_imap', 10, 60);

    const result = await probeImapConnection(input);
    await logMailAuditEvent({ orgId, actorUid: uid, actorEmail: email, action: 'migration.credentials.tested',
      target: 'imap', metadata: { ok: result.ok } });
    return { success: true as const, data: result };
  } catch (error) {
    return actionFailure(error, 'IMAP connection test failed.', 'mail-migration');
  }
}

export async function verifyMicrosoftMigrationAction(idToken: string, orgId: string, tenantId: string, secret: string) {
  try {
    const { uid, email } = await migrationAccess(idToken, orgId, true);
    await assertRate(uid, 'migration_test_microsoft', 10);
    const clientId = process.env.MICROSOFT_ENTRA_CLIENT_ID?.trim();
    if (!clientId || !/^[a-z0-9.-]{1,128}$/i.test(tenantId) || !secret || secret.length > 1024) {
      throw new AppError('INVALID_INPUT', 400, 'Check the Microsoft application configuration and credentials.');
    }
    const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ client_id: clientId, client_secret: secret,
        scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
    });
    const verified = response.ok && Boolean((await response.json()).access_token);
    await logMailAuditEvent({ orgId, actorUid: uid, actorEmail: email, action: 'migration.credentials.tested',
      target: 'microsoft_365', metadata: { verified } });
    return { success: true as const, verified };
  } catch (error) {
    return actionFailure(error, 'Microsoft authentication failed.', 'mail-migration');
  }
}

export async function verifyGoogleDwdSetupAction(
  idToken: string,
  orgId: string,
  input: {
    mode: 'revlet_managed_dwd' | 'byo_service_account';
    adminEmail: string;
    serviceAccountJson?: string;
  }
) {
  try {
    const { uid, email, orgData, scope } = await migrationAccess(idToken, orgId, true);
    await assertRate(uid, 'migration_test_google', 10, 60);

    await logMailAuditEvent({ orgId, actorUid: uid, actorEmail: email, action: 'migration.credentials.tested', target: 'google' });
    const adminEmail = sanitizeHeaderString(input.adminEmail).toLowerCase();
    if (!adminEmail.includes('@')) {
      throw new AppError('INVALID_INPUT', 400, 'Please enter a valid Google Workspace Super Admin email.');
    }

    let clientEmail = '';
    let clientId = GOOGLE_DWD_CLIENT_ID;
    let privateKey = '';

    if (input.mode === 'byo_service_account') {
      if (!input.serviceAccountJson) {
        throw new AppError('INVALID_INPUT', 400, 'Please paste or upload your Service Account JSON key.');
      }
      let parsed: any;
      try {
        parsed = JSON.parse(input.serviceAccountJson);
      } catch {
        throw new AppError('INVALID_INPUT', 400, 'Invalid Service Account JSON format.');
      }
      if (!parsed.client_email || !parsed.private_key || parsed.type !== 'service_account') {
        throw new AppError('INVALID_INPUT', 400, 'JSON must be a valid Google Cloud service_account key.');
      }
      clientEmail = String(parsed.client_email);
      clientId = String(parsed.client_id || '');
      privateKey = String(parsed.private_key);
    } else {
      const domains = await resolveOrgActiveDomains(orgId, orgData, scope);
      if (!domains.includes(adminEmail.split('@').at(-1) || '') || adminEmail.split('@').length !== 2) {
        throw new AppError('ACCESS_DENIED', 403, 'Managed delegation requires a verified organization domain.');
      }
      const managedJson = (process.env.REVLET_GOOGLE_DWD_SA_JSON || '').trim();
      if (!managedJson) {
        return {
          success: true as const,
          data: {
            verified: false,
            mode: input.mode,
            clientId: GOOGLE_DWD_CLIENT_ID || null,
            scope: GOOGLE_DWD_SCOPE,
            message: 'Revlet-managed DWD credentials are not configured on this environment. Use BYO Service Account JSON.',
          },
        };
      }
      let parsed: any;
      try {
        const cleaned = managedJson.trim().replace(/^["']|["']$/g, '');
        let jsonStr = cleaned;
        try {
          JSON.parse(cleaned);
        } catch {
          jsonStr = Buffer.from(cleaned, 'base64').toString('utf8');
        }
        parsed = JSON.parse(jsonStr);
      } catch {
        throw new AppError('CONFIG_ERROR', 500, 'Revlet-managed Google DWD JSON is malformed on the server.');
      }
      clientEmail = String(parsed.client_email || '');
      privateKey = String(parsed.private_key || '').replace(/\\n/g, '\n');
    }

    if (!clientEmail || !privateKey.includes('BEGIN PRIVATE KEY')) {
      throw new AppError('CONFIG_ERROR', 500, 'Google Service Account private key is missing or invalid.');
    }

    // Mint a short-lived JWT assertion for Gmail API readonly scope impersonating adminEmail
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claim = Buffer.from(
      JSON.stringify({
        iss: clientEmail,
        sub: adminEmail,
        scope: GOOGLE_DWD_SCOPE,
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 300,
      })
    ).toString('base64url');
    let signature: string;
    try {
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(`${header}.${claim}`);
      signature = signer.sign(privateKey, 'base64url');
    } catch {
      throw new AppError('CONFIG_ERROR', 500, 'Failed to sign Google DWD JWT assertion with the configured private key.');
    }
    const assertion = `${header}.${claim}.${signature}`;

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });

    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      return {
        success: true as const,
        data: {
          verified: false,
          mode: input.mode,
          clientId,
          scope: GOOGLE_DWD_SCOPE,
          message:
            tokenJson.error === 'unauthorized_client'
              ? 'Domain-Wide Delegation is not authorized yet for this Client ID and scope in Google Admin Console.'
              : `Google OAuth rejected delegation: ${tokenJson.error_description || tokenJson.error || 'Unknown error'}`,
        },
      };
    }

    // Verify profile access via Gmail API
    const profileRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    const profile: any = await profileRes.json().catch(() => ({}));

    return {
      success: true as const,
      data: {
        verified: profileRes.ok,
        mode: input.mode,
        clientId,
        scope: GOOGLE_DWD_SCOPE,
        connectedEmail: profile.emailAddress || adminEmail,
        messagesTotal: typeof profile.messagesTotal === 'number' ? profile.messagesTotal : undefined,
        message: profileRes.ok
          ? `Connected to ${profile.emailAddress || adminEmail} via Domain-Wide Delegation.`
          : 'Token issued, but Gmail API access failed. Ensure Gmail API is enabled.',
      },
    };
  } catch (error) {
    return actionFailure(error, 'Failed to verify Google Domain-Wide Delegation.', 'mail-migration');
  }
}

export async function validateMigrationCsvAction(
  idToken: string,
  orgId: string,
  csvText: string,
  requirePassword = false
) {
  try {
    const { uid, orgData, scope } = await migrationAccess(idToken, orgId, true);
    await assertRate(uid, 'migration_validate_csv', 10, 60);

    const [allowedTargetDomains, usersSnap] = await Promise.all([
      resolveOrgActiveDomains(orgId, orgData, scope),
      adminDb.collection('organizations').doc(orgId).collection('mailUsers').get(),
    ]);

    const existingTargetEmails = new Set<string>(
      usersSnap.docs
        .map((d) => String(d.data()?.primaryEmail || '').toLowerCase())
        .filter(address => allowedTargetDomains.includes(address.split('@')[1]))
    );

    const result = validateMigrationCsv(csvText, {
      allowedTargetDomains,
      existingTargetEmails,
      requirePassword,
    });

    return { success: true as const, data: result };
  } catch (error) {
    return actionFailure(error, 'Failed to validate CSV mapping file.', 'mail-migration');
  }
}

export async function createAndLaunchMigrationBatchAction(
  idToken: string,
  orgId: string,
  rawInput: LaunchMigrationBatchInput,
  stepUpToken?: string | null
) {
  try {
    const { uid, email, orgData, scope } = await migrationAccess(idToken, orgId, true);
    await assertRate(uid, 'migration_launch_batch', 5, 60);
    assertStepUpMfa(uid, stepUpToken);

    const input = LaunchMigrationBatchSchema.parse(rawInput);
    const activeDomains = await resolveOrgActiveDomains(orgId, orgData, scope);
    requireMigrationQueue();
    const archiveMap = new Map<string, { storagePath: string; ext: 'mbox' | 'eml'; targetEmail: string }>();
    if (input.sourceType === 'archive') {
      if (input.mappings.length !== 1) {
        throw new AppError('INVALID_INPUT', 400, 'Archive imports support one target mailbox per batch.');
      }
      const seenArchiveIds = new Set<string>();
      const uuidRx = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      for (const m of input.mappings) {
        if (!m.archiveId || !uuidRx.test(m.archiveId)) {
          throw new AppError('INVALID_INPUT', 400, 'Please upload a valid .mbox or .eml archive file first.');
        }
        if (seenArchiveIds.has(m.archiveId)) {
          throw new AppError('INVALID_INPUT', 400, 'Each archive file can only be assigned to one target mailbox.');
        }
        seenArchiveIds.add(m.archiveId);
        const archSnap = await adminDb
          .collection('organizations')
          .doc(orgId)
          .collection('migrationArchives')
          .doc(m.archiveId)
          .get();
        const ext = archSnap.get('ext') === 'eml' ? 'eml' : 'mbox';
        const expectedPath = `migrations/${orgId}/${m.archiveId}.${ext}`;
        const expireAt = archSnap.get('expireAt')?.toDate?.() as Date | undefined;
        if (
          !archSnap.exists ||
          archSnap.get('orgId') !== orgId ||
          archSnap.get('uploadedByUid') !== uid ||
          archSnap.get('storagePath') !== expectedPath ||
          (expireAt && expireAt.getTime() <= Date.now())
        ) {
          throw new AppError('NOT_FOUND', 404, 'Uploaded archive not found, expired, or unauthorized.');
        }
        if (archSnap.get('claimedByBatchId')) {
          throw new AppError('INVALID_STATE', 409, 'This archive has already been used by another migration.');
        }
        archiveMap.set(m.archiveId, {
          storagePath: expectedPath,
          ext,
          targetEmail: m.targetEmail.toLowerCase().trim(),
        });
      }
    }
    if (input.sourceType === 'imap') {
      if (input.sourceConfig.imapAuthMode === 'master_user'
        ? !input.credentials?.masterPassword || !input.sourceConfig.adminEmail
        : input.mappings.some(m => !m.sourcePassword)) {
        throw new AppError('INVALID_INPUT', 400, 'Missing IMAP credentials.');
      }
      await validateSafeImapHost(input.sourceConfig.host || '', input.sourceConfig.port ?? 993);
    }
    const targets = new Set<string>();
    const sources = new Set<string>();

    // Validate all target domains belong to this account's active domains
    const targetDomainsSet = new Set<string>();
    for (const m of input.mappings) {
      const targetEmail = m.targetEmail.toLowerCase().trim();
      const targetDomain = targetEmail.split('@')[1] || '';
      if (!activeDomains.includes(targetDomain)) {
        throw new AppError(
          'INVALID_TARGET_DOMAIN',
          400,
          `Target domain "${targetDomain}" is not verified/active on this account.`
        );
      }
      const sourceEmail = m.sourceEmail.toLowerCase();
      if (sources.has(sourceEmail)) throw new AppError('INVALID_INPUT', 400, 'Duplicate source mailbox.');
      sources.add(sourceEmail);
      if (targets.has(targetEmail)) throw new AppError('INVALID_INPUT', 400, 'Duplicate target mailbox.');
      targets.add(targetEmail);
      if (['google_workspace', 'google_oauth'].includes(input.sourceType) &&
          input.sourceConfig.googleAuthMode === 'revlet_managed_dwd' &&
          !activeDomains.includes(m.sourceEmail.toLowerCase().split('@')[1])) {
        throw new AppError('ACCESS_DENIED', 403, 'Managed delegation requires a verified source domain.');
      }
      targetDomainsSet.add(targetDomain);
    }

    // Persist only credentials consumed by the selected connector.
    const credentials = input.credentials || {};
    const source = input.sourceType;
    const mode = input.sourceConfig.googleAuthMode;
    if (source === 'microsoft_365' && (!credentials.entraClientSecret || !input.sourceConfig.tenantId)) {
      throw new AppError('INVALID_INPUT', 400, 'Microsoft tenant and client secret are required.');
    }
    if (source === 'google_workspace' || source === 'google_oauth') {
      if (!mode || (mode === 'single_oauth' && (!credentials.oauthRefreshToken || input.mappings.length !== 1)) ||
          (mode === 'byo_service_account' && !credentials.serviceAccountJson)) {
        throw new AppError('INVALID_INPUT', 400, 'Google credentials do not match the selected mode.');
      }
    }
    const perUserPasswords = Object.fromEntries(input.mappings.map(m => [m.sourceEmail.toLowerCase(), m.sourcePassword]));
    const encryptedEnvelope = encryptToken(JSON.stringify({
      masterPassword: source === 'imap' && input.sourceConfig.imapAuthMode === 'master_user' ? credentials.masterPassword : undefined,
      perUserPasswords: source === 'imap' && input.sourceConfig.imapAuthMode !== 'master_user' ? perUserPasswords : undefined,
      serviceAccountJson: source.startsWith('google_') && mode === 'byo_service_account' ? credentials.serviceAccountJson : undefined,
      oauthRefreshToken: source.startsWith('google_') && mode === 'single_oauth' ? credentials.oauthRefreshToken : undefined,
      entraClientSecret: source === 'microsoft_365' ? credentials.entraClientSecret : undefined,
    }));
    if (Buffer.byteLength(encryptedEnvelope.ciphertext) > 1_000_000) {
      throw new AppError('INVALID_INPUT', 400, 'Credential payload too large. Split this migration into smaller batches.');
    }

    // Resolve existing mailUsers map
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const existingSnap = await orgRef.collection('mailUsers').get();
    const emailToUserId = new Map<string, string>();
    for (const doc of existingSnap.docs) {
      const pe = String(doc.data()?.primaryEmail || '').toLowerCase().trim();
      if (pe && doc.data()?.status === 'active') {
        emailToUserId.set(pe, doc.id);
      }
    }

    for (const target of targets) {
      if (emailToUserId.has(target)) continue;
      const [prefix, domain] = target.split('@');
      if (!input.options.autoCreateMailboxes || domain !== orgData.domain?.toLowerCase()) {
        throw new AppError('INVALID_TARGET', 400, 'Create the missing target mailbox before launching.');
      }
      const result = await createMailUser(idToken, orgId, {
        emailPrefix: prefix, firstName: prefix, lastName: '',
        password: crypto.randomBytes(24).toString('base64url') + 'Aa1!',
      });
      if (!result.success || !result.data || result.data.primaryEmail !== target) {
        throw new AppError('INVALID_TARGET', 409, 'Could not provision target mailbox.');
      }
      emailToUserId.set(target, result.data.id);
    }

    const nowIso = new Date().toISOString();
    const planSpec = REVLET_MAIL_PLANS[resolveOrgPlanTier(orgData)];
    if (!planSpec.migrationEnabled) {
      throw new AppError(
        'PLAN_UPGRADE_REQUIRED',
        403,
        'Email migration is included on Standard and Pro plans. Upgrade your plan to migrate mailboxes.'
      );
    }
    const batchRef = orgRef.collection('migrationBatches').doc();
    const batchId = batchRef.id;

    const batchDoc: Omit<MigrationBatchRecord, 'id'> = {
      name: sanitizeHeaderString(input.name),
      sourceType: input.sourceType,
      status: 'queued',
      waveName: input.waveName || 'Wave 1',
      targetDomains: Array.from(targetDomainsSet),
      sourceConfig: {
        ...(input.sourceConfig.host ? { host: sanitizeHeaderString(input.sourceConfig.host) } : {}),
        ...(input.sourceConfig.port ? { port: input.sourceConfig.port } : {}),
        ...(input.sourceConfig.tlsMode ? { tlsMode: input.sourceConfig.tlsMode } : {}),
        ...(input.sourceConfig.tenantId ? { tenantId: sanitizeHeaderString(input.sourceConfig.tenantId) } : {}),
        ...(input.sourceConfig.adminEmail ? { adminEmail: sanitizeHeaderString(input.sourceConfig.adminEmail) } : {}),
        ...(input.sourceConfig.providerPreset ? { providerPreset: input.sourceConfig.providerPreset } : {}),
        ...(input.sourceConfig.googleAuthMode ? { googleAuthMode: input.sourceConfig.googleAuthMode } : {}),
        ...(input.sourceConfig.imapAuthMode ? { imapAuthMode: input.sourceConfig.imapAuthMode } : {}),
      },
      options: {
        dateRangeStart: input.options.dateRangeStart,
        dateRangeEnd: input.options.dateRangeEnd,
        excludeSpam: input.options.excludeSpam,
        excludeTrash: input.options.excludeTrash,
        excludeFolders: input.options.excludeFolders,
        autoCreateMailboxes: input.options.autoCreateMailboxes,
        maxConcurrentMailboxes: input.options.maxConcurrentMailboxes,
        scheduleWindowUtc: input.options.scheduleWindowUtc ?? null,
      },
      stats: {
        totalMailboxes: input.mappings.length,
        completedMailboxes: 0,
        failedMailboxes: 0,
        estimatedMessages: 0,
        migratedMessages: 0,
        skippedDuplicates: 0,
        failedMessages: 0,
        migratedBytes: 0,
        throughputMsgsPerMin: 0,
      },
      cutover: {
        mxVerifiedAt: null,
        lastDeltaSyncAt: null,
        deltaSyncCount: 0,
        credentialsPurgedAt: null,
      },
      createdByUid: uid,
      createdByEmail: email || '',
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };

    await batchRef.create({ ...batchDoc, status: 'preflight' });

    const jobsToEnqueue: MigrationQueueJob[] = [];
    try {
      // Create mailbox task documents in chunks of 400 (Firestore batch limit is 500)
      for (let i = 0; i < input.mappings.length; i += 400) {
        const chunk = input.mappings.slice(i, i + 400);
        const writeBatch = adminDb.batch();
        for (const m of chunk) {
          const sourceEmail = m.sourceEmail.toLowerCase().trim();
          const targetEmail = m.targetEmail.toLowerCase().trim();
          const targetDomain = targetEmail.split('@')[1] || '';
          const taskRef = batchRef.collection('mailboxes').doc();
          const archInfo = m.archiveId ? archiveMap.get(m.archiveId) : undefined;
          const taskDoc: Omit<MigrationMailboxTask, 'id'> = {
            batchId,
            sourceEmail,
            targetEmail,
            targetDomain,
            targetUserId: emailToUserId.get(targetEmail) || null,
            wave: m.wave || 'Wave 1',
            ...(archInfo ? { archiveStoragePath: archInfo.storagePath, archiveExt: archInfo.ext } : {}),
            status: 'queued',
            progress: {
              totalFolders: 0,
              completedFolders: 0,
              currentFolder: null,
              estimatedMessages: 0,
              migratedMessages: 0,
              skippedDuplicates: 0,
              failedMessages: 0,
              migratedBytes: 0,
              percent: 0,
            },
            watermark: {},
            enqueuedAt: nowIso,
            lastError: null,
            workerLeaseId: null,
            workerHeartbeatAt: null,
            startedAt: null,
            lastSyncedAt: null,
            completedAt: null,
          };
          writeBatch.set(taskRef, taskDoc);
          jobsToEnqueue.push({
            type: 'SYNC_MAILBOX',
            orgId,
            batchId,
            taskId: taskRef.id,
            enqueuedAt: nowIso,
          });
        }
        await writeBatch.commit();
      }

      await adminDb.runTransaction(async tx => {
        const batch = await tx.get(batchRef);
        if (batch.get('status') !== 'preflight') throw new AppError('INVALID_STATE', 409, 'Launch cancelled.');
        const archRefs = Array.from(archiveMap.entries()).map(([archId, info]) => ({
          archId,
          info,
          ref: orgRef.collection('migrationArchives').doc(archId),
        }));
        const archDocs = await Promise.all(archRefs.map((item) => tx.get(item.ref)));
        for (const archDoc of archDocs) {
          if (!archDoc.exists || archDoc.get('claimedByBatchId')) {
            throw new AppError('INVALID_STATE', 409, 'Archive is unavailable or already claimed.');
          }
        }
        for (const item of archRefs) {
          tx.update(item.ref, { claimedByBatchId: batchId, claimedTargetEmail: item.info.targetEmail, claimedAt: nowIso });
        }
        tx.create(orgRef.collection('secrets').doc(`migration_${batchId}`), {
          ciphertext: encryptedEnvelope.ciphertext, iv: encryptedEnvelope.iv, tag: encryptedEnvelope.tag,
          keyVersion: encryptedEnvelope.keyVersion, batchId, createdByUid: uid, createdAt: nowIso, updatedAt: nowIso,
        });
        tx.update(batchRef, { status: 'queued' });
      });
    } catch (setupErr) {
      await batchRef.update({ status: 'cancelled', updatedAt: new Date().toISOString() }).catch(() => {});
      throw setupErr;
    }
    const queueResult = await enqueueMigrationJobs(jobsToEnqueue).catch(async () => {
      await adminDb.runTransaction(async tx => {
        const current = await tx.get(batchRef);
        if (['queued', 'running'].includes(current.get('status'))) tx.update(batchRef, { status: 'paused' });
      });
      throw new AppError('QUEUE_ERROR', 503, 'Queue interrupted. Resume this batch from the migration dashboard.');
    });

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'migration.batch.created',
      target: batchId,
      metadata: {
        name: batchDoc.name,
        sourceType: batchDoc.sourceType,
        totalMailboxes: batchDoc.stats.totalMailboxes,
        queueTransport: queueResult.transport,
      },
    });

    return {
      success: true as const,
      data: {
        batchId,
        queueTransport: queueResult.transport,
      },
    };
  } catch (error) {
    return actionFailure(error, 'Failed to launch mail migration batch.', 'mail-migration');
  }
}

export async function controlMigrationBatchAction(
  idToken: string,
  orgId: string,
  batchId: string,
  action: 'pause' | 'resume' | 'cancel' | 'retry_failed' | 'delta_sync' | 'complete_and_purge',
  stepUpToken?: string | null
) {
  try {
    const { uid, email } = await migrationAccess(idToken, orgId, true, batchId);
    if (!['pause', 'resume', 'cancel', 'retry_failed', 'delta_sync', 'complete_and_purge'].includes(action)) {
      throw new AppError('INVALID_INPUT', 400, 'Unsupported migration action.');
    }
    await assertRate(uid, 'migration_control_batch', 10, 60);

    if (action === 'complete_and_purge' || action === 'cancel') {
      assertStepUpMfa(uid, stepUpToken);
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const batchRef = orgRef.collection('migrationBatches').doc(batchId);
    const batchSnap = await batchRef.get();
    if (!batchSnap.exists) {
      throw new AppError('NOT_FOUND', 404, 'Migration batch not found.');
    }

    const nowIso = new Date().toISOString();
    const mailboxesSnap = await batchRef.collection('mailboxes').get();

    if (action === 'pause') {
      if (!['running', 'queued', 'delta_running'].includes(batchSnap.get('status'))) {
        throw new AppError('INVALID_STATE', 409, 'Only active migrations can be paused.');
      }
      await batchRef.update({ status: 'paused', updatedAt: nowIso }, { lastUpdateTime: batchSnap.updateTime! });
    } else if (['resume', 'retry_failed', 'delta_sync'].includes(action)) {
      const delta = action === 'delta_sync';
      if (delta && batchSnap.get('sourceType') === 'archive') {
        throw new AppError('INVALID_STATE', 409, 'Delta sync is not supported for archive imports.');
      }
      const expected = delta ? 'synced_awaiting_cutover' : action === 'resume' ? 'paused' : 'completed_with_errors';
      if (batchSnap.get('status') !== expected) throw new AppError('INVALID_STATE', 409, 'Batch state changed.');
      requireMigrationQueue();
      const jobs: MigrationQueueJob[] = [];
      const taskUpdates: Array<{
        ref: FirebaseFirestore.DocumentReference;
        isDelta: boolean;
        version: FirebaseFirestore.Timestamp;
        prevEnqueuedAt: string | null;
        prevStatus: string;
        prevWorkerLeaseId: string | null;
        prevLastError: string | null;
      }> = [];
      for (const doc of mailboxesSnap.docs) {
        const status = String(doc.get('status') || '');
        if (action === 'resume' && doc.get('pausedByOperator') === true) continue;
        if (!delta && (action === 'retry_failed' ? status !== 'failed' : ['failed', 'synced'].includes(status))) continue;
        const isDelta = delta || status === 'delta_syncing';
        taskUpdates.push({
          ref: doc.ref,
          isDelta,
          version: doc.updateTime,
          prevEnqueuedAt: doc.get('enqueuedAt') ?? null,
          prevStatus: status,
          prevWorkerLeaseId: (doc.get('workerLeaseId') as string | null) ?? null,
          prevLastError: (doc.get('lastError') as string | null) ?? null,
        });
        jobs.push({ type: isDelta ? 'DELTA_SYNC_MAILBOX' : 'SYNC_MAILBOX', orgId, batchId, taskId: doc.id, enqueuedAt: nowIso });
      }
      if (taskUpdates.length === 0) {
        throw new AppError('INVALID_STATE', 409, 'No eligible mailboxes to run.');
      }

      // Snapshot prior batch fields so we can roll back cleanly on partial write or queue failure
      const prevBatchSnapshot = {
        status: batchSnap.get('status'),
        stats: batchSnap.get('stats'),
        cutover: batchSnap.get('cutover'),
      };

      let batchVersion = batchSnap.updateTime!;
      const rollbackState = async (committedCount: number) => {
        const rollbackTasks = taskUpdates.slice(0, committedCount);
        const firstChunk = rollbackTasks.slice(0, 399);
        const rbFirst = adminDb.batch();
        rbFirst.update(batchRef, {
          status: prevBatchSnapshot.status,
          stats: prevBatchSnapshot.stats,
          cutover: prevBatchSnapshot.cutover ?? FieldValue.delete(),
          updatedAt: new Date().toISOString(),
        }, { lastUpdateTime: batchVersion });
        for (const u of firstChunk) {
          rbFirst.update(u.ref, {
            enqueuedAt: u.prevEnqueuedAt, status: u.prevStatus,
            workerLeaseId: u.prevWorkerLeaseId,
            lastError: u.prevLastError,
          }, { lastUpdateTime: u.version });
        }
        for (let i = 399; i < rollbackTasks.length; i += 400) {
          const rbChunk = adminDb.batch();
          for (const u of rollbackTasks.slice(i, i + 400)) {
            rbChunk.update(u.ref, {
              enqueuedAt: u.prevEnqueuedAt, status: u.prevStatus,
              workerLeaseId: u.prevWorkerLeaseId,
              lastError: u.prevLastError,
            }, { lastUpdateTime: u.version });
          }
          await rbChunk.commit();
        }
        // Restore the batch status only after all remaining tasks are back.
        await rbFirst.commit();
      };

      // Commit batch + task transitions in <= 400-op chunks before Redis enqueue so workers always see runnable state
      let committedTasks = 0;
      try {
        const firstChunk = taskUpdates.slice(0, 399);
        const firstBatch = adminDb.batch();
        firstBatch.update(batchRef, {
          status: delta ? 'delta_running' : 'running', updatedAt: nowIso,
          ...(delta ? { 'cutover.lastDeltaSyncAt': nowIso, 'cutover.deltaSyncCount': FieldValue.increment(1),
            'stats.completedMailboxes': 0 } : {}),
          ...(action === 'retry_failed' || delta ? { 'stats.failedMailboxes': 0 } : {}),
        }, { lastUpdateTime: batchSnap.updateTime! });
        for (const u of firstChunk) {
          firstBatch.update(u.ref, { enqueuedAt: nowIso, status: u.isDelta ? 'delta_syncing' : 'queued', workerLeaseId: null, lastError: null }, { lastUpdateTime: u.version });
        }
        const [batchWrite, ...taskWrites] = await firstBatch.commit();
        batchVersion = batchWrite.writeTime;
        firstChunk.forEach((task, index) => { task.version = taskWrites[index].writeTime; });
        committedTasks = firstChunk.length;

        for (let i = 399; i < taskUpdates.length; i += 400) {
          const chunk = taskUpdates.slice(i, i + 400);
          const nextBatch = adminDb.batch();
          for (const u of chunk) {
            nextBatch.update(u.ref, { enqueuedAt: nowIso, status: u.isDelta ? 'delta_syncing' : 'queued', workerLeaseId: null, lastError: null }, { lastUpdateTime: u.version });
          }
          const writes = await nextBatch.commit();
          chunk.forEach((task, index) => { task.version = writes[index].writeTime; });
          committedTasks += chunk.length;
        }
      } catch (commitErr) {
        if (committedTasks > 0) {
          await rollbackState(committedTasks);
        }
        throw commitErr;
      }

      await enqueueMigrationJobs(jobs).catch(async () => {
        await rollbackState(taskUpdates.length);
        throw new AppError('QUEUE_ERROR', 503, 'Queue unavailable. Batch state was rolled back; please try again.');
      });
    } else if (action === 'cancel' || action === 'complete_and_purge') {
      // Zeroize source credentials & uploaded archives immediately
      if (action === 'complete_and_purge' && (batchSnap.get('status') !== 'synced_awaiting_cutover' ||
          mailboxesSnap.empty || mailboxesSnap.docs.some(d => d.get('status') !== 'synced' || d.get('progress.failedMessages') > 0))) {
        throw new AppError('INVALID_STATE', 409, 'All mailboxes must finish successfully first.');
      }
      const archiveDocs = await orgRef.collection('migrationArchives').where('claimedByBatchId', '==', batchId).get();
      const purge = adminDb.batch();
      const secretDocs = await orgRef.collection('secrets').where('batchId', '==', batchId).get();
      for (const sd of secretDocs.docs) purge.delete(sd.ref);
      purge.delete(orgRef.collection('secrets').doc(`migration_${batchId}`));
      purge.update(batchRef, {
        status: action === 'cancel' ? 'cancelled' : 'completed',
        completedAt: nowIso,
        'cutover.credentialsPurgedAt': nowIso,
        updatedAt: nowIso,
      }, { lastUpdateTime: batchSnap.updateTime! });
      await purge.commit();

      if (!archiveDocs.empty) {
        const bucketName =
          process.env.FIREBASE_STORAGE_BUCKET ||
          process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
          `${process.env.FIREBASE_PROJECT_ID || 'revlet'}.firebasestorage.app`;
        const bucket = getStorage().bucket(bucketName);
        for (const ad of archiveDocs.docs) {
          const deleted = await bucket
            .file(String(ad.get('storagePath')))
            .delete({ ignoreNotFound: true })
            .then(() => true)
            .catch(() => false);
          if (deleted) {
            await ad.ref.delete().catch(() => {});
          } else {
            await ad.ref.update({ purgePending: true }).catch(() => {});
          }
        }
      }
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: `migration.batch.${action}`,
      target: batchId,
    });

    return { success: true as const };
  } catch (error) {
    return actionFailure(error, `Failed to ${action} migration batch.`, 'mail-migration');
  }
}

export async function controlMigrationMailboxAction(
  idToken: string,
  orgId: string,
  batchId: string,
  taskId: string,
  action: 'pause' | 'resume' | 'retry_failed' | 'delta_sync'
) {
  try {
    const { uid, email } = await migrationAccess(idToken, orgId, true, batchId);
    if (!validDocumentId(taskId)) throw new AppError('INVALID_INPUT', 400, 'Invalid task ID.');
    await assertRate(uid, 'migration_control_mailbox', 20, 60);

    const taskRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('migrationBatches')
      .doc(batchId)
      .collection('mailboxes')
      .doc(taskId);

    const batchRef = taskRef.parent.parent!;
    const nowIso = new Date().toISOString();
    if (action !== 'pause') {
      requireMigrationQueue();
    }

    const prevState = await adminDb.runTransaction(async tx => {
      const [batch, task] = await tx.getAll(batchRef, taskRef);
      if (!batch.exists || !task.exists) {
        throw new AppError('NOT_FOUND', 404, 'Migration mailbox task not found.');
      }
      if (action === 'delta_sync' && batch.get('sourceType') === 'archive') {
        throw new AppError('INVALID_STATE', 409, 'Delta sync is not supported for archive imports.');
      }
      const status = String(task.get('status') || '');
      const valid = (action === 'pause' && ['queued', 'syncing', 'delta_syncing'].includes(status)) ||
        (action === 'resume' && status === 'paused') || (action === 'retry_failed' && status === 'failed') ||
        (action === 'delta_sync' && status === 'synced');
      if (!valid || !['running', 'queued', 'delta_running', 'synced_awaiting_cutover', 'completed_with_errors'].includes(batch.get('status'))) {
        throw new AppError('INVALID_STATE', 409, 'Invalid mailbox transition.');
      }

      const snapshot = {
        enqueuedAt: task.get('enqueuedAt') ?? null,
        taskStatus: status,
        pausedByOperator: Boolean(task.get('pausedByOperator')),
        workerLeaseId: (task.get('workerLeaseId') as string | null) ?? null,
        lastError: (task.get('lastError') as string | null) ?? null,
        batchStatus: String(batch.get('status') || ''),
      };

      tx.update(taskRef, {
        status: action === 'pause' ? 'paused' : action === 'delta_sync' ? 'delta_syncing' : 'queued',
        enqueuedAt: action === 'pause' ? null : nowIso,
        pausedByOperator: action === 'pause',
        workerLeaseId: null,
        lastError: null,
      });

      const batchUpdates: Record<string, string | FieldValue> = { updatedAt: nowIso };
      if (action === 'delta_sync') {
        batchUpdates.status = 'delta_running';
      } else if (action === 'resume' || action === 'retry_failed') {
        batchUpdates.status = 'running';
      }
      if (status === 'failed') {
        batchUpdates['stats.failedMailboxes'] = FieldValue.increment(-1);
      }
      if (status === 'synced') {
        batchUpdates['stats.completedMailboxes'] = FieldValue.increment(-1);
      }
      tx.update(batchRef, batchUpdates);

      return snapshot;
    });

    if (action !== 'pause') {
      try {
        await enqueueMigrationJobs([{ type: action === 'delta_sync' ? 'DELTA_SYNC_MAILBOX' : 'SYNC_MAILBOX',
          orgId, batchId, taskId, enqueuedAt: nowIso }]);
      } catch {
        const rb = adminDb.batch();
        rb.update(taskRef, {
          enqueuedAt: prevState.enqueuedAt,
          status: prevState.taskStatus,
          pausedByOperator: prevState.pausedByOperator,
          workerLeaseId: prevState.workerLeaseId,
          lastError: prevState.lastError,
        });
        const batchRollback: Record<string, string | FieldValue> = {
          status: prevState.batchStatus,
          updatedAt: new Date().toISOString(),
        };
        if (prevState.taskStatus === 'failed') {
          batchRollback['stats.failedMailboxes'] = FieldValue.increment(1);
        }
        if (prevState.taskStatus === 'synced') {
          batchRollback['stats.completedMailboxes'] = FieldValue.increment(1);
        }
        rb.update(batchRef, batchRollback);
        await rb.commit().catch(() => {});
        throw new AppError('QUEUE_ERROR', 503, 'Queue unavailable. Mailbox state was rolled back; please try again.');
      }
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: `migration.mailbox.${action}`,
      target: `${batchId}/${taskId}`,
    });

    return { success: true as const };
  } catch (error) {
    return actionFailure(error, 'Failed to update mailbox migration task.', 'mail-migration');
  }
}

export async function checkCutoverMxStatusAction(idToken: string, orgId: string, batchId: string) {
  try {
    const access = await migrationAccess(idToken, orgId, true, batchId);
    await assertRate(access.uid, 'migration_check_mx', 10, 60);
    const batchRef = adminDb.collection('organizations').doc(orgId).collection('migrationBatches').doc(batchId);
    const batchSnap = await batchRef.get();
    if (!batchSnap.exists) {
      throw new AppError('NOT_FOUND', 404, 'Migration batch not found.');
    }
    const targetDomains: string[] = Array.isArray(batchSnap.data()?.targetDomains)
      ? batchSnap.data()?.targetDomains
      : [];

    const results = await Promise.all(
      targetDomains.map(async (domain) => {
        const records = await dns.resolveMx(domain).catch(() => []);
        const hosts = records.map((r) => r.exchange.toLowerCase().replace(/\.$/, ''));
        const pointsToRevlet =
          hosts.length > 0 &&
          hosts.every((h) => h === MAIL_MX_HOST || h.endsWith(`.${MAIL_MX_HOST}`));
        return { domain, pointsToRevlet, mxRecords: hosts };
      })
    );

    const allVerified = results.length > 0 && results.every((r) => r.pointsToRevlet);
    await batchRef.update({
      'cutover.mxVerifiedAt': allVerified ? new Date().toISOString() : null,
    });

    return { success: true as const, data: { allVerified, expectedMx: MAIL_MX_HOST, domains: results } };
  } catch (error) {
    return actionFailure(error, 'Failed to check MX cutover status.', 'mail-migration');
  }
}

export async function exportMigrationErrorsCsvAction(idToken: string, orgId: string, batchId: string) {
  try {
    const { uid } = await migrationAccess(idToken, orgId, false, batchId);
    await assertRate(uid, 'migration_export_errors', 5, 60);

    const errSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('migrationBatches')
      .doc(batchId)
      .collection('errors')
      .orderBy('createdAt', 'desc')
      .limit(5000)
      .get();

    const csvEscape = (v: unknown) => `"${String(v ?? '').replace(/^(?=\s*[=+@-]|[\t\r\n])/, "'").replace(/"/g, '""')}"`;
    const header = 'source_email,folder,message_id,received_at,error_code,error_message,retryable';
    const rows = errSnap.docs.map((d) => {
      const e = d.data();
      return [
        csvEscape(e.sourceEmail),
        csvEscape(e.folder),
        csvEscape(e.sourceMessageId),
        csvEscape(e.receivedAt),
        csvEscape(e.errorCode),
        csvEscape(e.errorMessage),
        csvEscape(e.retryable ? 'true' : 'false'),
      ].join(',');
    });

    return { success: true as const, data: { csv: [header, ...rows].join('\n'), count: rows.length } };
  } catch (error) {
    return actionFailure(error, 'Failed to export migration error report.', 'mail-migration');
  }
}

export async function generateMigrationCertificateAction(idToken: string, orgId: string, batchId: string) {
  try {
    const { uid, email } = await migrationAccess(idToken, orgId, false, batchId);
    await assertRate(uid, 'migration_certificate', 10, 60);
    const batchSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('migrationBatches')
      .doc(batchId)
      .get();

    if (!batchSnap.exists) {
      throw new AppError('NOT_FOUND', 404, 'Migration batch not found.');
    }

    const b = batchSnap.data() as MigrationBatchRecord;
    if (b.status !== 'completed' || !b.completedAt || !b.cutover?.credentialsPurgedAt) {
      throw new AppError('INVALID_STATE', 409, 'Completion and credential purge are required.');
    }
    const payload = {
      certificateId: `cert_${batchId}_${Date.now()}`,
      orgId,
      batchId,
      batchName: b.name,
      sourceType: b.sourceType,
      targetDomains: b.targetDomains,
      totalMailboxes: b.stats.totalMailboxes,
      completedMailboxes: b.stats.completedMailboxes,
      migratedMessages: b.stats.migratedMessages,
      skippedDuplicates: b.stats.skippedDuplicates,
      failedMessages: b.stats.failedMessages,
      migratedBytes: b.stats.migratedBytes,
      startedAt: b.createdAt,
      completedAt: b.completedAt,
      credentialsPurgedAt: b.cutover.credentialsPurgedAt,
      issuedByUid: uid,
      issuedByEmail: email || '',
    };

    const hmacKey = (process.env.MIGRATION_CERTIFICATE_SECRET || '').trim();
    if (hmacKey.length < 32) throw new AppError('CONFIGURATION', 503, 'Certificate signing unavailable.');
    const signatureHmac = crypto
      .createHmac('sha256', hmacKey)
      .update(JSON.stringify(payload))
      .digest('hex');

    const certificate: MigrationCompletionCertificate = { ...payload, signatureHmac };
    return { success: true as const, data: certificate };
  } catch (error) {
    return actionFailure(error, 'Failed to generate migration completion certificate.', 'mail-migration');
  }
}
