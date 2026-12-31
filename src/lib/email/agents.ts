import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { adminDb } from '@/firebase/admin';
import {
  AGENT_KEY_PREFIX,
  effectiveAgentScopes,
  matchesActivityFilter,
  normalizeAllowedDomains,
  slugifyAgentName,
  type AgentActivityAction,
  type AgentActivityFilter,
  type AgentActivityStatus,
  type AgentPolicy,
  type AgentScope,
  type AgentStatus,
} from '@/lib/agent-inboxes-policy';
import {
  assertActiveMailDomainBinding,
  isEmailAddressTakenInOrg,
  logMailAuditEvent,
  reserveMailRoutingChange,
  syncStalwartUserPrincipal,
} from '@/lib/mail-internal';
import { hashMailPasswordAsync } from '@/lib/security/mail-crypto';
import { validateEmailLocalPart } from '@/lib/email/shared';

export interface AgentRecord {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  description: string;
  status: AgentStatus;
  policy: AgentPolicy;
  allowedRecipientDomains: string[];
  maxInboxes: number;
  dailySendLimit: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  inboxCount?: number;
  activeKeyCount?: number;
  lastActivityAt?: number | null;
}

export interface AgentApiKeyRecord {
  id: string;
  orgId: string;
  agentId: string;
  name: string;
  keyPrefix: string;
  scopes: AgentScope[];
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface AgentInboxRecord {
  id: string;
  agentId: string;
  primaryEmail: string;
  displayName: string;
  status: 'active' | 'suspended' | 'deleted';
  createdAt: string;
  updatedAt: string;
  ttlExpiresAt: number | null;
  stalwartAccountId: string | null;
}

export interface AgentActivityRecord {
  id: string;
  orgId: string;
  agentId: string;
  agentName: string;
  inboxId: string | null;
  inboxEmail: string | null;
  apiKeyId: string | null;
  action: AgentActivityAction;
  status: AgentActivityStatus;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: number;
  actorUid?: string | null;
  actorEmail?: string | null;
}

function orgRef(orgId: string) {
  return adminDb.collection('organizations').doc(orgId);
}

function agentsCol(orgId: string) {
  return orgRef(orgId).collection('agents');
}

function activityCol(orgId: string) {
  return orgRef(orgId).collection('agentActivity');
}

function keysCol() {
  return adminDb.collection('agentApiKeys');
}

export function hashAgentKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('hex');
}

export async function recordAgentActivity(params: {
  orgId: string;
  agentId: string;
  agentName?: string;
  inboxId?: string | null;
  inboxEmail?: string | null;
  apiKeyId?: string | null;
  action: AgentActivityAction;
  status?: AgentActivityStatus;
  summary: string;
  metadata?: Record<string, unknown>;
  actorUid?: string | null;
  actorEmail?: string | null;
}): Promise<AgentActivityRecord> {
  const now = Date.now();
  let agentName = params.agentName || '';
  if (!agentName) {
    const snap = await agentsCol(params.orgId).doc(params.agentId).get().catch(() => null);
    agentName = String(snap?.get('name') || params.agentId);
  }
  const docRef = activityCol(params.orgId).doc();
  const record: AgentActivityRecord = {
    id: docRef.id,
    orgId: params.orgId,
    agentId: params.agentId,
    agentName,
    inboxId: params.inboxId ?? null,
    inboxEmail: params.inboxEmail ? params.inboxEmail.toLowerCase().trim() : null,
    apiKeyId: params.apiKeyId ?? null,
    action: params.action,
    status: params.status ?? 'ok',
    summary: params.summary.slice(0, 500),
    metadata: params.metadata ?? {},
    createdAt: now,
    actorUid: params.actorUid ?? null,
    actorEmail: params.actorEmail ?? null,
  };
  await docRef.set(record);
  return record;
}

export async function listAgents(orgId: string): Promise<AgentRecord[]> {
  const snap = await agentsCol(orgId).orderBy('createdAt', 'desc').get();
  return snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      orgId,
      name: String(d.name || ''),
      slug: String(d.slug || doc.id),
      description: String(d.description || ''),
      status: (d.status || 'active') as AgentStatus,
      policy: (d.policy || 'draft-only') as AgentPolicy,
      allowedRecipientDomains: Array.isArray(d.allowedRecipientDomains)
        ? d.allowedRecipientDomains
        : [],
      maxInboxes: Number(d.maxInboxes ?? 10),
      dailySendLimit: Number(d.dailySendLimit ?? 100),
      createdAt: Number(d.createdAt || 0),
      updatedAt: Number(d.updatedAt || 0),
      createdBy: String(d.createdBy || ''),
    };
  });
}

