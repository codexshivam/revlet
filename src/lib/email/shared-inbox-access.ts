export type SharedInboxAccess = 'FULL_ACCESS' | 'SEND_AS' | 'READ_ONLY';

export function isSharedInboxAccess(value: unknown): value is SharedInboxAccess {
  return value === 'FULL_ACCESS' || value === 'SEND_AS' || value === 'READ_ONLY';
}

export function isMailRouteAvailable(status: unknown): boolean {
  return status === undefined || status === 'active';
}

export function sharedInboxAccess(delegates: unknown, recipient: string): SharedInboxAccess | undefined {
  if (!Array.isArray(delegates)) return undefined;
  const email = recipient.trim().toLowerCase();
  const matches = delegates.filter(entry =>
    typeof entry?.email === 'string' && entry.email.trim().toLowerCase() === email);
  const access = matches[0]?.accessLevel;
  return isSharedInboxAccess(access) && matches.every(entry => entry.accessLevel === access) ? access : undefined;
}
