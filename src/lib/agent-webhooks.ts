import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { z } from 'zod';
import { adminDb } from '@/firebase/admin';
import { AgentError } from '@/lib/agent-inboxes-policy';
import { logMailAuditEvent } from '@/lib/mail-internal';

export const AGENT_WEBHOOK_EVENTS = [
  'email.received',
  'email.sent',
  'email.drafted',
  'inbox.created',
  'inbox.retired',
  'policy.blocked',
] as const;

export type AgentWebhookEvent = (typeof AGENT_WEBHOOK_EVENTS)[number];
export const agentWebhookEventsSchema = z
  .array(z.enum(AGENT_WEBHOOK_EVENTS))
  .min(1)
  .max(AGENT_WEBHOOK_EVENTS.length);

export interface AgentWebhookDeliveryRecord {
  id: string;
  webhookId: string;
  event: string;
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

const MAX_WEBHOOKS_PER_AGENT = 10;
const MAX_CONSECUTIVE_FAILURES = 10;
const DELIVERY_TTL_MS = 14 * 86_400_000;

export interface AgentWebhookRecord {
  id: string;
  orgId: string;
  agentId: string;
  url: string;
  events: AgentWebhookEvent[];
  secretPrefix: string;
  enabled: boolean;
  failureCount: number;
  lastDeliveryAt: number | null;
  lastStatusCode: number | null;
  createdAt: number;
  updatedAt: number;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local
    }
    if (lower.startsWith('ff')) return true; // multicast
    const mappedMatch = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedMatch) return isPrivateOrReservedIp(mappedMatch[1]);
    return false;
  }
  return true;
}

export function validateWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AgentError(400, 'INVALID_WEBHOOK_URL', 'Enter a valid HTTPS webhook URL.');
  }
  if (url.protocol !== 'https:') {
    throw new AgentError(400, 'INSECURE_WEBHOOK_URL', 'Webhook URL must use HTTPS.');
  }
  if (url.username || url.password) {
    throw new AgentError(400, 'INVALID_WEBHOOK_URL', 'Webhook URL cannot include embedded credentials.');
  }
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new AgentError(400, 'PRIVATE_WEBHOOK_HOST', 'Webhook URL must point to a public host.');
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bare) && isPrivateOrReservedIp(bare)) {
    throw new AgentError(400, 'PRIVATE_WEBHOOK_HOST', 'Webhook URL cannot target private or loopback IPs.');
  }
  return url;
}

export async function assertPublicWebhookHost(url: URL): Promise<void> {
  const bare = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (net.isIP(bare)) {
    if (isPrivateOrReservedIp(bare)) {
      throw new AgentError(400, 'PRIVATE_WEBHOOK_HOST', 'Webhook URL cannot target private or loopback IPs.');
    }
    return;
  }
  const records = await dns.lookup(bare, { all: true });
  if (!records.length) {
    throw new AgentError(400, 'UNRESOLVABLE_WEBHOOK_HOST', 'Webhook hostname could not be resolved.');
  }
  if (records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new AgentError(400, 'PRIVATE_WEBHOOK_HOST', 'Webhook URL resolves to a private or reserved IP.');
  }
}

export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `v1=${digest}`;
}

