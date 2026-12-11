'use server';

import { isSharedInboxAccess } from '@/lib/email/shared-inbox-access';
import { activeAccountDomains, emailDomain, validateAccountAliases } from '@/lib/email/account-domains';

import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { enqueueDeviceSync, processDeviceSync } from '@/lib/mail-app-passwords';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { assertAccountDomainScope, verifyUserAccountAccess, verifyUserOrgAccess, assertStepUpMfa, hasOrgPermission } from './auth-helper';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import {
  assertActiveMailDomainBinding,
  isEmailAddressTakenInOrg,
  reserveMailRoutingChange,
  logMailAuditEvent,
  syncStalwartSharedMailboxPrincipal,
  deleteStalwartSharedMailboxPrincipal,
  findStalwartAccountByEmail,
  findStalwartAccountById,
  callStalwartJmap,
} from '@/lib/mail-internal';
import { validateAndSanitizeInput } from '@/lib/security/sanitize';
import {
  COMPLIANCE_ADMIN_PERMISSION,
  SECURITY_ADMIN_PERMISSION,
} from '@/lib/team-permissions';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';

async function assertPaidCompliancePlan(orgId: string): Promise<void> {
  const orgSnap = await adminDb.collection('organizations').doc(orgId).get();
  if (!orgSnap.exists || resolveOrgPlanTier(orgSnap.data()) !== 'pro') {
    throw new Error('SIEM audit logs and Legal & Compliance tools require the Paid plan ($29/mo).');
  }
}

export interface LegalHoldRecord {
  id: string;
  matterName: string;
  custodianEmails: string[];
  holdAllMailboxes: boolean;
  reason: string;
  status: 'active' | 'released';
  createdBy: string;
  createdAt: string;
  releasedBy?: string | null;
  releasedAt?: string | null;
}

export interface DlpRuleRecord {
  id: string;
  name: string;
  patternType: 'ssn' | 'credit_card' | 'api_key' | 'keyword' | 'regex';
  patternValue: string;
  action: 'quarantine' | 'block' | 'warn_audit';
  enabled: boolean;
  createdAt: string;
}

export interface TransportRuleRecord {
  id: string;
  name: string;
  ruleType: 'append_disclaimer' | 'moderate_external' | 'sandbox_urls' | 'block_attachment_ext';
  configValue: string;
  enabled: boolean;
  createdAt: string;
}

const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const ALLOWED_DLP_PATTERN_TYPES = new Set<DlpRuleRecord['patternType']>([
  'ssn',
  'credit_card',
  'api_key',
  'keyword',
  'regex',
]);
const ALLOWED_DLP_ACTIONS = new Set<DlpRuleRecord['action']>([
  'quarantine',
  'block',
  'warn_audit',
]);
const ALLOWED_TRANSPORT_RULE_TYPES = new Set<TransportRuleRecord['ruleType']>([
  'append_disclaimer',
  'moderate_external',
  'sandbox_urls',
  'block_attachment_ext',
]);

function assertSafeDocId(id: string, label: string): string {
  const clean = String(id || '').trim();
  if (!clean || !SAFE_DOC_ID_RE.test(clean)) {
    throw new Error(`Invalid ${label} identifier.`);
  }
  return clean;
}

function validateSafeRegex(pattern: string): void {
  if (pattern.length > 256) {
    throw new Error('Regex pattern must be 256 characters or fewer.');
  }
  // Reject nested quantifiers / catastrophic backtracking constructs (ReDoS).
  if (/(\([^)]*[+*][^)]*\))[+*{]|\(\?[^)]*[+*][^)]*\)[+*{]|(\.\*){2,}|(\.\+){2,}/.test(pattern)) {
    throw new Error('Regex pattern contains unsafe nested quantifiers that could cause catastrophic backtracking.');
  }
  try {
    new RegExp(pattern, 'i');
  } catch (err: any) {
    throw new Error(`Invalid regular expression: ${err?.message || 'syntax error'}`);
  }
}

function validateSharedMailboxLocalPart(raw: string): string {
  const clean = String(raw || '').trim().toLowerCase().replace(/@.*$/, '');
  if (!clean || clean.length > 64) {
    throw new Error('Shared mailbox local part must be 1–64 characters.');
  }
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(clean) || clean.includes('..')) {
    throw new Error('Shared mailbox local part must start/end with a letter or digit and cannot contain consecutive dots.');
  }
  return clean;
}

export interface QuarantineItemRecord {
  id: string;
  sender: string;
  recipients: string[];
  subject: string;
  snippet: string;
  reason: 'SPAM' | 'DLP' | 'PHISHING' | 'ATTACHMENT_POLICY';
  matchedRule: string;
  score: number;
  status: 'quarantined' | 'release_pending' | 'release_failed' | 'released' | 'deleted';
  receivedAt: string;
}

export interface SharedMailboxDelegate {
  email: string;
  accessLevel: 'FULL_ACCESS' | 'SEND_AS' | 'READ_ONLY';
}

export interface SharedMailboxRecord {
  id: string;
  displayName: string;
  email: string;
  aliases?: string[];
  delegates: SharedMailboxDelegate[];
  createdAt: string;
}

