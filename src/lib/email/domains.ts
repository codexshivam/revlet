import { readMailQuota } from '@/lib/mail-quota-window';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { enqueueDeviceSync, processDeviceSync } from '@/lib/mail-app-passwords';
import crypto from 'crypto';
import dns from 'dns/promises';
import { domainToASCII } from 'node:url';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { assertAccountDomainScope, assertStepUpMfa, hasOrgPermission, verifyUserAccountAccess, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { encryptToken, decryptToken } from '@/lib/security/encryption';
import { callStalwartJmap, assertActiveMailDomainBinding, reserveMailRoutingChange, logMailAuditEvent, syncStalwartDomainPrincipal, syncStalwartUserPrincipal } from '@/lib/mail-internal';
import { callAwsSesV2Api } from '@/lib/revlet-alerts';
import { cache } from '@/lib/cache/upstash';
import { type MailRequiredDnsRecord } from './types';
import { isMailAccountActive, primaryMailDomain } from './account-domains';
import { FOURTEEN_DAYS_MS } from './shared';

const MAIL_MX_HOST = (process.env.MAIL_MX_HOST || 'mx.revlet.me').toLowerCase().trim();

const MAIL_SPF_INCLUDE = (process.env.MAIL_SPF_INCLUDE || '_spf.mx.revlet.me').toLowerCase().trim();

const MAIL_DKIM_TARGET_DOMAIN = (
  process.env.MAIL_DKIM_TARGET_DOMAIN || 'dkim.revlet.me'
)
  .toLowerCase()
  .trim();

interface OrgDkimConfig {
  mode: 'byodkim' | 'easydkim';
  selector: string;
  publicKey: string;
  tokens: string[];
}

const SES_CONFIGURATION_SET = 'revlet-ses-cfg-default';

async function verifySesEventDestination() {
  const configuredTopics = (process.env.REVLET_AWS_SNS_BOUNCE_TOPIC_ARNS ||
    process.env.AWS_SNS_BOUNCE_TOPIC_ARNS || '').split(',').map(topic => topic.trim()).filter(Boolean);
  if (!configuredTopics.length) return false;
  const result = await callAwsSesV2Api('GET', `/v2/email/configuration-sets/${SES_CONFIGURATION_SET}/event-destinations`);
  return result.ok && Array.isArray(result.data?.EventDestinations) && result.data.EventDestinations.some((destination: {
    Enabled?: boolean; SnsDestination?: { TopicArn?: string }; MatchingEventTypes?: string[];
  }) => destination.Enabled === true && configuredTopics.includes(destination.SnsDestination?.TopicArn || '') &&
    ['BOUNCE', 'COMPLAINT', 'DELIVERY'].every(event => destination.MatchingEventTypes?.includes(event)));
}

async function provisionAwsSesByoDkim(
  orgId: string,
  domain: string,
  selector: string,
  privateKeyB64: string,
  legacyProvisioned: boolean
): Promise<boolean> {
  const identityPath = `/v2/email/identities/${encodeURIComponent(domain)}`;
  const binding = adminDb.collection('mailDomainBindings').doc(domain);
  const bindingData = (await binding.get()).data();
  if (bindingData?.orgId !== orgId) {
    throw new Error('The domain is not bound to this organization.');
  }

  const existing = await callAwsSesV2Api('GET', identityPath);
  if (existing.ok) {
    const taggedForOrg = Array.isArray(existing.data?.Tags) && existing.data.Tags.some(
      (tag: { Key: string; Value: string }) => tag.Key === 'RevletOrgId' && tag.Value === orgId);
    if (!bindingData.sesIdentityCreated && !legacyProvisioned && !taggedForOrg) {
      throw new Error('A sending identity already exists for this domain. Contact support to verify its ownership.');
    }
    // Existing identities require a separate, reviewed migration to change signing keys.
    if (existing.data?.ConfigurationSetName !== SES_CONFIGURATION_SET) {
      throw new Error('The sending identity does not have Revlet’s SES configuration set.');
    }
    return existing.data?.DkimAttributes?.SigningAttributesOrigin === 'EXTERNAL'
      && existing.data?.DkimAttributes?.SigningEnabled === true
      && existing.data?.VerifiedForSendingStatus === true
      && existing.data?.DkimAttributes?.Status === 'SUCCESS';
  }
  if (existing.status !== 404) return false;

  const created = await callAwsSesV2Api('POST', '/v2/email/identities', {
    EmailIdentity: domain,
    ConfigurationSetName: SES_CONFIGURATION_SET,
    Tags: [{ Key: 'RevletOrgId', Value: orgId }],
    DkimSigningAttributes: {
      DomainSigningSelector: selector,
      DomainSigningPrivateKey: privateKeyB64,
    },
  });
  if (created.ok) {
    await binding.update({ sesIdentityCreated: true });
  } else {
    log('error', '[BYODKIM] Could not create sending identity:', { action: 'domains' });
  }
  // The next activation check can confirm the provider has verified the new identity.
  return false;
}

const PUBLIC_DNS_CACHE_TTL_MS = 60_000;

async function resolvePublicDnsRecords(
  domain: string,
  dkimConfig: OrgDkimConfig,
  bypassCache = false
): Promise<Array<{ type: string; name: string; content: string; priority?: number }>> {
  const normalizedDomain = domain.toLowerCase().trim().replace(/\.$/, '');
  if (!normalizedDomain) return [];

  const cacheKey =
    dkimConfig.mode === 'byodkim'
      ? `${normalizedDomain}:byodkim:${dkimConfig.selector}:${dkimConfig.publicKey}`
      : `${normalizedDomain}:${dkimConfig.tokens.slice(0, 3).join(',')}`;
  if (!bypassCache) {
    try {
      const cached = await cache.get(`dns:records:${cacheKey}`);
      if (cached) {
        const parsed = typeof cached === 'string' ? JSON.parse(cached) : (cached as { expiresAt?: number; records?: Array<{ type: string; name: string; content: string; priority?: number }> });
        if (parsed && typeof parsed === 'object' && typeof parsed.expiresAt === 'number' && parsed.expiresAt > Date.now() && Array.isArray(parsed.records)) {
          return parsed.records;
        }
      }
    } catch {
      // Fall through to live DNS lookup if cached entry is malformed
    }
  }

  const records: Array<{ type: string; name: string; content: string; priority?: number }> = [];

  const withTimeout = <T>(promise: Promise<T>, ms = 2500): Promise<T | null> =>
    Promise.race([
      promise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
    ]).catch(() => null);

  if (dkimConfig.mode === 'byodkim') {
    const dkimName = `${dkimConfig.selector}._domainkey.${normalizedDomain}`;
    const [mxRes, txtRes, dmarcRes, dkimTxtRes] = await Promise.all([
      withTimeout(dns.resolveMx(normalizedDomain)),
      withTimeout(dns.resolveTxt(normalizedDomain)),
      withTimeout(dns.resolveTxt(`_dmarc.${normalizedDomain}`)),
      withTimeout(dns.resolveTxt(dkimName)),
    ]);

    if (Array.isArray(mxRes)) {
      for (const mx of mxRes) {
        records.push({ type: 'MX', name: normalizedDomain, content: mx.exchange, priority: mx.priority });
      }
    }
    if (Array.isArray(txtRes)) {
      for (const chunks of txtRes) {
        records.push({ type: 'TXT', name: normalizedDomain, content: chunks.join('') });
      }
    }
    if (Array.isArray(dmarcRes)) {
      for (const chunks of dmarcRes) {
        records.push({ type: 'TXT', name: `_dmarc.${normalizedDomain}`, content: chunks.join('') });
      }
    }
    if (Array.isArray(dkimTxtRes)) {
      for (const chunks of dkimTxtRes) {
        records.push({ type: 'TXT', name: dkimName, content: chunks.join('') });
      }
    }

    await cache.set(`dns:records:${cacheKey}`, JSON.stringify(records), { ex: 60 });
    return records;
  }

  const [mxRes, txtRes, dmarcRes, ...cnameResults] = await Promise.all([
    withTimeout(dns.resolveMx(normalizedDomain)),
    withTimeout(dns.resolveTxt(normalizedDomain)),
    withTimeout(dns.resolveTxt(`_dmarc.${normalizedDomain}`)),
    ...dkimConfig.tokens.slice(0, 3).map((token) =>
      withTimeout(dns.resolveCname(`${token}._domainkey.${normalizedDomain}`))
    ),
  ]);

  if (Array.isArray(mxRes)) {
    for (const mx of mxRes) {
      records.push({
        type: 'MX',
        name: normalizedDomain,
        content: mx.exchange,
        priority: mx.priority,
      });
    }
  }

  if (Array.isArray(txtRes)) {
    for (const chunks of txtRes) {
      records.push({
        type: 'TXT',
        name: normalizedDomain,
        content: chunks.join(''),
      });
    }
  }

  if (Array.isArray(dmarcRes)) {
    for (const chunks of dmarcRes) {
      records.push({
        type: 'TXT',
        name: `_dmarc.${normalizedDomain}`,
        content: chunks.join(''),
      });
    }
  }

  dkimConfig.tokens.slice(0, 3).forEach((token, idx) => {
    const cnames = cnameResults[idx];
    if (Array.isArray(cnames)) {
      for (const target of cnames) {
        records.push({
          type: 'CNAME',
          name: `${token}._domainkey.${normalizedDomain}`,
          content: target,
        });
      }
    }
  });


  return records;
}

function buildRequiredDnsRecords(
  domain: string,
  dkimConfig: OrgDkimConfig,
  liveRecords: Array<{ type: string; name: string; content: string; priority?: number }> = []
): MailRequiredDnsRecord[] {
  const normalizedDomain = domain.toLowerCase().trim().replace(/\.$/, '');

  const isPresent = (type: string, expectedName: string, expectedContentFragment: string) => {
    const cleanExpectedName = expectedName.toLowerCase().replace(/\.$/, '');
    const cleanExpectedContent = expectedContentFragment.toLowerCase().replace(/\.$/, '');

    return liveRecords.some((r) => {
      if (r.type?.toUpperCase() !== type.toUpperCase()) return false;
      const rName = (r.name || '').toLowerCase().replace(/\.$/, '');
      const nameMatches =
        rName === cleanExpectedName ||
        (cleanExpectedName === normalizedDomain && (rName === '@' || rName === normalizedDomain));
      if (!nameMatches) return false;
      const rContent = (r.content || '').toLowerCase().replace(/\.$/, '');
      return type === 'TXT' ? rContent.includes(cleanExpectedContent) : rContent === cleanExpectedContent;
    });
  };

  // Core Required Record 1: Inbound MX
  const coreRecords: MailRequiredDnsRecord[] = [
    {
      id: 'mx-primary',
      purpose: 'Inbound Mail Routing (MX)',
      type: 'MX',
      name: normalizedDomain,
      content: MAIL_MX_HOST,
      priority: 10,
      ttl: 'Auto',
      verified: isPresent('MX', normalizedDomain, MAIL_MX_HOST) && !hasOtherMailProvider(normalizedDomain, liveRecords),
      required: true,
    },
  ];

  // Core Required Record 2: Outbound DKIM (BYODKIM single TXT or EasyDKIM CNAMEs)
  if (dkimConfig.mode === 'byodkim') {
    const recordName = `${dkimConfig.selector}._domainkey.${normalizedDomain}`;
    const recordContent = `v=DKIM1; k=rsa; p=${dkimConfig.publicKey}`;
    const selectorTxtRecords = liveRecords.filter(
      (record) =>
        record.type === 'TXT' &&
        record.name.toLowerCase().replace(/\.$/, '') === recordName.toLowerCase()
    );
    const matchesActiveDkimKey = (content: string) =>
      content.replace(/^"|"$/g, '').split(';').some((tag) => {
        const match = /^p\s*=\s*(.*)$/.exec(tag.trim());
        return match?.[1].replace(/\s/g, '') === dkimConfig.publicKey;
      });
    const hasMatchingDkim = selectorTxtRecords.some((r) => matchesActiveDkimKey(r.content));
    const hasConflictingDkim = selectorTxtRecords.some(
      (r) => /v\s*=\s*dkim1/i.test(r.content) && !matchesActiveDkimKey(r.content)
    );
    coreRecords.push({
      id: 'txt-dkim-1',
      purpose: 'Outbound Mail Signing (DKIM)',
      type: 'TXT',
      name: recordName,
      content: recordContent,
      ttl: 'Auto',
      verified: Boolean(dkimConfig.publicKey) && hasMatchingDkim && !hasConflictingDkim,
      required: true,
    });
  } else {
    dkimConfig.tokens.slice(0, 3).forEach((token, idx) => {
      const recordName = `${token}._domainkey.${normalizedDomain}`;
      const recordTarget = `${token}.${MAIL_DKIM_TARGET_DOMAIN}`;
      coreRecords.push({
        id: `cname-dkim-${idx + 1}`,
        purpose: `Domain Signing Key #${idx + 1} (DKIM)`,
        type: 'CNAME',
        name: recordName,
        content: recordTarget,
        ttl: 'Auto',
        verified:
          isPresent('CNAME', recordName, recordTarget) ||
          isPresent('CNAME', recordName, `${token}.dkim.amazonses.com`),
        required: true,
      });
    });
  }

  // Optional Deliverability Hardening Records (SPF and DMARC)
  const optionalRecords: MailRequiredDnsRecord[] = [
    {
      id: 'txt-spf',
      purpose: 'Sender Policy Authorization (SPF)',
      type: 'TXT',
      name: normalizedDomain,
      content: `v=spf1 include:${MAIL_SPF_INCLUDE} include:amazonses.com ~all`,
      ttl: 'Auto',
      verified:
        isPresent('TXT', normalizedDomain, `include:${MAIL_SPF_INCLUDE}`) ||
        isPresent('TXT', normalizedDomain, 'include:amazonses.com') ||
        isPresent('TXT', normalizedDomain, 'v=spf1 mx'),
      required: false,
    },
    {
      id: 'txt-dmarc',
      purpose: 'Domain Authentication Policy (DMARC)',
      type: 'TXT',
      name: `_dmarc.${normalizedDomain}`,
      content: 'v=DMARC1; p=quarantine; pct=100;',
      ttl: 'Auto',
      verified: isPresent('TXT', `_dmarc.${normalizedDomain}`, 'v=dmarc1'),
      required: false,
    },
  ];

  return [...coreRecords, ...optionalRecords];
}

function hasOtherMailProvider(domain: string, records: Array<{ type: string; name: string; content: string }>) {
  const expected = MAIL_MX_HOST.toLowerCase().replace(/\.$/, '');
  return records.some((record) => {
    const name = record.name.toLowerCase().replace(/\.$/, '');
    return record.type === 'MX' && (name === domain || name === '@') &&
      record.content.toLowerCase().replace(/\.$/, '') !== expected;
  });
}

function readOrgDkimConfig(orgData: FirebaseFirestore.DocumentData): OrgDkimConfig | null {
  if (orgData.mailDkimMode !== 'byodkim' && !orgData.mailDkimPublicKey &&
      Array.isArray(orgData.mailDkimTokens) && orgData.mailDkimTokens.length === 3) {
    return { mode: 'easydkim', selector: 'revlet', publicKey: '', tokens: orgData.mailDkimTokens };
  }
  if (!orgData.mailDkimPublicKey) return null;
  return {
    mode: 'byodkim',
    selector: orgData.mailDkimSelector || 'revlet',
    publicKey: orgData.mailDkimPublicKey,
    tokens: [],
  };
}

function generateDomainSigningKey() {
  return new Promise<{ publicKey: string; privateKey: string }>((resolve, reject) => {
    crypto.generateKeyPair('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    }, (error, publicKey, privateKey) => {
      if (error) reject(error);
      else resolve({ publicKey: publicKey.toString('base64'), privateKey: privateKey.toString('base64') });
    });
  });
}

