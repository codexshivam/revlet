'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Mail,
  Minus,
  Plus,
  Sparkles,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  REVLET_MAIL_PLANS,
  type RevletBillingInterval,
  type RevletMailPlanTier,
} from '@/lib/revenuecat-plans';

interface EmailBillingPanelProps {
  orgId: string;
  orgName: string;
  dailySent: number;
  dailyLimit: number;
  monthlySent: number;
  monthlyLimit: number;
  usage: { releases: { at: number; count: number }[]; usageMonth: string; planExpiry: string | null; isTrial?: boolean } | null;
  assignedTier: RevletMailPlanTier | null;
  canManage: boolean;
  onPlanSynced?: (limits: {
    dailyLimit: number;
    monthlyLimit: number;
    tier: RevletMailPlanTier | null;
  }) => void;
}

type State = {
  status: string;
  expires: string | null;
  tier: RevletMailPlanTier | null;
  dailyLimit: number;
  monthlyLimit: number;
  packageId: string | null;
  legacy: boolean;
  blocked: boolean;
  reserved: boolean;
  pending: boolean;
};

export function EmailBillingPanel(props: EmailBillingPanelProps) {
  return <OrganizationBilling key={props.orgId} {...props} />;
}

function OrganizationBilling({
  orgId,
  orgName,
  dailySent: reportedDaily,
  usage,
  dailyLimit,
  monthlySent: reportedMonthly,
  monthlyLimit,
  assignedTier,
}: EmailBillingPanelProps) {
  const [interval, setInterval] = useState<RevletBillingInterval>('monthly');

  const verified: State | null = assignedTier ? {
    status: 'admin_override',
    tier: assignedTier,
    dailyLimit,
    monthlyLimit,
    packageId: null,
    expires: usage?.planExpiry ?? null,
    legacy: false,
    blocked: false,
    reserved: false,
    pending: false,
  } : usage?.isTrial ? {
    status: 'trial',
    tier: 'standard',
    dailyLimit: dailyLimit || 100,
    monthlyLimit: monthlyLimit || 1000,
    packageId: null,
    expires: usage?.planExpiry ?? null,
    legacy: false,
    blocked: false,
    reserved: false,
    pending: false,
  } : null;

  const isTrial = verified?.status === 'trial';
  const activePlan = verified?.tier ? REVLET_MAIL_PLANS[verified.tier] : null;

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 15000);
    window.addEventListener('focus', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, []);

  const expiresAt = verified?.expires ? new Date(verified.expires).getTime() : 0;
  const days = expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 86400000)) : 0;
  const status = isTrial
    ? (days <= 0 ? 'Trial ending today' : `Trial (${days}d left)`)
    : (verified?.legacy ? 'Legacy plan' : (days <= 7 && days > 0 ? `Renews in ${days}d` : 'Active'));

  const monthlySent = reportedMonthly;
  const dailySent = reportedDaily;
  const monthlyPct = Math.min(100, Math.round((monthlySent / (monthlyLimit || 1)) * 100));
  const dailyPct = Math.min(100, Math.round((dailySent / (dailyLimit || 1)) * 100));
  const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
  const nextRelease = usage?.releases?.find((r) => r.at > now);
  const minutes = nextRelease ? Math.max(1, Math.ceil((nextRelease.at - now) / 60000)) : null;

  const isNepalLocale = useMemo(() => {
    if (typeof window === 'undefined') return false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const lang = (navigator.language || '').toLowerCase();
      return tz === 'Asia/Kathmandu' || lang.endsWith('-np') || lang.startsWith('ne');
    } catch {
      return false;
    }
  }, []);

  const isIndiaLocale = useMemo(() => {
    if (typeof window === 'undefined') return false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const lang = (navigator.language || '').toLowerCase();
      return (
        tz === 'Asia/Kolkata' ||
        tz === 'Asia/Calcutta' ||
        lang.endsWith('-in')
      );
    } catch {
      return false;
    }
  }, []);

  const formatDisplayPrice = (tier: RevletMailPlanTier) => {
    const spec = REVLET_MAIL_PLANS[tier];
    if (isNepalLocale || isIndiaLocale) {
      return interval === 'annual'
        ? `${isNepalLocale ? 'NPR ' : '₹'}${spec.annualPriceInr.toLocaleString('en-IN')}`
        : `${isNepalLocale ? 'NPR ' : '₹'}${spec.monthlyPriceInr.toLocaleString('en-IN')}`;
    }
    return interval === 'annual'
      ? `$${spec.annualPriceUsd.toFixed(2)}`
      : `$${spec.monthlyPriceUsd.toFixed(2)}`;
  };

  const formatBillingSubtext = (tier: RevletMailPlanTier) => {
    if (interval !== 'annual') return 'Billed monthly';
    const spec = REVLET_MAIL_PLANS[tier];
    if (isNepalLocale || isIndiaLocale) {
      const monthlyEquivInr = Math.round(spec.annualPriceInr / 12).toLocaleString('en-IN');
      return `${isNepalLocale ? 'NPR ' : '₹'}${monthlyEquivInr}/mo equivalent · 2 months free`;
    }
    return `$${spec.annualMonthlyEquivalentUsd.toFixed(2)}/mo equivalent · 2 months free`;
  };

  const contactAdminHref = `mailto:hello@revlet.me?subject=${encodeURIComponent(
    `RevletMail Subscription Management - ${orgName}`
  )}&body=${encodeURIComponent(
    `Hi Revlet Team,\n\nI would like assistance with the email subscription for ${orgName} (Org ID: ${orgId}).\n\nThank you!`
  )}`;

  return (
    <div className="space-y-6">
      {/* 1. Active Plan & Live Quota Summary */}
      <div className="rounded-xl border border-border/80 bg-card p-5 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-headline text-base font-semibold text-foreground">
                {activePlan?.name ? (isTrial ? `${activePlan.name} (14-Day Trial)` : activePlan.name) :
                  (verified?.legacy ? 'Legacy access' : verified ? 'No active plan' : 'Plan details unavailable')}
              </h2>
              {activePlan && (
                <span className={cn(
                  'inline-flex rounded-md border px-2 py-0.5 text-[11px] font-semibold',
                  isTrial
                    ? (days <= 3 ? 'border-amber-300 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200' : 'border-primary/30 bg-primary/10 text-primary')
                    : (days <= 7 ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300')
                )}>
                  {status}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {isTrial ? (
                <>
                  Active 14-day Standard trial for{' '}
                  <span className="font-semibold text-foreground">{orgName}</span>.
                  {verified?.expires && (
                    <>
                      {' '}
                      Trial access active through{' '}
                      <span className="font-medium text-foreground">
                        {new Date(verified.expires).toLocaleDateString()}
                      </span>
                      . Choose a plan below to keep sending without interruption.
                    </>
                  )}
                </>
              ) : (
                <>
                  Email plan and sending usage for{' '}
                  <span className="font-semibold text-foreground">{orgName}</span>.
                  {verified?.expires && (
                    <>
                      {' '}
                      Access verified through{' '}
                      <span className="font-medium text-foreground">
                        {new Date(verified.expires).toLocaleDateString()}
                      </span>
                      .
                    </>
                  )}
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" asChild className="h-control-sm">
              <a href={contactAdminHref}>
                <Mail className="mr-1.5 h-3.5 w-3.5" />
                Contact administrator
              </a>
            </Button>
          </div>
        </div>

        {/* Quota Usage Bars */}
        <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-2">
          <div className="rounded-lg border border-border bg-background/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-foreground">Monthly Send Quota</span>
              <span className="font-mono font-semibold tabular-nums text-foreground">
                {monthlySent.toLocaleString()} / {monthlyLimit.toLocaleString()}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  'h-full rounded-full transition-all duration-300',
                  monthlySent > monthlyLimit ? 'bg-amber-600' : 'bg-primary',
                )}
                style={{ width: `${monthlyPct}%` }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">Resets at {nextMonth.toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})}, 12:00 AM UTC</p>
            {isTrial && (
              <p className="text-[11px] text-muted-foreground">You are on a complimentary 14-day Standard trial. Contact administrator to activate your permanent subscription.</p>
            )}
          </div>

          <div className="rounded-lg border border-border bg-background/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-foreground">Daily Send Quota</span>
              <span className="font-mono font-semibold tabular-nums text-foreground">
                {dailySent.toLocaleString()} / {dailyLimit.toLocaleString()}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-300"
                style={{ width: `${dailyPct}%` }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              {minutes ? `Resets in ${Math.floor(minutes/60)} hours ${minutes%60} minutes` : 'No sends pending reset'}
            </p>
          </div>
        </div>
      </div>

      {/* 2. Pricing Tiers & Billing Interval Toggle */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-headline text-sm font-bold tracking-tight text-foreground">
              Pricing Plans
            </h3>
          </div>

          <div
            role="group"
            aria-label="Billing interval"
            className="inline-flex items-center rounded-lg border border-border bg-muted p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => setInterval('monthly')}
              className={cn(
                'rounded-md px-3 py-1.5 font-semibold transition-all',
                interval === 'monthly'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => setInterval('annual')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold transition-all',
                interval === 'annual'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span>Annual</span>
              <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">
                Save 17%
              </span>
            </button>
          </div>
        </div>

        <aside className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div>
            <strong>Enterprise</strong>
            <p className="text-sm text-muted-foreground">
              {isNepalLocale ? (interval === 'annual' ? 'NPR 125,000' : 'NPR 12,500')
                : isIndiaLocale ? (interval === 'annual' ? '₹125,000' : '₹12,500')
                : interval === 'annual' ? '$1,499.90' : '$149.99'} per organization per {interval === 'annual' ? 'year' : 'month'}
            </p>
          </div>
          <a className="text-sm font-semibold underline" href="mailto:hello@revlet.me?subject=RevletMail%20Enterprise">Contact sales</a>
        </aside>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {(['standard', 'pro'] as const).map((tierKey) => {
            const plan = REVLET_MAIL_PLANS[tierKey];
            const isCurrent = !isTrial && verified?.tier === tierKey;
            const isPro = tierKey === 'pro';

            const mailtoSubject = encodeURIComponent(`RevletMail ${plan.name} Plan - ${orgName}`);
            const mailtoBody = encodeURIComponent(
              `Hi Revlet Team,\n\nI would like to activate or upgrade to the ${plan.name} plan for our organization (${orgName}).\n\nOrganization ID: ${orgId}\nRequested Plan: ${plan.name} (${interval})\n\nThank you!`
            );
            const planContactHref = `mailto:hello@revlet.me?subject=${mailtoSubject}&body=${mailtoBody}`;

            return (
              <div
                key={tierKey}
                className={cn(
                  'flex flex-col rounded-xl border bg-card p-5 transition-shadow',
                  isPro ? 'border-zinc-950 shadow-sm ring-1 ring-ring/10' : 'border-border/90',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="font-headline text-base font-bold text-foreground">{plan.name}</h4>
                    <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{plan.tagline}</p>
                  </div>
                  {isCurrent ? (
                    <span className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-foreground">
                      Current
                    </span>
                  ) : isTrial && tierKey === 'standard' ? (
                    <span className="shrink-0 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary">
                      Active Trial
                    </span>
                  ) : plan.badge ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary-foreground">
                      <Sparkles className="h-2.5 w-2.5" />
                      {plan.badge}
                    </span>
                  ) : null}
                </div>

                <div className="mt-4 pb-4 border-b border-border">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-headline text-3xl font-bold tracking-tight tabular-nums text-foreground">
                      {formatDisplayPrice(tierKey)}
                    </span>
                    <span className="text-xs font-medium text-muted-foreground">
                      {interval === 'annual' ? '/ year' : '/ month'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] font-medium text-muted-foreground">
                    {formatBillingSubtext(tierKey)}
                  </p>
                </div>

                <ul className="mt-4 flex-1 space-y-2.5 text-xs text-foreground">
                  {plan.features.map((feat) => (
                    <li key={feat} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground stroke-[2.5]" />
                      <span>{feat}</span>
                    </li>
                  ))}
                  {plan.excludedFeatures?.map((ex) => (
                    <li key={ex} className="flex items-start gap-2 text-muted-foreground">
                      <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{ex}</span>
                    </li>
                  ))}
                </ul>

                <div className="mt-5 pt-2">
                  {isCurrent ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled
                      className="w-full h-control font-semibold"
                    >
                      Current Plan
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant={isPro ? 'default' : 'outline'}
                      asChild
                      className={cn(
                        'w-full h-control font-semibold',
                        isPro && 'bg-primary text-primary-foreground hover:bg-primary/90',
                      )}
                    >
                      <a href={planContactHref}>
                        <Mail className="mr-1.5 h-3.5 w-3.5" />
                        Contact administrator
                      </a>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <section className="divide-y rounded-xl border border-border/80 bg-card px-5">
        <h3 className="py-4 text-sm font-bold">FAQs</h3>
        {[
          ['How are sends counted?', 'Each recipient counts as one send. Incoming email does not count toward your limits.'],
          ['When do my limits reset?', 'Each send leaves the daily total after 24 hours. The countdown shows the next release. Monthly usage resets at midnight UTC on the first of each month.'],
          ['What happens when I reach a limit?', 'Sending pauses until both limits have room. You can still receive email. There are no overage charges.'],
          ['How do I change or upgrade my plan?', 'Click "Contact administrator" or reach out to hello@revlet.me to change, upgrade, or manage your organization\'s plan.'],
          ['Need custom limits or enterprise features?', 'Contact sales or email hello@revlet.me with your organization details to arrange a tailored plan.'],
        ].map(([question, answer]) => (
          <details key={question} className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-3.5 text-sm font-medium [&::-webkit-details-marker]:hidden">
              {question}
              <Plus className="size-4 shrink-0 text-muted-foreground group-open:rotate-45" />
            </summary>
            <p className="pb-4 text-sm leading-6 text-muted-foreground">{answer}</p>
          </details>
        ))}
      </section>

      <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <span>Cancel your subscription anytime.</span>
        <a className="underline underline-offset-4" href="https://revlet.me/refund-policy/">Refund Policy</a>
        <a className="underline underline-offset-4" href="https://revlet.me/terms/">Terms of Service</a>
      </footer>
    </div>
  );
}
