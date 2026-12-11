'use client';

import { TelemetryConsentBanner } from './consent-banner';
import { setTelemetryConsent } from '@/firebase/telemetry';

export function TelemetryConsentInitializer() {
  return <TelemetryConsentBanner onReady={setTelemetryConsent} />;
}
