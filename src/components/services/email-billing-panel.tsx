'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  CreditCard,
  ExternalLink,
  Loader2,
  Minus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  AlertCircle,
} from 'lucide-react';
import { useUser } from '@/firebase';
import { Button } from '@/components/ui/button';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import {
  MAIL_CAPABILITY_MATRIX,
  REVENUECAT_PACKAGES,
  REVLET_MAIL_PLANS,
  resolvePlanFromLimits,
  type RevletBillingInterval,
  type RevletMailPlanTier,
} from '@/lib/revenuecat-plans';
import {
  fetchOrgBillingSnapshot,
  getRevenueCatPublicApiKey,
  purchaseOrgPackage,
  type OrgBillingSnapshot,
} from '@/lib/revenuecat-client';

interface EmailBillingPanelProps {
  orgId: string;
  orgName: string;
  dailySent: number;
  dailyLimit: number;
  monthlySent: number;
  monthlyLimit: number;
  canManage: boolean;
  onPlanSynced?: (limits: { dailyLimit: number; monthlyLimit: number; tier: RevletMailPlanTier }) => void;
}

export function EmailBillingPanel({
  orgId,
  orgName,
  dailySent,
  dailyLimit,
  monthlySent,
  monthlyLimit,
  canManage,
  onPlanSynced,
}: EmailBillingPanelProps) {
  const { user } = useUser();

  const [interval, setInterval] = useState<RevletBillingInterval>('annual');
  const [snapshot, setSnapshot] = useState<OrgBillingSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [purchasingTier, setPurchasingTier] = useState<RevletMailPlanTier | null>(null);
  const [syncing, setSyncing] = useState(false);

  const loadSnapshot = useCallback(async (): Promise<OrgBillingSnapshot | null> => {
    if (!orgId) return null;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await fetchOrgBillingSnapshot(orgId);
      setSnapshot(next);
      return next;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to load billing offerings right now.';
      setLoadError(msg);
      return null;
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const syncWithServer = useCallback(
    async (currentSnap: OrgBillingSnapshot, silent = false) => {
      if (!user || !orgId) return;
      setSyncing(true);
      try {
        const idToken = await user.getIdToken();
        const res = await fetch('/api/billing/revenuecat/sync', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            orgId,
            activeEntitlements: currentSnap.activeEntitlements,
            productId: currentSnap.activeProductIds[0] || null,
            expirationDate: currentSnap.expirationDate,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || 'Could not synchronize plan limits.');
        }
        onPlanSynced?.({
          dailyLimit: Number(data.dailyLimit),
          monthlyLimit: Number(data.monthlyLimit),
          tier: data.tier as RevletMailPlanTier,
        });
        if (!silent) {
          toast({
            title: 'Plan synchronized',
            description: `${data.planName} quotas (${Number(data.monthlyLimit).toLocaleString()}/mo, ${Number(data.dailyLimit).toLocaleString()}/day) are now active for ${orgName}.`,
          });
        }
      } catch (err: unknown) {
        if (!silent) {
          toast({
            title: 'Sync failed',
            description: err instanceof Error ? err.message : 'Could not update organization quotas.',
            variant: 'destructive',
          });
        }
      } finally {
        setSyncing(false);
      }
    },
    [user, orgId, orgName, onPlanSynced]
  );

  const effectiveTier: RevletMailPlanTier = useMemo(() => {
    if (snapshot?.configured) return snapshot.tier;
    return resolvePlanFromLimits(monthlyLimit);
  }, [snapshot, monthlyLimit]);

  const activePlan = REVLET_MAIL_PLANS[effectiveTier];

  const monthlyPct = Math.min(100, Math.round((monthlySent / Math.max(1, monthlyLimit)) * 100));
  const dailyPct = Math.min(100, Math.round((dailySent / Math.max(1, dailyLimit)) * 100));

  const isIndiaLocale = useMemo(() => {
    if (typeof window === 'undefined') return false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const lang = (navigator.language || '').toLowerCase();
      return tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta' || lang.endsWith('-in');
    } catch {
      return false;
    }
  }, []);

  const getPackageFor = (tier: 'pro', billingInterval: RevletBillingInterval) => {
    const key =
      billingInterval === 'annual'
        ? REVENUECAT_PACKAGES.pro_annual
        : REVENUECAT_PACKAGES.pro_monthly;
    return snapshot?.packagesById?.[key] || null;
  };

  const formatDisplayPrice = (tier: 'pro') => {
    const pkg = getPackageFor(tier, interval);
    const liveFormatted = pkg?.webBillingProduct?.currentPrice?.formattedPrice;
    if (liveFormatted) return liveFormatted;
    const spec = REVLET_MAIL_PLANS[tier];
    if (isIndiaLocale) {
      return interval === 'annual'
        ? `₹${spec.annualPriceInr.toLocaleString('en-IN')}`
        : `₹${spec.monthlyPriceInr.toLocaleString('en-IN')}`;
    }
    return interval === 'annual'
      ? `$${spec.annualPriceUsd}`
      : `$${spec.monthlyPriceUsd}`;
  };

  const handleUpgrade = async (tier: 'pro') => {
    if (!canManage) {
      toast({
        title: 'Permission required',
        description: 'Only organization admins can upgrade or manage email billing.',
        variant: 'destructive',
      });
      return;
    }

    if (!snapshot?.configured) {
      toast({
        title: 'Billing checkout unavailable',
        description: 'Online plan upgrades are temporarily unavailable. Please try again later or contact support.',
        variant: 'destructive',
      });
      return;
    }

    const pkg = getPackageFor(tier, interval);
    if (!pkg) {
      toast({
        title: 'Plan unavailable',
        description: 'The selected billing plan is not currently available. Please try again later or contact support.',
        variant: 'destructive',
      });
      return;
    }

    setPurchasingTier(tier);
    try {
      const { snapshot: updatedSnap, cancelled } = await purchaseOrgPackage({
        orgId,
        rcPackage: pkg,
        customerEmail: user?.email || undefined,
      });
      setSnapshot(updatedSnap);
      if (cancelled) {
        toast({ title: 'Checkout cancelled' });
        return;
      }
      await syncWithServer(updatedSnap, false);
    } catch (err: unknown) {
      toast({
        title: 'Checkout failed',
        description: err instanceof Error ? err.message : 'Unable to complete purchase.',
        variant: 'destructive',
      });
    } finally {
      setPurchasingTier(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Active Plan & Live Quota Summary */}
      <div className="rounded-xl border border-slate-200/80 bg-white p-5 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-headline text-base font-semibold text-zinc-950">
                Current Plan: {activePlan.name}
              </h2>
              <span className="inline-flex items-center rounded-md border border-zinc-200 bg-zinc-100 px-2 py-0.5 text-[11px] font-semibold text-zinc-800">
                {activePlan.slaLabel}
              </span>
              {snapshot?.configured && (
                <span
                  className={cn(
                    'inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold',
                    snapshot.isTestStore
                      ? 'border-amber-200 bg-amber-50 text-amber-800'
                      : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  )}
                >
                  {snapshot.isTestStore ? 'RevenueCat Test Store' : 'RevenueCat Live Billing'}
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-600">
              Subscription &amp; outbound sending quotas for <span className="font-semibold text-zinc-900">{orgName}</span>.
              {snapshot?.expirationDate && effectiveTier !== 'free' && (
                <> Renews / expires on <span className="font-medium text-zinc-900">{new Date(snapshot.expirationDate).toLocaleDateString()}</span>.</>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {snapshot?.managementUrl && (
              <Button variant="outline" size="sm" asChild className="h-8 text-xs">
                <a href={snapshot.managementUrl} target="_blank" rel="noopener noreferrer">
                  <CreditCard className="mr-1.5 h-3.5 w-3.5" />
                  Manage subscription
                  <ExternalLink className="ml-1.5 h-3 w-3 text-zinc-400" />
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canManage || loading || syncing}
              onClick={async () => {
                const fresh = await loadSnapshot();
                if (fresh?.configured) {
                  await syncWithServer(fresh, false);
                }
              }}
              className="h-8 text-xs"
            >
              <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', (loading || syncing) && 'animate-spin')} />
              {syncing ? 'Syncing…' : 'Sync plan'}
            </Button>
          </div>
        </div>

        {/* Quota Usage Bars */}
        <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-2">
          <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-zinc-800">Monthly outbound quota</span>
              <span className="font-mono font-semibold tabular-nums text-zinc-950">
                {monthlySent.toLocaleString()} / {monthlyLimit.toLocaleString()}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-200">
              <div
                className="h-full rounded-full bg-zinc-950 transition-all duration-300"
                style={{ width: `${monthlyPct}%` }}
              />
            </div>
            <p className="text-[11px] text-zinc-600">
              {activePlan.overagePer1kUsd !== null
                ? `Overages enabled at $${activePlan.overagePer1kUsd.toFixed(2)} per 1,000 extra emails.`
                : 'Upgrade to Paid to unlock 25,000 monthly sends, $0.20/1k overages, unlimited aliases, and legal tools.'}
            </p>
          </div>

          <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-zinc-800">Rolling 24-hour quota</span>
              <span className="font-mono font-semibold tabular-nums text-zinc-950">
                {dailySent.toLocaleString()} / {dailyLimit.toLocaleString()}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-200">
              <div
                className="h-full rounded-full bg-zinc-950 transition-all duration-300"
                style={{ width: `${dailyPct}%` }}
              />
            </div>
            <p className="text-[11px] text-zinc-600">
              Incoming emails are always unlimited ($0.00 cost) with automated bounce &amp; complaint protection.
            </p>
          </div>
        </div>

        {!loading && !getRevenueCatPublicApiKey() && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <div>
              <span className="font-semibold">RevenueCat SDK key pending:</span> Add{' '}
              <code className="rounded bg-amber-100/80 px-1 py-0.5 font-mono text-[11px]">NEXT_PUBLIC_REVENUECAT_API_KEY</code>{' '}
              (your Test Store <code className="font-mono text-[11px]">test_…</code> or Paddle Web key) in your AWS Amplify environment variables to activate live checkout buttons.
            </div>
          </div>
        )}

        {loadError && (
          <div className="flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-900">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
            <span>{loadError}</span>
          </div>
        )}
      </div>

      {/* 2. Pricing Tiers & Billing Interval Toggle */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-headline text-sm font-bold tracking-tight text-zinc-950">
              Email Service Plans
            </h3>
            <p className="text-xs text-zinc-600">
              Transparent quotas, zero per-seat tax, and 2.0× overage unit economics.
            </p>
          </div>

          <div
            role="group"
            aria-label="Billing interval"
            className="inline-flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => setInterval('monthly')}
              className={cn(
                'rounded-md px-3 py-1.5 font-semibold transition-all',
                interval === 'monthly'
                  ? 'bg-white text-zinc-950 shadow-2xs'
                  : 'text-zinc-600 hover:text-zinc-950'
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
                  ? 'bg-white text-zinc-950 shadow-2xs'
                  : 'text-zinc-600 hover:text-zinc-950'
              )}
            >
              <span>Annual</span>
              <span className="rounded bg-zinc-950 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                Save 17%
              </span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {(['free', 'pro'] as const).map((tierKey) => {
            const plan = REVLET_MAIL_PLANS[tierKey];
            const isCurrent = effectiveTier === tierKey;
            const isPaid = tierKey !== 'free';
            const isPurchasing = purchasingTier === tierKey;

            return (
              <div
                key={tierKey}
                className={cn(
                  'flex flex-col rounded-xl border bg-white p-5 transition-shadow',
                  isPaid
                    ? 'border-zinc-950 shadow-sm ring-1 ring-zinc-950/10'
                    : 'border-slate-200/90'
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="font-headline text-base font-bold text-zinc-950">{plan.name}</h4>
                    <p className="mt-1 text-xs text-zinc-600 leading-relaxed">{plan.tagline}</p>
                  </div>
                  {isCurrent ? (
                    <span className="shrink-0 rounded-md border border-zinc-200 bg-zinc-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-zinc-800">
                      Current
                    </span>
                  ) : plan.badge ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-zinc-950 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                      <Sparkles className="h-2.5 w-2.5" />
                      {plan.badge}
                    </span>
                  ) : null}
                </div>

                <div className="mt-4 pb-4 border-b border-zinc-200">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-headline text-3xl font-bold tracking-tight text-zinc-950">
                      {isPaid ? formatDisplayPrice(tierKey) : isIndiaLocale ? '₹0' : '$0'}
                    </span>
                    <span className="text-xs font-medium text-zinc-500">
                      {!isPaid ? '/ month' : interval === 'annual' ? '/ year' : '/ month'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] font-medium text-zinc-500">
                    {!isPaid
                      ? 'Free forever — no credit card required'
                      : interval === 'annual'
                      ? isIndiaLocale
                        ? '₹2,250/mo equivalent · 2 months free ($290 USD)'
                        : `$${plan.annualMonthlyEquivalentUsd.toFixed(2)}/mo equivalent · 2 months free (₹27,000 INR)`
                      : isIndiaLocale
                      ? 'Billed monthly · $29 USD / month'
                      : 'Billed monthly · ₹2,700 INR / month'}
                  </p>
                </div>

                <ul className="mt-4 flex-1 space-y-2.5 text-xs text-zinc-700">
                  {plan.features.map((feat) => (
                    <li key={feat} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-950 stroke-[2.5]" />
                      <span>{feat}</span>
                    </li>
                  ))}
                  {plan.excludedFeatures?.map((ex) => (
                    <li key={ex} className="flex items-start gap-2 text-zinc-400">
                      <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{ex}</span>
                    </li>
                  ))}
                </ul>

                <div className="mt-5 pt-2">
                  {!isPaid ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled
                      className="w-full h-9 text-xs font-semibold"
                    >
                      {isCurrent ? 'Active Default Plan' : 'Included Base Tier'}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      disabled={isCurrent || Boolean(purchasingTier) || !canManage}
                      onClick={() => void handleUpgrade(tierKey)}
                      className="w-full h-9 text-xs font-semibold bg-zinc-950 text-white hover:bg-zinc-800"
                    >
                      {isPurchasing ? (
                        <>
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          Opening checkout…
                        </>
                      ) : isCurrent ? (
                        'Current Plan'
                      ) : (
                        `Upgrade to ${plan.name}`
                      )}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Granular Quota & Architectural Breakdown */}
      <div className="rounded-xl border border-slate-200/80 bg-white overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5">
          <div>
            <h3 className="font-headline text-sm font-bold text-zinc-950">
              Granular Quota &amp; SLA Comparison
            </h3>
            <p className="text-xs text-zinc-600">
              Dual-window enforcement with automated bounce (&gt;5%) and complaint (&gt;0.1%) circuit breakers.
            </p>
          </div>
          <ShieldCheck className="hidden h-5 w-5 text-zinc-400 sm:block" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                <th className="px-5 py-2.5">Capability</th>
                <th className="px-4 py-2.5">Free</th>
                <th className="px-4 py-2.5 text-zinc-950">Paid ($29/mo · ₹2,700/mo)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200/80">
              {MAIL_CAPABILITY_MATRIX.map((row) => (
                <tr key={row.label} className="hover:bg-zinc-50/70">
                  <td className="px-5 py-2.5 font-semibold text-zinc-900">{row.label}</td>
                  <td className="px-4 py-2.5 text-zinc-600">{row.free}</td>
                  <td className="px-4 py-2.5 font-semibold text-zinc-950">{row.paid}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/80 bg-zinc-50/70 px-5 py-3 text-[11px] text-zinc-500">
          <span>
            Paid subscriptions are processed securely by Paddle via RevenueCat. Cancel anytime.
          </span>
          <div className="flex items-center gap-3 font-medium">
            <a
              href="https://revlet.me/refund-policy/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-zinc-700 underline underline-offset-2 hover:text-zinc-950"
            >
              Refund Policy
            </a>
            <a
              href="https://revlet.me/terms/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-zinc-700 underline underline-offset-2 hover:text-zinc-950"
            >
              Terms of Service
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
