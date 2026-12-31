import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { adminDb } from '@/firebase/admin';
import {
  AGENT_KEY_PREFIX,
  AGENT_SANDBOX_DAILY_SEND_CAP,
  AGENT_SANDBOX_DOMAIN,
  AGENT_SANDBOX_MAX_INBOXES,
  AgentError,
  effectiveAgentScopes,
  evaluateAgentReputation,
  isOrgEligibleForAgents,
  isRecipientAllowed,
  isSandboxAgentEmail,
  matchesActivityFilter,
  normalizeAllowedDomains,
  slugifyAgentName,
  todayUtcKey,
  type AgentActivityAction,
  type AgentActivityFilter,
  type AgentActivityStatus,
  type AgentPolicy,
  type AgentScope,
  type AgentStatus,
} from '@/lib/agent-inboxes-policy';
import {
  assertActiveMailDomainBinding,
  callStalwartJmap,
  findStalwartAccountByEmail,
  isEmailAddressTakenInOrg,
  logMailAuditEvent,
  reserveMailRoutingChange,
  syncStalwartUserPrincipal,
} from '@/lib/mail-internal';
import { hashMailPasswordAsync } from '@/lib/security/mail-crypto';
import { validateEmailLocalPart } from '@/lib/email/shared';
import { REVLET_MAIL_PLANS, resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import {
  AGENT_WEBHOOK_EVENTS,
  dispatchAgentWebhooks,
  type AgentWebhookEvent,
} from '@/lib/agent-webhooks';
import { assertPodExists, listAgentPods } from '@/lib/email/agent-pods';

const ACTIVITY_TTL_MS = 90 * 86_400_000;
const USAGE_TTL_MS = 7 * 86_400_000;

export interface AgentOrgSettings {
  enabled: boolean;
  defaultPolicy: AgentPolicy;
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface AgentRecord {
  id: string;
  orgId: string;
  podId?: string | null;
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
  autoPausedAt?: number | null;
  autoPausedReason?: string | null;
  reputation?: {
    bounceRate: number;
    complaintRate: number;
    bounces: number;
    complaints: number;
  };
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
  podId?: string | null;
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

function settingsRef(orgId: string) {
  return orgRef(orgId).collection('mailAgentSettings').doc('default');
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

export async function getAgentOrgSettings(orgId: string): Promise<AgentOrgSettings> {
  const snap = await settingsRef(orgId).get();
  if (!snap.exists) {
    return {
      enabled: true,
      defaultPolicy: 'draft-only',
      updatedAt: null,
      updatedBy: null,
    };
  }
  const d = snap.data()!;
  return {
    enabled: d.enabled !== false,
    defaultPolicy: (['allow', 'draft-only', 'disabled'].includes(String(d.defaultPolicy))
      ? d.defaultPolicy
      : 'draft-only') as AgentPolicy,
    updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : null,
    updatedBy: d.updatedBy ? String(d.updatedBy) : null,
  };
}

export async function setAgentOrgSettings(params: {
  orgId: string;
  enabled: boolean;
  defaultPolicy: AgentPolicy;
  actorUid: string;
  actorEmail: string;
}): Promise<AgentOrgSettings> {
  const now = Date.now();
  const payload = {
    enabled: Boolean(params.enabled),
    defaultPolicy: params.defaultPolicy,
    updatedAt: now,
    updatedBy: params.actorUid,
  };
  await settingsRef(params.orgId).set(payload, { merge: true });
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_ORG_POLICY_UPDATED',
    target: 'mailAgentSettings',
    metadata: { enabled: payload.enabled, defaultPolicy: payload.defaultPolicy },
  });
  return payload;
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
  await docRef.set({
    ...record,
    expireAt: new Date(now + ACTIVITY_TTL_MS),
  });
  if (
    params.action !== 'email.received' &&
    (AGENT_WEBHOOK_EVENTS as readonly string[]).includes(params.action)
  ) {
    void dispatchAgentWebhooks({
      orgId: params.orgId,
      agentId: params.agentId,
      event: params.action as AgentWebhookEvent,
      inboxId: record.inboxId,
      inboxEmail: record.inboxEmail,
      data: {
        eventId: record.id,
        status: record.status,
        summary: record.summary,
        ...record.metadata,
      },
    }).catch(() => {});
  }
  return record;
}

export async function listAgents(orgId: string): Promise<AgentRecord[]> {
  const snap = await agentsCol(orgId).orderBy('createdAt', 'desc').get();
  return snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      orgId,
      podId: d.podId ? String(d.podId) : null,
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
      autoPausedAt: typeof d.autoPausedAt === 'number' ? d.autoPausedAt : null,
      autoPausedReason: d.autoPausedReason ? String(d.autoPausedReason) : null,
      reputation: {
        bounceRate: Number(d.reputationBounceRate || 0),
        complaintRate: Number(d.reputationComplaintRate || 0),
        bounces: Number(d.reputationBounces || 0),
        complaints: Number(d.reputationComplaints || 0),
      },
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

export async function listAgentInboxes(
  orgId: string,
  agentId?: string,
  podId?: string
): Promise<AgentInboxRecord[]> {
  let query: FirebaseFirestore.Query = orgRef(orgId)
    .collection('mailUsers')
    .where('accountType', '==', 'agent');
  if (agentId) {
    query = query.where('agentId', '==', agentId);
  }
  const snap = await query.get();
  const items: AgentInboxRecord[] = snap.docs
    .filter((doc) => !podId || String(doc.data()?.podId || '') === podId)
    .map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        agentId: String(d.agentId || ''),
        podId: d.podId ? String(d.podId) : null,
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
  const [agents, keys, inboxes, recentActivity, orgSettings, pods] = await Promise.all([
    listAgents(orgId),
    listAgentApiKeys(orgId),
    listAgentInboxes(orgId),
    listAgentActivity(orgId, {}, 120),
    getAgentOrgSettings(orgId),
    listAgentPods(orgId).catch(() => []),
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

  const enrichedPods = pods.map((pod) => ({
    ...pod,
    agentCount: enrichedAgents.filter((a) => a.podId === pod.id).length,
    inboxCount: inboxes.filter((i) => i.podId === pod.id && i.status === 'active').length,
  }));

  return {
    orgSettings,
    pods: enrichedPods,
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
  podId?: string | null;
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
  if (!cleanName) throw new AgentError(400, 'INVALID_NAME', 'Agent name is required.');
  if (params.podId) await assertPodExists(params.orgId, params.podId);
  const slug = slugifyAgentName(cleanName);
  const docRef = agentsCol(params.orgId).doc();
  const record: AgentRecord = {
    id: docRef.id,
    orgId: params.orgId,
    podId: params.podId || null,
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
    summary: `Created assistant "${record.name}"`,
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
  podId?: string | null;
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
  if (!snap.exists) throw new AgentError(404, 'AGENT_NOT_FOUND', 'Agent not found.');
  const existing = snap.data()!;
  const now = Date.now();
  const patch: Record<string, unknown> = { updatedAt: now };

  if (params.podId !== undefined) {
    if (params.podId) await assertPodExists(params.orgId, params.podId);
    patch.podId = params.podId || null;
  }

  if (params.name !== undefined) {
    const clean = params.name.trim().slice(0, 80);
    if (!clean) throw new AgentError(400, 'INVALID_NAME', 'Agent name cannot be empty.');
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
      ? `Paused assistant "${merged.name}"`
      : action === 'agent.resumed'
        ? `Resumed assistant "${merged.name}"`
        : `Updated permissions for "${merged.name}"`;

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
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_UPDATED',
    target: merged.name,
    metadata: { agentId: merged.id, changedFields: Object.keys(patch) },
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
  if (!snap.exists) throw new AgentError(404, 'AGENT_NOT_FOUND', 'Agent not found.');
  const name = String(snap.get('name') || params.agentId);
  const now = Date.now();

  const keySnap = await keysCol()
    .where('orgId', '==', params.orgId)
    .where('agentId', '==', params.agentId)
    .get();
  const batch = adminDb.batch();
  let revokedKeys = 0;
  for (const k of keySnap.docs) {
    if (k.get('revokedAt') == null) {
      batch.update(k.ref, { revokedAt: now, expireAt: new Date(now + 86_400_000) });
      revokedKeys += 1;
    }
  }
  batch.delete(ref);
  await batch.commit();

  const inboxes = await listAgentInboxes(params.orgId, params.agentId);
  let retiredInboxes = 0;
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
      retiredInboxes += 1;
    }
  }

  await recordAgentActivity({
    orgId: params.orgId,
    agentId: params.agentId,
    agentName: name,
    action: 'agent.deleted',
    status: 'ok',
    summary: `Removed assistant "${name}", disabled ${revokedKeys} key(s) and retired ${retiredInboxes} inbox(es)`,
    metadata: { keysRevoked: revokedKeys, inboxesRetired: retiredInboxes },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_DELETED',
    target: name,
    metadata: { agentId: params.agentId, keysRevoked: revokedKeys, inboxesRetired: retiredInboxes },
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
  if (!agentSnap.exists) throw new AgentError(404, 'AGENT_NOT_FOUND', 'Agent not found.');
  const agentName = String(agentSnap.get('name') || params.agentId);

  const cleanName = params.name.trim().slice(0, 80);
  if (!cleanName) throw new AgentError(400, 'INVALID_NAME', 'Access key label is required.');

  const existing = await listAgentApiKeys(params.orgId, params.agentId);
  const now = Date.now();
  const activeCount = existing.filter(
    (k) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now)
  ).length;
  if (activeCount >= 20) {
    throw new AgentError(409, 'KEY_LIMIT_REACHED', 'Maximum of 20 active access keys per assistant reached.');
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
    summary: `Created access key "${cleanName}"`,
    metadata: { keyId, keyPrefix, scopes: record.scopes, expiresAt },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_KEY_CREATED',
    target: agentName,
    metadata: { agentId: params.agentId, keyId, keyPrefix, scopes: record.scopes },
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
  if (snap.empty) throw new AgentError(404, 'KEY_NOT_FOUND', 'Access key not found.');
  const doc = snap.docs[0];
  const d = doc.data();
  const now = Date.now();
  await doc.ref.update({ revokedAt: now, expireAt: new Date(now + 86_400_000) });

  await recordAgentActivity({
    orgId: params.orgId,
    agentId: String(d.agentId || ''),
    apiKeyId: params.keyId,
    action: 'key.revoked',
    status: 'ok',
    summary: `Revoked access key "${String(d.name || params.keyId)}"`,
    metadata: { keyId: params.keyId, keyPrefix: String(d.keyPrefix || '') },
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
  });
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_KEY_REVOKED',
    target: String(d.name || params.keyId),
    metadata: { agentId: String(d.agentId || ''), keyId: params.keyId },
  });

  return { ok: true };
}

export async function createAgentInbox(params: {
  orgId: string;
  orgData: FirebaseFirestore.DocumentData;
  agentId: string;
  podId?: string | null;
  emailPrefix: string;
  displayName?: string;
  ttlDays?: number | null;
  useSandbox?: boolean;
  actorUid?: string | null;
  actorEmail?: string | null;
  apiKeyId?: string | null;
}): Promise<AgentInboxRecord> {
  if (!isOrgEligibleForAgents(params.orgData)) {
    throw new AgentError(403, 'ORG_MAIL_INACTIVE', 'Email service is inactive or billing requires attention.');
  }

  const orgSettings = await getAgentOrgSettings(params.orgId);
  if (!orgSettings.enabled) {
    throw new AgentError(403, 'AGENTS_DISABLED', 'Agent access is turned off for this organization.');
  }

  const agentSnap = await agentsCol(params.orgId).doc(params.agentId).get();
  if (!agentSnap.exists) throw new AgentError(404, 'AGENT_NOT_FOUND', 'Agent not found.');
  const agentData = agentSnap.data()!;
  if (agentData.status !== 'active') {
    throw new AgentError(403, 'AGENT_PAUSED', 'This assistant is paused or removed.');
  }
  const resolvedPodId = params.podId !== undefined ? params.podId : (agentData.podId ? String(agentData.podId) : null);
  if (resolvedPodId) await assertPodExists(params.orgId, resolvedPodId);

  let domain: string;
  if (params.useSandbox === true) {
    domain = AGENT_SANDBOX_DOMAIN;
  } else {
    try {
      domain = await assertActiveMailDomainBinding(params.orgId, params.orgData);
    } catch (err) {
      if (params.useSandbox === false) throw err;
      domain = AGENT_SANDBOX_DOMAIN;
    }
  }
  const isSandbox = domain === AGENT_SANDBOX_DOMAIN;
  const prefixCheck = validateEmailLocalPart(params.emailPrefix, 'Email prefix');
  if (!prefixCheck.valid) {
    throw new AgentError(400, 'INVALID_ADDRESS', prefixCheck.error || 'Invalid email address.');
  }

  const primaryEmail = `${prefixCheck.prefix}@${domain}`;
  const displayName = (params.displayName || `${agentData.name} (${prefixCheck.prefix})`)
    .trim()
    .slice(0, 120);

  if (params.ttlDays != null && (params.ttlDays < 1 || params.ttlDays > 365)) {
    throw new AgentError(400, 'INVALID_TTL', 'Auto-delete window must be between 1 and 365 days.');
  }

  const releaseRouting = await reserveMailRoutingChange(params.orgId, [primaryEmail]);
  let sandboxClaimRef: FirebaseFirestore.DocumentReference | null = null;
  try {
    // Enforce combined org inbox limit (human + agent) on Free plan, sandbox limit, and per-agent limit on all plans.
    const [existingInboxes, allActiveMailUsersSnap] = await Promise.all([
      listAgentInboxes(params.orgId, params.agentId),
      orgRef(params.orgId).collection('mailUsers').where('status', '==', 'active').get(),
    ]);
    if (isSandbox) {
      const sandboxCount = allActiveMailUsersSnap.docs.filter((d) =>
        isSandboxAgentEmail(String(d.data()?.primaryEmail || ''))
      ).length;
      if (sandboxCount >= AGENT_SANDBOX_MAX_INBOXES) {
        throw new AgentError(
          409,
          'SANDBOX_INBOX_LIMIT_REACHED',
          'Sandbox includes up to 3 @agents.revlet.me addresses per organization. Connect a custom domain for more.'
        );
      }
    }
    const planSpec = REVLET_MAIL_PLANS[resolveOrgPlanTier(params.orgData)];
    if (
      planSpec.combinedInboxLimit !== null &&
      allActiveMailUsersSnap.size >= planSpec.combinedInboxLimit
    ) {
      throw new AgentError(
        409,
        'PLAN_INBOX_LIMIT_REACHED',
        `Your ${planSpec.name} plan includes up to ${planSpec.combinedInboxLimit} combined inboxes (human + agent). Upgrade to Standard (25) or Pro (200) for more Agent Inboxes.`
      );
    }
    if (planSpec.combinedInboxLimit === null && planSpec.agentInboxLimit !== null) {
      const orgActiveAgents = allActiveMailUsersSnap.docs.filter(
        (d) => d.data()?.accountType === 'agent'
      ).length;
      if (orgActiveAgents >= planSpec.agentInboxLimit) {
        throw new AgentError(
          409,
          'PLAN_INBOX_LIMIT_REACHED',
          `Your ${planSpec.name} plan includes up to ${planSpec.agentInboxLimit} Agent Inboxes. Upgrade your plan for more capacity.`
        );
      }
    }
    const activeCount = existingInboxes.filter((i) => i.status === 'active').length;
    const maxInboxes = Number(agentData.maxInboxes ?? 10);
    if (activeCount >= maxInboxes) {
      throw new AgentError(409, 'INBOX_LIMIT_REACHED', `This assistant has reached its limit of ${maxInboxes} email addresses.`);
    }

    const conflictError = await isEmailAddressTakenInOrg(params.orgId, primaryEmail);
    if (conflictError) {
      throw new AgentError(409, 'ADDRESS_TAKEN', conflictError);
    }

    if (isSandbox) {
      const existingStalwart = await findStalwartAccountByEmail(primaryEmail).catch(() => null);
      if (existingStalwart?.id) {
        throw new AgentError(
          409,
          'ADDRESS_TAKEN',
          'That @agents.revlet.me address is already taken. Try another prefix or connect a custom domain.'
        );
      }
      const claimRef = adminDb.collection('agentSandboxAddresses').doc(primaryEmail);
      try {
        await claimRef.create({
          orgId: params.orgId,
          agentId: params.agentId,
          createdAt: Date.now(),
        });
        sandboxClaimRef = claimRef;
      } catch {
        throw new AgentError(
          409,
          'ADDRESS_TAKEN',
          'That @agents.revlet.me address is already taken. Try another prefix or connect a custom domain.'
        );
      }
    }

    let stalwartAccountId: string | null = null;
    try {
      stalwartAccountId = await syncStalwartUserPrincipal({
        primaryEmail,
        displayName,
        orgUnitPath: '/agents',
        aliases: [],
        domain,
        isCatchAllTarget: false,
        isCreate: true,
      });
    } catch (err) {
      if (sandboxClaimRef) {
        await sandboxClaimRef.delete().catch(() => {});
        sandboxClaimRef = null;
      }
      throw err;
    }

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const ttlExpiresAt =
      typeof params.ttlDays === 'number' && params.ttlDays > 0
        ? nowMs + Math.floor(params.ttlDays) * 86_400_000
        : null;

    const internalSecret = randomBytes(32).toString('base64url');
    const docRef = await orgRef(params.orgId)
      .collection('mailUsers')
      .add({
        accountType: 'agent',
        agentId: params.agentId,
        podId: resolvedPodId,
        isSandbox,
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
      summary: `Created email address ${primaryEmail}`,
      metadata: { displayName, ttlExpiresAt },
      actorUid: params.actorUid ?? null,
      actorEmail: params.actorEmail ?? null,
    });
    if (params.actorUid) {
      await logMailAuditEvent({
        orgId: params.orgId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail || '',
        action: 'AGENT_INBOX_CREATED',
        target: primaryEmail,
        metadata: { agentId: params.agentId, inboxId: docRef.id, ttlExpiresAt },
      });
    }

    return {
      id: docRef.id,
      agentId: params.agentId,
      podId: resolvedPodId,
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
  if (!snap.exists) throw new AgentError(404, 'INBOX_NOT_FOUND', 'Agent email address not found.');
  const d = snap.data()!;
  if (d.accountType !== 'agent' || d.agentId !== params.agentId) {
    throw new AgentError(403, 'INBOX_FORBIDDEN', 'This email address does not belong to this assistant.');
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

  if (primaryEmail && isSandboxAgentEmail(primaryEmail)) {
    await adminDb.collection('agentSandboxAddresses').doc(primaryEmail).delete().catch(() => {});
  }

  if (!params.silentActivity) {
    await recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      inboxId: params.inboxId,
      inboxEmail: primaryEmail,
      apiKeyId: params.apiKeyId ?? null,
      action: 'inbox.retired',
      status: 'ok',
      summary: `Retired email address ${primaryEmail}`,
      metadata: {},
      actorUid: params.actorUid ?? null,
      actorEmail: params.actorEmail ?? null,
    });
    if (params.actorUid) {
      await logMailAuditEvent({
        orgId: params.orgId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail || '',
        action: 'AGENT_INBOX_RETIRED',
        target: primaryEmail,
        metadata: { agentId: params.agentId, inboxId: params.inboxId },
      });
    }
  }

  return { ok: true };
}

export async function resolveOwnedAgentInbox(orgId: string, agentId: string, inboxId: string) {
  const snap = await orgRef(orgId).collection('mailUsers').doc(inboxId).get();
  if (!snap.exists) throw new AgentError(404, 'INBOX_NOT_FOUND', 'Email address not found.');
  const d = snap.data()!;
  if (d.accountType !== 'agent' || d.agentId !== agentId || d.status !== 'active') {
    throw new AgentError(403, 'INBOX_FORBIDDEN', 'Email address is unavailable for this assistant.');
  }
  return {
    inboxId: snap.id,
    primaryEmail: String(d.primaryEmail || ''),
    displayName: String(d.displayName || ''),
    stalwartAccountId: d.stalwartAccountId ? String(d.stalwartAccountId) : null,
  };
}

export async function refundAgentDailySend(params: {
  orgId: string;
  agentId: string;
  recipientCount: number;
}): Promise<{ remaining: number; used: number }> {
  const count = Math.max(1, Math.floor(params.recipientCount));
  const dayKey = todayUtcKey();
  const usageRef = agentsCol(params.orgId).doc(params.agentId).collection('dailyUsage').doc(dayKey);
  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(usageRef);
    const current = Number(snap.get('count') || 0);
    const next = Math.max(0, current - count);
    tx.set(usageRef, { dayKey, count: next, updatedAt: Date.now() }, { merge: true });
    return { remaining: next, used: next };
  });
}

export interface AgentFolderMessageSummary {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  subject: string;
  date: string;
  snippet: string;
  bodyText?: string;
  unread: boolean;
}

async function resolveStalwartIdForAgentInbox(inbox: {
  primaryEmail: string;
  stalwartAccountId: string | null;
}): Promise<string> {
  if (inbox.stalwartAccountId) return inbox.stalwartAccountId;
  const found = await findStalwartAccountByEmail(inbox.primaryEmail);
  const id = found?.id ? String(found.id) : '';
  if (!id) throw new AgentError(503, 'MAILBOX_UNAVAILABLE', 'Mailbox is temporarily unavailable.');
  return id;
}

export async function listAgentInboxFolderMessages(params: {
  orgId: string;
  agentId: string;
  inboxId: string;
  folder: 'inbox' | 'drafts' | 'sent';
  limit?: number;
}): Promise<{ inboxEmail: string; folder: string; messages: AgentFolderMessageSummary[] }> {
  const inbox = await resolveOwnedAgentInbox(params.orgId, params.agentId, params.inboxId);
  const accountId = await resolveStalwartIdForAgentInbox(inbox);
  const safeLimit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 25)));

  const mbRes = await callStalwartJmap([
    ['Mailbox/get', { accountId, ids: null, properties: ['id', 'role', 'name'] }, 'mb'],
  ]);
  const folders: Array<any> = mbRes?.[0]?.[1]?.list || [];
  const target = folders.find(
    (f) =>
      String(f.role || '').toLowerCase() === params.folder ||
      String(f.name || '').toLowerCase() === params.folder
  );
  if (!target?.id) return { inboxEmail: inbox.primaryEmail, folder: params.folder, messages: [] };

  const queryRes = await callStalwartJmap([
    [
      'Email/query',
      {
        accountId,
        filter: { inMailbox: target.id },
        limit: safeLimit,
        sort: [{ property: 'receivedAt', isAscending: false }],
      },
      'q',
    ],
  ]);
  const ids: string[] = queryRes?.[0]?.[1]?.ids || [];
  if (!ids.length) return { inboxEmail: inbox.primaryEmail, folder: params.folder, messages: [] };

  const isDrafts = params.folder === 'drafts';
  const getRes = await callStalwartJmap([
    [
      'Email/get',
      {
        accountId,
        ids,
        properties: [
          'id',
          'threadId',
          'from',
          'to',
          'subject',
          'receivedAt',
          'preview',
          'keywords',
          ...(isDrafts ? ['textBody', 'bodyValues'] : []),
        ],
        ...(isDrafts ? { fetchTextBodyValues: true, maxBodyValueBytes: 16384 } : {}),
      },
      'g',
    ],
  ]);
  const list: Array<any> = getRes?.[0]?.[1]?.list || [];
  const messages: AgentFolderMessageSummary[] = list.map((m) => {
    const bodyText = isDrafts
      ? (m.textBody || [])
          .map((p: { partId: string }) => m.bodyValues?.[p.partId]?.value || '')
          .join('\n')
          .slice(0, 8000)
      : undefined;
    return {
      id: String(m.id || ''),
      threadId: String(m.threadId || ''),
      from: String(m.from?.[0]?.email || ''),
      to: Array.isArray(m.to) ? m.to.map((a: { email: string }) => String(a.email || '')).filter(Boolean) : [],
      subject: String(m.subject || ''),
      date: String(m.receivedAt || ''),
      snippet: String(m.preview || ''),
      ...(bodyText !== undefined ? { bodyText } : {}),
      unread: !m.keywords?.$seen,
    };
  });
  return { inboxEmail: inbox.primaryEmail, folder: params.folder, messages };
}

export async function discardAgentDraft(params: {
  orgId: string;
  agentId: string;
  inboxId: string;
  draftId: string;
  actorUid: string;
  actorEmail: string;
}): Promise<{ ok: true }> {
  const inbox = await resolveOwnedAgentInbox(params.orgId, params.agentId, params.inboxId);
  const accountId = await resolveStalwartIdForAgentInbox(inbox);
  const res = await callStalwartJmap([
    ['Email/set', { accountId, destroy: [params.draftId] }, 'd'],
  ]);
  const destroyed: string[] = res?.[0]?.[1]?.destroyed || [];
  if (!destroyed.includes(params.draftId)) {
    throw new AgentError(404, 'DRAFT_NOT_FOUND', 'Draft could not be found or already removed.');
  }
  await logMailAuditEvent({
    orgId: params.orgId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'AGENT_DRAFT_DISCARDED',
    target: inbox.primaryEmail,
    metadata: { agentId: params.agentId, inboxId: params.inboxId, draftId: params.draftId },
  });
  return { ok: true };
}

export async function approveAndSendAgentDraft(params: {
  orgId: string;
  agentId: string;
  inboxId: string;
  draftId: string;
  actorUid: string;
  actorEmail: string;
}) {
  const [inbox, agentSnap] = await Promise.all([
    resolveOwnedAgentInbox(params.orgId, params.agentId, params.inboxId),
    agentsCol(params.orgId).doc(params.agentId).get(),
  ]);
  const agentData = agentSnap.data() || {};
  const accountId = await resolveStalwartIdForAgentInbox(inbox);
  const secret = process.env.REVLET_MAIL_INTERNAL_SECRET?.trim();
  if (!secret) throw new AgentError(503, 'MAIL_BRIDGE_UNAVAILABLE', 'Mail sending bridge is not configured.');

  const dailySendLimit = Number(agentData.dailySendLimit ?? 100);
  const allowedDomains = Array.isArray(agentData.allowedRecipientDomains)
    ? (agentData.allowedRecipientDomains as string[])
    : [];

  const quota = await consumeAgentDailySend({
    orgId: params.orgId,
    agentId: params.agentId,
    dailySendLimit,
    recipientCount: 1,
  });
  if (!quota.allowed) {
    throw new AgentError(429, 'DAILY_LIMIT_REACHED', `Daily send limit reached (${quota.limit}).`);
  }

  const baseUrl = (process.env.REVLET_MAIL_URL || 'https://mail.revlet.me').replace(/\/+$/, '');
  const res = await fetch(`${baseUrl}/api/agent/v1/internal/approve-draft`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      orgId: params.orgId,
      agentId: params.agentId,
      inboxId: inbox.inboxId,
      inboxEmail: inbox.primaryEmail,
      displayName: inbox.displayName,
      accountId,
      draftId: params.draftId,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    await refundAgentDailySend({
      orgId: params.orgId,
      agentId: params.agentId,
      recipientCount: 1,
    }).catch(() => {});
    throw new AgentError(res.status, 'APPROVE_SEND_FAILED', data?.error || 'Could not send approved draft.');
  }

  const recipients: string[] = Array.isArray(data.to) ? data.to : [];
  const allowedDomainOverride = recipients.some((r) => !isRecipientAllowed(r, allowedDomains));

  await Promise.allSettled([
    recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      inboxId: inbox.inboxId,
      inboxEmail: inbox.primaryEmail,
      action: 'email.sent',
      status: 'ok',
      summary: `Approved & sent draft from ${inbox.primaryEmail}${allowedDomainOverride ? ' (admin domain override)' : ''}`,
      metadata: {
        draftId: params.draftId,
        emailId: data.emailId,
        to: recipients,
        subject: data.subject || '',
        approvedBy: params.actorEmail,
        ...(allowedDomainOverride ? { allowedDomainOverride: true } : {}),
      },
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
    }),
    logMailAuditEvent({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'AGENT_DRAFT_APPROVED',
      target: inbox.primaryEmail,
      metadata: {
        agentId: params.agentId,
        draftId: params.draftId,
        emailId: data.emailId,
        ...(allowedDomainOverride ? { allowedDomainOverride: true } : {}),
      },
    }),
  ]);
  return { ok: true, emailId: data.emailId, deliveryState: data.deliveryState, allowedDomainOverride };
}