export interface AuditLogRecord {
  id: string;
  actorUid: string;
  actorEmail: string | null;
  action: string;
  target: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export async function getGovernanceOverview(idToken: string, orgId: string) {
  try {
    // Restrict sensitive governance data to authorized administrative roles and
    // scope each dataset to the caller's specific capability.
    const auth = await verifyUserAccountAccess(idToken, orgId, [
      'Email: Admin',
      'SharedInboxes: Read',
      'SharedInboxes: Write',
      SECURITY_ADMIN_PERMISSION,
      COMPLIANCE_ADMIN_PERMISSION,
    ], { scopedDirectoryRead: true });

    // Rate limit: 10 governance reads per minute per UID
    const govRl = await enforceRateLimit({ key: `governance:${auth.uid}`, limit: 10, windowSec: 60, bucket: 'governance' });
    if (!govRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${govRl.retryAfterSec} seconds.` };
    }

    const accountWide = auth.domainScope.mode === 'all';
    const inScope = (address: string) => accountWide || auth.domainScope.domains.includes(emailDomain(address));
    const canEmailAdmin = accountWide && hasOrgPermission(auth.permissions, 'Email: Admin');
    const canManageShared = hasOrgPermission(auth.permissions, ['Email: Admin', 'SharedInboxes: Write']);
    const canReadShared = canManageShared || hasOrgPermission(auth.permissions, 'SharedInboxes: Read');
    const canSecurityAdmin = accountWide && hasOrgPermission(auth.permissions, SECURITY_ADMIN_PERMISSION);
    const canComplianceAdmin = accountWide && hasOrgPermission(auth.permissions, COMPLIANCE_ADMIN_PERMISSION);

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();
    const planTier = resolveOrgPlanTier(orgSnap.data());
    const isPaidPlan = planTier === 'pro';

    // Audit governance data access — non-blocking, throttled to once per actor per 10 min (Paid plan only)
    if (isPaidPlan) {
      void (async () => {
        try {
          const throttleRef = adminDb
            .collection('system')
            .doc('governanceAuditThrottle')
            .collection(`${orgId}:${auth.uid}`)
            .doc('overview');
          const throttleSnap = await throttleRef.get();
          const nowMs = Date.now();
          const lastAt = Number(throttleSnap.data()?.lastAt || 0);
          if (nowMs - lastAt < 10 * 60 * 1000) return; // throttle: once per 10 min per actor
          await throttleRef.set({ lastAt: nowMs }, { merge: true });
          await logMailAuditEvent({
            orgId,
            actorUid: auth.uid,
            actorEmail: auth.email,
            action: 'GOVERNANCE_DATA_ACCESSED',
            target: 'overview',
            metadata: {
              capabilities: { canEmailAdmin, canSecurityAdmin, canComplianceAdmin },
            },
          });
        } catch {
          // audit failure must not block governance reads
        }
      })();
    }

    const [holdsSnap, dlpSnap, transportSnap, quarSnap, sharedSnap, auditSnap, usersSnap] = await Promise.all([
      isPaidPlan && canComplianceAdmin
        ? orgRef.collection('mailLegalHolds').orderBy('createdAt', 'desc').get()
        : Promise.resolve(null),
      isPaidPlan && (canSecurityAdmin || canComplianceAdmin)
        ? orgRef.collection('mailDlpRules').orderBy('createdAt', 'desc').get()
        : Promise.resolve(null),
      canEmailAdmin || canSecurityAdmin || canComplianceAdmin
        ? orgRef.collection('mailTransportRules').orderBy('createdAt', 'desc').get()
        : Promise.resolve(null),
      canEmailAdmin || canSecurityAdmin
        ? orgRef.collection('mailQuarantine').orderBy('receivedAt', 'desc').limit(100).get()
        : Promise.resolve(null),
      canReadShared
        ? orgRef.collection('mailSharedMailboxes').orderBy('createdAt', 'desc').get()
        : Promise.resolve(null),
      isPaidPlan && (canSecurityAdmin || canComplianceAdmin)
        ? orgRef.collection('mailAuditLogs').orderBy('createdAt', 'desc').limit(150).get()
        : Promise.resolve(null),
      canManageShared
        ? orgRef.collection('mailUsers').get()
        : Promise.resolve(null),
    ]);

    const domainUsers = (usersSnap?.docs || [])
      .map((d) => {
        const u = d.data() || {};
        const email = String(u.primaryEmail || u.email || '').trim().toLowerCase();
        const displayName = String(
          u.displayName || `${u.firstName || ''} ${u.lastName || ''}`.trim() || email.split('@')[0]
        ).trim();
        return {
          email,
          displayName,
          status: String(u.status || 'active'),
        };
      })
      .filter((u) => u.email && u.status === 'active' && inScope(u.email))
      .map(({ email, displayName }) => ({ email, displayName }))
      .sort((a, b) => a.email.localeCompare(b.email));

    const legalHolds: LegalHoldRecord[] = (holdsSnap?.docs || []).map((d) => {
      const v = d.data() || {};
      return {
        id: d.id,
        matterName: String(v.matterName || ''),
        custodianEmails: Array.isArray(v.custodianEmails) ? v.custodianEmails : [],
        holdAllMailboxes: Boolean(v.holdAllMailboxes),
        reason: String(v.reason || ''),
        status: v.status === 'released' ? 'released' : 'active',
        createdBy: String(v.createdBy || ''),
        createdAt: String(v.createdAt || ''),
        releasedBy: v.releasedBy ?? null,
        releasedAt: v.releasedAt ?? null,
      };
    });

    const dlpRules: DlpRuleRecord[] = (dlpSnap?.docs || []).map((d) => {
      const v = d.data() || {};
      return {
        id: d.id,
        name: String(v.name || ''),
        patternType: v.patternType,
        patternValue: String(v.patternValue || ''),
        action: v.action,
        enabled: Boolean(v.enabled),
        createdAt: String(v.createdAt || ''),
      };
    });

    const transportRules: TransportRuleRecord[] = (transportSnap?.docs || []).map((d) => {
      const v = d.data() || {};
      return {
        id: d.id,
        name: String(v.name || ''),
        ruleType: v.ruleType,
        configValue: String(v.configValue || ''),
        enabled: Boolean(v.enabled),
        createdAt: String(v.createdAt || ''),
      };
    });

    const quarantineItems: QuarantineItemRecord[] = (quarSnap?.docs || []).map((d) => {
      const v = d.data() || {};
      return {
        id: d.id,
        sender: String(v.sender || ''),
        recipients: Array.isArray(v.recipients) ? v.recipients : [],
        subject: String(v.subject || ''),
        snippet: String(v.snippet || ''),
        reason: v.reason || 'DLP',
        matchedRule: String(v.matchedRule || ''),
        score: typeof v.score === 'number' ? v.score : 0,
        status: v.status || 'quarantined',
        receivedAt: String(v.receivedAt || ''),
      };
    });

    const sharedMailboxes: SharedMailboxRecord[] = (sharedSnap?.docs || []).map((d) => {
      const v = d.data() || {};
      return {
        id: d.id,
        displayName: String(v.displayName || ''),
        email: String(v.email || ''),
        aliases: Array.isArray(v.aliases) ? v.aliases : [],
        delegates: Array.isArray(v.delegates) ? v.delegates : [],
        createdAt: String(v.createdAt || ''),
      };
    }).filter(mailbox => [mailbox.email, ...mailbox.aliases, ...mailbox.delegates.map(delegate => delegate.email)]
      .every(address => typeof address === 'string' && inScope(address)));

    const auditLogs: AuditLogRecord[] = (auditSnap?.docs || []).map((d) => {
      const v = d.data() || {};
      return {
        id: d.id,
        actorUid: String(v.actorUid || ''),
        actorEmail: v.actorEmail ? String(v.actorEmail) : null,
        action: String(v.action || ''),
        target: String(v.target || ''),
        metadata: v.metadata && typeof v.metadata === 'object' ? v.metadata : {},
        createdAt: String(v.createdAt || ''),
      };
    });

    return {
      success: true,
      data: {
        planTier,
        legalHolds,
        dlpRules,
        transportRules,
        quarantineItems,
        sharedMailboxes,
        domainUsers,
        auditLogs,
        capabilities: {
          canEmailAdmin,
          canReadShared,
          canManageShared,
          canSecurityAdmin,
          canComplianceAdmin,
        },
      },
    };
  } catch (err: any) {
    return actionFailure(err, 'Failed to load governance data.', 'email-governance');
  }
}

// ============================================================================
// 1. eDiscovery & Legal Hold
// ============================================================================

export async function createLegalHold(
  idToken: string,
  orgId: string,
  input: {
    matterName: string;
    custodianEmails: string[];
    holdAllMailboxes: boolean;
    reason: string;
  },
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      COMPLIANCE_ADMIN_PERMISSION,
    ]);
    await assertPaidCompliancePlan(orgId);

    // Rate limit: 5 legal hold writes per minute per UID
    const holdRl = await enforceRateLimit({ key: `legal-hold:${auth.uid}`, limit: 5, windowSec: 60, bucket: 'legal-hold' });
    if (!holdRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${holdRl.retryAfterSec} seconds.` };
    }

    assertStepUpMfa(auth.uid, stepUpToken);

    const matterRes = validateAndSanitizeInput(input.matterName || '', 'Matter name');
    if (!matterRes.isValid || !matterRes.sanitized) throw new Error(matterRes.error || 'Matter name is required.');
    const matterName = matterRes.sanitized.slice(0, 120);
    const reasonRes = validateAndSanitizeInput(input.reason || 'Litigation Hold', 'Reason');
    const reason = (reasonRes.sanitized || 'Litigation Hold').slice(0, 300);

    const custodians = Array.from(
      new Set(
        (input.custodianEmails || [])
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e.includes('@'))
      )
    );
    if (custodians.length > 200) {
      throw new Error('Custodian list must not exceed 200 emails.');
    }
    const strictEmailRe = /^[^\s@,;<>[\]\\]+@[^\s@,;<>[\]\\]+\.[^\s@,;<>[\]\\]{2,}$/;
    for (const c of custodians) {
      if (!strictEmailRe.test(c)) {
        throw new Error(`Invalid custodian email: ${c}`);
      }
    }
    if (!input.holdAllMailboxes && custodians.length === 0) {
      throw new Error('Specify at least one custodian email or hold all mailboxes.');
    }

