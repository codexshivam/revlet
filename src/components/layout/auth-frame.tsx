import React from "react"

interface AuthFrameProps {
  children: React.ReactNode
  className?: string
}

export function AuthFrame({ children, className }: AuthFrameProps) {
  return (
    <div className="min-h-screen min-h-[100dvh] bg-background flex flex-col justify-between selection:bg-muted pb-[env(safe-area-inset-bottom)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-lg focus:bg-primary focus:text-primary-foreground focus:text-xs focus:font-medium focus:shadow-md focus:outline-none"
      >
        Skip to main content
      </a>
      {/* Top Header */}
      <header className="w-full bg-card border-b border-border px-4 sm:px-6 lg:px-8 pt-[env(safe-area-inset-top)] h-workspace-header flex items-center justify-between shrink-0">
        <a
          href="https://revlet.me/"
          aria-label="Revlet Admin Center"
          className="inline-flex items-center gap-2.5 hover:opacity-85 transition-opacity"
        >
          <img src="/brand/revlet-mark.svg" alt="Revlet Admin Center" className="w-6 h-6 shrink-0 dark:invert" />
          <span className="font-semibold text-[15px] tracking-tight text-foreground font-headline">
            Admin Center
          </span>
        </a>
      </header>

      {/* Main Content Area */}
      <main
        id="main-content"
        tabIndex={-1}
        className={`flex-1 flex items-center justify-center p-4 sm:p-6 md:p-8 focus:outline-none ${className || ""}`}
      >
        {children}
      </main>

      {/* Bottom Footer */}
      <footer className="w-full bg-card border-t border-border px-4 sm:px-8 lg:px-12 py-3.5 sm:py-4 flex items-center justify-center text-xs text-muted-foreground shrink-0">
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
          <a
            href="https://revlet.me/security/whitepaper/"
            className="hover:text-foreground transition-colors"
          >
            Security Whitepaper
          </a>
          <span className="text-muted-foreground select-none">/</span>
          <a
            href="https://revlet.me/privacy/"
            className="hover:text-foreground transition-colors"
          >
            Privacy Policy
          </a>
          <span className="text-muted-foreground select-none">/</span>
          <a
            href="https://revlet.me/terms/"
            className="hover:text-foreground transition-colors"
          >
            Terms of Service
          </a>
          <span className="text-muted-foreground select-none">·</span>
          <span>Powered by Revlet Platform</span>
        </div>
      </footer>
    </div>
  )
}