export async function listAgentApiKeys(orgId: string, agentId?: string): Promise<AgentApiKeyRecord[]> {
  let query: FirebaseFirestore.Query = keysCol().where('orgId', '==', orgId);
  if (agentId) {
    query = query.where('agentId', '==', agentId);
  }
  const snap = await query.get();
  const items: AgentApiKeyRecord[] = snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: String(d.id || doc.id),
      orgId: String(d.orgId || orgId),
      agentId: String(d.agentId || ''),
      name: String(d.name || ''),
      keyPrefix: String(d.keyPrefix || AGENT_KEY_PREFIX),
      scopes: Array.isArray(d.scopes) ? (d.scopes as AgentScope[]) : [],
      createdAt: Number(d.createdAt || 0),
      lastUsedAt: d.lastUsedAt ? Number(d.lastUsedAt) : null,
      expiresAt: d.expiresAt ? Number(d.expiresAt) : null,
      revokedAt: d.revokedAt ? Number(d.revokedAt) : null,
    };
  });
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}

export async function listAgentInboxes(orgId: string, agentId?: string): Promise<AgentInboxRecord[]> {
  let query: FirebaseFirestore.Query = orgRef(orgId)
    .collection('mailUsers')
    .where('accountType', '==', 'agent');
  if (agentId) {
    query = query.where('agentId', '==', agentId);
  }
  const snap = await query.get();
  const items: AgentInboxRecord[] = snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      agentId: String(d.agentId || ''),
      primaryEmail: String(d.primaryEmail || ''),
      displayName: String(d.displayName || ''),
      status: (d.status || 'active') as 'active' | 'suspended' | 'deleted',
      createdAt: typeof d.createdAt === 'string' ? d.createdAt : new Date(d.createdAt || 0).toISOString(),
      updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : new Date(d.updatedAt || 0).toISOString(),
      ttlExpiresAt: typeof d.ttlExpiresAt === 'number' ? d.ttlExpiresAt : null,
      stalwartAccountId: d.stalwartAccountId ? String(d.stalwartAccountId) : null,
    };
  });
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items;
}

export async function getAgentInboxesOverview(orgId: string) {
  const [agents, keys, inboxes, recentActivity] = await Promise.all([
    listAgents(orgId),
    listAgentApiKeys(orgId),
    listAgentInboxes(orgId),
    listAgentActivity(orgId, {}, 100),
  ]);

  const now = Date.now();
  const last24h = now - 86_400_000;

  const enrichedAgents: AgentRecord[] = agents.map((agent) => {
    const agentInboxes = inboxes.filter((i) => i.agentId === agent.id && i.status === 'active');
    const agentKeys = keys.filter(
      (k) =>
        k.agentId === agent.id &&
        k.revokedAt === null &&
        (k.expiresAt === null || k.expiresAt > now)
    );
    const agentEvents = recentActivity.events.filter((e) => e.agentId === agent.id);
    return {
      ...agent,
      inboxCount: agentInboxes.length,
      activeKeyCount: agentKeys.length,
      lastActivityAt: agentEvents[0]?.createdAt ?? null,
    };
  });

  return {
    agents: enrichedAgents,
    keys,
    inboxes,
    events: recentActivity.events,
    summary: {
      activeAgents: enrichedAgents.filter((a) => a.status === 'active').length,
      totalInboxes: inboxes.filter((i) => i.status === 'active').length,
      activeKeys: keys.filter(
        (k) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now)
      ).length,
      events24h: recentActivity.events.filter((e) => e.createdAt >= last24h).length,
    },
  };
}

