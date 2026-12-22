export type RevletMailPlanTier = 'standard' | 'pro';
export type RevletBillingInterval = 'monthly' | 'annual';

export const REVENUECAT_ENTITLEMENTS = {
  standard: 'standard',
  pro: 'pro',
} as const;

export const REVENUECAT_PACKAGES = {
  standard_monthly: 'standard_monthly',
  standard_annual: 'standard_annual',
  pro_monthly: 'pro_monthly',
  pro_annual: 'pro_annual',
} as const;

export const REVENUECAT_PRODUCTS = {
  standard_monthly: 'revlet_mail_standard_monthly',
  standard_annual: 'revlet_mail_standard_annual',
  pro_monthly: 'revlet_mail_pro_monthly',
  pro_annual: 'revlet_mail_pro_annual',
} as const;

export interface RevletMailPlanSpec {
  tier: RevletMailPlanTier;
  name: string;
  tagline: string;
  monthlyPriceUsd: number;
  annualPriceUsd: number;
  annualMonthlyEquivalentUsd: number;
  monthlyPriceInr: number;
  annualPriceInr: number;
  annualSavingsPct: number;
  monthlyLimit: number;
  dailyLimit: number;
  overagePer1kUsd: number | null;
  slaLabel: string;
  mailboxLimitLabel: string;
  badge?: string;
  features: string[];
  excludedFeatures?: string[];
}

export const REVLET_MAIL_PLANS: Record<RevletMailPlanTier, RevletMailPlanSpec> = {
  standard: {
    tier: 'standard',
    name: 'Standard',
    tagline: 'Professional business email on your own domain for your entire team.',
    monthlyPriceUsd: 4.99,
    annualPriceUsd: 49.9,
    annualMonthlyEquivalentUsd: 4.16,
    monthlyPriceInr: 400,
    annualPriceInr: 4_000,
    annualSavingsPct: 17,
    monthlyLimit: 1_000,
    dailyLimit: 100,
    overagePer1kUsd: null,
    slaLabel: 'Standard Support',
    mailboxLimitLabel: 'Unlimited',
    features: [
      '1,000 monthly email sends',
      'Up to 100 recipients per rolling 24 hours',
      'Up to 25 email aliases per user',
      'Unlimited users per organization',
      'Unlimited group emails & shared inboxes',
      'Full IMAP & POP support',
    ],
    excludedFeatures: [
      'No overage billing (hard stop at 1,000/mo)',
      'Legal & compliance tools not included',
      'Priority support not included',
    ],
  },
  pro: {
    tier: 'pro',
    name: 'Pro',
    tagline:
      'Built for growing teams that send at scale and need compliance, security logs, and priority support.',
    monthlyPriceUsd: 44.99,
    annualPriceUsd: 449.9,
    annualMonthlyEquivalentUsd: 37.49,
    monthlyPriceInr: 3_500,
    annualPriceInr: 35_000,
    annualSavingsPct: 17,
    monthlyLimit: 25_000,
    dailyLimit: 2_500,
    overagePer1kUsd: null,
    slaLabel: 'Priority Support',
    mailboxLimitLabel: 'Unlimited',
    badge: 'Recommended',
    features: [
      '25,000 monthly email sends',
      'Up to 2,500 recipients per rolling 24 hours',
      'Unlimited email aliases per user',
      'Unlimited users, group emails & shared inboxes',
      'Full IMAP & POP support',
      'Legal & compliance tools included',
      'Priority support',
    ],
  },
};

export interface CapabilityMatrixRow {
  label: string;
  standard: string;
  pro: string;
}

export const MAIL_CAPABILITY_MATRIX: CapabilityMatrixRow[] = [
  { label: 'Monthly sends', standard: '1,000', pro: '25,000' },
  { label: 'Overage billing', standard: 'Not available', pro: 'Not available' },
  { label: 'Max aliases / user', standard: '25', pro: 'Unlimited' },
  { label: 'Legal & compliance', standard: 'No', pro: 'Yes' },
  { label: 'Priority support', standard: 'No', pro: 'Yes' },
  { label: 'Group emails', standard: 'Unlimited', pro: 'Unlimited' },
  { label: 'Shared inboxes', standard: 'Unlimited', pro: 'Unlimited' },
  { label: 'IMAP & POP', standard: 'Yes', pro: 'Yes' },
  { label: 'Users per organization', standard: 'Unlimited', pro: 'Unlimited' },
];

