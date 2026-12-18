"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { ArrowRightLeft, Plus, RefreshCw, ArrowUpRight, ShieldCheck, Layers, Zap } from "lucide-react"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"
import { EmptyOrgState } from "@/components/services/empty-org-state"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import { toast } from "@/hooks/use-toast"
import { Switch } from "@/components/ui/switch"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import { listMigrationBatchesAction, setSelfImportPolicyAction } from "@/app/actions/mail-migration"
import type { MigrationBatchRecord } from "@/lib/migrations/types"
import { formatBytes, MigrationStatusBadge, SOURCE_TYPE_LABELS } from "@/components/migrations/migration-helpers"
import { TableRouteSkeleton } from "@/components/layout/route-skeleton"

export default function MigrationsOverviewPage() {
  const { activeOrg } = useActiveOrg()
  const { user } = useUser()
  return <MigrationView key={JSON.stringify([activeOrg?.id, user?.uid])} />
}

function MigrationView() {
  const { user } = useUser()
  const { activeOrg, loading: orgLoading } = useActiveOrg()
  const [selfImport, setSelfImport] = useState<boolean | null>(null)
  const [canManage, setCanManage] = useState(false)
  const [confirmPolicy, setConfirmPolicy] = useState(false)
  const [batches, setBatches] = useState<MigrationBatchRecord[]>([])
  const [loading, setLoading] = useState(true)

  const loadBatches = useCallback(async () => {
    if (!user || !activeOrg?.id) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const idToken = await user.getIdToken()
      const res = await listMigrationBatchesAction(idToken, activeOrg.id)
      if (res.success) {
        setSelfImport(res.selfImport)
        setCanManage(Boolean(res.canManage))
        setBatches(res.data)
      } else {
        toast({ title: "Unable to load migrations", description: res.error, variant: "destructive" })
      }
    } finally {
      setLoading(false)
    }
  }, [user, activeOrg?.id])

  useEffect(() => {
    void loadBatches()
  }, [loadBatches])

  return (
    <DashboardShell>
      <PageHeader
        title="Data Migration"
        description="Migrate email from Google Workspace, Microsoft 365, or IMAP servers."
        actions={
          activeOrg ? (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => void loadBatches()} disabled={loading}>
                <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
              {canManage && (
                <Button asChild size="sm">
                  <Link href="/migrations/new">
                    <Plus className="w-4 h-4 mr-1.5" />
                    New Migration
                  </Link>
                </Button>
              )}
            </div>
          ) : null
        }
      />

      {!orgLoading && !activeOrg ? (
        <EmptyOrgState
          icon={<ArrowRightLeft className="w-6 h-6 text-muted-foreground" />}
          description="Select or create an organization workspace to manage email migrations."
        />
      ) : (
        <div className="space-y-6">
          {selfImport !== null && activeOrg && user && (
            <div className="flex items-center justify-between gap-4 rounded-xl border border-border bg-card p-5 sm:px-6">
              <div className="space-y-0.5">
                <label htmlFor="self-import" className="text-sm font-medium text-foreground">
                  Self-service mailbox imports
                </label>
                <p className="text-xs text-muted-foreground">
                  Allow users to import <code className="font-mono">.eml</code> and <code className="font-mono">.mbox</code> files into their own inbox.
                </p>
              </div>
              <Switch id="self-import" checked={selfImport} onCheckedChange={() => setConfirmPolicy(true)} />
              <StepUpMfaDialog open={confirmPolicy} onOpenChange={setConfirmPolicy}
                actionLabel={selfImport ? "Disable self-service mail imports" : "Enable self-service mail imports"}
                onVerified={async token => {
                  const res = await setSelfImportPolicyAction(await user.getIdToken(), activeOrg.id, !selfImport, token)
                  if (res.success) setSelfImport(!selfImport)
                  else toast({ title: "Policy change failed", description: res.error, variant: "destructive" })
                  setConfirmPolicy(false)
                }} />
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-stretch">
            <div className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <Zap className="w-4 h-4 text-muted-foreground shrink-0" />
                Guided setup
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Choose a provider, check the connection, and map source mailboxes to your organization.
              </p>
            </div>
            <div className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <Layers className="w-4 h-4 text-muted-foreground shrink-0" />
                Bulk mapping
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Upload a CSV to check target domains and identify missing mailboxes.
              </p>
            </div>
            <div className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <ShieldCheck className="w-4 h-4 text-muted-foreground shrink-0" />
                Mail delivery cutover
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Verify MX records, run a final delta sync, then complete the batch to delete saved credentials.
              </p>
            </div>
          </div>

          <section className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-col gap-3 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">Migration Batches</h2>
                  <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                    {batches.length}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Track active, paused, and completed migrations for {activeOrg?.name || "your workspace"}.
                </p>
              </div>
            </div>
            <div>
              {loading ? (
                <div className="p-5 sm:p-6">
                  <TableRouteSkeleton />
                </div>
              ) : batches.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-5 py-16 text-center sm:px-6">
                  <div className="mb-3 flex size-11 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
                    <ArrowRightLeft className="size-5" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">No migrations started yet</p>
                  <p className="mt-1 max-w-md text-xs text-muted-foreground">
                    Start by choosing your current mail provider.
                  </p>
                  {canManage && (
                    <div className="pt-4">
                      <Button asChild size="sm" className="h-9">
                        <Link href="/migrations/new">
                          <Plus className="w-4 h-4 mr-1.5" />
                          Start Guided Migration
                        </Link>
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="pl-6">Batch Name</TableHead>
                        <TableHead>Source</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Mailboxes</TableHead>
                        <TableHead>Messages</TableHead>
                        <TableHead>Volume</TableHead>
                        <TableHead className="text-right pr-6">Action</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {batches.map((b) => {
                        const pct =
                          b.stats.totalMailboxes > 0
                            ? Math.round((b.stats.completedMailboxes / b.stats.totalMailboxes) * 100)
                            : 0
                        return (
                          <TableRow key={b.id}>
                            <TableCell className="pl-6 font-medium">
                              <Link href={`/migrations/${b.id}`} className="text-xs font-semibold hover:underline">
                                {b.name}
                              </Link>
                              <div className="text-[11px] font-mono text-muted-foreground">
                                {b.targetDomains.join(", ")}
                              </div>
                            </TableCell>
                            <TableCell className="text-xs">{SOURCE_TYPE_LABELS[b.sourceType] || b.sourceType}</TableCell>
                            <TableCell>
                              <MigrationStatusBadge status={b.status} />
                            </TableCell>
                            <TableCell className="w-40">
                              <div className="space-y-1">
                                <div className="text-xs font-mono tabular-nums">
                                  {b.stats.completedMailboxes}/{b.stats.totalMailboxes} ({pct}%)
                                </div>
                                <Progress value={pct} className="h-1.5" />
                              </div>
                            </TableCell>
                            <TableCell className="text-xs font-mono tabular-nums">
                              {b.stats.migratedMessages.toLocaleString()}
                              {b.stats.failedMessages > 0 && (
                                <span className="text-red-500 ml-1">({b.stats.failedMessages} err)</span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs font-mono tabular-nums">{formatBytes(b.stats.migratedBytes)}</TableCell>
                            <TableCell className="text-right pr-6">
                              <Button asChild variant="outline" size="sm" className="h-8 text-xs">
                                <Link href={`/migrations/${b.id}`}>
                                  Open <ArrowUpRight className="w-3.5 h-3.5 ml-1" />
                                </Link>
                              </Button>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </DashboardShell>
  )
}
