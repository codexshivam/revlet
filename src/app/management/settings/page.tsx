"use client"

import { useState, useEffect, useRef } from "react"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"
import { MfaEnrollmentCard } from "@/components/security/mfa-enrollment-card"

const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Loader2, LogOut, Info, Download, Trash2, ExternalLink, Sun, Moon, Monitor, User, Shield, Palette, Lock, Users, Mail } from "lucide-react"
import { useTheme, type Theme } from "@/components/theme/theme-provider"
import { exportPersonalAccountData, deletePersonalAccount, syncAccountProfile } from "@/app/actions/account-privacy"
import { useUser, useAuth, useFirestore } from "@/firebase"
import { hasTelemetryConsent, setTelemetryConsent } from "@/firebase/telemetry"
import {
  updatePassword,
  updateProfile,
  EmailAuthProvider,
  reauthenticateWithCredential,
} from "firebase/auth"
import { signOutSession } from "@/lib/session-signout"
import { doc, setDoc } from "firebase/firestore"
import { toast } from "@/hooks/use-toast"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

export default function SettingsPage() {
  const router = useRouter()
  const { user, loading } = useUser()
  const { theme, setTheme } = useTheme()
  const [activeSection, setActiveSection] = useState<"profile" | "security" | "appearance" | "privacy">("profile")
  const auth = useAuth()
  const db = useFirestore()

  // Profile name state
  const [name, setName] = useState(user?.displayName || "")
  const [isUpdatingName, setIsUpdatingName] = useState(false)

  // Data & Privacy (export & erasure) state
  const [isExportingData, setIsExportingData] = useState(false)
  const [isDeleteAccountOpen, setIsDeleteAccountOpen] = useState(false)
  const [deleteConfirmEmail, setDeleteConfirmEmail] = useState("")
  const [isDeletingAccount, setIsDeletingAccount] = useState(false)
  const [privacyStepUpAction, setPrivacyStepUpAction] = useState<"export" | "delete" | null>(null)
  const [telemetryEnabled, setTelemetryEnabled] = useState(true)

  useEffect(() => {
    setTelemetryEnabled(hasTelemetryConsent())
  }, [])

  const handleExportAccountData = async (stepUpToken?: string) => {
    if (!user) return
    setIsExportingData(true)
    try {
      const idToken = await user.getIdToken()
      const res = await exportPersonalAccountData(idToken, stepUpToken)
      if (!res.success) {
        if (res.error?.includes("MFA_STEP_UP_REQUIRED")) {
          setPrivacyStepUpAction("export")
          return
        }
        throw new Error(res.error || "Could not export personal data.")
      }
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `revlet-account-export-${Date.now()}.json`
      a.click()
      URL.revokeObjectURL(url)
      toast({
        title: "Account data exported",
        description: "Your personal account export has been downloaded.",
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Export failed",
        description: err?.message || "Could not export account data.",
      })
    } finally {
      setIsExportingData(false)
    }
  }

  const handleDeletePersonalAccount = async (stepUpToken?: string) => {
    if (!user) return
    setIsDeletingAccount(true)
    try {
      const idToken = await user.getIdToken()
      const res = await deletePersonalAccount(idToken, deleteConfirmEmail, stepUpToken)
      if (!res.success) {
        if (res.error?.includes("MFA_STEP_UP_REQUIRED")) {
          setPrivacyStepUpAction("delete")
          return
        }
        throw new Error(res.error || "Could not delete account.")
      }
      toast({
        title: "Account deleted",
        description: "Your personal account and profile data have been permanently erased.",
      })
      await signOutSession(auth).catch(() => {})
      router.replace("/login")
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Account deletion failed",
        description: err?.message || "Could not delete personal account.",
      })
    } finally {
      setIsDeletingAccount(false)
    }
  }

  const nameInitializedRef = useRef(false)
  useEffect(() => {
    if (!nameInitializedRef.current && user?.displayName) {
      setName(user.displayName)
      nameInitializedRef.current = true
    }
  }, [user?.displayName])

  // Email state
  const [newEmail, setNewEmail] = useState("")
  const [emailConfirmPass, setEmailConfirmPass] = useState("")
  const [isUpdatingEmail, setIsUpdatingEmail] = useState(false)

  // Password state
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false)

  // Sign out state
  const [isSignOutOpen, setIsSignOutOpen] = useState(false)
  const [isLoggingOut, setIsLoggingOut] = useState(false)

  const handleUpdateName = async () => {
    if (!user || !name.trim()) {
      toast({
        variant: "destructive",
        title: "Name required",
        description: "Please enter your name before saving.",
      })
      return
    }

    setIsUpdatingName(true)
    try {
      await updateProfile(user, { displayName: name.trim() })

      if (db) {
        const userRef = doc(db, "users", user.uid)
        await setDoc(
          userRef,
          {
            displayName: name.trim(),
            email: user.email || "",
          },
          { merge: true }
        )
      }

      try {
        const freshToken = await user.getIdToken(true)
        await syncAccountProfile(freshToken, { displayName: name.trim() })
      } catch {
        // Non-blocking org ownerName sync
      }

      toast({
        title: "Profile updated",
        description: "Your display name has been saved.",
      })
    } catch {
      toast({
        variant: "destructive",
        title: "Update failed",
        description: "Could not update your display name.",
      })
    } finally {
      setIsUpdatingName(false)
    }
  }

  const [emailStepUpOpen, setEmailStepUpOpen] = useState(false)
  const [pendingEmailChange, setPendingEmailChange] = useState<string | null>(null)

  const handleUpdateEmail = async (stepUpToken?: string) => {
    if (!user || !newEmail.trim() || !emailConfirmPass) {
      toast({
        variant: "destructive",
        title: "Missing information",
        description: "Please provide both your new email and current password.",
      })
      return
    }

    setIsUpdatingEmail(true)
    try {
      const credential = EmailAuthProvider.credential(user.email!, emailConfirmPass)
      await reauthenticateWithCredential(user, credential)

      // Force token refresh so server receives fresh auth_time
      const idToken = await user.getIdToken(true)
      const targetEmail = newEmail.trim()
      const customRes = await fetch("/api/auth/action-email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          type: "change_email",
          newEmail: targetEmail,
          ...(stepUpToken ? { stepUpToken } : {}),
        }),
      })
      const customData = await customRes.json().catch(() => ({}))
      if (!customRes.ok || !customData?.ok) {
        if (typeof customData?.error === "string" && customData.error.includes("MFA_STEP_UP_REQUIRED")) {
          setEmailStepUpOpen(true)
          return
        }
        if (customData?.code === "auth/email-already-exists") {
          throw { code: "auth/email-already-in-use" }
        }
        throw new Error(customData?.error || "Could not dispatch email change confirmation.")
      }

      setPendingEmailChange(targetEmail)
      toast({
        title: "Verification sent",
        description: `A confirmation link from accounts@revlet.me was sent to ${targetEmail}, and a security notice was sent to your current address.`,
      })
      setNewEmail("")
      setEmailConfirmPass("")
    } catch (error: any) {
      let errorMessage = error?.message || "Could not update email. Please try again."

      if (error.code === "auth/wrong-password" || error.code === "auth/invalid-credential") {
        errorMessage = "Your current password is invalid."
      } else if (error.code === "auth/email-already-in-use") {
        errorMessage = "This email address is already in use by another account."
      } else if (error.code === "auth/invalid-email") {
        errorMessage = "The email address provided is not valid."
      } else if (error.code === "auth/too-many-requests") {
        errorMessage = "Too many attempts. Please try again later."
      }

      toast({
        variant: "destructive",
        title: "Update failed",
        description: errorMessage,
      })
    } finally {
      setIsUpdatingEmail(false)
    }
  }

  const [passwordStepUpOpen, setPasswordStepUpOpen] = useState(false)

  const handleUpdatePassword = async (stepUpToken?: string) => {
    if (!user || !currentPassword || !newPassword || !confirmPassword) {
      toast({
        variant: "destructive",
        title: "Incomplete form",
        description: "Please fill in all password fields.",
      })
      return
    }

    if (!user.email) {
      toast({
        variant: "destructive",
        title: "Password update unavailable",
        description: "This account does not have an email/password credential attached.",
      })
      return
    }

    if (newPassword.length < 12) {
      toast({
        variant: "destructive",
        title: "Password too short",
        description: "New password must be at least 12 characters long.",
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

    setIsUpdatingPassword(true)
    try {
      // Require Step-Up MFA before changing password whenever MFA is enrolled
      if (!stepUpToken) {
        const token = await user.getIdToken()
        const mfaRes = await fetch("/api/auth/mfa", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
        if (mfaRes?.ok && mfaRes.hasEnrolledMfa) {
          setPasswordStepUpOpen(true)
          return
        }
      }

      const credential = EmailAuthProvider.credential(user.email, currentPassword)
      await reauthenticateWithCredential(user, credential)

      await updatePassword(user, newPassword)

      const idToken = await user.getIdToken(true)
      try {
        await fetch("/api/auth/action-email", {
          method: "POST",
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ type: "password_updated" }),
        })
      } catch {
        // Non-blocking notification
      }

      toast({
        title: "Password updated",
        description: "Your password has been changed.",
      })
      setCurrentPassword("")
      setNewPassword("")
      setConfirmPassword("")
    } catch (error: any) {
      let errorMessage = "Could not update password. Please try again."

      if (error.code === "auth/wrong-password" || error.code === "auth/invalid-credential") {
        errorMessage = "Your current password is invalid."
      } else if (error.code === "auth/weak-password") {
        errorMessage = "The new password is too weak. Please use at least 12 characters."
      }

      toast({
        variant: "destructive",
        title: "Update failed",
        description: errorMessage,
      })
    } finally {
      setIsUpdatingPassword(false)
    }
  }

  const handleLogout = async () => {
    setIsLoggingOut(true)
    try {
      await signOutSession(auth)
      toast({
        title: "Signed out",
        description: "You have been signed out of your account.",
      })
      router.replace("/login")
    } catch {
      toast({
        variant: "destructive",
        title: "Sign out failed",
        description: "Could not sign out. Please try again.",
      })
      setIsLoggingOut(false)
    }
  }

  if (loading) {
    return (
      <DashboardShell>
        <div className="max-w-5xl mx-auto space-y-6">
          <Skeleton className="h-8 w-48" />
          <div className="flex flex-col lg:flex-row gap-6">
            <div className="hidden lg:flex flex-col gap-2 w-56 shrink-0">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full rounded-lg" />
              ))}
            </div>
            <div className="flex-1 space-y-4">
              {Array.from({ length: 2 }).map((_, i) => (
                <Card key={i} className="bg-card border border-border shadow-none rounded-xl overflow-hidden">
                  <CardHeader className="p-6 pb-4 space-y-2">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-3 w-56" />
                  </CardHeader>
                  <CardContent className="p-6 pt-0 space-y-3">
                    <Skeleton className="h-10 w-full rounded-md" />
                    <Skeleton className="h-9 w-28 rounded-md" />
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>
        </div>
      </DashboardShell>
    )
  }

  const navItems = [
    { id: "profile" as const, label: "Profile & Account", icon: User },
    { id: "security" as const, label: "Security & MFA", icon: Shield },
    { id: "appearance" as const, label: "Appearance", icon: Palette },
    { id: "privacy" as const, label: "Data & Privacy", icon: Lock },
  ]

  return (
    <DashboardShell>
      <div className="max-w-5xl mx-auto space-y-6 animate-in fade-in duration-300">
        {/* Header */}
        <PageHeader title="Account Settings" />

        {/* Mobile Pill Navigation */}
        <div className="lg:hidden flex items-center gap-2 overflow-x-auto pb-1 -mx-1 px-1" role="tablist" aria-label="Settings sections">
          {navItems.map(({ id, label, icon: Icon }) => {
            const active = activeSection === id
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(id)}
                className={`inline-flex items-center gap-2 px-3 h-10 rounded-lg text-xs font-medium whitespace-nowrap transition-colors shrink-0 ${
                  active
                    ? "bg-primary text-primary-foreground"
                    : "bg-card border border-border text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            )
          })}
        </div>

        <div className="flex flex-col lg:flex-row gap-6 items-start">
          {/* Desktop Sticky Sidebar Navigation */}
          <aside className="hidden lg:flex flex-col gap-1 w-56 shrink-0 sticky top-20">
            {navItems.map(({ id, label, icon: Icon }) => {
              const active = activeSection === id
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveSection(id)}
                  className={`w-full flex items-center gap-2.5 px-3 h-10 rounded-lg text-xs font-medium transition-colors text-left ${
                    active
                      ? "bg-card text-foreground border border-border shadow-xs font-semibold"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{label}</span>
                </button>
              )
            })}

            <div className="pt-4 mt-4 border-t border-border space-y-1">
              <div className="px-3 pb-1 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                Workspace
              </div>
              <button
                type="button"
                onClick={() => router.push("/management/team")}
                className="w-full flex items-center justify-between px-3 h-10 rounded-lg text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <Users className="h-4 w-4 shrink-0" />
                  <span>Team Management</span>
                </span>
                <ExternalLink className="h-3 w-3 opacity-60" />
              </button>
              <button
                type="button"
                onClick={() => router.push("/services/email")}
                className="w-full flex items-center justify-between px-3 h-10 rounded-lg text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              >
                <span className="flex items-center gap-2.5">
                  <Mail className="h-4 w-4 shrink-0" />
                  <span>Email & DNS</span>
                </span>
                <ExternalLink className="h-3 w-3 opacity-60" />
              </button>
            </div>
          </aside>

          {/* Main Content Area */}
          <div className="flex-1 min-w-0 w-full space-y-6">

        {/* Appearance */}
        {activeSection === "appearance" && (
        <Card className="bg-card border border-border shadow-none rounded-xl overflow-hidden">
          <CardHeader className="p-6 pb-4">
            <CardTitle className="text-sm font-headline font-semibold text-foreground">
              Appearance
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">
              Choose how Revlet looks on this device
            </CardDescription>
          </CardHeader>
          <CardContent className="p-6 pt-0">
            <div className="grid grid-cols-3 gap-3 max-w-md" role="radiogroup" aria-label="Theme mode">
              {(
                [
                  { value: "light", label: "Light", icon: Sun },
                  { value: "dark", label: "Dark", icon: Moon },
                  { value: "system", label: "System", icon: Monitor },
                ] as const
              ).map(({ value, label, icon: Icon }) => {
                const isSelected = theme === value
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() => setTheme(value as Theme)}
                    className={`flex flex-col items-center justify-center gap-2 rounded-lg border p-3 text-xs font-medium transition-colors ${
                      isSelected
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{label}</span>
                  </button>
                )
              })}
            </div>
          </CardContent>
        </Card>
        )}

        {/* 1. Profile Details */}
        {activeSection === "profile" && (
        <>
        <Card className="bg-card border border-border shadow-none rounded-xl overflow-hidden">
          <CardHeader className="p-6 pb-4">
            <CardTitle className="text-sm font-headline font-semibold text-foreground">
              Profile Details
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">
              Display name shown across your organizations and administrative activities
            </CardDescription>
          </CardHeader>
          <CardContent className="p-6 pt-0 space-y-4">
            <div className="space-y-1.5 max-w-md">
              <Label htmlFor="display-name" className="text-xs font-medium text-foreground">
                Display Name
              </Label>
              <Input
                id="display-name"
                placeholder="Alex Morgan"
                className="h-9 text-xs border-border rounded-lg bg-background"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="space-y-1.5 max-w-md">
              <Label htmlFor="readonly-email" className="text-xs font-medium text-foreground">
                Current Account Email
              </Label>
              <Input
                id="readonly-email"
                value={user?.email || ""}
                disabled
                className="h-9 text-xs font-mono bg-muted border-border rounded-lg text-muted-foreground cursor-not-allowed"
              />
            </div>

            <div className="pt-2 flex justify-start">
              <Button
                onClick={handleUpdateName}
                disabled={isUpdatingName || !name.trim()}
                className="bg-primary hover:bg-primary/90 text-primary-foreground font-medium text-xs h-9 px-4 rounded-lg transition-colors"
              >
                {isUpdatingName && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" strokeWidth={1.5} />
                )}
                Save Changes
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* 2. Administrative Email Change */}
        <Card className="bg-card border border-border shadow-none rounded-xl overflow-hidden">
          <CardHeader className="p-6 pb-4">
            <CardTitle className="text-sm font-headline font-semibold text-foreground">
              Administrative Email
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">
              Update your primary login address. A verification link will be sent to confirm ownership
            </CardDescription>
          </CardHeader>
          <CardContent className="p-6 pt-0 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="new-email" className="text-xs font-medium text-foreground">
                  New Email Address
                </Label>
                <Input
                  id="new-email"
                  type="email"
                  placeholder="admin@example.com"
                  className="h-9 text-xs border-border rounded-lg bg-background"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="verify-pass" className="text-xs font-medium text-foreground">
                  Current Password
                </Label>
                <Input
                  id="verify-pass"
                  type="password"
                  placeholder="••••••••"
                  className="h-9 text-xs border-border rounded-lg bg-background"
                  value={emailConfirmPass}
                  onChange={(e) => setEmailConfirmPass(e.target.value)}
                />
              </div>
            </div>

            <div className="flex items-start gap-2 p-3 bg-muted/50 rounded-lg border border-border text-xs text-muted-foreground">
              <Info className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5" strokeWidth={1.5} />
              <p className="leading-relaxed">
                A confirmation link will be delivered to the new address. Your account email remains unchanged until verified.
              </p>
            </div>

            {pendingEmailChange && (
              <div className="flex items-center justify-between gap-2 p-3 bg-yellow-100 dark:bg-yellow-900/30 rounded-lg border border-yellow-200 dark:border-yellow-800 text-xs text-yellow-900 dark:text-yellow-100">
                <span>
                  Pending verification for <span className="font-mono font-medium">{pendingEmailChange}</span>.
                </span>
                <button
                  type="button"
                  onClick={() => setPendingEmailChange(null)}
                  className="text-yellow-800 dark:text-yellow-200 hover:underline font-medium shrink-0"
                >
                  Dismiss
                </button>
              </div>
            )}

            <div className="pt-1 flex justify-start">
              <Button
                onClick={() => void handleUpdateEmail()}
                disabled={isUpdatingEmail || !newEmail.trim() || !emailConfirmPass}
                className="bg-primary hover:bg-primary/90 text-primary-foreground font-medium text-xs h-9 px-4 rounded-lg transition-colors"
              >
                {isUpdatingEmail && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" strokeWidth={1.5} />
                )}
                Send Verification
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* 3. Password and Security */}
        </>
        )}
        {activeSection === "security" && (
        <>
        <Card className="bg-card border border-border shadow-none rounded-xl overflow-hidden">
          <CardHeader className="p-6 pb-4">
            <CardTitle className="text-sm font-headline font-semibold text-foreground">
              Password and Security
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">
              Protect your administrative account with a strong password of at least 12 characters
            </CardDescription>
          </CardHeader>
          <CardContent className="p-6 pt-0 space-y-4">
            <div className="space-y-1.5 max-w-sm">
              <Label htmlFor="old-pass" className="text-xs font-medium text-foreground">
                Current Password
              </Label>
              <Input
                id="old-pass"
                type="password"
                autoComplete="current-password"
                placeholder="••••••••••••"
                className="h-9 text-base sm:text-xs border-border rounded-lg bg-background"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="new-pass" className="text-xs font-medium text-foreground">
                  New Password
                </Label>
                <Input
                  id="new-pass"
                  type="password"
                  autoComplete="new-password"
                  placeholder="Minimum 12 characters"
                  className="h-9 text-base sm:text-xs border-border rounded-lg bg-background"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="confirm-pass" className="text-xs font-medium text-foreground">
                  Confirm New Password
                </Label>
                <Input
                  id="confirm-pass"
                  type="password"
                  autoComplete="new-password"
                  placeholder="Re-enter password"
                  className="h-9 text-base sm:text-xs border-border rounded-lg bg-background"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
            </div>

            <div className="pt-1 flex justify-start">
              <Button
                onClick={() => void handleUpdatePassword()}
                disabled={
                  isUpdatingPassword ||
                  !currentPassword ||
                  newPassword.length < 12 ||
                  newPassword !== confirmPassword
                }
                className="bg-primary hover:bg-primary/90 text-primary-foreground font-medium text-xs h-9 px-4 rounded-lg transition-colors"
              >
                {isUpdatingPassword && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" strokeWidth={1.5} />
                )}
                Update Password
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* 4. Active Session */}
        <MfaEnrollmentCard />
        </>
        )}

        {/* 5. Data & Privacy (Personal Export & Erasure) */}
        {activeSection === "privacy" && (
        <>
        <Card id="privacy" className="rounded-xl border border-border shadow-none bg-card">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-headline font-semibold text-foreground">
              Data &amp; Privacy
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">
              Download a machine-readable copy of your personal account data or permanently erase your account. Delete any organizations you own from Account Home first. Read our <a href="https://revlet.me/privacy/" target="_blank" rel="noopener noreferrer" className="underline hover:text-primary">Privacy Policy</a>, <a href="https://revlet.me/terms/" target="_blank" rel="noopener noreferrer" className="underline hover:text-primary">Terms</a> and <a href="https://revlet.me/cookies/" target="_blank" rel="noopener noreferrer" className="underline hover:text-primary">Cookie Policy</a>, or write to <a href="mailto:revlet@shivm.co" className="underline hover:text-primary">revlet@shivm.co</a> for other data requests.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <Button
              variant="outline"
              onClick={() => void handleExportAccountData()}
              disabled={isExportingData}
              className="h-9 text-xs font-medium rounded-lg border-border"
            >
              {isExportingData ? (
                <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" strokeWidth={1.5} />
              ) : (
                <Download className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
              )}
              Export Personal Data (JSON)
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setDeleteConfirmEmail("")
                setIsDeleteAccountOpen(true)
              }}
              className="h-9 text-xs font-medium rounded-lg border-rose-200 dark:border-rose-800 text-destructive hover:bg-rose-50 dark:hover:bg-rose-900/30 hover:text-destructive"
            >
              <Trash2 className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
              Delete Personal Account
            </Button>
          </CardContent>
        </Card>

        {/* 6. Legal Policies & Telemetry */}
        <Card className="rounded-xl border border-border shadow-none bg-card">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-headline font-semibold text-foreground">
              Legal Policies &amp; Telemetry
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">
              Review our platform policies or manage optional diagnostics and telemetry preferences.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-muted/50 p-3.5">
              <div className="space-y-0.5">
                <Label htmlFor="allow-telemetry-switch" className="text-xs font-semibold text-foreground cursor-pointer">
                  Allow Telemetry Services
                </Label>
                <p className="text-xs text-muted-foreground">
                  Help improve Revlet reliability with optional performance and crash diagnostics. Essential security storage always stays active.
                </p>
              </div>
              <Switch
                id="allow-telemetry-switch"
                checked={telemetryEnabled}
                onCheckedChange={(checked) => {
                  setTelemetryEnabled(checked)
                  setTelemetryConsent(checked)
                  if (typeof window !== "undefined") {
                    window.dispatchEvent(new Event("revlet-telemetry-consent-changed"))
                  }
                  toast({
                    title: checked ? "Telemetry enabled" : "Telemetry disabled",
                    description: "Your diagnostic preference has been saved.",
                  })
                }}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {[
                { label: "Privacy Policy", detail: "How Revlet collects and protects data", href: "https://revlet.me/privacy/" },
                { label: "Terms of Service", detail: "Platform usage and service terms", href: "https://revlet.me/terms/" },
                { label: "Refund Policy", detail: "Cancellations and refund eligibility", href: "https://revlet.me/refund-policy/" },
                { label: "Cookie Policy", detail: "Essential storage and optional telemetry", href: "https://revlet.me/cookies/" },
              ].map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-3 rounded-lg border border-border px-3.5 py-2.5 text-left transition-colors hover:bg-muted"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-foreground">{item.label}</p>
                    <p className="text-[11px] text-muted-foreground truncate">{item.detail}</p>
                  </div>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                </a>
              ))}
            </div>
          </CardContent>
        </Card>
        </>
        )}

        {activeSection === "profile" && (
        <div className="rounded-xl border border-border bg-card p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h3 className="text-sm font-headline font-semibold text-foreground">
              Active Session
            </h3>
            <p className="text-xs text-muted-foreground">
              Currently signed in as{" "}
              <span className="font-mono text-foreground">{user?.email || "Administrator"}</span>
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() => setIsSignOutOpen(true)}
            disabled={isLoggingOut}
            className="border-border text-destructive hover:bg-destructive/10 hover:text-destructive text-xs font-medium h-9 px-4 rounded-lg transition-colors shrink-0"
          >
            <LogOut className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
            <span>Sign Out</span>
          </Button>
        </div>
        )}
          </div>
        </div>
      </div>

      {/* Confirmation Dialog for Sign Out */}
      <AlertDialog open={isSignOutOpen} onOpenChange={setIsSignOutOpen}>
        <AlertDialogContent className="bg-card border border-border rounded-xl max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
              Sign Out
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
              Are you sure you want to sign out? You will need to sign back in to access your organizations and services.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 pt-2">
            <AlertDialogCancel
              disabled={isLoggingOut}
              className="h-9 text-xs font-medium rounded-lg border-border"
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleLogout}
              disabled={isLoggingOut}
              className="h-9 text-xs font-medium bg-destructive hover:bg-destructive/90 text-destructive-foreground rounded-lg"
            >
              {isLoggingOut && (
                <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
              )}
              Sign Out
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <StepUpMfaDialog
        open={emailStepUpOpen}
        onOpenChange={setEmailStepUpOpen}
        actionLabel="change your account email address"
        onVerified={(token) => {
          void handleUpdateEmail(token)
        }}
      />

      <StepUpMfaDialog
        open={passwordStepUpOpen}
        onOpenChange={setPasswordStepUpOpen}
        actionLabel="change your account password"
        onVerified={(token) => {
          void handleUpdatePassword(token)
        }}
      />

      <AlertDialog open={isDeleteAccountOpen} onOpenChange={setIsDeleteAccountOpen}>
        <AlertDialogContent className="bg-card border border-border rounded-xl max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
              Delete Personal Account
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-xs text-muted-foreground leading-relaxed">
                <p>
                  This permanently erases your personal Revlet profile, MFA factors, and memberships in shared workspaces. If you still own any organization, delete it from Account Home first.
                </p>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-foreground">
                    Type <span className="font-mono">{user?.email}</span> to confirm:
                  </Label>
                  <Input
                    value={deleteConfirmEmail}
                    onChange={(e) => setDeleteConfirmEmail(e.target.value)}
                    placeholder={user?.email || "you@example.com"}
                    className="h-9 text-xs border-border bg-background"
                  />
                </div>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 pt-2">
            <AlertDialogCancel disabled={isDeletingAccount} className="h-9 text-xs font-medium rounded-lg border-border">
              Cancel
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={
                isDeletingAccount ||
                !user?.email ||
                deleteConfirmEmail.trim().toLowerCase() !== user.email.toLowerCase()
              }
              onClick={() => void handleDeletePersonalAccount()}
              className="h-9 text-xs font-medium rounded-lg"
            >
              {isDeletingAccount && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
              Permanently Delete Account
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <StepUpMfaDialog
        open={Boolean(privacyStepUpAction)}
        onOpenChange={(open) => { if (!open) setPrivacyStepUpAction(null) }}
        actionLabel={
          privacyStepUpAction === "delete"
            ? "permanently delete your personal account"
            : "export your personal account data"
        }
        onVerified={(token) => {
          const act = privacyStepUpAction
          setPrivacyStepUpAction(null)
          if (act === "export") {
            void handleExportAccountData(token)
          } else if (act === "delete") {
            void handleDeletePersonalAccount(token)
          }
        }}
      />
    </DashboardShell>
  )
}
