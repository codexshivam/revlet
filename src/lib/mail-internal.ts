import { readMailQuota } from '@/lib/mail-quota-window';
import { isActiveAccountDomain } from './email/account-domains';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { adminDb } from '@/firebase/admin';
import {
  resolveOrganizationOwnerEmail,
  sendRevletAlertEmail,
} from '@/lib/revlet-alerts';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';

async function stalwartJsonRequest(
  urlStr: string,
  authHeader: string,
  bodyStr: string,
  timeoutMs = 6000
): Promise<{ ok: boolean; status: number; data: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(urlStr, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: bodyStr,
      signal: controller.signal,
      redirect: 'error',
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err: any) {
    console.warn('[Stalwart JMAP] Call deferred:', err?.message || err);
    return { ok: false, status: 503, data: {} };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// IMMUTABLE SECURITY AUDIT LOGGING
// ============================================================================

export async function logMailAuditEvent(params: {
  orgId: string;
  actorUid: string;
  actorEmail?: string;
  action: string;
  target: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    const orgRef = adminDb.collection('organizations').doc(params.orgId);
    const orgSnap = await orgRef.get();
    if (!orgSnap.exists || resolveOrgPlanTier(orgSnap.data()) !== 'pro') {
      return;
    }

    const data: Record<string, any> = {
      actorUid: params.actorUid,
      actorEmail: params.actorEmail || null,
      action: params.action,
      target: params.target,
      metadata: params.metadata || {},
      createdAt: new Date().toISOString(),
      timestamp: FieldValue.serverTimestamp(),
    };

    // T8: Add TTL expiry for audit logs (dry-run-safe: only when retention is enabled)
    if (isRetentionEnabled('mailAuditLogs')) {
      const days = getRetentionDays('mailAuditLogs');
      data.expireAt = Timestamp.fromMillis(Date.now() + days * 24 * 60 * 60 * 1000);
    }

    await orgRef.collection('mailAuditLogs').add(data);
  } catch (err) {
    console.warn('[Revlet Mail Audit] Non-fatal audit log write warning:', err);
  }
}

// ============================================================================
// STALWART MAIL SERVER PRINCIPAL DIRECTORY SYNCHRONIZATION BRIDGE
// ============================================================================

export function getStalwartConfig() {
  const baseUrl = (process.env.STALWART_BASE_URL || process.env.STALWART_API_URL || '').trim().replace(/\/+$/, '');
  const adminUser = (process.env.STALWART_ADMIN_USER || '').trim();
  const adminToken = (process.env.STALWART_ADMIN_TOKEN || process.env.STALWART_ADMIN_PASS || '').trim();
  let secure = false;
  try { secure = new URL(baseUrl).protocol === 'https:'; } catch {}
  const enabled = Boolean(secure && adminUser && adminToken);
  const authHeader = enabled
    ? `Basic ${Buffer.from(`${adminUser}:${adminToken}`).toString('base64')}`
    : '';
  return { baseUrl, adminUser, adminToken, authHeader, enabled };
}

export async function callStalwartJmap(
  methodCalls: [string, Record<string, unknown>, string][]
): Promise<any[]> {
  const { baseUrl, authHeader, enabled } = getStalwartConfig();
  if (!enabled) throw new Error('Stalwart is unavailable.');

  const bodyStr = JSON.stringify({
    using: [
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:mail',
      'urn:ietf:params:jmap:submission',
      'urn:stalwart:jmap',
    ],
    methodCalls,
  });

  const { ok, data } = await stalwartJsonRequest(`${baseUrl}/jmap/`, authHeader, bodyStr, 6000);
  if (!ok || !Array.isArray(data?.methodResponses) ||
      !data.methodResponses.every((response: unknown) =>
        Array.isArray(response) && response.length === 3 && typeof response[0] === 'string' &&
        response[1] && typeof response[1] === 'object' && typeof response[2] === 'string')) {
    throw new Error('Stalwart JMAP request failed.');
  }
  return data.methodResponses;
}

export async function findStalwartAccountById(accountId: string): Promise<any | null> {
  const cleanId = String(accountId || '').trim();
  if (!cleanId) return null;
  const getRes = await callStalwartJmap([
    ['x:Account/get', { accountId: 'b', ids: [cleanId] }, 'accById'],
  ]);
  const result = getRes.find(([method, , tag]) => method === 'x:Account/get' && tag === 'accById')?.[1];
  if (!Array.isArray(result?.list)) throw new Error('Could not verify the Stalwart principal.');
  return result.list.find((account: any) => account?.id === cleanId) || null;
}

export async function findStalwartAccountByEmail(cleanEmail: string): Promise<any | null> {
  const selectPrimary = (accounts: any[]) => {
    const matches = accounts.filter(account =>
      typeof account?.emailAddress === 'string' && account.emailAddress.trim().toLowerCase() === cleanEmail);
    if (matches.length > 1) throw new Error('Stalwart returned ambiguous mailbox principals.');
    return matches[0] || null;
  };
  const queryRes = await callStalwartJmap([
    ['x:Account/query', { accountId: 'b', filter: { text: cleanEmail }, limit: 10 }, 'accQuery'],
  ]);
  const queriedIds: string[] = queryRes.find((r) => r[0] === 'x:Account/query')?.[1]?.ids || [];
  if (queriedIds.length > 0) {
    const getRes = await callStalwartJmap([
      ['x:Account/get', { accountId: 'b', ids: queriedIds }, 'accGet'],
    ]);
    const list: any[] = getRes.find((r) => r[0] === 'x:Account/get')?.[1]?.list || [];
    const matched = selectPrimary(list);
    if (matched) return matched;
  }

  // Fallback for Stalwart versions where x:Account/query is unavailable
  const fallbackRes = await callStalwartJmap([
    ['x:Account/get', { accountId: 'b', ids: null, properties: ['id', 'emailAddress', 'name', 'aliases', 'description'] }, 'accList'],
  ]);
  const accList = fallbackRes.find((r) => r[0] === 'x:Account/get')?.[1]?.list;
  if (!Array.isArray(accList)) throw new Error('Could not verify mailbox principals.');
  return selectPrimary(accList);
}

export async function dispatchStalwartApi(
  method: 'POST' | 'PATCH' | 'DELETE' | 'GET',
  endpoint: string,
  expectedPrincipalId?: string
): Promise<{ ok: boolean; status: number }> {
  const { enabled } = getStalwartConfig();
  if (!enabled) {
    return { ok: false, status: 503 };
  }

  // If deleting a user principal, also remove via Stalwart JMAP x:Account/set
  if (method === 'DELETE' && endpoint.startsWith('/api/principal/')) {
    const emailTarget = decodeURIComponent(endpoint.replace('/api/principal/', ''))
      .toLowerCase()
      .trim();
    try {
      const matched = expectedPrincipalId
        ? await findStalwartAccountById(expectedPrincipalId) : await findStalwartAccountByEmail(emailTarget);
      if (matched && String(matched.emailAddress || '').trim().toLowerCase() !== emailTarget) {
        return { ok: false, status: 409 };
      }
      if (!matched?.id) {
        return { ok: true, status: 200 };
      }
      const delRes = await callStalwartJmap([
        ['x:Account/set', { accountId: 'b', destroy: [matched.id] }, 'del'],
      ]);
      const setResp = delRes.find((r) => r[0] === 'x:Account/set' && r[2] === 'del')?.[1];
      const destroyed: string[] = Array.isArray(setResp?.destroyed) ? setResp.destroyed : [];
      const notDestroyedErr = setResp?.notDestroyed?.[matched.id];
      if (destroyed.includes(matched.id) || notDestroyedErr?.type === 'notFound') {
        return { ok: true, status: 200 };
      }
      console.error('[Stalwart Delete] Failed to destroy principal:', {
        email: emailTarget,
        id: matched.id,
        error: notDestroyedErr || setResp || 'no response',
      });
      return { ok: false, status: 502 };
    } catch (err) {
      console.error('[Stalwart Delete] Exception destroying principal:', { email: emailTarget, err });
      return { ok: false, status: 503 };
    }
  }

  return { ok: false, status: 405 };
}

export async function ensureStalwartDomainId(
  domain: string,
  options?: { disableAutoDkim?: boolean }
): Promise<string | null> {
  const cleanDomain = domain.toLowerCase().trim();
  if (!cleanDomain) return null;

  const responses = await callStalwartJmap([
    ['x:Domain/get', { accountId: 'b', ids: null }, 'domList'],
  ]);
  const domList = responses.find(([method, , tag]) => method === 'x:Domain/get' && tag === 'domList')?.[1]?.list;
  if (!Array.isArray(domList)) throw new Error('Could not verify Stalwart domains.');
  const existing = domList.find((d) => (d.name || '').toLowerCase() === cleanDomain);
  if (existing?.id) {
    if (options?.disableAutoDkim && existing.dkimManagement?.['@type'] !== 'Disabled') {
      const changes = await callStalwartJmap([
        [
          'x:Domain/set',
          {
            accountId: 'b',
            update: {
              [existing.id]: {
                dkimManagement: { '@type': 'Disabled' },
              },
            },
          },
          'updDomDkim',
        ],
        [
          'x:Action/set',
          {
            accountId: 'b',
            create: { act1: { '@type': 'ReloadSettings' } },
          },
          'reloadDom',
        ],
      ]);
      const updated = changes.find(([method, , tag]) => method === 'x:Domain/set' && tag === 'updDomDkim')?.[1]?.updated;
      if (!Object.hasOwn(updated || {}, existing.id)) throw new Error('Could not disable Stalwart DKIM for this domain.');
    }
    return existing.id;
  }

  const dkimManagement = options?.disableAutoDkim
    ? { '@type': 'Disabled' }
    : {
        '@type': 'Automatic',
        algorithms: { Dkim1RsaSha256: true },
        selectorTemplate: 'v{version}-{algorithm}-{date-%Y%m%d}',
        rotateAfter: 7776000000,
        retireAfter: 604800000,
        deleteAfter: 2592000000,
      };

  const createRes = await callStalwartJmap([
    [
      'x:Domain/set',
      {
        accountId: 'b',
        create: {
          dom0: {
            name: cleanDomain,
            enable: true,
            description: `Revlet Managed Domain (${cleanDomain})`,
            dkimManagement,
            subAddressing: { '@type': 'Enabled' },
          },
        },
      },
      'createDom',
    ],
    [
      'x:Action/set',
      {
        accountId: 'b',
        create: { act1: { '@type': 'ReloadSettings' } },
      },
      'reloadDom',
    ],
  ]);

  const createdId = createRes.find((r) => r[0] === 'x:Domain/set')?.[1]?.created?.dom0?.id;
  return createdId || null;
}

export async function syncStalwartDomainPrincipal(
  domain: string,
  options?: { disableAutoDkim?: boolean }
) {
  const domainId = await ensureStalwartDomainId(domain, options);
  if (!domainId) throw new Error("Could not provision the mail domain.");
  return domainId;
}

export async function syncStalwartUserPrincipal(params: {
  primaryEmail: string;
  displayName: string;
  orgUnitPath: string;
  aliases: string[];
  domain: string;
  isCatchAllTarget: boolean;
  requireExisting?: boolean;
  allowInactiveAccount?: boolean;
  isCreate?: boolean;
  expectedPrincipalId?: string | null;
  disabled?: boolean;
  paused?: boolean;
}) {
  const cleanEmail = params.primaryEmail.toLowerCase().trim();
  const [localPart, domainPart] = cleanEmail.split('@');
  if (!localPart || !domainPart) return null;

  const domainId = await ensureStalwartDomainId(domainPart);
  if (!domainId) {
    throw new Error(`Could not resolve mail domain "${domainPart}" on provider.`);
  }

  let existingAcc = params.expectedPrincipalId
    ? await findStalwartAccountById(params.expectedPrincipalId)
    : null;
  const matchesTarget = (account: any) => {
    const primary = String(account?.emailAddress || '').toLowerCase().trim();
    if (primary) return primary === cleanEmail;
    return String(account?.name || '').toLowerCase().trim() === localPart &&
      String(account?.domainId || '') === String(domainId);
  };
  const selectPrimary = (accounts: any[]) => {
    const matches = accounts.filter(matchesTarget);
    if (matches.length > 1) throw new Error('Stalwart returned ambiguous mailbox principals.');
    return matches[0] ?? null;
  };
  if (params.expectedPrincipalId && (!existingAcc || !matchesTarget(existingAcc))) {
    if (!existingAcc && !params.requireExisting && (params.disabled || params.paused)) return null;
    throw new Error('Existing mailbox could not be verified.');
  }
  if (!existingAcc) {
    existingAcc = await findStalwartAccountByEmail(cleanEmail);
  }
  if (!existingAcc) {
    const qByName = await callStalwartJmap([
      ['x:Account/query', { accountId: 'b', filter: { name: localPart, domainId }, limit: 10 }, 'accByNameQ'],
    ]).catch(() => []);
    const qIds: string[] = qByName.find((r) => r[0] === 'x:Account/query' && r[2] === 'accByNameQ')?.[1]?.ids || [];
    if (qIds.length > 0) {
      const qGet = await callStalwartJmap([
        ['x:Account/get', { accountId: 'b', ids: qIds }, 'accByNameG'],
      ]);
      const qList: any[] = qGet.find((r) => r[0] === 'x:Account/get' && r[2] === 'accByNameG')?.[1]?.list || [];
      existingAcc = selectPrimary(qList);
    }
  }
  let allList: any[] = [];
  if (!existingAcc) {
    const allRes = await callStalwartJmap([
      ['x:Account/get', { accountId: 'b', ids: null, properties: ['id', 'emailAddress', 'name', 'domainId', 'aliases', 'description'] }, 'accByDomain'],
    ]);
    const accounts = allRes.find((r) => r[0] === 'x:Account/get' && r[2] === 'accByDomain')?.[1]?.list;
    if (!Array.isArray(accounts)) throw new Error('Could not verify mailbox principals.');
    allList = accounts;
    existingAcc = selectPrimary(allList);
  }

  if (params.requireExisting && !existingAcc) throw new Error('Existing mailbox could not be verified.');
  // Never create a brand-new Stalwart mailbox when suspending or deleting an account
  // that no longer exists on the mail server.
  if (!existingAcc && (params.disabled || params.paused)) {
    return null;
  }

  const existingPrimaryEmail = String(existingAcc?.emailAddress || '').toLowerCase().trim();
  const aliasesMap: Record<string, unknown> = {};
  let aliasIdx = 0;
  for (const alias of params.aliases || []) {
    const cleanAlias = alias.toLowerCase().trim();
    if (cleanAlias && cleanAlias !== cleanEmail && cleanAlias !== existingPrimaryEmail) {
      const [aLocal, aDomain] = cleanAlias.split('@');
      if (aLocal && aDomain) {
        if (aDomain !== domainPart) {
          const [primaryBinding, aliasBinding] = await Promise.all(
            [domainPart, aDomain].map(name => adminDb.collection('mailDomainBindings').doc(name).get())
          );
          const orgId = primaryBinding.get('orgId');
          const account = typeof orgId === 'string' ? await adminDb.collection('organizations').doc(orgId).get() : null;
          if (!account || !await isActiveAccountDomain(account, aDomain, aliasBinding, false, params.allowInactiveAccount)) {
            throw new Error('Alias domain is not owned by this mailbox organization.');
          }
        }
        const aDomId =
          aDomain === domainPart
            ? domainId
            : await ensureStalwartDomainId(aDomain);
        if (aDomId) {
          aliasesMap[String(aliasIdx++)] = {
            name: aLocal,
            domainId: aDomId,
            enable: !params.disabled,
          };
        }
      }
    }
  }
  if (params.isCatchAllTarget) {
    aliasesMap[String(aliasIdx++)] = {
      name: '',
      domainId,
      enable: !params.disabled,
    };
  }

  // Fail closed on create if a Stalwart principal already exists for this address
  // unless it matches this tenant's expectedPrincipalId (idempotent retry).
  if (params.isCreate && existingAcc) {
    if (!params.expectedPrincipalId || existingAcc.id !== params.expectedPrincipalId) {
      throw new Error(
        `A mail provider account already exists for "${cleanEmail}" and does not belong to this mailbox record.`
      );
    }
  }

  if (!existingAcc) {
    const createRes = await callStalwartJmap([
      [
        'x:Account/set',
        {
          accountId: 'b',
          create: {
            usr0: {
              '@type': 'User',
              name: localPart,
              domainId,
              description: params.displayName || localPart,
              aliases: aliasesMap,
              roles: { '@type': 'User' },
              permissions: { '@type': 'Inherit' },
              credentials: {},
            },
          },
        },
        'createUsr',
      ],
    ]);
    const setResp = createRes.find((r) => r[0] === 'x:Account/set' && r[2] === 'createUsr')?.[1];
    const createdId = setResp?.created?.usr0?.id;
    if (typeof createdId !== 'string' || !createdId) {
      const notCreated = setResp?.notCreated?.usr0;
      const errDesc = notCreated?.description || notCreated?.type || 'Provider rejected mailbox creation.';
      console.error('[Stalwart syncStalwartUserPrincipal] Create rejected:', {
        type: notCreated?.type,
        description: notCreated?.description,
        properties: notCreated?.properties,
        domainId,
        expectedPrincipalId: params.expectedPrincipalId,
        allListCount: allList.length,
        aliasCount: Object.keys(aliasesMap).length,
      });
      throw new Error(String(errDesc));
    }
    return createdId;
  }

  const updateFields: Record<string, unknown> = {
    name: localPart,
    description: params.displayName || existingAcc.description || localPart,
    aliases: aliasesMap,
  };
  if (params.disabled === true || params.paused === true) {
    updateFields.permissions = {
      '@type': 'Merge',
      enabledPermissions: {},
      disabledPermissions: {
        authenticate: true,
        ...(params.disabled && { emailReceive: true }),
        emailSend: true,
      },
    };
  } else if (params.disabled === false) {
    updateFields.permissions = { '@type': 'Inherit' };
  }
  const updRes = await callStalwartJmap([
    [
      'x:Account/set',
      {
        accountId: 'b',
        update: {
          [existingAcc.id]: updateFields,
        },
      },
      'updUsr',
    ],
  ]);
  const updResp = updRes.find((r) => r[0] === 'x:Account/set' && r[2] === 'updUsr')?.[1];
  if (!Object.prototype.hasOwnProperty.call(updResp?.updated || {}, existingAcc.id)) {
    const notUpdated = updResp?.notUpdated?.[existingAcc.id];
    const errDesc =
      notUpdated?.description ||
      notUpdated?.type ||
      'Provider rejected mailbox update.';
    console.error('[Stalwart syncStalwartUserPrincipal] Update rejected:', {
      id: existingAcc.id,
      type: notUpdated?.type,
      description: notUpdated?.description,
      properties: notUpdated?.properties,
    });
    throw new Error(String(errDesc));
  }
  return typeof existingAcc.id === 'string' && existingAcc.id ? existingAcc.id : null;
}

export async function buildStalwartMailingAliasMap(aliases: string[]) {
  const entries = await Promise.all(aliases.map(async (email, index) => {
    const [name, domain] = email.split('@');
    const domainId = await ensureStalwartDomainId(domain);
    if (!domainId) throw new Error('The alias domain is unavailable.');
    return [String(index), { name, domainId, enable: true }] as const;
  }));
  return Object.fromEntries(entries);
}

export async function syncStalwartSharedMailboxPrincipal(params: {
  email: string;
  aliases?: string[];
  isCreate?: boolean;
  expectedPrincipalId?: string;
  displayName: string;
  delegates: Array<{ email: string; accessLevel: 'FULL_ACCESS' | 'SEND_AS' | 'READ_ONLY' }>;
}) {
  const cleanEmail = (params.email || '').toLowerCase().trim();
  const [localPart, domainPart] = cleanEmail.split('@');
  if (!localPart || !domainPart) throw new Error('Invalid shared mailbox address.');

  const domainId = await ensureStalwartDomainId(domainPart);
  if (!domainId) {
    throw new Error(`Could not resolve mail domain "${domainPart}" on provider.`);
  }

  const mlResponses = await callStalwartJmap([
    ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
  ]);
  const routes = mlResponses.find(([method, , tag]) => method === 'x:MailingList/get' && tag === 'mlList')?.[1]?.list;
  if (!Array.isArray(routes)) throw new Error('Could not verify mailing list routes.');
  const matches = routes.filter(route => typeof route?.emailAddress === 'string' && route.emailAddress.trim().toLowerCase() === cleanEmail);
  if (matches.length > 1) throw new Error('The shared mailbox route is ambiguous.');
  const existingMl = matches[0];
  if (params.isCreate && existingMl) throw new Error('A provider route already exists for this address.');
  if (params.expectedPrincipalId && existingMl?.id !== params.expectedPrincipalId) {
    throw new Error('The shared mailbox provider route could not be verified.');
  }

  // Inbound mail to a Shared Mailbox is delivered to FULL_ACCESS and READ_ONLY delegates
  const recipientsEntries = new Map<string, boolean>();
  for (const del of params.delegates || []) {
    if (del.accessLevel !== 'FULL_ACCESS' && del.accessLevel !== 'READ_ONLY') continue;
    const cleanMem = (del.email || '').toLowerCase().trim();
    if (
      cleanMem &&
      cleanMem !== '__proto__' &&
      cleanMem !== 'constructor' &&
      cleanMem !== 'prototype'
    ) {
      recipientsEntries.set(cleanMem, true);
    }
  }
  const aliasMap = params.aliases === undefined ? {} : { aliases: await buildStalwartMailingAliasMap(params.aliases) };
  const recipientsMap: Record<string, boolean> = Object.fromEntries(recipientsEntries);

  if (!existingMl) {
    const createRes = await callStalwartJmap([
      [
        'x:MailingList/set',
        {
          accountId: 'b',
          create: {
            ml0: {
              name: localPart,
              domainId,
              description: params.displayName || localPart,
              recipients: recipientsMap,
              ...aliasMap,
            },
          },
        },
        'createSharedMl',
      ],
    ]);
    const setResp = createRes.find((r) => r[0] === 'x:MailingList/set' && r[2] === 'createSharedMl')?.[1];
    if (typeof setResp?.created?.ml0?.id !== 'string' || !setResp.created.ml0.id) {
      const errDesc =
        setResp?.notCreated?.ml0?.description ||
        setResp?.notCreated?.ml0?.type ||
        'Provider rejected shared mailbox creation.';
      throw new Error(String(errDesc));
    }
    return setResp.created.ml0.id as string;
  } else {
    const updRes = await callStalwartJmap([
      [
        'x:MailingList/set',
        {
          accountId: 'b',
          update: {
            [existingMl.id]: {
              description: params.displayName || existingMl.description || localPart,
              recipients: recipientsMap,
              ...aliasMap,
            },
          },
        },
        'updSharedMl',
      ],
    ]);
    const updResp = updRes.find((r) => r[0] === 'x:MailingList/set' && r[2] === 'updSharedMl')?.[1];
    if (!Object.hasOwn(updResp?.updated || {}, existingMl.id)) {
      const errDesc =
        updResp?.notUpdated?.[existingMl.id]?.description ||
        updResp?.notUpdated?.[existingMl.id]?.type ||
        'Provider rejected shared mailbox update.';
      throw new Error(String(errDesc));
    }
    return String(existingMl.id);
  }
}

export async function deleteStalwartSharedMailboxPrincipal(email: string, expectedPrincipalId?: string, ownershipUnconfirmed = false) {
  const cleanEmail = (email || '').toLowerCase().trim();
  if (!cleanEmail) return;
  try {
    const mlRes = await callStalwartJmap([
      ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
    ]);
    const mlList = mlRes.find((r) => r[0] === 'x:MailingList/get')?.[1]?.list;
    if (!Array.isArray(mlList)) throw new Error('Could not list shared mailbox principals.');
    const matches = mlList.filter(route => typeof route?.emailAddress === 'string' && route.emailAddress.trim().toLowerCase() === cleanEmail);
    if (matches.length > 1 || (matches.length === 1 && (ownershipUnconfirmed || (expectedPrincipalId && matches[0].id !== expectedPrincipalId)))) {
      throw new Error('The shared mailbox provider route could not be verified.');
    }
    const targetMl = matches[0];
    if (targetMl?.id) {
      const response = await callStalwartJmap([
        ['x:MailingList/set', { accountId: 'b', destroy: [targetMl.id] }, 'delSharedMl'],
      ]);
      const result = response.find(item => item[0] === 'x:MailingList/set' && item[2] === 'delSharedMl')?.[1];
      if (!result?.destroyed?.includes(targetMl.id) && result?.notDestroyed?.[targetMl.id]?.type !== 'notFound')
        throw new Error('Provider did not confirm shared mailbox deletion.');
    }
  } catch (err) {
    throw err;
  }
}

export async function calculateRollingQuota(orgData: any) {
  const quota = readMailQuota(orgData, new Date());
  const existing = orgData.mailHourlyBuckets || {};
  return {
    dailySentCount: quota.daily,
    monthlySentCount: quota.monthly,
    cleanedHourly: quota.hourly,
    cleanedDaily: orgData.mailDailyBuckets || {},
    hasChanges: Object.keys(existing).length !== Object.keys(quota.hourly).length ||
      Object.entries(quota.hourly).some(([key, count]) => existing[key] !== count),
  };
}

/**
 * Permanently purges:
 * 1) All Email Service data for organizations deactivated > 14 days ago.
 * 2) All soft-deleted email user accounts whose 14-day recovery window has expired.
 * Sends branded Revlet Alerts emails from alerts@revlet.me to organization owners.
 */
export async function purgeExpiredMailData(): Promise<{
  purgedOrgsCount: number;
  purgedUsersCount: number;
  notificationsSent: number;
}> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let purgedOrgsCount = 0;
  let purgedUsersCount = 0;
  let notificationsSent = 0;

  // 1. Deactivated Email Service > 14 days -> targeted indexed query instead of full collection scan
  const dueOrgsSnap = await adminDb
    .collection('organizations')
    .where('mailPurgeScheduledAt', '<=', nowIso)
    .get();

  for (const orgDoc of dueOrgsSnap.docs) {
    const orgData = orgDoc.data();
    const orgId = orgDoc.id;
    const domain = (orgData.domain || '').toLowerCase().trim();
    const orgName = orgData.name || domain || orgId;
    const ownerEmail = await resolveOrganizationOwnerEmail(orgData);

    if (!orgData.mailServiceActive && orgData.mailPurgeScheduledAt) {
      const activeHoldsSnap = await orgDoc.ref
        .collection('mailLegalHolds')
        .where('status', '==', 'active')
        .limit(1)
        .get();
      if (!activeHoldsSnap.empty) {
        await logMailAuditEvent({
          orgId,
          actorUid: 'system-cron',
          action: 'LEGAL_HOLD_PURGE_BLOCKED',
          target: orgId,
          metadata: { reason: 'Active Legal Hold prevented org mail purge' },
        });
        continue;
      }
      const scheduledMs = new Date(orgData.mailPurgeScheduledAt).getTime();
      if (!Number.isNaN(scheduledMs) && scheduledMs <= nowMs) {
        const usersSnap = await orgDoc.ref.collection('mailUsers').get();
        const groupsSnap = await orgDoc.ref.collection('mailGroups').get();
        const sharedSnap = await orgDoc.ref.collection('mailSharedMailboxes').get();
        const ousSnap = await orgDoc.ref.collection('mailOrgUnits').get();

        // Atomically claim the organization for purge inside a transaction so
        // concurrent cron runs cannot double-purge or race with reactivation.
        const claimedForPurge = await adminDb.runTransaction(async (tx) => {
          const freshOrgSnap = await tx.get(orgDoc.ref);
          const freshOrgData = freshOrgSnap.data() || {};
          if (
            !freshOrgSnap.exists ||
            freshOrgData.mailServiceActive === true ||
            !freshOrgData.mailPurgeScheduledAt ||
            freshOrgData.mailLifecycleState === 'purging' ||
            freshOrgData.mailLifecycleState === 'purged'
          ) {
            return false;
          }
          const freshScheduledMs = new Date(freshOrgData.mailPurgeScheduledAt).getTime();
          if (Number.isNaN(freshScheduledMs) || freshScheduledMs > nowMs) {
            return false;
          }
          tx.update(orgDoc.ref, {
            mailLifecycleState: 'purging',
            updatedAt: FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (!claimedForPurge) {
          continue;
        }

        // Re-check legal holds immediately after claiming so a newly placed hold still wins.
        const preDeleteHolds = await orgDoc.ref
          .collection('mailLegalHolds')
          .where('status', '==', 'active')
          .limit(1)
          .get();
        if (!preDeleteHolds.empty) {
          await orgDoc.ref.update({ mailLifecycleState: 'held', updatedAt: FieldValue.serverTimestamp() });
          await logMailAuditEvent({
            orgId,
            actorUid: 'system-cron',
            action: 'LEGAL_HOLD_PURGE_BLOCKED',
            target: orgId,
            metadata: { reason: 'Active Legal Hold placed before destructive org purge' },
          });
          continue;
        }

        // Remove user principals from Stalwart first; abort Firestore deletion if any fail
        // so the next cron run can retry cleanly without orphaning Stalwart accounts.
        let stalwartCleanupFailed = false;
        for (const uDoc of usersSnap.docs) {
          const primaryEmail = (uDoc.data().primaryEmail || '').toLowerCase().trim();
          if (primaryEmail) {
            const delRes = await dispatchStalwartApi('DELETE', `/api/principal/${encodeURIComponent(primaryEmail)}`);
            if (!delRes.ok) {
              stalwartCleanupFailed = true;
            }
          }
        }

        // Remove mailing lists & domain from Stalwart
        if (domain && !stalwartCleanupFailed) {
          try {
            const mlRes = await callStalwartJmap([
              ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
            ]);
            const mlList = mlRes.find((r) => r[0] === 'x:MailingList/get' && r[2] === 'mlList')?.[1]?.list;
            if (!Array.isArray(mlList)) throw new Error('Could not verify organization mailing lists.');
            const domainMls = mlList
              .filter((m) => (m.emailAddress || '').toLowerCase().endsWith(`@${domain}`))
              .map((m) => m.id)
              .filter(Boolean);
            if (domainMls.length > 0) {
              const delMlRes = await callStalwartJmap([
                ['x:MailingList/set', { accountId: 'b', destroy: domainMls }, 'delMls'],
              ]);
              const mlSetResp = delMlRes.find((r) => r[0] === 'x:MailingList/set' && r[2] === 'delMls')?.[1];
              if (domainMls.some(id => !mlSetResp?.destroyed?.includes(id) && mlSetResp?.notDestroyed?.[id]?.type !== 'notFound')) {
                stalwartCleanupFailed = true;
              }
            }
            const domRes = await callStalwartJmap([
              ['x:Domain/get', { accountId: 'b', ids: null }, 'domList'],
            ]);
            const domList = domRes.find((r) => r[0] === 'x:Domain/get' && r[2] === 'domList')?.[1]?.list;
            if (!Array.isArray(domList)) throw new Error('Could not verify organization domain.');
            const matchedDom = domList.find((d) => (d.name || '').toLowerCase() === domain);
            if (matchedDom?.id) {
              const delDomRes = await callStalwartJmap([
                ['x:Domain/set', { accountId: 'b', destroy: [matchedDom.id] }, 'delDom'],
              ]);
              const domSetResp = delDomRes.find((r) => r[0] === 'x:Domain/set' && r[2] === 'delDom')?.[1];
              if (!domSetResp?.destroyed?.includes(matchedDom.id) && domSetResp?.notDestroyed?.[matchedDom.id]?.type !== 'notFound') {
                stalwartCleanupFailed = true;
              }
            }
          } catch (stalwartErr) {
            console.error('[Stalwart Purge] Domain cleanup failed; deferring Firestore purge:', stalwartErr);
            stalwartCleanupFailed = true;
          }
        }

        if (stalwartCleanupFailed) {
          await orgDoc.ref.update({
            mailLifecycleState: 'deactivated',
            updatedAt: FieldValue.serverTimestamp(),
          });
          continue;
        }

        // Delete Firestore subcollections in batches
        const privateRecords = await Promise.all(
          ['mailUserMfa', 'mailUserSettings'].map(name => orgDoc.ref.collection(name).get())
        );
        const deviceRecords = await Promise.all(usersSnap.docs.map(user => user.ref.collection('appPasswords').listDocuments()));
        const allRefs = [
          ...deviceRecords.flat(),
          ...privateRecords.flatMap(snapshot => snapshot.docs.map(doc => doc.ref)),
          ...usersSnap.docs.map((d) => d.ref),
          ...groupsSnap.docs.map((d) => d.ref),
          ...sharedSnap.docs.map((d) => d.ref),
          ...ousSnap.docs.map((d) => d.ref),
        ];
        for (let i = 0; i < allRefs.length; i += 400) {
          const batch = adminDb.batch();
          allRefs.slice(i, i + 400).forEach((ref) => batch.delete(ref));
          await batch.commit();
        }

        await orgDoc.ref.update({
          mailLifecycleState: 'purged',
          mailPurgeScheduledAt: null,
          mailPurgeCompletedAt: nowIso,
          mailCatchAllUserId: null,
          mailCatchAllEmail: null,
          updatedAt: FieldValue.serverTimestamp(),
        });

        await invalidateOrgCache(orgId);

        await logMailAuditEvent({
          orgId,
          actorUid: 'system-retention-purge',
          actorEmail: 'alerts@revlet.me',
          action: 'MAIL_SERVICE_PURGED_14D',
          target: domain || orgId,
          metadata: {
            deletedUsersCount: usersSnap.size,
            deletedGroupsCount: groupsSnap.size,
            deletedOusCount: ousSnap.size,
          },
        });

        if (ownerEmail) {
          const sent = await sendRevletAlertEmail({
            to: ownerEmail,
            subject: `Email Service data permanently deleted for ${domain || orgName}`,
            title: 'Email Service Data Permanently Deleted',
            subtitle: '14-Day Deactivation Retention Completed',
            summaryLines: [
              `Your 14-day retention period following Email Service deactivation for ${orgName} (${domain}) has ended.`,
              'All mailboxes, aliases, groups, organizational units, and stored email data have been permanently deleted from Revlet mail servers.',
            ],
            details: [
              { label: 'Organization', value: orgName },
              { label: 'Domain', value: domain || '—' },
              { label: 'Removed Accounts', value: String(usersSnap.size) },
              { label: 'Removed Groups', value: String(groupsSnap.size) },
              { label: 'Completed At', value: nowIso },
            ],
          }).catch(() => false);
          if (sent) notificationsSent++;
        }

        purgedOrgsCount++;
      }
    }
  }

  // 2. Active organizations: purge individual soft-deleted accounts past 14-day recovery window
  const activeOrgsSnap = await adminDb
    .collection('organizations')
    .where('mailServiceActive', '==', true)
    .select('domain', 'name', 'ownerId', 'ownerEmail')
    .get();

  for (let idx = 0; idx < activeOrgsSnap.docs.length; idx += 10) {
    const chunk = activeOrgsSnap.docs.slice(idx, idx + 10);
    await Promise.all(
      chunk.map(async (orgDoc) => {
        const orgData = orgDoc.data();
        const orgId = orgDoc.id;
        const domain = (orgData.domain || '').toLowerCase().trim();
        const orgName = orgData.name || domain || orgId;

        const deletedSnap = await orgDoc.ref
          .collection('mailUsers')
          .where('status', '==', 'deleted')
          .get();

        if (deletedSnap.empty) return;
        const releaseRouting = await reserveMailRoutingChange(orgId).catch(() => null);
        if (!releaseRouting) return;
        try {

          // Check active legal holds before purging soft-deleted custodians
          const activeHoldsSnap = await orgDoc.ref
            .collection('mailLegalHolds')
            .where('status', '==', 'active')
            .get();
          let orgWideHold = false;
          const heldEmails = new Set<string>();
          for (const hDoc of activeHoldsSnap.docs) {
            const custodians: string[] = (hDoc.get('custodianEmails') ?? hDoc.get('custodians') ?? []).map((c: string) => String(c).toLowerCase().trim());
            if (hDoc.get('holdAllMailboxes') === true || custodians.length === 0 || custodians.includes('*')) {
              orgWideHold = true;
            } else {
              custodians.forEach((c) => heldEmails.add(c));
            }
          }

          let ownerEmail: string | null | undefined = undefined;
          for (const uDoc of deletedSnap.docs) {
            const uData = (await uDoc.ref.get()).data();
            if (uData?.status !== 'deleted' || !uData.recoverableUntil) continue;
            const expiryMs = new Date(uData.recoverableUntil).getTime();
            if (Number.isNaN(expiryMs) || expiryMs > nowMs) continue;

            const userEmail = (uData.primaryEmail || '').toLowerCase().trim();
            const custodianAddresses = [userEmail, ...(Array.isArray(uData.aliases) ? uData.aliases : [])]
              .map(address => String(address).trim().toLowerCase()).filter(Boolean);
            // Re-check active legal holds immediately before deleting each custodian
            // so a hold placed while a purge batch is running still blocks deletion.
            const latestHoldsSnap = await orgDoc.ref
              .collection('mailLegalHolds')
              .where('status', '==', 'active')
              .get();
            let blockedByHold = orgWideHold || custodianAddresses.some(address => heldEmails.has(address));
            if (!blockedByHold) {
              for (const hDoc of latestHoldsSnap.docs) {
                const hData = hDoc.data() || {};
                const custodians: string[] = Array.isArray(hData.custodianEmails)
                  ? hData.custodianEmails.map((c: string) => String(c).toLowerCase().trim())
                  : Array.isArray(hData.custodians)
                  ? hData.custodians.map((c: string) => String(c).toLowerCase().trim())
                  : [];
                if (
                  hData.holdAllMailboxes === true ||
                  custodians.length === 0 ||
                  custodians.includes('*') ||
                  custodianAddresses.some(address => custodians.includes(address))
                ) {
                  blockedByHold = true;
                  break;
                }
              }
            }
            if (blockedByHold) {
              await logMailAuditEvent({
                orgId,
                actorUid: 'system-cron',
                action: 'LEGAL_HOLD_PURGE_BLOCKED',
                target: userEmail || uDoc.id,
                metadata: { reason: 'Active Legal Hold prevented deleted mailbox purge' },
              });
              continue;
            }

            if (ownerEmail === undefined) {
              ownerEmail = await resolveOrganizationOwnerEmail(orgData);
            }

            // Remove Stalwart principal before deleting Firestore record so failed cleanups retry next run
            if (userEmail) {
              const delRes = await dispatchStalwartApi('DELETE', `/api/principal/${encodeURIComponent(userEmail)}`,
                typeof uData.stalwartAccountId === 'string' ? uData.stalwartAccountId : undefined);
              if (!delRes.ok && delRes.status !== 404) {
                continue;
              }
            }

            // Purge mailbox-scoped settings and MFA state so reused addresses never inherit prior data
            const batch = adminDb.batch();
            const recordIds = new Set([uDoc.id, ...(userEmail ? [encodeURIComponent(userEmail)] : [])]);
            for (const name of ['mailUserMfa', 'mailUserSettings']) {
              for (const id of recordIds) batch.delete(orgDoc.ref.collection(name).doc(id));
            }
            for (const device of await uDoc.ref.collection('appPasswords').listDocuments()) batch.delete(device);
            batch.delete(uDoc.ref);
            try {
              await batch.commit();
            } catch (error) {
              console.warn('[Mail retention] Mailbox records could not be purged:', error);
              continue;
            }

            await logMailAuditEvent({
              orgId,
              actorUid: 'system-retention-purge',
              actorEmail: 'alerts@revlet.me',
              action: 'MAIL_USER_PURGED_14D',
              target: userEmail || uDoc.id,
            });

            if (ownerEmail && userEmail) {
              const sent = await sendRevletAlertEmail({
                to: ownerEmail,
                subject: `Email account permanently deleted: ${userEmail}`,
                title: 'Email Account Permanently Deleted',
                subtitle: '14-Day Recovery Window Expired',
                summaryLines: [
                  `The deleted email account ${userEmail} in ${orgName} has passed its 14-day recovery window and has been permanently removed from Revlet mail servers.`,
                  'The live mailbox is no longer available for recovery. Backup retention is governed separately.',
                ],
                details: [
                  { label: 'Organization', value: orgName },
                  { label: 'Deleted Account', value: userEmail },
                  { label: 'Completed At', value: nowIso },
                ],
              }).catch(() => false);
              if (sent) notificationsSent++;
            }

            purgedUsersCount++;
          }
        } finally {
          await releaseRouting();
        }
      })
    );
  }

  return {
    purgedOrgsCount,
    purgedUsersCount,
    notificationsSent,
  };
}

// ============================================================================
// DOMAIN OWNERSHIP & INTERNAL ADDRESS UNIQUENESS GUARDS
// ============================================================================

/**
 * Enforces that an organization has active email service and owns the
 * verified mail domain binding before any Stalwart principal mutation.
 */
export async function assertActiveMailDomainBinding(
  orgId: string,
  orgData: any
): Promise<string> {
  if (orgData?.mailServiceActive !== true) {
    throw new Error('Email service must be activated before managing mailboxes or routing.');
  }

  const domain = String(orgData?.domain || '').toLowerCase().replace(/\.$/, '').trim();
  if (!domain) {
    throw new Error('Organization domain is not configured.');
  }

  const bindingRef = adminDb.collection('mailDomainBindings').doc(domain);
  const bindingSnap = await bindingRef.get();

  if (!bindingSnap.exists || bindingSnap.data()?.orgId !== orgId) {
    throw new Error('This domain does not have an active mail binding for this organization.');
  }

  return domain;
}

export async function reserveMailRoutingChange(orgId: string, addresses: string[] = []) {
  const ref = adminDb.collection('organizations').doc(orgId)
    .collection('mailRoutingReservations').doc('active');
  const token = randomUUID();
  await adminDb.runTransaction(async tx => {
    const existing = await tx.get(ref);
    if (existing.exists && Number(existing.get('expiresAt')) > Date.now()) {
      throw new Error('Another email routing change is in progress. Try again shortly.');
    }
    tx.set(ref, {
      token,
      addresses: [...new Set(addresses.map(address => address.trim().toLowerCase()).filter(Boolean))],
      expiresAt: Date.now() + 10 * 60_000,
    });
  });
  return async () => {
    try {
      await adminDb.runTransaction(async tx => {
        if ((await tx.get(ref)).get('token') === token) tx.delete(ref);
      });
    } catch {
      console.warn('[Mail routing] Reservation release failed. The lease will expire.');
    }
  };
}

export async function isEmailAddressTakenInOrg(
  orgId: string,
  candidateEmail: string,
  excludeUserId?: string,
  excludeGroupId?: string,
  excludeSharedMailboxId?: string
): Promise<string | null> {
  const normalized = candidateEmail.toLowerCase().trim();

  const usersSnap = await adminDb
    .collection('organizations')
    .doc(orgId)
    .collection('mailUsers')
    .get();

  for (const doc of usersSnap.docs) {
    if (excludeUserId && doc.id === excludeUserId) continue;
    const d = doc.data();
    // Treat any existing mailUsers document (including soft-deleted/expired-but-unpurged
    // or legal-hold accounts) as taken until actually purged from Firestore & Stalwart.
    if ((d.primaryEmail || '').toLowerCase() === normalized) {
      return `Address "${normalized}" is already assigned as a primary email account.`;
    }
    const aliases: string[] = Array.isArray(d.aliases) ? d.aliases : [];
    if (aliases.some((a) => a.toLowerCase() === normalized)) {
      return `Address "${normalized}" is already assigned as an email alias.`;
    }
  }

  const groupsSnap = await adminDb
    .collection('organizations')
    .doc(orgId)
    .collection('mailGroups')
    .get();

  for (const doc of groupsSnap.docs) {
    if (excludeGroupId && doc.id === excludeGroupId) continue;
    const d = doc.data();
    if ((d.groupEmail || '').toLowerCase() === normalized || [...(Array.isArray(d.aliases) ? d.aliases : []), ...(Array.isArray(d.routingPendingAliases) ? d.routingPendingAliases : [])]
      .some(alias => typeof alias === 'string' && alias.trim().toLowerCase() === normalized)) {
      return `Address "${normalized}" is already used by a group address.`;
    }
  }

  const sharedSnap = await adminDb
    .collection('organizations')
    .doc(orgId)
    .collection('mailSharedMailboxes')
    .get();

  for (const doc of sharedSnap.docs) {
    if (excludeSharedMailboxId && doc.id === excludeSharedMailboxId) continue;
    const d = doc.data();
    if ((d.email || '').toLowerCase() === normalized || [...(Array.isArray(d.aliases) ? d.aliases : []), ...(Array.isArray(d.routingPendingAliases) ? d.routingPendingAliases : [])]
      .some(alias => typeof alias === 'string' && alias.trim().toLowerCase() === normalized)) {
      return `Address "${normalized}" is already used by a shared mailbox.`;
    }
  }

  return null;
}