    const record: Omit<LegalHoldRecord, 'id'> = {
      matterName,
      custodianEmails: custodians,
      holdAllMailboxes: Boolean(input.holdAllMailboxes),
      reason,
      status: 'active',
      createdBy: auth.email || auth.uid,
      createdAt: new Date().toISOString(),
    };

    const ref = adminDb.collection('organizations').doc(orgId).collection('mailLegalHolds').doc();
    const batch = adminDb.batch();
    batch.create(ref, { ...record, timestamp: FieldValue.serverTimestamp() });
    const job = enqueueDeviceSync(batch, orgId, record.holdAllMailboxes ? [] : custodians);
    await batch.commit();

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'LEGAL_HOLD_CREATED',
      target: ref.id,
      metadata: { matterName, holdAllMailboxes: record.holdAllMailboxes, custodians },
    });

    const deviceSyncPending = !await processDeviceSync(job).catch(() => false);
    return { success: true as const, deviceSyncPending, data: { id: ref.id, ...record } };
  } catch (err: any) {
    return actionFailure(err, 'Failed to create Legal Hold.', 'email-governance');
  }
}

export async function releaseLegalHold(
  idToken: string,
  orgId: string,
  holdId: string,
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      COMPLIANCE_ADMIN_PERMISSION,
    ]);
    await assertPaidCompliancePlan(orgId);
    assertStepUpMfa(auth.uid, stepUpToken);

    const safeHoldId = assertSafeDocId(holdId, 'legal hold');
    const holdRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailLegalHolds')
      .doc(safeHoldId);
    const holdSnap = await holdRef.get();
    if (!holdSnap.exists) {
      throw new Error('Legal Hold not found.');
    }

    const batch = adminDb.batch();
    batch.update(holdRef, {
      status: 'released',
      releasedBy: auth.email || auth.uid,
      releasedAt: new Date().toISOString(),
    });

    const job = enqueueDeviceSync(batch, orgId, holdSnap.get('holdAllMailboxes') ? [] : (holdSnap.get('custodianEmails') ?? holdSnap.get('custodians') ?? []));
    await batch.commit();
    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'LEGAL_HOLD_RELEASED',
      target: safeHoldId,
    });

    const deviceSyncPending = !await processDeviceSync(job).catch(() => false);
    return { success: true as const, deviceSyncPending };
  } catch (err: any) {
    return actionFailure(err, 'Failed to release Legal Hold.', 'email-governance');
  }
}

export async function exportEDiscoveryBundle(
  idToken: string,
  orgId: string,
  queryText: string,
  stepUpToken?: string,
  scope?: {
    custodianEmail?: string;
    startDate?: string;
    endDate?: string;
  }
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      COMPLIANCE_ADMIN_PERMISSION,
      SECURITY_ADMIN_PERMISSION,
    ]);
    await assertPaidCompliancePlan(orgId);
    assertStepUpMfa(auth.uid, stepUpToken);

    const AUDIT_LIMIT = 500;
    const QUARANTINE_LIMIT = 200;
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const [holdsSnap, logsSnap, quarSnap] = await Promise.all([
      orgRef.collection('mailLegalHolds').get(),
      orgRef.collection('mailAuditLogs').orderBy('createdAt', 'desc').limit(AUDIT_LIMIT).get(),
      orgRef.collection('mailQuarantine').orderBy('receivedAt', 'desc').limit(QUARANTINE_LIMIT).get(),
    ]);

    const q = (queryText || '').trim().toLowerCase();
    const custodian = (scope?.custodianEmail || '').trim().toLowerCase();
    const startMs = scope?.startDate ? new Date(scope.startDate).getTime() : NaN;
    const endMs = scope?.endDate ? new Date(scope.endDate).getTime() : NaN;

    const withinDateRange = (iso?: string) => {
      if (!iso || (Number.isNaN(startMs) && Number.isNaN(endMs))) return true;
      const t = new Date(iso).getTime();
      if (Number.isNaN(t)) return true;
      if (!Number.isNaN(startMs) && t < startMs) return false;
      if (!Number.isNaN(endMs) && t > endMs) return false;
      return true;
    };

    const filterMatch = (obj: any, timestampField: string) => {
      if (!withinDateRange(obj?.[timestampField])) return false;
      const serialized = JSON.stringify(obj).toLowerCase();
      if (custodian && !serialized.includes(custodian)) return false;
      if (q && !serialized.includes(q)) return false;
      return true;
    };

    const legalHolds = holdsSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((o) => filterMatch(o, 'createdAt'));
    const auditTrail = logsSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((o) => filterMatch(o, 'createdAt'));
    const quarantinedEvidence = quarSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((o) => filterMatch(o, 'receivedAt'));

    const exportedAt = new Date().toISOString();
    const bundle = {
      manifest: {
        exportType: 'governance_metadata_and_quarantine',
        exportedAt,
        exportedBy: auth.email || auth.uid,
        orgId,
        scope: {
          query: q || '*',
          custodianEmail: custodian || null,
          startDate: scope?.startDate || null,
          endDate: scope?.endDate || null,
        },
        counts: {
          legalHolds: legalHolds.length,
          auditTrail: auditTrail.length,
          quarantinedEvidence: quarantinedEvidence.length,
        },
        truncated: {
          auditTrail: logsSnap.size >= AUDIT_LIMIT,
          quarantinedEvidence: quarSnap.size >= QUARANTINE_LIMIT,
        },
        includesRetainedMailboxMessages: false,
        limitations:
          'Exports legal hold records, governance audit logs (up to 500), and quarantined message records (up to 200). Live mailbox contents and attachments are not included.',
      },
      exportedAt,
      exportedBy: auth.email || auth.uid,
      orgId,
      query: q || '*',
      legalHolds,
      auditTrail,
      quarantinedEvidence,
    };

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'EDISCOVERY_EXPORT',
      target: orgId,
      metadata: {
        query: q || '*',
        custodianEmail: custodian || null,
        counts: bundle.manifest.counts,
      },
    });

    return { success: true, data: bundle };
  } catch (err: any) {
    return actionFailure(err, 'Failed to export governance metadata bundle.', 'email-governance');
  }
}

