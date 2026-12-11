"use client"

import { useActiveOrg } from "@/hooks/use-active-org"
import { useEffect, useState, useCallback, useRef } from "react"
import dynamic from "next/dynamic"
import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import {
  createUserWithEmailAndPassword,
  updateProfile,
} from "firebase/auth"
import { signOutSession } from "@/lib/session-signout"
import { doc, serverTimestamp, setDoc } from "firebase/firestore"
import { CheckCircle2, Loader2, Mail, ShieldCheck, AlertTriangle, LogOut, ArrowRight } from "lucide-react"
import { AuthFrame } from "@/components/layout/auth-frame"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useAuth, useFirestore, useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { acceptInvitationByToken, getInvitationByToken } from "@/app/actions/team"

const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)

type InviteOffer =
  | { state: "loading" }
  | { state: "not_found" | "expired" | "revoked" }
  | { state: "accepted"; orgId?: string; primaryPerms?: string[]; email?: string }
  | {
      state: "valid"
      inviteId: string
      email: string
      inviterName: string
      inviterEmail: string
      isPrivileged: boolean
      orgs: Array<{ id: string; name: string; domain: string; permissions: string[] }>
    }

export default function JoinWorkspaceInvitePage() {
  const params = useParams<{ token: string }>()
  const rawToken = typeof params?.token === "string" ? decodeURIComponent(params.token) : ""
  const router = useRouter()
  const { setActiveOrgId } = useActiveOrg()
  const auth = useAuth()
  const db = useFirestore()
  const { user, loading: userLoading } = useUser()

  const [offer, setOffer] = useState<InviteOffer>({ state: "loading" })
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fullName, setFullName] = useState("")
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [autoClaiming, setAutoClaiming] = useState(false)
  const [verificationSent, setVerificationSent] = useState(false)
  const [emailVerifiedOverride, setEmailVerifiedOverride] = useState(false)
  const [mfaEnrollmentRequired, setMfaEnrollmentRequired] = useState(false)
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const autoClaimedRef = useRef(false)

  const loadOffer = useCallback(async () => {
    setLoadError(null)
    setOffer({ state: "loading" })
    const res = await getInvitationByToken(rawToken)
    if (!res.success || !res.data) {
      setLoadError(res.error || "Could not load this invitation.")
      return
    }
    setOffer(res.data as InviteOffer)
  }, [rawToken])

  useEffect(() => {
    if (rawToken) void loadOffer()
  }, [rawToken, loadOffer])

  const routeToAcceptedWorkspace = useCallback(
    (orgId: string, perms: string[]) => {
      setActiveOrgId(orgId)
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("revlet-orgs-refresh"))
      }
      const onlyEmail = perms.length > 0 && perms.every((p) => p.startsWith("Email:"))
      if (onlyEmail) {
        router.replace("/accounts")
      } else {
        router.replace("/home")
      }
    },
    [router, setActiveOrgId]
  )

  const handleAccept = useCallback(
    async (stepUpToken?: string) => {
      if (!user || offer.state !== "valid") return
      setBusy(true)
      try {
        await user.reload()
        const idToken = await user.getIdToken(true)
        const res = await acceptInvitationByToken(idToken, rawToken, stepUpToken)
        if (!res.success) {
          if (typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
            setMfaEnrollmentRequired(false)
            setStepUpOpen(true)
            return
          }
          if (typeof res.error === "string" && res.error.includes("MFA_ENROLLMENT_REQUIRED")) {
            setMfaEnrollmentRequired(true)
            setAutoClaiming(false)
            return
          }
          throw new Error(res.error || "Could not accept invitation.")
        }
        if (!res.data) throw new Error("Could not accept invitation.")
        void fetch("/api/auth/action-email", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
          body: JSON.stringify({ type: "welcome" }),
          keepalive: true,
        }).catch(() => {});
        toast({
          title: "Joined workspace",
          description: `Opening ${offer.orgs.map((o) => o.name).join(", ")}.`,
        })
        routeToAcceptedWorkspace(res.data.primaryOrgId, res.data.primaryPerms || [])
      } catch (err: any) {
        setAutoClaiming(false)
        toast({
          variant: "destructive",
          title: "Acceptance failed",
          description: err?.message || "Could not accept invitation.",
        })
      } finally {
        setBusy(false)
      }
    },
    [user, offer, rawToken, routeToAcceptedWorkspace]
  )

  // Scoped auto-claim:
  // 1) Routine (non-privileged) valid invite + matching verified user => auto-claim this exact token immediately.
  // 2) Already-accepted invite + matching signed-in user => reopen the workspace immediately.
  useEffect(() => {
    if (userLoading || !user || autoClaimedRef.current) return
    const userEmail = (user.email || "").toLowerCase().trim()

    if (offer.state === "accepted" && offer.orgId && (!offer.email || offer.email === userEmail)) {
      autoClaimedRef.current = true
      routeToAcceptedWorkspace(offer.orgId, offer.primaryPerms || [])
      return
    }

    if (
      offer.state === "valid" &&
      !offer.isPrivileged &&
      user.emailVerified &&
      userEmail === offer.email
    ) {
      autoClaimedRef.current = true
      setAutoClaiming(true)
      void handleAccept()
    }
  }, [user, userLoading, offer, handleAccept, routeToAcceptedWorkspace])

  const handleCreateAccountForInvite = async (e: React.FormEvent) => {
    e.preventDefault()
    if (offer.state !== "valid") return
    if (!fullName.trim()) {
      toast({ variant: "destructive", title: "Name required", description: "Please enter your full name." })
      return
    }
    if (password.length < 12) {
      toast({
        variant: "destructive",
        title: "Password too short",
        description: "Password must be at least 12 characters long.",
      })
      return
    }
    setBusy(true)
    try {
      const cred = await createUserWithEmailAndPassword(auth, offer.email, password)
      await updateProfile(cred.user, { displayName: fullName.trim() })
      await setDoc(
        doc(db, "users", cred.user.uid),
        {
          email: offer.email,
          displayName: fullName.trim(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      )
      const idToken = await cred.user.getIdToken(true)
      const verifyRes = await fetch("/api/auth/action-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ type: "verify_email", email: offer.email }),
      })
      if (!verifyRes.ok) {
        toast({
          variant: "destructive",
          title: "Account created — email delivery failed",
          description: `Your account was created, but we couldn't send the verification link to ${offer.email}. Click Resend verification email to try again.`,
        })
      } else {
        setVerificationSent(true)
        toast({
          title: "Account created — verify your email",
          description: `We sent a verification link to ${offer.email}. Verify it, then click Check again to join automatically.`,
        })
      }
    } catch (err: any) {
      const msg =
        err?.code === "auth/email-already-in-use"
          ? "An account already exists for this email. Sign in to accept the invitation."
          : err?.message || "Could not create account."
      toast({ variant: "destructive", title: "Sign up failed", description: msg })
    } finally {
      setBusy(false)
    }
  }

  const handleResendVerification = async () => {
    if (!user) return
    setBusy(true)
    try {
      const idToken = await user.getIdToken(true)
      const resendRes = await fetch("/api/auth/action-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ type: "verify_email", email: user.email }),
      })
      if (!resendRes.ok) {
        const errData = await resendRes.json().catch(() => ({}))
        toast({
          variant: "destructive",
          title: "Could not send email",
          description: errData?.error || "Please try again in a moment.",
        })
        return
      }
      setVerificationSent(true)
      toast({ title: "Verification email sent", description: `Check ${user.email} for the confirmation link.` })
    } catch {
      toast({ variant: "destructive", title: "Could not send email", description: "Please try again." })
    } finally {
      setBusy(false)
    }
  }

  const handleReloadAndCheckVerification = async () => {
    if (!user) return
    setBusy(true)
    try {
      await user.reload()
      await user.getIdToken(true)
      if (auth.currentUser?.emailVerified) {
        setEmailVerifiedOverride(true)
        if (offer.state === "valid" && !offer.isPrivileged) {
          setAutoClaiming(true)
          await handleAccept()
        } else {
          toast({
            title: "Email verified",
            description: "You can now confirm and join this workspace.",
          })
        }
      } else {
        toast({
          title: "Not verified yet",
          description: "Please click the verification link in your email inbox, then check again.",
        })
      }
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Verification check failed",
        description: err?.message || "Could not refresh your verification status. Please try again.",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleSwitchAccount = async () => {
    setBusy(true)
    try {
      await signOutSession(auth)
      router.replace(`/login?next=${encodeURIComponent(`/invite/${rawToken}`)}`)
    } finally {
      setBusy(false)
    }
  }

  const primaryOrgName = offer.state === "valid" ? offer.orgs[0]?.name || "Revlet Workspace" : "Revlet"

  return (
    <AuthFrame>
      <div className="space-y-5">
        <div className="space-y-1 text-center">
          <h1 className="text-xl font-headline font-semibold text-foreground tracking-tight">
            {offer.state === "valid" ? `Join ${primaryOrgName}` : "Workspace Invitation"}
          </h1>
          <p className="text-xs text-muted-foreground">
            {offer.state === "valid"
              ? `${offer.inviterName} invited ${offer.email} to collaborate on Revlet.`
              : "Review your Revlet workspace invitation."}
          </p>
        </div>

        {loadError ? (
          <div className="space-y-4 text-center py-4">
            <AlertTriangle className="w-8 h-8 text-amber-600 dark:text-amber-400 mx-auto" />
            <p className="text-sm text-foreground">{loadError}</p>
            <Button onClick={() => void loadOffer()} variant="outline" className="h-control">
              Retry
            </Button>
          </div>
        ) : offer.state === "loading" || userLoading || autoClaiming ? (
          <div className="py-10 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{autoClaiming ? `Joining ${primaryOrgName}...` : "Loading invitation..."}</span>
          </div>
        ) : offer.state === "not_found" || offer.state === "expired" || offer.state === "revoked" ? (
          <div className="space-y-4 text-center py-4">
            <AlertTriangle className="w-8 h-8 text-amber-600 dark:text-amber-400 mx-auto" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">
                {offer.state === "expired"
                  ? "Invitation expired"
                  : offer.state === "revoked"
                  ? "Invitation revoked"
                  : "Invitation unavailable"}
              </p>
              <p className="text-xs text-muted-foreground">
                {offer.state === "expired"
                  ? "Ask your workspace administrator to resend a fresh invitation link."
                  : "This invitation is no longer active. Contact your workspace administrator."}
              </p>
            </div>
            <Button asChild variant="outline" className="h-control">
              <Link href="/login">Go to Sign In</Link>
            </Button>
          </div>
        ) : offer.state === "accepted" ? (
          <div className="space-y-4 text-center py-4">
            <CheckCircle2 className="w-8 h-8 text-emerald-600 dark:text-emerald-400 mx-auto" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">Invitation already accepted</p>
              <p className="text-xs text-muted-foreground">Sign in to open your workspace.</p>
            </div>
            <Button asChild className="h-control bg-primary text-primary-foreground">
              <Link href="/home">Open Workspace</Link>
            </Button>
          </div>
        ) : offer.state === "valid" ? (
          <div className="space-y-5">
            {/* Offered Grants Summary */}
            <div className="rounded-xl border border-border bg-background/70 p-4 space-y-2.5 text-xs">
              <p className="font-semibold text-foreground">Offered workspace access</p>
              {offer.orgs.map((o) => (
                <div key={o.id} className="rounded-lg bg-card border border-border p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{o.name}</span>
                    {o.domain && <span className="font-mono text-[11px] text-muted-foreground">{o.domain}</span>}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Permissions: {o.permissions.join(", ") || "Member"}
                  </p>
                </div>
              ))}
            </div>

            {!user ? (
              <div className="space-y-4">
                <form onSubmit={handleCreateAccountForInvite} className="space-y-3">
                  <div className="space-y-1">
                    <Label className="text-xs text-foreground">Invited Email</Label>
                    <Input value={offer.email} disabled className="h-control bg-muted font-mono" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="invite-name" className="text-xs text-foreground">Full Name</Label>
                    <Input
                      id="invite-name"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Maya Patel"
                      autoComplete="name"
                      className="h-control"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="invite-pass" className="text-xs text-foreground">Create Password</Label>
                    <Input
                      id="invite-pass"
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 12 characters"
                      autoComplete="new-password"
                      className="h-control"
                    />
                  </div>
                  <Button type="submit" disabled={busy} className="w-full h-control bg-primary text-primary-foreground">
                    {busy && <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />}
                    Create Account to Join {primaryOrgName}
                  </Button>
                </form>

                <div className="text-center pt-1">
                  <Link
                    href={`/login?next=${encodeURIComponent(`/invite/${rawToken}`)}`}
                    className="text-xs font-medium text-foreground hover:text-foreground underline"
                  >
                    Already have a Revlet account? Sign in to accept
                  </Link>
                </div>
              </div>
            ) : (user.email || "").toLowerCase().trim() !== offer.email ? (
              <div className="space-y-3 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 text-xs">
                <p className="text-amber-950">
                  You are signed in as <span className="font-mono font-semibold">{user.email}</span>, but this invitation is for{" "}
                  <span className="font-mono font-semibold">{offer.email}</span>.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleSwitchAccount()}
                  className="w-full h-control bg-card gap-1.5"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  Switch Account
                </Button>
              </div>
            ) : !(user.emailVerified || emailVerifiedOverride) ? (
              <div className="space-y-3 rounded-xl border border-border bg-background p-4 text-xs">
                <div className="flex items-start gap-2">
                  <Mail className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold text-foreground">Verify your email to join</p>
                    <p className="text-muted-foreground">
                      {verificationSent
                        ? `Check ${offer.email} and click the verification link, then click Check again below.`
                        : `Your account email (${offer.email}) must be verified before joining ${primaryOrgName}.`}
                    </p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleReloadAndCheckVerification()}
                    className="flex-1 h-control bg-primary text-primary-foreground"
                  >
                    I&apos;ve verified — Check again
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleResendVerification()}
                    className="h-control"
                  >
                    Resend email
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {offer.isPrivileged && (
                  <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-3 text-xs text-amber-950 dark:text-amber-300">
                    This invitation grants a privileged administrative role. Explicit confirmation and 2-Step Verification are required.
                  </div>
                )}
                {mfaEnrollmentRequired && (
                  <div className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-3 text-xs text-rose-900 dark:text-rose-300 space-y-2">
                    <p className="font-semibold">2-Step Verification enrollment required</p>
                    <p>
                      Enable an authenticator app, passkey, or recovery email in Account Settings before accepting privileged workspace access.
                    </p>
                    <Button asChild size="sm" variant="outline" className="h-control-sm bg-card border-rose-300 dark:border-rose-700 text-rose-900 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-950/40">
                      <Link href="/management/settings">Open Account Settings →</Link>
                    </Button>
                  </div>
                )}
                <div className="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg px-3 py-2">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>Signed in as verified {offer.email}</span>
                </div>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAccept()}
                  className="w-full h-control bg-primary text-primary-foreground gap-1.5"
                >
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowRight className="w-4 h-4" />}
                  Confirm &amp; Join {primaryOrgName}
                </Button>
              </div>
            )}
          </div>
        ) : null}
      </div>

      <StepUpMfaDialog
        open={stepUpOpen}
        onOpenChange={setStepUpOpen}
        actionLabel="accept a privileged workspace invitation"
        onVerified={(token) => {
          void handleAccept(token)
        }}
      />
    </AuthFrame>
  )
}
