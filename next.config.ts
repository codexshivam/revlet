import path from 'path';
import type { NextConfig } from 'next';

const isProd = process.env.NODE_ENV === 'production';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  outputFileTracingRoot: path.join(__dirname),
  experimental: {
    serverActions: {
      allowedOrigins: isProd
        ? ['app.revlet.me', 'revlet.me', '*.revlet.me', '*.amplifyapp.com']
        : ['app.revlet.me', 'revlet.me', '*.revlet.me', '*.amplifyapp.com', 'localhost:9002', 'localhost:3000'],
    },
  },
  async headers() {
    const isProd = process.env.NODE_ENV === 'production';

    const securityHeaders = [
      // CSP is now set per-request in middleware.ts with a nonce; do not set a
      // static CSP here as it would conflict with the per-request policy.
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
      ...(isProd
        ? [
            {
              key: 'Strict-Transport-Security',
              value: 'max-age=63072000; includeSubDomains; preload',
            },
          ]
        : []),
    ];

    const noindexAssetHeaders = [{ key: 'X-Robots-Tag', value: 'noindex' }];

    return [
      {
        source: '/_next/static/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
          ...noindexAssetHeaders,
        ],
      },
      {
        source: '/(favicon.ico|favicon.svg|favicon-:size.png|apple-touch-icon.png|manifest.json|opengraph-image|twitter-image)',
        headers: noindexAssetHeaders,
      },
      {
        source: '/:path*/(opengraph-image|twitter-image)',
        headers: noindexAssetHeaders,
      },
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'placehold.co',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'picsum.photos',
        port: '',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
