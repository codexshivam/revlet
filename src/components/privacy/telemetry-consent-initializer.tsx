'use client';

import { useEffect, useState } from 'react';
import { TelemetryConsentBanner } from './consent-banner';
import { setTelemetryConsent, hasTelemetryConsent } from '@/firebase/telemetry';

export function TelemetryConsentInitializer() {
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (initialized) return;
    // Apply any previously stored consent to the telemetry module
    const consented = hasTelemetryConsent();
    setTelemetryConsent(consented, undefined);
    setInitialized(true);
  }, [initialized]);

  return <TelemetryConsentBanner onReady={(consented) => setTelemetryConsent(consented)} />;
}
