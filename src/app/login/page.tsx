"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { Eye, EyeOff, Loader2, Smartphone, KeyRound, Mail, ChevronDown, ArrowLeft } from "lucide-react"
import QRCode from "qrcode"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog"
import { toast } from "@/hooks/use-toast"
import { useState, useEffect, useRef } from "react"
import { useAuth, useUser } from "@/firebase"
import { signInWithEmailAndPassword } from "firebase/auth"
import { AuthFrame } from "@/components/layout/auth-frame"
import { PAGE_SEO } from "@/lib/seo"
import { TurnstileWidget } from "@/components/security/turnstile-widget"

function sanitizeMfaError(input: unknown, fallback = "Verification failed. Please try again."): string {
  const raw = typeof input === "string" ? input : (input as any)?.message || ""
  if (!raw) return fallback
  if (/webauthn|fido2|totp|firebase|firestore|stalwart|jmap|notallowederror|abort|securityerror/i.test(raw)) {
    if (/cancel|notallowederror|abort/i.test(raw)) {
      return "Verification was cancelled or timed out."
    }
    return fallback
  }
  return raw
}

function b64uToBuf(s: string): ArrayBuffer {
  const b = atob((s + "=".repeat((4 - (s.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"))
  const a = new Uint8Array(b.length)
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i)
  return a.buffer
}

function bufToB64u(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let str = ""
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i])
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export default function LoginPage() {
  const router = useRouter()
  const getSafeNextPath = () => {
    if (typeof window === "undefined") return "/account/home"
    const raw = new URLSearchParams(window.location.search).get("next")
    if (!raw) return "/account/home"
    const trimmed = raw.trim()
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\") || trimmed.startsWith("/login")) {
      return "/account/home"
    }
    return trimmed
  }
  const navigateAfterAuth = () => {
    if (typeof document !== "undefined") {
      const secure = window.location.protocol === "https:" ? "; Secure" : ""
      document.cookie = `revlet_session_hint=1; Path=/; Max-Age=2592000; SameSite=Lax${secure}`
    }
    router.replace(getSafeNextPath())
  }
  const auth = useAuth()
  const { user, loading: authLoading } = useUser()
  const [isLoading, setIsLoading] = useState(false)
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [resetEmail, setResetEmail] = useState("")
  const [isResetOpen, setIsResetOpen] = useState(false)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileResetKey, setTurnstileResetKey] = useState(0)
  const [resetTurnstileToken, setResetTurnstileToken] = useState<string | null>(null)
  const [resetTurnstileKey, setResetTurnstileKey] = useState(0)
  const [isResetLoading, setIsResetLoading] = useState(false)
  const [mfaGateError, setMfaGateError] = useState<string | null>(null)
  const loginInFlightRef = useRef(false)
  const mfaGateRunningRef = useRef(false)

  // Google-inspired 2-Step Verification / Enforce MFA state
  const [mfaStep, setMfaStep] = useState<"none" | "verify" | "enroll">("none")

  useEffect(() => {
    const title = mfaStep === "enroll" ? "Set Up 2-Step Verification" : "2-Step Verification"
    document.title = mfaStep === "none" ? PAGE_SEO.login.title : `${title} | Revlet Admin Center`
  }, [mfaStep])

  const [mfaMethod, setMfaMethod] = useState<"totp" | "passkey" | "secondary_email">("totp")
  const [showMethodPicker, setShowMethodPicker] = useState(false)
  const [mfaStatus, setMfaStatus] = useState<{
    totpEnabled: boolean
    passkeyCount: number
    secondaryEmail: string
    secondaryEmailVerified: boolean
  } | null>(null)
  const [mfaCode, setMfaCode] = useState("")
  const [mfaBusy, setMfaBusy] = useState(false)
  const [mfaError, setMfaError] = useState<string | null>(null)
  const [mfaEmailOtpSent, setMfaEmailOtpSent] = useState(false)
  const [enrollSecret, setEnrollSecret] = useState<string | null>(null)
  const [enrollQr, setEnrollQr] = useState<string | null>(null)

  const evaluateMfaGate = async (firebaseUser: NonNullable<typeof user>) => {
    if (mfaGateRunningRef.current) return
    mfaGateRunningRef.current = true
    setMfaGateError(null)
    try {
      const token = await firebaseUser.getIdToken()
      const res = await fetch("/api/auth/mfa", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.ok) {
        // Fail closed: never bypass MFA gate when verification service fails
        setMfaGateError("Unable to verify your 2-Step Verification status. Please retry.")
        return
      }
      if ((data.hasEnrolledMfa || data.enforceMfa) && !data.mfaSessionVerified) {
        const totpOn = Boolean(data.mfa?.totpEnabled)
        const pkCount = Array.isArray(data.mfa?.passkeys) ? data.mfa.passkeys.length : 0
        const secVerified = Boolean(data.mfa?.secondaryEmailVerified)
        setMfaStatus({
          totpEnabled: totpOn,
          passkeyCount: pkCount,
          secondaryEmail: data.mfa?.secondaryEmail || "",
          secondaryEmailVerified: secVerified,
        })
        if (data.hasEnrolledMfa) {
          setMfaMethod(totpOn ? "totp" : pkCount > 0 ? "passkey" : "secondary_email")
          setMfaStep("verify")
        } else {
          setMfaStep("enroll")
          // Pre-generate Authenticator QR code for required enrollment
          const setupRes = await fetch("/api/auth/mfa", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ action: "totp_setup" }),
          })
          const setupData = await setupRes.json().catch(() => ({}))
          if (setupData?.ok && setupData.secret) {
            setEnrollSecret(setupData.secret)
            if (setupData.otpauthUri) {
              QRCode.toDataURL(setupData.otpauthUri, { width: 176, margin: 1 })
                .then(setEnrollQr)
                .catch(() => {})
            }
          }
        }
        return
      }
      navigateAfterAuth()
    } catch {
      // Fail closed on network/unexpected error
      setMfaGateError("Network error while verifying session security. Please retry.")
    } finally {
      mfaGateRunningRef.current = false
    }
  }

  useEffect(() => {
    if (!authLoading && user && mfaStep === "none" && !loginInFlightRef.current && !mfaGateError) {
      void evaluateMfaGate(user)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, authLoading])

  if (user && mfaStep === "none") {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center p-4 gap-3">
        {mfaGateError ? (
          <div className="w-full max-w-sm bg-card border border-border rounded-xl p-5 text-center space-y-3 shadow-sm">
            <p className="text-xs font-medium text-foreground">{mfaGateError}</p>
            <div className="flex items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => void evaluateMfaGate(user)}
                className="h-control-sm bg-primary text-primary-foreground"
              >
                Retry Verification
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleSwitchAccount()}
                className="h-control-sm"
              >
                Sign Out
              </Button>
            </div>
          </div>
        ) : (
          <div className="text-xs font-medium text-muted-foreground">
            Verifying session security...
          </div>
        )}
      </div>
    )
  }

  const getFriendlyErrorMessage = (errorCode: string) => {
    switch (errorCode) {
      case "auth/invalid-email":
        return "The email address is not valid."
      case "auth/user-disabled":
        return "This account has been disabled by an administrator."
      case "auth/user-not-found":
      case "auth/wrong-password":
      case "auth/invalid-credential":
        return "Invalid email or password. Please try again."
      case "auth/too-many-requests":
        return "Too many failed attempts. Please try again later or reset your password."
      case "auth/network-request-failed":
        return "Network connection issue. Please check your internet connection."
      default:
        return "An unexpected error occurred during authentication."
    }
  }

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!email.trim() || !password) {
      toast({
        variant: "destructive",
        title: "Missing credentials",
        description: "Please enter both email and password.",
      })
      return
    }

    if (!turnstileToken) {
      toast({
        variant: "destructive",
        title: "Security check required",
        description: "Please complete the Cloudflare Turnstile verification before signing in.",
      })
      return
    }

    loginInFlightRef.current = true
    setIsLoading(true)
    try {
      const verifyRes = await fetch("/api/auth/turnstile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: turnstileToken, action: "login" }),
      })
      const verifyData = await verifyRes.json().catch(() => ({}))
      if (!verifyRes.ok || !verifyData.ok) {
        setTurnstileResetKey((k) => k + 1)
        toast({
          variant: "destructive",
          title: "Security verification failed",
          description: verifyData.error || "Please complete the security check again.",
        })
        return
      }

      const userCredential = await signInWithEmailAndPassword(auth, email.trim(), password)

      // Reactive Sync: Keep user profile index up to date
      try {
        const { getFirestore } = await import("firebase/firestore")
        const db = getFirestore(auth.app)
        const { syncUserOrganizations } = await import("@/firebase")
        await syncUserOrganizations(
          db,
          userCredential.user.uid,
          userCredential.user.email || "",
          userCredential.user.displayName || ""
        )
      } catch (e) {
        console.error("Error executing user sync at login:", e)
      }

      await evaluateMfaGate(userCredential.user)
    } catch (error: any) {
      setTurnstileResetKey((k) => k + 1)
      // Never redirect to /signup or disclose whether an email address exists on failed sign-in.
      toast({
        variant: "destructive",
        title: "Authentication failed",
        description: getFriendlyErrorMessage(error?.code),
      })
    } finally {
      loginInFlightRef.current = false
      setIsLoading(false)
    }
  }

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!resetEmail.trim()) {
      toast({
        variant: "destructive",
        title: "Email required",
        description: "Please enter your work email to receive reset instructions.",
      })
      return
    }
    if (!resetTurnstileToken) {
      toast({
        variant: "destructive",
        title: "Security check required",
        description: "Please complete the security verification before requesting a reset link.",
      })
      return
    }

    setIsResetLoading(true)
    try {
      const res = await fetch("/api/auth/action-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "password_reset",
          email: resetEmail.trim(),
          turnstileToken: resetTurnstileToken,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.ok) {
        setResetTurnstileToken(null)
        setResetTurnstileKey((k) => k + 1)
        throw new Error(data?.error || "Could not process password reset request.")
      }
      toast({
        title: "Check your inbox",
        description: "If an account exists for that email, password reset instructions have been sent from accounts@revlet.me.",
      })
      setIsResetOpen(false)
      setResetEmail("")
      setResetTurnstileToken(null)
      setResetTurnstileKey((k) => k + 1)
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Reset failed",
        description: error?.message || "Please try again.",
      })
    } finally {
      setIsResetLoading(false)
    }
  }

  const handleVerifyMfa = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!user) return
    setMfaError(null)
    setMfaBusy(true)
    try {
      const token = await user.getIdToken()
      if (mfaStep === "enroll") {
        const res = await fetch("/api/auth/mfa", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ action: "totp_enable", code: mfaCode }),
        })
        const data = await res.json()
        if (!res.ok || !data.ok) throw new Error(data.error || "Invalid 6-digit code")
        toast({ title: "2-Step Verification Enabled" })
        navigateAfterAuth()
        return
      }

      if (mfaMethod === "passkey") {
        const optRes = await fetch("/api/auth/mfa", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ action: "passkey_assert_options" }),
        })
        const opt = await optRes.json()
        if (!opt.ok) throw new Error(opt.error || "Passkey options failed")
        const cred = (await navigator.credentials.get({
          publicKey: {
            challenge: b64uToBuf(opt.challenge),
            ...(opt.rpId ? { rpId: opt.rpId } : {}),
            allowCredentials: opt.allowCredentials.map((c: { id: string }) => ({
              id: b64uToBuf(c.id),
              type: "public-key",
            })),
            userVerification: "preferred",
            timeout: 60000,
          },
        })) as PublicKeyCredential | null
        if (!cred) throw new Error("Passkey verification was cancelled")
        const resp = cred.response as AuthenticatorAssertionResponse
        const verRes = await fetch("/api/auth/mfa", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            action: "step_up_verify",
            method: "passkey",
            credentialId: bufToB64u(cred.rawId),
            clientDataJSON: bufToB64u(resp.clientDataJSON),
            authenticatorData: bufToB64u(resp.authenticatorData),
            signature: bufToB64u(resp.signature),
          }),
        })
        const ver = await verRes.json()
        if (!verRes.ok || !ver.ok) throw new Error(ver.error || "Passkey verification failed")
        navigateAfterAuth()
        return
      }

      const verRes = await fetch("/api/auth/mfa", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          action: "step_up_verify",
          method: mfaMethod,
          code: mfaCode,
        }),
      })
      const ver = await verRes.json()
      if (!verRes.ok || !ver.ok) throw new Error(ver.error || "Invalid verification code")
      navigateAfterAuth()
    } catch (err: any) {
      setMfaError(sanitizeMfaError(err, "Verification failed"))
    } finally {
      setMfaBusy(false)
    }
  }

  const handleSendLoginEmailOtp = async () => {
    if (!user) return
    setMfaError(null)
    setMfaBusy(true)
    try {
      const token = await user.getIdToken()
      const res = await fetch("/api/auth/mfa", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: "secondary_email_send" }),
      })
      const d = await res.json()
      if (!res.ok || !d.ok) throw new Error(d.error || "Failed to send code")
      setMfaEmailOtpSent(true)
      toast({ title: "Verification code sent", description: `Check ${mfaStatus?.secondaryEmail}` })
    } catch (err: any) {
      setMfaError(sanitizeMfaError(err, "Could not send code"))
    } finally {
      setMfaBusy(false)
    }
  }

  const handleSwitchAccount = async () => {
    const { signOutSession } = await import("@/lib/session-signout")
    await signOutSession(auth).catch(() => {})
    setMfaStep("none")
    setMfaCode("")
    setMfaError(null)
  }

  if (user && mfaStep !== "none") {
    return (
      <AuthFrame>
        <div className="w-full max-w-[520px] bg-card border border-border rounded-xl p-6 sm:p-8 space-y-6 shadow-sm animate-in fade-in duration-300">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-border bg-background text-xs font-medium text-foreground">
                <span className="h-2 w-2 rounded-full bg-primary" />
                <span className="truncate max-w-[240px]">{user.email}</span>
              </div>
              <button
                type="button"
                onClick={handleSwitchAccount}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Switch account
              </button>
            </div>

            <div className="space-y-1">
              <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-foreground">
                {mfaStep === "enroll" ? "Protect your account" : "2-Step Verification"}
              </h1>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {mfaStep === "enroll"
                  ? "Your organization requires 2-Step Verification. Scan the QR code below with your authenticator app to continue."
                  : "To help keep your account safe, verify it’s really you using your second factor."}
              </p>
            </div>
          </div>

          {mfaError && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
              {mfaError}
            </div>
          )}

          {mfaStep === "enroll" ? (
            <form onSubmit={handleVerifyMfa} className="space-y-4">
              <div className="p-4 rounded-xl border border-border bg-background/60 flex flex-col sm:flex-row items-center gap-4">
                {enrollQr && (
                  <div className="p-2 rounded-lg bg-card border border-border shrink-0">
                    <img src={enrollQr} alt="Authenticator QR Code" className="w-36 h-36" />
                  </div>
                )}
                <div className="space-y-1.5 min-w-0 flex-1">
                  <div className="text-xs font-medium text-foreground">Manual Setup Key</div>
                  <div className="p-2 rounded bg-card border border-border font-mono text-xs break-all select-all">
                    {enrollSecret || "Generating key..."}
                  </div>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="enroll-code" className="text-xs font-medium text-foreground">
                  Enter 6-digit code from app
                </Label>
                <Input
                  id="enroll-code"
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value)}
                  placeholder="000000"
                  maxLength={6}
                  autoFocus
                  className="h-control font-mono tracking-widest border-border bg-card rounded-lg"
                />
              </div>
              <Button
                type="submit"
                disabled={mfaBusy || mfaCode.trim().length < 6}
                className="w-full h-control bg-primary hover:bg-primary/90 text-primary-foreground font-medium rounded-lg shadow-none"
              >
                {mfaBusy ? "Verifying..." : "Verify & Continue"}
              </Button>
            </form>
          ) : (
            <div className="space-y-4">
              {showMethodPicker ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-foreground">Choose how you want to sign in:</p>
                  {mfaStatus?.totpEnabled && (
                    <button
                      type="button"
                      onClick={() => {
                        setMfaMethod("totp")
                        setShowMethodPicker(false)
                        setMfaCode("")
                        setMfaError(null)
                      }}
                      className="w-full p-3 rounded-lg border border-border hover:border-input hover:bg-background flex items-center gap-3 text-left transition-colors"
                    >
                      <Smartphone className="w-4 h-4 text-primary shrink-0" />
                      <div>
                        <div className="text-xs font-semibold text-foreground">Get a verification code from your Authenticator app</div>
                        <div className="text-[11px] text-muted-foreground">Time-based 6-digit verification code</div>
                      </div>
                    </button>
                  )}
                  {(mfaStatus?.passkeyCount || 0) > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setMfaMethod("passkey")
                        setShowMethodPicker(false)
                        setMfaError(null)
                      }}
                      className="w-full p-3 rounded-lg border border-border hover:border-input hover:bg-background flex items-center gap-3 text-left transition-colors"
                    >
                      <KeyRound className="w-4 h-4 text-primary shrink-0" />
                      <div>
                        <div className="text-xs font-semibold text-foreground">Use your Passkey or Security Key</div>
                        <div className="text-[11px] text-muted-foreground">Touch ID, Face ID, or hardware key</div>
                      </div>
                    </button>
                  )}
                  {mfaStatus?.secondaryEmailVerified && (
                    <button
                      type="button"
                      onClick={() => {
                        setMfaMethod("secondary_email")
                        setShowMethodPicker(false)
                        setMfaCode("")
                        setMfaError(null)
                      }}
                      className="w-full p-3 rounded-lg border border-border hover:border-input hover:bg-background flex items-center gap-3 text-left transition-colors"
                    >
                      <Mail className="w-4 h-4 text-primary shrink-0" />
                      <div>
                        <div className="text-xs font-semibold text-foreground">Get a code at {mfaStatus.secondaryEmail}</div>
                        <div className="text-[11px] text-muted-foreground">One-time code sent to your recovery email</div>
                      </div>
                    </button>
                  )}
                </div>
              ) : (
                <form onSubmit={handleVerifyMfa} className="space-y-4">
                  {mfaMethod === "totp" && (
                    <div className="space-y-1.5">
                      <Label htmlFor="totp-code" className="text-xs font-medium text-foreground">
                        Enter the 6-digit code from your Authenticator app
                      </Label>
                      <Input
                        id="totp-code"
                        value={mfaCode}
                        onChange={(e) => setMfaCode(e.target.value)}
                        placeholder="000000"
                        maxLength={6}
                        autoFocus
                        className="h-control font-mono tracking-widest border-border bg-card rounded-lg"
                      />
                    </div>
                  )}

                  {mfaMethod === "passkey" && (
                    <div className="p-4 rounded-xl border border-border bg-background/70 space-y-2 text-center">
                      <KeyRound className="w-6 h-6 text-primary mx-auto" />
                      <p className="text-xs font-medium text-foreground">Verify with your Passkey</p>
                      <p className="text-[11px] text-muted-foreground">
                        Click Verify below to complete biometric or hardware security key authentication.
                      </p>
                    </div>
                  )}

                  {mfaMethod === "secondary_email" && (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-2 p-3 rounded-lg border border-border bg-background">
                        <span className="text-xs text-foreground truncate">{mfaStatus?.secondaryEmail}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={mfaBusy}
                          onClick={handleSendLoginEmailOtp}
                          className="h-7 shrink-0"
                        >
                          {mfaEmailOtpSent ? "Resend code" : "Send code"}
                        </Button>
                      </div>
                      <Input
                        value={mfaCode}
                        onChange={(e) => setMfaCode(e.target.value)}
                        placeholder="6-digit email code"
                        maxLength={6}
                        className="h-control font-mono tracking-widest border-border bg-card rounded-lg"
                      />
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => setShowMethodPicker(true)}
                      className="text-xs font-medium text-primary hover:underline inline-flex items-center gap-1"
                    >
                      Try another way
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                    <Button
                      type="submit"
                      disabled={mfaBusy || (mfaMethod !== "passkey" && mfaCode.trim().length < 6)}
                      className="h-control px-5 bg-primary hover:bg-primary/90 text-primary-foreground font-medium rounded-lg shadow-none"
                    >
                      {mfaBusy ? "Verifying..." : "Next"}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </AuthFrame>
    )
  }

  if (authLoading || (user && mfaStep === "none" && !mfaGateError)) {
    return (
      <AuthFrame>
        <div className="flex items-center justify-center py-12">
          <h1 className="sr-only">Sign in to Revlet Admin Center</h1>
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </AuthFrame>
    )
  }

  return (
    <AuthFrame>
      <div className="w-full max-w-[520px] bg-card border border-border rounded-xl p-6 sm:p-8 space-y-6 shadow-sm animate-in fade-in duration-300">
        <div className="space-y-1 text-center sm:text-left">
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-foreground">
            Sign in to Revlet Admin Center
          </h1>
          <p className="text-xs text-muted-foreground">
            Manage your domains, mailboxes and team access.
          </p>
        </div>

        <form onSubmit={handleLogin} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="email" className="text-xs font-medium text-foreground">
              Work Email
            </Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              placeholder="admin@example.com"
              className="h-control border-border focus-visible:ring-primary/20 bg-card rounded-lg"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="password" className="text-xs font-medium text-foreground">
                Password
              </Label>

              <Dialog open={isResetOpen} onOpenChange={setIsResetOpen}>
                <DialogTrigger asChild>
                  <button
                    type="button"
                    className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                  >
                    Forgot Password?
                  </button>
                </DialogTrigger>
                <DialogContent className="w-[calc(100vw-32px)] max-w-[380px] border border-border rounded-xl p-6 bg-card">
                  <DialogHeader className="space-y-1.5 text-left">
                    <DialogTitle className="text-base font-semibold text-foreground">
                      Reset Your Password
                    </DialogTitle>
                    <DialogDescription className="text-xs text-muted-foreground">
                      Enter your work email and we will send you a secure password reset link.
                    </DialogDescription>
                  </DialogHeader>
                  <form onSubmit={handleForgotPassword} className="space-y-4 pt-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="reset-email" className="text-xs font-medium text-foreground">
                        Work Email
                      </Label>
                      <Input
                        id="reset-email"
                        type="email"
                        placeholder="admin@example.com"
                        required
                        className="h-control border-border focus-visible:ring-primary/20 bg-card rounded-lg"
                        value={resetEmail}
                        onChange={(e) => setResetEmail(e.target.value)}
                      />
                    </div>
                    <TurnstileWidget
                      action="password_reset"
                      resetKey={resetTurnstileKey}
                      onToken={setResetTurnstileToken}
                    />
                    <DialogFooter className="pt-2">
                      <Button
                        type="submit"
                        disabled={isResetLoading}
                        className="w-full h-control bg-primary hover:bg-primary/90 text-primary-foreground font-medium rounded-lg shadow-none flex items-center justify-center gap-2"
                      >
                        {isResetLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        {isResetLoading ? "Sending Link..." : "Send Reset Link"}
                      </Button>
                    </DialogFooter>
                  </form>
                </DialogContent>
              </Dialog>
            </div>

            <div className="relative">
              <Input
                id="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                placeholder="••••••••••••"
                className="h-control border-border focus-visible:ring-primary/20 bg-card rounded-lg pr-10"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-3 text-muted-foreground hover:text-muted-foreground transition-colors"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          <TurnstileWidget
            action="login"
            resetKey={turnstileResetKey}
            onToken={setTurnstileToken}
          />

          <Button
            type="submit"
            className="w-full h-control bg-primary hover:bg-primary/90 text-primary-foreground font-medium rounded-lg mt-2 shadow-none flex items-center justify-center gap-2"
            disabled={isLoading}
          >
            {isLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {isLoading ? "Signing In..." : "Sign In"}
          </Button>
        </form>

        <div className="pt-4 border-t border-border text-center text-xs text-muted-foreground">
          New to Revlet?{" "}
          <Link
            href="/signup"
            className="text-foreground font-medium hover:underline transition-colors"
          >
            Create an Account
          </Link>
        </div>
      </div>
    </AuthFrame>
  )
}