export function resolvePlanFromEntitlements(ids: Iterable<string>) {
  const grants = new Set(ids);
  const tier = grants.has('pro') ? 'pro' : grants.has('standard') ? 'standard' : null;
  const spec = tier ? REVLET_MAIL_PLANS[tier] : null;
  return {
    tier,
    dailyLimit: spec?.dailyLimit ?? 0,
    monthlyLimit: spec?.monthlyLimit ?? 0,
    slaLabel: spec?.slaLabel ?? '',
    overagesEnabled: false,
  } as const;
}

export function resolvePlanFromLimits(monthlyLimit?: number | null): RevletMailPlanTier {
  const limit = Number(monthlyLimit ?? 1000);
  if (limit >= REVLET_MAIL_PLANS.pro.monthlyLimit) return 'pro';
  return 'standard';
}

type BillingOrg = {
  mailBillingStatus?: unknown;
  mailBillingExpiresAt?: unknown;
  mailBillingEnvironment?: unknown;
  mailBillingProvider?: unknown;
  mailPlanTier?: unknown;
  mailMonthlyLimit?: unknown;
  mailDailyLimit?: unknown;
};
export function hasMailAccess(org: BillingOrg, now = Date.now()) {
  if (org.mailBillingProvider === 'admin_override') {
    return org.mailBillingStatus === 'active' &&
      (org.mailPlanTier === 'standard' || org.mailPlanTier === 'pro') &&
      (org.mailBillingExpiresAt == null ||
        (typeof org.mailBillingExpiresAt === 'string' && Date.parse(org.mailBillingExpiresAt) > now));
  }
  if (org.mailBillingProvider === 'trial') {
    return (
      org.mailBillingStatus === 'active' &&
      (org.mailPlanTier === 'standard' || org.mailPlanTier === 'pro') &&
      typeof org.mailBillingExpiresAt === 'string' &&
      Date.parse(org.mailBillingExpiresAt) > now
    );
  }
  if (!org.mailBillingProvider && !org.mailBillingStatus) return true;
  return (
    (org.mailPlanTier === 'standard' || org.mailPlanTier === 'pro') &&
    ['active', 'canceling', 'billing_issue'].includes(String(org.mailBillingStatus)) &&
    (org.mailBillingEnvironment === 'production' ||
      (process.env.NODE_ENV !== 'production' && org.mailBillingEnvironment === 'sandbox')) &&
    typeof org.mailBillingExpiresAt === 'string' &&
    Date.parse(org.mailBillingExpiresAt) > now
  );
}

export function isTrialActive(org: BillingOrg, now = Date.now()) {
  return (
    org.mailBillingProvider === 'trial' &&
    org.mailBillingStatus === 'active' &&
    typeof org.mailBillingExpiresAt === 'string' &&
    Date.parse(org.mailBillingExpiresAt) > now
  );
}
export function resolveOrgPlanTier(org?: BillingOrg | null): RevletMailPlanTier {
  if (!org || !hasMailAccess(org)) return 'standard';
  if (org.mailPlanTier === 'pro') return 'pro';
  if (org.mailPlanTier || org.mailBillingStatus) return 'standard';
  return resolvePlanFromLimits(typeof org.mailMonthlyLimit === 'number' ? org.mailMonthlyLimit : null);
}

export function sendingLimits(org: BillingOrg) {
  if (!hasMailAccess(org)) return { dailyLimit: 0, monthlyLimit: 0 };
  const plan = REVLET_MAIL_PLANS[resolveOrgPlanTier(org)];
  function cap(value: unknown, max: number) {
    return typeof value === 'number' && Number.isSafeInteger(value) ? Math.max(0, Math.min(max, value)) : max;
  }
  return {
    dailyLimit: cap(org.mailDailyLimit, plan.dailyLimit),
    monthlyLimit: cap(org.mailMonthlyLimit, plan.monthlyLimit),
  };
}