export async function consumeAgentDailySend(params: {
  orgId: string;
  agentId: string;
  dailySendLimit: number;
  recipientCount: number;
}): Promise<{ allowed: boolean; remaining: number; limit: number; used: number }> {
  const count = Math.max(1, Math.floor(params.recipientCount));
  const limit = Math.max(0, Math.floor(params.dailySendLimit));
  const dayKey = todayUtcKey();
  const usageRef = agentsCol(params.orgId).doc(params.agentId).collection('dailyUsage').doc(dayKey);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(usageRef);
    const current = Number(snap.get('count') || 0);
    if (current + count > limit) {
      return { allowed: false, remaining: Math.max(0, limit - current), limit, used: current };
    }
    const next = current + count;
    tx.set(
      usageRef,
      {
        dayKey,
        count: next,
        updatedAt: Date.now(),
        expireAt: new Date(Date.now() + USAGE_TTL_MS),
      },
      { merge: true }
    );
    return { allowed: true, remaining: Math.max(0, limit - next), limit, used: next };
  });
}

export async function checkAndConsumeAgentSend(params: {
  orgId: string;
  agentId: string;
  agentName: string;
  apiKeyId: string;
  policy: AgentPolicy;
  scopes: AgentScope[];
  allowedRecipientDomains: string[];
  dailySendLimit: number;
  inboxId: string;
  recipients: string[];
  subject?: string;
}) {
  const inbox = await resolveOwnedAgentInbox(params.orgId, params.agentId, params.inboxId);
  if (params.policy !== 'allow' || !params.scopes.includes('agent:send')) {
    await recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      agentName: params.agentName,
      inboxId: inbox.inboxId,
      inboxEmail: inbox.primaryEmail,
      apiKeyId: params.apiKeyId,
      action: 'policy.blocked',
      status: 'blocked',
      summary: `Blocked send from ${inbox.primaryEmail} (drafts only policy)`,
      metadata: { to: params.recipients, subject: params.subject || '', reason: 'draft_only_policy' },
    });
    throw new AgentError(403, 'SEND_POLICY_BLOCKED', 'This assistant is restricted to drafts only.');
  }

  const disallowed = params.recipients.filter(
    (email) => !isRecipientAllowed(email, params.allowedRecipientDomains)
  );
  if (disallowed.length > 0) {
    await recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      agentName: params.agentName,
      inboxId: inbox.inboxId,
      inboxEmail: inbox.primaryEmail,
      apiKeyId: params.apiKeyId,
      action: 'policy.blocked',
      status: 'blocked',
      summary: `Blocked send to unapproved domain (${disallowed[0]})`,
      metadata: { to: disallowed, subject: params.subject || '', reason: 'recipient_domain_blocked' },
    });
    throw new AgentError(403, 'RECIPIENT_BLOCKED', `Recipient domain not approved: ${disallowed[0]}`);
  }

  const effectiveDailyLimit = isSandboxAgentEmail(inbox.primaryEmail)
    ? Math.min(params.dailySendLimit, AGENT_SANDBOX_DAILY_SEND_CAP)
    : params.dailySendLimit;

  const quota = await consumeAgentDailySend({
    orgId: params.orgId,
    agentId: params.agentId,
    dailySendLimit: effectiveDailyLimit,
    recipientCount: params.recipients.length,
  });
  if (!quota.allowed) {
    await recordAgentActivity({
      orgId: params.orgId,
      agentId: params.agentId,
      agentName: params.agentName,
      inboxId: inbox.inboxId,
      inboxEmail: inbox.primaryEmail,
      apiKeyId: params.apiKeyId,
      action: 'policy.blocked',
      status: 'blocked',
      summary: `Blocked send from ${inbox.primaryEmail} (daily send limit reached)`,
      metadata: { to: params.recipients, subject: params.subject || '', reason: 'daily_limit_reached', limit: quota.limit },
    });
    throw new AgentError(429, 'DAILY_LIMIT_REACHED', `Daily send limit reached (${quota.limit}).`);
  }

  // Track monthly sent volume per agent for accurate bounce/complaint rate calculations.
  const currentMonthKey = new Date().toISOString().slice(0, 7);
  const agentDocRef = agentsCol(params.orgId).doc(params.agentId);
  void adminDb
    .runTransaction(async (tx) => {
      const snap = await tx.get(agentDocRef);
      if (!snap.exists) return;
      const d = snap.data()!;
      const sameMonth = d.reputationBucket === currentMonthKey;
      tx.update(agentDocRef, {
        reputationBucket: currentMonthKey,
        reputationSent: (sameMonth ? Number(d.reputationSent || 0) : 0) + params.recipients.length,
        ...(sameMonth
          ? {}
          : {
              reputationBounces: 0,
              reputationComplaints: 0,
              reputationBounceRate: 0,
              reputationComplaintRate: 0,
            }),
      });
    })
    .catch(() => {});

  return {
    allowed: true as const,
    inboxId: inbox.inboxId,
    inboxEmail: inbox.primaryEmail,
    displayName: inbox.displayName,
    stalwartAccountId: inbox.stalwartAccountId,
    remainingDaily: quota.remaining,
  };
}

