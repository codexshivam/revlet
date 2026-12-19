import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import { Inter } from 'next/font/google';
import './globals.css';
import { FirebaseClientProvider } from '@/firebase/client-provider';
import { Toaster } from '@/components/ui/toaster';
import { JsonLd } from '@/components/seo/json-ld';
import { DevToolsGuard } from '@/components/security/devtools-guard';
import { PointerEventsGuard } from '@/components/layout/pointer-events-guard';
import { PersistentWorkspaceFrame } from '@/components/layout/dashboard-shell';
import { RouteVitalsMonitor } from '@/components/layout/route-vitals-monitor';
import {
  SITE_URL,
  MARKETING_URL,
  SITE_NAME,
  SITE_TITLE,
  SITE_DESCRIPTION,
  PAGE_SEO,
} from '@/lib/seo';
import { TelemetryConsentInitializer } from '@/components/privacy/telemetry-consent-initializer';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { NetworkStatusGate } from '@/components/layout/network-status-gate';
import { MobileAppInstallPopup } from '@/components/layout/mobile-app-install-popup';
import { themeBootstrapScript } from '@/components/theme/theme-preference';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#09090b',
  colorScheme: 'light dark',
};

const googleSiteVerification = process.env.GOOGLE_SITE_VERIFICATION?.trim();

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: SITE_TITLE,
    template: `%s | ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  applicationName: SITE_NAME,
  keywords: [
    'Revlet Admin Center',
    'RevletMail',
    'Revlet Platform',
    'business email administration',
    'custom domain email',
    'email migration',
    'shared inboxes',
    'team access management',
  ],
  authors: [{ name: 'Revlet Platform', url: MARKETING_URL }],
  creator: 'Revlet Platform',
  publisher: 'Revlet Platform',
  manifest: '/manifest.json',
  formatDetection: { telephone: false, email: false, address: false },
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '48x48 32x32 16x16' },
      { url: '/favicon-48x48.png', type: 'image/png', sizes: '48x48' },
      { url: '/favicon-96x96.png', type: 'image/png', sizes: '96x96' },
      { url: '/favicon-144x144.png', type: 'image/png', sizes: '144x144' },
      { url: '/favicon-192x192.png', type: 'image/png', sizes: '192x192' },
      { url: '/favicon.svg', type: 'image/svg+xml', sizes: 'any' },
    ],
    shortcut: '/favicon.ico',
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  openGraph: {
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    type: 'website',
    url: SITE_URL,
    locale: 'en_US',
    siteName: SITE_NAME,
  },
  twitter: {
    card: 'summary_large_image',
    site: '@revletme',
    creator: '@revletme',
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
  },
  // Private by default: only public pages (login, signup, support) opt in to indexing.
  robots: {
    index: false,
    follow: true,
  },
  category: 'business',
  ...(googleSiteVerification ? { verification: { google: googleSiteVerification } } : {}),
};

// Entity graph that helps search engines and AI assistants understand who Revlet is
// and what it offers. Only facts that are true site-wide live here; page-specific
// markup (breadcrumbs, FAQs) lives in each public page's layout.
const siteSchema = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Organization',
      '@id': `${MARKETING_URL}/#organization`,
      name: 'Revlet',
      legalName: 'Revlet Platform',
      alternateName: ['Revlet Platform', 'RevletMail', 'Revlet Mail', 'Revlet Admin Center'],
      url: `${MARKETING_URL}/`,
      logo: {
        '@type': 'ImageObject',
        '@id': `${MARKETING_URL}/#logo`,
        url: `${MARKETING_URL}/brand/revlet-logo-512.png`,
        contentUrl: `${MARKETING_URL}/brand/revlet-logo-512.png`,
        width: 512,
        height: 512,
        encodingFormat: 'image/png',
        caption: 'Revlet Logo',
      },
      image: { '@id': `${MARKETING_URL}/#logo` },
      description:
        'Revlet Platform builds flat-rate business email infrastructure powered by Amazon Web Services, including RevletMail (mail.revlet.me), Revlet Admin Center (app.revlet.me), Revlet Migrator, and Draft-Only Mail MCP.',
      foundingDate: '2026-12',
      founder: { '@id': `${MARKETING_URL}/company/#shivam-yadav` },
      email: 'hello@revlet.me',
      publishingPrinciples: `${MARKETING_URL}/privacy/`,
      contactPoint: [
        {
          '@type': 'ContactPoint',
          email: 'hello@revlet.me',
          contactType: 'customer support',
          url: `${MARKETING_URL}/support/`,
          availableLanguage: ['English'],
        },
        {
          '@type': 'ContactPoint',
          email: 'hello@revlet.me',
          contactType: 'technical support',
          url: `${MARKETING_URL}/support/`,
          availableLanguage: ['English'],
        },
      ],
      sameAs: [
        'https://www.facebook.com/revletplatform',
        'https://www.instagram.com/revlet.me',
        'https://x.com/revletme',
        'https://www.linkedin.com/company/revletme',
      ],
      brand: [
        {
          '@type': 'Brand',
          name: 'Revlet',
          alternateName: 'Revlet Platform',
          url: `${MARKETING_URL}/`,
          logo: `${MARKETING_URL}/brand/revlet-logo-512.png`,
        },
        {
          '@type': 'Brand',
          name: 'RevletMail',
          alternateName: 'Revlet Mail',
          url: 'https://mail.revlet.me/login',
          logo: `${MARKETING_URL}/brand/revletmail-logo-512.png`,
        },
        {
          '@type': 'Brand',
          name: 'Revlet Admin Center',
          alternateName: 'Admin Center',
          url: `${SITE_URL}${PAGE_SEO.login.path}`,
          logo: `${SITE_URL}/favicon-512x512.png`,
        },
      ],
      owns: [
        { '@id': `${MARKETING_URL}/#software` },
        { '@id': `${SITE_URL}/#application` },
        { '@id': 'https://mail.revlet.me/#application' },
      ],
    },
    {
      '@type': 'Person',
      '@id': `${MARKETING_URL}/company/#shivam-yadav`,
      name: 'Shivam Yadav',
      jobTitle: 'Founder & Chief Architect',
      url: `${MARKETING_URL}/company/`,
      worksFor: { '@id': `${MARKETING_URL}/#organization` },
      sameAs: [
        'https://shivamyadav.com.np/',
        'https://www.linkedin.com/in/shivmco/',
        'https://x.com/shivmco',
        'https://github.com/codexshivam',
        'https://www.instagram.com/shvmco/',
        'https://www.facebook.com/shvmco',
      ],
    },
    {
      '@type': 'WebSite',
      '@id': `${SITE_URL}/#website`,
      name: SITE_NAME,
      alternateName: ['Admin Center', 'Revlet Admin Center', 'app.revlet.me'],
      url: `${SITE_URL}/`,
      description: SITE_DESCRIPTION,
      inLanguage: 'en-US',
      publisher: { '@id': `${MARKETING_URL}/#organization` },
    },
    {
      '@type': ['SoftwareApplication', 'WebApplication'],
      '@id': `${SITE_URL}/#application`,
      name: 'Revlet Admin Center',
      alternateName: ['Admin Center', 'Revlet Console'],
      url: `${SITE_URL}${PAGE_SEO.login.path}`,
      description: SITE_DESCRIPTION,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web browser',
      inLanguage: 'en',
      isAccessibleForFree: false,
      offers: [
        {
          '@type': 'Offer',
          name: 'Standard Plan',
          price: '4.99',
          priceCurrency: 'USD',
          availability: 'https://schema.org/InStock',
          url: `${MARKETING_URL}/pricing/`,
          description: 'Standard Plan ($4.99/mo USD · ₹400/mo INR in India): unlimited users, unlimited Shared Inboxes & Group Mails, 1,000 monthly outbound sends (hard stop), 25 aliases/user, and Draft-Only Mail MCP.',
        },
        {
          '@type': 'Offer',
          name: 'Pro Plan',
          price: '44.99',
          priceCurrency: 'USD',
          availability: 'https://schema.org/InStock',
          url: `${MARKETING_URL}/pricing/`,
          description: 'Pro Plan ($44.99/mo USD · ₹3,500/mo INR in India): unlimited users & aliases, 25,000 monthly outbound sends (hard stop), Legal Holds, eDiscovery, DLP, 90-day Quarantine, and 365-day SIEM logs.',
        },
      ],
      image: `${SITE_URL}/opengraph-image`,
      screenshot: `${SITE_URL}/opengraph-image`,
      publisher: { '@id': `${MARKETING_URL}/#organization` },
      author: { '@id': `${MARKETING_URL}/#organization` },
      isPartOf: { '@id': `${MARKETING_URL}/#software` },
      featureList: [
        'Professional business email on your own custom domain',
        'Unlimited users, aliases, Shared Inboxes, Group Mails, and organizational units',
        'Automated MX, SPF, 2048-bit DKIM, and DMARC domain verification',
        'Zero-downtime migration from Google Workspace, Microsoft 365, IMAP, and MBOX/EML archives',
        '14-day recovery window for deleted email accounts and paused workspaces',
        'DLP, 90-day Quarantine, Legal Holds, eDiscovery, and 365-day SIEM Audit Logs (Pro)',
        'Per-organization RBAC team roles, hardware passkeys, and Mail MCP policy governance',
      ],
    },
    {
      '@type': 'SiteNavigationElement',
      '@id': `${SITE_URL}/#nav-signup`,
      name: 'Get Started',
      description: 'Create your Revlet Admin Center workspace for custom-domain business email starting at $4.99/mo (₹400/mo in India).',
      url: `${SITE_URL}${PAGE_SEO.signup.path}`,
      isPartOf: { '@id': `${SITE_URL}/#website` },
    },
    {
      '@type': 'SiteNavigationElement',
      '@id': `${SITE_URL}/#nav-login`,
      name: 'Login',
      description: 'Sign in to Revlet Admin Center to manage business email, migrations, and team access.',
      url: `${SITE_URL}${PAGE_SEO.login.path}`,
      isPartOf: { '@id': `${SITE_URL}/#website` },
    },
  ],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const headersList = await headers();
  const cspNonce = headersList.get('x-csp-nonce') || undefined;

  return (
    <html lang="en" className={inter.variable} suppressHydrationWarning>
      <head>
        {/* Browsers hide the nonce attribute from hydration reads. */}
        <script nonce={cspNonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: themeBootstrapScript }} />
        <JsonLd data={siteSchema} nonce={cspNonce} />
      </head>
      <body className="font-body antialiased">
        <DevToolsGuard />
        <PointerEventsGuard />
        <RouteVitalsMonitor />
        <ThemeProvider>
          <NetworkStatusGate />
          <FirebaseClientProvider>
            <PersistentWorkspaceFrame>{children}</PersistentWorkspaceFrame>
            <MobileAppInstallPopup />
            <Toaster />
            <TelemetryConsentInitializer />
          </FirebaseClientProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