export async function createAgent(params: {
  orgId: string;
  name: string;
  description?: string;
  policy?: AgentPolicy;
  allowedRecipientDomains?: string[];
  maxInboxes?: number;
  dailySendLimit?: number;
  actorUid: string;
  actorEmail: string;
}): Promise<AgentRecord> {
  const now = Date.now();
  const cleanName = params.name.trim().slice(0, 80);
  if (!cleanName) throw new Error('Agent name is required.');
  const slug = slugifyAgentName(cleanName);
  const docRef = agentsCol(params.orgId).doc();
  const record: AgentRecord = {
    id: docRef.id,
    orgId: params.orgId,
    name: cleanName,
    slug,
    description: (params.description || '').trim().slice(0, 300),
    status: 'active',
    policy: params.policy || 'draft-only',
    allowedRecipientDomains: normalizeAllowedDomains(params.allowedRecipientDomains || []),
    maxInboxes: Math.max(1, Math.min(500, Math.floor(params.maxInboxes ?? 10))),
    dailySendLimit: Math.max(0, Math.min(5000, Math.floor(params.dailySendLimit ?? 100))),
    createdAt: now,
    updatedAt: now,
    createdBy: params.actorUid,
  };
  await docRef.set(record);
  await recordAgentActivity({
    orgId: params.orgId,
    agentId: record.id,
    agentName: record.name,
    action: 'agent.created',
    status: 'ok',
    summary: `Created agent "${record.name}" (${record.policy})`,
    metadata: {
      policy: record.policy,
      maxInboxes: record.maxInboxes,
      dailySendLimit: record.dailySendLimit,
    },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_CREATED',
    target: record.name,
    metadata: { agentId: record.id, policy: record.policy },
  });
  return { ...record, inboxCount: 0, activeKeyCount: 0, lastActivityAt: now };
}

