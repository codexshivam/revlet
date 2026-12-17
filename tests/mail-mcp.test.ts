import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveScopes, readPolicy, isLiveToken, matchesMailbox } from '../src/lib/mail-mcp-policy';
import { buildOrgRoute, emailSlugToTab, legacyWorkspaceDestination } from '../src/lib/org-routes';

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

test('Mail API & Tools routes resolve through current and legacy workspaces', () => {
  const url = '/services/email/api-tools';
  assert.equal(buildOrgRoute('email', 'api-tools'), url);
  assert.equal(emailSlugToTab('api-tools'), 'api-tools');
  assert.equal(legacyWorkspaceDestination('/orgs/acme/email/api-tools', '', ''), url);
});
