'use client';

import { useEffect, useState } from 'react';

const TELEMETRY_CONSENT_KEY = 'revlet_cookie_preferences_v1';
const PRIVACY_VERSION = '2026-11-24';

interface ConsentPreferences {
  telemetry: boolean;
  updatedAt: string;
  policyVersion: string;
}

function readPreferences(): ConsentPreferences {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { telemetry: true, updatedAt: '', policyVersion: PRIVACY_VERSION };
  }
  try {
    const raw = window.localStorage.getItem(TELEMETRY_CONSENT_KEY);
    if (!raw) return { telemetry: true, updatedAt: '', policyVersion: PRIVACY_VERSION };
    const parsed = JSON.parse(raw);
    return {
      telemetry: !(parsed && typeof parsed === 'object' && parsed.telemetry === false),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      policyVersion: typeof parsed.policyVersion === 'string' ? parsed.policyVersion : PRIVACY_VERSION,
    };
  } catch {
    return { telemetry: true, updatedAt: '', policyVersion: PRIVACY_VERSION };
  }
}

function writePreferences(prefs: ConsentPreferences): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(TELEMETRY_CONSENT_KEY, JSON.stringify(prefs));
  } catch {
    // Non-fatal
  }
}

export function TelemetryConsentBanner({
  onReady,
}: {
  onReady?: (consented: boolean) => void;
}) {
  const [prefs, setPrefs] = useState<ConsentPreferences>(() => readPreferences());
  const [show, setShow] = useState(typeof window === 'undefined' ? false : true);

  useEffect(() => {
    // Only show banner if no preference recorded yet
    if (typeof window === 'undefined') return;
    const existing = readPreferences();
    setPrefs(existing);
    // If user already expressed a preference, banner is hidden but consent state is known
    if (existing.updatedAt) {
      setShow(false);
      onReady?.(existing.telemetry);
    }
  }, [onReady]);

  const accept = () => {
    const next: ConsentPreferences = {
      telemetry: true,
      updatedAt: new Date().toISOString(),
      policyVersion: PRIVACY_VERSION,
    };
    writePreferences(next);
    setPrefs(next);
    setShow(false);
    onReady?.(true);
    // Dispatch event so telemetry module can re-init if needed
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('revlet-telemetry-consent-changed', { detail: { telemetry: true } }));
    }
  };

  const reject = () => {
    const next: ConsentPreferences = {
      telemetry: false,
      updatedAt: new Date().toISOString(),
      policyVersion: PRIVACY_VERSION,
    };
    writePreferences(next);
    setPrefs(next);
    setShow(false);
    onReady?.(false);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('revlet-telemetry-consent-changed', { detail: { telemetry: false } }));
    }
  };

  const customize = () => {
    // Customize defaults to reject (telemetry off), user can opt-in
    reject();
  };

  if (!show) return null;

  return (
    <div
      className="fixed bottom-0 left-0 right-0 z-50 bg-white border-t border-slate-200 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-6 shadow-lg"
      role="dialog"
      aria-modal="true"
      aria-label="Cookie and telemetry preferences"
    >
      <div className="max-w-2xl mx-auto space-y-4">
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-slate-900">Cookies and telemetry</h3>
          <p className="text-xs text-slate-600 leading-relaxed">
            We use Firebase Analytics and Performance Monitoring to understand how the app is used and to fix errors.
            No personal data (email, name, or message content) is sent to analytics. You can choose whether to allow
            this. You can change your choice anytime in Account Settings.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex items-center gap-2">
            <input
              id="telemetry-accept"
              type="checkbox"
              checked={prefs.telemetry}
              onChange={() => {}}
              className="mt-1 h-4 w-4 rounded border-slate-300 text-primary focus:ring-primary"
              readOnly
            />
            <label
              htmlFor="telemetry-accept"
              className="text-xs text-slate-600 leading-relaxed cursor-pointer select-none"
            >
              Allow telemetry (analytics + crash reporting)
            </label>
          </div>
          <div className="flex gap-2">
            <button
              onClick={reject}
              className="text-xs text-slate-600 hover:text-slate-900 underline underline-offset-2"
            >
              Reject
            </button>
            <button
              onClick={accept}
              className="text-xs bg-primary text-white px-3 py-1.5 rounded hover:bg-primary/90"
            >
              Accept
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
