import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { middleware } from '../src/middleware';
import { mailAdminPath } from '../src/lib/admin-routes';
import { legacyWorkspaceDestination } from '../src/lib/org-routes';
import { normalizeStoredDomainScope, permitsDomains } from '../src/lib/team-permissions';
import { isActiveAccountDomain } from '../src/lib/email/account-domains';

test('legacy mail routes preserve search and fragments and choose the correct flat route', () => {
  assert.equal(legacyWorkspaceDestination('/orgs/team/email/groups', '?q=staff', '#list'), '/groups?q=staff#list');
  const compliance = new URL(legacyWorkspaceDestination('/orgs/team/email', '?tab=governance&q=test', ''), 'https://app.revlet.me');
  assert.equal(compliance.pathname, '/domains');
  assert.equal(compliance.searchParams.get('tab'), 'compliance');
  assert.equal(compliance.searchParams.get('q'), 'test');
  assert.equal(legacyWorkspaceDestination('/orgs/team/dns', '', ''), '/domains');
  assert.equal(mailAdminPath('deleted'), '/deleted');
});

test('flat-route redirects run before rendering the authenticated shell', () => {
  const result = middleware(new NextRequest('https://app.revlet.me/services/email?tab=billing'));
  assert.equal(result.status, 307);
  assert.equal(result.headers.get('location'), 'https://app.revlet.me/billing');
  assert.match(result.headers.get('cache-control') ?? '', /no-store/);
});

test('domain scoping requires an explicit target and rejects cross-domain changes', () => {
  const scope = normalizeStoredDomainScope({ mode: 'specific', domains: ['example.test'], domainIds: ['example.test'] });
  assert.ok(permitsDomains(scope, ['example.test']));
  assert.equal(permitsDomains(scope, []), false);
  assert.equal(permitsDomains(scope, ['example.test', 'another.test']), false);
  assert.equal(permitsDomains(normalizeStoredDomainScope(null), ['example.test']), false);
  assert.ok(permitsDomains(normalizeStoredDomainScope(undefined), []));
});

function domainSnap(id: string, data: Record<string, unknown>, ref?: unknown): FirebaseFirestore.DocumentSnapshot {
  return { id, exists: true, data: () => data, get: (field: string) => data[field], ref } as FirebaseFirestore.DocumentSnapshot;
}

test('new mail bindings require the correct workspace, active domain, and SES enrollment for sending', async () => {
  let record = domainSnap('secondary.test', { domain: 'secondary.test', status: 'active', sesIdentityCreated: false });
  const ref = { collection: () => ({ doc: () => ({ get: async () => record }) }) };
  const account = domainSnap('own-account', { domain: 'primary.test', mailServiceActive: true }, ref);
  const valid = domainSnap('secondary.test', { orgId: account.id, domainId: 'secondary.test', status: 'active' });
  const pending = domainSnap('secondary.test', { orgId: account.id, domainId: 'secondary.test', status: 'verified' });
  const other = domainSnap('secondary.test', { orgId: 'other-account', domainId: 'secondary.test', status: 'active' });
  assert.ok(await isActiveAccountDomain(account, 'secondary.test', valid));
  assert.equal(await isActiveAccountDomain(account, 'secondary.test', valid, true), false);
  assert.equal(await isActiveAccountDomain(account, 'secondary.test', pending), false);
  assert.equal(await isActiveAccountDomain(account, 'secondary.test', other), false);
  record = domainSnap('secondary.test', { domain: 'secondary.test', status: 'active', sesIdentityCreated: true });
  assert.ok(await isActiveAccountDomain(account, 'secondary.test', valid, true));
});

test('specific domain grants normalize DNS names and exclude nonmatching domain IDs', () => {
  const scope = normalizeStoredDomainScope({
    mode: 'specific',
    domains: ['Example.Test.', 'other.test'],
    domainIds: ['example.test', 'unrelated.test'],
  });
  assert.deepEqual(scope.domains, ['example.test']);
  assert.ok(permitsDomains(scope, ['EXAMPLE.TEST.']));
  assert.equal(permitsDomains(scope, ['other.test']), false);
  assert.deepEqual(normalizeStoredDomainScope({
    mode: 'specific', domains: ['example.test'], domainIds: ['unrelated.test'],
  }).domains, []);
});

