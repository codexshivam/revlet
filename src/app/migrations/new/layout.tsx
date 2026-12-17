import { buildPageMetadata } from '@/lib/seo';

export const metadata = buildPageMetadata({
  title: 'Guided Mail Migration | Revlet Admin Center',
  description: 'Connect Google Workspace, Microsoft 365, IMAP, or email archives and launch a zero-downtime migration.',
});

export default function NewMigrationLayout({ children }: { children: React.ReactNode }) {
  return children;
}