export async function updateAgent(params: {
  orgId: string;
  agentId: string;
  name?: string;
  description?: string;
  status?: AgentStatus;
  policy?: AgentPolicy;
  allowedRecipientDomains?: string[];
  maxInboxes?: number;
  dailySendLimit?: number;
  actorUid: string;
  actorEmail: string;
}): Promise<AgentRecord> {
  const ref = agentsCol(params.orgId).doc(params.agentId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Agent not found.');
  const existing = snap.data()!;
  const now = Date.now();
  const patch: Record<string, unknown> = { updatedAt: now };

  if (params.name !== undefined) {
    const clean = params.name.trim().slice(0, 80);
    if (!clean) throw new Error('Agent name cannot be empty.');
    patch.name = clean;
    patch.slug = slugifyAgentName(clean);
  }
  if (params.description !== undefined) {
    patch.description = params.description.trim().slice(0, 300);
  }
  if (params.status !== undefined) {
    patch.status = params.status;
  }
  if (params.policy !== undefined) {
    patch.policy = params.policy;
  }
  if (params.allowedRecipientDomains !== undefined) {
    patch.allowedRecipientDomains = normalizeAllowedDomains(params.allowedRecipientDomains);
  }
  if (params.maxInboxes !== undefined) {
    patch.maxInboxes = Math.max(1, Math.min(500, Math.floor(params.maxInboxes)));
  }
  if (params.dailySendLimit !== undefined) {
    patch.dailySendLimit = Math.max(0, Math.min(5000, Math.floor(params.dailySendLimit)));
  }

  await ref.update(patch);
  const merged = { ...existing, ...patch, id: snap.id, orgId: params.orgId } as AgentRecord;

  const action: AgentActivityAction =
    params.status && params.status !== existing.status
      ? params.status === 'paused'
        ? 'agent.paused'
        : params.status === 'active'
          ? 'agent.resumed'
          : 'agent.updated'
      : 'agent.updated';

  const summary =
    action === 'agent.paused'
      ? `Paused agent "${merged.name}"`
      : action === 'agent.resumed'
        ? `Resumed agent "${merged.name}"`
        : `Updated policy/settings for "${merged.name}" (${merged.policy})`;

  await recordAgentActivity({
    orgId: params.orgId,
    agentId: merged.id,
    agentName: merged.name,
    action,
    status: 'ok',
    summary,
    metadata: patch,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });

  return merged;
}

export async function deleteAgent(params: {
  orgId: string;
  agentId: string;
  actorUid: string;
  actorEmail: string;
}): Promise<{ ok: true }> {
  const ref = agentsCol(params.orgId).doc(params.agentId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Agent not found.');
  const name = String(snap.get('name') || params.agentId);
  const now = Date.now();

  // Revoke all API keys belonging to this agent
  const keySnap = await keysCol()
    .where('orgId', '==', params.orgId)
    .where('agentId', '==', params.agentId)
    .get();
  const batch = adminDb.batch();
  for (const k of keySnap.docs) {
    if (k.get('revokedAt') == null) {
      batch.update(k.ref, { revokedAt: now });
    }
  }
  batch.delete(ref);
  await batch.commit();

  // Retire active agent inboxes best-effort
  const inboxes = await listAgentInboxes(params.orgId, params.agentId);
  for (const inbox of inboxes) {
    if (inbox.status === 'active') {
      await retireAgentInbox({
        orgId: params.orgId,
        agentId: params.agentId,
        inboxId: inbox.id,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        silentActivity: true,
      }).catch(() => {});
    }
  }

  await recordAgentActivity({
    orgId: params.orgId,
    agentId: params.agentId,
    agentName: name,
    action: 'agent.deleted',
    status: 'ok',
    summary: `Deleted agent "${name}", revoked ${keySnap.size} key(s), retired ${inboxes.filter((i) => i.status === 'active').length} inbox(es)`,
    metadata: { keysRevoked: keySnap.size, inboxesCount: inboxes.length },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });

  return { ok: true };
}

export async function createAgentApiKey(params: {
  orgId: string;
  agentId: string;
  name: string;
  scopes: AgentScope[];
  days: 30 | 90 | 365 | null;
  actorUid: string;
  actorEmail: string;
}): Promise<{ key: string; record: AgentApiKeyRecord }> {
  const agentSnap = await agentsCol(params.orgId).doc(params.agentId).get();
  if (!agentSnap.exists) throw new Error('Agent not found.');
  const agentName = String(agentSnap.get('name') || params.agentId);

  const cleanName = params.name.trim().slice(0, 80);
  if (!cleanName) throw new Error('API key name is required.');

  const existing = await listAgentApiKeys(params.orgId, params.agentId);
  const now = Date.now();
  const activeCount = existing.filter(
    (k) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now)
  ).length;
  if (activeCount >= 20) {
    throw new Error('Maximum of 20 active API keys per agent reached.');
  }

  const rawKey = AGENT_KEY_PREFIX + randomBytes(32).toString('base64url');
  const hash = hashAgentKey(rawKey);
  const keyId = randomUUID();
  const expiresAt = params.days ? now + params.days * 86_400_000 : null;
  const keyPrefix = rawKey.slice(0, 12) + '…';

  const record: AgentApiKeyRecord = {
    id: keyId,
    orgId: params.orgId,
    agentId: params.agentId,
    name: cleanName,
    keyPrefix,
    scopes: [...new Set(params.scopes)],
    createdAt: now,
    lastUsedAt: null,
    expiresAt,
    revokedAt: null,
  };

  await keysCol().doc(hash).set({
    ...record,
    createdBy: params.actorUid,
    ...(expiresAt ? { expireAt: new Date(expiresAt) } : {}),
  });

  await recordAgentActivity({
    orgId: params.orgId,
    agentId: params.agentId,
    agentName,
    apiKeyId: keyId,
    action: 'key.created',
    status: 'ok',
    summary: `Created API key "${cleanName}" (${keyPrefix})`,
    metadata: { keyId, keyPrefix, scopes: record.scopes, expiresAt },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });

  return { key: rawKey, record };
}

export async function revokeAgentApiKey(params: {
  orgId: string;
  keyId: string;
  actorUid: string;
  actorEmail: string;
}): Promise<{ ok: true }> {
  const snap = await keysCol()
    .where('orgId', '==', params.orgId)
    .where('id', '==', params.keyId)
    .limit(1)
    .get();
  if (snap.empty) throw new Error('API key not found.');
  const doc = snap.docs[0];
  const d = doc.data();
  const now = Date.now();
  await doc.ref.update({ revokedAt: now });

  await recordAgentActivity({
    orgId: params.orgId,
    agentId: String(d.agentId || ''),
    apiKeyId: params.keyId,
    action: 'key.revoked',
    status: 'ok',
    summary: `Revoked API key "${String(d.name || params.keyId)}" (${String(d.keyPrefix || AGENT_KEY_PREFIX)})`,
    metadata: { keyId: params.keyId },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });

  return { ok: true };
}

export async function createAgentInbox(params: {
  orgId: string;
  orgData: FirebaseFirestore.DocumentData;
  agentId: string;
  emailPrefix: string;
  displayName?: string;
  ttlDays?: number | null;
  actorUid?: string | null;
  actorEmail?: string | null;
  apiKeyId?: string | null;
}): Promise<AgentInboxRecord> {
  const agentSnap = await agentsCol(params.orgId).doc(params.agentId).get();
  if (!agentSnap.exists) throw new Error('Agent not found.');
  const agentData = agentSnap.data()!;
  if (agentData.status === 'revoked') throw new Error('Agent has been revoked.');

  const existingInboxes = await listAgentInboxes(params.orgId, params.agentId);
  const activeCount = existingInboxes.filter((i) => i.status === 'active').length;
  const maxInboxes = Number(agentData.maxInboxes ?? 10);
  if (activeCount >= maxInboxes) {
    throw new Error(`Agent inbox limit reached (${maxInboxes}).`);
  }

  const domain = await assertActiveMailDomainBinding(params.orgId, params.orgData);
  const prefixCheck = validateEmailLocalPart(params.emailPrefix, 'Inbox prefix');
  if (!prefixCheck.valid) {
    throw new Error(prefixCheck.error || 'Invalid inbox address.');
  }

  const primaryEmail = `${prefixCheck.prefix}@${domain}`;
  const displayName = (params.displayName || `${agentData.name} (${prefixCheck.prefix})`)
    .trim()
    .slice(0, 120);

  const releaseRouting = await reserveMailRoutingChange(params.orgId, [primaryEmail]);
  try {
    const conflictError = await isEmailAddressTakenInOrg(params.orgId, primaryEmail);
    if (conflictError) {
      throw new Error(conflictError);
    }

    const stalwartAccountId = await syncStalwartUserPrincipal({
      primaryEmail,
      displayName,
      orgUnitPath: '/agents',
      aliases: [],
      domain,
      isCatchAllTarget: false,
      isCreate: true,
    });

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const ttlExpiresAt =
      typeof params.ttlDays === 'number' && params.ttlDays > 0
        ? nowMs + Math.min(365, Math.floor(params.ttlDays)) * 86_400_000
        : null;

    // Strong random internal password — agent authenticates via scoped API key, never password login
    const internalSecret = randomBytes(32).toString('base64url');
    const docRef = await orgRef(params.orgId)
      .collection('mailUsers')
      .add({
        accountType: 'agent',
        agentId: params.agentId,
        firstName: String(agentData.name || 'Agent').slice(0, 64),
        lastName: prefixCheck.prefix.slice(0, 64),
        displayName,
        primaryEmail,
        passwordHash: await hashMailPasswordAsync(internalSecret),
        stalwartAccountId: stalwartAccountId || null,
        aliases: [],
        orgUnitPath: '/agents',
        status: 'active',
        ttlExpiresAt,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
        recoverableUntil: null,
      });

    await recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      agentName: String(agentData.name || params.agentId),
      inboxId: docRef.id,
      inboxEmail: primaryEmail,
      apiKeyId: params.apiKeyId ?? null,
      action: 'inbox.created',
      status: 'ok',
      summary: `Created inbox ${primaryEmail}`,
      metadata: { displayName, ttlExpiresAt },
      actorUid: params.actorUid ?? null,
      actorEmail: params.actorEmail ?? null,
    });

    return {
      id: docRef.id,
      agentId: params.agentId,
      primaryEmail,
      displayName,
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
      ttlExpiresAt,
      stalwartAccountId: stalwartAccountId || null,
    };
  } finally {
    await releaseRouting();
  }
}

