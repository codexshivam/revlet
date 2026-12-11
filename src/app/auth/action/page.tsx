"use client"

import React, { Suspense, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import {
  applyActionCode,
  checkActionCode,
  confirmPasswordReset,
  verifyPasswordResetCode,
} from "firebase/auth"
import { useAuth } from "@/firebase"
import { syncAccountProfile } from "@/app/actions/account-privacy"

import { AuthFrame } from "@/components/layout/auth-frame"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { toast } from "@/hooks/use-toast"
import {
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  MailCheck,
  ShieldAlert,
} from "lucide-react"

function AuthActionContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const auth = useAuth()

  const mode = searchParams.get("mode") || ""
  const oobCode = searchParams.get("oobCode") || ""
  const continueUrl = searchParams.get("continueUrl") || "/login"

  const verification = useRef<{ code: string; promise: ReturnType<typeof checkActionCode> } | null>(null)
  const [status, setStatus] = useState<"verifying" | "ready" | "submitting" | "success" | "error">("verifying")
  const [accountEmail, setAccountEmail] = useState<string>("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string>("")
  const [successTitle, setSuccessTitle] = useState<string>("Action Completed")
  const [successDescription, setSuccessDescription] = useState<string>("")

  useEffect(() => {
    if (!oobCode || !mode) {
      setStatus("error")
      setErrorMessage("This security link is missing required verification parameters.")
      return
    }

    let cancelled = false

    const applyCode = () => {
      if (verification.current?.code === oobCode) return verification.current.promise
      const promise = checkActionCode(auth, oobCode).then(async info => {
        await applyActionCode(auth, oobCode)
        return info
      }).catch(error => {
        if (verification.current?.promise === promise) verification.current = null
        throw error
      })
      verification.current = { code: oobCode, promise }
      return promise
    }
    const processCode = async () => {
      try {
        if (mode === "resetPassword") {
          const email = await verifyPasswordResetCode(auth, oobCode)
          if (cancelled) return
          setAccountEmail(email)
          setStatus("ready")
          return
        }

        if (mode === "verifyEmail" || mode === "verifyAndChangeEmail") {
          const info = await applyCode()
          if (cancelled) return
          if (auth.currentUser) {
            try {
              await auth.currentUser.reload()
              const freshToken = await auth.currentUser.getIdToken(true)
              if (mode === "verifyEmail") {
                void fetch("/api/auth/action-email", {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${freshToken}` },
                  body: JSON.stringify({ type: "welcome" }),
                  keepalive: true,
                }).catch(() => {});
              }
              await syncAccountProfile(freshToken)
            } catch {
              // Non-blocking profile sync
            }
          }
          const targetEmail = info?.data?.email || ""
          setAccountEmail(targetEmail)
          setSuccessTitle(
            mode === "verifyAndChangeEmail"
              ? "Email Address Updated"
              : "Email Address Verified"
          )
          setSuccessDescription(
            targetEmail
              ? `Your email address (${targetEmail}) has been verified and activated on your Revlet account.`
              : "Your email address has been verified and activated on your Revlet account."
          )
          setStatus("success")
          return
        }

        if (mode === "recoverEmail") {
          const info = await applyCode()
          if (cancelled) return
          if (auth.currentUser) {
            try {
              await auth.currentUser.reload()
              const freshToken = await auth.currentUser.getIdToken(true)
              await syncAccountProfile(freshToken)
            } catch {
              // Non-blocking profile sync
            }
          }
          const restoredEmail = info?.data?.email || ""
          setAccountEmail(restoredEmail)
          setSuccessTitle("Account Email Restored")
          setSuccessDescription(
            restoredEmail
              ? `Your primary login email has been restored to ${restoredEmail}.`
              : "Your primary login email has been restored."
          )
          setStatus("success")
          return
        }

        setStatus("error")
        setErrorMessage("Unsupported authentication action mode.")
      } catch (err: any) {
        if (cancelled) return
        setStatus("error")
        if (err?.code === "auth/expired-action-code") {
          setErrorMessage("This security link has expired. Please request a new link.")
        } else if (err?.code === "auth/invalid-action-code") {
          setErrorMessage("This security link is invalid or has already been used.")
        } else {
          setErrorMessage("Unable to verify this security link. Please request a new one.")
        }
      }
    }

    void processCode()
    return () => {
      cancelled = true
    }
  }, [auth, mode, oobCode])

  const handlePasswordResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (newPassword.length < 12) {
      toast({
        variant: "destructive",
        title: "Password too short",
        description: "Please choose a password with at least 12 characters.",
      })
      return
    }
    if (newPassword !== confirmPassword) {
      toast({
        variant: "destructive",
        title: "Passwords do not match",
        description: "New password and confirmation must match.",
      })
      return
    }

    setStatus("submitting")
    try {
      await confirmPasswordReset(auth, oobCode, newPassword)
      if (accountEmail) {
        try {
          await fetch("/api/auth/action-email", {
            method: "POST",
            keepalive: true,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: "password_updated",
              email: accountEmail,
            }),
          })
        } catch {
          // Non-blocking notification
        }
      }
      setSuccessTitle("Password Updated")
      setSuccessDescription(
        accountEmail
          ? `Your password for ${accountEmail} has been updated. You can now sign in with your new password.`
          : "Your password has been updated. You can now sign in with your new password."
      )
      setStatus("success")
      toast({
        title: "Password reset complete",
        description: "You can now sign in with your new password.",
      })
    } catch (err: any) {
      setStatus("ready")
      toast({
        variant: "destructive",
        title: "Password reset failed",
        description:
          err?.code === "auth/weak-password"
            ? "Please choose a stronger password (at least 12 characters)."
            : "This reset link has expired or was already used.",
      })
    }
  }

  const handleContinue = () => {
    try {
      const parsed = new URL(continueUrl, window.location.origin)
      if (
        parsed.origin === window.location.origin &&
        parsed.pathname.startsWith("/") &&
        !parsed.pathname.startsWith("//") &&
        !parsed.pathname.includes("\\")
      ) {
        router.push(parsed.pathname + parsed.search)
        return
      }
    } catch {
      // Fallback to /login
    }
    router.push("/login")
  }

  return (
    <AuthFrame>
      <div className="w-full max-w-[400px] bg-card border border-border rounded-xl p-6 sm:p-8 space-y-6 shadow-sm animate-in fade-in duration-300">
        {status === "verifying" && (
          <div className="py-10 text-center space-y-3">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground mx-auto" />
            <div className="space-y-1">
              <h1 className="text-base font-semibold text-foreground">
                Verifying Security Link
              </h1>
              <p className="text-xs text-muted-foreground">
                Please wait while we validate your request...
              </p>
            </div>
          </div>
        )}

        {(status === "ready" || status === "submitting") && mode === "resetPassword" && (
          <>
            <div className="space-y-1.5">
              <div className="w-9 h-9 rounded-lg bg-muted border border-border flex items-center justify-center text-foreground mb-2">
                <KeyRound className="w-4 h-4" />
              </div>
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                Set New Password
              </h1>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {accountEmail ? (
                  <>
                    Choose a new password for{" "}
                    <span className="font-mono font-medium text-foreground">{accountEmail}</span>.
                  </>
                ) : (
                  "Choose a strong new password for your Revlet account."
                )}
              </p>
            </div>

            <form onSubmit={handlePasswordResetSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="new-password" className="text-xs font-medium text-foreground">
                  New Password
                </Label>
                <div className="relative">
                  <Input
                    id="new-password"
                    type={showPassword ? "text" : "password"}
                    placeholder="Minimum 12 characters"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    className="h-control rounded-lg border-border pr-10"
                    required
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-muted-foreground"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="confirm-password" className="text-xs font-medium text-foreground">
                  Confirm New Password
                </Label>
                <Input
                  id="confirm-password"
                  type={showPassword ? "text" : "password"}
                  placeholder="Re-enter new password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="h-control rounded-lg border-border"
                  required
                />
              </div>

              <Button
                type="submit"
                disabled={status === "submitting"}
                className="w-full h-control bg-primary hover:bg-primary/95 text-primary-foreground font-medium rounded-lg transition-colors"
              >
                {status === "submitting" ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                    Updating Password...
                  </>
                ) : (
                  "Save New Password"
                )}
              </Button>
            </form>
          </>
        )}

        {status === "success" && (
          <div className="space-y-5 text-center py-2">
            <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800 flex items-center justify-center text-emerald-600 dark:text-emerald-400 mx-auto">
              {mode === "resetPassword" ? (
                <CheckCircle2 className="w-5 h-5" />
              ) : (
                <MailCheck className="w-5 h-5" />
              )}
            </div>
            <div className="space-y-1.5">
              <h1 className="text-lg font-semibold text-foreground">{successTitle}</h1>
              <p className="text-xs text-muted-foreground leading-relaxed">{successDescription}</p>
            </div>
            <Button
              type="button"
              onClick={handleContinue}
              className="w-full h-control bg-primary hover:bg-primary/95 text-primary-foreground font-medium rounded-lg"
            >
              Continue
            </Button>
          </div>
        )}

        {status === "error" && (
          <div className="space-y-5 text-center py-2">
            <div className="w-11 h-11 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200/80 dark:border-rose-800 flex items-center justify-center text-rose-600 dark:text-rose-400 mx-auto">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-lg font-semibold text-foreground">
                Verification Link Invalid
              </h1>
              <p className="text-xs text-muted-foreground leading-relaxed">{errorMessage}</p>
            </div>
            <div className="pt-1">
              <Link href="/login" className="block w-full">
                <Button
                  type="button"
                  variant="outline"
                  className="w-full h-control border-border font-medium rounded-lg"
                >
                  Return to Sign In
                </Button>
              </Link>
            </div>
          </div>
        )}
      </div>
    </AuthFrame>
  )
}

export default function AuthActionPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-background flex items-center justify-center">
          <span className="text-sm font-semibold text-foreground">Revlet</span>
        </div>
      }
    >
      <AuthActionContent />
    </Suspense>
  )
}
