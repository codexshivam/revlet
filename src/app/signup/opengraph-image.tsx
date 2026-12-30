import { renderOgImage, OG_IMAGE_SIZE, OG_CONTENT_TYPE } from '@/lib/og-image';
import { PAGE_SEO } from '@/lib/seo';

const page = PAGE_SEO.signup;

export const alt = page.title;
export const size = OG_IMAGE_SIZE;
export const contentType = OG_CONTENT_TYPE;

export default function Image() {
  return renderOgImage({ eyebrow: page.label, headline: page.ogHeadline, subline: page.description });
}
