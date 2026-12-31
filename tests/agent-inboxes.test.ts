import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_SANDBOX_DAILY_SEND_CAP,
  AGENT_SANDBOX_DOMAIN,
  AGENT_SANDBOX_MAX_INBOXES,
  AGENT_SCOPES,
  AgentError,
  effectiveAgentScopes,
  evaluateAgentReputation,
  extractVerificationCodes,
  isOrgEligibleForAgents,
  isRecipientAllowed,
  isSandboxAgentEmail,
  isValidAgentKeyFormat,
  matchesActivityFilter,
  slugifyAgentName,
  todayUtcKey,
} from '../src/lib/agent-inboxes-policy';
import {
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookSignature,
} from '../src/lib/agent-webhooks';
import {
  REVLET_MAIL_PLANS,
  hasMailAccess,
  resolveOrgPlanTier,
  sendingLimits,
} from '../src/lib/revenuecat-plans';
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

test('validateWebhookUrl blocks HTTP, localhost, credentials, and private IPs', () => {
  assert.equal(validateWebhookUrl('https://hooks.example.com/revlet').hostname, 'hooks.example.com');
  assert.throws(() => validateWebhookUrl('http://hooks.example.com/revlet'));
  assert.throws(() => validateWebhookUrl('https://localhost/hook'));
  assert.throws(() => validateWebhookUrl('https://127.0.0.1/hook'));
  assert.throws(() => validateWebhookUrl('https://169.254.169.254/latest/meta-data'));
  assert.throws(() => validateWebhookUrl('https://10.0.0.5/hook'));
  assert.throws(() => validateWebhookUrl('https://user:pass@hooks.example.com/hook'));
});

test('verifyWebhookSignature validates fresh HMAC signatures and rejects tampering/replay', () => {
  const secret = 'whsec_test_123456';
  const ts = '1700000000';
  const body = JSON.stringify({ event: 'email.received' });
  const sig = signWebhookPayload(secret, ts, body);

  assert.equal(verifyWebhookSignature(secret, ts, body, sig, 300, 1_700_000_060_000), true);
  assert.equal(verifyWebhookSignature(secret, ts, body + 'x', sig, 300, 1_700_000_060_000), false);
  assert.equal(verifyWebhookSignature(secret, ts, body, sig, 300, 1_700_000_400_000), false);
});

test('Free plan is default with 5 combined inboxes, 5 GB storage, 500 sends/mo, no migration, and unlimited agent inboxes on paid plans', () => {
  const freeOrg = {
    mailBillingProvider: 'free',
    mailBillingStatus: 'active',
    mailPlanTier: 'free',
    mailBillingExpiresAt: null,
    mailMonthlyLimit: 500,
    mailDailyLimit: 100,
  };
  assert.equal(hasMailAccess(freeOrg), true);
  assert.equal(resolveOrgPlanTier(freeOrg), 'free');
  assert.deepEqual(sendingLimits(freeOrg), { dailyLimit: 100, monthlyLimit: 500 });
  assert.equal(REVLET_MAIL_PLANS.free.name, 'Free');
  assert.equal(REVLET_MAIL_PLANS.free.monthlyPriceUsd, 0);
  assert.equal(REVLET_MAIL_PLANS.free.storageGb, 5);
  assert.equal(REVLET_MAIL_PLANS.free.combinedInboxLimit, 5);
  assert.equal(REVLET_MAIL_PLANS.free.migrationEnabled, false);
  assert.equal(REVLET_MAIL_PLANS.free.overagePer1kUsd, null);

  assert.equal(REVLET_MAIL_PLANS.standard.storageGb, 50);
  assert.equal(REVLET_MAIL_PLANS.standard.combinedInboxLimit, null);
  assert.equal(REVLET_MAIL_PLANS.standard.agentInboxLimit, 25);
  assert.equal(REVLET_MAIL_PLANS.standard.migrationEnabled, true);
  assert.equal(REVLET_MAIL_PLANS.standard.overagePer1kUsd, 1.5);

  assert.equal(REVLET_MAIL_PLANS.pro.storageGb, 250);
  assert.equal(REVLET_MAIL_PLANS.pro.combinedInboxLimit, null);
  assert.equal(REVLET_MAIL_PLANS.pro.agentInboxLimit, 200);
  assert.equal(REVLET_MAIL_PLANS.pro.migrationEnabled, true);
  assert.equal(REVLET_MAIL_PLANS.pro.overagePer1kUsd, 1.0);

  // Backwards compatibility for legacy try_agents records
  assert.equal(
    resolveOrgPlanTier({ mailBillingProvider: 'try_agents', mailBillingStatus: 'active', mailPlanTier: 'try_agents' }),
    'free'
  );
});

test('Phase C sandbox eligibility, domain detection, and per-agent reputation auto-pause', () => {
  assert.equal(AGENT_SANDBOX_DOMAIN, 'agents.revlet.me');
  assert.equal(AGENT_SANDBOX_MAX_INBOXES, 3);
  assert.equal(AGENT_SANDBOX_DAILY_SEND_CAP, 100);
  assert.equal(isSandboxAgentEmail('Bot@AGENTS.REVLET.ME'), true);
  assert.equal(isSandboxAgentEmail('bot@acme.com'), false);

  // Free signup org with mailServiceActive=false can still use sandbox via active Free billing.
  assert.equal(
    isOrgEligibleForAgents({
      status: 'Active',
      mailServiceActive: false,
      mailBillingStatus: 'active',
      mailBillingProvider: 'free',
      mailPlanTier: 'free',
    }),
    true
  );

  assert.deepEqual(
    evaluateAgentReputation({ sentCount: 100, bounceCount: 2, complaintCount: 0 }),
    { bounceRate: 2, complaintRate: 0, shouldAutoPause: false, reason: null }
  );
  const highBounce = evaluateAgentReputation({ sentCount: 50, bounceCount: 5, complaintCount: 0 });
  assert.equal(highBounce.shouldAutoPause, true);
  assert.equal(highBounce.bounceRate, 10);
  const highComplaint = evaluateAgentReputation({ sentCount: 100, bounceCount: 0, complaintCount: 2 });
  assert.equal(highComplaint.shouldAutoPause, true);
  assert.equal(highComplaint.complaintRate, 2);
});
