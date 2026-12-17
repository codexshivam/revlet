"use client"

import { FeatureErrorBoundary } from "@/components/ui/feature-error-boundary"
import * as React from "react"
import dynamic from "next/dynamic"
import Link from "next/link"
import { LayoutDashboard, Globe, Mail, Users, WifiOff } from "lucide-react"
import { guardOfflineAction, isClientOffline } from "@/lib/network-status"
import { toast } from "@/hooks/use-toast"
import { RecursiveSidebar } from "@/components/layout/recursive-sidebar"
import { TopHeader } from "@/components/layout/top-header"
import { cn } from "@/lib/utils"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import { usePathname, useRouter, useSearchParams } from "next/navigation"

const CommandPalette = dynamic(
  () => import("@/components/layout/command-palette").then((mod) => mod.CommandPalette),
  { ssr: false }
)

const InsidePersistentShellContext = React.createContext(false)

const verifiedMfaUids = new Set<string>()

function isMfaCachedForUser(uid: string): boolean {
  return verifiedMfaUids.has(uid)
}

function cacheMfaForUser(uid: string) {
  verifiedMfaUids.add(uid)
}

function WorkspaceSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      className="min-h-screen h-[100dvh] w-full flex items-center justify-center bg-card px-6 select-none"
    >
      <div className="flex flex-col items-center gap-3 text-center">
        <img
          src="/brand/revlet-mark.svg"
          alt="Revlet Admin Center"
          className="w-12 h-12 shrink-0 select-none dark:invert"
        />
        <div className="space-y-1">
          <div className="text-xl font-semibold tracking-tight text-foreground font-headline">
            Admin Center
          </div>
          <p className="text-xs text-muted-foreground tracking-wide">
            Powered by Revlet Platform
          </p>
        </div>
      </div>
    </div>
  )
}

