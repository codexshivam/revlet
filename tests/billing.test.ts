import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { adminDb } from '../src/firebase/admin';
import { paddlePrices, subscriptionState } from '../src/lib/billing-catalog';
import { reconcileBilling } from '../src/lib/billing-reconcile';
import { sendingLimits, resolvePlanFromEntitlements, resolveOrgPlanTier } from '../src/lib/revenuecat-plans';
import { rollingUsage, reconcileUsage } from '../src/lib/mail-usage';
import { POST as webhook } from '../src/app/api/billing/revenuecat/webhook/route';
import { POST as reset } from '../src/app/api/mail/v1/quota/reset/route';
import { Purchases, ErrorCode } from '@revenuecat/purchases-js';
import { purchaseOrgPackage } from '../src/lib/revenuecat-client';

const expires_date = '2099-01-01T00:00:00Z';
const expired = '2000-01-01T00:00:00Z';
function payload(product: string, tier: string, overrides: Record<string, unknown> = {}) {
  return {
    subscriber: {
      entitlements: { [tier]: { product_identifier: product, expires_date } },
      subscriptions: { [product]: { expires_date, is_sandbox: false, store: 'paddle', ...overrides } },
    },
  };
}

test('all four live prices require matching grants and store environment', () => {
  for (const [id, price] of Object.entries(paddlePrices)) {
    const tier = id.split('_')[0];
    const s = subscriptionState(payload(price, tier), false);
    assert.equal(s.packageId, id);
    assert.equal(s.dailyLimit, tier === 'pro' ? 2500 : 100);
    assert.equal(s.monthlyLimit, tier === 'pro' ? 25000 : 1000);
    for (const fields of [
      { store: 'other' },
      { is_sandbox: true },
      { refunded_at: expired },
      { expires_date: expired },
    ])
      assert.equal(subscriptionState(payload(price, tier, fields), false).tier, null);
    assert.equal(subscriptionState(payload(price, 'other'), false).tier, null);
  }
  assert.throws(() => subscriptionState({}, false));
  assert.equal(subscriptionState(payload('unexpected', 'standard'), false).blocked, true);
  assert.equal(
    subscriptionState(payload(paddlePrices.pro_monthly, 'pro', { unsubscribe_detected_at: expired }), false)
      .status,
    'canceling',
  );
});

test('expired and inactive accounts receive zero sending limits and no Pro privileges', () => {
  for (const ids of [[], ['unknown']]) assert.equal(resolvePlanFromEntitlements(ids).tier, null);
  for (const mailBillingStatus of ['inactive', 'active', 'expired']) {
    const org = {
      mailBillingStatus,
      mailPlanTier: 'pro',
      mailBillingExpiresAt: expired,
      mailBillingEnvironment: 'production',
      mailMonthlyLimit: 25000,
    };
    assert.equal(sendingLimits(org).dailyLimit, 0);
    assert.equal(resolveOrgPlanTier(org), 'standard');
  }
  assert.deepEqual(sendingLimits({ mailPlanTier: 'standard', mailMonthlyLimit: 25000 }), {
    dailyLimit: 100,
    monthlyLimit: 1000,
  });
});

test('exact 24h cutoff and UTC calendar month are independent and idempotent', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const org = {
    mailMonthlyBucket: '2026-12',
    mailMonthlySent: 1000,
    mailHourlyBuckets: {
      '2026-12-31T00:00:00.000Z': 20,
      '2026-12-31T00:00:00.001Z': 2,
      '2026-12-31T23:59:59.999Z': 3,
    },
  };
  const { update } = reconcileUsage(org, now);
  assert.equal(update.mailMonthlySent, 0);
  assert.equal(update.mailDailySent, 5);
  assert.equal(rollingUsage(update, +now + 1).count, 3);
  const second = reconcileUsage({ ...org, ...update, mailMonthlySent: 1 }, now);
  assert.equal(second.rolled, false);
  assert.equal(second.update.mailMonthlySent, undefined);
});

