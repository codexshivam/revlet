export function allowedDomains(scope: unknown): Set<string> | null {
  if (scope === undefined) return null;
  const value = scope as { mode?: string; domains?: unknown };
  if (value?.mode === 'all') return null;
  if (value?.mode !== 'specific' || !Array.isArray(value.domains)) return new Set();
  return new Set(value.domains.filter((d): d is string => typeof d === 'string' && !!d.trim())
    .map(d => d.trim().toLowerCase()));
}

export function permitsBatch(scope: Set<string> | null, domains: unknown): boolean {
  return Array.isArray(domains) && domains.length > 0 &&
    domains.every(d => typeof d === 'string' && (!scope || scope.has(d.toLowerCase())));
}

export function validDocumentId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}
