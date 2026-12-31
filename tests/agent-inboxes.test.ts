import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_SCOPES,
  AgentError,
  effectiveAgentScopes,
  extractVerificationCodes,
  isOrgEligibleForAgents,
  isRecipientAllowed,
  isValidAgentKeyFormat,
  matchesActivityFilter,
  slugifyAgentName,
  todayUtcKey,
} from '../src/lib/agent-inboxes-policy';
import { emailSlugToTab, emailTabToSlug } from '../src/lib/org-routes';

test('effectiveAgentScopes respects agent policy', () => {
  const all = [...AGENT_SCOPES];
  assert.deepEqual(effectiveAgentScopes(all, 'disabled'), []);
  assert.deepEqual(effectiveAgentScopes(all, 'draft-only'), [
    'agent:inboxes',
    'agent:read',
    'agent:draft',
  ]);
  assert.deepEqual(effectiveAgentScopes(all, 'allow'), all);
  assert.deepEqual(effectiveAgentScopes(['agent:read', 'bogus:scope'], 'allow'), ['agent:read']);
});

test('isRecipientAllowed handles empty, exact, case-insensitive, and subdomain checks', () => {
  assert.equal(isRecipientAllowed('anyone@external.io', []), true);
  assert.equal(isRecipientAllowed('Alice@Acme.COM', ['acme.com', 'partner.org']), true);
  assert.equal(isRecipientAllowed('bob@sub.acme.com', ['acme.com']), false);
  assert.equal(isRecipientAllowed('eve@evil.com', ['acme.com']), false);
  assert.equal(isRecipientAllowed('not-an-email', ['acme.com']), false);
});

test('isValidAgentKeyFormat enforces rv_ag_ prefix and length', () => {
  assert.equal(isValidAgentKeyFormat('rv_ag_' + 'A'.repeat(43)), true);
  assert.equal(isValidAgentKeyFormat('rv_mcp_' + 'A'.repeat(43)), false);
  assert.equal(isValidAgentKeyFormat('rv_ag_short'), false);
});

test('matchesActivityFilter filters by agent, inbox, action, status, timeframe, and query', () => {
  const event = {
    agentId: 'ag_1',
    agentName: 'Onboarding Bot',
    inboxEmail: 'welcome@acme.com',
    action: 'email.sent' as const,
    status: 'ok' as const,
    summary: 'Sent welcome email to alice@example.com',
    createdAt: 1_700_000_000_000,
    metadata: { to: 'alice@example.com', subject: 'Welcome aboard' },
  };

  assert.equal(matchesActivityFilter(event, {}), true);
  assert.equal(matchesActivityFilter(event, { agentId: 'ag_1' }), true);
  assert.equal(matchesActivityFilter(event, { agentId: 'ag_2' }), false);
  assert.equal(matchesActivityFilter(event, { inboxEmail: 'WELCOME@acme.com' }), true);
  assert.equal(matchesActivityFilter(event, { inboxEmail: 'other@acme.com' }), false);
  assert.equal(matchesActivityFilter(event, { action: 'email.sent' }), true);
  assert.equal(matchesActivityFilter(event, { action: 'inbox.created' }), false);
  assert.equal(matchesActivityFilter(event, { status: 'ok' }), true);
  assert.equal(matchesActivityFilter(event, { status: 'blocked' }), false);
  assert.equal(matchesActivityFilter(event, { startMs: 1_699_999_999_999, endMs: 1_700_000_000_001 }), true);
  assert.equal(matchesActivityFilter(event, { startMs: 1_700_000_000_001 }), false);
  assert.equal(matchesActivityFilter(event, { query: 'welcome aboard' }), true);
  assert.equal(matchesActivityFilter(event, { query: 'billing' }), false);
});

test('slugifyAgentName normalizes agent names', () => {
  assert.equal(slugifyAgentName('  Onboarding Bot v2!  '), 'onboarding-bot-v2');
  assert.equal(slugifyAgentName('***'), 'agent');
});

test('org-routes maps agent-inboxes slug and agents tab bidirectionally', () => {
  assert.equal(emailSlugToTab('agent-inboxes'), 'agents');
  assert.equal(emailSlugToTab('agents'), 'agents');
  assert.equal(emailTabToSlug('agents'), 'agent-inboxes');
});

test('extractVerificationCodes pulls OTP codes and verification links without AI', () => {
  const sample = [
    'Your verification code is 849201.',
    'Or click https://app.example.com/verify?token=abc123 to continue.',
    'Manage preferences: https://app.example.com/unsubscribe?id=1',
  ].join('\n');
  const result = extractVerificationCodes(sample);
  assert.deepEqual(result.codes, ['849201']);
  assert.deepEqual(result.links, ['https://app.example.com/verify?token=abc123']);
});

test('isOrgEligibleForAgents fails closed for inactive, suspended, or expired orgs', () => {
  assert.equal(isOrgEligibleForAgents(undefined), false);
  assert.equal(isOrgEligibleForAgents({ mailServiceActive: false }), false);
  assert.equal(isOrgEligibleForAgents({ mailServiceActive: true, status: 'suspended' }), false);
  assert.equal(isOrgEligibleForAgents({ mailServiceActive: true, status: 'pending deletion' }), false);
  assert.equal(isOrgEligibleForAgents({ mailServiceActive: true, status: 'active' }), true);
});

test('AgentError preserves status/code and todayUtcKey formats YYYY-MM-DD', () => {
  const err = new AgentError(429, 'DAILY_LIMIT_REACHED', 'Limit hit');
  assert.equal(err.status, 429);
  assert.equal(err.code, 'DAILY_LIMIT_REACHED');
  assert.match(todayUtcKey(Date.UTC(2026, 11, 31, 12, 0, 0)), /^2026-12-31$/);
});