async function prepareOrgDkimConfig(orgId: string, orgData: FirebaseFirestore.DocumentData): Promise<OrgDkimConfig> {
  const configured = readOrgDkimConfig(orgData);
  if (configured) return configured;

  const orgRef = adminDb.collection('organizations').doc(orgId);
  const secretRef = orgRef.collection('privateSecrets').doc('dkim');
  const pair = await generateDomainSigningKey();

  return adminDb.runTransaction(async (tx) => {
    const freshOrg = await tx.get(orgRef);
    if (!freshOrg.exists) throw new Error('Organization is unavailable.');
    const current = readOrgDkimConfig(freshOrg.data() || {});
    if (current) return current;
    const secret = (await tx.get(secretRef)).data();
    const selector = secret?.selector || 'revlet';
    const publicKey = secret?.publicKey || pair.publicKey;
    const hasPrivateKey = Boolean(secret?.privateKeyEncrypted?.ciphertext || secret?.privateKey);
    if (!secret?.publicKey || !hasPrivateKey) {
      if (secret?.publicKey || hasPrivateKey) throw new Error('Domain signing configuration needs repair.');
      tx.set(secretRef, {
        publicKey: pair.publicKey,
        privateKeyEncrypted: encryptToken(pair.privateKey),
        selector,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    tx.update(orgRef, { mailDkimSelector: selector, mailDkimPublicKey: publicKey });
    return { mode: 'byodkim', selector, publicKey, tokens: [] };
  });
}

function normalizeDomain(value: unknown): string {
  if (typeof value !== 'string') return '';
  const raw = value.trim().replace(/\.$/, '').toLowerCase();
  if (/[\s:/\\?#@%]/.test(raw)) return '';
  const domain = domainToASCII(raw);
  return domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)
    ? domain : '';
}

async function preparePrimaryDomain(accountId: string, domain: string) {
  const accountRef = adminDb.collection('organizations').doc(accountId);
  const domainRef = accountRef.collection('domains').doc(domain);
  const token = crypto.randomBytes(32).toString('hex');
  return adminDb.runTransaction(async tx => {
    const [accountSnap, domainSnap] = await tx.getAll(accountRef, domainRef);
    const account = accountSnap.data();
    if (!account || normalizeDomain(account.primaryDomain || account.domain) !== domain ||
        (account.primaryDomainId && account.primaryDomainId !== domain)) {
      throw new Error('The primary domain changed. Reload the domain setup.');
    }
    if (domainSnap.exists) return domainSnap.get('verificationToken') as string;
    const now = new Date().toISOString();
    tx.create(domainRef, {
      id: domain, domain, role: 'primary', status: 'pending_verification',
      verificationToken: token, ownershipVerifiedAt: null,
      dnsStatus: { ownershipTxt: false, mx: false, spf: false, dkim: false, dmarc: false, lastCheckedAt: null },
      dkimMode: 'byodkim', dkimSelector: '', dkimPublicKey: '', dkimTokens: [],
      sesIdentityCreated: false, stalwartDomainId: null,
      catchAllUserId: account.mailCatchAllUserId ?? null, catchAllEmail: account.mailCatchAllEmail ?? null,
      createdAt: now, updatedAt: now,
    });
    tx.update(accountRef, { primaryDomain: domain, primaryDomainId: domain });
    return token;
  });
}

async function verifyDomainOwnership(accountId: string, domain: string, token: string) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) return false;
  const accountRef = adminDb.collection('organizations').doc(accountId);
  const domainRef = accountRef.collection('domains').doc(domain);
  const bindingRef = adminDb.collection('mailDomainBindings').doc(domain);
  const published = await dns.resolveTxt(`_revlet-verify.${domain}`).catch(() => []);
  if (!published.some(record => record.join('') === `revlet-verify=${token}`)) return false;

  await adminDb.runTransaction(async tx => {
    const [account, record, binding] = await tx.getAll(accountRef, domainRef, bindingRef);
    const matching = await tx.get(adminDb.collection('organizations').where('domain', '==', domain));
    const primary = record.get('role') === 'primary';
    if (!account.exists || !record.exists || record.get('status') === 'suspended' ||
        ['suspended', 'pending deletion'].includes(String(account.get('status')).toLowerCase()) ||
        (primary ? account.get('primaryDomainId') !== record.id : !isMailAccountActive(account.data())) ||
        record.get('verificationToken') !== token ||
        (binding.exists && binding.get('orgId') !== accountId) ||
        matching.docs.some(doc => doc.id !== accountId && doc.get('mailServiceActive') === true)) {
      throw new Error('The domain could not be bound to this workspace.');
    }

    const now = new Date().toISOString();
    const active = record.get('status') === 'active';
    tx.set(bindingRef, {
      orgId: accountId, domainId: record.id, status: active ? 'active' : 'verified',
      verifiedAt: binding.get('verifiedAt') || now, sesIdentityCreated: binding.get('sesIdentityCreated') === true,
    }, { merge: true });
    tx.update(domainRef, {
      status: active ? 'active' : 'verified',
      ownershipVerifiedAt: record.get('ownershipVerifiedAt') || now,
      'dnsStatus.ownershipTxt': true, updatedAt: now,
    });
  });
  return true;
}

export async function getMailServiceState(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { orgData, permissions, isOwner, domainScope } = await verifyUserAccountAccess(idToken, orgId, [
      'Email: Read', 'Email: Add', 'Email: Admin', 'Accounts: Read', 'Accounts: Write',
      'Groups: Read', 'Groups: Write', 'SharedInboxes: Read', 'SharedInboxes: Write',
      'Domains: Read', 'Domains: Manage', 'Billing: Read', 'Billing: Manage', 'Security: Admin', 'Compliance: Admin',
    ], { scopedDirectoryRead: true });
    const domain = normalizeDomain(orgData.primaryDomain || orgData.domain);
    const primaryInScope = domainScope.mode === 'all' || domainScope.domains.includes(domain);
    const canManagePrimaryDns = primaryInScope && hasOrgPermission(permissions, ['Email: Admin', 'Domains: Manage']);
    const canManageMailService = domainScope.mode === 'all' && canManagePrimaryDns;
    const canViewBilling = domainScope.mode === 'all' && hasOrgPermission(permissions, ['Email: Admin', 'Billing: Read', 'Billing: Manage']);
    let dkimConfig = readOrgDkimConfig(orgData);
    if (!dkimConfig && domain && canManagePrimaryDns) {
      dkimConfig = await prepareOrgDkimConfig(orgId, orgData);
    }
    let domainRecord = domain ? (await adminDb.collection('organizations').doc(orgId).collection('domains').doc(domain).get()).data() : undefined;
    if (!domainRecord?.verificationToken && !orgData.mailServiceActive && domain && canManagePrimaryDns) {
      const verificationToken = await preparePrimaryDomain(orgId, domain);
      domainRecord = { ...domainRecord, verificationToken };
    }
    const ownershipRecord: MailRequiredDnsRecord | undefined = !orgData.mailServiceActive && canManagePrimaryDns && domainRecord?.verificationToken
      ? { id: 'txt-ownership', purpose: 'Domain ownership', type: 'TXT', name: `_revlet-verify.${domain}`,
          content: `revlet-verify=${domainRecord.verificationToken}`, ttl: 'Auto', verified: !!domainRecord.ownershipVerifiedAt, required: true }
      : undefined;
    const liveRecords = dkimConfig && domain && primaryInScope ? await resolvePublicDnsRecords(domain, dkimConfig) : [];
    const requiredDnsRecords = dkimConfig && primaryInScope ? buildRequiredDnsRecords(domain, dkimConfig, liveRecords) : [];
    const rolling = readMailQuota(orgData, new Date());

    const domainUsage = canViewBilling ? await adminDb.collection('organizations').doc(orgId).collection('mailDomainUsage')
      .where('month', '==', rolling.month).get() : null;
    return {
      success: true,
      data: {
        mailImapPopEnabled: orgData.mailImapPopEnabled !== false,
        mailImapPopAllowUserOverride: orgData.mailImapPopAllowUserOverride !== false,
        mailImapPopDefaults: orgData.mailImapPopDefaults || null,
        mailServiceActive: Boolean(orgData.mailServiceActive),
        canManageMailService,
        canManageMailbox: hasOrgPermission(permissions, ['Email: Admin', 'Accounts: Write', 'Accounts: ResetPassword', 'Accounts: Suspend', 'Accounts: Delete', 'Aliases: Manage']),
        canManageGroups: hasOrgPermission(permissions, ['Email: Admin', 'Groups: Write']),
        canManageConfiguration: domainScope.mode === 'all' && hasOrgPermission(permissions, 'Email: Admin'),
        canManageBilling: domainScope.mode === 'all' && (isOwner || hasOrgPermission(permissions, ['Org: Admin', 'Email: Admin', 'Billing: Manage'])),
        canViewBilling,
        domainUsage: domainUsage?.docs.map(item => ({
          domain: String(item.get('domain') || item.id),
          sent: Math.max(0, Number(item.get('sent')) || 0),
        })).sort((left, right) => left.domain.localeCompare(right.domain)) ?? [],
        canViewCompliance: domainScope.mode === 'all' && hasOrgPermission(permissions, ['Email: Admin', 'Security: Admin', 'Compliance: Admin']),
        isPaid: resolveOrgPlanTier(orgData) === 'pro',
        overagesEnabled: canViewBilling && rolling.overagesEnabled,
        ownershipReady: Boolean(orgData.mailServiceActive || domainRecord?.ownershipVerifiedAt),
        canCreateMailAccounts: hasOrgPermission(permissions, ["Email: Add", "Email: Admin", "Accounts: Write"]),
        canDeactivateMailService: isOwner,
        canInviteTeamMembers: domainScope.mode === 'all' && hasOrgPermission(permissions, "Org: Admin"),
        domain,
        monthlyOutboundLimit: canViewBilling ? orgData.mailMonthlyLimit ?? 1000 : 0,
        dailyOutboundLimit: canViewBilling ? orgData.mailDailyLimit ?? 100 : 0,
        monthlySentCount: canViewBilling ? rolling.monthly : 0,
        dailySentCount: canViewBilling ? rolling.daily : 0,
        monthlyOverageSent: canViewBilling ? rolling.monthlyOverage : 0,
        catchAllUserId: primaryInScope ? orgData.mailCatchAllUserId || null : null,
        catchAllEmail: primaryInScope ? orgData.mailCatchAllEmail || null : null,
        catchAllSyncStatus: orgData.mailCatchAllSyncStatus === 'pending' || orgData.mailCatchAllSyncStatus === 'failed'
          ? orgData.mailCatchAllSyncStatus as 'pending' | 'failed' : 'active' as const,
        mailDeactivatedAt: orgData.mailDeactivatedAt || null,
        mailPurgeScheduledAt: orgData.mailPurgeScheduledAt || null,
        requiredDnsRecords: ownershipRecord ? [ownershipRecord, ...requiredDnsRecords] : requiredDnsRecords,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to load Email Service configuration.', 'email-service');
  }
}

export async function activateMailService(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserAccountAccess(idToken, orgId, ['Domains: Manage', 'Email: Admin']);
    const domain = normalizeDomain(orgData.primaryDomain || orgData.domain);
    if (!domain) {
      return { success: false, error: 'Organization does not have a valid domain configured.' };
    }

    releaseRouting = await reserveMailRoutingChange(orgId);
    const accountRef = adminDb.collection('organizations').doc(orgId);
    const domainRef = accountRef.collection('domains').doc(domain);
    const bindingRef = adminDb.collection('mailDomainBindings').doc(domain);
    const [domainSnapshot, binding] = await adminDb.getAll(domainRef, bindingRef);
    if (binding.get('orgId') !== orgId || (!orgData.mailServiceActive && !domainSnapshot.get('ownershipVerifiedAt'))) {
      return { success: false, error: 'Verify domain ownership before activating email.' };
    }

    const dkimConfig = readOrgDkimConfig(orgData);
    if (!dkimConfig) return { success: false, error: 'Prepare DNS records before activating Email Service.' };

    const livePublic = await resolvePublicDnsRecords(domain, dkimConfig, true);
    const required = buildRequiredDnsRecords(domain, dkimConfig, livePublic).filter((record) => record.required !== false);
    if (hasOtherMailProvider(domain, livePublic)) {
      return { success: false, error: 'Another mail provider is still published in DNS. Review your MX records before activating.' };
    }
    if (!required.every((record) => record.verified)) {
      return { success: false, error: 'Public DNS has not verified the required MX and DKIM records yet. Publish them and check again.' };
    }

    if (!(await verifySesEventDestination())) {
      return { success: false, error: 'The SES delivery event destination could not be verified. Contact support before activating.' };
    }

    if (dkimConfig.mode === 'byodkim') {
      const secret = (await adminDb.collection('organizations').doc(orgId).collection('privateSecrets').doc('dkim').get()).data();
      const dkimPrivateKey = secret?.privateKeyEncrypted?.ciphertext
        ? decryptToken(secret.privateKeyEncrypted)
        : secret?.privateKey;
      if (!dkimPrivateKey || secret?.publicKey !== dkimConfig.publicKey) {
        return { success: false, error: 'Domain signing configuration needs repair. Contact support before activating.' };
      }
      if (!(await provisionAwsSesByoDkim(orgId, domain, dkimConfig.selector, dkimPrivateKey, orgData.mailSesIdentityProvisioned === true))) {
        return { success: false, error: 'The sending provider has not verified this domain. Check again shortly. If verification remains pending, contact support.' };
      }
    }

    if (dkimConfig.mode === 'easydkim') {
      const verified = await callAwsSesV2Api('GET', `/v2/email/identities/${encodeURIComponent(domain)}`);
      if (!verified.ok || verified.data?.VerifiedForSendingStatus !== true ||
          verified.data?.DkimAttributes?.SigningEnabled !== true || verified.data?.DkimAttributes?.Status !== 'SUCCESS' ||
          verified.data?.ConfigurationSetName !== SES_CONFIGURATION_SET) {
        return { success: false, error: 'SES has not verified DKIM and event publishing for this domain.' };
      }
    }

    // Ensure domain principal exists on Stalwart Mail Server (disable Stalwart Auto-DKIM when SES BYODKIM signs outbound)
    const stalwartDomainId = await syncStalwartDomainPrincipal(domain, {
      disableAutoDkim: dkimConfig.mode === 'byodkim',
    });

    // Re-enable any active mailboxes paused during prior deactivation
    const existingUsersSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .where('status', 'in', ['active', 'paused'])
      .get();
    for (const uDoc of existingUsersSnap.docs) {
      const uData = uDoc.data() || {};
      if (uData.primaryEmail) {
        const accountPrincipalId = await syncStalwartUserPrincipal({
          primaryEmail: uData.primaryEmail,
          displayName: uData.displayName || uData.firstName || '',
          orgUnitPath: uData.orgUnitPath || '/',
          aliases: Array.isArray(uData.aliases) ? uData.aliases : [],
          domain,
          isCatchAllTarget: orgData.mailCatchAllUserId === uDoc.id,
          allowInactiveAccount: true,
          paused: uData.status === 'paused',
          disabled: false,
          expectedPrincipalId: uData.stalwartAccountId || null,
        });
        if (uData.stalwartProvisioned === false && accountPrincipalId) {
          await uDoc.ref.update({ stalwartProvisioned: true, stalwartAccountId: accountPrincipalId });
        }
      }
    }

    const lifecycleBatch = adminDb.batch();
    if (domainSnapshot.exists) {
      lifecycleBatch.update(domainRef, {
        status: 'active', stalwartDomainId, sesIdentityCreated: true, updatedAt: new Date().toISOString(),
        dnsStatus: {
          ownershipTxt: Boolean(domainSnapshot.get('ownershipVerifiedAt')),
          mx: required.some(record => record.type === 'MX' && record.verified),
          dkim: required.some(record => record.id.includes('dkim') && record.verified),
          spf: buildRequiredDnsRecords(domain, dkimConfig, livePublic).some(record => record.id === 'txt-spf' && record.verified),
          dmarc: buildRequiredDnsRecords(domain, dkimConfig, livePublic).some(record => record.id === 'txt-dmarc' && record.verified),
          lastCheckedAt: new Date().toISOString(),
        },
      });
      lifecycleBatch.update(bindingRef, { status: 'active' });
    }
    lifecycleBatch.update(accountRef, {
      mailServiceActive: true,
      mailLifecycleState: 'active',
      emailForwardingActive: false,
      emailRoutingActive: false,
      emailServiceActive: false,
      mailMonthlyLimit: orgData.mailMonthlyLimit ?? 1000,
      mailDailyLimit: orgData.mailDailyLimit ?? 100,
      mailMonthlySent: orgData.mailMonthlySent ?? 0,
      mailDailySent: orgData.mailDailySent ?? 0,
      mailCatchAllUserId: orgData.mailCatchAllUserId ?? null,
      mailCatchAllEmail: orgData.mailCatchAllEmail ?? null,
      mailDeactivatedAt: null,
      mailPurgeScheduledAt: null,
      mailActivatedAt: FieldValue.serverTimestamp(),
      updatedAt: new Date().toISOString(),
    });
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId);
    await lifecycleBatch.commit();
    await invalidateOrgCache(orgId);
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'domains' }));

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_SERVICE_ACTIVATED',
      target: domain,
    });

    return { success: true };
  } catch (error: any) {
    return actionFailure(error, 'Failed to activate Email Service.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function deactivateMailService(idToken: string, orgId: string, stepUpToken?: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { uid, email, isOwner, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    if (!isOwner) {
      return {
        success: false,
        error: 'Unauthorized: Only the organization owner can deactivate Email Service.',
      };
    }

    assertStepUpMfa(uid, stepUpToken);
    const nowMs = Date.now();
    const deactivatedAt = new Date(nowMs).toISOString();
    const purgeScheduledAt = new Date(nowMs + FOURTEEN_DAYS_MS).toISOString();
    const domain = String(orgData.domain || '').toLowerCase().replace(/\.$/, '').trim();

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const usersSnap = await orgRef.collection('mailUsers').get();

    // Immediately pause all active mailboxes at the provider boundary and fail closed if any pause fails
    const pauseFailures: string[] = [];
    for (const uDoc of usersSnap.docs) {
      const uData = uDoc.data() || {};
      if (uData.primaryEmail && domain) {
        try {
          await syncStalwartUserPrincipal({
            primaryEmail: uData.primaryEmail,
            displayName: uData.displayName || uData.firstName || '',
            orgUnitPath: uData.orgUnitPath || '/',
            aliases: Array.isArray(uData.aliases) ? uData.aliases : [],
            domain,
            isCatchAllTarget: false,
            disabled: true,
            expectedPrincipalId: uData.stalwartAccountId || null,
          });
        } catch (err: any) {
          pauseFailures.push(`${uData.primaryEmail}: Provider pause failed.`);
        }
      }
    }
    if (pauseFailures.length > 0) {
      return {
        success: false,
        error: `Failed to pause ${pauseFailures.length} mailbox(es) on the mail server. Retry deactivation.`,
      };
    }
    for (let i = 0; i < usersSnap.docs.length; i += 400) {
      const batch = adminDb.batch();
      usersSnap.docs.slice(i, i + 400).forEach((uDoc) => {
        batch.update(uDoc.ref, {
          sessionRevokedAt: nowMs,
      sessionsRevokedAt: nowMs,
          updatedAt: deactivatedAt,
        });
      });
      await batch.commit();
    }

    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(orgRef, {
      mailServiceActive: false,
      mailLifecycleState: 'scheduled_for_deletion',
      mailDeactivatedAt: deactivatedAt,
      mailPurgeScheduledAt: purgeScheduledAt,
      mailPurgeCompletedAt: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    const deviceJob = enqueueDeviceSync(lifecycleBatch, orgId);
    await lifecycleBatch.commit();
    await invalidateOrgCache(orgId);
    await processDeviceSync(deviceJob).catch(() => log('warn', 'Mailbox synchronization queued', { action: 'domains' }));

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_SERVICE_DEACTIVATED',
      target: orgData.domain || orgId,
      metadata: { deactivatedAt, purgeScheduledAt },
    });

    return { success: true, data: { deactivatedAt, purgeScheduledAt } };
  } catch (error: any) {
    return actionFailure(error, 'Failed to deactivate Email Service.', 'email-service');
  }
}

