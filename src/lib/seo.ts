import type { Metadata } from 'next';

export const SITE_URL = 'https://app.revlet.me';
export const MARKETING_URL = 'https://revlet.me';
export const SITE_NAME = 'Revlet Admin Center';
export const SITE_TITLE = 'Dashboard | Revlet Admin Center';
export const SITE_DESCRIPTION =
  'Manage custom-domain business email (RevletMail), zero-downtime mail migration, shared inboxes, and secure team access — powered by Revlet Platform.';

export const PAGE_SEO = {
  login: {
    path: '/login',
    title: 'Sign In | Revlet Admin Center',
    description:
      'Sign in to Revlet Admin Center to manage custom-domain RevletMail accounts, shared inboxes, mail migrations, and passkey security controls.',
    ogTitle: 'Sign in to Revlet Admin Center',
    ogDescription: 'Your business email, migrations, and team — managed from one secure console.',
    ogEyebrow: 'Sign In',
    ogHeadline: 'Enterprise email administration, calm and unified.',
  },
  signup: {
    path: '/signup',
    title: 'Get Started Free | Revlet Admin Center',
    description:
      'Create your free Revlet Admin Center account in minutes. Get up to 1,000 custom-domain business email mailboxes, guided migration, and team access at $0/mo.',
    ogTitle: 'Get started free with Revlet Admin Center',
    ogDescription: 'Up to 1,000 custom mailboxes, guided migration, and team access — free at $0/mo.',
    ogEyebrow: 'Get Started Free',
    ogHeadline: 'Business email administration, free for up to 1,000 seats.',
  },
  support: {
    path: '/support',
    title: 'Help & Support | Revlet Admin Center',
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
    title: 'Email Service | Revlet Admin Center',
    description: 'Manage business email accounts, groups, shared inboxes, compliance, and billing on your domain.',
  },
  migrations: {
    title: 'Data Migration | Revlet Admin Center',
    description: 'Migrate email with zero downtime from Google Workspace, Microsoft 365, IMAP servers, or archives.',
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
    title: 'Not Found Error',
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
      title: resolvedOgTitle,
      description: resolvedOgDescription,
    },
  };
}
