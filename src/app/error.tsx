"use client"

import { useEffect } from "react"
import Link from "next/link"
import { AlertTriangle, RefreshCw, Home, HelpCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { reportCrashException } from "@/firebase/telemetry"

export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    // Log unexpected runtime exception for diagnostics & Crashlytics telemetry
    console.error("Revlet Application Error:", error)
    reportCrashException(error, {
      fatal: false,
      component: "ErrorBoundary",
      digest: error.digest,
    })
  }, [error])

  return (
    <div className="min-h-[60dvh] bg-background/50 flex flex-col items-center justify-center p-4 selection:bg-primary selection:text-primary-foreground">
      <div className="w-full max-w-md bg-card border border-border/80 rounded-2xl shadow-xl shadow-slate-200/40 p-8 text-center space-y-6 animate-in fade-in zoom-in-95 duration-300">
        <div className="w-14 h-14 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200/60 dark:border-amber-800 flex items-center justify-center mx-auto text-amber-600 dark:text-amber-400 shadow-sm">
          <AlertTriangle className="w-7 h-7" />
        </div>

        <div className="space-y-2">
          <h2 className="text-xl font-headline font-bold text-foreground tracking-tight">
            Unexpected System Exception
          </h2>
          <p className="text-xs text-muted-foreground leading-relaxed font-medium">
            An unhandled runtime error occurred while processing this view. You can reload this component or return to the main dashboard.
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
            Try Again
          </Button>
          <Button
            asChild
            variant="outline"
            className="w-full sm:w-auto font-bold text-xs h-10 px-5 border-border bg-card hover:bg-background text-foreground hover:text-foreground rounded-lg gap-2 transition-all shadow-none"
          >
            <Link href="/account/home">
              <Home className="w-3.5 h-3.5" />
              Return to Admin Center
            </Link>
          </Button>
        </div>

        <div className="pt-4 border-t border-border flex items-center justify-center gap-4 text-[11px] text-muted-foreground font-medium">
          <a href="https://revlet.me/support/" className="inline-flex items-center gap-1 hover:text-foreground transition-colors">
            <HelpCircle className="w-3.5 h-3.5" />
            Contact Platform Support
          </a>
        </div>
      </div>
    </div>
  )
}
