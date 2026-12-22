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
        title="Email Migrations"
        description="Import email from Google Workspace, Microsoft 365, IMAP, or local archive files with zero downtime."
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
          ) : undefined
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
            <div className="flex items-center justify-between gap-4 rounded-lg border p-4">
              <label htmlFor="self-import" className="text-sm">Allow users to import .eml and .mbox files into their own inbox</label>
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
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card className="border-border bg-card">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium flex items-center gap-2">
                  <Zap className="w-4 h-4 text-muted-foreground" />
                  Guided setup
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Choose a provider, check the connection, and map source mailboxes to your organization.
              </CardContent>
            </Card>
            <Card className="border-border bg-card">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium flex items-center gap-2">
                  <Layers className="w-4 h-4 text-muted-foreground" />
                  Bulk mapping
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Upload a CSV to check target domains and identify missing mailboxes.
              </CardContent>
            </Card>
            <Card className="border-border bg-card">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-muted-foreground" />
                  Mail delivery cutover
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Verify MX records, run a final delta sync, then complete the batch to delete saved credentials.
              </CardContent>
            </Card>
          </div>

          <Card className="border-border bg-card">
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-base font-semibold">Migration Batches</CardTitle>
                <CardDescription className="text-xs">
                  Track active, paused, and completed migrations for {activeOrg?.name || "your workspace"}.
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent>
              {loading ? (
                <TableRouteSkeleton />
              ) : batches.length === 0 ? (
                <div className="py-14 text-center space-y-3 border border-dashed border-border rounded-lg">
                  <ArrowRightLeft className="w-8 h-8 mx-auto text-muted-foreground" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">No migrations started yet</p>
                    <p className="text-xs text-muted-foreground max-w-md mx-auto">
                      Start by choosing your current mail provider.
                    </p>
                  </div>
                  {canManage && (
                    <Button asChild size="sm">
                      <Link href="/migrations/new">
                        <Plus className="w-4 h-4 mr-1.5" />
                        Start Guided Migration
                      </Link>
                    </Button>
                  )}
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Batch Name</TableHead>
                      <TableHead>Source</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Mailboxes</TableHead>
                      <TableHead>Messages</TableHead>
                      <TableHead>Volume</TableHead>
                      <TableHead className="text-right">Action</TableHead>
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
                          <TableCell className="font-medium">
                            <Link href={`/migrations/${b.id}`} className="hover:underline">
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
                              <div className="text-xs font-mono">
                                {b.stats.completedMailboxes}/{b.stats.totalMailboxes} ({pct}%)
                              </div>
                              <Progress value={pct} className="h-1.5" />
                            </div>
                          </TableCell>
                          <TableCell className="text-xs font-mono">
                            {b.stats.migratedMessages.toLocaleString()}
                            {b.stats.failedMessages > 0 && (
                              <span className="text-red-500 ml-1">({b.stats.failedMessages} err)</span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs font-mono">{formatBytes(b.stats.migratedBytes)}</TableCell>
                          <TableCell className="text-right">
                            <Button asChild variant="ghost" size="sm">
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
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </DashboardShell>
  )
}
