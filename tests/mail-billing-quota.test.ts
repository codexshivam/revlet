import assert from 'node:assert/strict';
import test from 'node:test';
import { readMailQuota, reconcileMailQuota } from '../src/lib/mail-quota-window';
import { parseRevenueCatSubscriber, revenueCatBillingFields } from '../src/lib/revenuecat-subscriber';

const now = new Date('2026-12-01T04:20:00Z');

test('reconciliation preserves current-month usage and seeds legacy daily counts before reserving', () => {
  const org = {
    mailDailyBucket: '2026-12-01', mailDailySent: 60, mailHourlyBuckets: {},
    mailMonthlyBucket: '2026-12', mailMonthlySent: 840, mailMonthlyOverageSent: 100,
  };
  const { update, rolledMonth } = reconcileMailQuota(org, now, true);
  assert.equal(rolledMonth, false);
  assert.equal(update.mailMonthlySent, undefined);
  assert.equal(update.mailMonthlyOverageSent, undefined);
  assert.deepEqual(update.mailHourlyBuckets, { '2026-12-01T00': 60 });
  assert.equal(readMailQuota({ ...org, ...update }, now).monthly, 840);
  assert.equal(readMailQuota({ ...org, ...update }, now).daily, 60);
});

test('UTC calendar rollover keeps valid hourly sends and discards expired or future hours', () => {
  const org = {
    mailPlanTier: 'free', mailMonthlyLimit: 25_000,
    mailMonthlyBucket: '2026-11', mailMonthlySent: 900, mailMonthlyOverageSent: 50,
    mailHourlyBuckets: { '2026-11-29T23': 8, '2026-11-30T23': 6, '2026-12-02T00': 100 },
  };
  const quota = readMailQuota(org, now);
  assert.equal(quota.rolledMonth, true);
  assert.equal(quota.daily, 6);
  assert.equal(quota.monthly, 0);
  assert.equal(quota.monthlyOverage, 0);
  assert.equal(quota.overagesEnabled, false);
  assert.deepEqual(reconcileMailQuota(org, now, false).update, {
    mailMonthlyBucket: '2026-12', mailMonthlySent: 0, mailMonthlyOverageSent: 0,
  });
});

test('hourly buckets do not expire early when the rolling cutoff is within the hour', () => {
  const org = { mailHourlyBuckets: { '2026-11-30T04': 12 } };
  assert.equal(readMailQuota(org, now).daily, 12);
  assert.equal(readMailQuota(org, new Date('2026-12-01T05:00:00Z')).daily, 0);
});

test('verified billing distinguishes environment, grace periods, malformed responses and empty entitlements', () => {
  const customer = {
    request_date_ms: now.getTime(),
    subscriber: {
      entitlements: { paid: { product_identifier: 'monthly', expires_date: '2026-11-30T00:00:00Z' } },
      subscriptions: { monthly: { is_sandbox: true, grace_period_expires_date: '2026-12-05T00:00:00Z' } },
    },
  };
  assert.equal(parseRevenueCatSubscriber(customer, 'production', now.getTime()).plan.tier, 'free');
  const verified = parseRevenueCatSubscriber(customer, 'sandbox', now.getTime());
  assert.equal(verified.plan.tier, 'pro');
  assert.equal(verified.productId, 'monthly');
  assert.equal(verified.expiresAt, '2026-12-05T00:00:00Z');
  assert.equal(revenueCatBillingFields(verified, { mailPlanTier: 'pro', mailOveragesEnabled: false }).mailOveragesEnabled, false);
  assert.throws(() => parseRevenueCatSubscriber({ subscriber: {} }, 'production', now.getTime()), /omitted entitlements/);
  assert.equal(parseRevenueCatSubscriber({ subscriber: { entitlements: {} } }, 'production', now.getTime()).plan.tier, 'free');
});
