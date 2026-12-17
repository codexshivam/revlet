type Usage = {
  mailHourlyBuckets?: Record<string, number>;
  mailDailyBucket?: string;
  mailDailySent?: number;
  mailMonthlyBucket?: string;
  mailMonthlySent?: number;
};

export function rollingUsage(org: Usage, now: number) {
  const buckets: Record<string, number> = {};
  let count = 0,
    hourly = 0;
  const hour = new Date(now).toISOString().slice(0, 13);
  const entries = Object.entries(org.mailHourlyBuckets || {});
  if (!entries.length && org.mailDailyBucket && org.mailDailySent)
    entries.push([org.mailDailyBucket + 'T23', org.mailDailySent]);
  for (const [key, n] of entries) {
    // Legacy hourly aggregates lack individual times. Retain through the end of the hour.
    const instant = Date.parse(key.length === 13 ? key + ':59:59.999Z' : key);
    if (!Number.isFinite(instant) || instant <= now - 86400000 || !Number.isSafeInteger(n) || n <= 0)
      continue;
    buckets[key] = n;
    count += n;
    if (key.startsWith(hour)) hourly += n;
  }
  return { buckets, count, hourly };
}
export function reconcileUsage(org: Usage, now: Date) {
  const month = now.toISOString().slice(0, 7);
  const rolled = Boolean(org.mailMonthlyBucket && org.mailMonthlyBucket < month);
  const { buckets, count } = rollingUsage(org, now.getTime());
  return {
    rolled,
    update: {
      mailHourlyBuckets: buckets,
      mailDailySent: count,
      mailQuotaSentToday: count,
      mailDailyBucket: now.toISOString().slice(0, 10),
      mailDailyOverageSent: 0,
      ...((rolled || !org.mailMonthlyBucket) && { mailMonthlyBucket: month }),
      ...(rolled && { mailMonthlySent: 0, mailMonthlyOverageSent: 0 }),
    },
  };
}

// Send only minute-level release totals to the billing panel.
export function quotaReleases(buckets: Record<string, number>) {
  const minutes = new Map<number, number>();
  for (const [key, count] of Object.entries(buckets)) {
    const sent = Date.parse(key.length === 13 ? key + ':59:59.999Z' : key);
    const at = Math.ceil((sent + 86400000) / 60000) * 60000;
    minutes.set(at, (minutes.get(at) ?? 0) + count);
  }
  return Array.from(minutes, ([at, count]) => ({ at, count })).sort((a, b) => a.at - b.at);
}