export async function retireAgentInbox(params: {
  orgId: string;
  agentId: string;
  inboxId: string;
  actorUid?: string | null;
  actorEmail?: string | null;
  apiKeyId?: string | null;
  silentActivity?: boolean;
}): Promise<{ ok: true }> {
  const ref = orgRef(params.orgId).collection('mailUsers').doc(params.inboxId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Agent inbox not found.');
  const d = snap.data()!;
  if (d.accountType !== 'agent' || d.agentId !== params.agentId) {
    throw new Error('Inbox does not belong to this agent.');
  }

  const primaryEmail = String(d.primaryEmail || '');
  const domain = primaryEmail.split('@')[1] || '';
  if (primaryEmail && domain) {
    await syncStalwartUserPrincipal({
      primaryEmail,
      displayName: String(d.displayName || primaryEmail),
      orgUnitPath: '/agents',
      aliases: [],
      domain,
      isCatchAllTarget: false,
      requireExisting: false,
      expectedPrincipalId: d.stalwartAccountId || null,
      disabled: true,
    }).catch(() => {});
  }

  const nowIso = new Date().toISOString();
  await ref.update({
    status: 'deleted',
    deletedAt: nowIso,
    updatedAt: nowIso,
  });

  if (!params.silentActivity) {
    await recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      inboxId: params.inboxId,
      inboxEmail: primaryEmail,
      apiKeyId: params.apiKeyId ?? null,
      action: 'inbox.retired',
      status: 'ok',
      summary: `Retired inbox ${primaryEmail}`,
      metadata: {},
      actorUid: params.actorUid ?? null,
      actorEmail: params.actorEmail ?? null,
    });
  }

  return { ok: true };
}