export async function syncMailDnsRecords(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing workspace ID.' };
  try {
    const { uid, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Domains: Manage', 'Email: Admin'], { scopedDirectoryRead: true });
    const rateLimit = await enforceRateLimit({ key: uid, bucket: 'mailDomainVerification', limit: 10, windowSec: 60 });
    if (!rateLimit.allowed) return { success: false, error: 'Too many DNS checks. Try again in a minute.' };
    const domain = normalizeDomain(orgData.primaryDomain || orgData.domain);
    assertAccountDomainScope(domainScope, [domain]);
    if (!domain) return { success: false, error: 'Configure a primary domain first.' };
    const dkimConfig = await prepareOrgDkimConfig(orgId, orgData);
    const domainRef = adminDb.collection('organizations').doc(orgId).collection('domains').doc(domain);
    let ownershipVerified = orgData.mailServiceActive === true;
    if (!ownershipVerified) {
      const token = await preparePrimaryDomain(orgId, domain);
      const record = await domainRef.get();
      ownershipVerified = Boolean(record.get('ownershipVerifiedAt')) || await verifyDomainOwnership(orgId, domain, token);
    }

    const livePublic = await resolvePublicDnsRecords(domain, dkimConfig, true);
    const verifiedRecords = buildRequiredDnsRecords(domain, dkimConfig, livePublic);
    if (ownershipVerified || !orgData.mailServiceActive) {
      const record = await domainRef.get();
      if (record.exists) await domainRef.update({
        dkimMode: dkimConfig.mode, dkimSelector: dkimConfig.selector,
        dkimPublicKey: dkimConfig.publicKey, dkimTokens: dkimConfig.tokens,
        'dnsStatus.mx': verifiedRecords.some(item => item.type === 'MX' && item.verified),
        'dnsStatus.spf': verifiedRecords.some(item => item.id === 'txt-spf' && item.verified),
        'dnsStatus.dkim': verifiedRecords.filter(item => item.id.includes('dkim')).every(item => item.verified),
        'dnsStatus.dmarc': verifiedRecords.some(item => item.id === 'txt-dmarc' && item.verified),
        'dnsStatus.lastCheckedAt': new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      success: true,
      data: {
        verifiedCount: verifiedRecords.filter(record => record.verified).length + Number(!orgData.mailServiceActive && ownershipVerified),
        totalCount: verifiedRecords.length + Number(!orgData.mailServiceActive),
      },
    };
  } catch (error: unknown) {
    return actionFailure(error, 'Failed to verify public DNS records.', 'email-service');
  }
}

export async function listAccountDomains(idToken: string, accountId: string) {
  try {
    const { orgData, permissions, domainScope } = await verifyUserAccountAccess(idToken, accountId, [
      'Email: Read', 'Email: Add', 'Email: Admin', 'Domains: Read', 'Domains: Manage',
      'Accounts: Read', 'Accounts: Write', 'Aliases: Manage', 'Groups: Write', 'SharedInboxes: Write',
    ], { scopedDirectoryRead: true });
    const records = await adminDb.collection('organizations').doc(accountId).collection('domains').get();
    const canManage = hasOrgPermission(permissions, ['Email: Admin', 'Domains: Manage']);
    const data = records.docs.filter(doc => domainScope.mode === 'all' || domainScope.domains.includes(doc.id)).map(doc => {
      const record = doc.data();
      const configuration: OrgDkimConfig = {
        mode: record.dkimMode, selector: record.dkimSelector,
        publicKey: record.dkimPublicKey, tokens: record.dkimTokens,
      };
      const dnsRecords = record.dkimPublicKey || record.dkimTokens?.length
        ? buildRequiredDnsRecords(record.domain, configuration).map(item => ({
            ...item,
            verified: record.dnsStatus?.[item.type === 'MX' ? 'mx' : item.id === 'txt-spf'
              ? 'spf' : item.id === 'txt-dmarc' ? 'dmarc' : 'dkim'] === true,
          })) : [];
      if (canManage && record.verificationToken && !record.ownershipVerifiedAt) dnsRecords.unshift({
        id: 'txt-ownership', purpose: 'Domain ownership', type: 'TXT',
        name: `_revlet-verify.${record.domain}`, content: `revlet-verify=${record.verificationToken}`,
        ttl: 'Auto', verified: false, required: true,
      });
      return {
        domain: String(record.domain), role: String(record.role), status: String(record.status),
        records: dnsRecords,
      };
    });
    return { success: true as const, data, canAddDomains: domainScope.mode === 'all' && canManage && isMailAccountActive(orgData), canVerifyDomains: canManage };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not load workspace domains.', 'email-service');
  }
}

export async function addAccountDomain(idToken: string, accountId: string, input: string, role: 'secondary' | 'alias') {
  try {
    const { uid, orgData } = await verifyUserAccountAccess(idToken, accountId, ['Domains: Manage', 'Email: Admin']);
    if (!isMailAccountActive(orgData)) return { success: false, error: 'Activate the primary domain before adding a domain.' };
    const domain = normalizeDomain(input);
    if (!domain || domain === primaryMailDomain(orgData) || !['secondary', 'alias'].includes(role)) {
      return { success: false, error: 'Enter a different valid domain name.' };
    }
    const limit = await enforceRateLimit({ key: uid, bucket: 'mailAddDomain', limit: 5, windowSec: 60 });
    if (!limit.allowed) return { success: false, error: 'Too many attempts. Try again in a minute.' };
    const accountRef = adminDb.collection('organizations').doc(accountId);
    const domainRef = accountRef.collection('domains').doc(domain);
    const bindingRef = adminDb.collection('mailDomainBindings').doc(domain);
    const secretRef = accountRef.collection('privateSecrets').doc(`dkim_${domain}`);
    const key = await generateDomainSigningKey();
    const now = new Date().toISOString();
    const created = await adminDb.runTransaction(async tx => {
      const [account, existing, binding] = await tx.getAll(accountRef, domainRef, bindingRef);
      if (!isMailAccountActive(account.data()) || existing.exists || binding.exists) return false;
      tx.create(domainRef, {
        id: domain, domain, role, status: 'pending_verification',
        verificationToken: crypto.randomBytes(32).toString('hex'), ownershipVerifiedAt: null,
        dnsStatus: { ownershipTxt: false, mx: false, spf: false, dkim: false, dmarc: false, lastCheckedAt: null },
        dkimMode: 'byodkim', dkimSelector: 'revlet', dkimPublicKey: key.publicKey, dkimTokens: [],
        sesIdentityCreated: false, stalwartDomainId: null, catchAllUserId: null, catchAllEmail: null,
        createdAt: now, updatedAt: now,
      });
      tx.set(secretRef, { publicKey: key.publicKey, privateKeyEncrypted: encryptToken(key.privateKey), selector: 'revlet' });
      return true;
    });
    return created ? { success: true as const } : { success: false, error: 'This domain is already registered or the workspace is unavailable.' };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not add the domain.', 'email-service');
  }
}

export async function verifyAdditionalAccountDomain(idToken: string, accountId: string, input: string) {
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const domain = normalizeDomain(input);
    const { uid, orgData } = await verifyUserAccountAccess(idToken, accountId, ['Domains: Manage', 'Email: Admin'], { targetDomain: domain });
    if (!domain || domain === primaryMailDomain(orgData) || !isMailAccountActive(orgData)) {
      return { success: false, error: 'An active workspace and an additional domain are required.' };
    }
    const limit = await enforceRateLimit({ key: uid, bucket: 'mailDomainVerification', limit: 10, windowSec: 60 });
    if (!limit.allowed) return { success: false, error: 'Too many DNS checks. Try again in a minute.' };

    releaseRouting = await reserveMailRoutingChange(accountId);
    const accountRef = adminDb.collection('organizations').doc(accountId);
    const domainRef = accountRef.collection('domains').doc(domain);
    const bindingRef = adminDb.collection('mailDomainBindings').doc(domain);
    const record = (await domainRef.get()).data();
    if (!record || !['secondary', 'alias'].includes(record.role) || record.status === 'suspended') {
      return { success: false, error: 'This domain is unavailable.' };
    }
    if (!record.ownershipVerifiedAt && !await verifyDomainOwnership(accountId, domain, record.verificationToken)) {
      return { success: false, error: 'The ownership TXT record is missing. Publish it and try again.' };
    }
    const configuration: OrgDkimConfig = { mode: 'byodkim', selector: record.dkimSelector, publicKey: record.dkimPublicKey, tokens: [] };
    const secret = (await accountRef.collection('privateSecrets').doc(`dkim_${domain}`).get()).data();
    if (!secret?.privateKeyEncrypted || secret.publicKey !== configuration.publicKey) {
      return { success: false, error: 'Domain signing configuration needs repair.' };
    }
    const liveRecords = await resolvePublicDnsRecords(domain, configuration, true);
    if (hasOtherMailProvider(domain, liveRecords)) {
      return { success: false, error: 'Another mail provider is still published in DNS. Review the MX records before activating.' };
    }
    if (!await verifySesEventDestination()) {
      return { success: false, error: 'The sending provider is unavailable. Contact support.' };
    }
    const [sesReady, stalwartDomainId] = await Promise.all([
      provisionAwsSesByoDkim(accountId, domain, configuration.selector, decryptToken(secret.privateKeyEncrypted), false),
      syncStalwartDomainPrincipal(domain, { disableAutoDkim: true }),
    ]);
    const checks = buildRequiredDnsRecords(domain, configuration, liveRecords);
    const now = new Date().toISOString();
    const dnsStatus = {
      ownershipTxt: true,
      mx: checks.some(item => item.type === 'MX' && item.verified),
      spf: checks.some(item => item.id === 'txt-spf' && item.verified),
      dkim: checks.some(item => item.id === 'txt-dkim-1' && item.verified),
      dmarc: checks.some(item => item.id === 'txt-dmarc' && item.verified),
      lastCheckedAt: now,
    };
    const ready = sesReady && dnsStatus.mx && dnsStatus.spf && dnsStatus.dkim && dnsStatus.dmarc;
    await adminDb.runTransaction(async tx => {
      const [account, current, binding] = await tx.getAll(accountRef, domainRef, bindingRef);
      if (!isMailAccountActive(account.data()) || current.get('status') === 'suspended' || binding.get('orgId') !== accountId || binding.get('domainId') !== domain ||
          !current.get('ownershipVerifiedAt') || current.get('dkimPublicKey') !== configuration.publicKey) {
        throw new Error('Workspace or binding changed during verification.');
      }
      const activate = ready || current.get('status') === 'active';
      tx.update(domainRef, {
        dnsStatus, status: activate ? 'active' : 'verified', stalwartDomainId,
        sesIdentityCreated: binding.get('sesIdentityCreated') === true, updatedAt: now,
      });
      if (ready) tx.update(bindingRef, { status: 'active' });
    });
    return { success: true as const, data: { ready } };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not verify the domain. Check your DNS records and try again.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function removeAccountDomain(idToken: string, accountId: string, input: string, stepUpToken?: string) {
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const domain = normalizeDomain(input);
    const { uid, orgData } = await verifyUserAccountAccess(idToken, accountId, ['Domains: Manage', 'Email: Admin']);
    assertStepUpMfa(uid, stepUpToken);
    if (!domain || domain === primaryMailDomain(orgData)) return { success: false, error: 'Only additional domains can be removed here.' };
    releaseRouting = await reserveMailRoutingChange(accountId);
    const account = adminDb.collection('organizations').doc(accountId);
    const recordRef = account.collection('domains').doc(domain);
    const bindingRef = adminDb.collection('mailDomainBindings').doc(domain);
    const secretRef = account.collection('privateSecrets').doc(`dkim_${domain}`);
    const [record, binding] = await adminDb.getAll(recordRef, bindingRef);
    if (!record.exists) return { success: true as const };
    if (record.get('role') === 'primary') return { success: false, error: 'The primary domain cannot be removed.' };

    const entities = await Promise.all(['mailUsers', 'mailSharedMailboxes', 'mailGroups'].map(collection => account.collection(collection).get()));
    const usesDomain = entities.some(snapshot => snapshot.docs.some(document => {
      const data = document.data();
      const addresses = [
        data.primaryEmail, data.email, data.groupEmail,
        ...(Array.isArray(data.aliases) ? data.aliases : []),
        ...(Array.isArray(data.memberEmails) ? data.memberEmails : []),
        ...(Array.isArray(data.delegates) ? data.delegates.map(delegate => delegate?.email) : []),
      ];
      return addresses.some(value => typeof value === 'string' && value.toLowerCase().endsWith(`@${domain}`));
    }));
    if (usesDomain) return { success: false, error: 'Remove or move all mailboxes, aliases, and recipients on this domain first.' };

    const owned = binding.get('orgId') === accountId && binding.get('domainId') === domain;
    if (owned) {
      const batch = adminDb.batch();
      batch.update(recordRef, { status: 'suspended', updatedAt: new Date().toISOString() });
      batch.update(bindingRef, { status: 'verified' });
      await batch.commit();
      const domains = await callStalwartJmap([['x:Domain/get', { accountId: 'b', ids: null }, 'domains']]);
      const list = domains.find(([method, , tag]) => method === 'x:Domain/get' && tag === 'domains')?.[1]?.list;
      if (!Array.isArray(list)) throw new Error('Provider domain inventory unavailable.');
      const provider = list.find(item => item.name?.toLowerCase() === domain);
      if (provider?.id) {
        if (record.get('stalwartDomainId') && record.get('stalwartDomainId') !== provider.id) {
          throw new Error('Provider domain identity changed.');
        }
        const outcome = await callStalwartJmap([['x:Domain/set', { accountId: 'b', destroy: [provider.id] }, 'remove']]);
        if (!outcome.find(([method, , tag]) => method === 'x:Domain/set' && tag === 'remove')?.[1]?.destroyed?.includes(provider.id)) {
          throw new Error('Provider did not remove the domain.');
        }
      }
      const sendingPath = `/v2/email/identities/${encodeURIComponent(domain)}`;
      const sending = await callAwsSesV2Api('GET', sendingPath);
      if (!sending.ok && sending.status !== 404) throw new Error('Could not inspect the sending identity.');
      const tagged = Array.isArray(sending.data?.Tags) &&
        sending.data.Tags.some((tag: { Key: string; Value: string }) => tag.Key === 'RevletOrgId' && tag.Value === accountId);
      if (sending.ok && tagged) {
        const removed = await callAwsSesV2Api('DELETE', sendingPath);
        if (!removed.ok && removed.status !== 404) throw new Error('Could not remove the sending identity.');
      }
    }
    await adminDb.runTransaction(async tx => {
      const current = await tx.get(bindingRef);
      if (current.get('orgId') === accountId && current.get('domainId') === domain) tx.delete(bindingRef);
      tx.delete(secretRef);
      tx.delete(recordRef);
    });
    return { success: true as const };
  } catch (error: unknown) {
    return actionFailure(error, 'Could not remove the domain. Review provider status and retry.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function updateMailCatchAll(
  idToken: string,
  orgId: string,
  catchAllUserId: string | null
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    const domain = await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);
    const previousCatchAllUserId: string | null = orgData.mailCatchAllUserId || null;

    let catchAllEmail: string | null = null;
    let resolvedUserId: string | null = null;
    let nextTargetData: FirebaseFirestore.DocumentData | null = null;

    if (catchAllUserId) {
      const userDoc = await adminDb
        .collection('organizations')
        .doc(orgId)
        .collection('mailUsers')
        .doc(catchAllUserId)
        .get();

      if (!userDoc.exists) {
        return { success: false, error: 'Selected fallback account does not exist.' };
      }
      const userData = userDoc.data()!;
      if (userData.status !== 'active' || !String(userData.primaryEmail || '').endsWith(`@${domain}`)) {
        return { success: false, error: 'Select an active mailbox on the primary domain.' };
      }
      resolvedUserId = userDoc.id;
      catchAllEmail = userData.primaryEmail;
      nextTargetData = userData;
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const routingAttempt = crypto.randomUUID();
    const orgUsers = orgRef.collection('mailUsers');
    const oldTarget = previousCatchAllUserId && previousCatchAllUserId !== resolvedUserId
      ? (await orgUsers.doc(previousCatchAllUserId).get()).data() : undefined;
    const routeMailbox = async (data: FirebaseFirestore.DocumentData, value: boolean) => {
      if (!data.stalwartAccountId) throw new Error('The catch-all mailbox has no confirmed mail server account.');
      const accountId = await syncStalwartUserPrincipal({
        primaryEmail: data.primaryEmail,
        displayName: data.displayName || data.firstName,
        orgUnitPath: data.orgUnitPath || '/',
        aliases: Array.isArray(data.aliases) ? data.aliases : [],
        domain,
        isCatchAllTarget: value,
        expectedPrincipalId: data.stalwartAccountId,
      });
      if (!accountId || accountId !== data.stalwartAccountId) throw new Error('The mail server did not confirm the route.');
    };
    await adminDb.runTransaction(async (tx) => {
      const current = (await tx.get(orgRef)).data();
      if (current?.mailCatchAllSyncStatus === 'pending' &&
          Number(current.mailCatchAllRoutingStartedAt || 0) > Date.now() - 120000) {
        throw new Error('A catch-all change is already being applied.');
      }
      if ((current?.mailCatchAllUserId || null) !== previousCatchAllUserId) {
        throw new Error('The active catch-all target changed. Refresh and try again.');
      }
      tx.update(orgRef, { mailCatchAllSyncStatus: 'pending', mailCatchAllRoutingAttempt: routingAttempt,
        mailCatchAllRoutingStartedAt: Date.now() });
    });
    let attemptedRemoval = false;
    let attemptedAddition = false;
    try {
      if (oldTarget) {
        attemptedRemoval = true;
        await routeMailbox(oldTarget, false);
      }
      if (resolvedUserId && nextTargetData) {
        attemptedAddition = resolvedUserId !== previousCatchAllUserId;
        await routeMailbox(nextTargetData, true);
      }
      await adminDb.runTransaction(async (tx) => {
        const current = await tx.get(orgRef);
        if (current.data()?.mailCatchAllRoutingAttempt !== routingAttempt) {
          throw new Error('Another routing change is pending. Refresh and retry.');
        }
        tx.update(orgRef, {
          mailCatchAllUserId: resolvedUserId, mailCatchAllEmail: catchAllEmail,
          mailCatchAllSyncStatus: 'active', updatedAt: FieldValue.serverTimestamp(),
        });
      });
      await invalidateOrgCache(orgId);
    } catch (error) {
      if ((await orgRef.get()).data()?.mailCatchAllRoutingAttempt === routingAttempt) {
        if (attemptedAddition && nextTargetData) await routeMailbox(nextTargetData, false).catch(() => null);
        if (attemptedRemoval && oldTarget) await routeMailbox(oldTarget, true).catch(() => null);
        await adminDb.runTransaction(async (tx) => {
          const current = await tx.get(orgRef);
          if (current.data()?.mailCatchAllRoutingAttempt === routingAttempt) {
            tx.update(orgRef, { mailCatchAllSyncStatus: 'failed' });
          }
        });
      }
      throw error;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_CATCH_ALL_UPDATED',
      target: catchAllEmail || 'DISABLED',
      metadata: { previousCatchAllUserId, catchAllUserId: resolvedUserId },
    });

    return {
      success: true,
      data: {
        catchAllUserId: resolvedUserId,
        catchAllEmail,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to update Catch-All routing.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function setMailImapPopPolicy(
  idToken: string,
  orgId: string,
  enabled: boolean,
  stepUpToken?: string,
  options?: {
    allowUserOverride?: boolean;
    defaults?: {
      popStatus?: 'disabled' | 'all' | 'from_now';
      popDeleteBehavior?: 'keep' | 'mark_read' | 'archive' | 'delete';
      imapEnabled?: boolean;
      imapAutoExpunge?: boolean;
      imapExpungeAction?: 'archive' | 'trash' | 'delete_forever';
      imapFolderSizeLimit?: 'unlimited' | 1000 | 2000 | 5000 | 10000;
    };
  }
) {
  try {
    const { uid, email } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    assertStepUpMfa(uid, stepUpToken);
    if (typeof enabled !== 'boolean') throw new Error('Invalid policy');
    const updateData: {
      mailImapPopEnabled: boolean;
      mailImapPopAllowUserOverride?: boolean;
      mailImapPopDefaults?: Record<string, unknown>;
    } = { mailImapPopEnabled: enabled };
    if (typeof options?.allowUserOverride === 'boolean') {
      updateData.mailImapPopAllowUserOverride = options.allowUserOverride;
    }
    if (options?.defaults && typeof options.defaults === 'object') {
      updateData.mailImapPopDefaults = options.defaults;
    }
    const batch = adminDb.batch();
    batch.update(adminDb.collection('organizations').doc(orgId), updateData);
    const job = enqueueDeviceSync(batch, orgId);
    await batch.commit();
    await invalidateOrgCache(orgId);
    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      target: orgId,
      action: 'MAIL_EXTERNAL_CLIENT_POLICY',
      metadata: {
        enabled,
        ...(typeof options?.allowUserOverride === 'boolean' ? { allowUserOverride: options.allowUserOverride } : {}),
      },
    });
    const deviceSyncPending = !await processDeviceSync(job).catch(() => false);
    return { success: true, deviceSyncPending };
  } catch (error: any) { return actionFailure(error, 'Could not update external client policy.', 'email-service'); }
}