test('concurrent attempts, cancellation, provider timeout, webhook replay and active subscription', async (t) => {
  process.env.REVENUECAT_SECRET_API_KEY = 'fixture';
  process.env.REVENUECAT_WEBHOOK_AUTH_KEY = 'fixture';
  process.env.NEXT_PUBLIC_REVENUECAT_API_KEY = 'fixture';
  delete process.env.UPSTASH_REDIS_REST_URL;
  const docs = new Map<string, Record<string, unknown>>([['org', { mailBillingStatus: 'inactive' }]]);
  function ref(id: string) {
    return {
      id,
      collection: () => ({ doc: ref }),
      get: async () => {
        const data = docs.get(id);
        return { exists: !!data, data: () => data, get: (key: string) => data?.[key] };
      },
    };
  }
  t.mock.method(adminDb, 'collection', () => ({ doc: ref }));
  type Ref = ReturnType<typeof ref>;
  let queue = Promise.resolve();
  t.mock.method(adminDb, 'runTransaction', (work: Function) => {
    const result = queue.then(() =>
      work({
        get: (r: Ref) => r.get(),
        set: (r: Ref, data: Record<string, unknown>) => docs.set(r.id, data),
        create: (r: Ref, data: Record<string, unknown>) => {
          assert.ok(!docs.has(r.id));
          docs.set(r.id, data);
        },
        delete: (r: Ref) => docs.delete(r.id),
        update: (r: Ref, data: Record<string, unknown>) => docs.set(r.id, { ...docs.get(r.id), ...data }),
      }),
    );
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  });
  let subscriber: unknown = { subscriber: { subscriptions: {}, entitlements: {} } };
  let offline = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (offline) throw Error('timeout');
    return Response.json(subscriber);
  });
  const begin = (attempt: string) =>
    reconcileBilling('org', { type: 'begin', attempt, packageId: 'standard_monthly' });
  const both = await Promise.all([begin('a'), begin('b')]);
  assert.equal(both.filter((r) => 'reserved' in r && r.reserved).length, 1);
  const owner = String(docs.get('checkout')?.attempt);
  await reconcileBilling('org', { type: 'cancel', attempt: 'other' });
  assert.ok(docs.has('checkout'));
  offline = true;
  await assert.rejects(begin('c'));
  assert.ok(docs.has('checkout'));
  offline = false;
  await reconcileBilling('org', { type: 'cancel', attempt: owner });
  assert.ok(!docs.has('checkout'));
  await begin('d');
  const send = (key: string, environment = 'PRODUCTION') =>
    webhook(
      new NextRequest('https://example.test', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          event: {
            type: 'INITIAL_PURCHASE',
            id: 'evt',
            app_user_id: 'org',
            event_timestamp_ms: 123,
            environment,
          },
        }),
      }),
    );
  subscriber = payload(paddlePrices.standard_monthly, 'standard');
  assert.equal((await send('wrong')).status, 401);
  await send('fixture', 'SANDBOX');
  assert.equal(docs.get('org')?.mailBillingStatus, 'inactive');
  assert.equal((await send('fixture')).status, 200);
  assert.equal(docs.get('org')?.mailBillingStatus, 'active');
  assert.ok(!docs.has('checkout'));
  const revision = docs.get('org')?.mailBillingRevision;
  await send('fixture');
  assert.equal(docs.get('org')?.mailBillingRevision, revision);
  const again = await begin('e');
  assert.ok('reserved' in again && !again.reserved);
});

test('purchase completion needs no offerings refresh and only SDK cancellation counts', async (t) => {
  let error: unknown;
  t.mock.method(Purchases, 'isConfigured', () => false);
  t.mock.method(Purchases, 'configure', () => ({
    purchase: async () => {
      if (error) throw error;
      return {};
    },
  }));
  const buy = () => purchaseOrgPackage({ orgId: 'org', rcPackage: {} as never });
  assert.deepEqual(await buy(), { cancelled: false });
  error = Error('cancelled network request');
  await assert.rejects(buy);
  error = { errorCode: ErrorCode.UserCancelledError };
  assert.deepEqual(await buy(), { cancelled: true });
});

test('invalid scopes and unknown domains cannot trigger global resets', async (t) => {
  process.env.REVLET_MAIL_INTERNAL_SECRET = 'test-reset';
  t.mock.method(adminDb, 'collection', () => ({
    where() {
      return this;
    },
    limit() {
      return this;
    },
    get: async () => ({ empty: true }),
  }));
  const call = (body: object) =>
    reset(
      new NextRequest('https://example.test', {
        method: 'POST',
        headers: { authorization: 'Bearer test-reset' },
        body: JSON.stringify(body),
      }),
    );
  assert.equal((await call({ domain: 'missing.example', scope: 'all' })).status, 404);
  assert.equal((await call({ orgId: 'org', scope: 'typo' })).status, 400);
  assert.equal((await call({ orgId: 'org' })).status, 400);
  assert.equal((await call({})).status, 400);
  assert.equal((await call({ global: true, orgId: 'org' })).status, 400);
});

import { POST as reserveQuota } from '../src/app/api/mail/v1/quota/route';

