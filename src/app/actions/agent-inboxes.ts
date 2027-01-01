'use server';

import { verifyUserOrgAccess, assertStepUpMfa, hasOrgPermission } from './auth-helper';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import {
  agentActivityActionSchema,
  agentActivityStatusSchema,
  agentPolicySchema,
  agentScopesSchema,
  agentStatusSchema,
  type AgentActivityAction,
  type AgentActivityStatus,
  type AgentPolicy,
  type AgentScope,
  type AgentStatus,
} from '@/lib/agent-inboxes-policy';
import {
  approveAndSendAgentDraft,
  createAgent,
  createAgentApiKey,
  createAgentInbox,
  deleteAgent,
  discardAgentDraft,
  getAgentInboxesOverview,
  listAgentActivity,
  listAgentInboxFolderMessages,
  retireAgentInbox,
  revokeAgentApiKey,
  setAgentOrgSettings,
  updateAgent,
} from '@/lib/email/agents';
import { createAgentPod, deleteAgentPod } from '@/lib/email/agent-pods';
import {
  agentWebhookEventsSchema,
  createAgentWebhook,
  deleteAgentWebhook,
  listAgentWebhookDeliveries,
  listAgentWebhooks,
  replayAgentWebhookDelivery,
  sendTestAgentWebhook,
  toggleAgentWebhook,
  type AgentWebhookEvent,
} from '@/lib/agent-webhooks';

const READ_ROLES = ['Email: Read', 'Email: Add', 'Email: Admin', 'Security: Admin', 'Org: Admin'];
const WRITE_ROLES = ['Email: Admin', 'Security: Admin', 'Org: Admin'];

function assertOrgId(orgId: string) {
  if (!/^[\w-]{1,128}$/.test(orgId)) throw new Error('Invalid organization.');
}

async function limitAdmin(uid: string) {
  const rate = await enforceRateLimit({ bucket: 'agentAdmin', key: uid, limit: 40, windowSec: 60 });
  if (!rate.allowed) throw new Error('Please wait a moment before trying again.');
}

export async function getAgentInboxesOverviewAction(idToken: string, orgId: string) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, READ_ROLES);
  await limitAdmin(actor.uid);
  const [overview, webhooks] = await Promise.all([
    getAgentInboxesOverview(orgId),
    listAgentWebhooks(orgId),
  ]);
  return {
    ...overview,
    webhooks,
    capabilities: {
      canManageAgents: hasOrgPermission(actor.permissions, WRITE_ROLES),
    },
  };
}