export function verifyWebhookSignature(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
  toleranceSec = 300,
  nowMs = Date.now()
): boolean {
  if (!secret || !timestamp || !signature.startsWith('v1=')) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  const tsMs = ts < 1e12 ? ts * 1000 : ts;
  if (Math.abs(nowMs - tsMs) > toleranceSec * 1000) return false;
  const expected = signWebhookPayload(secret, timestamp, body);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function webhooksCol(orgId: string) {
  return adminDb.collection('organizations').doc(orgId).collection('agentWebhooks');
}

function toRecord(orgId: string, id: string, d: FirebaseFirestore.DocumentData): AgentWebhookRecord {
  return {
    id,
    orgId,
    agentId: String(d.agentId || ''),
    url: String(d.url || ''),
    events: Array.isArray(d.events) ? (d.events as AgentWebhookEvent[]) : [],
    secretPrefix: String(d.secretPrefix || 'whsec_…'),
    enabled: d.enabled !== false,
    failureCount: Number(d.failureCount || 0),
    lastDeliveryAt: typeof d.lastDeliveryAt === 'number' ? d.lastDeliveryAt : null,
    lastStatusCode: typeof d.lastStatusCode === 'number' ? d.lastStatusCode : null,
    createdAt: Number(d.createdAt || 0),
    updatedAt: Number(d.updatedAt || 0),
  };
}

export async function listAgentWebhooks(
  orgId: string,
  agentId?: string
): Promise<AgentWebhookRecord[]> {
  let query: FirebaseFirestore.Query = webhooksCol(orgId);
  if (agentId) {
    query = query.where('agentId', '==', agentId);
  }
  const snap = await query.get();
  const rows = snap.docs.map((doc) => toRecord(orgId, doc.id, doc.data()));
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return rows;
}

export async function createAgentWebhook(params: {
  orgId: string;
  agentId: string;
  url: string;
  events: AgentWebhookEvent[];
  actorUid?: string | null;
  actorEmail?: string | null;
}): Promise<{ secret: string; record: AgentWebhookRecord }> {
  const parsedUrl = validateWebhookUrl(params.url);
  await assertPublicWebhookHost(parsedUrl);

  const existing = await listAgentWebhooks(params.orgId, params.agentId);
  if (existing.length >= MAX_WEBHOOKS_PER_AGENT) {
    throw new AgentError(409, 'WEBHOOK_LIMIT_REACHED', `Maximum of ${MAX_WEBHOOKS_PER_AGENT} webhooks per assistant.`);
  }

  const secret = 'whsec_' + randomBytes(32).toString('base64url');
  const secretPrefix = secret.slice(0, 12) + '…';
  const now = Date.now();
  const docRef = webhooksCol(params.orgId).doc();
  const data = {
    agentId: params.agentId,
    url: parsedUrl.toString(),
    events: [...new Set(params.events)],
    signingSecret: secret,
    secretPrefix,
    enabled: true,
    failureCount: 0,
    lastDeliveryAt: null,
    lastStatusCode: null,
    createdAt: now,
    updatedAt: now,
    createdBy: params.actorUid || null,
  };
  await docRef.set(data);

  if (params.actorUid) {
    await logMailAuditEvent({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail || '',
      action: 'AGENT_WEBHOOK_CREATED',
      target: parsedUrl.toString(),
      metadata: { agentId: params.agentId, webhookId: docRef.id, events: data.events },
    });
  }

  return { secret, record: toRecord(params.orgId, docRef.id, data) };
}

export async function toggleAgentWebhook(params: {
  orgId: string;
  webhookId: string;
  enabled: boolean;
  actorUid?: string | null;
  actorEmail?: string | null;
}): Promise<AgentWebhookRecord> {
  const ref = webhooksCol(params.orgId).doc(params.webhookId);
  const snap = await ref.get();
  if (!snap.exists) throw new AgentError(404, 'WEBHOOK_NOT_FOUND', 'Webhook not found.');
  const patch = {
    enabled: Boolean(params.enabled),
    updatedAt: Date.now(),
    ...(params.enabled ? { failureCount: 0 } : {}),
  };
  await ref.update(patch);
  return toRecord(params.orgId, snap.id, { ...snap.data()!, ...patch });
}

export async function deleteAgentWebhook(params: {
  orgId: string;
  webhookId: string;
  agentId?: string;
  actorUid?: string | null;
  actorEmail?: string | null;
}): Promise<{ ok: true }> {
  const ref = webhooksCol(params.orgId).doc(params.webhookId);
  const snap = await ref.get();
  if (!snap.exists) throw new AgentError(404, 'WEBHOOK_NOT_FOUND', 'Webhook not found.');
  const d = snap.data()!;
  if (params.agentId && d.agentId !== params.agentId) {
    throw new AgentError(403, 'WEBHOOK_FORBIDDEN', 'Webhook does not belong to this assistant.');
  }
  await ref.delete();
  if (params.actorUid) {
    await logMailAuditEvent({
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail || '',
      action: 'AGENT_WEBHOOK_DELETED',
      target: String(d.url || params.webhookId),
      metadata: { agentId: String(d.agentId || ''), webhookId: params.webhookId },
    });
  }
  return { ok: true };
}

async function deliverSingle(
  ref: FirebaseFirestore.DocumentReference,
  d: FirebaseFirestore.DocumentData,
  event: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; statusCode: number | null; error?: string }> {
  const deliveryId = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    id: deliveryId,
    event,
    createdAt: new Date().toISOString(),
    ...payload,
  });
  const secret = String(d.signingSecret || '');
  const signature = signWebhookPayload(secret, timestamp, body);

  try {
    const targetUrl = validateWebhookUrl(String(d.url || ''));
    await assertPublicWebhookHost(targetUrl);
    const res = await fetch(targetUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Revlet-Agent-Webhooks/1.0',
        'X-Revlet-Event': event,
        'X-Revlet-Delivery-Id': deliveryId,
        'X-Revlet-Timestamp': timestamp,
        'X-Revlet-Signature': signature,
      },
      body,
    });
    const ok = res.ok;
    const prevFailures = Number(d.failureCount || 0);
    const nextFailures = ok ? 0 : prevFailures + 1;
    const now = Date.now();
    await Promise.allSettled([
      ref.update({
        lastDeliveryAt: now,
        lastStatusCode: res.status,
        failureCount: nextFailures,
        ...(nextFailures >= MAX_CONSECUTIVE_FAILURES ? { enabled: false } : {}),
        updatedAt: now,
      }),
      ref.collection('deliveries').doc(deliveryId).set({
        id: deliveryId,
        webhookId: ref.id,
        event,
        ok,
        statusCode: res.status,
        error: ok ? null : `Endpoint returned HTTP ${res.status}.`,
        payload,
        createdAt: now,
        expireAt: new Date(now + DELIVERY_TTL_MS),
      }),
    ]);
    return { ok, statusCode: res.status };
  } catch (err) {
    const nextFailures = Number(d.failureCount || 0) + 1;
    const now = Date.now();
    const errorMsg = err instanceof Error ? err.message : 'Delivery failed.';
    await Promise.allSettled([
      ref.update({
        lastDeliveryAt: now,
        lastStatusCode: null,
        failureCount: nextFailures,
        ...(nextFailures >= MAX_CONSECUTIVE_FAILURES ? { enabled: false } : {}),
        updatedAt: now,
      }),
      ref.collection('deliveries').doc(deliveryId).set({
        id: deliveryId,
        webhookId: ref.id,
        event,
        ok: false,
        statusCode: null,
        error: errorMsg,
        payload,
        createdAt: now,
        expireAt: new Date(now + DELIVERY_TTL_MS),
      }),
    ]);
    return { ok: false, statusCode: null, error: errorMsg };
  }
}

