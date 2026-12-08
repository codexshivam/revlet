"use client"

import "./globals.css"
import { useEffect, useLayoutEffect } from "react"
import { SYSTEM_DARK_QUERY, THEME_STORAGE_KEY } from "@/components/theme/theme-preference"
import { AlertOctagon, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { reportCrashException } from "@/firebase/telemetry"

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useLayoutEffect(() => {
    let preference: string | null = null
    try {
      preference = localStorage.getItem(THEME_STORAGE_KEY)
    } catch {
      // Follow the OS if browser storage is unavailable.
    }
    const media = window.matchMedia(SYSTEM_DARK_QUERY)
    const apply = () => {
      const dark = preference === "dark" || (preference !== "light" && media.matches)
      document.documentElement.classList.toggle("dark", dark)
    }
    apply()
    media.addEventListener("change", apply)
    return () => media.removeEventListener("change", apply)
  }, [])

  useEffect(() => {
    console.error("Revlet Root Global Error:", error)
    try {
      reportCrashException(error, {
        fatal: true,
        component: "GlobalError",
        digest: error.digest,
      })
    } catch {
      // Non-blocking telemetry failure during catastrophic root crash
    }
  }, [error])

  return (
    <html lang="en" suppressHydrationWarning>
      <body className="min-h-screen bg-background flex flex-col items-center justify-center p-4 font-sans text-foreground antialiased">
        <div className="w-full max-w-md bg-card border border-border rounded-2xl shadow-xl p-8 text-center space-y-6">
          <div className="w-14 h-14 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 flex items-center justify-center mx-auto text-red-600 dark:text-red-400 shadow-sm">
            <AlertOctagon className="w-7 h-7" />
          </div>

          <div className="space-y-2">
            <h1 className="text-xl font-bold text-foreground tracking-tight">
              Critical System Failure
            </h1>
            <p className="text-xs text-muted-foreground leading-relaxed font-medium">
              A critical layout exception occurred. Please attempt to reinitialize the session or reload the application.
            </p>
            {error.digest && (
              <p className="text-[10px] font-mono text-muted-foreground bg-background py-1 px-2 rounded border border-border inline-block">
                Digest: {error.digest}
              </p>
            )}
          </div>

          <div className="pt-2 flex flex-col sm:flex-row gap-3 justify-center">
            <Button
              onClick={() => reset()}
              className="w-full sm:w-auto font-bold text-xs h-10 px-5 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg shadow-sm gap-2 transition-all"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Reload Application
            </Button>
            <Button
              asChild
              variant="outline"
              className="w-full sm:w-auto font-bold text-xs h-10 px-5 border-border bg-card hover:bg-background text-foreground hover:text-foreground rounded-lg transition-all shadow-none"
            >
              <a href="/login">Return to Login</a>
            </Button>
          </div>
        </div>
      </body>
    </html>
  )
}