export async function recordAgentReputationEvent(params: {
  orgId: string;
  sourceEmail: string;
  isPermanentBounce: boolean;
  isComplaint: boolean;
  recipientCount: number;
}): Promise<{ matched: boolean; autoPaused?: boolean; reason?: string | null }> {
  const email = params.sourceEmail.trim().toLowerCase();
  if (!email) return { matched: false };

  const mailUserSnap = await orgRef(params.orgId)
    .collection('mailUsers')
    .where('primaryEmail', '==', email)
    .where('accountType', '==', 'agent')
    .limit(1)
    .get();
  if (mailUserSnap.empty) return { matched: false };

  const agentId = String(mailUserSnap.docs[0].data()?.agentId || '');
  if (!agentId) return { matched: false };

  const agentDocRef = agentsCol(params.orgId).doc(agentId);
  const currentMonthKey = new Date().toISOString().slice(0, 7);
  const txResult = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(agentDocRef);
    if (!snap.exists) return null;
    const d = snap.data()!;
    const sameMonth = d.reputationBucket === currentMonthKey;
    const sent = sameMonth ? Number(d.reputationSent || 0) : 0;
    const bounces =
      (sameMonth ? Number(d.reputationBounces || 0) : 0) +
      (params.isPermanentBounce ? Math.max(1, params.recipientCount) : 0);
    const complaints =
      (sameMonth ? Number(d.reputationComplaints || 0) : 0) +
      (params.isComplaint ? 1 : 0);
    const evalResult = evaluateAgentReputation({
      sentCount: sent,
      bounceCount: bounces,
      complaintCount: complaints,
    });
    const newlyPaused = evalResult.shouldAutoPause && d.status !== 'paused';
    const now = Date.now();
    tx.update(agentDocRef, {
      reputationBucket: currentMonthKey,
      reputationSent: sent,
      reputationBounces: bounces,
      reputationComplaints: complaints,
      reputationBounceRate: evalResult.bounceRate,
      reputationComplaintRate: evalResult.complaintRate,
      ...(newlyPaused
        ? {
            status: 'paused',
            policy: 'disabled',
            autoPausedAt: now,
            autoPausedReason: evalResult.reason,
            updatedAt: now,
          }
        : {}),
    });
    return {
      agentName: String(d.name || agentId),
      newlyPaused,
      ...evalResult,
    };
  });

  if (!txResult) return { matched: false };
  if (txResult.newlyPaused) {
    await recordAgentActivity({
      orgId: params.orgId,
      agentId,
      agentName: txResult.agentName,
      inboxEmail: email,
      action: 'policy.blocked',
      status: 'blocked',
      summary: `Auto-paused assistant "${txResult.agentName}": ${txResult.reason}`,
      metadata: {
        reason: 'reputation_auto_pause',
        bounceRate: txResult.bounceRate,
        complaintRate: txResult.complaintRate,
      },
    }).catch(() => {});
  }
  return { matched: true, autoPaused: txResult.newlyPaused, reason: txResult.reason };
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

  const [orgSnap, agentSnap, orgSettings] = await Promise.all([
    orgRef(orgId).get(),
    agentsCol(orgId).doc(agentId).get(),
    getAgentOrgSettings(orgId),
  ]);
  if (!orgSnap.exists || !agentSnap.exists) return null;
  const orgData = orgSnap.data()!;
  const agentData = agentSnap.data()!;

  if (!isOrgEligibleForAgents(orgData)) return null;
  if (!orgSettings.enabled) return { forbidden: true as const, policy: 'disabled' as AgentPolicy, reason: 'org_disabled' };
  if (agentData.status !== 'active') return null;

  const policy = (agentData.policy || 'draft-only') as AgentPolicy;
  const scopes = effectiveAgentScopes(Array.isArray(d.scopes) ? d.scopes : [], policy);
  if (scopes.length === 0) return { forbidden: true as const, policy, reason: 'policy_disabled' };

  const usageSnap = await agentsCol(orgId)
    .doc(agentId)
    .collection('dailyUsage')
    .doc(todayUtcKey(now))
    .get()
    .catch(() => null);
  const dailySentToday = Number(usageSnap?.get('count') || 0);

  void doc.ref.update({ lastUsedAt: now }).catch(() => {});

  return {
    forbidden: false as const,
    orgId,
    orgData,
    orgEnabled: orgSettings.enabled,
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
    dailySentToday,
  };
}
