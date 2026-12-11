"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { signInWithEmailAndPassword } from "firebase/auth"
import { useAuth, useUser } from "@/firebase"
import { AuthFrame } from "@/components/layout/auth-frame"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { TurnstileWidget } from "@/components/security/turnstile-widget"
import { checkWorkspaceSignupDomain, completeWorkspaceSignup, createOrganizationWorkspace } from "@/app/actions/organization"
import { MIN_AGE } from "@/lib/compliance"

const steps = ["Workspace details", "Add your domain", "Create your admin email"] as const

export default function SignupPage() {
  const router = useRouter()
  const auth = useAuth()
  const { user } = useUser()
  const [step, setStep] = useState<0 | 1 | 2>(0)
  const [workspaceName, setWorkspaceName] = useState("")
  const [adminName, setAdminName] = useState("")
  const [recoveryEmail, setRecoveryEmail] = useState("")
  const [domain, setDomain] = useState("")
  const [localPart, setLocalPart] = useState("")
  const [password, setPassword] = useState("")
  const [legalAccepted, setLegalAccepted] = useState(false)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null)
  const [turnstileResetKey, setTurnstileResetKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const pending = useRef(false)

  useEffect(() => {
    if (user?.displayName) setAdminName(current => current || user.displayName || "")
    if (user?.email) setRecoveryEmail(current => current || user.email || "")
  }, [user])

  function openWorkspace(accountId: string) {
    const owner = auth?.currentUser
    if (owner) {
      sessionStorage.setItem(`revlet_active_org:${owner.uid}`, accountId)
      window.dispatchEvent(new Event("active-org-changed"))
      window.dispatchEvent(new Event("revlet-orgs-refresh"))
    }
    router.replace("/home")
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (pending.current) return
    setError("")
    if (step === 0) {
      setStep(1)
      return
    }
    pending.current = true
    setBusy(true)
    try {
      if (step === 1) {
        const result = await checkWorkspaceSignupDomain(domain)
        if (!result.domain) throw new Error(result.error)
        setDomain(result.domain)
        if (user) {
          const workspace = await createOrganizationWorkspace(await user.getIdToken(), {
            name: workspaceName, domain: result.domain, contactName: adminName, contactEmail: recoveryEmail, legalAccepted,
          })
          if (!workspace.success) throw new Error(workspace.error)
          openWorkspace(workspace.data.id)
        } else {
          setStep(2)
        }
        return
      }
      if (!auth || !turnstileToken) throw new Error("Complete the security check and try again.")
      const result = await completeWorkspaceSignup({
        workspaceName, adminName, recoveryEmail, domain, localPart, password, legalAccepted, turnstileToken,
      })
      if (!result.success) throw new Error(result.error)
      try {
        await signInWithEmailAndPassword(auth, result.data.email, password)
      } catch {
        router.replace("/login?next=%2Fhome")
        return
      }
      openWorkspace(result.data.workspaceId)
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : "Could not complete setup. Try again.")
      if (step === 2) {
        setTurnstileToken(null)
        setTurnstileResetKey(key => key + 1)
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <AuthFrame>
      <div className="w-full max-w-lg space-y-5 rounded-xl border border-border bg-card p-6 sm:p-8">
        <p className="text-sm text-muted-foreground">Step {step + 1} of {user ? 2 : 3}</p>
        <h1 className="text-2xl font-semibold tracking-tight">{steps[step]}</h1>
        <form onSubmit={submit} className="space-y-4">
          {step === 0 && <>
            <div className="space-y-1">
              <Label htmlFor="signup-workspace">Workspace name</Label>
              <Input id="signup-workspace" autoComplete="organization" value={workspaceName} onChange={event => setWorkspaceName(event.target.value)} minLength={3} maxLength={120} required />
            </div>
            <div className="space-y-1">
              <Label htmlFor="signup-name">Admin full name</Label>
              <Input id="signup-name" autoComplete="name" value={adminName} onChange={event => setAdminName(event.target.value)} maxLength={120} required />
            </div>
            <div className="space-y-1">
              <Label htmlFor="signup-recovery">Recovery email</Label>
              <Input id="signup-recovery" type="email" autoComplete="email" value={recoveryEmail} onChange={event => setRecoveryEmail(event.target.value)} maxLength={254} required />
              <p className="text-sm text-muted-foreground">Use an address where you can already receive password resets.</p>
            </div>
            <label className="flex items-start gap-2 text-sm text-muted-foreground">
              <input type="checkbox" className="mt-1" checked={legalAccepted} onChange={event => setLegalAccepted(event.target.checked)} required />
              <span>I am at least {MIN_AGE} and agree to the <a href="https://revlet.me/terms/" className="underline">Terms of Service</a> and <a href="https://revlet.me/privacy/" className="underline">Privacy Policy</a>.</span>
            </label>
          </>}
          {step === 1 && <div className="space-y-1">
            <Label htmlFor="signup-domain">Primary domain</Label>
            <Input id="signup-domain" autoComplete="off" autoCapitalize="none" spellCheck={false} value={domain} onChange={event => setDomain(event.target.value)} placeholder="example.com" className="font-mono" maxLength={253} required />
            <p className="text-sm text-muted-foreground">Use a domain you own. You’ll verify it in the Admin Center.</p>
          </div>}
          {step === 2 && <>
            <div className="space-y-1">
              <Label htmlFor="signup-local">Admin email address</Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input id="signup-local" autoComplete="username" autoCapitalize="none" spellCheck={false} value={localPart} onChange={event => setLocalPart(event.target.value)} placeholder="admin" className="min-w-24 flex-1 font-mono" maxLength={64} required />
                <span className="break-all font-mono text-sm text-muted-foreground">@{domain}</span>
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="signup-password">Password</Label>
              <Input id="signup-password" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} minLength={12} maxLength={128} required />
              <p className="text-sm text-muted-foreground">Use at least 12 characters.</p>
            </div>
            <TurnstileWidget action="signup" resetKey={turnstileResetKey} onToken={setTurnstileToken} />
          </>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex gap-2">
            {step > 0 && <Button type="button" variant="outline" disabled={busy} onClick={() => { setError(""); setStep(step === 2 ? 1 : 0) }}>Back</Button>}
            <Button type="submit" className="flex-1" disabled={busy || (step === 2 && !turnstileToken)}>
              {busy ? "Please wait…" : step === 2 || (step === 1 && user) ? "Create workspace" : "Continue"}
            </Button>
          </div>
        </form>
        <p className="text-sm text-muted-foreground">
          {user ? <Link href="/home" className="underline">Go to the Admin Center</Link> :
            <>Already have an account? <Link href="/login" className="font-medium underline">Sign in</Link></>}
        </p>
      </div>
    </AuthFrame>
  )
}
