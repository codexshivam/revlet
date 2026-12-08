

export function toIsoSafe(val: any, fallback = new Date().toISOString()): string {
  if (!val) return fallback;
  if (typeof val === 'string') return val;
  if (typeof val.toDate === 'function') {
    try {
      return val.toDate().toISOString();
    } catch {
      return fallback;
    }
  }
  if (typeof val._seconds === 'number') {
    return new Date(val._seconds * 1000).toISOString();
  }
  if (typeof val.seconds === 'number') {
    return new Date(val.seconds * 1000).toISOString();
  }
  return fallback;
}

export const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export function validateMailPassword(password: string): string | null {
  if (!password || typeof password !== 'string') {
    return 'Password is required.';
  }
  if (password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (password.length > 128) {
    return 'Password must not exceed 128 characters.';
  }
  if (!/[A-Za-z]/.test(password) || !/[\d\W_]/.test(password)) {
    return 'Password must include at least one letter and one number or symbol.';
  }
  return null;
}

export function validateEmailLocalPart(
  rawInput: string,
  fieldLabel = 'Email username'
): { valid: boolean; prefix: string; error?: string } {
  const prefix = (rawInput || '')
    .toLowerCase()
    .trim()
    .replace(/@.*$/, '');

  if (!prefix) {
    return { valid: false, prefix: '', error: `${fieldLabel} is required.` };
  }
  if (prefix.length > 64) {
    return { valid: false, prefix, error: `${fieldLabel} cannot exceed 64 characters.` };
  }
  if (
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(prefix) ||
    prefix.includes('..')
  ) {
    return {
      valid: false,
      prefix,
      error: `Enter a valid ${fieldLabel.toLowerCase()} (letters, numbers, dots, hyphens, underscores; cannot start or end with punctuation or contain consecutive dots).`,
    };
  }
  return { valid: true, prefix };
}

export function isValidEmailAddress(email: string): boolean {
  if (!email || typeof email !== 'string' || email.length > 254) return false;
  return /^[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(
    email.trim()
  );
}
