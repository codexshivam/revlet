import { adminDb } from '@/firebase/admin';
import { AgentError, slugifyAgentName } from '@/lib/agent-inboxes-policy';
import { logMailAuditEvent } from '@/lib/mail-internal';

const MAX_PODS_PER_ORG = 200;

export interface AgentPodRecord {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  description: string;
  metadata: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  agentCount?: number;
  inboxCount?: number;
}

function orgRef(orgId: string) {
  return adminDb.collection('organizations').doc(orgId);
}

function podsCol(orgId: string) {
  return orgRef(orgId).collection('pods');
}

function sanitizeMetadata(input?: Record<string, string>): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input).slice(0, 20)) {
    const cleanKey = k.trim().slice(0, 64);
    if (!cleanKey) continue;
    out[cleanKey] = String(v ?? '').trim().slice(0, 200);
  }
  return out;
}

export async function assertPodExists(orgId: string, podId: string): Promise<void> {
  const snap = await podsCol(orgId).doc(podId).get();
  if (!snap.exists) {
    throw new AgentError(404, 'POD_NOT_FOUND', 'Pod not found.');
  }
}

export async function listAgentPods(orgId: string): Promise<AgentPodRecord[]> {
  const snap = await podsCol(orgId).orderBy('createdAt', 'desc').get();
  return snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      orgId,
      name: String(d.name || ''),
      slug: String(d.slug || doc.id),
      description: String(d.description || ''),
      metadata:
        d.metadata && typeof d.metadata === 'object'
          ? (d.metadata as Record<string, string>)
          : {},
      createdAt: Number(d.createdAt || 0),
      updatedAt: Number(d.updatedAt || 0),
      createdBy: String(d.createdBy || ''),
    };
  });
}

export async function createAgentPod(params: {
  orgId: string;
  name: string;
  description?: string;
  metadata?: Record<string, string>;
  actorUid?: string | null;
  actorEmail?: string | null;
}): Promise<AgentPodRecord> {
  const cleanName = params.name.trim().slice(0, 80);
  if (!cleanName) {
    throw new AgentError(400, 'INVALID_NAME', 'Pod name is required.');
  }
  const existing = await podsCol(params.orgId).limit(MAX_PODS_PER_ORG).get();
  if (existing.size >= MAX_PODS_PER_ORG) {
    throw new AgentError(
      409,
      'POD_LIMIT_REACHED',
      `Maximum of ${MAX_PODS_PER_ORG} pods per organization reached.`
    );
  }

  const now = Date.now();
  const docRef = podsCol(params.orgId).doc();
  const record: AgentPodRecord = {
    id: docRef.id,
    orgId: params.orgId,
    name: cleanName,
    slug: slugifyAgentName(cleanName),
    description: (params.description || '').trim().slice(0, 300),
    metadata: sanitizeMetadata(params.metadata),
    createdAt: now,
    updatedAt: now,
    createdBy: params.actorUid || 'api',
  };
  await docRef.set(record);

  if (params.actorUid) {
    await logMailAuditEvent({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail || '',
      action: 'AGENT_POD_CREATED',
      target: record.name,
      metadata: { podId: record.id },
    });
  }

  return { ...record, agentCount: 0, inboxCount: 0 };
}

export async function deleteAgentPod(params: {
  orgId: string;
  podId: string;
  actorUid?: string | null;
  actorEmail?: string | null;
}): Promise<{ ok: true }> {
  const ref = podsCol(params.orgId).doc(params.podId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new AgentError(404, 'POD_NOT_FOUND', 'Pod not found.');
  }

  const [agentsSnap, inboxesSnap] = await Promise.all([
    orgRef(params.orgId).collection('agents').where('podId', '==', params.podId).limit(1).get(),
    orgRef(params.orgId)
      .collection('mailUsers')
      .where('accountType', '==', 'agent')
      .where('podId', '==', params.podId)
      .where('status', '==', 'active')
      .limit(1)
      .get(),
  ]);
  if (!agentsSnap.empty || !inboxesSnap.empty) {
    throw new AgentError(
      409,
      'POD_IN_USE',
      'Remove or reassign assistants and addresses in this pod before deleting it.'
    );
  }

  const name = String(snap.data()?.name || params.podId);
  await ref.delete();

  if (params.actorUid) {
    await logMailAuditEvent({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail || '',
      action: 'AGENT_POD_DELETED',
      target: name,
      metadata: { podId: params.podId },
    });
  }

  return { ok: true };
}
