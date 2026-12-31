import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import {
  AgentError,
  agentActivityActionSchema,
  agentActivityStatusSchema,
} from '@/lib/agent-inboxes-policy';
import {
  checkAndConsumeAgentSend,
  createAgentInbox,
  listAgentInboxes,
  recordAgentActivity,
  refundAgentDailySend,
  resolveOwnedAgentInbox,
  retireAgentInbox,
  verifyAgentApiKey,
} from '@/lib/email/agents';
import { calculateRollingQuota } from '@/lib/mail-internal';
import { resolveOrgPlanTier, sendingLimits } from '@/lib/revenuecat-plans';
import {
  AGENT_WEBHOOK_EVENTS,
  agentWebhookEventsSchema,
  createAgentWebhook,
  deleteAgentWebhook,
  getAgentWebhookDeliveryTarget,
  listAgentWebhooks,
  recordExternalWebhookDelivery,
} from '@/lib/agent-webhooks';
import { createAgentPod, deleteAgentPod, listAgentPods } from '@/lib/email/agent-pods';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const emailAddr = z.email().max(254).toLowerCase();

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('verify'), hash }),
  z.object({ action: z.literal('list_pods'), hash }),
  z.object({
    action: z.literal('create_pod'),
    hash,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional(),
    metadata: z.record(z.string(), z.string().max(200)).optional(),
  }),
  z.object({ action: z.literal('delete_pod'), hash, podId: id }),
  z.object({ action: z.literal('list_inboxes'), hash, podId: id.optional() }),
  z.object({ action: z.literal('resolve_inbox'), hash, inboxId: id }),
  z.object({
    action: z.literal('create_inbox'),
    hash,
    podId: id.nullable().optional(),
    emailPrefix: z.string().trim().min(1).max(64),
    displayName: z.string().trim().max(120).optional(),
    ttlDays: z.number().int().min(1).max(365).nullable().optional(),
    useSandbox: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('retire_inbox'),
    hash,
    inboxId: id,
  }),
  z.object({ action: z.literal('list_webhooks'), hash }),
  z.object({
    action: z.literal('create_webhook'),
    hash,
    url: z.string().trim().min(8).max(2048),
    events: agentWebhookEventsSchema,
  }),
  z.object({
    action: z.literal('delete_webhook'),
    hash,
    webhookId: id,
  }),
  z.object({
    action: z.literal('poll_events'),
    hash,
    cursor: z.number().int().min(0).default(0),
    lastId: id.optional(),
    event: z.enum(AGENT_WEBHOOK_EVENTS).optional(),
    inboxId: id.optional(),
    limit: z.number().int().min(1).max(100).default(25),
  }),
  z.object({
    action: z.literal('get_webhook_target'),
    orgId: id,
    webhookId: id,
  }),
  z.object({
    action: z.literal('record_webhook_delivery'),
    orgId: id,
    webhookId: id,
    deliveryId: id,
    event: z.string().min(1).max(64),
    ok: z.boolean(),
    statusCode: z.number().int().nullable(),
    error: z.string().max(500).nullable(),
    payload: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    action: z.literal('check_and_consume_send'),
    hash,
    inboxId: id,
    recipients: z.array(emailAddr).min(1).max(50),
    subject: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal('refund_send'),
    hash,
    recipientCount: z.number().int().min(1).max(150),
  }),
  z.object({
    action: z.literal('record_activity'),
    hash,
    eventAction: agentActivityActionSchema,
    status: agentActivityStatusSchema.default('ok'),
    summary: z.string().trim().min(1).max(500),
    inboxId: id.nullable().optional(),
    inboxEmail: z.string().trim().max(254).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
]);

