import { z } from 'zod';
import { hasMailAccess } from './revenuecat-plans';

export class AgentError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export function todayUtcKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export const AGENT_SANDBOX_DOMAIN = 'agents.revlet.me';
export const AGENT_SANDBOX_MAX_INBOXES = 3;
export const AGENT_SANDBOX_DAILY_SEND_CAP = 100;

export function isSandboxAgentEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith(`@${AGENT_SANDBOX_DOMAIN}`);
}

export function evaluateAgentReputation(params: {
  sentCount: number;
  bounceCount: number;
  complaintCount: number;
}): {
  bounceRate: number;
  complaintRate: number;
  shouldAutoPause: boolean;
  reason: string | null;
} {
  const baseline = Math.max(20, params.sentCount);
  const bounceRate = Number(((params.bounceCount / baseline) * 100).toFixed(2));
  const complaintRate = Number(((params.complaintCount / baseline) * 100).toFixed(2));
  if (params.complaintCount >= 2 && complaintRate > 0.1) {
    return {
      bounceRate,
      complaintRate,
      shouldAutoPause: true,
      reason: `Complaint rate (${complaintRate}%) exceeded 0.1%`,
    };
  }
  if (params.bounceCount >= 5 && bounceRate > 5.0) {
    return {
      bounceRate,
      complaintRate,
      shouldAutoPause: true,
      reason: `Hard bounce rate (${bounceRate}%) exceeded 5.0%`,
    };
  }
  return { bounceRate, complaintRate, shouldAutoPause: false, reason: null };
}

export function isOrgEligibleForAgents(orgData: Record<string, unknown> | undefined): boolean {
  if (!orgData) return false;
  const status = String(orgData.status || '').toLowerCase();
  if (status === 'suspended' || status === 'pending deletion') return false;
  const hasActiveServiceOrBilling =
    orgData.mailServiceActive === true ||
    String(orgData.mailBillingStatus || '').toLowerCase() === 'active';
  return hasActiveServiceOrBilling && hasMailAccess(orgData);
}

const CODE_CONTEXT_RE =
  /(?:code|otp|pin|passcode|verification|verify|token|security)\D{0,24}\b([0-9]{4,8})\b/gi;
