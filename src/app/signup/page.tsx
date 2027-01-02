"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { Eye, EyeOff, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { toast } from "@/hooks/use-toast"
import { useState, useEffect, useRef } from "react"
import { useAuth, useUser, useFirestore, syncUserOrganizations } from "@/firebase"
import { createUserWithEmailAndPassword, updateProfile } from "firebase/auth"
import { collection, doc, setDoc, getDocs, query, where, serverTimestamp } from "firebase/firestore"
import { AuthFrame } from "@/components/layout/auth-frame"
import { TurnstileWidget } from "@/components/security/turnstile-widget"
import { checkAndClaimInvitations } from "@/app/actions/team"
import { createOrganizationWorkspace } from "@/app/actions/organization"
import { validateDomain } from "@/lib/domain-validation"
import { PRIVACY_VERSION, TERMS_VERSION } from "@/lib/compliance"

const CONSUMER_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "proton.me",
  "protonmail.com",
  "aol.com",
])

function deriveOrgNameFromDomain(domain: string): string {
  const base = domain.split(".")[0] || ""
  return base
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

export default function SignupPage() {
  const router = useRouter()
  const auth = useAuth()
  const db = useFirestore()
  const { user, loading: authLoading } = useUser()

  const [isLoading, setIsLoading] = useState(false)
  const submittingRef = useRef(false)
  const [showPassword, setShowPassword] = useState(false)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileResetKey, setTurnstileResetKey] = useState(0)
  const [hasExistingAuth, setHasExistingAuth] = useState(false)

  const [name, setName] = useState("")
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [orgName, setOrgName] = useState("")
  const [domain, setDomain] = useState("")
  const [domainTouched, setDomainTouched] = useState(false)
  const [orgNameTouched, setOrgNameTouched] = useState(false)
  const [legalAccepted, setLegalAccepted] = useState(false)

  useEffect(() => {
    if (!authLoading && user && !submittingRef.current) {
      const checkExistingOrgs = async () => {
        try {
          if (!db) return
          const snap = await getDocs(
            query(collection(db, "organizations"), where("ownerId", "==", user.uid))
          )
          if (!snap.empty) {
            router.push("/account/home")
            return
          }
          const idToken = await user.getIdToken()
          const inviteRes = await checkAndClaimInvitations(idToken)
          if (inviteRes.success && inviteRes.data?.hasInvitations) {
            router.push("/account/home")
            return
          }
          setHasExistingAuth(true)
          if (!name && user.displayName) setName(user.displayName)
          if (!email && user.email) setEmail(user.email)
        } catch {
          router.push("/account/home")
        }
      }
      void checkExistingOrgs()
    }
  }, [user, authLoading, router, db, name, email])

  const handleEmailChange = (value: string) => {
    setEmail(value)
    const at = value.lastIndexOf("@")
    if (at <= 0) return
    const inferred = value.slice(at + 1).trim().toLowerCase()
    if (!inferred.includes(".") || CONSUMER_EMAIL_DOMAINS.has(inferred)) return
    if (!domainTouched) setDomain(inferred)
    if (!orgNameTouched) setOrgName(deriveOrgNameFromDomain(inferred))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submittingRef.current) return

    if (!hasExistingAuth) {
      if (!name.trim() || !email.trim() || !password) {
        toast({
          variant: "destructive",
          title: "Missing details",
          description: "Enter your name, email, and password to continue.",
        })
        return
      }
      if (password.length < 12) {
        toast({
          variant: "destructive",
          title: "Password too short",
          description: "Use at least 12 characters for your password.",
        })
        return
      }
    }

    const cleanOrgName = orgName.trim()
    if (cleanOrgName.length < 3) {
      toast({
        variant: "destructive",
        title: "Organization name required",
        description: "Enter an organization name (at least 3 characters).",
      })
      return
    }

    const domainCheck = validateDomain(domain)
    if (!domainCheck.valid) {
      toast({
        variant: "destructive",
        title: "Valid domain required",
        description: domainCheck.error || "Enter your domain name (for example, acme.com).",
      })
      return
    }

    if (!legalAccepted) {
      toast({
        variant: "destructive",
        title: "Terms required",
        description: "Accept the Terms of Service and Privacy Policy to continue.",
      })
      return
    }

    if (!hasExistingAuth && !turnstileToken) {
      toast({
        variant: "destructive",
        title: "Security check required",
        description: "Complete the security check before creating your account.",
      })
      return
    }

    submittingRef.current = true
    setIsLoading(true)
    try {
      if (!db) throw new Error("Database connection unavailable.")

      if (!hasExistingAuth) {
        const verifyRes = await fetch("/api/auth/turnstile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: turnstileToken, action: "signup" }),
        })
        const verifyData = await verifyRes.json().catch(() => ({}))
        if (!verifyRes.ok || !verifyData.ok) {
          setTurnstileToken(null)
          setTurnstileResetKey((k) => k + 1)
          throw new Error(verifyData.error || "Security check failed. Please try again.")
        }
      }

      let activeUid = user?.uid || ""
      let activeEmail = user?.email || ""
      let activeName = user?.displayName || name.trim()
      let idToken = ""

      if (!hasExistingAuth || !user) {
        const cred = await createUserWithEmailAndPassword(auth, email.trim(), password)
        await updateProfile(cred.user, { displayName: name.trim() })
        activeUid = cred.user.uid
        activeEmail = cred.user.email || email.trim()
        activeName = name.trim()

        await setDoc(
          doc(db, "users", activeUid),
          {
            email: activeEmail,
            displayName: activeName,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        )
        idToken = await cred.user.getIdToken(true)
      } else {
        idToken = await user.getIdToken(true)
      }

      const orgRes = await createOrganizationWorkspace(idToken, {
        name: cleanOrgName,
        domain: domainCheck.domain,
        currentEmail: activeEmail,
        contactName: activeName || cleanOrgName,
        contactEmail: activeEmail,
        legalAccepted: true,
        termsVersion: TERMS_VERSION,
        privacyVersion: PRIVACY_VERSION,
      })

      if (!orgRes.success || !orgRes.data?.id) {
        throw new Error(orgRes.error || "Could not create organization workspace.")
      }

      await syncUserOrganizations(db, activeUid, activeEmail, activeName)

      if (!hasExistingAuth) {
        void Promise.allSettled([
          fetch("/api/auth/action-email", {
            method: "POST",
            keepalive: true,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ type: "verify_email" }),
          }),
          fetch("/api/auth/action-email", {
            method: "POST",
            keepalive: true,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              type: "welcome",
              email: activeEmail,
              displayName: activeName || cleanOrgName,
            }),
          }),
        ])
      }

      toast({
        title: "Workspace ready",
        description: `Your Free plan for ${cleanOrgName} is active with 5 inboxes and 5 GB storage.`,
      })
      router.push("/account/home")
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not complete signup. Please try again."
      toast({
        variant: "destructive",
        title: "Signup failed",
        description: msg.includes("email-already-in-use")
          ? "An account with this email already exists. Try signing in."
          : msg,
      })
    } finally {
      submittingRef.current = false
      setIsLoading(false)
    }
  }

  return (
    <AuthFrame>
      <div className="w-full max-w-2xl rounded-2xl border border-border bg-card p-6 sm:p-7 shadow-sm space-y-5">
        <div className="space-y-1 text-center">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {hasExistingAuth ? "Create your workspace" : "Create your account"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {hasExistingAuth
              ? "Add your organization name and domain to start using Revlet."
              : "Set up your organization and domain to start using Revlet."}
          </p>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        {!hasExistingAuth && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="space-y-1.5">
                <Label htmlFor="signup-name">Full name</Label>
                <Input
                  id="signup-name"
                  autoComplete="name"
                  placeholder="Alex Rivera"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="signup-email">Email</Label>
                <Input
                  id="signup-email"
                  type="email"
                  autoComplete="email"
                  placeholder="alex@acme.com"
                  value={email}
                  onChange={(e) => handleEmailChange(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="signup-password">Password</Label>
                <span className="text-xs text-muted-foreground">
                  {password.length}/12+ chars
                </span>
              </div>
              <div className="relative">
                <Input
                  id="signup-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder="At least 12 characters"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pr-10"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((s) => !s)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
          </>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="space-y-1.5">
            <Label htmlFor="signup-org">Organization name</Label>
            <Input
              id="signup-org"
              placeholder="Acme"
              value={orgName}
              onChange={(e) => {
                setOrgNameTouched(true)
                setOrgName(e.target.value)
              }}
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="signup-domain">Domain</Label>
            <Input
              id="signup-domain"
              placeholder="acme.com"
              value={domain}
              onChange={(e) => {
                setDomainTouched(true)
                setDomain(e.target.value)
              }}
              required
            />
          </div>
        </div>

        <label className="flex items-start gap-2.5 text-xs text-muted-foreground cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={legalAccepted}
            onChange={(e) => setLegalAccepted(e.target.checked)}
            className="mt-0.5 accent-foreground"
            required
          />
          <span>
            I agree to the{" "}
            <Link href="https://revlet.me/terms/" target="_blank" className="underline text-foreground">
              Terms of Service
            </Link>{" "}
            and{" "}
            <Link href="https://revlet.me/privacy/" target="_blank" className="underline text-foreground">
              Privacy Policy
            </Link>
            .
          </span>
        </label>

        {!hasExistingAuth && (
          <div className="pt-1">
            <TurnstileWidget
              resetKey={turnstileResetKey}
              action="signup"
              onToken={setTurnstileToken}
            />
          </div>
        )}

        <Button type="submit" className="w-full" disabled={isLoading}>
          {isLoading ? (
            <>
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              Creating workspace…
            </>
          ) : (
            "Create free account"
          )}
        </Button>
      </form>

      <p className="text-center text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link href="/login" className="font-medium text-foreground underline underline-offset-4">
          Sign in
        </Link>
      </p>
      </div>
    </AuthFrame>
  )
}
