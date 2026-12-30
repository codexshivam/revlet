import type { Metadata } from 'next';

export const SITE_URL = 'https://app.revlet.me';
export const MARKETING_URL = 'https://revlet.me';
export const SITE_NAME = 'Revlet Admin Center';
export const SITE_TITLE = 'Admin Center | Revlet Mail';
export const SITE_DESCRIPTION =
  'Use the Revlet Admin Center to connect your domain, set up business email, migrate existing mail and manage access for your team.';

export const PAGE_SEO = {
  login: {
    path: '/login',
    title: 'Admin Center Sign In | Revlet Mail',
    description:
      'Sign in to the Revlet Admin Center to manage domains, create mailboxes, control team access and track email migrations.',
    label: 'Admin Center Sign In',
    ogHeadline: 'Manage your team’s email',
  },
  signup: {
    path: '/signup',
    title: 'Set Up Business Email | Revlet Mail',
    description:
      'Create your Revlet Mail account, connect your domain and add mailboxes for your team. Each plan covers unlimited users in one organization.',
    label: 'Set Up Business Email',
    ogHeadline: 'Use your domain for email',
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
