export const MAX_MAILBOXES_PER_ORG = 1_000;

export type RevletMailPlanTier = 'free' | 'pro';
export type RevletBillingInterval = 'monthly' | 'annual';

export const REVENUECAT_ENTITLEMENTS = {
  pro: 'pro',
} as const;

export const REVENUECAT_PACKAGES = {
  pro_monthly: 'pro_monthly',
  pro_annual: 'pro_annual',
} as const;

export const REVENUECAT_PRODUCTS = {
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
  free: {
    tier: 'free',
    name: 'Free',
    tagline: 'Professional business email on your own domain—free for your entire team.',
    monthlyPriceUsd: 0,
    annualPriceUsd: 0,
    annualMonthlyEquivalentUsd: 0,
    monthlyPriceInr: 0,
    annualPriceInr: 0,
    annualSavingsPct: 0,
    monthlyLimit: 1_000,
    dailyLimit: 100,
    overagePer1kUsd: null,
    slaLabel: 'Standard Support',
    mailboxLimitLabel: '1,000',
    features: [
      '1,000 monthly email sends',
      'Up to 25 email aliases per user',
      'Up to 1,000 mailboxes per workspace',
      'Unlimited group emails & shared inboxes',
      'Full IMAP & POP support',
    ],
    excludedFeatures: [
      'Sending stops at the included quota',
      'Legal & compliance tools not included',
      'Priority support not included',
    ],
  },
  pro: {
    tier: 'pro',
    name: 'Paid',
    tagline: 'Built for growing teams that send at scale and need compliance, security logs, and priority support.',
    monthlyPriceUsd: 29,
    annualPriceUsd: 290,
    annualMonthlyEquivalentUsd: 24.17,
    monthlyPriceInr: 2_700,
    annualPriceInr: 27_000,
    annualSavingsPct: 17,
    monthlyLimit: 25_000,
    dailyLimit: 2_500,
    overagePer1kUsd: 0.2,
    slaLabel: 'Priority Support',
    mailboxLimitLabel: '1,000',
    badge: 'Recommended',
    features: [
      '25,000 monthly email sends',
      'Sends above the included quota are tracked separately',
      'Unlimited email aliases per user',
      'Up to 1,000 mailboxes per workspace',
      'Group emails and shared inboxes',
      'Full IMAP & POP support',
      'Legal & compliance tools included',
      'Priority support',
    ],
  },
};

export interface CapabilityMatrixRow {
  label: string;
  free: string;
  paid: string;
}

export const MAIL_CAPABILITY_MATRIX: CapabilityMatrixRow[] = [
  { label: 'Monthly sends', free: '1,000', paid: '25,000' },
  { label: 'Sending above included quota', free: 'Unavailable', paid: 'Available when enabled' },
  { label: 'Max aliases / user', free: '25', paid: 'Unlimited' },
  { label: 'Legal & compliance', free: 'No', paid: 'Yes' },
  { label: 'Priority support', free: 'No', paid: 'Yes' },
  { label: 'Group emails', free: 'Unlimited', paid: 'Unlimited' },
  { label: 'Shared inboxes', free: 'Unlimited', paid: 'Unlimited' },
  { label: 'IMAP & POP', free: 'Yes', paid: 'Yes' },
  { label: 'Mailboxes per workspace', free: '1,000', paid: '1,000' },
];

export function resolvePlanFromEntitlements(activeEntitlementIds: Iterable<string>): {
  tier: RevletMailPlanTier;
  dailyLimit: number;
  monthlyLimit: number;
  overagesEnabled: boolean;
  slaLabel: string;
} {
  const normalized = new Set<string>();
  for (const id of activeEntitlementIds) {
    normalized.add(String(id || '').trim().toLowerCase());
  }

  const tier: RevletMailPlanTier =
    normalized.has(REVENUECAT_ENTITLEMENTS.pro) ||
    normalized.has('paid') ||
    normalized.has('max')
      ? 'pro'
      : 'free';

  const spec = REVLET_MAIL_PLANS[tier];
  return {
    tier,
    dailyLimit: spec.dailyLimit,
    monthlyLimit: spec.monthlyLimit,
    overagesEnabled: spec.overagePer1kUsd !== null,
    slaLabel: spec.slaLabel,
  };
}

export function resolvePlanFromLimits(monthlyLimit?: number | null): RevletMailPlanTier {
  const limit = Number(monthlyLimit ?? 1000);
  if (limit >= REVLET_MAIL_PLANS.pro.monthlyLimit) return 'pro';
  return 'free';
}

export function resolveOrgPlanTier(orgData?: {
  mailPlanTier?: unknown;
  mailMonthlyLimit?: unknown;
} | null): RevletMailPlanTier {
  const tier = String(orgData?.mailPlanTier || '').trim().toLowerCase();
  if (tier === 'free' || tier === 'pro') return tier;
  return resolvePlanFromLimits(
    typeof orgData?.mailMonthlyLimit === 'number' ? orgData.mailMonthlyLimit : null
  );
}
