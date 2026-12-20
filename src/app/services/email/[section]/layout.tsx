import type { Metadata } from 'next';
import { buildPageMetadata } from '@/lib/seo';

const SECTION_SEO: Record<string, { title: string; description: string }> = {
  users: {
    title: 'Users & Alias | Revlet Admin Center',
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
  logs: {
    title: 'Email logs | Revlet Admin Center',
    description: 'Investigate recipient delivery status and review mail events.',
  },
  governance: {
    title: 'Security & Compliance | Revlet Admin Center',
    description: 'Configure Quarantine Console, outbound DLP rules, Transport rules, Legal Holds, and SIEM audit logs.',
  },
  billing: {
    title: 'Usage & Subscription | Revlet Admin Center',
    description: 'Check daily and monthly sending usage, review plan limits and manage your RevletMail subscription.',
  },
  'api-tools': {
    title: 'Email Settings | Revlet Admin Center',
    description: 'Manage MCP access and connect mail clients.',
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
  const slug = section === 'shared' ? 'shared-mailboxes' :
    ['routing', 'domains'].includes(section) ? 'settings' : section;
  const entry = Object.hasOwn(SECTION_SEO, slug) ? SECTION_SEO[slug] : {
    title: 'Email Setup | Revlet Admin Center',
    description: 'Manage custom-domain business email accounts, groups, shared inboxes, and settings.',
  };
  return buildPageMetadata(entry);
}

export default function EmailSectionLayout({ children }: { children: React.ReactNode }) {
  return children;
}
