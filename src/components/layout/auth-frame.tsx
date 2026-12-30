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
      <header className="w-full bg-card border-b border-border px-4 sm:px-8 lg:px-12 pt-[env(safe-area-inset-top)] min-h-14 flex items-center justify-between shrink-0">
        <a
          href="https://revlet.me/"
          aria-label="Revlet Admin Center"
          className="flex items-center gap-2 hover:opacity-85 transition-opacity"
        >
          <img src="/brand/revlet-mark.svg" alt="Revlet Admin Center" width={24} height={24} className="w-6 h-6 shrink-0 dark:invert" />
          <span className="font-semibold text-base tracking-tight text-foreground">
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
      <footer className="flex w-full shrink-0 flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border bg-card px-4 py-4 text-xs text-muted-foreground sm:px-8 lg:px-12">
        <nav aria-label="Legal" className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <a href="https://revlet.me/security-whitepaper/" className="hover:text-foreground">Security Whitepaper</a>
          <span aria-hidden="true">|</span>
          <a href="https://revlet.me/privacy/" className="hover:text-foreground">Privacy Policy</a>
          <span aria-hidden="true">|</span>
          <a href="https://revlet.me/terms/" className="hover:text-foreground">Terms of Service</a>
        </nav>
        <span>Powered by Revlet</span>
      </footer>
    </div>
  )
}
