import { dnsAlert } from '@/lib/mail-incidents';
import { quotaReleases } from '@/lib/mail-usage';
import { hasMailAccess, resolveOrgPlanTier, sendingLimits } from '@/lib/revenuecat-plans';
import { log } from '@/lib/observability/logger';
import { actionFailure } from '@/lib/security/api-error';
import { enqueueDeviceSync, processDeviceSync } from '@/lib/mail-app-passwords';
import crypto from 'crypto';
import dns from 'dns/promises';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { assertStepUpMfa, hasOrgPermission, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { encryptToken, decryptToken } from '@/lib/security/encryption';
import { assertActiveMailDomainBinding, reserveMailRoutingChange, logMailAuditEvent, syncStalwartDomainPrincipal, syncStalwartUserPrincipal, calculateRollingQuota } from '@/lib/mail-internal';
import { callAwsSesV2Api } from '@/lib/revlet-alerts';
import { cache } from '@/lib/cache/upstash';
import { type MailRequiredDnsRecord } from './types';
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
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const check = await callAwsSesV2Api('GET', identityPath);
      if (
        check.ok &&
        check.data?.DkimAttributes?.SigningAttributesOrigin === 'EXTERNAL' &&
        check.data?.DkimAttributes?.SigningEnabled === true &&
        check.data?.VerifiedForSendingStatus === true &&
        check.data?.DkimAttributes?.Status === 'SUCCESS'
      ) {
        return true;
      }
    }
  } else {
    log('error', '[BYODKIM] Could not create sending identity:', { action: 'domains' });
  }
  // The next activation check can confirm the provider has verified the new identity.
  return false;
}

const PUBLIC_DNS_CACHE_TTL_MS = 60_000;
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'] as const;

function isUpstashConfigured() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  return true;
}

function withDnsTimeout<T>(promise: Promise<T>, ms = 4000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('DNS timeout') as NodeJS.ErrnoException;
        err.code = 'ETIMEOUT';
        reject(err);
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isNegativeDnsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENODATA' || code === 'ENOTFOUND';
}

async function resolveAuthoritativeServers(domain: string): Promise<string[]> {
  try {
    const publicResolver = new dns.Resolver({ timeout: 2500, tries: 1 });
    publicResolver.setServers([...PUBLIC_DNS_SERVERS]);
    const nsHosts = await withDnsTimeout(publicResolver.resolveNs(domain), 2500);
    if (!Array.isArray(nsHosts) || nsHosts.length === 0) return [];
    const ipLists = await Promise.all(
      nsHosts.slice(0, 2).map((host) =>
        withDnsTimeout(publicResolver.resolve4(host.replace(/\.$/, '')), 2000).catch(() => [] as string[])
      )
    );
    const ips = Array.from(new Set(ipLists.flat().filter(isPublicIpv4)));
    return ips.slice(0, 2);
  } catch {
    return [];
  }
}