test('domain lists exclude a legacy primary now bound to another workspace', async t => {
  const { adminDb } = await import('../src/firebase/admin');
  const { activeAccountDomains } = await import('../src/lib/email/account-domains');
  const ref = { collection: () => ({ where: () => ({ get: async () => ({ docs: [] }) }) }) };
  const organization = domainSnap('old-workspace', { domain: 'example.test', mailServiceActive: true }, ref);
  const refPrototype = Object.getPrototypeOf(adminDb.doc('mailDomainBindings/example.test'));
  t.mock.method(refPrototype, 'get', async () => domainSnap('example.test', { orgId: 'new-workspace' }));
  assert.deepEqual([...await activeAccountDomains(organization)], []);
});

test('Account Home preserves a pending invitation domain scope and rejects a rebound domain', async t => {
  const { adminAuth, adminDb } = await import('../src/firebase/admin');
  const { createStepUpToken } = await import('../src/lib/mfa');
  const { acceptPendingInvitations } = await import('../src/app/actions/team');
  const oldSecret = process.env.MFA_SIGNING_SECRET;
  process.env.MFA_SIGNING_SECRET = 'invite-test-fixture-secret-not-production';
  t.after(() => {
    if (oldSecret === undefined) delete process.env.MFA_SIGNING_SECRET;
    else process.env.MFA_SIGNING_SECRET = oldSecret;
  });
  const uid = 'recipient';
  const email = 'recipient@example.test';
  const scope = { mode: 'specific', domains: ['secondary.test'], domainIds: ['secondary.test'] };
  const offer = {
    email, status: 'Pending', expiresAt: Date.now() + 60_000, invitedByUid: 'inviter',
    organizationIds: ['workspace'], permissions: [], roleGroupIds: ['GROUPS_ADMIN'], domainScope: scope,
  };
  let bindingOwner = 'different-workspace';
  const written: Array<Record<string, unknown>> = [];
  function snapshot(path: string, value?: Record<string, unknown>) {
    return {
      path, id: path.split('/').at(-1), exists: Boolean(value), data: () => value,
      get: (field: string) => value?.[field], ref: document(path),
    };
  }
  function document(path: string) {
    return { path, collection: (name: string) => collection(path + '/' + name), get: async () => read(path) };
  }
  function read(path: string) {
    if (path === 'teamMembers/invite') return snapshot(path, offer);
    if (path === 'organizations/workspace') return snapshot(path, { ownerId: 'inviter', status: 'Active' });
    if (path === 'organizations/workspace/domains/secondary.test') return snapshot(path, { domain: 'secondary.test', status: 'active' });
    if (path === 'mailDomainBindings/secondary.test') return snapshot(path, { orgId: bindingOwner, domainId: 'secondary.test', status: 'active' });
    if (path === 'users/recipient/privateMfa/state') return snapshot(path, { secondaryEmail: 'backup@example.test', secondaryEmailVerified: true });
    return snapshot(path);
  }
  function collection(path: string) {
    return {
      doc: (id: string) => document(path + '/' + id),
      where() { return this; },
      limit() { return this; },
      get: async () => path === 'teamMembers' ? { docs: [read('teamMembers/invite')] } : { docs: [], size: 0 },
    };
  }
  t.mock.method(adminAuth, 'verifyIdToken', async () => ({ uid, email, email_verified: true }));
  t.mock.method(adminDb, 'collection', collection);
  t.mock.method(adminDb, 'runTransaction', async (fn: Function) => fn({
    get: async (ref: { path: string }) => read(ref.path),
    getAll: async (...refs: Array<{ path: string }>) => refs.map(ref => read(ref.path)),
    update: () => {},
    set: (ref: { path: string }, data: Record<string, unknown>) => {
      assert.equal(ref.path, 'organizations/workspace/members/recipient');
      written.push(data);
    },
  }));
  const token = createStepUpToken({ uid, email, method: 'secondary_email' });
  assert.equal((await acceptPendingInvitations('fixture-token', ['invite'], token)).success, false);
  assert.equal(written.length, 0);
  bindingOwner = 'workspace';
  assert.equal((await acceptPendingInvitations('fixture-token', ['invite'], token)).success, true);
  assert.deepEqual(written[0]?.domainScope, scope);
  assert.deepEqual(written[0]?.roleGroupIds, ['GROUPS_ADMIN']);
});