function reply(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(req: NextRequest) {
  if (!(await verifyMailInternalSecret(req))) return reply({}, 401);
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return reply({ error: 'Invalid request.' }, 400);
  const input = parsed.data;

  try {
    if (input.action === 'record_webhook_delivery' || input.action === 'get_webhook_target') {
      const rate = await enforceRateLimit({
        bucket: 'agentGateway',
        key: input.orgId,
        limit: 300,
        windowSec: 60,
      });
      if (!rate.allowed) return reply({ error: 'Rate limit exceeded.' }, 429);

      if (input.action === 'get_webhook_target') {
        const target = await getAgentWebhookDeliveryTarget(input.orgId, input.webhookId);
        return reply({ target });
      }
      await recordExternalWebhookDelivery(input);
      return reply({ ok: true });
    }

    const rate = await enforceRateLimit({
      bucket: 'agentControl',
      key: input.hash,
      limit: input.action === 'verify' ? 180 : 60,
      windowSec: 60,
    });
    if (!rate.allowed) return reply({ error: 'Rate limit exceeded.' }, 429);

    const verified = await verifyAgentApiKey(input.hash);
    if (!verified) return reply({ error: 'Invalid or revoked access key.' }, 401);
    if (verified.forbidden) {
      return reply(
        {
          error:
            verified.reason === 'org_disabled'
              ? 'Agent access is turned off for this organization.'
              : 'Agent policy blocks access.',
        },
        403
      );
    }

    if (input.action === 'verify') {
      const [usage, limits, inboxes] = await Promise.all([
        calculateRollingQuota(verified.orgData),
        Promise.resolve(sendingLimits(verified.orgData)),
        listAgentInboxes(verified.orgId, verified.agentId),
      ]);
      return reply({
        orgId: verified.orgId,
        orgEnabled: verified.orgEnabled,
        agentId: verified.agentId,
        agentName: verified.agentName,
        apiKeyId: verified.apiKeyId,
        policy: verified.policy,
        scopes: verified.scopes,
        allowedRecipientDomains: verified.allowedRecipientDomains,
        maxInboxes: verified.maxInboxes,
        activeInboxes: inboxes.filter((i) => i.status === 'active').length,
        dailySendLimit: verified.dailySendLimit,
        dailySentToday: verified.dailySentToday,
        quota: {
          plan: resolveOrgPlanTier(verified.orgData),
          dailyRemaining: Math.max(0, limits.dailyLimit - usage.dailySentCount),
          monthlyRemaining: Math.max(0, limits.monthlyLimit - usage.monthlySentCount),
        },
      });
    }

    if (input.action === 'list_pods') {
      if (!verified.scopes.includes('agent:inboxes') && !verified.scopes.includes('agent:read')) {
        return reply({ error: 'Missing permission to list pods.' }, 403);
      }
      const pods = await listAgentPods(verified.orgId);
      return reply({ pods });
    }

    if (input.action === 'create_pod') {
      if (!verified.scopes.includes('agent:inboxes')) {
        return reply({ error: 'Missing permission to create pods.' }, 403);
      }
      const pod = await createAgentPod({
        orgId: verified.orgId,
        name: input.name,
        description: input.description,
        metadata: input.metadata,
      });
      return reply({ pod }, 201);
    }

    if (input.action === 'delete_pod') {
      if (!verified.scopes.includes('agent:inboxes')) {
        return reply({ error: 'Missing permission to delete pods.' }, 403);
      }
      await deleteAgentPod({ orgId: verified.orgId, podId: input.podId });
      return reply({ ok: true });
    }

    if (input.action === 'list_inboxes') {
      if (!verified.scopes.includes('agent:inboxes') && !verified.scopes.includes('agent:read')) {
        return reply({ error: 'Missing permission to list email addresses.' }, 403);
      }
      const inboxes = await listAgentInboxes(verified.orgId, verified.agentId, input.podId);
      return reply({ inboxes: inboxes.filter((i) => i.status === 'active') });
    }

    if (input.action === 'resolve_inbox') {
      const inbox = await resolveOwnedAgentInbox(verified.orgId, verified.agentId, input.inboxId);
      return reply({ inbox });
    }

    if (input.action === 'create_inbox') {
      if (!verified.scopes.includes('agent:inboxes')) {
        return reply({ error: 'Missing permission to create email addresses.' }, 403);
      }
      const inbox = await createAgentInbox({
        orgId: verified.orgId,
        orgData: verified.orgData,
        agentId: verified.agentId,
        podId: input.podId,
        emailPrefix: input.emailPrefix,
        displayName: input.displayName,
        ttlDays: input.ttlDays ?? null,
        useSandbox: input.useSandbox,
        apiKeyId: verified.apiKeyId,
      });
      return reply({ inbox }, 201);
    }

    if (input.action === 'retire_inbox') {
      if (!verified.scopes.includes('agent:inboxes')) {
        return reply({ error: 'Missing permission to retire email addresses.' }, 403);
      }
      await retireAgentInbox({
        orgId: verified.orgId,
        agentId: verified.agentId,
        inboxId: input.inboxId,
        apiKeyId: verified.apiKeyId,
      });
      return reply({ ok: true });
    }

    if (input.action === 'list_webhooks') {
      if (!verified.scopes.includes('agent:inboxes') && !verified.scopes.includes('agent:read')) {
        return reply({ error: 'Missing permission to list webhooks.' }, 403);
      }
      const webhooks = await listAgentWebhooks(verified.orgId, verified.agentId);
      return reply({ webhooks });
    }

    if (input.action === 'create_webhook') {
      if (!verified.scopes.includes('agent:inboxes')) {
        return reply({ error: 'Missing permission to create webhooks.' }, 403);
      }
      const created = await createAgentWebhook({
        orgId: verified.orgId,
        agentId: verified.agentId,
        url: input.url,
        events: input.events,
      });
      return reply({ webhook: created.record, secret: created.secret }, 201);
    }

    if (input.action === 'delete_webhook') {
      if (!verified.scopes.includes('agent:inboxes')) {
        return reply({ error: 'Missing permission to delete webhooks.' }, 403);
      }
      await deleteAgentWebhook({
        orgId: verified.orgId,
        agentId: verified.agentId,
        webhookId: input.webhookId,
      });
      return reply({ ok: true });
    }

    if (input.action === 'poll_events') {
      if (!verified.scopes.includes('agent:read')) {
        return reply({ error: 'Missing agent:read permission.' }, 403);
      }
      const { adminDb } = await import('@/firebase/admin');
      const allowedEvents = new Set<string>(AGENT_WEBHOOK_EVENTS);
      const snap = await adminDb
        .collection('organizations')
        .doc(verified.orgId)
        .collection('agentActivity')
        .where('agentId', '==', verified.agentId)
        .where('createdAt', '>=', input.cursor)
        .orderBy('createdAt', 'asc')
        .limit(Math.min(200, input.limit * 4))
        .get();
      const events: Array<{
        id: string;
        event: string;
        status: string;
        inboxId: string | null;
        inboxEmail: string | null;
        summary: string;
        data: Record<string, unknown>;
        createdAt: number;
      }> = [];
      for (const doc of snap.docs) {
        const d = doc.data();
        const createdAt = Number(d.createdAt || 0);
        const eventName = String(d.action || '');
        if (!allowedEvents.has(eventName)) continue;
        if (input.event && eventName !== input.event) continue;
        if (input.inboxId && d.inboxId !== input.inboxId) continue;
        if (createdAt === input.cursor && input.lastId && doc.id <= input.lastId) continue;
        events.push({
          id: doc.id,
          event: eventName,
          status: String(d.status || 'ok'),
          inboxId: d.inboxId ? String(d.inboxId) : null,
          inboxEmail: d.inboxEmail ? String(d.inboxEmail) : null,
          summary: String(d.summary || ''),
          data: (d.metadata && typeof d.metadata === 'object' ? d.metadata : {}) as Record<string, unknown>,
          createdAt,
        });
        if (events.length >= input.limit) break;
      }
      const last = events.length ? events[events.length - 1] : null;
      return reply({
        events,
        nextCursor: last ? last.createdAt : input.cursor,
        nextLastId: last ? last.id : (input.lastId ?? null),
      });
    }

    if (input.action === 'check_and_consume_send') {
      const result = await checkAndConsumeAgentSend({
        orgId: verified.orgId,
        agentId: verified.agentId,
        agentName: verified.agentName,
        apiKeyId: verified.apiKeyId,
        policy: verified.policy,
        scopes: verified.scopes,
        allowedRecipientDomains: verified.allowedRecipientDomains,
        dailySendLimit: verified.dailySendLimit,
        inboxId: input.inboxId,
        recipients: input.recipients,
        subject: input.subject,
      });
      return reply(result);
    }

    if (input.action === 'refund_send') {
      const result = await refundAgentDailySend({
        orgId: verified.orgId,
        agentId: verified.agentId,
        recipientCount: input.recipientCount,
      });
      return reply({ ok: true, ...result });
    }

    const event = await recordAgentActivity({
      orgId: verified.orgId,
      agentId: verified.agentId,
      agentName: verified.agentName,
      apiKeyId: verified.apiKeyId,
      inboxId: input.inboxId ?? null,
      inboxEmail: input.inboxEmail ?? null,
      action: input.eventAction,
      status: input.status,
      summary: input.summary,
      metadata: input.metadata ?? {},
    });
    return reply({ id: event.id }, 201);
  } catch (err) {
    if (err instanceof AgentError) {
      return reply({ error: err.message, code: err.code }, err.status);
    }
    return reply({ error: 'Agent service is temporarily unavailable.' }, 503);
  }
}