export async function updateAgentOrgSettingsAction(
  idToken: string,
  orgId: string,
  input: { enabled: boolean; defaultPolicy: AgentPolicy },
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return setAgentOrgSettings({
    orgId,
    enabled: Boolean(input.enabled),
    defaultPolicy: agentPolicySchema.parse(input.defaultPolicy),
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function listAgentActivityAction(
  idToken: string,
  orgId: string,
  filter: {
    agentId?: string;
    inboxEmail?: string;
    action?: AgentActivityAction | '';
    status?: AgentActivityStatus | '';
    startMs?: number;
    endMs?: number;
    query?: string;
    limit?: number;
  }
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, READ_ROLES);
  await limitAdmin(actor.uid);
  const parsedAction = filter.action ? agentActivityActionSchema.parse(filter.action) : '';
  const parsedStatus = filter.status ? agentActivityStatusSchema.parse(filter.status) : '';
  return listAgentActivity(
    orgId,
    {
      agentId: filter.agentId || undefined,
      inboxEmail: filter.inboxEmail || undefined,
      action: parsedAction,
      status: parsedStatus,
      startMs: typeof filter.startMs === 'number' ? filter.startMs : undefined,
      endMs: typeof filter.endMs === 'number' ? filter.endMs : undefined,
      query: filter.query || undefined,
    },
    filter.limit ?? 120
  );
}

export async function createAgentAction(
  idToken: string,
  orgId: string,
  input: {
    podId?: string | null;
    name: string;
    description?: string;
    policy?: AgentPolicy;
    allowedRecipientDomains?: string[];
    maxInboxes?: number;
    dailySendLimit?: number;
  }
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return createAgent({
    orgId,
    podId: input.podId,
    name: input.name,
    description: input.description,
    policy: input.policy ? agentPolicySchema.parse(input.policy) : 'draft-only',
    allowedRecipientDomains: input.allowedRecipientDomains,
    maxInboxes: input.maxInboxes,
    dailySendLimit: input.dailySendLimit,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function updateAgentAction(
  idToken: string,
  orgId: string,
  agentId: string,
  input: {
    podId?: string | null;
    name?: string;
    description?: string;
    status?: AgentStatus;
    policy?: AgentPolicy;
    allowedRecipientDomains?: string[];
    maxInboxes?: number;
    dailySendLimit?: number;
  },
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  if (
    input.policy !== undefined ||
    input.allowedRecipientDomains !== undefined ||
    input.maxInboxes !== undefined ||
    input.dailySendLimit !== undefined
  ) {
    assertStepUpMfa(actor.uid, stepUp);
  }
  return updateAgent({
    orgId,
    agentId,
    podId: input.podId,
    name: input.name,
    description: input.description,
    status: input.status ? agentStatusSchema.parse(input.status) : undefined,
    policy: input.policy ? agentPolicySchema.parse(input.policy) : undefined,
    allowedRecipientDomains: input.allowedRecipientDomains,
    maxInboxes: input.maxInboxes,
    dailySendLimit: input.dailySendLimit,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function deleteAgentAction(
  idToken: string,
  orgId: string,
  agentId: string,
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return deleteAgent({
    orgId,
    agentId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function createAgentApiKeyAction(
  idToken: string,
  orgId: string,
  input: {
    agentId: string;
    name: string;
    scopes: AgentScope[];
    days: 30 | 90 | 365 | null;
  },
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return createAgentApiKey({
    orgId,
    agentId: input.agentId,
    name: input.name,
    scopes: agentScopesSchema.parse(input.scopes),
    days: input.days,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function revokeAgentApiKeyAction(
  idToken: string,
  orgId: string,
  keyId: string,
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return revokeAgentApiKey({
    orgId,
    keyId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function createAgentPodAction(
  idToken: string,
  orgId: string,
  input: { name: string; description?: string; metadata?: Record<string, string> }
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return createAgentPod({
    orgId,
    name: input.name,
    description: input.description,
    metadata: input.metadata,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function deleteAgentPodAction(idToken: string, orgId: string, podId: string) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return deleteAgentPod({
    orgId,
    podId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function createAgentInboxAction(
  idToken: string,
  orgId: string,
  input: {
    agentId: string;
    podId?: string | null;
    emailPrefix: string;
    displayName?: string;
    ttlDays?: number | null;
    useSandbox?: boolean;
  }
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return createAgentInbox({
    orgId,
    orgData: actor.orgData,
    agentId: input.agentId,
    podId: input.podId,
    emailPrefix: input.emailPrefix,
    displayName: input.displayName,
    ttlDays: input.ttlDays,
    useSandbox: input.useSandbox,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function retireAgentInboxAction(
  idToken: string,
  orgId: string,
  agentId: string,
  inboxId: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return retireAgentInbox({
    orgId,
    agentId,
    inboxId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function createAgentWebhookAction(
  idToken: string,
  orgId: string,
  input: { agentId: string; url: string; events: AgentWebhookEvent[] },
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return createAgentWebhook({
    orgId,
    agentId: input.agentId,
    url: input.url,
    events: agentWebhookEventsSchema.parse(input.events),
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function toggleAgentWebhookAction(
  idToken: string,
  orgId: string,
  webhookId: string,
  enabled: boolean
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return toggleAgentWebhook({
    orgId,
    webhookId,
    enabled: Boolean(enabled),
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function deleteAgentWebhookAction(
  idToken: string,
  orgId: string,
  webhookId: string,
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return deleteAgentWebhook({
    orgId,
    webhookId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function testAgentWebhookAction(
  idToken: string,
  orgId: string,
  webhookId: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return sendTestAgentWebhook({ orgId, webhookId });
}

export async function listAgentWebhookDeliveriesAction(
  idToken: string,
  orgId: string,
  webhookId: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, READ_ROLES);
  await limitAdmin(actor.uid);
  return listAgentWebhookDeliveries(orgId, webhookId, 25);
}

export async function replayAgentWebhookDeliveryAction(
  idToken: string,
  orgId: string,
  webhookId: string,
  deliveryId: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return replayAgentWebhookDelivery({ orgId, webhookId, deliveryId });
}

export async function listAgentInboxMessagesAction(
  idToken: string,
  orgId: string,
  agentId: string,
  inboxId: string,
  folder: 'inbox' | 'drafts' | 'sent'
) {
  try {
    assertOrgId(orgId);
    const actor = await verifyUserOrgAccess(idToken, orgId, undefined, READ_ROLES);
    await limitAdmin(actor.uid);
    const data = await listAgentInboxFolderMessages({ orgId, agentId, inboxId, folder, limit: 25 });
    return { ok: true as const, ...data };
  } catch (err) {
    const message =
      err instanceof Error && err.name === 'AgentError'
        ? err.message
        : 'This inbox could not be loaded right now. It may have been retired or temporarily unavailable.';
    return { ok: false as const, error: message, inboxEmail: '', folder, messages: [] };
  }
}

export async function approveAgentDraftAction(
  idToken: string,
  orgId: string,
  agentId: string,
  inboxId: string,
  draftId: string,
  stepUp?: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  assertStepUpMfa(actor.uid, stepUp);
  return approveAndSendAgentDraft({
    orgId,
    agentId,
    inboxId,
    draftId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}

export async function discardAgentDraftAction(
  idToken: string,
  orgId: string,
  agentId: string,
  inboxId: string,
  draftId: string
) {
  assertOrgId(orgId);
  const actor = await verifyUserOrgAccess(idToken, orgId, undefined, WRITE_ROLES);
  await limitAdmin(actor.uid);
  return discardAgentDraft({
    orgId,
    agentId,
    inboxId,
    draftId,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
  });
}