// ============================================================================
// 2. DLP & Transport / Mail Flow Rules
// ============================================================================

export async function saveDlpRule(
  idToken: string,
  orgId: string,
  input: {
    name: string;
    patternType: DlpRuleRecord['patternType'];
    patternValue: string;
    action: DlpRuleRecord['action'];
  },
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      SECURITY_ADMIN_PERMISSION,
      COMPLIANCE_ADMIN_PERMISSION,
    ]);
    await assertPaidCompliancePlan(orgId);
    assertStepUpMfa(auth.uid, stepUpToken);

    const nameRes = validateAndSanitizeInput(input.name || '', 'Rule name');
    if (!nameRes.isValid || !nameRes.sanitized) throw new Error(nameRes.error || 'Rule name is required.');
    const name = nameRes.sanitized.slice(0, 100);

    if (!ALLOWED_DLP_PATTERN_TYPES.has(input.patternType)) {
      throw new Error('Invalid DLP pattern type.');
    }
    if (!ALLOWED_DLP_ACTIONS.has(input.action)) {
      throw new Error('Invalid DLP action.');
    }
    const patternValue = String(input.patternValue || '').trim().slice(0, 500);
    if ((input.patternType === 'keyword' || input.patternType === 'regex') && !patternValue) {
      throw new Error('Pattern value is required for keyword and regex rules.');
    }
    if (input.patternType === 'regex') {
      validateSafeRegex(patternValue);
    }

    const record: Omit<DlpRuleRecord, 'id'> = {
      name,
      patternType: input.patternType,
      patternValue,
      action: input.action,
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    const ref = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailDlpRules')
      .add(record);

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'DLP_RULE_CREATED',
      target: ref.id,
      metadata: { name, patternType: record.patternType, action: record.action },
    });

    return { success: true, data: { id: ref.id, ...record } };
  } catch (err: any) {
    return actionFailure(err, 'Failed to create DLP rule.', 'email-governance');
  }
}

export async function deleteDlpRule(
  idToken: string,
  orgId: string,
  ruleId: string,
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      SECURITY_ADMIN_PERMISSION,
      COMPLIANCE_ADMIN_PERMISSION,
    ]);
    await assertPaidCompliancePlan(orgId);
    assertStepUpMfa(auth.uid, stepUpToken);

    const safeRuleId = assertSafeDocId(ruleId, 'DLP rule');
    const ruleRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailDlpRules')
      .doc(safeRuleId);
    const ruleSnap = await ruleRef.get();
    if (!ruleSnap.exists) {
      throw new Error('DLP rule not found.');
    }

    await ruleRef.delete();

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'DLP_RULE_DELETED',
      target: safeRuleId,
    });
    return { success: true };
  } catch (err: any) {
    return actionFailure(err, 'Failed to delete DLP rule.', 'email-governance');
  }
}

export async function saveTransportRule(
  idToken: string,
  orgId: string,
  input: {
    name: string;
    ruleType: TransportRuleRecord['ruleType'];
    configValue: string;
  },
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      COMPLIANCE_ADMIN_PERMISSION,
      SECURITY_ADMIN_PERMISSION,
      'Email: Admin',
    ]);
    assertStepUpMfa(auth.uid, stepUpToken);

    const nameRes = validateAndSanitizeInput(input.name || '', 'Rule name');
    if (!nameRes.isValid || !nameRes.sanitized) throw new Error(nameRes.error || 'Rule name is required.');
    const name = nameRes.sanitized.slice(0, 100);

    if (!ALLOWED_TRANSPORT_RULE_TYPES.has(input.ruleType)) {
      throw new Error('Invalid transport rule type.');
    }
    // Strip HTML tags from transport config values (e.g. disclaimers) so raw scripts cannot be injected.
    const rawConfig = String(input.configValue || '').trim().slice(0, 1000);
    const cleanConfig =
      input.ruleType === 'append_disclaimer'
        ? rawConfig.replace(/[<>]/g, '')
        : rawConfig;

    const record: Omit<TransportRuleRecord, 'id'> = {
      name,
      ruleType: input.ruleType,
      configValue: cleanConfig,
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    const ref = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailTransportRules')
      .add(record);

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'TRANSPORT_RULE_CREATED',
      target: ref.id,
      metadata: { name, ruleType: record.ruleType },
    });

    return { success: true, data: { id: ref.id, ...record } };
  } catch (err: any) {
    return actionFailure(err, 'Failed to create transport rule.', 'email-governance');
  }
}

export async function deleteTransportRule(
  idToken: string,
  orgId: string,
  ruleId: string,
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      COMPLIANCE_ADMIN_PERMISSION,
      SECURITY_ADMIN_PERMISSION,
      'Email: Admin',
    ]);
    assertStepUpMfa(auth.uid, stepUpToken);

    const safeRuleId = assertSafeDocId(ruleId, 'transport rule');
    const ruleRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailTransportRules')
      .doc(safeRuleId);
    const ruleSnap = await ruleRef.get();
    if (!ruleSnap.exists) {
      throw new Error('Transport rule not found.');
    }

    await ruleRef.delete();

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'TRANSPORT_RULE_DELETED',
      target: safeRuleId,
    });
    return { success: true };
  } catch (err: any) {
    return actionFailure(err, 'Failed to delete transport rule.', 'email-governance');
  }
}

// ============================================================================
// 3. Quarantine Console
// ============================================================================

