import { signOut, type Auth } from 'firebase/auth';

const TAB_ORG_PREFIX = 'revlet_active_org:';

/**
 * Central sign-out helper that revokes the HttpOnly MFA session cookie,
 * clears all client-side session/org hints, notifies mounted shells to clear
 * in-memory MFA caches, and signs out of Firebase Auth.
 */
export async function signOutSession(auth: Auth | null | undefined): Promise<void> {
  try {
    await fetch('/api/auth/mfa', { method: 'DELETE', credentials: 'same-origin' });
  } catch {
    // Non-blocking: always proceed with local cleanup + Firebase sign-out
  }

  if (typeof document !== 'undefined') {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `revlet_session_hint=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    document.cookie = `revlet_last_org=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
  }

  if (typeof window !== 'undefined') {
    try {
      sessionStorage.removeItem('revlet_mfa_verified_uid');
      const keysToRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith(TAB_ORG_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        sessionStorage.removeItem(k);
      }
    } catch {
      // Ignore storage access errors
    }

    try {
      localStorage.removeItem('selectedOrgId');
      localStorage.removeItem('revlet_active_org_id');
    } catch {
      // Ignore storage access errors
    }

    window.dispatchEvent(new CustomEvent('revlet-signout'));
  }

  if (auth) {
    await signOut(auth);
  }
}