export async function listAgentActivity(
  orgId: string,
  filter: AgentActivityFilter = {},
  limit = 100
): Promise<{ events: AgentActivityRecord[]; hasMore: boolean }> {
  const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  let query: FirebaseFirestore.Query = activityCol(orgId);
  if (filter.agentId) {
    query = query.where('agentId', '==', filter.agentId);
  }
  const fetchLimit = Math.min(500, safeLimit * 3);
  const snap = await query.orderBy('createdAt', 'desc').limit(fetchLimit).get();

  const matched: AgentActivityRecord[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    const record: AgentActivityRecord = {
      id: doc.id,
      orgId: String(d.orgId || orgId),
      agentId: String(d.agentId || ''),
      agentName: String(d.agentName || d.agentId || ''),
      inboxId: d.inboxId ? String(d.inboxId) : null,
      inboxEmail: d.inboxEmail ? String(d.inboxEmail) : null,
      apiKeyId: d.apiKeyId ? String(d.apiKeyId) : null,
      action: (d.action || 'agent.updated') as AgentActivityAction,
      status: (d.status || 'ok') as AgentActivityStatus,
      summary: String(d.summary || ''),
      metadata: (d.metadata && typeof d.metadata === 'object' ? d.metadata : {}) as Record<string, unknown>,
      createdAt: Number(d.createdAt || 0),
      actorUid: d.actorUid ? String(d.actorUid) : null,
      actorEmail: d.actorEmail ? String(d.actorEmail) : null,
    };
    if (matchesActivityFilter(record, filter)) {
      matched.push(record);
      if (matched.length >= safeLimit + 1) break;
    }
  }

  return {
    events: matched.slice(0, safeLimit),
    hasMore: matched.length > safeLimit,
  };
}

export async function verifyAgentApiKey(hash: string) {
  const doc = await keysCol().doc(hash).get();
  if (!doc.exists) return null;
  const d = doc.data()!;
  const now = Date.now();
  if (d.revokedAt !== null && d.revokedAt !== undefined) return null;
  if (typeof d.expiresAt === 'number' && d.expiresAt <= now) return null;

  const orgId = String(d.orgId || '');
  const agentId = String(d.agentId || '');
  if (!orgId || !agentId) return null;

  const [orgSnap, agentSnap] = await Promise.all([
    orgRef(orgId).get(),
    agentsCol(orgId).doc(agentId).get(),
  ]);
  if (!orgSnap.exists || !agentSnap.exists) return null;
  const orgData = orgSnap.data()!;
  const agentData = agentSnap.data()!;
  if (orgData.mailServiceActive !== true) return null;
  if (agentData.status !== 'active') return null;

  const policy = (agentData.policy || 'draft-only') as AgentPolicy;
  const scopes = effectiveAgentScopes(Array.isArray(d.scopes) ? d.scopes : [], policy);
  if (scopes.length === 0) return { forbidden: true as const, policy };

  // Update lastUsedAt asynchronously (non-blocking)
  void doc.ref.update({ lastUsedAt: now }).catch(() => {});

  return {
    forbidden: false as const,
    orgId,
    orgData,
    agentId,
    agentName: String(agentData.name || agentId),
    apiKeyId: String(d.id || doc.id),
    policy,
    scopes,
    allowedRecipientDomains: Array.isArray(agentData.allowedRecipientDomains)
      ? agentData.allowedRecipientDomains
      : [],
    maxInboxes: Number(agentData.maxInboxes ?? 10),
    dailySendLimit: Number(agentData.dailySendLimit ?? 100),
  };
}
