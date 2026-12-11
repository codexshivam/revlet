import { AppError } from '@/lib/security/api-error';
import { log } from '@/lib/observability/logger';

const CLOUDFLARE_API_ORIGIN = 'https://api.cloudflare.com';

const ALLOWED_CF_PATHS: RegExp[] = [
  /^\/user\/tokens\/verify$/,
  /^\/accounts$/,
  /^\/zones$/,
  /^\/zones\/[a-f0-9]{32}$/i,
  /^\/zones\/[a-f0-9]{32}\/dns_records$/i,
  /^\/zones\/[a-f0-9]{32}\/dns_records\/batch$/i,
  /^\/zones\/[a-f0-9]{32}\/dns_records\/[a-f0-9]{32}$/i,
];

function buildSafeCloudflareUrl(path: string): string {
  if (!path || !path.startsWith('/') || path.startsWith('//') || path.includes('..') || path.includes('\\')) {
    throw new Error('Invalid DNS API path.');
  }
  const qIdx = path.indexOf('?');
  const rawPathname = qIdx === -1 ? path : path.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? '' : path.slice(qIdx + 1);
  if (!ALLOWED_CF_PATHS.some((re) => re.test(rawPathname))) {
    throw new Error('Disallowed DNS API endpoint.');
  }
  const safePath = rawPathname
    .split('/')
    .map((seg, i) => (i === 0 ? '' : encodeURIComponent(seg)))
    .join('/');
  const querySuffix = rawQuery ? `?${new URLSearchParams(rawQuery).toString()}` : '';
  return `${CLOUDFLARE_API_ORIGIN}/client/v4${safePath}${querySuffix}`;
}

export async function cfFetch(path: string, options: RequestInit = {}, customToken?: string) {
  // Never silently fall back to the platform master token; callers must pass an explicit token.
  const dnsToken = customToken;

  const resolvedHeaders: Record<string, string> = {};

  if (options.body) {
    resolvedHeaders['Content-Type'] = 'application/json';
  }

  // High-fidelity sanitation: strip outer spaces and literal single/double quotes loaded from env
  const cleanToken = dnsToken?.trim().replace(/^["']|["']$/g, '');

  if (cleanToken) {
    resolvedHeaders['Authorization'] = `Bearer ${cleanToken}`;
  } else {
    log('error', '[DNS Action] Missing edge authorization for request:', { action: 'cloudflare-client' });
    throw new AppError('DNS_TOKEN_MISSING', 409, 'Connect a DNS token before making changes.');
  }

  const method = (options.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 2 : 1;

  try {
    const targetUrl = buildSafeCloudflareUrl(path);
    let response: Response | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      try {
        response = await fetch(targetUrl, {
          ...options,
          headers: {
            ...resolvedHeaders,
            ...options.headers,
          },
          signal: options.signal || controller.signal,
          cache: 'no-store',
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (response.status === 429 && attempt + 1 < maxAttempts) {
        const retryAfterSec = Number(response.headers.get('retry-after') || '1');
        const waitMs = Math.min(Math.max(retryAfterSec * 1000, 300), 2000);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      break;
    }

    if (!response) {
      throw new Error('Edge network request failed.');
    }

    const contentType = response.headers.get('content-type');
    let data;

    if (contentType && contentType.includes('application/json')) {
      data = await response.json();
    } else {
      await response.text().catch(() => '');
      log('warn', 'Unexpected DNS provider response format', { action: 'dns.provider', details: { status: response.status } });
      throw new Error(`Edge network returned an unexpected response (${response.status}).`);
    }

    if (!response.ok) {
      throw new CloudflareHttpError(response.status);
    }
    
    return data;
  } catch (error) {
    if (error instanceof CloudflareHttpError) {
      if (error.status === 401 || error.status === 403) {
        throw new AppError('DNS_ACCESS_DENIED', 403, 'DNS access is unavailable. Check the configured token permissions.', { cause: error });
      }
      if (error.status === 404) {
        throw new AppError('DNS_NOT_FOUND', 404, 'The requested DNS resource was not found.', { cause: error });
      }
      if (error.status === 429) {
        throw new AppError('DNS_RATE_LIMITED', 429, 'The DNS provider rate limit was reached. Try again shortly.', { cause: error });
      }
    }
    throw new AppError('DNS_PROVIDER_ERROR', 502, 'The DNS provider could not complete this request. Try again.', { cause: error });
  }
}

class CloudflareHttpError extends Error {
  constructor(readonly status: number) {
    super('Cloudflare returned an HTTP error.');
  }
}
