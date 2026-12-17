/**
 * Compliance configuration constants.
 *
 * Values marked TODO_OWNER must be supplied by the owner. Agents must NOT invent
 * legal text, regions, retention periods, or contact details.
 */

export const COMPLIANCE = {
  // Minimum signup age (India DPDP child rules + GDPR Art. 8 avoided by using 18+).
  MIN_AGE: 18,

  // Policy versions — update on every policy change. TODO_OWNER: confirm with counsel.
  // Must match the versions shown on https://revlet.me/terms/ and https://revlet.me/privacy/
  TERMS_VERSION: '2026-12-17',
  PRIVACY_VERSION: '2026-12-17',

  // Retention periods in days (defaults only; owner may override via env).
  RETENTION_DAYS: {
    mailAuditLogs: 365,
    teamAuditLogs: 365,
    billingProcessedEvents: 180,
    mailQuarantine: 90,
    migrationArchives: 7,
  },

  // DSAR response time in days.
  DSAR_RESPONSE_DAYS: 30,

// Rate limit for public DSAR form: requests per hour per IP hash.
DSAR_RATE_LIMIT_PER_HOUR: 5,
} as const;

// Named exports for convenience
export const MIN_AGE = COMPLIANCE.MIN_AGE;
export const TERMS_VERSION = COMPLIANCE.TERMS_VERSION;
export const PRIVACY_VERSION = COMPLIANCE.PRIVACY_VERSION;

export type ComplianceConfig = typeof COMPLIANCE;

export function getEnvOrDefault(key: string, fallback: string): string {
  const v = process.env[key];
  return v && v.trim().length > 0 ? v.trim() : fallback;
}

export function isRetentionEnabled(category: keyof typeof COMPLIANCE.RETENTION_DAYS): boolean {
  const envKey = `REVLET_RETENTION_${category.toUpperCase()}`;
  const v = process.env[envKey];
  if (v === undefined) return true; // defaults are owner-recommended, enabled unless disabled
  return v.toLowerCase() !== 'false' && v !== '0';
}

export function getRetentionDays(category: keyof typeof COMPLIANCE.RETENTION_DAYS): number {
  const envKey = `REVLET_RETENTION_${category.toUpperCase()}_DAYS`;
  const v = process.env[envKey];
  if (v && !isNaN(Number(v))) return Number(v);
  return COMPLIANCE.RETENTION_DAYS[category];
}
