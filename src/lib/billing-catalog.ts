import { REVENUECAT_PRODUCTS, REVLET_MAIL_PLANS } from './revenuecat-plans';

export const paddlePrices = {
  standard_monthly: 'pri_01ma18xey1dye37cjb9qxty00t',
  standard_annual: 'pri_01ma18ymp158680cw2h6y6g5mt',
  pro_monthly: 'pri_01m96qt597qh6x6pkjfpb3nfzs',
  pro_annual: 'pri_01m96qtjv4b3bschvkhxcty4jt',
} as const;
export type PlanPackage = keyof typeof paddlePrices;
export function knownPackage(id: unknown): id is PlanPackage {
  return typeof id === 'string' && Object.hasOwn(paddlePrices, id);
}
export function productFor(id: PlanPackage, sandbox: boolean): string {
  return sandbox ? REVENUECAT_PRODUCTS[id] : paddlePrices[id];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid subscriber record');
  return value as Record<string, unknown>;
}
function timestamp(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    throw Error('Invalid subscription expiry');
  return Date.parse(value);
}
export function subscriptionState(payload: unknown, sandbox: boolean, now = Date.now()) {
  const subscriber = record(record(payload).subscriber);
  const subscriptions = record(subscriber.subscriptions);
  const grants = record(subscriber.entitlements);
  const active = new Map<string, number>();
  for (const [id, raw] of Object.entries(subscriptions)) {
    const sub = record(raw);
    if (typeof sub.is_sandbox !== 'boolean') throw Error('Missing store environment');
    if (sub.is_sandbox !== sandbox || sub.refunded_at) continue;
    const until = Math.max(
      timestamp(sub.expires_date),
      sub.grace_period_expires_date ? timestamp(sub.grace_period_expires_date) : 0,
    );
    if (until > now) active.set(id, until);
  }
  for (const tier of ['pro', 'standard'] as const) {
    if (!Object.hasOwn(grants, tier)) continue;
    const grant = record(grants[tier]);
    const product = grant.product_identifier;
    if (typeof product !== 'string' || !active.has(product)) continue;
    const key = (Object.keys(paddlePrices) as PlanPackage[]).find(
      (k) => k.startsWith(tier + '_') && productFor(k, sandbox) === product,
    );
    const sub = record(subscriptions[product]);
    if (!key || sub.store !== (sandbox ? 'test_store' : 'paddle')) continue;
    const until = Math.min(
      active.get(product)!,
      Math.max(
        timestamp(grant.expires_date),
        grant.grace_period_expires_date ? timestamp(grant.grace_period_expires_date) : 0,
      ),
    );
    if (until <= now) continue;
    const plan = REVLET_MAIL_PLANS[tier];
    return {
      tier,
      packageId: key,
      product,
      expires: new Date(until).toISOString(),
      dailyLimit: plan.dailyLimit,
      monthlyLimit: plan.monthlyLimit,
      blocked: true,
      status: sub.billing_issues_detected_at
        ? 'billing_issue'
        : sub.unsubscribe_detected_at
          ? 'canceling'
          : 'active',
    };
  }
  return {
    tier: null,
    packageId: null,
    product: null,
    expires: null,
    dailyLimit: 0,
    monthlyLimit: 0,
    blocked: active.size > 0,
    status: 'inactive',
  };
}