function DashboardShellInner({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  const { user, loading } = useUser()
  const { orgs, setActiveOrgId, routeOrgKey, isRouteOrgResolving, isRouteOrgUnavailable, error: orgsError, loading: orgsLoading, refreshOrgs } = useActiveOrg()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [mfaAllowed, setMfaAllowed] = React.useState(() =>
    user ? isMfaCachedForUser(user.uid) : false
  )
  const [isOffline, setIsOffline] = React.useState(false)

  React.useEffect(() => {
    if (typeof window === "undefined") return
    setIsOffline(!navigator.onLine)
    const onOnline = () => {
      setIsOffline(false)
      void refreshOrgs()
      window.dispatchEvent(new Event("revlet-orgs-refresh"))
      toast({
        title: "Back online",
        description: "Connection restored. Syncing workspace state.",
      })
    }
    const onOffline = () => {
      setIsOffline(true)
      toast({
        variant: "destructive",
        title: "You’re offline",
        description: "Changes cannot be saved until you reconnect.",
      })
    }
    window.addEventListener("online", onOnline)
    window.addEventListener("offline", onOffline)
    const onSignOut = () => {
      verifiedMfaUids.clear()
      setMfaAllowed(false)
    }
    window.addEventListener("revlet-signout", onSignOut)
    return () => {
      window.removeEventListener("online", onOnline)
      window.removeEventListener("offline", onOffline)
      window.removeEventListener("revlet-signout", onSignOut)
    }
  }, [refreshOrgs])

  const buildLoginRedirect = React.useCallback(
    (mfaRequired = false) => {
      const qs = searchParams?.toString()
      const rawReturn = pathname && pathname.startsWith("/") ? `${pathname}${qs ? `?${qs}` : ""}` : "/account/home"
      const safeReturn =
        rawReturn.startsWith("/") && !rawReturn.startsWith("//") && !rawReturn.startsWith("/login")
          ? rawReturn
          : "/account/home"
      const params = new URLSearchParams()
      if (mfaRequired) params.set("mfa", "1")
      if (safeReturn !== "/account/home") params.set("next", safeReturn)
      const qStr = params.toString()
      return qStr ? `/login?${qStr}` : "/login"
    },
    [pathname, searchParams]
  )

  const [mfaCheckError, setMfaCheckError] = React.useState<string | null>(null)

  const verifyMfa = React.useCallback(
    (activeUser: NonNullable<typeof user>, isCancelled: () => boolean) => {
      setMfaCheckError(null)
      activeUser
        .getIdToken()
        .then((token) =>
          fetch("/api/auth/mfa", {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
          })
        )
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (isCancelled()) return
          // Fail closed with a retryable error screen on verification service failure
          // (avoids login <-> dashboard redirect loops while never bypassing MFA).
          if (!data || !data.ok) {
            verifiedMfaUids.delete(activeUser.uid)
            setMfaAllowed(false)
            setMfaCheckError("Unable to verify your 2-Step Verification session. Please retry.")
            return
          }
          if ((data.hasEnrolledMfa || data.enforceMfa) && !data.mfaSessionVerified) {
            verifiedMfaUids.delete(activeUser.uid)
            if (typeof window !== "undefined") {
              try {
                sessionStorage.removeItem("revlet_mfa_verified_uid")
              } catch {
                // ignore
              }
            }
            router.replace(buildLoginRedirect(true))
            return
          }
          cacheMfaForUser(activeUser.uid)
          setMfaAllowed(true)
        })
        .catch(() => {
          if (!isCancelled()) {
            if (isClientOffline() && isMfaCachedForUser(activeUser.uid)) {
              setMfaAllowed(true)
              return
            }
            verifiedMfaUids.delete(activeUser.uid)
            setMfaAllowed(false)
            setMfaCheckError(
              isClientOffline()
                ? "You appear to be offline. Reconnect to verify your 2-Step Verification session."
                : "Network error while verifying 2-Step Verification. Please retry."
            )
          }
        })
    },
    [router, buildLoginRedirect]
  )

  React.useEffect(() => {
    if (!loading && !user) {
      if (typeof document !== "undefined") {
        const secure = window.location.protocol === "https:" ? "; Secure" : ""
        document.cookie = `revlet_session_hint=; Path=/; Max-Age=0; SameSite=Lax${secure}`
      }
      router.replace(buildLoginRedirect(false))
      return
    }
    if (!loading && user) {
      if (typeof document !== "undefined") {
        const secure = window.location.protocol === "https:" ? "; Secure" : ""
        document.cookie = `revlet_session_hint=1; Path=/; Max-Age=2592000; SameSite=Lax${secure}`
      }
      if (isMfaCachedForUser(user.uid)) {
        setMfaAllowed(true)
      }
      let cancelled = false
      verifyMfa(user, () => cancelled)

      // Recheck authorization if browser restores a protected page from bfcache
      const handlePageShow = (event: PageTransitionEvent) => {
        if (event.persisted && !cancelled) {
          verifyMfa(user, () => cancelled)
        }
      }
      window.addEventListener("pageshow", handlePageShow)
      return () => {
        cancelled = true
        window.removeEventListener("pageshow", handlePageShow)
      }
    }
  }, [user, loading, router, buildLoginRedirect, verifyMfa])

  if (mfaCheckError && user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-6">
        <div className="max-w-sm w-full rounded-xl border border-border bg-card p-6 space-y-4 text-center">
          <h2 className="text-sm font-semibold text-foreground">Security Check Unavailable</h2>
          <p className="text-xs text-muted-foreground">{mfaCheckError}</p>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => verifyMfa(user, () => false)}
              className="px-3.5 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90"
            >
              Retry Verification
            </button>
            <button
              type="button"
              onClick={() => router.replace(buildLoginRedirect(true))}
              className="px-3.5 py-2 rounded-lg border border-border text-muted-foreground text-xs font-medium hover:bg-muted"
            >
              Sign In Again
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (loading || !user || !mfaAllowed) {
    return <WorkspaceSkeleton />
  }

  return (
    <InsidePersistentShellContext.Provider value={true}>
      <div
        className="h-screen h-[100dvh] w-full flex bg-background overflow-hidden pt-[env(safe-area-inset-top)]"
        onSubmitCapture={(e) => {
          if (guardOfflineAction()) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
      >
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-lg focus:bg-primary focus:text-primary-foreground focus:text-xs focus:font-medium focus:shadow-md focus:outline-none"
        >
          Skip to main content
        </a>
        <CommandPalette />
        <RecursiveSidebar />
        <div className="flex-1 flex flex-col min-w-0 bg-background h-full overflow-hidden">
          <TopHeader />
          {isOffline && (
            <div
              role="status"
              aria-live="polite"
              className="border-b border-border bg-muted text-foreground px-4 py-2 text-sm flex items-center justify-between gap-3 shrink-0"
            >
              <span className="flex items-center gap-2">
                <WifiOff className="w-3.5 h-3.5 shrink-0" />
                You’re offline. Reconnect to sync your workspace and save changes.
              </span>
              <button
                type="button"
                onClick={() => {
                  if (guardOfflineAction("refresh your workspace")) return
                  setIsOffline(false)
                  void refreshOrgs()
                  if (user) verifyMfa(user, () => false)
                }}
                className="px-2.5 py-1 rounded border border-border bg-card text-foreground font-medium hover:bg-background transition-colors"
              >
                Retry
              </button>
            </div>
          )}
          <main
            id="main-content"
            tabIndex={-1}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden custom-scrollbar bg-background focus:outline-none"
          >
            <div
              className={cn(
                "workspace-content",
                className
              )}
            >
              <div className="min-w-0 flex-1 space-y-6">
                {orgsError && (routeOrgKey || pathname === "/account/home" || pathname.startsWith("/services/")) ? (
                  <div role="alert" className="mx-auto my-12 max-w-lg space-y-3 rounded-xl border border-border bg-card p-6 text-center">
                    <h1 className="text-base font-semibold text-foreground">Organizations unavailable</h1>
                    <p className="text-sm text-muted-foreground">{orgsError}</p>
                    <button
                      type="button"
                      disabled={orgsLoading}
                      className="min-h-11 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
                      onClick={() => void refreshOrgs()}
                    >
                      {orgsLoading ? "Trying again…" : "Try again"}
                    </button>
                  </div>
                ) : isRouteOrgResolving ? (
                  <div className="space-y-4 py-6">
                    <div className="h-7 w-48 rounded bg-muted" />
                    <div className="h-36 w-full rounded-xl border border-border bg-card" />
                  </div>
                ) : isRouteOrgUnavailable ? (
                  <div className="max-w-lg mx-auto my-12 rounded-xl border border-border bg-card p-6 text-center space-y-4">
                    <div className="space-y-1.5">
                      <h1 className="text-base font-semibold text-foreground">
                        Workspace unavailable
                      </h1>
                      <p className="text-sm text-muted-foreground">
                        You do not have access to workspace <span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded">{routeOrgKey}</span>, or it no longer exists.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      {orgs[0] ? (
                        <Link
                          href="/account/home"
                          onClick={() => setActiveOrgId(orgs[0].id)}
                          className="inline-flex items-center justify-center rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
                        >
                          Open {orgs[0].name || orgs[0].domain}
                        </Link>
                      ) : null}
                      <Link
                        href="/account/home"
                        className="inline-flex items-center justify-center rounded-lg border border-border bg-card px-4 py-2 text-xs font-medium text-muted-foreground hover:bg-muted transition-colors"
                      >
                        Go to Account Home
                      </Link>
                    </div>
                  </div>
                ) : (
                  <FeatureErrorBoundary key={pathname} label="Workspace page">
                    {children}
                  </FeatureErrorBoundary>
                )}
              </div>
            </div>
          </main>
          {/* Compact mobile bottom navigation bar (44px+ touch targets) */}
          <nav
            aria-label="Mobile workspace navigation"
            className="md:hidden shrink-0 border-t border-border bg-card grid grid-cols-4 px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]"
          >
            {[
              {
                label: "Overview",
                icon: LayoutDashboard,
                href: "/account/home",
                active: pathname === "/account/home" || /^\/orgs\/[^/]+\/overview(?:\/|$)/.test(pathname || ""),
              },
              {
                label: "Email",
                icon: Mail,
                href: "/services/email",
                active:
                  pathname === "/services/email" ||
                  (pathname || "").startsWith("/services/email/") ||
                  /^\/orgs\/[^/]+\/email(?:\/|$)/.test(pathname || ""),
              },
              {
                label: "Migrate",
                icon: Globe,
                href: "/migrations",
                active:
                  pathname === "/migrations" ||
                  (pathname || "").startsWith("/migrations/"),
              },
              {
                label: "Team",
                icon: Users,
                href: "/management/team",
                active:
                  pathname === "/management/team" ||
                  (pathname || "").startsWith("/management/team/") ||
                  /^\/orgs\/[^/]+\/team(?:\/|$)/.test(pathname || ""),
              },
            ].map((item) => (
              <Link
                key={item.label}
                href={item.href}
                aria-current={item.active ? "page" : undefined}
                className={cn(
                  "min-h-control-lg flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium transition-colors",
                  item.active ? "text-foreground font-semibold" : "text-muted-foreground hover:text-foreground"
                )}
              >
                <item.icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </Link>
            ))}
          </nav>
        </div>
      </div>
    </InsidePersistentShellContext.Provider>
  )
}

export function DashboardShell({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  const insidePersistentShell = React.useContext(InsidePersistentShellContext)
  if (insidePersistentShell) {
    return <>{children}</>
  }
  return (
    <React.Suspense fallback={<WorkspaceSkeleton />}>
      <DashboardShellInner className={className}>{children}</DashboardShellInner>
    </React.Suspense>
  )
}

const PERSISTENT_WORKSPACE_PREFIXES = ["/orgs", "/account", "/services", "/management"]

/**
 * Mounts one persistent DashboardShell across Revlet workspace routes
 * (/account/*, /services/*, /management/*) so sidebar, header, and org state
 * stay mounted while switching between Home, DNS, Email, Team, and Settings.
 */
export function PersistentWorkspaceFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const isWorkspaceRoute = Boolean(
    pathname &&
      PERSISTENT_WORKSPACE_PREFIXES.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
      )
  )

  if (!isWorkspaceRoute) {
    return <>{children}</>
  }

  return <DashboardShell>{children}</DashboardShell>
}
