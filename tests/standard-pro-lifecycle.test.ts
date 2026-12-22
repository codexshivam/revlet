import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVLET_MAIL_PLANS,
  resolveOrgPlanTier,
  hasMailAccess,
  sendingLimits,
} from '../src/lib/revenuecat-plans';
import { subscriptionState } from '../src/lib/billing-catalog';

test('Standard & Pro capability boundaries', () => {
  const standard = REVLET_MAIL_PLANS.standard;
  const pro = REVLET_MAIL_PLANS.pro;

  assert.equal(standard.monthlyLimit, 1_000);
  assert.equal(standard.dailyLimit, 100);
  assert.equal(standard.overagePer1kUsd, null);
  assert.equal(standard.monthlyPriceUsd, 4.99);
  assert.equal(standard.annualPriceUsd, 49.9);
  assert.equal(standard.monthlyPriceInr, 400);
  assert.equal(standard.annualPriceInr, 4000);

  assert.equal(pro.monthlyLimit, 25_000);
  assert.equal(pro.dailyLimit, 2_500);
  assert.equal(pro.overagePer1kUsd, null);
  assert.equal(pro.monthlyPriceUsd, 44.99);
  assert.equal(pro.annualPriceUsd, 449.9);
  assert.equal(pro.monthlyPriceInr, 3500);
  assert.equal(pro.annualPriceInr, 35000);
});

test('Subscription lifecycle: Active, Canceling, Billing Issue, Expired, and Admin Override', () => {
  const now = Date.now();
  const future = new Date(now + 86400000).toISOString();
  const past = new Date(now - 86400000).toISOString();

  // Active Standard
  const activeStandard = {
    mailPlanTier: 'standard',
    mailBillingStatus: 'active',
    mailBillingEnvironment: 'production',
    mailBillingExpiresAt: future,
  };
  assert.equal(hasMailAccess(activeStandard, now), true);
  assert.equal(resolveOrgPlanTier(activeStandard), 'standard');
  assert.deepEqual(sendingLimits(activeStandard), { dailyLimit: 100, monthlyLimit: 1000 });

  // Active Pro
  const activePro = {
    mailPlanTier: 'pro',
    mailBillingStatus: 'active',
    mailBillingEnvironment: 'production',
    mailBillingExpiresAt: future,
  };
  assert.equal(hasMailAccess(activePro, now), true);
  assert.equal(resolveOrgPlanTier(activePro), 'pro');
  assert.deepEqual(sendingLimits(activePro), { dailyLimit: 2500, monthlyLimit: 25000 });

  // Canceling Pro (still active until expiresAt)
  const cancelingPro = {
    mailPlanTier: 'pro',
    mailBillingStatus: 'canceling',
    mailBillingEnvironment: 'production',
    mailBillingExpiresAt: future,
  };
  assert.equal(hasMailAccess(cancelingPro, now), true);
  assert.equal(resolveOrgPlanTier(cancelingPro), 'pro');

  // Billing Issue (grace period allows active service until grace expiration)
  const billingIssue = {
    mailPlanTier: 'pro',
    mailBillingStatus: 'billing_issue',
    mailBillingEnvironment: 'production',
    mailBillingExpiresAt: future,
  };
  assert.equal(hasMailAccess(billingIssue, now), true);

  // Expired: hard stop on sending, returns 0 limits and defaults to standard
  const expired = {
    mailPlanTier: 'pro',
    mailBillingStatus: 'active',
    mailBillingEnvironment: 'production',
    mailBillingExpiresAt: past,
  };
  assert.equal(hasMailAccess(expired, now), false);
  assert.deepEqual(sendingLimits(expired), { dailyLimit: 0, monthlyLimit: 0 });
  assert.equal(resolveOrgPlanTier(expired), 'standard');

  // Admin Override
  const adminOverride = {
    mailPlanTier: 'pro',
    mailBillingProvider: 'admin_override',
    mailBillingStatus: 'active',
    mailBillingExpiresAt: null,
  };
  assert.equal(hasMailAccess(adminOverride, now), true);
  assert.equal(resolveOrgPlanTier(adminOverride), 'pro');
  assert.deepEqual(sendingLimits(adminOverride), { dailyLimit: 2500, monthlyLimit: 25000 });

  // 14-Day Standard Trial
  const activeTrial = {
    mailPlanTier: 'standard',
    mailBillingProvider: 'trial',
    mailBillingStatus: 'active',
    mailBillingExpiresAt: new Date(now + 14 * 86400000).toISOString(),
  };
  assert.equal(hasMailAccess(activeTrial, now), true);
  assert.equal(resolveOrgPlanTier(activeTrial), 'standard');
  assert.deepEqual(sendingLimits(activeTrial), { dailyLimit: 100, monthlyLimit: 1000 });

  // Expired 14-Day Standard Trial
  const expiredTrial = {
    mailPlanTier: 'standard',
    mailBillingProvider: 'trial',
    mailBillingStatus: 'active',
    mailBillingExpiresAt: past,
  };
  assert.equal(hasMailAccess(expiredTrial, now), false);
  assert.deepEqual(sendingLimits(expiredTrial), { dailyLimit: 0, monthlyLimit: 0 });
});

test('Downgrade from Pro to Standard: Safe feature defaults without data deletion', () => {
  const now = Date.now();
  const future = new Date(now + 86400000).toISOString();

  // After subscription update to standard, org retains existing records (quarantine, legal holds, audit)
  const downgradedOrg = {
    mailPlanTier: 'standard',
    mailBillingStatus: 'active',
    mailBillingEnvironment: 'production',
    mailBillingExpiresAt: future,
  };

  assert.equal(resolveOrgPlanTier(downgradedOrg), 'standard');
  const limits = sendingLimits(downgradedOrg);
  assert.equal(limits.monthlyLimit, 1000);
  assert.equal(limits.dailyLimit, 100);
});