export async function resolveQuarantineItem(
  idToken: string,
  orgId: string,
  itemId: string,
  decision: 'released' | 'deleted',
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      SECURITY_ADMIN_PERMISSION,
      'Email: Admin',
    ]);
    assertStepUpMfa(auth.uid, stepUpToken);

    if (decision !== 'released' && decision !== 'deleted') {
      return { success: false, error: 'Invalid quarantine decision.' };
    }
    const safeItemId = assertSafeDocId(itemId, 'quarantine item');
    const itemRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailQuarantine')
      .doc(safeItemId);

    let auditSubject = '';

    if (decision === 'released') {
      const boundDomain = await assertActiveMailDomainBinding(orgId, auth.orgData);

      // Atomically claim release_pending inside a transaction and return all fields
      // from the transactional snapshot so stale pre-reads are never used.
      const claimResult = await adminDb.runTransaction(async (tx) => {
        const freshSnap = await tx.get(itemRef);
        if (!freshSnap.exists) {
          return { outcome: 'missing' as const };
        }
        const fd = freshSnap.data() || {};
        if (fd.status === 'released') return { outcome: 'already_released' as const };
        if (fd.status === 'release_pending') return { outcome: 'in_progress' as const };
        if (fd.status === 'deleted') return { outcome: 'deleted' as const };

        const senderEmail = String(fd.sender || '').toLowerCase().trim();
        const senderDomain = (senderEmail.split('@')[1] || '').toLowerCase().trim();
        if (!senderDomain || senderDomain !== boundDomain) {
          return {
            outcome: 'wrong_domain' as const,
            error: `Sender "${senderEmail}" does not belong to this organization's verified domain (@${boundDomain}).`,
          };
        }
        const recipients: string[] = Array.isArray(fd.recipients)
          ? fd.recipients
              .map((r: unknown) => String(r || '').toLowerCase().trim())
              .filter((r: string) => r.includes('@'))
          : [];
        if (!senderEmail || recipients.length === 0) {
          return {
            outcome: 'missing_fields' as const,
            error: 'Quarantined message is missing sender or recipient details and cannot be released.',
          };
        }

        if (!Array.isArray(fd.to) || fd.to.length === 0) {
          return {
            outcome: 'incomplete' as const,
            error: 'Original To/Cc/Bcc recipient roles were not recorded for this quarantined item; automated release is blocked to prevent exposing Bcc recipients.',
          };
        }
        if (fd.bodyTruncated === true) {
          return {
            outcome: 'incomplete' as const,
            error: 'This quarantined message body was truncated at capture and cannot be safely released automatically.',
          };
        }
        if (Array.isArray(fd.attachments) && fd.attachments.length > 0) {
          return {
            outcome: 'incomplete' as const,
            error: 'This quarantined message had attachments that are not preserved in quarantine storage and cannot be released intact.',
          };
        }

        const toList: string[] = fd.to
          .map((r: unknown) => String(r || '').toLowerCase().trim())
          .filter((r: string) => r.includes('@'));
        const ccList: string[] = Array.isArray(fd.cc)
          ? fd.cc.map((r: unknown) => String(r || '').toLowerCase().trim()).filter((r: string) => r.includes('@'))
          : [];
        const bccList: string[] = Array.isArray(fd.bcc)
          ? fd.bcc.map((r: unknown) => String(r || '').toLowerCase().trim()).filter((r: string) => r.includes('@'))
          : [];

        tx.update(itemRef, {
          status: 'release_pending',
          releaseAttemptedBy: auth.email || auth.uid,
          releaseAttemptedAt: new Date().toISOString(),
          releaseError: FieldValue.delete(),
        });
        return {
          outcome: 'claimed' as const,
          senderEmail,
          recipients,
          toList,
          ccList,
          bccList,
          subject: String(fd.subject || '(Released Message)'),
          bodyText: String(fd.bodyText || fd.snippet || ''),
          bodyHtml: typeof fd.bodyHtml === 'string' && fd.bodyHtml.trim() ? fd.bodyHtml : '',
        };
      });

      if (claimResult.outcome === 'missing') return { success: false, error: 'Quarantine item not found.' };
      if (claimResult.outcome === 'already_released') return { success: true };
      if (claimResult.outcome === 'in_progress') {
        return { success: false, error: 'A release attempt is already in progress for this item.' };
      }
      if (claimResult.outcome === 'deleted') {
        return { success: false, error: 'Deleted quarantine items cannot be released.' };
      }
      if (
        claimResult.outcome === 'wrong_domain' ||
        claimResult.outcome === 'missing_fields' ||
        claimResult.outcome === 'incomplete'
      ) {
        return { success: false, error: claimResult.error };
      }

      const { senderEmail, toList, ccList, bccList, subject, bodyText, bodyHtml } = claimResult;
      auditSubject = subject;

      let deliveryError: string | null = null;
      try {
        const acc = await findStalwartAccountByEmail(senderEmail);
        if (!acc?.id) {
          deliveryError = `Sender mailbox "${senderEmail}" could not be resolved on the mail server.`;
        } else {
          const metaRes = await callStalwartJmap([
            ['Mailbox/get', { accountId: acc.id, ids: null }, 'mb'],
            ['Identity/get', { accountId: acc.id, ids: null }, 'id'],
          ]);
          const mbList: any[] = metaRes.find((r) => r[0] === 'Mailbox/get')?.[1]?.list || [];
          const idList: any[] = metaRes.find((r) => r[0] === 'Identity/get')?.[1]?.list || [];
          const sentMb =
            mbList.find((m) => (m.role || '').toLowerCase() === 'sent') ||
            mbList.find((m) => (m.role || '').toLowerCase() === 'inbox') ||
            mbList[0];
          const sentMailboxId = sentMb?.id || 'e';
          const identityId = idList[0]?.id || 'b';
          const envelopeRcpts = Array.from(new Set([...toList, ...ccList, ...bccList]));
          const jmapRes = await callStalwartJmap([
            [
              'Email/set',
              {
                accountId: acc.id,
                create: {
                  relMsg: {
                    mailboxIds: { [sentMailboxId]: true },
                    keywords: { $seen: true },
                    from: [{ name: senderEmail.split('@')[0], email: senderEmail }],
                    to: toList.map((email) => ({ name: email.split('@')[0], email })),
                    ...(ccList.length > 0
                      ? { cc: ccList.map((email) => ({ name: email.split('@')[0], email })) }
                      : {}),
                    subject,
                    bodyValues: bodyHtml
                      ? { text: { value: bodyText }, html: { value: bodyHtml } }
                      : { text: { value: bodyText } },
                    textBody: [{ partId: 'text', type: 'text/plain' }],
                    ...(bodyHtml ? { htmlBody: [{ partId: 'html', type: 'text/html' }] } : {}),
                  },
                },
              },
              'cRel',
            ],
            [
              'EmailSubmission/set',
              {
                accountId: acc.id,
                create: {
                  relSub: {
                    emailId: '#relMsg',
                    identityId,
                    envelope: {
                      mailFrom: { email: senderEmail, parameters: null },
                      rcptTo: envelopeRcpts.map((email) => ({ email, parameters: null })),
                    },
                  },
                },
              },
              'sRel',
            ],
          ]);

          const emailSetResp = jmapRes.find((r) => r[0] === 'Email/set' && r[2] === 'cRel')?.[1];
          const subSetResp = jmapRes.find((r) => r[0] === 'EmailSubmission/set' && r[2] === 'sRel')?.[1];
          if (!emailSetResp?.created?.relMsg) {
            deliveryError = 'Mail server did not accept the release. Try again.';
          } else if (!subSetResp?.created?.relSub) {
            deliveryError = 'Mail server did not accept the release. Try again.';
          }
        }
      } catch (releaseErr: any) {
        deliveryError = 'Mail server delivery failed. Try again.';
        log('error', 'Quarantine release delivery failed', { action: 'email-governance.release', orgId, error: releaseErr });
      }

      if (deliveryError) {
        await itemRef.update({
          status: 'release_failed',
          releaseError: deliveryError,
          releaseFailedAt: new Date().toISOString(),
        });
        await logMailAuditEvent({
          orgId,
          actorUid: auth.uid,
          actorEmail: auth.email,
          action: 'QUARANTINE_RELEASE_FAILED',
          target: auditSubject ? `${safeItemId} (${auditSubject})` : safeItemId,
          metadata: { error: deliveryError },
        });
        return { success: false, error: `Failed to release quarantined message: ${deliveryError}` };
      }

      await itemRef.update({
        status: 'released',
        resolvedBy: auth.email || auth.uid,
        resolvedAt: new Date().toISOString(),
        releaseError: FieldValue.delete(),
      });
    } else {
      const deleteOutcome = await adminDb.runTransaction(async (tx) => {
        const freshSnap = await tx.get(itemRef);
        if (!freshSnap.exists) return { outcome: 'missing' as const };
        const fd = freshSnap.data() || {};
        if (fd.status === 'released') return { outcome: 'released' as const };
        if (fd.status === 'release_pending') return { outcome: 'in_progress' as const };
        tx.update(itemRef, {
          status: 'deleted',
          resolvedBy: auth.email || auth.uid,
          resolvedAt: new Date().toISOString(),
        });
        return { outcome: 'deleted' as const, subject: String(fd.subject || '') };
      });
      if (deleteOutcome.outcome === 'missing') {
        return { success: false, error: 'Quarantine item not found.' };
      }
      if (deleteOutcome.outcome === 'released') {
        return { success: false, error: 'Released quarantine items cannot be deleted.' };
      }
      if (deleteOutcome.outcome === 'in_progress') {
        return { success: false, error: 'Cannot delete while a release attempt is in progress.' };
      }
      auditSubject = deleteOutcome.subject;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: decision === 'released' ? 'QUARANTINE_RELEASED' : 'QUARANTINE_DELETED',
      target: auditSubject ? `${safeItemId} (${auditSubject})` : safeItemId,
    });

    return { success: true };
  } catch (err: any) {
    return actionFailure(err, 'Failed to update quarantine item.', 'email-governance');
  }
}

