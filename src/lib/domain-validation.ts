const RESERVED_TLDS = new Set(['localhost', 'local', 'internal', 'invalid', 'arpa']);
const IPV4_REGEX = /^\d{1,3}(\.\d{1,3}){3}$/;
const LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALPHA_TLD_REGEX = /^[a-z]{2,63}$/;
const PUNYCODE_TLD_REGEX = /^xn--[a-z0-9-]{2,59}$/;

/**
 * Normalizes a raw user-entered domain string by stripping protocol, path,
 * query/hash, port, whitespace, and trailing dots, then lowercasing.
 */
export function normalizeDomain(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/[?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

/**
 * Validates a normalized or raw domain string against RFC 1035 / RFC 1123 rules.
 * Rejects IPv4 literals, numeric/1-char TLDs, reserved local TLDs, and >253 chars.
 * Allows valid 1-char labels (e.g. `x.com`) and IDN punycode TLDs (`xn--...`).
 */
export function validateDomain(raw: string): { valid: boolean; domain: string; error?: string } {
  const domain = normalizeDomain(raw);
  if (!domain) {
    return { valid: false, domain: '', error: 'Domain name is required.' };
  }
  if (domain.length > 253) {
    return { valid: false, domain, error: 'Domain name must be 253 characters or fewer.' };
  }
  if (IPV4_REGEX.test(domain)) {
    return { valid: false, domain, error: 'IP addresses are not valid domain names.' };
  }

  const labels = domain.split('.');
  if (labels.length < 2) {
    return { valid: false, domain, error: 'Enter a valid domain name (e.g., acme.com).' };
  }

  for (const label of labels) {
    if (!label || !LABEL_REGEX.test(label)) {
      return { valid: false, domain, error: 'Domain contains invalid characters or label format.' };
    }
  }

  const tld = labels[labels.length - 1];
  if (RESERVED_TLDS.has(tld)) {
    return { valid: false, domain, error: `Reserved or local TLD ".${tld}" is not allowed.` };
  }
  if (!ALPHA_TLD_REGEX.test(tld) && !PUNYCODE_TLD_REGEX.test(tld)) {
    return { valid: false, domain, error: 'Domain must end with a valid top-level domain (e.g., .com, .io).' };
  }

  return { valid: true, domain };
}
