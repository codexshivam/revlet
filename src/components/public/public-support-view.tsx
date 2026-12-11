import Link from 'next/link';
import React from 'react';
import {
  Mail,
  LifeBuoy,
  HelpCircle,
  LogIn,
  UserPlus,
  ArrowRight,
  FileCode2,
} from 'lucide-react';
import { SUPPORT_FAQS } from '@/lib/support-faqs';
import { Button } from '@/components/ui/button';

export function PublicSupportView() {
  const faqs = SUPPORT_FAQS;

  return (
    <div className="min-h-screen bg-background flex flex-col justify-between font-body text-foreground selection:bg-muted selection:text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-lg focus:bg-primary focus:text-primary-foreground focus:text-xs focus:font-medium focus:shadow-md focus:outline-none"
      >
        Skip to main content
      </a>
      {/* Top Header */}
      <header className="w-full bg-card border-b border-border/80 sticky top-0 z-30">
        <div className="w-full px-4 sm:px-6 xl:px-8 h-16 flex items-center justify-between">
          <a
            href="https://revlet.me/"
            aria-label="Revlet Platform"
            className="flex items-center gap-2 focus:outline-none focus:ring-2 focus:ring-primary rounded-lg p-1"
          >
            <img src="/brand/revlet-mark.svg" alt="Revlet Platform" className="w-6 h-6 shrink-0 dark:invert" />
            <span className="font-semibold text-base tracking-tight text-foreground">
              Revlet
            </span>
          </a>

          <nav
            aria-label="Primary navigation"
            className="hidden md:flex items-center gap-6 text-xs font-semibold text-muted-foreground"
          >
            <Link
              href="/login"
              className="hover:text-foreground transition-colors"
            >
              Console
            </Link>
            <a
              href="https://revlet.me/dns/"
              className="hover:text-foreground transition-colors"
            >
              DNS Management
            </a>
            <a
              href="https://revlet.me/mail/"
              className="hover:text-foreground transition-colors"
            >
              RevletMail
            </a>
            <a
              href="https://revlet.me/security/whitepaper/"
              className="hover:text-foreground transition-colors"
            >
              Security Whitepaper
            </a>
            <Link
              href="/support"
              className="text-foreground font-bold"
            >
              Help &amp; Support
            </Link>
          </nav>

          <div className="flex items-center gap-3">
            <Link
              href="/login"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors"
            >
              <LogIn className="w-3.5 h-3.5" />
              Sign In
            </Link>
            <Link
              href="/signup"
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-primary-foreground bg-primary hover:bg-primary/90 rounded-lg shadow-sm transition-all"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Get Started
            </Link>
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 workspace-content gap-8">
        {/* Hero Section */}
        <div className="space-y-4">
          <h1 className="text-2xl font-semibold leading-tight tracking-tight text-foreground">
            Support
          </h1>
          <p className="max-w-2xl text-sm leading-6 text-muted-foreground">
            Get help with business email, domains, and team access.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild>
              <a href="mailto:hello@revlet.me">
                <Mail aria-hidden="true" />
                Email support
              </a>
            </Button>
            <Button asChild variant="outline">
              <Link href="/login">
                Open Console Ticket
                <ArrowRight aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>

        {/* Contact Methods Grid */}
        <section aria-labelledby="support-channels-title" className="space-y-4">
          <h2
            id="support-channels-title"
            className="text-base font-semibold text-foreground"
          >
            Direct Assistance Channels
          </h2>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="bg-card border border-border/80 rounded-panel p-6 space-y-2">
              <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center text-foreground">
                <Mail className="w-4 h-4" />
              </div>
              <h3 className="text-sm font-headline font-bold text-foreground">
                Direct Email Help Desk
              </h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Contact our infrastructure team directly for incident response or onboarding questions.
              </p>
              <a
                href="mailto:hello@revlet.me"
                className="text-xs font-bold text-foreground hover:underline pt-2 block"
              >
                hello@revlet.me ↗
              </a>
            </div>

            <div className="bg-card border border-border/80 rounded-panel p-6 space-y-2">
              <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
                <LogIn className="w-4 h-4" />
              </div>
              <h3 className="text-sm font-headline font-bold text-foreground">
                Console Ticket Portal
              </h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Registered tenants can track ticket history, status updates, and priority resolutions.
              </p>
              <Link
                href="/login"
                className="text-xs font-bold text-foreground hover:underline pt-2 block"
              >
                Sign in to view tickets ↗
              </Link>
            </div>

            <div className="bg-card border border-border/80 rounded-panel p-6 space-y-2">
              <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center text-foreground">
                <FileCode2 className="w-4 h-4" />
              </div>
              <h3 className="text-sm font-headline font-bold text-foreground">
                Open Source &amp; Docs
              </h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Inspect architecture documentation, security rules, and submit code contributions on GitHub.
              </p>
              <a
                href="https://github.com/codexshivam/revlet"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-bold text-foreground hover:underline pt-2 block"
              >
                GitHub Repository ↗
              </a>
            </div>
          </div>
        </section>

        {/* FAQ Section */}
        <section aria-labelledby="faq-title" className="space-y-4">
          <h2
            id="faq-title"
            className="text-base font-semibold text-foreground"
          >
            Frequently Asked Questions
          </h2>
          <div className="bg-card border border-border rounded-2xl divide-y divide-border shadow-sm overflow-hidden">
            {faqs.map((faq, i) => (
              <div key={i} className="p-5 sm:p-6 space-y-2">
                <h3 className="text-base font-headline font-bold text-foreground flex items-start gap-2.5">
                  <HelpCircle className="w-4 h-4 text-foreground shrink-0 mt-1" />
                  <span>{faq.q}</span>
                </h3>
                <p className="text-xs sm:text-sm text-muted-foreground leading-relaxed pl-6.5">
                  {faq.a}
                </p>
              </div>
            ))}
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="w-full bg-card border-t border-border py-6 text-xs text-muted-foreground">
        <div className="w-full px-4 sm:px-6 xl:px-8 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <p>Revlet Platform &mdash; Enterprise Cloud Infrastructure</p>
          <div className="flex flex-wrap items-center gap-2 font-medium text-muted-foreground">
            <a href="https://revlet.me/about/" className="hover:text-foreground transition-colors">
              About Revlet Platform
            </a>
            <a href="https://revlet.me/contact/" className="hover:text-foreground transition-colors">
              Help &amp; Support
            </a>
            <a href="https://revlet.me/privacy/" className="hover:text-foreground transition-colors">
              Privacy Policy
            </a>
            <a href="https://revlet.me/terms/" className="hover:text-foreground transition-colors">
              Terms of Service
            </a>
            <a
              href="https://github.com/codexshivam/revlet"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-foreground transition-colors"
            >
              GitHub
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