// ============================================================================
// 4. Shared Mailboxes
// ============================================================================

export async function createSharedMailbox(
  idToken: string,
  orgId: string,
  input: {
    displayName: string;
    localPart: string;
    delegates: SharedMailboxDelegate[];
    aliases?: string[];
  },
  stepUpToken?: string
) {
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const auth = await verifyUserAccountAccess(idToken, orgId, ['SharedInboxes: Write', 'Email: Admin'], { scopedDirectoryRead: true });
    assertStepUpMfa(auth.uid, stepUpToken);
    const orgData = auth.orgData;
    const domain = await assertActiveMailDomainBinding(orgId, orgData);

    const dnRes = validateAndSanitizeInput(input.displayName || '', 'Display name');
    const displayName = (dnRes.sanitized || '').slice(0, 80);
    if (!displayName) {
      throw new Error('Display name is required.');
    }
    const localPart = validateSharedMailboxLocalPart(input.localPart);

    const email = `${localPart}@${domain}`;
    releaseRouting = await reserveMailRoutingChange(orgId, [email]);
    const aliases = await validateAccountAliases(orgId, email, input.aliases ?? []);
    for (const address of [email, ...aliases]) {
      const conflict = await isEmailAddressTakenInOrg(orgId, address);
      if (conflict) throw new Error(conflict);
    }

    const usersSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .get();
    const activeUserEmails = new Set(
      usersSnap.docs
        .map((d) => d.data() || {})
        .filter((u) => (u.status || 'active') === 'active' && u.deleted !== true)
        .map((u) => String(u.primaryEmail || u.email || '').trim().toLowerCase())
        .filter(Boolean)
    );

    const activeDomains = await activeAccountDomains(await adminDb.collection("organizations").doc(orgId).get());
    const seenDelegates = new Map<string, SharedMailboxDelegate>();
    for (const d of input.delegates || []) {
      const dEmail = (d.email || '').trim().toLowerCase();
      if (!dEmail) continue;
      if (!activeDomains.has(emailDomain(dEmail))) {
        throw new Error('Delegate must belong to an active workspace domain.');
      }
      if (dEmail === email) {
        throw new Error('A shared mailbox cannot be added as its own delegate.');
      }
      if (!activeUserEmails.has(dEmail)) {
        throw new Error(`Delegate "${dEmail}" is not an active mailbox user in @${domain}.`);
      }
      if (!isSharedInboxAccess(d.accessLevel)) throw new Error('Select a valid shared mailbox access level.');
      const level = d.accessLevel;
      if (seenDelegates.has(dEmail) && seenDelegates.get(dEmail)?.accessLevel !== level) {
        throw new Error('A delegate cannot have conflicting access levels.');
      }
      seenDelegates.set(dEmail, {
        email: dEmail,
        accessLevel: level,
      });
    }
    const delegates = Array.from(seenDelegates.values());
    assertAccountDomainScope(auth.domainScope, [email, ...aliases, ...delegates.map(delegate => delegate.email)].map(emailDomain));

    const record: Omit<SharedMailboxRecord, 'id'> = {
      displayName, email, aliases, delegates, createdAt: new Date().toISOString(),
    };
    const ref = adminDb.collection('organizations').doc(orgId).collection('mailSharedMailboxes').doc();
    await ref.create({
      ...record, primaryDomain: domain, aliasDomains: [...new Set(aliases.map(emailDomain))], routingStatus: 'pending', routeOwnershipUnconfirmed: true,
    });
    try {
      const stalwartPrincipalId = await syncStalwartSharedMailboxPrincipal({ email, aliases, displayName, delegates, isCreate: true });
      await ref.update({ routingStatus: 'active', stalwartPrincipalId, routeOwnershipUnconfirmed: FieldValue.delete() });
    } catch (error) {
      await ref.update({ routingStatus: 'failed' }).catch(() => {});
      throw error;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'SHARED_MAILBOX_CREATED',
      target: email,
      metadata: { delegates },
    });

    return { success: true, data: { id: ref.id, ...record } };
  } catch (err: any) {
    return actionFailure(err, 'Failed to create shared mailbox.', 'email-governance');
  } finally {
    await releaseRouting?.();
  }
}

