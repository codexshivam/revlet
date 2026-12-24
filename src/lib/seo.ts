import type { Metadata } from 'next';

export const SITE_URL = 'https://app.revlet.me';
export const MARKETING_URL = 'https://revlet.me';
export const SITE_NAME = 'Revlet Admin Center';
export const SITE_TITLE = 'Revlet Admin Center | Revlet Mail Business Email Console';
export const SITE_DESCRIPTION =
  'Manage Revlet Mail (RevletMail) custom-domain business email, zero-downtime mail migration, Shared Inboxes, and secure team access — powered by Revlet.';

export const PAGE_SEO = {
  login: {
    path: '/login',
    title: 'Sign In — Revlet Admin Center | Revlet Mail Console',
    description:
      'Sign in to Revlet Admin Center to manage Revlet Mail (RevletMail) custom-domain mailboxes, Shared Inboxes, migrations, and passkey security controls.',
    ogTitle: 'Sign in to Revlet Admin Center',
    ogDescription: 'Your Revlet Mail business email, migrations, and team — managed from one secure console.',
    ogEyebrow: 'Sign In',
    ogHeadline: 'Enterprise email administration, calm and unified.',
  },
  signup: {
    path: '/signup',
    title: 'Get Started — Revlet Mail | Business Email Setup',
    description:
      'Create your Revlet Admin Center workspace for Revlet Mail (RevletMail) custom-domain business email, unlimited users, and guided migration from $4.99/mo.',
    ogTitle: 'Get started with Revlet Admin Center',
    ogDescription: 'Custom-domain mailboxes, guided migration, and team access starting at $4.99/mo.',
    ogEyebrow: 'Get Started',
    ogHeadline: 'Business email administration, built for teams.',
  },
  support: {
    path: '/support',
    title: 'Support | Revlet Admin Center',
    description:
      'Get answers about RevletMail setup, domain verification, mail migration, and team access in Revlet Admin Center.',
    ogTitle: 'Revlet Admin Center Help & Support',
    ogDescription: 'Answers about business email, domain verification, migration, and team access.',
    ogEyebrow: 'Help & Support',
    ogHeadline: 'Answers and priority support, whenever your team needs it.',
  },
  accountHome: {
    title: 'Account Home | Revlet Admin Center',
    description: 'See all your organizations and email status at a glance, and switch between them in one click.',
  },
  email: {
    title: 'Email Setup | Revlet Admin Center',
    description: 'Connect your domain, verify mail records and set up RevletMail for your organization.',
  },
  migrations: {
    title: 'Data Migration | Revlet Admin Center',
    description: 'Plan and track email transfers from Google Workspace, Microsoft 365, IMAP servers, or archives.',
  },
  team: {
    title: 'Team Management | Revlet Admin Center',
    description: 'Invite your team and choose exactly what each administrator can access.',
  },
  settings: {
    title: 'Account Settings | Revlet Admin Center',
    description: 'Manage your profile, security preferences, and account settings in Revlet Admin Center.',
  },
  notFound: {
    title: 'Page Not Found | Revlet Admin Center',
    description: 'The page you are looking for does not exist or has moved.',
  },
} as const;

interface PageMetadataOptions {
  title: string;
  description: string;
  path?: string;
  indexable?: boolean;
  ogTitle?: string;
  ogDescription?: string;
}

export function buildPageMetadata({
  title,
  description,
  path,
  indexable = false,
  ogTitle,
  ogDescription,
}: PageMetadataOptions): Metadata {
  if (!indexable) {
    return {
      title: { absolute: title },
      description,
      openGraph: { title, description },
      twitter: { card: "summary", title, description },
      robots: { index: false, follow: false, googleBot: { index: false, follow: false } },
    };
  }

  const canonical = path ? `${SITE_URL}${path}` : SITE_URL;
  const resolvedOgTitle = ogTitle ?? title;
  const resolvedOgDescription = ogDescription ?? description;

  return {
    title: { absolute: title },
    description,
    alternates: { canonical },
    robots: {
      index: true,
      follow: true,
      googleBot: {
        index: true,
        follow: true,
        'max-image-preview': 'large',
        'max-snippet': -1,
      },
    },
    openGraph: {
      title: resolvedOgTitle,
      description: resolvedOgDescription,
      url: canonical,
      type: 'website',
      siteName: SITE_NAME,
    },
    twitter: {
      card: 'summary_large_image',
      site: '@revletme',
      creator: '@revletme',
      title: resolvedOgTitle,
      description: resolvedOgDescription,
    },
  };
}
