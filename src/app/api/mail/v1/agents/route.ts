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
  agentWebhookEventsSchema,
  createAgentWebhook,
  deleteAgentWebhook,
  listAgentWebhooks,
} from '@/lib/agent-webhooks';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const emailAddr = z.email().max(254).toLowerCase();

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('verify'), hash }),
  z.object({ action: z.literal('list_inboxes'), hash }),
  z.object({ action: z.literal('resolve_inbox'), hash, inboxId: id }),
  z.object({
    action: z.literal('create_inbox'),
    hash,
    emailPrefix: z.string().trim().min(1).max(64),
    displayName: z.string().trim().max(120).optional(),
    ttlDays: z.number().int().min(1).max(365).nullable().optional(),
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

    if (input.action === 'list_inboxes') {
      if (!verified.scopes.includes('agent:inboxes') && !verified.scopes.includes('agent:read')) {
        return reply({ error: 'Missing permission to list email addresses.' }, 403);
      }
      const inboxes = await listAgentInboxes(verified.orgId, verified.agentId);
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
        emailPrefix: input.emailPrefix,
        displayName: input.displayName,
        ttlDays: input.ttlDays ?? null,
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
