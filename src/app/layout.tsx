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
      { url: '/favicon.ico', sizes: '48x48' },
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
      name: 'Revlet Platform',
      legalName: 'Revlet Platform',
      alternateName: ['Revlet', 'Revlet Cloud', 'RevletMail', 'Revlet Mail', 'Revlet Console'],
      url: `${MARKETING_URL}/`,
      logo: {
        '@type': 'ImageObject',
        '@id': `${MARKETING_URL}/#logo`,
        url: `${MARKETING_URL}/favicon-512x512.png`,
        contentUrl: `${MARKETING_URL}/favicon-512x512.png`,
        width: 512,
        height: 512,
        caption: 'Revlet Platform',
      },
      image: { '@id': `${MARKETING_URL}/#logo` },
      description:
        'Revlet Platform is the parent platform behind RevletMail and Revlet Admin Center, unifying custom-domain business email, zero-downtime migration, shared inboxes, and enterprise governance.',
      foundingDate: '2024',
      founder: { '@id': `${MARKETING_URL}/about/#shivam-yadav` },
      email: 'hello@revlet.me',
      publishingPrinciples: `${MARKETING_URL}/privacy/`,
      contactPoint: [
        {
          '@type': 'ContactPoint',
          email: 'hello@revlet.me',
          contactType: 'customer support',
          url: `${MARKETING_URL}/contact/`,
          availableLanguage: ['English'],
        },
        {
          '@type': 'ContactPoint',
          email: 'hello@revlet.me',
          contactType: 'technical support',
          url: `${SITE_URL}${PAGE_SEO.support.path}`,
          availableLanguage: ['English'],
        },
      ],
      sameAs: [
        'https://www.instagram.com/revlet.me',
        'https://www.facebook.com/revletplatform',
        'https://x.com/revletme',
        'https://www.linkedin.com/company/revlet',
        'https://github.com/codexshivam/revlet',
      ],
      brand: [
        {
          '@type': 'Brand',
          name: 'Revlet Platform',
          alternateName: 'Revlet',
          url: `${MARKETING_URL}/`,
          logo: `${MARKETING_URL}/favicon-512x512.png`,
        },
        {
          '@type': 'Brand',
          name: 'Revlet Admin Center',
          alternateName: 'Admin Center',
          url: `${SITE_URL}${PAGE_SEO.login.path}`,
          logo: `${SITE_URL}/favicon-512x512.png`,
        },
        {
          '@type': 'Brand',
          name: 'RevletMail',
          alternateName: 'Revlet Mail',
          url: 'https://mail.revlet.me/login',
          logo: 'https://mail.revlet.me/favicon-512x512.png',
        },
      ],
      owns: [
        { '@id': `${MARKETING_URL}/#application` },
        { '@id': `${SITE_URL}/#application` },
        { '@id': 'https://mail.revlet.me/#application' },
      ],
    },
    {
      '@type': 'Person',
      '@id': `${MARKETING_URL}/about/#shivam-yadav`,
      name: 'Shivam Yadav',
      jobTitle: 'Founder & Chief Architect',
      url: `${MARKETING_URL}/about/`,
      worksFor: { '@id': `${MARKETING_URL}/#organization` },
      sameAs: [
        'https://shivm.co/',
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
      url: `${SITE_URL}${PAGE_SEO.login.path}`,
      description: SITE_DESCRIPTION,
      inLanguage: 'en-US',
      publisher: { '@id': `${MARKETING_URL}/#organization` },
    },
    {
      '@type': ['SoftwareApplication', 'WebApplication'],
      '@id': `${SITE_URL}/#application`,
      name: 'Revlet Admin Center',
      url: `${SITE_URL}${PAGE_SEO.login.path}`,
      description: SITE_DESCRIPTION,
      applicationCategory: 'BusinessApplication',
      operatingSystem: 'Web browser',
      inLanguage: 'en',
      isAccessibleForFree: false,
      offers: {
        '@type': 'Offer',
        price: '4.99',
        priceCurrency: 'USD',
        availability: 'https://schema.org/InStock',
        url: `${MARKETING_URL}/pricing/`,
        description: 'Standard Plan ($4.99/mo · ₹400/mo IN/NP): up to 1,000 mailboxes, 1,000 sends/month, and guided mail migration.',
      },
      image: `${SITE_URL}/opengraph-image`,
      screenshot: `${SITE_URL}/opengraph-image`,
      publisher: { '@id': `${MARKETING_URL}/#organization` },
      author: { '@id': `${MARKETING_URL}/#organization` },
      isPartOf: { '@id': `${MARKETING_URL}/#application` },
      featureList: [
        'Professional email on your own domain',
        'Aliases, shared inboxes, groups, and organizational units',
        'Automated SPF, DKIM, and DMARC domain verification',
        'Zero-downtime migration from Google Workspace, Microsoft 365, IMAP, and archives',
        '14-day recovery for deleted email accounts',
        'DLP, Quarantine, Legal Holds, and SIEM Audit Logs',
        'Per-organization team roles and permissions',
      ],
    },
    {
      '@type': 'SiteNavigationElement',
      '@id': `${SITE_URL}/#nav-signup`,
      name: 'Get Started',
      description: 'Create your Revlet Admin Center account for custom-domain business email starting at $4.99/mo (₹400/mo in India & Nepal).',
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
    {
      '@type': 'SiteNavigationElement',
      '@id': `${SITE_URL}/#nav-support`,
      name: 'Help & Support',
      description: 'Best-in-class support and a guided approach to Revlet Platform products, DNS, and RevletMail.',
      url: `${SITE_URL}${PAGE_SEO.support.path}`,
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
            <Toaster />
            <TelemetryConsentInitializer />
          </FirebaseClientProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
