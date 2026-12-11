import { resolveOrgPlanTier } from './revenuecat-plans';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export function quotaCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function readMailQuota(org: Record<string, unknown>, now: Date) {
  const iso = now.toISOString();
  const hour = iso.slice(0, 13);
  const day = iso.slice(0, 10);
  const month = iso.slice(0, 7);
  const cutoff = now.getTime() - DAY_MS;
  const existing = (org.mailHourlyBuckets || {}) as Record<string, unknown>;
  const hourly: Record<string, number> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key) || key > hour) continue;
    // Retain the whole bucket while any send in that hour might still be in the window.
    if (Date.parse(key + ':00:00Z') + HOUR_MS > cutoff && quotaCount(value)) {
      hourly[key] = quotaCount(value);
    }
  }
  if (Object.keys(existing).length === 0 && typeof org.mailDailyBucket === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(org.mailDailyBucket) && org.mailDailyBucket <= day &&
      Date.parse(org.mailDailyBucket + 'T00:00:00Z') >= cutoff && quotaCount(org.mailDailySent)) {
    hourly[org.mailDailyBucket + 'T00'] = quotaCount(org.mailDailySent);
  }

  const rolledMonth = Boolean(org.mailMonthlyBucket && org.mailMonthlyBucket !== month);
  const daily = Object.values(hourly).reduce((total, count) => total + count, 0);
  const monthly = rolledMonth ? 0 : quotaCount(org.mailMonthlySent);
  const monthlyOverage = rolledMonth ? 0 : quotaCount(org.mailMonthlyOverageSent);
  const overagesEnabled = resolveOrgPlanTier(org) === 'pro' && org.mailOveragesEnabled !== false;
  const dailyOverage = overagesEnabled ? Math.max(0, daily - (org.mailDailyLimit as number ?? 100)) : 0;
  return { hour, day, month, hourly, daily, monthly, dailyOverage, monthlyOverage, overagesEnabled, rolledMonth };
}

export function reconcileMailQuota(org: Record<string, unknown>, now: Date, rollDaily: boolean) {
  const quota = readMailQuota(org, now);
  return {
    rolledMonth: quota.rolledMonth,
    update: {
      ...(rollDaily && {
        mailHourlyBuckets: quota.hourly,
        mailDailySent: quota.daily,
        mailDailyBucket: quota.day,
        mailQuotaSentToday: quota.daily,
        mailDailyOverageSent: quota.dailyOverage,
      }),
      mailMonthlyBucket: quota.month,
      ...(quota.rolledMonth && { mailMonthlySent: 0, mailMonthlyOverageSent: 0 }),
    },
  };
}