export async function updateSharedMailboxDelegates(
  idToken: string,
  orgId: string,
  mailboxId: string,
  delegatesInput: SharedMailboxDelegate[],
  stepUpToken?: string,
  aliasesInput?: string[]
) {
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const auth = await verifyUserAccountAccess(idToken, orgId, ['SharedInboxes: Write', 'Email: Admin'], { scopedDirectoryRead: true });
    assertStepUpMfa(auth.uid, stepUpToken);
    await assertActiveMailDomainBinding(orgId, auth.orgData);

    releaseRouting = await reserveMailRoutingChange(orgId);
    const safeMailboxId = assertSafeDocId(mailboxId, 'shared mailbox');
    const docRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailSharedMailboxes')
      .doc(safeMailboxId);
    const snap = await docRef.get();
    if (!snap.exists) {
      throw new Error('Shared mailbox not found.');
    }
    const existing = snap.data() as Omit<SharedMailboxRecord, 'id'>;
    const mailboxEmail = (existing.email || '').toLowerCase().trim();
    const aliases = aliasesInput === undefined ? existing.aliases ?? [] : await validateAccountAliases(orgId, mailboxEmail, aliasesInput);
    for (const alias of aliases) {
      const conflict = await isEmailAddressTakenInOrg(orgId, alias, undefined, undefined, safeMailboxId);
      if (conflict) throw new Error(conflict);
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const usersSnap = await orgRef.collection('mailUsers').get();
    const activeUserEmails = new Set(
      usersSnap.docs
        .map((d) => d.data() || {})
        .filter((u) => (u.status || 'active') === 'active' && u.deleted !== true)
        .map((u) => String(u.primaryEmail || u.email || '').trim().toLowerCase())
        .filter(Boolean)
    );

    const activeDomains = await activeAccountDomains(await adminDb.collection("organizations").doc(orgId).get());
    const seenDelegates = new Map<string, SharedMailboxDelegate>();
    for (const d of delegatesInput || []) {
      const dEmail = (d.email || '').trim().toLowerCase();
      if (!dEmail) continue;
      if (!activeDomains.has(emailDomain(dEmail))) {
        throw new Error('Delegate must belong to an active workspace domain.');
      }
      if (dEmail === mailboxEmail) {
        throw new Error('A shared mailbox cannot be added as its own delegate.');
      }
      if (!activeUserEmails.has(dEmail)) {
        throw new Error(`Delegate "${dEmail}" is not an active mailbox user in this domain.`);
      }
      if (!isSharedInboxAccess(d.accessLevel)) throw new Error('Select a valid shared mailbox access level.');
      const level = d.accessLevel;
      if (seenDelegates.has(dEmail) && seenDelegates.get(dEmail)?.accessLevel !== level) {
        throw new Error('A delegate cannot have conflicting access levels.');
      }
      seenDelegates.set(dEmail, {
        email: dEmail,
        accessLevel: level,
      });
    }
    const delegates = Array.from(seenDelegates.values());
    assertAccountDomainScope(auth.domainScope, [
      mailboxEmail, ...aliases, ...(existing.aliases ?? []), ...(snap.get('routingPendingAliases') ?? []),
      ...delegates.map(delegate => delegate.email), ...(existing.delegates ?? []).map(delegate => delegate.email),
    ].map(emailDomain));

    await docRef.update({ routingStatus: 'pending',
      routingPendingAliases: [...new Set([...(snap.get('routingPendingAliases') ?? []), ...aliases])],
    });
    try {
      const expected = snap.get('stalwartPrincipalId');
      const stalwartPrincipalId = await syncStalwartSharedMailboxPrincipal({
        email: mailboxEmail, aliases, displayName: existing.displayName || mailboxEmail.split('@')[0], delegates,
        expectedPrincipalId: typeof expected === 'string' ? expected : undefined,
        isCreate: snap.get('routeOwnershipUnconfirmed') === true,
      });
      await docRef.update({
        delegates, aliases, aliasDomains: [...new Set(aliases.map(emailDomain))],
        routingStatus: 'active', routingPendingAliases: FieldValue.delete(), stalwartPrincipalId,
        routeOwnershipUnconfirmed: FieldValue.delete(),
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      await docRef.update({ routingStatus: 'failed' }).catch(() => {});
      throw error;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'SHARED_MAILBOX_DELEGATES_UPDATED',
      target: mailboxEmail || mailboxId,
      metadata: { delegates },
    });

    return {
      success: true,
      data: {
        id: mailboxId,
        ...existing,
        aliases,
        delegates,
      } as SharedMailboxRecord,
    };
  } catch (err: any) {
    return actionFailure(err, 'Failed to update shared mailbox delegates.', 'email-governance');
  } finally {
    await releaseRouting?.();
  }
}

export async function deleteSharedMailbox(
  idToken: string,
  orgId: string,
  mailboxId: string,
  stepUpToken?: string
) {
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const auth = await verifyUserAccountAccess(idToken, orgId, ['SharedInboxes: Write', 'Email: Admin'], { scopedDirectoryRead: true });
    assertStepUpMfa(auth.uid, stepUpToken);
    await assertActiveMailDomainBinding(orgId, auth.orgData);

    releaseRouting = await reserveMailRoutingChange(orgId);
    const safeMailboxId = assertSafeDocId(mailboxId, 'shared mailbox');
    const docRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailSharedMailboxes')
      .doc(safeMailboxId);
    const snap = await docRef.get();
    const mailboxEmail = snap.exists ? String(snap.data()?.email || '').toLowerCase().trim() : '';

    if (mailboxEmail) {
      const shared = snap.data() as SharedMailboxRecord;
      assertAccountDomainScope(auth.domainScope, [mailboxEmail, ...(shared.aliases ?? []), ...(snap.get('routingPendingAliases') ?? []),
        ...(shared.delegates ?? []).map(delegate => delegate.email)].map(emailDomain));
      await docRef.update({ routingStatus: 'pending' });
      const expected = snap.get('stalwartPrincipalId');
      await deleteStalwartSharedMailboxPrincipal(mailboxEmail, typeof expected === 'string' ? expected : undefined,
        snap.get('routeOwnershipUnconfirmed') === true);
    }

    await docRef.delete();

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'SHARED_MAILBOX_DELETED',
      target: mailboxEmail || mailboxId,
    });
    return { success: true };
  } catch (err: any) {
    return actionFailure(err, 'Failed to delete shared mailbox.', 'email-governance');
  } finally {
    await releaseRouting?.();
  }
}

// ============================================================================
// 5. Persistent SIEM / Audit Log Export
// ============================================================================

export async function exportSiemAuditLogs(
  idToken: string,
  orgId: string,
  format: 'json' | 'ndjson' | 'csv' | 'cef',
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      SECURITY_ADMIN_PERMISSION,
      COMPLIANCE_ADMIN_PERMISSION,
    ]);
    await assertPaidCompliancePlan(orgId);
    assertStepUpMfa(auth.uid, stepUpToken);

    const snap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailAuditLogs')
      .orderBy('createdAt', 'desc')
      .limit(1000)
      .get();

    const logs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) as AuditLogRecord[];

    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'SIEM_AUDIT_EXPORTED',
      target: orgId,
      metadata: { format, count: logs.length },
    });

    let content = '';
    if (format === 'json') {
      content = JSON.stringify(logs, null, 2);
    } else if (format === 'ndjson') {
      content = logs.map((l) => JSON.stringify(l)).join('\n');
    } else if (format === 'csv') {
      const esc = (v: unknown) => {
        const text = String(v ?? '');
        const safeText = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(text) ? `'${text}` : text;
        return `"${safeText.replace(/"/g, '""')}"`;
      };
      content = [
        'id,createdAt,actorUid,actorEmail,action,target,metadata',
        ...logs.map((l) =>
          [l.id, l.createdAt, l.actorUid, l.actorEmail || '', l.action, l.target, JSON.stringify(l.metadata || {})]
            .map(esc)
            .join(',')
        ),
      ].join('\n');
    } else {
      // CEF (Common Event Format) with RFC/CEF-compliant header and extension escaping
      const escHeader = (v: unknown) =>
        String(v ?? '')
          .replace(/\\/g, '\\\\')
          .replace(/\|/g, '\\|')
          .replace(/[\r\n]+/g, ' ');
      const escExt = (v: unknown) =>
        String(v ?? '')
          .replace(/\\/g, '\\\\')
          .replace(/=/g, '\\=')
          .replace(/\r/g, '\\r')
          .replace(/\n/g, '\\n');
      content = logs
        .map(
          (l) =>
            `CEF:0|Revlet|ControlPlane|1.0|${escHeader(l.action)}|${escHeader(l.action)}|5|rt=${escExt(l.createdAt)} suser=${escExt(l.actorEmail || l.actorUid)} cs1=${escExt(l.target)} cs1Label=Target`
        )
        .join('\n');
    }

    return { success: true, content, count: logs.length };
  } catch (err: any) {
    return actionFailure(err, 'Failed to export SIEM audit logs.', 'email-governance');
  }
}

