export type RevletMailPlanTier = 'free' | 'pro' | 'max';
export type RevletBillingInterval = 'monthly' | 'annual';

export const REVENUECAT_ENTITLEMENTS = {
  pro: 'pro',
  max: 'max',
} as const;

export const REVENUECAT_PACKAGES = {
  pro_monthly: 'pro_monthly',
  pro_annual: 'pro_annual',
  max_monthly: 'max_monthly',
  max_annual: 'max_annual',
} as const;

export const REVENUECAT_PRODUCTS = {
  pro_monthly: 'revlet_mail_pro_monthly',
  pro_annual: 'revlet_mail_pro_annual',
  max_monthly: 'revlet_mail_max_monthly',
  max_annual: 'revlet_mail_max_annual',
} as const;

export interface RevletMailPlanSpec {
  tier: RevletMailPlanTier;
  name: string;
  tagline: string;
  monthlyPriceUsd: number;
  annualPriceUsd: number;
  annualMonthlyEquivalentUsd: number;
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
    name: 'Free Forever',
    tagline: 'Launch custom-domain business email with zero base cost.',
    monthlyPriceUsd: 0,
    annualPriceUsd: 0,
    annualMonthlyEquivalentUsd: 0,
    annualSavingsPct: 0,
    monthlyLimit: 1_000,
    dailyLimit: 100,
    overagePer1kUsd: null,
    slaLabel: 'Community Support',
    mailboxLimitLabel: 'Unlimited',
    features: [
      'Send 1,000 emails per month (100/day)',
      'Unlimited email accounts & aliases',
      'Shared mailboxes with no password sharing',
      'Unlimited group mailboxes',
      'Unlimited incoming emails ($0.00 cost)',
    ],
    excludedFeatures: [
      'Email overages not available',
      'Bulk email sending not included',
    ],
  },
  pro: {
    tier: 'pro',
    name: 'Pro',
    tagline: 'Start scaling with increased sending limits and 24h SLA.',
    monthlyPriceUsd: 14.99,
    annualPriceUsd: 149.99,
    annualMonthlyEquivalentUsd: 12.5,
    annualSavingsPct: 17,
    monthlyLimit: 25_000,
    dailyLimit: 2_500,
    overagePer1kUsd: 0.2,
    slaLabel: '24h SLA Ticket Desk',
    mailboxLimitLabel: 'Unlimited',
    features: [
      'Send 25,000 emails per month (2,500/day)',
      'Email overages at $0.20 per 1,000 extra emails',
      'Unlimited custom domain mailboxes',
      'Bulk email sending included',
      'Everything in Free Forever',
      '24h SLA Technical Ticket Desk',
    ],
  },
  max: {
    tier: 'max',
    name: 'Max',
    tagline: 'Scale your organization with enterprise cloud infrastructure.',
    monthlyPriceUsd: 34.99,
    annualPriceUsd: 349.99,
    annualMonthlyEquivalentUsd: 29.17,
    annualSavingsPct: 17,
    monthlyLimit: 100_000,
    dailyLimit: 10_000,
    overagePer1kUsd: 0.2,
    slaLabel: '4h Priority SLA',
    mailboxLimitLabel: 'Unlimited Org-wide',
    badge: 'Recommended',
    features: [
      'Send 100,000 emails per month (10,000/day)',
      'Email overages at $0.20 per 1,000 extra emails',
      'Unlimited organization-wide custom mailboxes',
      'Automations ready with compliance features',
      '4h SLA Priority Escalation Desk',
    ],
  },
};

export interface CapabilityMatrixRow {
  label: string;
  free: string;
  pro: string;
  max: string;
}

export const MAIL_CAPABILITY_MATRIX: CapabilityMatrixRow[] = [
  { label: 'Send per month', free: '1,000', pro: '25,000 / month', max: '100,000 / month' },
  { label: 'Send per day (24h)', free: '100', pro: '2,500 / 24h', max: '10,000 / 24h' },
  { label: 'Incoming emails', free: 'Unlimited', pro: 'Unlimited ($0.00)', max: 'Unlimited ($0.00)' },
  { label: 'Email overages', free: 'Not allowed', pro: '$0.20 per 1,000', max: '$0.20 per 1,000' },
  { label: 'Custom domain mailboxes', free: 'Unlimited', pro: 'Unlimited', max: 'Unlimited org-wide' },
  { label: 'Shared team inboxes', free: 'Unlimited', pro: 'Unlimited', max: 'Unlimited' },
  { label: 'Send bulk emails', free: 'Not allowed', pro: 'Included', max: 'Included' },
  { label: 'Legal & compliance tools', free: 'Included', pro: 'Included', max: 'Included + Automations' },
  { label: 'Support & response SLA', free: 'Community forum', pro: '24h SLA Ticket Desk', max: '4h Priority SLA' },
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

  const tier: RevletMailPlanTier = normalized.has(REVENUECAT_ENTITLEMENTS.max)
    ? 'max'
    : normalized.has(REVENUECAT_ENTITLEMENTS.pro)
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
  if (limit >= REVLET_MAIL_PLANS.max.monthlyLimit) return 'max';
  if (limit >= REVLET_MAIL_PLANS.pro.monthlyLimit) return 'pro';
  return 'free';
}
