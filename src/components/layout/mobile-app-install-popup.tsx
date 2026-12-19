'use client';

import React, { useEffect, useState } from 'react';
import { X, Smartphone, ExternalLink } from 'lucide-react';
import { REVLET_MAIL_APP_CONFIG } from '@/lib/mobile-app-config';

function isAndroidMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/RevletMailMobile/i.test(ua)) return false;
  return /Android/i.test(ua);
}

export function MobileAppInstallPopup() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!REVLET_MAIL_APP_CONFIG.promptEnabled) return;
    if (!isAndroidMobileBrowser()) return;

    try {
      const dismissedAt = Number(
        window.localStorage.getItem(REVLET_MAIL_APP_CONFIG.dismissStorageKey) || '0'
      );
      if (
        Number.isFinite(dismissedAt) &&
        dismissedAt > 0 &&
        Date.now() - dismissedAt < REVLET_MAIL_APP_CONFIG.dismissCooldownMs
      ) {
        return;
      }
    } catch {
      // Ignore storage access errors in restricted webviews.
    }

    setVisible(true);
  }, []);

  const dismiss = () => {
    setVisible(false);
    try {
      window.localStorage.setItem(
        REVLET_MAIL_APP_CONFIG.dismissStorageKey,
        String(Date.now())
      );
    } catch {
      // Ignore storage write errors.
    }
  };

  if (!visible) return null;

  return (
    <div
      role="dialog"
      aria-label="Introducing Revlet Mail App"
      className="fixed inset-x-3 bottom-3 z-[120] mx-auto max-w-md rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-xl"
    >
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground">
          <Smartphone className="h-5 w-5" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-medium text-muted-foreground">
                Introducing Revlet Mail App
              </p>
              <h2 className="text-sm font-semibold text-foreground">
                Get Revlet Mail for Android
              </h2>
            </div>
            <button
              type="button"
              onClick={dismiss}
              aria-label="Dismiss app prompt"
              className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Read mail, switch accounts, and receive instant notifications in the native Android app. App Store coming soon.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <a
              href={REVLET_MAIL_APP_CONFIG.playStoreUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-semibold text-primary-foreground hover:opacity-90"
            >
              <span>Get on Google Play</span>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
            <a
              href={REVLET_MAIL_APP_CONFIG.appPageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center rounded-lg border border-border px-3 text-xs font-medium text-foreground hover:bg-muted"
            >
              Learn more
            </a>
            <button
              type="button"
              onClick={dismiss}
              className="inline-flex h-9 items-center px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
