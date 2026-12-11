import { resolvePlanFromEntitlements } from './revenuecat-plans';

type JsonObject = Record<string, unknown>;
type Environment = 'production' | 'sandbox';

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

export function billingEnvironment(): Environment {
  return process.env.NEXT_PUBLIC_REVENUECAT_API_KEY?.trim().startsWith('test_') ? 'sandbox' : 'production';
}

export function parseRevenueCatSubscriber(data: unknown, environment: Environment, requestedAt: number) {
  const response = object(data);
  const subscriber = object(response?.subscriber);
  const entitlements = object(subscriber?.entitlements);
  if (!entitlements) throw new Error('RevenueCat response omitted entitlements.');

  const providerTime = response?.request_date_ms;
  const observedAt = typeof providerTime === 'number' && Number.isSafeInteger(providerTime) &&
    providerTime > 0 && providerTime <= Date.now() + 300_000 ? providerTime : requestedAt;
  const sandbox = environment === 'sandbox';
  for (const [id, value] of Object.entries(entitlements)) {
    if (resolvePlanFromEntitlements([id]).tier === 'free') continue;
    const entitlement = object(value);
    const productId = entitlement?.product_identifier;
    const expiresAt = entitlement?.expires_date;
    if (typeof productId !== 'string' || !productId ||
        (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))))) {
      throw new Error('RevenueCat returned an invalid paid entitlement.');
    }

    const subscription = object(object(subscriber?.subscriptions)?.[productId]);
    if (expiresAt === null) {
      const purchases = object(subscriber?.non_subscriptions)?.[productId];
      if (!Array.isArray(purchases) || !purchases.some(value => {
        const purchase = object(value);
        return purchase?.is_sandbox === sandbox && !purchase.refunded_at;
      })) continue;
      return { plan: resolvePlanFromEntitlements([id]), productId, expiresAt, observedAt, environment, status: 'active' as const };
    }

    const grace = subscription?.grace_period_expires_date;
    const effectiveExpiry = typeof grace === 'string' && Date.parse(grace) > Date.parse(expiresAt) ? grace : expiresAt;
    if (subscription?.is_sandbox !== sandbox || subscription.refunded_at || Date.parse(effectiveExpiry) <= requestedAt) continue;
    const status = subscription.billing_issues_detected_at ? 'billing_issue'
      : subscription.unsubscribe_detected_at ? 'canceling' : 'active';
    return { plan: resolvePlanFromEntitlements([id]), productId, expiresAt: effectiveExpiry, observedAt, environment, status };
  }

  return { plan: resolvePlanFromEntitlements([]), productId: null, expiresAt: null, observedAt, environment, status: 'free' as const };
}

export async function fetchRevenueCatSubscriber(orgId: string, secret: string) {
  const requestedAt = Date.now();
  const environment = billingEnvironment();
  const response = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(orgId)}`, {
    headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`RevenueCat verification returned HTTP ${response.status}.`);
  return parseRevenueCatSubscriber(await response.json(), environment, requestedAt);
}

export function revenueCatBillingFields(snapshot: Awaited<ReturnType<typeof fetchRevenueCatSubscriber>>, org: JsonObject) {
  const { plan } = snapshot;
  return {
    mailPlanTier: plan.tier,
    mailDailyLimit: plan.dailyLimit,
    mailMonthlyLimit: plan.monthlyLimit,
    mailOveragesEnabled: plan.overagesEnabled && !(org.mailPlanTier === 'pro' && org.mailOveragesEnabled === false),
    mailBillingProvider: 'revenuecat',
    mailBillingEnvironment: snapshot.environment,
    mailBillingStatus: snapshot.status,
    mailBillingProductId: snapshot.productId,
    mailBillingExpiresAt: snapshot.expiresAt,
    mailBillingObservedAtMs: snapshot.observedAt,
    mailBillingUpdatedAt: new Date().toISOString(),
  };
}
