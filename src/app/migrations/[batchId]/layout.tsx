import { buildPageMetadata } from '@/lib/seo';

export const metadata = buildPageMetadata({
  title: 'Migration Details | Revlet Admin Center',
  description: 'Monitor real-time mailbox migration progress, MX cutover verification, delta syncs, and error logs.',
});

export default function MigrationBatchLayout({ children }: { children: React.ReactNode }) {
  return children;
}
