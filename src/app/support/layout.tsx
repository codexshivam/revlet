import { Metadata } from 'next';
import { buildPageMetadata, PAGE_SEO } from '@/lib/seo';

export const metadata: Metadata = buildPageMetadata({
  ...PAGE_SEO.support,
  indexable: false,
});

export default function SupportLayout({ children }: { children: React.ReactNode }) {
  return children;
}
