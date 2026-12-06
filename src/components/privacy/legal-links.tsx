import Link from 'next/link';

const POLICY_BASE = 'https://revlet.me';

/**
 * Compact legal/privacy links for signed-in screens (dashboard footer, account settings).
 * Canonical policy pages are published on the marketing site (revlet.me).
 */
export function LegalLinks({ className = '' }: { className?: string }) {
  const linkClass = 'hover:text-slate-900 transition-colors';
  return (
    <nav
      aria-label="Legal and privacy"
      className={`flex flex-wrap items-center justify-center gap-x-3 gap-y-1 py-4 text-xs text-slate-400 ${className}`}
    >
      <a href={`${POLICY_BASE}/privacy/`} target="_blank" rel="noopener noreferrer" className={linkClass}>
        Privacy Policy
      </a>
      <span aria-hidden className="text-slate-200">/</span>
      <a href={`${POLICY_BASE}/terms/`} target="_blank" rel="noopener noreferrer" className={linkClass}>
        Terms of Service
      </a>
      <span aria-hidden className="text-slate-200">/</span>
      <a href={`${POLICY_BASE}/refund-policy/`} target="_blank" rel="noopener noreferrer" className={linkClass}>
        Refund Policy
      </a>
      <span aria-hidden className="text-slate-200">/</span>
      <a href={`${POLICY_BASE}/cookies/`} target="_blank" rel="noopener noreferrer" className={linkClass}>
        Cookie Policy
      </a>
      <span aria-hidden className="text-slate-200">/</span>
      <Link href="/management/settings#privacy" className={linkClass}>
        Privacy &amp; data requests
      </Link>
      <span aria-hidden className="text-slate-200">/</span>
      <a href="mailto:revlet@shivm.co" className={linkClass}>
        Privacy contact
      </a>
    </nav>
  );
}
