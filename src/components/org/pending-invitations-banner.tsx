"use client"

import { useActiveOrg } from "@/hooks/use-active-org"
import { useEffect, useState, useCallback } from "react"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { Loader2, MailCheck, ShieldAlert } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { acceptPendingInvitations, listMyPendingInvitations } from "@/app/actions/team"

const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)

interface PendingInviteItem {
  id: string
  inviterName: string
  isPrivileged: boolean
  orgs: Array<{ id: string; name: string; domain: string; permissions: string[] }>
}

export function PendingInvitationsBanner() {
  const { user } = useUser()
  const router = useRouter()
  const { setActiveOrgId } = useActiveOrg()
  const [invites, setInvites] = useState<PendingInviteItem[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const [pendingIdsForMfa, setPendingIdsForMfa] = useState<string[] | undefined>(undefined)

  const loadPending = useCallback(async () => {
    if (!user || !user.emailVerified) {
      setInvites([])
      return
    }
    try {
      const idToken = await user.getIdToken()
      const res = await listMyPendingInvitations(idToken)
      if (res.success && Array.isArray(res.data)) {
        setInvites(res.data)
      }
    } catch {
      // Non-blocking
    }
  }, [user])

  useEffect(() => {
    void loadPending()
  }, [loadPending])

  const handleJoin = async (inviteIds?: string[], stepUpToken?: string) => {
    if (!user) return
    const key = inviteIds && inviteIds.length === 1 ? inviteIds[0] : "ALL"
    setBusyId(key)
    try {
      const idToken = await user.getIdToken(true)
      const res = await acceptPendingInvitations(idToken, inviteIds, stepUpToken)
      if (!res.success) {
        if (typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
          setPendingIdsForMfa(inviteIds)
          setStepUpOpen(true)
          return
        }
        if (typeof res.error === "string" && res.error.includes("MFA_ENROLLMENT_REQUIRED")) {
          toast({
            variant: "destructive",
            title: "2-Step Verification Required",
            description: "Enable 2-Step Verification in Account Settings before accepting privileged workspace access.",
          })
          router.push("/management/settings?section=security")
          return
        }
        throw new Error(res.error || "Could not accept invitation.")
      }
      toast({
        title: key === "ALL" ? "Joined all pending workspaces" : "Joined workspace",
        description: "Your workspace access is now active.",
      })
      if (res.data?.primaryOrgId) {
        setActiveOrgId(res.data.primaryOrgId)
      }
      await loadPending()
      const perms = Array.isArray(res.data?.primaryPerms) ? res.data.primaryPerms : []
      if (key !== "ALL" && perms.length > 0) {
        if (perms.every((p: string) => p.startsWith("DNS:"))) {
          router.push("/account/home")
        } else if (perms.every((p: string) => p.startsWith("Email:"))) {
          router.push("/services/email/users")
        }
      }
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not join",
        description: err?.message || "Please try again.",
      })
    } finally {
      setBusyId(null)
    }
  }

  if (invites.length === 0) return null

  return (
    <>
      <Card className="bg-card border-input shadow-none rounded-xl overflow-hidden">
        <CardContent className="p-4 sm:p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MailCheck className="w-4 h-4 text-foreground shrink-0" />
              <h2 className="text-sm font-semibold text-foreground">
                Pending Workspace Invitations ({invites.length})
              </h2>
            </div>
            {invites.length > 1 && (
              <Button
                type="button"
                size="sm"
                disabled={busyId !== null}
                onClick={() => void handleJoin(undefined)}
                className="h-8 px-3 text-xs bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg"
              >
                {busyId === "ALL" && <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />}
                Join All ({invites.length})
              </Button>
            )}
          </div>

          <div className="divide-y divide-border border border-border rounded-lg bg-background/50">
            {invites.map((inv) => (
              <div
                key={inv.id}
                className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-0.5 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-foreground">
                      {inv.orgs.map((o) => o.name).join(", ")}
                    </span>
                    {inv.isPrivileged && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 text-[10px] font-medium">
                        <ShieldAlert className="w-3 h-3" />
                        Privileged role
                      </span>
                    )}
                  </div>
                  <p className="text-muted-foreground">
                    Invited by {inv.inviterName} ·{" "}
                    {inv.orgs.map((o) => o.permissions.join(", ")).join(" · ")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busyId !== null}
                  onClick={() => void handleJoin([inv.id])}
                  className="h-8 px-3 text-xs bg-card border-input hover:bg-muted rounded-lg shrink-0"
                >
                  {busyId === inv.id && <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />}
                  Join Workspace
                </Button>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <StepUpMfaDialog
        open={stepUpOpen}
        onOpenChange={setStepUpOpen}
        actionLabel="accept a privileged workspace invitation"
        onVerified={(token) => {
          void handleJoin(pendingIdsForMfa, token)
        }}
      />
    </>
  )
}
