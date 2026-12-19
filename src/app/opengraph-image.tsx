import { renderOgImage, OG_IMAGE_SIZE, OG_CONTENT_TYPE } from '@/lib/og-image';
import { SITE_TITLE } from '@/lib/seo';

export const alt = SITE_TITLE;
export const size = OG_IMAGE_SIZE;
export const contentType = OG_CONTENT_TYPE;

export default function Image() {
  return renderOgImage({
    headline: 'Business email, migration, and team access — in one place.',
    subline: 'Custom-domain email (RevletMail), Shared Inboxes, Group Mails, Mail MCP, and compliance for your whole team.',
  });
}
