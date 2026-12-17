import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshDecision, effectiveScopes, readPolicy, isLiveToken, matchesMailbox } from '../src/lib/mail-mcp-policy';
import { resolveEmailSection, buildOrgRoute, emailSlugToTab, legacyWorkspaceDestination } from '../src/lib/org-routes';

test('MCP defaults to draft-only, fails closed on malformed policy and honors the kill switch', () => {
  const granted = ['mail:read', 'mail:draft', 'mail:send', 'mail:write'];
  assert.deepEqual(effectiveScopes(granted, readPolicy(undefined, false)), ['mail:read', 'mail:draft']);
  assert.deepEqual(effectiveScopes(granted, readPolicy('bad', true)), []);
  assert.deepEqual(effectiveScopes(granted, 'allow'), granted);
  assert.deepEqual(effectiveScopes(granted, 'disabled'), []);
});

test('MCP expiry and revocation fail closed', () => {
  const token = { revokedAt: null, expiresAt: 20, scopes: ['mail:read'] };
  assert.ok(isLiveToken(token, 19));
  assert.ok(!isLiveToken(token, 20));
  assert.ok(!isLiveToken({ ...token, revokedAt: 1 }, 19));
  assert.ok(!isLiveToken({ ...token, scopes: ['admin'] }, 19));
  assert.ok(!isLiveToken(undefined, 19));
});

test('suspension, session reset, deletion and mailbox reassignment invalidate access', () => {
  const org = { mailServiceActive: true };
  const identity = { email: 'member@example.test', createdAt: 5 };
  const mailbox = { primaryEmail: identity.email, status: 'active' };
  assert.ok(matchesMailbox(identity, org, mailbox));
  for (const diff of [{ sessionsRevokedAt: 5 }, { status: 'suspended' }, { deleted: true }, { primaryEmail: 'other@example.test' }]) {
    assert.ok(!matchesMailbox(identity, org, { ...mailbox, ...diff }));
  }
  assert.ok(!matchesMailbox(identity, { ...org, mailBillingStatus: 'expired' }, mailbox));
  assert.ok(!matchesMailbox(identity, { ...org, status: 'Suspended' }, mailbox));
});

test('Legacy MCP links open Email Settings in current and legacy workspaces', () => {
  const url = '/services/email/api-tools';
  assert.equal(buildOrgRoute('email', 'api-tools'), url);
  assert.equal(emailSlugToTab('api-tools'), 'api-tools');
  assert.equal(legacyWorkspaceDestination('/orgs/acme/email/api-tools', '', ''), url);
});

test('only the current refresh credential rotates, replay revokes and unknown inputs cannot force revocation', () => {
  const grant = { scopes: ['mail:read'], expiresAt: 10, revokedAt: null, refreshHash: 'new',
    refreshHistory: ['old', 'new'], clientId: 'client', resource: 'mail' };
  assert.equal(refreshDecision(grant, 'client', 'mail', 'new', 9), 'rotate');
  assert.equal(refreshDecision(grant, 'client', 'mail', 'old', 9), 'revoke');
  assert.equal(refreshDecision(grant, 'client', 'mail', 'other', 9), 'invalid');
  assert.equal(refreshDecision(grant, 'client', 'other', 'new', 9), 'invalid');
  assert.equal(refreshDecision(grant, 'other', 'mail', 'old', 9), 'invalid');
  assert.equal(refreshDecision(grant, 'client', 'mail', 'new', 10), 'invalid');
  assert.equal(refreshDecision({ ...grant, revokedAt: 8 }, 'client', 'mail', 'new', 9), 'invalid');
});

test('Email Settings opens the selected panel and defaults to Domain Setup', () => {
  for (const settingsPanel of ['domain', 'imap', 'mcp', 'advanced']) {
    assert.deepEqual(resolveEmailSection('settings', settingsPanel), { section: 'settings', settingsPanel });
  }
  assert.equal(resolveEmailSection('settings', 'unknown').settingsPanel, 'domain');
  assert.equal(resolveEmailSection('settings').settingsPanel, 'domain');
  assert.deepEqual(resolveEmailSection('api-tools'), { section: 'settings', settingsPanel: 'mcp' });
  assert.equal(resolveEmailSection('routing').settingsPanel, 'advanced');
});
