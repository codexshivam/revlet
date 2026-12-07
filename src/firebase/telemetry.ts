'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { FirebaseApp, getApps, initializeApp } from 'firebase/app';
import { Auth, onAuthStateChanged } from 'firebase/auth';
import {
  Analytics,
  initializeAnalytics,
  isSupported as isAnalyticsSupported,
  logEvent,
  setUserId,
  setUserProperties,
  setAnalyticsCollectionEnabled as firebaseSetAnalyticsCollectionEnabled,
} from 'firebase/analytics';
import {
  Crashlytics,
  getCrashlytics,
  recordError,
  log as crashlyticsLog,
  breadcrumbs,
  flush,
} from 'firebase/crashlytics';
import { FirebasePerformance, getPerformance, trace as createPerfTrace } from 'firebase/performance';
import { firebaseConfig } from './config';

type TelemetryHandles = {
  analytics: Analytics | null;
  performance: FirebasePerformance | null;
  crashlytics: Crashlytics | null;
};

let analyticsInstance: Analytics | null = null;
let performanceInstance: FirebasePerformance | null = null;
let crashlyticsInstance: Crashlytics | null = null;
let initPromise: Promise<TelemetryHandles> | null = null;
let currentTelemetryUid: string | null = null;
let flushListenersAttached = false;
let telemetryConsented = true; // enabled by default; users can opt out in Settings

const TELEMETRY_CONSENT_KEY = 'revlet_cookie_preferences_v1';

// Load persisted consent on module load (client-side only)
if (typeof window !== 'undefined' && window.localStorage) {
  telemetryConsented = readTelemetryConsent();
}

function readTelemetryConsent(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return true;
  try {
    const raw = window.localStorage.getItem(TELEMETRY_CONSENT_KEY);
    if (!raw) return true;
    const parsed = JSON.parse(raw);
    return !(parsed && typeof parsed === 'object' && parsed.telemetry === false);
  } catch {
    return true;
  }
}

function writeTelemetryConsent(enabled: boolean, policyVersion: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const payload = {
      telemetry: enabled,
      updatedAt: new Date().toISOString(),
      policyVersion,
    };
    window.localStorage.setItem(TELEMETRY_CONSENT_KEY, JSON.stringify(payload));
  } catch {
    // Non-fatal: storage may be blocked
  }
}

/**
 * Returns whether telemetry is enabled (on by default; user can opt out in Settings).
 */
export function hasTelemetryConsent(): boolean {
  return telemetryConsented;
}

/**
 * Sets telemetry consent and persists it. When disabled, Firebase Analytics
 * collection is turned off so no data is sent to Google.
 */
export function setTelemetryConsent(enabled: boolean, policyVersion = COMPLIANCE_PRIVACY_VERSION): void {
  telemetryConsented = enabled;
  writeTelemetryConsent(enabled, policyVersion);
  if (analyticsInstance) {
    try {
      firebaseSetAnalyticsCollectionEnabled(analyticsInstance, enabled);
    } catch {
      // Non-fatal
    }
  }
  if (performanceInstance) {
    try {
      performanceInstance.dataCollectionEnabled = enabled;
    } catch {
      // Non-fatal
    }
  }
  if (enabled && (!analyticsInstance || !performanceInstance)) {
    initPromise = null;
    void initFirebaseTelemetry();
  }
}

const COMPLIANCE_PRIVACY_VERSION = '2026-11-24';

export interface CrashReportMeta {
  fatal?: boolean;
  component?: string;
  digest?: string;
  userId?: string;
  orgId?: string;
  extra?: Record<string, unknown>;
}

function isSensitiveRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname.startsWith('/auth/action') || pathname.startsWith('/invite/');
}

function sanitizePathname(pathname: string): string {
  return pathname
    .replace(/^\/invite\/[^/?#]+/i, '/invite/[token]')
    .replace(/^\/orgs\/[^/?#]+/i, '/orgs/[orgKey]');
}

function redactTelemetryText(input: string): string {
  return input
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/(oobCode|token|code|key|secret)=([^&\s]+)/gi, '$1=[redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted-jwt]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[redacted-hex]');
}

function getOrInitApp(app?: FirebaseApp): FirebaseApp | null {
  if (app) return app;
  const existing = getApps()[0];
  if (existing) return existing;
  if (firebaseConfig.apiKey && firebaseConfig.appId) {
    try {
      return initializeApp(firebaseConfig);
    } catch {
      return null;
    }
  }
  return null;
}

function getOrInitCrashlytics(app?: FirebaseApp): Crashlytics | null {
  if (typeof window === 'undefined') return null;
  if (crashlyticsInstance) return crashlyticsInstance;
  const targetApp = getOrInitApp(app);
  if (!targetApp) return null;
  try {
    crashlyticsInstance = getCrashlytics(targetApp, {
      appVersion: process.env.NEXT_PUBLIC_APP_VERSION || '0.1.0',
      captureUnhandledErrors: telemetryConsented,
      features: [breadcrumbs()],
      customAttributes: {
        app: 'app.revlet.me',
        host: window.location.hostname || 'app.revlet.me',
        environment: process.env.NODE_ENV || 'production',
      },
    });
    if (!flushListenersAttached) {
      flushListenersAttached = true;
      const flushQueuedReports = () => {
        if (crashlyticsInstance) {
          void flush(crashlyticsInstance).catch(() => {});
        }
      };
      window.addEventListener('pagehide', flushQueuedReports);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          flushQueuedReports();
        }
      });
    }
  } catch (err) {
    if (process.env.NODE_ENV !== 'production') {
      console.warn('[Crashlytics] Initialization skipped:', err);
    }
  }
  return crashlyticsInstance;
}

