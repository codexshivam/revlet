"use client"

import Link from "next/link"
import { useCallback, useEffect, useState } from "react"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { FeatureErrorBoundary } from "@/components/ui/feature-error-boundary"
import { QuarantineSection } from "./email-governance/quarantine-section"
import { AuditSection } from "./email-governance/audit-section"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import { getGovernanceOverview, resolveQuarantineItem, exportSiemAuditLogs, type LegalHoldRecord, type DlpRuleRecord, type TransportRuleRecord, type QuarantineItemRecord, type SharedMailboxRecord, type AuditLogRecord } from "@/app/actions/email-governance"
import { SharedMailboxSection } from "./email-governance/shared-section"
import { MailProtectionSection } from "./email-governance/protection-section"
import { DiscoverySection } from "./email-governance/discovery-section"

interface EmailGovernancePanelProps {
  orgId: string
  domain: string
  mode?: "shared" | "quarantine" | "dlp" | "ediscovery" | "audit"
}

export function EmailGovernancePanel(props: EmailGovernancePanelProps) {
  return (
    <FeatureErrorBoundary key={`${props.orgId}:${props.mode || ""}`} label="Email governance">
      <EmailGovernanceContent {...props} />
    </FeatureErrorBoundary>
  )
}

function EmailGovernanceContent({ orgId, domain, mode }: EmailGovernancePanelProps) {
  const { user } = useUser()
  const [requestedSection, setActiveSection] = useState<"shared" | "quarantine" | "dlp" | "ediscovery" | "audit">(
    mode || "quarantine"
  )
  useEffect(() => {
    if (mode) setActiveSection(mode)
  }, [mode])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [capabilities, setCapabilities] = useState<{
    canEmailAdmin: boolean
    canSecurityAdmin: boolean
    canComplianceAdmin: boolean
  } | null>(null)
  const [legalHolds, setLegalHolds] = useState<LegalHoldRecord[]>([])
  const [dlpRules, setDlpRules] = useState<DlpRuleRecord[]>([])
  const [transportRules, setTransportRules] = useState<TransportRuleRecord[]>([])
  const [quarantineItems, setQuarantineItems] = useState<QuarantineItemRecord[]>([])
  const [sharedMailboxes, setSharedMailboxes] = useState<SharedMailboxRecord[]>([])
  const [domainUsers, setDomainUsers] = useState<Array<{ email: string; displayName: string }>>([])
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([])
  const [planTier, setPlanTier] = useState<"free" | "pro">("free")

  // Step-Up MFA state
  const [stepUpToken, setStepUpToken] = useState<string | null>(null)
  const [mfaPromptOpen, setMfaPromptOpen] = useState(false)
  const [mfaActionLabel, setMfaActionLabel] = useState("")
  const [pendingAction, setPendingAction] = useState<((token: string) => Promise<void>) | null>(null)

  const [busy, setBusy] = useState(false)

  const loadData = useCallback(async (showLoading = true) => {
    if (!user || !orgId) return
    if (showLoading) setLoading(true)
    setLoadError(null)
    try {
      const idToken = await user.getIdToken()
      const res = await getGovernanceOverview(idToken, orgId)
      if (res.success && res.data) {
        setCapabilities(res.data.capabilities)
        setPlanTier(res.data.planTier === "pro" ? "pro" : "free")
        setLegalHolds(res.data.legalHolds)
        setDlpRules(res.data.dlpRules)
        setTransportRules(res.data.transportRules)
        setQuarantineItems(res.data.quarantineItems)
        setSharedMailboxes(res.data.sharedMailboxes)
        setDomainUsers(Array.isArray(res.data.domainUsers) ? res.data.domainUsers : [])
        setAuditLogs(res.data.auditLogs)
      } else {
        setLoadError(res.error || "Could not load governance data for this organization.")
      }
    } catch {
      setLoadError("Could not load governance data for this organization.")
    } finally {
      setLoading(false)
    }
  }, [user, orgId])

  useEffect(() => {
    loadData()
  }, [loadData])

  const runWithStepUp = async (
    label: string,
    fn: (tokenToUse: string) => Promise<{ success: boolean; error?: string }>
  ) => {
    const activeToken = stepUpToken || ""
    setBusy(true)
    try {
      const res = await fn(activeToken)
      if (!res.success && res.error?.includes("MFA_STEP_UP_REQUIRED")) {
        setMfaActionLabel(label)
        setPendingAction(() => async (freshToken: string) => {
          setBusy(true)
          try {
            setStepUpToken(freshToken)
            const retry = await fn(freshToken)
            if (!retry.success) {
              toast({ variant: "destructive", title: "Action Failed", description: retry.error })
            } else {
              await loadData(false)
            }
          } catch (retryErr: any) {
            toast({
              variant: "destructive",
              title: "Action Failed",
              description: retryErr?.message || "An unexpected error occurred.",
            })
          } finally {
            setBusy(false)
          }
        })
        setMfaPromptOpen(true)
        return
      }
      if (!res.success) {
        toast({ variant: "destructive", title: "Action Failed", description: res.error })
        return
      }
      await loadData(false)
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Action Failed",
        description: err?.message || "An unexpected error occurred.",
      })
    } finally {
      setBusy(false)
    }
  }

  const downloadFile = (filename: string, content: string, mime = "application/json") => {
    const blob = new Blob([content], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  }

  if (loadError) {
    return (
      <div role="alert" className="space-y-3 rounded-xl border border-border bg-card p-5 text-sm">
        <p>{/unauthorized|insufficient|access denied/i.test(loadError) ? "Ask your workspace administrator for access to these email tools." : loadError}</p>
        <Button variant="outline" size="sm" onClick={() => void loadData()}>Retry</Button>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="space-y-4">
        {mode !== "shared" && (
          <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-border/80 bg-muted/70 p-1">
            <Skeleton className="h-7 w-24 rounded-lg" />
            <Skeleton className="h-7 w-28 rounded-lg" />
            <Skeleton className="h-7 w-36 rounded-lg" />
            <Skeleton className="h-7 w-32 rounded-lg" />
          </div>
        )}
        <div className="rounded-xl border border-border/80 bg-card overflow-hidden">
          <div className="p-4 border-b border-border/80 bg-background/40 flex items-center justify-between gap-4">
            <Skeleton className="h-8 w-56 rounded-lg" />
            <Skeleton className="h-9 w-40 rounded-lg" />
          </div>
          <div className="divide-y divide-border">
            {Array.from({ length: 4 }).map((_, idx) => (
              <div key={idx} className="px-6 py-4 flex items-center justify-between gap-4">
                <div className="space-y-2 flex-1">
                  <Skeleton className="h-4 w-44" />
                  <Skeleton className="h-3 w-64" />
                </div>
                <Skeleton className="h-8 w-24 rounded-lg" />
              </div>
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (mode === "shared" && !capabilities?.canEmailAdmin) {
    return <p className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground">An email administrator can manage shared inboxes in this workspace.</p>
  }

  const securitySections = [
    { id: "quarantine", label: "Held Messages", available: capabilities?.canEmailAdmin || capabilities?.canSecurityAdmin },
    { id: "dlp", label: "Mail Protection Rules", available: capabilities?.canEmailAdmin || capabilities?.canSecurityAdmin || capabilities?.canComplianceAdmin },
    { id: "ediscovery", label: "Legal Holds & Discovery", available: capabilities?.canComplianceAdmin },
    { id: "audit", label: "Activity Log", available: capabilities?.canSecurityAdmin || capabilities?.canComplianceAdmin },
  ] as const
  const visibleSections = securitySections.filter((section) => section.available)
  const activeSection = mode === "shared"
    ? "shared"
    : visibleSections.find((section) => section.id === requestedSection)?.id || visibleSections[0]?.id

  return (
    <div className="space-y-4">
      {mode !== "shared" && (
        <div role="group" aria-label="Security and compliance tools" className="workspace-sections">
          {visibleSections.map(({ id, label }) => (
            <Button
              key={id}
              type="button"
              variant={activeSection === id ? "secondary" : "ghost"}
              aria-pressed={activeSection === id}
              onClick={() => setActiveSection(id)}
              className="justify-start"
            >
              {label}
            </Button>
          ))}
        </div>
      )}

      {mode === "shared" && (
        <FeatureErrorBoundary label="Shared Inboxes">
          <SharedMailboxSection visible user={user} orgId={orgId} domain={domain} sharedMailboxes={sharedMailboxes}
            domainUsers={domainUsers} busy={busy} runWithStepUp={runWithStepUp} />
        </FeatureErrorBoundary>
      )}

      {activeSection === "quarantine" && (
        <FeatureErrorBoundary label="Quarantine">
          <QuarantineSection quarantineItems={quarantineItems} busy={busy} onResolve={(id, resolution) => {
            const label = resolution === "released" ? "Release quarantined message" : "Permanently delete quarantined message"
            void runWithStepUp(label, async (token) => {
              const idToken = await user!.getIdToken()
              return resolveQuarantineItem(idToken, orgId, id, resolution, token)
            })
          }} />
        </FeatureErrorBoundary>
      )}

      {mode !== "shared" && (
        <FeatureErrorBoundary label="Mail Protection Rules">
          <MailProtectionSection visible={activeSection === "dlp"} user={user} orgId={orgId}
            canSecurityAdmin={Boolean(capabilities?.canSecurityAdmin)} planTier={planTier} dlpRules={dlpRules}
            transportRules={transportRules} busy={busy} runWithStepUp={runWithStepUp} />
        </FeatureErrorBoundary>
      )}

      {activeSection === "ediscovery" && planTier !== "pro" && (
        <Card className="border-border/80 shadow-none">
          <CardHeader>
            <CardTitle className="font-medium text-foreground">
              Legal &amp; Compliance Tools Disabled on Standard Plan
            </CardTitle>
            <CardDescription>
              Litigation holds, eDiscovery bundle exports, and compliance retention are not active on the Standard plan.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Upgrade to the <strong>Pro plan ($44.99/mo · ₹3,500/mo in India)</strong> in{" "}
            <Link href="/services/email/billing" className="font-medium text-foreground underline underline-offset-4">
              Usage &amp; Subscription
            </Link>{" "}
            to unlock Legal Holds, eDiscovery exports, DLP rules, and SIEM audit logs.
          </CardContent>
        </Card>
      )}

      {mode !== "shared" && planTier === "pro" && (
        <FeatureErrorBoundary label="Legal holds and discovery">
          <DiscoverySection visible={activeSection === "ediscovery"} user={user} orgId={orgId}
            legalHolds={legalHolds} downloadFile={downloadFile} busy={busy} runWithStepUp={runWithStepUp} />
        </FeatureErrorBoundary>
      )}

      {activeSection === "audit" && planTier !== "pro" && (
        <Card className="border-border/80 shadow-none">
          <CardHeader>
            <CardTitle className="font-medium text-foreground">
              SIEM Activity Logging Disabled on Standard Plan
            </CardTitle>
            <CardDescription>
              SIEM audit log recording and exports (JSON, NDJSON, CSV, CEF) are disabled on the Standard plan to minimize storage and operating costs.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Upgrade to the <strong>Pro plan ($44.99/mo · ₹3,500/mo in India)</strong> in{" "}
            <Link href="/services/email/billing" className="font-medium text-foreground underline underline-offset-4">
              Usage &amp; Subscription
            </Link>{" "}
            to enable immutable SIEM audit logging and exports.
          </CardContent>
        </Card>
      )}

      {activeSection === "audit" && planTier === "pro" && (
        <FeatureErrorBoundary label="Security activity log">
          <AuditSection auditLogs={auditLogs} busy={busy} onExport={(format) => {
            void runWithStepUp(`Export SIEM Audit Logs (${format.toUpperCase()})`, async (token) => {
              const idToken = await user!.getIdToken()
              const result = await exportSiemAuditLogs(idToken, orgId, format, token)
              if (result.success && typeof result.content === "string") {
                downloadFile(`siem-audit-${orgId}.${format === "cef" ? "log" : format}`, result.content, "text/plain")
                toast({ title: `Exported ${result.count} events (${format.toUpperCase()})` })
              }
              return result
            })
          }} />
        </FeatureErrorBoundary>
      )}

      <StepUpMfaDialog
        open={mfaPromptOpen}
        onOpenChange={setMfaPromptOpen}
        actionLabel={mfaActionLabel}
        onVerified={async (freshToken) => {
          if (pendingAction) {
            await pendingAction(freshToken)
            setPendingAction(null)
          }
        }}
      />
    </div>
  )
}
