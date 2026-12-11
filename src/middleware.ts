import { emailSlugToTab } from "@/lib/org-routes";
import { mailAdminPath, mailAdminSection } from "@/lib/admin-routes";
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Revlet Platform Edge Security Middleware
 * Blocks unauthorized environment, config, dotfile, and exploit probe requests.
 * Generates per-request CSP nonces for inline script authorization.
 */

// Patterns of sensitive files and common malicious scanning probes
const BLOCKED_PATTERNS = [
  /^\/\.env/i,
  /^\/\.git/i,
  /^\/\.svn/i,
  /^\/\.hg/i,
  /^\/\.aws/i,
  /^\/\.ssh/i,
  /^\/\.DS_Store/i,
  /\.(env|key|pem|crt|cer|p12|pfx|bak|config|conf|sql|sqlite|db|log|yml|yaml|ini|sh|bash)$/i,
  /(wp-admin|wp-login|xmlrpc|phpmyadmin|phpinfo|eval-stdin|solr|actuator|cgi-bin)/i,
];

// Static asset paths that should NOT receive the per-request HTML CSP
const STATIC_PATH_RE = /^\/_next\/|^\/favicon\.ico|^\/manifest\.json|^\/sitemap\.xml|^\/robots\.txt/i;

/**
 * Builds a nonce-based CSP. Uses 'strict-dynamic' so scripts created by
 * nonce-authorized inline scripts can execute without their own nonce.
 * 'unsafe-inline' is intentionally omitted from script-src; the nonce is the
 * only authorization mechanism for inline scripts.
 */
function buildCsp(nonce: string, isProd: boolean): string {
  const nonceSrc = `'nonce-${nonce}'`;
  const scriptSrc = [
    nonceSrc,
    "'strict-dynamic'",
    'https://apis.google.com',
    'https://*.firebaseapp.com',
    'https://www.googletagmanager.com',
    'https://challenges.cloudflare.com',
    'https://sdk.revenuecat-static.com',
    'https://cdn.paddle.com',
    ...(isProd ? [] : ['https://sandbox-cdn.paddle.com']),
    'https://js.stripe.com',
  ].join(' ');

  const firebaseConnections = [
    'https://identitytoolkit.googleapis.com',
    'https://securetoken.googleapis.com',
    'https://firestore.googleapis.com',
    'https://firebasestorage.googleapis.com',
    'https://firebaseinstallations.googleapis.com',
    'https://firebase.googleapis.com',
    'https://firebaseremoteconfig.googleapis.com',
    'https://firebaseappcheck.googleapis.com',
    'https://content-firebaseappcheck.googleapis.com',
    'https://firebaselogging.googleapis.com',
    'https://firebaselogging-pa.googleapis.com',
    'https://www.googleapis.com',
  ].join(' ');

  const cspDirectives = [
    "default-src 'self'",
    "worker-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://placehold.co https://images.unsplash.com https://picsum.photos https://*.googleusercontent.com https://www.googletagmanager.com https://google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://*.revenuecat.com https://sdk.revenuecat-static.com https://*.paddle.com",
    `connect-src 'self' ${firebaseConnections} https://challenges.cloudflare.com https://www.googletagmanager.com https://google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://api.revenuecat.com https://*.revenuecat.com https://*.revenue.cat https://sdk.revenuecat-static.com https://*.paddle.com https://api.stripe.com`,
    "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://challenges.cloudflare.com https://*.revenuecat.com https://pay.rev.cat https://*.paddle.com https://js.stripe.com https://checkout.stripe.com",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    ...(isProd ? ['upgrade-insecure-requests'] : []),
  ];
  return cspDirectives.join('; ');
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const legacyRoutes: Record<string, string> = {
    "/account/home": "/home",
    "/services/dns": "/domains",
    "/management/team": "/invite",
    "/management/settings": "/settings",
  };
  const legacyDestination = pathname === "/services/email"
    ? mailAdminPath(emailSlugToTab(request.nextUrl.searchParams.get("tab")))
    : Object.hasOwn(legacyRoutes, pathname) ? legacyRoutes[pathname] : undefined;
  if (legacyDestination && (request.method === "GET" || request.method === "HEAD")) {
    const [destination, query] = legacyDestination.split("?");
    const url = request.nextUrl.clone();
    url.pathname = destination;
    if (pathname === "/services/email") url.searchParams.delete("tab");
    new URLSearchParams(query).forEach((value, name) => url.searchParams.set(name, value));
    return NextResponse.redirect(url, { status: 307, headers: {
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex, nofollow",
    } });
  }
  const isStatic = STATIC_PATH_RE.test(pathname);
  const isHtml = !isStatic && pathname !== '/offline.html' && !pathname.startsWith('/api/');
  const isProd = process.env.NODE_ENV === 'production';

  // 1. Prevent Directory Traversal attempts (case-insensitive encoded variants)
  if (/\.\.|%2e%2e|%2e\.|\.%2e/i.test(pathname)) {
    return new NextResponse('Access Denied: Malformed Path', { status: 400 });
  }

  // 2. Block access to sensitive configuration files and scanners
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(pathname)) {
      return new NextResponse('Forbidden: Access to configuration or system resources is strictly prohibited.', {
        status: 403,
        headers: {
          'Content-Type': 'text/plain',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  }

  // Build response headers
  const responseHeaders: Record<string, string> = {};
  const requestHeaders = new Headers(request.headers);

  if (isHtml) {
    // Per-request CSP nonce for HTML pages
    const nonce = globalThis.crypto.randomUUID().replace(/-/g, '');
    const csp = buildCsp(nonce, isProd);

    // Pass nonce to layout via request header (readable by headers() in server components)
    requestHeaders.set('x-csp-nonce', nonce);
    // Next.js reads the nonce from the *request* CSP header to auto-nonce its own framework/bootstrap scripts.
    requestHeaders.set('Content-Security-Policy', csp);

    // Set CSP as response header
    responseHeaders['Content-Security-Policy'] = csp;
  }

  // Cache / robot headers for private paths
  const isPrivatePath =
    Boolean(mailAdminSection(pathname)) ||
    pathname === "/home" || pathname === "/settings" ||
    pathname.startsWith('/orgs') ||
    pathname.startsWith('/account') ||
    pathname.startsWith('/services') ||
    pathname.startsWith('/management') ||
    pathname.startsWith('/auth/action') ||
    pathname.startsWith('/invite') ||
    pathname.startsWith('/api/');

  if (isPrivatePath) {
    responseHeaders['Cache-Control'] = 'private, no-store, max-age=0';
    responseHeaders['X-Robots-Tag'] = 'noindex, nofollow';
  } else if (pathname === '/login' && request.nextUrl.search) {
    responseHeaders['X-Robots-Tag'] = 'noindex, follow';
  }

  return NextResponse.next({
    request: { headers: requestHeaders },
    headers: responseHeaders,
  });
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};
