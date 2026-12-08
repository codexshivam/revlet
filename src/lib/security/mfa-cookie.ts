export const LEGACY_MFA_SESSION_COOKIE = 'revlet_mfa_session';
export const secureMfaCookie = process.env.NODE_ENV === 'production';
export const MFA_SESSION_COOKIE = secureMfaCookie
  ? '__Host-revlet_mfa_session'
  : LEGACY_MFA_SESSION_COOKIE;

export function isSameOriginMfaRequest(request: Request): boolean {
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  const source = origin ?? referer;
  if (!source) return request.headers.get('sec-fetch-site') === 'same-origin';
  try {
    const sourceOrigin = new URL(source).origin;
    if (!secureMfaCookie) return sourceOrigin === new URL(request.url).origin;
    const configured = new URL(process.env.NEXT_PUBLIC_APP_URL || 'https://app.revlet.me');
    return sourceOrigin === configured.origin && configured.protocol === 'https:';
  } catch {
    return false;
  }
}
