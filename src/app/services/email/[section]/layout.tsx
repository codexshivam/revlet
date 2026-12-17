import type { Metadata } from 'next';
import { buildPageMetadata } from '@/lib/seo';

const SECTION_SEO: Record<string, { title: string; description: string }> = {
  users: {
    title: 'Email Accounts | Revlet Admin Center',
    description: 'Create, manage, suspend, and configure custom-domain business email accounts and aliases.',
  },
  groups: {
    title: 'Groups | Revlet Admin Center',
    description: 'Manage team distribution lists, mailing groups, and cross-domain group aliases.',
  },
  'shared-mailboxes': {
    title: 'Shared Inboxes | Revlet Admin Center',
    description: 'Provision delegated team mailboxes with full-access, send-as, or read-only permissions.',
  },
  suspended: {
    title: 'Paused & Deleted | Revlet Admin Center',
    description: 'Review paused, suspended, and soft-deleted email accounts within the 14-day recovery window.',
  },
  governance: {
    title: 'Security & Compliance | Revlet Admin Center',
    description: 'Configure Quarantine Console, outbound DLP rules, Transport rules, Legal Holds, and SIEM audit logs.',
  },
  billing: {
    title: 'Billing & Plan | Revlet Admin Center',
    description: 'Manage your RevletMail subscription, sending quotas, overages, and invoices.',
  },
  settings: {
    title: 'Email Settings | Revlet Admin Center',
    description: 'Verify domain DNS records, configure catch-all routing, IMAP/SMTP access, and retention policies.',
  },
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ section: string }>;
}): Promise<Metadata> {
  const { section } = await params;
  const entry = SECTION_SEO[section] || {
    title: 'Email Service | Revlet Admin Center',
    description: 'Manage custom-domain business email accounts, groups, shared inboxes, and settings.',
  };
  return buildPageMetadata(entry);
}

export default function EmailSectionLayout({ children }: { children: React.ReactNode }) {
  return children;
}