test('the mail route rejects unpaid and over-limit recipients even with stale overage flags', async (t) => {
  process.env.REVLET_MAIL_INTERNAL_SECRET = 'test-reset';
  const org: Record<string, unknown> = { mailServiceActive: true, mailOveragesEnabled: true };
  const collection = () => ({
    doc: () => ({ id: 'test', collection, get: async () => ({ exists: false }) }),
    where() {
      return this;
    },
    limit() {
      return this;
    },
    get: async () => ({ empty: false }),
  });
  t.mock.method(adminDb, 'collection', collection);
  t.mock.method(adminDb, 'runTransaction', async (fn: Function) =>
    fn({
      get: async () => ({ data: () => org }),
      update: (_: unknown, data: object) => Object.assign(org, data),
    }),
  );
  const send = async () => {
    const response = await reserveQuota(
      new NextRequest('https://example.test', {
        method: 'POST',
        headers: { authorization: 'Bearer test-reset' },
        body: JSON.stringify({
          orgId: 'test',
          fromEmail: 'user@example.test',
          recipients: ['r@example.test'],
        }),
      }),
    );
    return (await response.json()).allowed;
  };
  org.mailBillingStatus = 'inactive';
  assert.equal(await send(), false);
  for (const [tier, day, month] of [
    ['standard', 100, 1000],
    ['pro', 2500, 25000],
  ] as const) {
    Object.assign(org, {
      mailBillingStatus: 'active',
      mailBillingEnvironment: 'production',
      mailBillingExpiresAt: expires_date,
      mailPlanTier: tier,
      mailHourlyBuckets: { [new Date().toISOString()]: day },
      mailMonthlySent: 0,
    });
    assert.equal(await send(), false);
    org.mailHourlyBuckets = {};
    org.mailMonthlySent = month;
    assert.equal(await send(), false);
    org.mailMonthlyBucket = '2000-01';
    assert.equal(await send(), true);
    assert.equal(org.mailMonthlySent, 1);
  }
});

test('active administrative plans survive sync and webhook without a paid subscription', async t => {
  const grant = {mailBillingProvider:'admin_override',mailBillingStatus:'active',mailPlanTier:'pro'};
  const ref = {collection:()=>({doc:()=>({get:async()=>({exists:false})})}),
    get:async()=>({exists:true,data:()=>grant})};
  t.mock.method(adminDb,'collection',()=>({doc:()=>ref}));
  t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected external checkout')});
  for (const tier of ['standard','pro']) {
    grant.mailPlanTier=tier;
    const state=await reconcileBilling('test',{type:'sync'});
    assert.ok('tier' in state && state.tier===tier && state.blocked);
    assert.equal(state.monthlyLimit,tier==='pro'?25000:1000);
  }
  assert.equal((await reconcileBilling('test',{type:'event',id:'evt',timestamp:1,name:'EXPIRATION'})).ignored,'admin_override');
  assert.equal(sendingLimits({...grant,mailBillingStatus:'inactive'}).dailyLimit,0);
  assert.equal(sendingLimits({...grant,mailBillingExpiresAt:expired}).dailyLimit,0);
});

test('14-day trial survives reconcile sync and allows seamless upgrade checkout', async t => {
  const trialOrg: Record<string, unknown> = {
    mailBillingProvider: 'trial',
    mailBillingStatus: 'active',
    mailPlanTier: 'standard',
    mailBillingExpiresAt: '2099-01-01T00:00:00Z',
    mailDailyLimit: 100,
    mailMonthlyLimit: 1000,
    mailBillingRevision: 1,
  };
  const lockData: Record<string, unknown> = {};
  const lockRef = {
    get: async () => ({ exists: 'attempt' in lockData, data: () => ('attempt' in lockData ? lockData : undefined) }),
  };
  const orgRef = {
    collection: (name: string) => (name === 'billingPrivate' ? { doc: () => lockRef } : { doc: () => ({ get: async () => ({ exists: false }) }) }),
    get: async () => ({
      exists: true,
      data: () => trialOrg,
      get: (key: string) => trialOrg[key],
    }),
  };
  t.mock.method(adminDb, 'collection', () => ({ doc: () => orgRef }));
  t.mock.method(adminDb, 'runTransaction', (work: Function) =>
    work({
      get: async (r: any) => r.get(),
      create: (r: any, data: any) => Object.assign(lockData, data),
      delete: (r: any) => { for (const k in lockData) delete lockData[k]; },
      update: (r: any, data: any) => Object.assign(trialOrg, data),
    }),
  );
  // RevenueCat returns empty subscriber (no paid purchase yet)
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ subscriber: { subscriptions: {}, entitlements: {} } }),
  );

  // Sync preserves trial
  const syncState = await reconcileBilling('trial-org', { type: 'sync' });
  assert.ok('status' in syncState && syncState.status === 'trial');
  assert.equal(syncState.tier, 'standard');
  assert.equal(syncState.dailyLimit, 100);
  assert.equal(syncState.monthlyLimit, 1000);
  assert.equal(syncState.blocked, false);
  assert.equal(trialOrg.mailBillingProvider, 'trial');
  assert.equal(trialOrg.mailPlanTier, 'standard');

  // Begin checkout succeeds (reserved: true, not blocked)
  const beginState = await reconcileBilling('trial-org', { type: 'begin', attempt: '11111111-2222-3333-4444-555555555555', packageId: 'standard_monthly' });
  assert.ok('reserved' in beginState && beginState.reserved);
  assert.equal(beginState.status, 'trial');
  assert.equal(lockData.attempt, '11111111-2222-3333-4444-555555555555');

  // Cancel checkout releases lock
  await reconcileBilling('trial-org', { type: 'cancel', attempt: '11111111-2222-3333-4444-555555555555' });
  assert.equal(Object.keys(lockData).length, 0);
});
