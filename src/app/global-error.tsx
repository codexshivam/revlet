"use client"

import "./globals.css"
import { useEffect } from "react"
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
    <html lang="en">
      <body className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-4 font-sans text-slate-800 antialiased">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-xl p-8 text-center space-y-6">
          <div className="w-14 h-14 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center mx-auto text-red-600 shadow-sm">
            <AlertOctagon className="w-7 h-7" />
          </div>

          <div className="space-y-2">
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">
              Critical System Failure
            </h1>
            <p className="text-xs text-slate-500 leading-relaxed font-medium">
              A critical layout exception occurred. Please attempt to reinitialize the session or reload the application.
            </p>
            {error.digest && (
              <p className="text-[10px] font-mono text-slate-400 bg-slate-50 py-1 px-2 rounded border border-slate-100 inline-block">
                Digest: {error.digest}
              </p>
            )}
          </div>

          <div className="pt-2 flex flex-col sm:flex-row gap-3 justify-center">
            <Button
              onClick={() => reset()}
              className="w-full sm:w-auto font-bold text-xs h-10 px-5 bg-slate-900 hover:bg-black text-white rounded-lg shadow-sm gap-2 transition-all"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Reload Application
            </Button>
            <Button
              asChild
              variant="outline"
              className="w-full sm:w-auto font-bold text-xs h-10 px-5 border-slate-200 bg-white hover:bg-slate-50 text-slate-700 hover:text-black rounded-lg transition-all shadow-none"
            >
              <a href="/login">Return to Login</a>
            </Button>
          </div>
        </div>
      </body>
    </html>
  )
}