/**
 * Records a lightweight diagnostic breadcrumb in Firebase Crashlytics.
 */
export function recordCrashlyticsLog(
  message: string,
  attributes?: Record<string, string | number | boolean>
): void {
  if (typeof window === 'undefined') return;
  const crashlytics = getOrInitCrashlytics();
  if (!crashlytics) return;
  try {
    crashlyticsLog(crashlytics, redactTelemetryText(message).slice(0, 200), attributes);
  } catch {
    // Non-fatal
  }
}

/**
 * Initializes Firebase Crashlytics, Firebase Performance Monitoring, and
 * Firebase Analytics in browser environments (deduplicated via shared promise).
 */
export async function initFirebaseTelemetry(app?: FirebaseApp): Promise<TelemetryHandles> {
  if (typeof window === 'undefined') {
    return { analytics: null, performance: null, crashlytics: null };
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const targetApp = getOrInitApp(app);
    if (!targetApp) {
      return { analytics: null, performance: null, crashlytics: null };
    }

    // 1. Initialize Firebase Crashlytics (Web SDK — automatic unhandled error & breadcrumb capture)
    const crashlytics = getOrInitCrashlytics(targetApp);

    // 2. Initialize Firebase Performance Monitoring (only with consent)
    if (!performanceInstance && telemetryConsented) {
      try {
        performanceInstance = getPerformance(targetApp);
      } catch {
        // Ignore in unsupported environments (e.g. headless/SSR)
      }
    }

    // 3. Initialize Firebase Analytics with automatic page_view disabled so raw query/token URLs never leak
    // Only initialize when the user has consented to telemetry.
    if (!analyticsInstance && telemetryConsented) {
      try {
        const supported = await isAnalyticsSupported();
        if (supported) {
          analyticsInstance = initializeAnalytics(targetApp, {
            config: { send_page_view: false },
          });
          // Apply current consent state immediately
          try {
            firebaseSetAnalyticsCollectionEnabled(analyticsInstance, telemetryConsented);
          } catch {
            // Non-fatal
          }
        }
      } catch {
        // Ignore if blocked by content blockers or unsupported browser
      }
    }

    return {
      analytics: analyticsInstance,
      performance: performanceInstance,
      crashlytics,
    };
  })();

  return initPromise;
}

/**
 * Logs a custom event to Firebase Analytics when available.
 */
export function trackAnalyticsEvent(
  eventName: string,
  eventParams?: Record<string, unknown>
): void {
  if (typeof window === 'undefined' || !analyticsInstance) return;
  try {
    logEvent(analyticsInstance, eventName, eventParams);
  } catch {
    // Non-fatal
  }
}

/**
 * Associates the current authenticated user (opaque UID only) with Firebase Analytics.
 */