export async function dispatchAgentWebhooks(params: {
  orgId: string;
  agentId: string;
  event: AgentWebhookEvent;
  inboxId?: string | null;
  inboxEmail?: string | null;
  data: Record<string, unknown>;
}): Promise<void> {
  const snap = await webhooksCol(params.orgId)
    .where('agentId', '==', params.agentId)
    .get()
    .catch(() => null);
  if (!snap || snap.empty) return;

  const targets = snap.docs.filter((doc) => {
    const d = doc.data();
    return d.enabled !== false && Array.isArray(d.events) && d.events.includes(params.event);
  });
  if (!targets.length) return;

  await Promise.allSettled(
    targets.map((doc) =>
      deliverSingle(doc.ref, doc.data(), params.event, {
        orgId: params.orgId,
        agentId: params.agentId,
        inboxId: params.inboxId ?? null,
        inboxEmail: params.inboxEmail ?? null,
        data: params.data,
      })
    )
  );
}

export async function sendTestAgentWebhook(params: {
  orgId: string;
  webhookId: string;
}): Promise<{ ok: boolean; statusCode: number | null; error?: string }> {
  const ref = webhooksCol(params.orgId).doc(params.webhookId);
  const snap = await ref.get();
  if (!snap.exists) throw new AgentError(404, 'WEBHOOK_NOT_FOUND', 'Webhook not found.');
  const d = snap.data()!;
  return deliverSingle(ref, d, 'webhook.test', {
    orgId: params.orgId,
    agentId: String(d.agentId || ''),
    data: { message: 'Test delivery from Revlet Agent Inboxes.' },
  });
}

export async function listAgentWebhookDeliveries(
  orgId: string,
  webhookId: string,
  limit = 25
): Promise<AgentWebhookDeliveryRecord[]> {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const snap = await webhooksCol(orgId)
    .doc(webhookId)
    .collection('deliveries')
    .orderBy('createdAt', 'desc')
    .limit(safeLimit)
    .get();
  return snap.docs.map((doc) => {
    const d = doc.data();
    return {
      id: doc.id,
      webhookId,
      event: String(d.event || ''),
      ok: Boolean(d.ok),
      statusCode: typeof d.statusCode === 'number' ? d.statusCode : null,
      error: d.error ? String(d.error) : null,
      payload: (d.payload && typeof d.payload === 'object' ? d.payload : {}) as Record<string, unknown>,
      createdAt: Number(d.createdAt || 0),
    };
  });
}

export async function replayAgentWebhookDelivery(params: {
  orgId: string;
  webhookId: string;
  deliveryId: string;
}): Promise<{ ok: boolean; statusCode: number | null; error?: string }> {
  const ref = webhooksCol(params.orgId).doc(params.webhookId);
  const [whSnap, delSnap] = await Promise.all([
    ref.get(),
    ref.collection('deliveries').doc(params.deliveryId).get(),
  ]);
  if (!whSnap.exists) throw new AgentError(404, 'WEBHOOK_NOT_FOUND', 'Webhook not found.');
  if (!delSnap.exists) throw new AgentError(404, 'DELIVERY_NOT_FOUND', 'Delivery record not found.');
  const del = delSnap.data()!;
  return deliverSingle(
    ref,
    whSnap.data()!,
    String(del.event || 'webhook.test'),
    (del.payload && typeof del.payload === 'object' ? del.payload : {}) as Record<string, unknown>
  );
}
