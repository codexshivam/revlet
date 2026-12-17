/**
 * Visible FAQ content for the Help & Support page.
 * The same array powers the on-page FAQ list and FAQPage structured data.
 */
export const SUPPORT_FAQS = [
  {
    q: 'What is Revlet Admin Center?',
    a: 'Revlet Admin Center is the email administration console for RevletMail (powered by Revlet Platform). It lets you provision custom-domain mailboxes, shared inboxes, groups, security policies, and zero-downtime mail migrations from one place.',
  },
  {
    q: 'How do I activate business email on my own domain?',
    a: 'Add your organization domain in Revlet Admin Center, publish the provided MX, SPF, DKIM, and DMARC records at your domain registrar or DNS provider, verify them in Setup, and activate Email Service.',
  },
  {
    q: 'Can I migrate existing email from Google Workspace, Microsoft 365, or IMAP?',
    a: 'Yes. Open Data Migration in the sidebar to run a guided, zero-downtime migration from Google Workspace (Domain-Wide Delegation), Microsoft 365, any IMAP server, or .mbox / .eml archives with incremental delta syncs.',
  },
  {
    q: 'Can I control what each administrator can access?',
    a: 'Yes. Invite colleagues with role presets or granular permissions across Email Service, Data Migration, Security & Compliance, and Help Desk—without sharing root credentials.',
  },
  {
    q: 'What happens if an email account is deleted by mistake?',
    a: 'Deleted accounts enter a 14-day recovery window and can be restored from Paused & Deleted before permanent purge.',
  },
  {
    q: 'What is the difference between Free and Pro support?',
    a: 'Free plans include self-service documentation and standard best-effort ticket support (24–48 business hours). Pro plans unlock Priority Support with a < 4 business hour response target and dedicated migration & deliverability escalation.',
  },
] as const;
