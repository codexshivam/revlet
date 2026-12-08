"use client";

import React, { useEffect, useRef, useState } from "react";
import { useTheme } from "@/components/theme/theme-provider";

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          action?: string;
          theme?: "light" | "dark" | "auto";
          size?: "normal" | "compact" | "flexible";
          callback?: (token: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: () => void;
        }
      ) => string;
      reset: (widgetId: string) => void;
      remove: (widgetId: string) => void;
    };
  }
}

const TURNSTILE_SCRIPT_ID = "cf-turnstile-api-script";

function loadTurnstileScript(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (window.turnstile) return Promise.resolve(true);

  return new Promise((resolve) => {
    const existing = document.getElementById(TURNSTILE_SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      if (existing.dataset.loaded === "1") {
        resolve(Boolean(window.turnstile));
        return;
      }
      if (existing.dataset.failed === "1") {
        resolve(false);
        return;
      }
      existing.addEventListener("load", () => resolve(Boolean(window.turnstile)), { once: true });
      existing.addEventListener("error", () => resolve(false), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.id = TURNSTILE_SCRIPT_ID;
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => {
      script.dataset.loaded = "1";
      resolve(Boolean(window.turnstile));
    };
    script.onerror = () => {
      script.dataset.failed = "1";
      resolve(false);
    };
    document.head.appendChild(script);
  });
}

interface TurnstileWidgetProps {
  action: string;
  resetKey?: number;
  onToken: (token: string | null) => void;
}

export function TurnstileWidget({ action, resetKey = 0, onToken }: TurnstileWidgetProps) {
  const { ready, resolvedTheme } = useTheme();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const [loadFailed, setLoadFailed] = useState(false);

  const sitekey = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "").trim();

  useEffect(() => {
    if (!sitekey || !ready) return;
    let cancelled = false;
    setLoadFailed(false);
    onTokenRef.current(null);

    loadTurnstileScript().then((loaded) => {
      if (cancelled) return;
      if (!loaded || !containerRef.current || !window.turnstile) {
        setLoadFailed(true);
        onTokenRef.current(null);
        return;
      }
      if (widgetIdRef.current) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {}
        widgetIdRef.current = null;
      }
      widgetIdRef.current = window.turnstile.render(containerRef.current, {
        sitekey,
        action,
        theme: resolvedTheme,
        size: "flexible",
        callback: (token) => onTokenRef.current(token),
        "expired-callback": () => onTokenRef.current(null),
        "error-callback": () => onTokenRef.current(null),
      });
    });

    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current);
        } catch {}
        widgetIdRef.current = null;
      }
    };
  }, [sitekey, action, ready, resolvedTheme]);

  useEffect(() => {
    if (resetKey > 0 && widgetIdRef.current && window.turnstile) {
      onTokenRef.current(null);
      try {
        window.turnstile.reset(widgetIdRef.current);
      } catch {}
    }
  }, [resetKey]);

  if (!sitekey) {
    return (
      <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
        Security verification is not configured for this environment.
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
        Could not load security verification. Disable content blockers or refresh the page to continue.
      </div>
    );
  }

  return <div ref={containerRef} className="min-h-[65px] w-full" />;
}