export async function getOrganizationSecurityPolicy(idToken: string, orgId: string) {
  try {
    await verifyUserOrgAccess(idToken, orgId, undefined, [SECURITY_ADMIN_PERMISSION]);
    const snap = await adminDb.collection('organizations').doc(orgId).get();
    if (!snap.exists) return { success: false, error: 'Organization not found.' };
    const data = snap.data() || {};
    return {
      success: true,
      enforceMfa: Boolean(data.enforceMfa),
    };
  } catch (err: any) {
    return actionFailure(err, 'Failed to load security policy.', 'email-governance');
  }
}

export async function setOrganizationEnforceMfa(
  idToken: string,
  orgId: string,
  enforceMfa: boolean,
  stepUpToken?: string
) {
  try {
    const { uid, email } = await verifyUserOrgAccess(idToken, orgId, undefined, [SECURITY_ADMIN_PERMISSION]);
    await assertStepUpMfa(uid, stepUpToken);
    await adminDb.collection('organizations').doc(orgId).set(
      {
        enforceMfa: Boolean(enforceMfa),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email || undefined,
      action: enforceMfa ? 'ORG_MFA_ENFORCED' : 'ORG_MFA_RELAXED',
      target: orgId,
      metadata: { enforceMfa: Boolean(enforceMfa) },
    });
    return { success: true as const, enforceMfa: Boolean(enforceMfa) };
  } catch (err: any) {
    return actionFailure(err, 'Failed to update MFA enforcement policy.', 'email-governance');
  }
}

/**
 * T7 — Org-admin triggered mailbox purge for a specific member.
 * Requires step-up MFA + Compliance/Security admin permission.
 * Blocked when a Legal Hold applies to the user or org-wide.
 * Purges Stalwart mailbox + mailQuarantine entries + aliases.
 */
export async function purgeMemberMailbox(
  idToken: string,
  orgId: string,
  targetUid: string,
  stepUpToken?: string
) {
  try {
    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, [
      COMPLIANCE_ADMIN_PERMISSION,
      SECURITY_ADMIN_PERMISSION,
    ]);
    if (!auth.isOwner && !hasOrgPermission(auth.permissions, COMPLIANCE_ADMIN_PERMISSION) && !hasOrgPermission(auth.permissions, SECURITY_ADMIN_PERMISSION)) {
      return { success: false, error: 'Only Compliance or Security admins can purge member mailboxes.' };
    }

    assertStepUpMfa(auth.uid, stepUpToken);

    // Rate limit: 5 purges per minute per admin UID
    const rl = await enforceRateLimit({ key: `purge-member:${auth.uid}`, limit: 5, windowSec: 60, bucket: 'purge-member' });
    if (!rl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${rl.retryAfterSec} seconds.` };
    }

    // Load target user
    const targetUserRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(targetUid);
    const targetUserSnap = await targetUserRef.get();
    if (!targetUserSnap.exists) {
      return { success: false, error: 'Mail user not found.' };
    }
    const targetUser = targetUserSnap.data() || {};

    // Check legal hold: org-wide hold or custodian match
    const holdsSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailLegalHolds')
      .where('status', '==', 'active')
      .get();
    for (const h of holdsSnap.docs) {
      const hd = h.data();
      const custodians = hd.custodianEmails || hd.custodians;
      if (
        hd.holdAllMailboxes ||
        !Array.isArray(custodians) ||
        custodians.length === 0 ||
        custodians.some((c: unknown) => String(c).trim() === '*')
      ) {
        return { success: false, error: 'Purge blocked: organization-wide Legal Hold is active.' };
      }
      const targetEmails = [
        targetUser.primaryEmail,
        ...(Array.isArray(targetUser.aliases) ? targetUser.aliases : []),
      ]
        .filter(Boolean)
        .map((e: unknown) => String(e).toLowerCase().trim());
      if (custodians.some((c: unknown) => targetEmails.includes(String(c).toLowerCase().trim()))) {
        return { success: false, error: 'Purge blocked: target user is under Legal Hold.' };
      }
    }

    // Purge Stalwart mailbox via JMAP (destroy all messages)
    const stalwartAccountId = targetUser.stalwartAccountId;
    const primaryEmail = targetUser.primaryEmail;
    if (stalwartAccountId && primaryEmail) {
      const account = await findStalwartAccountById(stalwartAccountId);
      if (account && String(account.emailAddress || '').toLowerCase() === primaryEmail.toLowerCase()) {
        const allIds: string[] = [];
        let cursor: string | null = null;
        // Paginate through all messages
        for (let i = 0; i < 50; i++) {
          const responses = await callStalwartJmap([
            [
              'Email/query',
              {
                accountId: stalwartAccountId,
                filter: {},
                sort: [{ property: 'receivedAt', isAscending: true }],
                limit: 100,
                calculateTotal: true,
                ...(cursor ? { after: cursor } : {}),
              },
              'q',
            ],
            ['Email/get', { accountId: stalwartAccountId, '#ids': { resultOf: 'q', name: 'Email', path: '/ids' }, properties: ['id'] }, 'g'],
          ]);
          const query = responses.find(([m]) => m === 'Email/query')?.[1];
          const details = responses.find(([m]) => m === 'Email/get')?.[1];
          const ids = Array.isArray(details?.list) ? details.list.map((i: any) => i.id).filter(Boolean) : [];
          allIds.push(...ids);
          if (!query || !Array.isArray(query.ids) || query.ids.length < 100) break;
          cursor = query.ids[query.ids.length - 1];
        }
        if (allIds.length > 0) {
          await callStalwartJmap([
            ['Email/set', { accountId: stalwartAccountId, destroy: allIds }, 'd'],
          ]);
        }
      }
    }

    // Delete quarantine entries for this user
    const quarantineSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailQuarantine')
      .where('sender', '==', primaryEmail.toLowerCase().trim())
      .get();
    const qBatch = adminDb.batch();
    for (const qDoc of quarantineSnap.docs) {
      qBatch.delete(qDoc.ref);
    }
    await qBatch.commit();

    // Log the purge
    await logMailAuditEvent({
      orgId,
      actorUid: auth.uid,
      actorEmail: auth.email,
      action: 'MEMBER_MAILBOX_PURGED',
      target: targetUid,
      metadata: { primaryEmail, stalwartAccountId },
    });

    return { success: true };
  } catch (err: any) {
    return actionFailure(err, 'Failed to purge member mailbox.', 'email-governance');
  }
}