export function setTelemetryUser(
  userId: string | null,
  properties?: Record<string, string>
): void {
  currentTelemetryUid = userId;
  if (typeof window === 'undefined' || !analyticsInstance) return;
  try {
    setUserId(analyticsInstance, userId);
    if (properties) {
      setUserProperties(analyticsInstance, properties);
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Reports an exception/crash to Firebase Crashlytics (`recordError`) and
 * Firebase Analytics (`exception` event) with PII/token redaction.
 */
export function reportCrashException(
  error: unknown,
  meta: CrashReportMeta = {}
): void {
  if (typeof window === 'undefined') return;

  const errObj =
    error instanceof Error
      ? error
      : new Error(typeof error === 'string' ? error : 'Unknown application error');

  const safeMessage = redactTelemetryText(errObj.message || 'Unknown');
  const description = `${errObj.name || 'Error'}: ${safeMessage}`.slice(0, 150);
  const fatal = Boolean(meta.fatal);

  const crashlytics = getOrInitCrashlytics();
  if (crashlytics) {
    try {
      const attrs: Record<string, string | number | boolean> = {
        app: 'app.revlet.me',
        fatal,
        component: meta.component || 'runtime',
        pathname: sanitizePathname(window.location.pathname || '/'),
      };
      const digest = meta.digest || (errObj as Error & { digest?: string }).digest;
      if (digest) attrs.digest = String(digest).slice(0, 120);
      const resolvedUid = meta.userId || currentTelemetryUid;
      if (resolvedUid) attrs.userId = String(resolvedUid).slice(0, 128);

      let orgId = meta.orgId || '';
      if (!orgId) {
        try {
          if (typeof sessionStorage !== 'undefined') {
            for (let i = 0; i < sessionStorage.length; i++) {
              const k = sessionStorage.key(i);
              if (k && k.startsWith('revlet_active_org:')) {
                orgId = sessionStorage.getItem(k) || '';
                if (orgId) break;
              }
            }
          }
        } catch {
          // Ignore restricted sessionStorage SecurityError
        }
      }
      if (orgId) attrs.orgId = String(orgId).slice(0, 128);

      if (meta.extra) {
        for (const [key, val] of Object.entries(meta.extra)) {
          if (typeof val === 'string') {
            attrs[key.slice(0, 40)] = redactTelemetryText(val).slice(0, 120);
          } else if (typeof val === 'number' || typeof val === 'boolean') {
            attrs[key.slice(0, 40)] = val;
          }
        }
      }

      const sanitizedErr = new Error(safeMessage);
      sanitizedErr.name = errObj.name || 'Error';
      sanitizedErr.stack = errObj.stack ? redactTelemetryText(errObj.stack) : undefined;
      recordError(crashlytics, sanitizedErr, attrs);
      // Flush immediately so both fatal and handled non-fatal issues upload reliably before tab navigation/close
      void flush(crashlytics).catch(() => {});
    } catch {
      // Non-fatal
    }
  }

  if (analyticsInstance) {
    try {
      logEvent(analyticsInstance, 'exception', {
        description,
        fatal,
        component: meta.component || 'unknown',
      });
    } catch {
      // Non-fatal
    }
  }
}

/**
 * Measures an asynchronous operation using a custom Firebase Performance Monitoring trace.
 */
export async function measurePerformanceTrace<T>(
  traceName: string,
  operation: () => Promise<T>,
  attributes?: Record<string, string>
): Promise<T> {
  if (typeof window === 'undefined' || !performanceInstance) {
    return operation();
  }

  let perfTrace: ReturnType<typeof createPerfTrace> | null = null;
  try {
    perfTrace = createPerfTrace(performanceInstance, traceName);
    if (attributes) {
      for (const [k, v] of Object.entries(attributes)) {
        perfTrace.putAttribute(k, String(v).slice(0, 100));
      }
    }
    perfTrace.start();
  } catch {
    perfTrace = null;
  }

  try {
    const result = await operation();
    perfTrace?.putAttribute('status', 'ok');
    return result;
  } catch (err) {
    perfTrace?.putAttribute('status', 'error');
    throw err;
  } finally {
    try {
      perfTrace?.stop();
    } catch {
      // Ignore trace stop errors
    }
  }
}

/**
 * React component that initializes Firebase Analytics, Performance Monitoring,
 * and Crashlytics on non-sensitive routes, tracks App Router page views,
 * and binds opaque Firebase UIDs to Analytics sessions.
 */
export function FirebaseTelemetryObserver({ app, auth }: { app: FirebaseApp; auth?: Auth }) {
  const pathname = usePathname();

  // Always initialize Crashlytics eagerly on mount (including auth/invite routes)
  // so unhandled browser exceptions and promise rejections are captured everywhere.
  useEffect(() => {
    getOrInitCrashlytics(app);
  }, [app]);

  useEffect(() => {
    if (!pathname) return;
    const safePath = sanitizePathname(pathname);
    recordCrashlyticsLog(`Route: ${safePath}`, { pathname: safePath });

    if (isSensitiveRoute(pathname)) return;
    let cancelled = false;

    // Only init telemetry (Analytics/Performance) when the user has consented.
    // Crashlytics is initialized eagerly regardless (error diagnostics are essential).
    if (telemetryConsented) {
      void initFirebaseTelemetry(app).then(({ analytics }) => {
        if (cancelled || !analytics) return;
        try {
          const sanitizedLocation = `${window.location.origin}${safePath}`;
          logEvent(analytics, 'page_view', {
            page_path: safePath,
            page_location: sanitizedLocation,
            page_title: document.title,
          });
        } catch {
          // Non-fatal
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [app, pathname]);

  useEffect(() => {
    if (!auth) return;
    return onAuthStateChanged(auth, (firebaseUser) => {
      setTelemetryUser(firebaseUser?.uid ?? null);
    });
  }, [auth]);

  return null;
}