const URL_RE = /https:\/\/[^\s<>"')\]}]+/gi;
const VERIFY_LINK_RE = /(?:verify|confirm|login|signin|sign-in|magic|auth|reset|activate|token|code)/i;
const IGNORED_LINK_RE = /(?:unsubscribe|privacy|terms|mailto:|preferences|help\.|support\.)/i;

export function extractVerificationCodes(text: string): { codes: string[]; links: string[] } {
  const input = (text || '').slice(0, 20_000);
  const codes = new Set<string>();
  const links = new Set<string>();

  for (const match of input.matchAll(CODE_CONTEXT_RE)) {
    const candidate = match[1];
    if (candidate && codes.size < 5) {
      codes.add(candidate);
    }
  }

  for (const match of input.matchAll(URL_RE)) {
    const raw = match[0].replace(/[.,;:!?]+$/, '');
    if (VERIFY_LINK_RE.test(raw) && !IGNORED_LINK_RE.test(raw) && links.size < 5) {
      links.add(raw);
    }
  }

  return { codes: [...codes], links: [...links] };
}

export const AGENT_SCOPES = [
  'agent:inboxes',
  'agent:read',
  'agent:draft',
  'agent:send',
  'agent:write',
] as const;

export type AgentScope = (typeof AGENT_SCOPES)[number];
export const agentScopesSchema = z.array(z.enum(AGENT_SCOPES)).min(1).max(AGENT_SCOPES.length);

export const agentPolicySchema = z.enum(['allow', 'draft-only', 'disabled']);
export type AgentPolicy = z.infer<typeof agentPolicySchema>;

export const agentStatusSchema = z.enum(['active', 'paused', 'revoked']);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const AGENT_ACTIVITY_ACTIONS = [
  'agent.created',
  'agent.updated',
  'agent.paused',
  'agent.resumed',
  'agent.deleted',
  'key.created',
  'key.revoked',
  'inbox.created',
  'inbox.retired',
  'email.sent',
  'email.drafted',
  'email.received',
  'email.read',
  'email.updated',
  'policy.blocked',
] as const;

export type AgentActivityAction = (typeof AGENT_ACTIVITY_ACTIONS)[number];
export const agentActivityActionSchema = z.enum(AGENT_ACTIVITY_ACTIONS);

export const AGENT_ACTIVITY_STATUSES = ['ok', 'blocked', 'error'] as const;
export type AgentActivityStatus = (typeof AGENT_ACTIVITY_STATUSES)[number];
export const agentActivityStatusSchema = z.enum(AGENT_ACTIVITY_STATUSES);

export const AGENT_KEY_PREFIX = 'rv_ag_';
const AGENT_KEY_RE = /^rv_ag_[\w-]{43}$/;

export function isValidAgentKeyFormat(raw: string): boolean {
  return AGENT_KEY_RE.test(raw);
}

export function effectiveAgentScopes(granted: string[], policy: AgentPolicy): AgentScope[] {
  if (policy === 'disabled') return [];
  const valid = new Set<string>(AGENT_SCOPES);
  const filtered = granted.filter((scope): scope is AgentScope => {
    if (!valid.has(scope)) return false;
    if (policy === 'draft-only' && (scope === 'agent:send' || scope === 'agent:write')) {
      return false;
    }
    return true;
  });
  return [...new Set(filtered)];
}

export function normalizeAllowedDomains(domains: string[]): string[] {
  return [
    ...new Set(
      domains
        .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
        .filter((d) => d.length > 0 && d.length <= 253 && /^[a-z0-9.-]+$/.test(d))
    ),
  ];
}

export function isRecipientAllowed(
  recipientEmail: string,
  allowedRecipientDomains: string[]
): boolean {
  const normalized = normalizeAllowedDomains(allowedRecipientDomains);
  if (normalized.length === 0) return true;
  const trimmed = recipientEmail.trim().toLowerCase();
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return false;
  const domain = trimmed.slice(atIndex + 1);
  return normalized.includes(domain);
}

export interface AgentActivityFilter {
  agentId?: string;
  inboxEmail?: string;
  action?: AgentActivityAction | '';
  status?: AgentActivityStatus | '';
  startMs?: number;
  endMs?: number;
  query?: string;
}

export interface AgentActivityLike {
  agentId?: string;
  agentName?: string;
  inboxEmail?: string | null;
  action: AgentActivityAction;
  status: AgentActivityStatus;
  summary: string;
  createdAt: number;
  metadata?: {
    to?: string | string[];
    subject?: string;
    threadId?: string;
    messageId?: string;
    reason?: string;
    [key: string]: unknown;
  };
}

export function matchesActivityFilter(
  event: AgentActivityLike,
  filter: AgentActivityFilter
): boolean {
  if (filter.agentId && event.agentId !== filter.agentId) return false;
  if (filter.inboxEmail) {
    const target = filter.inboxEmail.trim().toLowerCase();
    if (!event.inboxEmail || event.inboxEmail.toLowerCase() !== target) return false;
  }
  if (filter.action && event.action !== filter.action) return false;
  if (filter.status && event.status !== filter.status) return false;
  if (typeof filter.startMs === 'number' && event.createdAt < filter.startMs) return false;
  if (typeof filter.endMs === 'number' && event.createdAt > filter.endMs) return false;

  if (filter.query && filter.query.trim().length > 0) {
    const q = filter.query.trim().toLowerCase();
    const toText = Array.isArray(event.metadata?.to)
      ? event.metadata.to.join(' ')
      : String(event.metadata?.to || '');
    const haystack = [
      event.summary,
      event.inboxEmail || '',
      event.agentName || '',
      toText,
      String(event.metadata?.subject || ''),
      String(event.metadata?.reason || ''),
      event.action,
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(q)) return false;
  }

  return true;
}

export function slugifyAgentName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'agent';
}