async function resolvePublicDnsRecords(
  domain: string,
  dkimConfig: OrgDkimConfig,
  bypassCache = false,
  onUnavailable?: () => void
): Promise<Array<{ type: string; name: string; content: string; priority?: number }>> {
  const normalizedDomain = domain.toLowerCase().trim().replace(/\.$/, '');
  if (!normalizedDomain) return [];

  const cacheKey =
    dkimConfig.mode === 'byodkim'
      ? `${normalizedDomain}:byodkim:${dkimConfig.selector}:${dkimConfig.publicKey}`
      : `${normalizedDomain}:${dkimConfig.tokens.slice(0, 3).join(',')}`;
  if (!bypassCache && isUpstashConfigured()) {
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
  let hadUnavailableError = false;

  const resolvers: Array<{ resolveMx: typeof dns.resolveMx; resolveTxt: typeof dns.resolveTxt; resolveCname: typeof dns.resolveCname }> = [];
  if (bypassCache) {
    const authIps = await resolveAuthoritativeServers(normalizedDomain);
    if (authIps.length > 0) {
      const authResolver = new dns.Resolver({ timeout: 3000, tries: 1 });
      authResolver.setServers(authIps);
      resolvers.push(authResolver);
    }
  }
  const publicResolver = new dns.Resolver({ timeout: 3500, tries: 2 });
  publicResolver.setServers([...PUBLIC_DNS_SERVERS]);
  resolvers.push(publicResolver);
  resolvers.push(dns);

  const queryWithFallback = async <T>(
    run: (resolver: (typeof resolvers)[number]) => Promise<T>
  ): Promise<T | null> => {
    let sawNegative = false;
    for (const resolver of resolvers) {
      try {
        return await withDnsTimeout(run(resolver), 4500);
      } catch (error) {
        if (isNegativeDnsError(error)) {
          sawNegative = true;
          return null;
        }
      }
    }
    if (!sawNegative) {
      hadUnavailableError = true;
      onUnavailable?.();
    }
    return null;
  };

  if (dkimConfig.mode === 'byodkim') {
    const dkimName = `${dkimConfig.selector}._domainkey.${normalizedDomain}`;
    const [mxRes, txtRes, dmarcRes, dkimTxtRes] = await Promise.all([
      queryWithFallback((r) => r.resolveMx(normalizedDomain)),
      queryWithFallback((r) => r.resolveTxt(normalizedDomain)),
      queryWithFallback((r) => r.resolveTxt(`_dmarc.${normalizedDomain}`)),
      queryWithFallback((r) => r.resolveTxt(dkimName)),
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
  } else {
    const [mxRes, txtRes, dmarcRes, ...cnameResults] = await Promise.all([
      queryWithFallback((r) => r.resolveMx(normalizedDomain)),
      queryWithFallback((r) => r.resolveTxt(normalizedDomain)),
      queryWithFallback((r) => r.resolveTxt(`_dmarc.${normalizedDomain}`)),
      ...dkimConfig.tokens.slice(0, 3).map((token) =>
        queryWithFallback((r) => r.resolveCname(`${token}._domainkey.${normalizedDomain}`))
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
  }

  if (!hadUnavailableError && isUpstashConfigured()) {
    try {
      await cache.set(
        `dns:records:${cacheKey}`,
        JSON.stringify({ expiresAt: Date.now() + PUBLIC_DNS_CACHE_TTL_MS, records }),
        { ex: Math.ceil(PUBLIC_DNS_CACHE_TTL_MS / 1000) }
      );
    } catch {
      // Non-fatal cache write failure; live DNS records were still resolved
    }
  }

  return records;
}

export function buildRequiredDnsRecords(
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
  const hasRevletMx = isPresent('MX', normalizedDomain, MAIL_MX_HOST);
  const conflictingMxHosts = Array.from(
    new Set(
      liveRecords
        .filter((record) => {
          const name = record.name.toLowerCase().replace(/\.$/, '');
          return (
            record.type === 'MX' &&
            (name === normalizedDomain || name === '@') &&
            record.content.toLowerCase().replace(/\.$/, '') !== MAIL_MX_HOST.replace(/\.$/, '')
          );
        })
        .map((record) => record.content.toLowerCase().replace(/\.$/, ''))
    )
  );
  const mxNote =
    conflictingMxHosts.length > 0
      ? hasRevletMx
        ? `Remove conflicting MX record(s) (${conflictingMxHosts.join(', ')}) so mail routes only to ${MAIL_MX_HOST}.`
        : `Currently routed to ${conflictingMxHosts.join(', ')}. Replace with ${MAIL_MX_HOST} (priority 10).`
      : undefined;

  const coreRecords: MailRequiredDnsRecord[] = [
    {
      id: 'mx-primary',
      purpose: 'Inbound Mail Routing (MX)',
      type: 'MX',
      name: normalizedDomain,
      content: MAIL_MX_HOST,
      priority: 10,
      ttl: 'Auto',
      verified: hasRevletMx && conflictingMxHosts.length === 0,
      required: true,
      ...(mxNote ? { note: mxNote } : {}),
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
        return match?.[1].replace(/[\s"]/g, '') === dkimConfig.publicKey;
      });
    const hasMatchingDkim = selectorTxtRecords.some((r) => matchesActiveDkimKey(r.content));
    const hasConflictingDkim = selectorTxtRecords.some(
      (r) => /v\s*=\s*dkim1/i.test(r.content) && !matchesActiveDkimKey(r.content)
    );
    const expectedCompact = recordContent.replace(/\s/g, '');
    const truncatedDkim = !hasMatchingDkim
      ? selectorTxtRecords.find((r) => {
          const compact = r.content.replace(/^"|"$/g, '').replace(/\s/g, '');
          return compact.length >= 20 && compact.length < expectedCompact.length && expectedCompact.startsWith(compact);
        })
      : undefined;
    const dkimNote = truncatedDkim
      ? `Published DKIM value is truncated at ${truncatedDkim.content.replace(/^"|"$/g, '').length} of ${recordContent.length} characters. Split the value into two quoted strings (≤255 characters each) at your DNS provider.`
      : hasConflictingDkim && !hasMatchingDkim
        ? 'A different DKIM key is published for this selector. Replace it with the exact value shown.'
        : hasConflictingDkim && hasMatchingDkim
          ? 'Multiple DKIM keys are published for this selector. Remove the older key so only the active key remains.'
          : undefined;
    coreRecords.push({
      id: 'txt-dkim-1',
      purpose: 'Outbound Mail Signing (DKIM)',
      type: 'TXT',
      name: recordName,
      content: recordContent,
      ttl: 'Auto',
      verified: Boolean(dkimConfig.publicKey) && hasMatchingDkim && !hasConflictingDkim,
      required: true,
      ...(dkimNote ? { note: dkimNote } : {}),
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
  const spfContent =
    MAIL_SPF_INCLUDE === '_spf.mx.revlet.me'
      ? `v=spf1 include:${MAIL_SPF_INCLUDE} ~all`
      : `v=spf1 include:${MAIL_SPF_INCLUDE} include:amazonses.com ~all`;
  const optionalRecords: MailRequiredDnsRecord[] = [
    {
      id: 'txt-spf',
      purpose: 'Sender Policy Authorization (SPF)',
      type: 'TXT',
      name: normalizedDomain,
      content: spfContent,
      ttl: 'Auto',
      verified:
        isPresent('TXT', normalizedDomain, `include:${MAIL_SPF_INCLUDE}`) ||
        isPresent('TXT', normalizedDomain, 'include:amazonses.com'),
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

async function prepareOrgDkimConfig(orgId: string, orgData: FirebaseFirestore.DocumentData): Promise<OrgDkimConfig> {
  const configured = readOrgDkimConfig(orgData);
  if (configured) return configured;

  const orgRef = adminDb.collection('organizations').doc(orgId);
  const secretRef = orgRef.collection('privateSecrets').doc('dkim');
  const pair = await new Promise<{ publicKey: string; privateKey: string }>((resolve, reject) => {
    crypto.generateKeyPair('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    }, (error, publicKey, privateKey) => {
      if (error) reject(error);
      else resolve({ publicKey: publicKey.toString('base64'), privateKey: privateKey.toString('base64') });
    });
  });

  const createdConfig = await adminDb.runTransaction(async (tx) => {
    const freshOrg = await tx.get(orgRef);
    if (!freshOrg.exists) throw new Error('Organization is unavailable.');
    const current = readOrgDkimConfig(freshOrg.data() || {});
    if (current) return { config: current, updated: false };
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
    return { config: { mode: 'byodkim' as const, selector, publicKey, tokens: [] }, updated: true };
  });
  if (createdConfig.updated) {
    await invalidateOrgCache(orgId);
  }
  return createdConfig.config;
}

async function claimMailDomain(orgId: string, domain: string) {
  const binding = adminDb.collection('mailDomainBindings').doc(domain);
  const organizations = adminDb.collection('organizations').where('domain', '==', domain);
  await adminDb.runTransaction(async (tx) => {
    const current = await tx.get(binding);
    if (current.exists && current.data()?.orgId !== orgId) {
      throw new Error('This domain is already connected to another organization.');
    }
    const matching = await tx.get(organizations);
    if (matching.docs.some((doc) => doc.id !== orgId && doc.data().mailServiceActive === true)) {
      throw new Error('This domain is already connected to another organization.');
    }
    if (!current.exists) tx.create(binding, { orgId, createdAt: FieldValue.serverTimestamp() });
  });
}

// Rotate a bounded batch independently of the retention and billing work.
export async function monitorMailDomains() {
  const checkpoint = adminDb.collection('system').doc('mailDomainMonitor');
  const cursor = (await checkpoint.get()).get('cursor');
  const active = adminDb.collection('organizations').where('mailServiceActive', '==', true)
    .orderBy(FieldPath.documentId()).limit(10);
  const batch = await (cursor ? active.startAfter(cursor) : active).get();
  const checks = await Promise.allSettled(batch.docs.map(async org => {
    const domain = String(org.get('domain') || '').trim().toLowerCase();
    const config = readOrgDkimConfig(org.data());
    if (!domain || !config) return 'unconfigured';
    let unavailable = false;
    const live = await resolvePublicDnsRecords(domain, config, true, () => { unavailable = true; });
    const records = buildRequiredDnsRecords(domain, config, live);
    const missing = unavailable ? [] : records.filter(r => !r.verified).map(r => r.id);
    const status = unavailable ? 'unknown' : missing.length ? 'attention' : 'healthy';
    const checkedAt = new Date().toISOString();
    const previous = org.get('mailDnsHealth');
    const lastHealthy = status === 'healthy' ? checkedAt :
      previous?.domain === domain ? previous.lastHealthy || null : null;
    const changed = await adminDb.runTransaction(async tx => {
      const current = await tx.get(org.ref);
      if (current.get('domain') !== org.get('domain') || !current.get('mailServiceActive') ||
          JSON.stringify(readOrgDkimConfig(current.data()!)) !== JSON.stringify(config)) return;
      const before = current.get('mailDnsHealth');
      if (before?.checkedAt >= checkedAt) return false;
      tx.update(org.ref, { mailDnsHealth: { domain, checkedAt, status, missing, lastHealthy } });
      return before?.status !== status || JSON.stringify(before?.missing) !== JSON.stringify(missing);
    });
    if (changed) {
      if (previous || status !== 'healthy') await dnsAlert(org.id,domain,status,checkedAt);
      await logMailAuditEvent({ orgId: org.id, actorUid: 'domain-monitor',
        action: 'MAIL_DNS_HEALTH_CHANGED', target: domain, metadata: { status, missing } });
    }
    return status;
  }));
  await checkpoint.set({ cursor: batch.size === 10 ? batch.docs[9].id : null });
  return { checked: checks.length, failed: checks.filter(c => c.status === 'rejected').length,
    attention: checks.filter(c => c.status === 'fulfilled' && c.value !== 'healthy').length };
}

export async function getMailServiceState(
  idToken: string,
  orgId: string,
  options?: { bypassDnsCache?: boolean }
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { orgData, permissions, isOwner } = await verifyUserOrgAccess(
      idToken,
      orgId,
      undefined,
      ['Email: Read', 'Email: Add', 'Email: Admin'],
      options?.bypassDnsCache ? { fresh: true } : undefined
    );
    const domain = (orgData.domain || '').toLowerCase().trim();
    const canManageMailService = hasOrgPermission(permissions, "Email: Admin");

    // Auto-grant 14-day Standard trial if org has domain registered, has no billing provider, and owner hasn't claimed a trial yet
    if (
      domain &&
      !orgData.mailBillingProvider &&
      orgData.mailBillingStatus === 'inactive' &&
      orgData.ownerId
    ) {
      const ownerSnap = await adminDb.collection('users').doc(orgData.ownerId).get();
      const ownerData = ownerSnap.data() || {};
      if (!ownerData.trialClaimed && !ownerData.trialOrgId) {
        const existingTrialOrgs = await adminDb
          .collection('organizations')
          .where('ownerId', '==', orgData.ownerId)
          .where('mailBillingProvider', '==', 'trial')
          .limit(1)
          .get();
        if (existingTrialOrgs.empty) {
          const trialExpiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
          const trialBatch = adminDb.batch();
          trialBatch.update(adminDb.collection('organizations').doc(orgId), {
            mailPlanTier: 'standard',
            mailBillingStatus: 'active',
            mailBillingProvider: 'trial',
            mailBillingExpiresAt: trialExpiresAt,
            mailMonthlyLimit: 1000,
            mailDailyLimit: 100,
            mailTrialStartedAt: FieldValue.serverTimestamp(),
            updatedAt: new Date().toISOString(),
          });
          trialBatch.set(
            adminDb.collection('users').doc(orgData.ownerId),
            {
              trialClaimed: true,
              trialOrgId: orgId,
              trialClaimedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          await trialBatch.commit();
          await invalidateOrgCache(orgId);
          orgData.mailPlanTier = 'standard';
          orgData.mailBillingStatus = 'active';
          orgData.mailBillingProvider = 'trial';
          orgData.mailBillingExpiresAt = trialExpiresAt;
          orgData.mailMonthlyLimit = 1000;
          orgData.mailDailyLimit = 100;
        }
      }
    }

    let dkimConfig = readOrgDkimConfig(orgData);
    if (!dkimConfig && domain && canManageMailService) {
      dkimConfig = await prepareOrgDkimConfig(orgId, orgData);
    }
    const dnsServiceActive = false;
    const liveRecords =
      dkimConfig && domain
        ? await resolvePublicDnsRecords(domain, dkimConfig, Boolean(options?.bypassDnsCache))
        : [];
    const requiredDnsRecords = dkimConfig ? buildRequiredDnsRecords(domain, dkimConfig, liveRecords) : [];
    const rolling = await calculateRollingQuota(orgData);

    return {
      success: true,
      data: {
        mailImapPopEnabled: orgData.mailImapPopEnabled !== false,
        mailImapPopAllowUserOverride: orgData.mailImapPopAllowUserOverride !== false,
        mailImapPopDefaults: orgData.mailImapPopDefaults || null,
        mailServiceActive: Boolean(orgData.mailServiceActive),
        dnsServiceActive,
        dnsHealth: orgData.mailDnsHealth?.domain === domain ? {
          checkedAt: String(orgData.mailDnsHealth.checkedAt),
          lastHealthy: String(orgData.mailDnsHealth.lastHealthy || ''),
          status: String(orgData.mailDnsHealth.status),
        } : null,
        canManageMailService: hasOrgPermission(permissions, "Email: Admin"),
        canCreateMailAccounts: hasOrgPermission(permissions, ["Email: Add", "Email: Admin"]),
        canDeactivateMailService: isOwner,
        canInviteTeamMembers: hasOrgPermission(permissions, "Org: Admin"),
        domain,
        releases: quotaReleases(rolling.cleanedHourly),
        usageMonth: new Date().toISOString().slice(0, 7),
        planExpiry: typeof orgData.mailBillingExpiresAt === 'string' ? orgData.mailBillingExpiresAt : null,
        isTrial: orgData.mailBillingProvider === 'trial' && hasMailAccess(orgData),
        assignedTier: orgData.mailBillingProvider === 'admin_override' && hasMailAccess(orgData)
          ? resolveOrgPlanTier(orgData) : null,
        monthlyOutboundLimit: sendingLimits(orgData).monthlyLimit,
        dailyOutboundLimit: sendingLimits(orgData).dailyLimit,
        monthlySentCount: rolling.monthlySentCount,
        dailySentCount: rolling.dailySentCount,
        monthlyOverageSent:
          orgData.mailMonthlyBucket === new Date().toISOString().slice(0, 7)
            ? Math.max(0, Number(orgData.mailMonthlyOverageSent ?? 0))
            : 0,
        catchAllUserId: orgData.mailCatchAllUserId || null,
        catchAllEmail: orgData.mailCatchAllEmail || null,
        catchAllSyncStatus: orgData.mailCatchAllSyncStatus === 'pending' || orgData.mailCatchAllSyncStatus === 'failed'
          ? orgData.mailCatchAllSyncStatus as 'pending' | 'failed' : 'active' as const,
        mailDeactivatedAt: orgData.mailDeactivatedAt || null,
        mailPurgeScheduledAt: orgData.mailPurgeScheduledAt || null,
        requiredDnsRecords,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to load Email Service configuration.', 'email-service');
  }
}

export async function activateMailService(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin'], { fresh: true });
    const domain = (orgData.domain || '').toLowerCase().trim().replace(/\.$/, '');
    if (!domain) {
      return { success: false, error: 'Organization does not have a valid domain configured.' };
    }

    const dkimConfig = readOrgDkimConfig(orgData);
    if (!dkimConfig) return { success: false, error: 'Prepare DNS records before activating Email Service.' };

    const livePublic = await resolvePublicDnsRecords(domain, dkimConfig, true);
    const required = buildRequiredDnsRecords(domain, dkimConfig, livePublic).filter((record) => record.required !== false);
    if (hasOtherMailProvider(domain, livePublic)) {
      return { success: false, error: 'Another mail provider is still published in DNS. Review your MX records before activating.' };
    }
    if (!required.every((record) => record.verified)) {
      return { success: false, error: 'Wait for a minute or two and try refreshing your page' };
    }

    if (!(await verifySesEventDestination())) {
      return { success: false, error: 'The SES delivery event destination could not be verified. Contact support before activating.' };
    }

    await claimMailDomain(orgId, domain);
    if (dkimConfig.mode === 'byodkim') {
      const secret = (await adminDb.collection('organizations').doc(orgId).collection('privateSecrets').doc('dkim').get()).data();
      const dkimPrivateKey = secret?.privateKeyEncrypted?.ciphertext
        ? decryptToken(secret.privateKeyEncrypted)
        : secret?.privateKey;
      if (!dkimPrivateKey || secret?.publicKey !== dkimConfig.publicKey) {
        return { success: false, error: 'Domain signing configuration needs repair. Contact support before activating.' };
      }
      if (!(await provisionAwsSesByoDkim(orgId, domain, dkimConfig.selector, dkimPrivateKey, orgData.mailSesIdentityProvisioned === true))) {
        return { success: false, error: 'Wait for a minute or two and try refreshing your page' };
      }
    }

    if (dkimConfig.mode === 'easydkim') {
      const verified = await callAwsSesV2Api('GET', `/v2/email/identities/${encodeURIComponent(domain)}`);
      if (!verified.ok || verified.data?.VerifiedForSendingStatus !== true ||
          verified.data?.DkimAttributes?.SigningEnabled !== true || verified.data?.DkimAttributes?.Status !== 'SUCCESS' ||
          verified.data?.ConfigurationSetName !== SES_CONFIGURATION_SET) {
        return { success: false, error: 'Wait for a minute or two and try refreshing your page' };
      }
    }

    // Ensure domain principal exists on Stalwart Mail Server (disable Stalwart Auto-DKIM when SES BYODKIM signs outbound)
    await syncStalwartDomainPrincipal(domain, {
      disableAutoDkim: dkimConfig.mode === 'byodkim',
    });

    // Re-enable any active mailboxes paused during prior deactivation
    const existingUsersSnap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .where('status', '==', 'active')
      .get();
    for (const uDoc of existingUsersSnap.docs) {
      const uData = uDoc.data() || {};
      if (uData.primaryEmail) {
        await syncStalwartUserPrincipal({
          primaryEmail: uData.primaryEmail,
          displayName: uData.displayName || uData.firstName || '',
          orgUnitPath: uData.orgUnitPath || '/',
          aliases: Array.isArray(uData.aliases) ? uData.aliases : [],
          domain,
          isCatchAllTarget: orgData.mailCatchAllUserId === uDoc.id,
          disabled: false,
          expectedPrincipalId: uData.stalwartAccountId || null,
        });
      }
    }

    const lifecycleBatch = adminDb.batch();
    lifecycleBatch.update(adminDb.collection('organizations').doc(orgId), {
      mailServiceActive: true,
      mailLifecycleState: 'active',
      emailForwardingActive: false,
      emailRoutingActive: false,
      emailServiceActive: false,
      // Billing and quota transactions own plan limits and usage counters.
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
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin'], { fresh: true });
    const domain = (orgData.domain || '').toLowerCase().trim();
    if (!domain) return { success: false, error: 'Configure a primary domain first.' };
    const dkimConfig = await prepareOrgDkimConfig(orgId, orgData);

    // Perform live DNS verification against authoritative & public resolvers
    let unavailable = false;
    const livePublic = await resolvePublicDnsRecords(domain, dkimConfig, true, () => {
      unavailable = true;
    });
    if (unavailable && livePublic.length === 0) {
      return {
        success: false,
        error: 'DNS resolvers could not be reached right now. Try again in a moment.',
      };
    }

    const verifiedRecords = buildRequiredDnsRecords(domain, dkimConfig, livePublic);
    const requiredOnly = verifiedRecords.filter((r) => r.required !== false);
    const requiredVerifiedCount = requiredOnly.filter((r) => r.verified).length;
    const requiredTotalCount = requiredOnly.length;
    const allVerifiedCount = verifiedRecords.filter((r) => r.verified).length;
    const conflictingMx = hasOtherMailProvider(domain, livePublic);
    const issues = verifiedRecords.filter((r) => !r.verified && r.note).map((r) => r.note!);

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_DNS_VERIFIED',
      target: domain,
      metadata: {
        verifiedCount: requiredVerifiedCount,
        totalCount: requiredTotalCount,
        allVerifiedCount,
        allTotalCount: verifiedRecords.length,
        conflictingMx,
      },
    });

    return {
      success: true,
      data: {
        addedCount: 0,
        verifiedCount: requiredVerifiedCount,
        totalCount: requiredTotalCount,
        allVerifiedCount,
        allTotalCount: verifiedRecords.length,
        conflictingMx,
        issues,
        requiredDnsRecords: verifiedRecords,
        checkedAt: new Date().toISOString(),
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to synchronize DNS records.', 'email-service');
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
      if (userData.status !== 'active') {
        return { success: false, error: 'Catch-all target must be an active email account.' };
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
    if (previousCatchAllUserId && previousCatchAllUserId !== resolvedUserId && !oldTarget?.stalwartAccountId) {
      throw new Error('Could not verify the previous catch-all mailbox. Check its mail server account before changing routing.');
    }
    const routeMailbox = async (data: FirebaseFirestore.DocumentData, value: boolean) => {
      if (typeof data.primaryEmail !== 'string' || !data.primaryEmail.trim().toLowerCase().endsWith('@' + domain.toLowerCase())) {
        throw new Error('The catch-all mailbox must belong to the active domain.');
      }
      if (!data.stalwartAccountId) throw new Error('The catch-all mailbox has no confirmed mail server account.');
      const accountId = await syncStalwartUserPrincipal({
        primaryEmail: data.primaryEmail,
        displayName: data.displayName || data.firstName,
        orgUnitPath: data.orgUnitPath || '/',
        aliases: Array.isArray(data.aliases) ? data.aliases : [],
        domain,
        isCatchAllTarget: value,
        requireExisting: true,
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
      if (oldTarget && oldTarget.stalwartAccountId) {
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
