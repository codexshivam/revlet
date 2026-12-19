export const REVLET_MAIL_APP_CONFIG = {
  appName: 'Revlet Mail',
  packageId: 'revlet.mail.app',
  playStoreUrl:
    process.env.NEXT_PUBLIC_REVLET_MAIL_PLAY_STORE_URL?.trim() ||
    'https://play.google.com/store/apps/details?id=revlet.mail.app',
  appPageUrl: 'https://revlet.me/app/',
  iosComingSoon: true,
  promptEnabled: process.env.NEXT_PUBLIC_REVLET_MAIL_APP_PROMPT !== 'false',
  dismissStorageKey: 'revlet_admin_android_app_prompt_dismissed_at',
  dismissCooldownMs: 7 * 24 * 60 * 60 * 1000,
} as const;
