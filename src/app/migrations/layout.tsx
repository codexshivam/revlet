import { buildPageMetadata, PAGE_SEO } from '@/lib/seo';

export const metadata = buildPageMetadata(PAGE_SEO.migrations);

export default function MigrationsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
