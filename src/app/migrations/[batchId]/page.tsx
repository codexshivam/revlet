"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useParams } from "next/navigation"
import Link from "next/link"
import dynamic from "next/dynamic"
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  FileCheck2,
  Globe,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import { toast } from "@/hooks/use-toast"
import {
  checkCutoverMxStatusAction,
  controlMigrationBatchAction,
  controlMigrationMailboxAction,
  exportMigrationErrorsCsvAction,
  generateMigrationCertificateAction,
  getMigrationBatchDetailAction,
} from "@/app/actions/mail-migration"
import type { MigrationBatchRecord, MigrationErrorRecord, MigrationMailboxTask } from "@/lib/migrations/types"
import { formatBytes, MigrationStatusBadge, SOURCE_TYPE_LABELS } from "@/components/migrations/migration-helpers"
import { TableRouteSkeleton } from "@/components/layout/route-skeleton"

const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)

export default function MigrationBatchDetailPage() {
  const { activeOrg } = useActiveOrg()
  const { user } = useUser()
  return <MigrationView key={JSON.stringify([activeOrg?.id, user?.uid])} />
}

function MigrationView() {
  const params = useParams<{ batchId: string }>()
  const batchId = params?.batchId || ""
  const { user } = useUser()
  const { activeOrg, loading: orgLoading } = useActiveOrg()

  const [batch, setBatch] = useState<MigrationBatchRecord | null>(null)
  const [mailboxes, setMailboxes] = useState<MigrationMailboxTask[]>([])
  const [errors, setErrors] = useState<MigrationErrorRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState("all")
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [busyMailboxId, setBusyMailboxId] = useState<string | null>(null)
  const mailboxesCountRef = useRef(0)
  mailboxesCountRef.current = mailboxes.length
  const [mxCheck, setMxCheck] = useState<{
    allVerified: boolean
    expectedMx: string
    domains: Array<{ domain: string; pointsToRevlet: boolean; mxRecords: string[] }>
  } | null>(null)

  const [pendingMfaAction, setPendingMfaAction] = useState<"complete_and_purge" | "cancel" | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 400)
    return () => clearTimeout(t)
  }, [search])

  const loadDetail = useCallback(async (opts?: { limitOverride?: number }) => {
    if (!user || !activeOrg?.id || !batchId) {
      if (!orgLoading) setLoading(false)
      return
    }
    const idToken = await user.getIdToken()
    const res = await getMigrationBatchDetailAction(idToken, activeOrg.id, batchId, {
      statusFilter,
      search: debouncedSearch,
      ...(opts?.limitOverride ? { limit: opts.limitOverride } : {}),
    })
    if (res.success) {
      setBatch(res.data.batch)
      setMailboxes(res.data.mailboxes)
      setErrors(res.data.errors)
      setNextCursor(res.data.nextCursor ?? null)
      setHasMore(Boolean(res.data.hasMore))
    } else {
      toast({ title: "Unable to load migration", description: res.error, variant: "destructive" })
    }
    setLoading(false)
  }, [user, activeOrg?.id, orgLoading, batchId, statusFilter, debouncedSearch])

  const loadMoreMailboxes = async () => {
    if (!user || !activeOrg?.id || !batchId || !nextCursor) return
    setLoadingMore(true)
    try {
      const idToken = await user.getIdToken()
      const res = await getMigrationBatchDetailAction(idToken, activeOrg.id, batchId, {
        statusFilter,
        search: debouncedSearch,
        cursor: nextCursor,
      })
      if (res.success) {
        setMailboxes((prev) => [...prev, ...res.data.mailboxes])
        setNextCursor(res.data.nextCursor ?? null)
        setHasMore(Boolean(res.data.hasMore))
      } else {
        toast({ title: "Failed to load more mailboxes", description: res.error, variant: "destructive" })
      }
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  // Auto-poll every 4s while batch is actively running without wiping "Load More" pages
  useEffect(() => {
    if (!batch || !["queued", "running", "delta_running"].includes(batch.status)) return
    const timer = setInterval(() => {
      if (mailboxesCountRef.current > 500) return
      void loadDetail({
        limitOverride: mailboxesCountRef.current > 100 ? mailboxesCountRef.current : undefined,
      })
    }, 4000)
    return () => clearInterval(timer)
  }, [batch, loadDetail])

  const runBatchAction = async (
    action: "pause" | "resume" | "cancel" | "retry_failed" | "delta_sync" | "complete_and_purge",
    stepUpToken?: string
  ) => {
    if (!user || !activeOrg?.id || !batchId) return
    setBusyAction(action)
    try {
      const idToken = await user.getIdToken()
      const res = await controlMigrationBatchAction(idToken, activeOrg.id, batchId, action, stepUpToken)
      if (res.success) {
        toast({ title: `Batch updated (${action.replace(/_/g, " ")})` })
        await loadDetail()
      } else {
        toast({ title: "Action failed", description: res.error, variant: "destructive" })
      }
    } finally {
      setBusyAction(null)
    }
  }

  const runMailboxAction = async (
    taskId: string,
    action: "pause" | "resume" | "retry_failed" | "delta_sync"
  ) => {
    if (!user || !activeOrg?.id || !batchId) return
    setBusyMailboxId(taskId)
    try {
      const idToken = await user.getIdToken()
      const res = await controlMigrationMailboxAction(idToken, activeOrg.id, batchId, taskId, action)
      if (res.success) {
        toast({ title: "Mailbox updated" })
        await loadDetail()
      } else {
        toast({ title: "Failed", description: res.error, variant: "destructive" })
      }
    } finally {
      setBusyMailboxId(null)
    }
  }

  const handleCheckMx = async () => {
    if (!user || !activeOrg?.id || !batchId) return
    setBusyAction("mx")
    try {
      const idToken = await user.getIdToken()
      const res = await checkCutoverMxStatusAction(idToken, activeOrg.id, batchId)
      if (res.success) {
        setMxCheck(res.data)
        toast({
          title: res.data.allVerified ? "MX records verified" : "MX cutover pending",
          description: res.data.allVerified
            ? `All domains point to ${res.data.expectedMx}`
            : `Update MX records to ${res.data.expectedMx} to complete cutover.`,
        })
      } else {
        toast({ title: "MX check failed", description: res.error, variant: "destructive" })
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handleExportErrors = async () => {
    if (!user || !activeOrg?.id || !batchId) return
    const idToken = await user.getIdToken()
    const res = await exportMigrationErrorsCsvAction(idToken, activeOrg.id, batchId)
    if (res.success) {
      const blob = new Blob([res.data.csv], { type: "text/csv;charset=utf-8" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `migration-errors-${batchId}.csv`
      a.click()
      URL.revokeObjectURL(url)
    } else {
      toast({ title: "Export failed", description: res.error, variant: "destructive" })
    }
  }

  const handleDownloadCertificate = async () => {
    if (!user || !activeOrg?.id || !batchId) return
    const idToken = await user.getIdToken()
    const res = await generateMigrationCertificateAction(idToken, activeOrg.id, batchId)
    if (res.success) {
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `revlet-migration-certificate-${batchId}.json`
      a.click()
      URL.revokeObjectURL(url)
    } else {
      toast({ title: "Failed", description: res.error, variant: "destructive" })
    }
  }

  const overallPct =
    batch && batch.stats.totalMailboxes > 0
      ? Math.round((batch.stats.completedMailboxes / batch.stats.totalMailboxes) * 100)
      : 0

  return (
    <DashboardShell>
      <PageHeader
        title={batch?.name || "Migration Mission Control"}
        description={
          batch
            ? `${SOURCE_TYPE_LABELS[batch.sourceType]} · ${batch.targetDomains.join(", ")}`
            : "Loading batch telemetry…"
        }
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button asChild variant="outline" size="sm">
              <Link href="/migrations">
                <ArrowLeft className="w-3.5 h-3.5 mr-1.5" />
                Back
              </Link>
            </Button>
            {batch && ["queued", "running", "delta_running"].includes(batch.status) && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void runBatchAction("pause")}
                disabled={busyAction !== null}
              >
                <Pause className="w-3.5 h-3.5 mr-1.5" />
                Pause All
              </Button>
            )}
            {batch?.status === "paused" && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void runBatchAction("resume")}
                disabled={busyAction !== null}
              >
                <Play className="w-3.5 h-3.5 mr-1.5" />
                Resume
              </Button>
            )}
            {batch?.status === "completed_with_errors" && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void runBatchAction("retry_failed")}
                disabled={busyAction !== null}
              >
                <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                Retry Failed
              </Button>
            )}
            {batch && !["completed", "cancelled"].includes(batch.status) && (
              <Button
                variant="destructive"
                size="sm"
                onClick={() => setPendingMfaAction("cancel")}
                disabled={busyAction !== null}
              >
                <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                Cancel &amp; Wipe
              </Button>
            )}
          </div>
        }
      />

      {loading || !batch ? (
        <TableRouteSkeleton />
      ) : (
        <div className="space-y-6">
          {/* Top 4 KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="text-xs flex items-center justify-between">
                  <span>Overall Progress</span>
                  <MigrationStatusBadge status={batch.status} />
                </CardDescription>
                <CardTitle className="text-2xl font-mono">{overallPct}%</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1.5">
                <Progress value={overallPct} className="h-1.5" />
                <p className="text-[11px] font-mono text-muted-foreground">
                  {batch.stats.completedMailboxes} / {batch.stats.totalMailboxes} mailboxes
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="text-xs">Messages Migrated</CardDescription>
                <CardTitle className="text-2xl font-mono">{batch.stats.migratedMessages.toLocaleString()}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-[11px] font-mono text-muted-foreground">
                  +{batch.stats.skippedDuplicates.toLocaleString()} duplicates skipped
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="text-xs">Data Transferred</CardDescription>
                <CardTitle className="text-2xl font-mono">{formatBytes(batch.stats.migratedBytes)}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-[11px] font-mono text-muted-foreground">
                  {batch.stats.throughputMsgsPerMin > 0
                    ? `${batch.stats.throughputMsgsPerMin} msgs/min`
                    : "Streaming via JMAP"}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="text-xs">Health &amp; Errors</CardDescription>
                <CardTitle className="text-2xl font-mono">{batch.stats.failedMessages}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-[11px] text-muted-foreground">
                  {batch.stats.failedMailboxes} failed mailbox(es)
                </p>
              </CardContent>
            </Card>
          </div>

          {/* 3-Phase Guided Cutover Rail */}
          <Card className="border-border">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-semibold">Zero-Downtime Cutover Checklist</CardTitle>
              <CardDescription className="text-xs">
                Follow these 3 phases so users never miss an email during DNS cutover.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-3.5 rounded-lg border border-border bg-muted/20 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                  1. Historical Pre-Sync
                </div>
                <p className="text-xs text-muted-foreground">
                  Workers copy existing folders &amp; messages while old mail stays live.
                </p>
              </div>

              <div className="p-3.5 rounded-lg border border-border bg-muted/20 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-xs font-semibold">
                    <Globe className={`w-4 h-4 ${batch.cutover.mxVerifiedAt ? "text-emerald-500" : "text-muted-foreground"}`} />
                    2. Switch MX Records
                  </span>
                  <Button variant="outline" size="sm" className="h-7 text-[11px]" onClick={() => void handleCheckMx()} disabled={busyAction === "mx"}>
                    {busyAction === "mx" ? <Loader2 className="w-3 h-3 animate-spin" /> : "Check MX"}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Point MX at your DNS provider to <code className="font-mono">{mxCheck?.expectedMx || "mx.revlet.me"}</code>.
                </p>
                {mxCheck && (
                  <p className={`text-[11px] font-mono ${mxCheck.allVerified ? "text-emerald-500" : "text-amber-500"}`}>
                    {mxCheck.allVerified ? "MX verified live" : `Pending (${mxCheck.domains[0]?.mxRecords[0] || "none"})`}
                  </p>
                )}
              </div>

              <div className="p-3.5 rounded-lg border border-border bg-muted/20 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold">
                  <FileCheck2 className={`w-4 h-4 ${batch.cutover.credentialsPurgedAt ? "text-emerald-500" : "text-muted-foreground"}`} />
                  3. Delta Sync &amp; Exit
                </div>
                <div className="flex gap-2 flex-wrap">
                  {batch.sourceType !== "archive" && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-[11px]"
                      onClick={() => void runBatchAction("delta_sync")}
                      disabled={busyAction !== null || batch.status !== "synced_awaiting_cutover"}
                    >
                      <RefreshCw className="w-3 h-3 mr-1" />
                      Run Delta Sync
                    </Button>
                  )}
                  {batch.status !== "completed" && batch.status !== "cancelled" ? (
                    <Button
                      size="sm"
                      className="h-7 text-[11px]"
                      onClick={() => setPendingMfaAction("complete_and_purge")}
                      disabled={busyAction !== null || batch.status !== "synced_awaiting_cutover"}
                    >
                      Complete &amp; Purge
                    </Button>
                  ) : batch.status === "completed" && (
                    <Button variant="outline" size="sm" className="h-7 text-[11px]" onClick={() => void handleDownloadCertificate()}>
                      <Download className="w-3 h-3 mr-1" />
                      Certificate
                    </Button>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Mailboxes & Error Tabs */}
          <Tabs defaultValue="mailboxes">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <TabsList>
                <TabsTrigger value="mailboxes">Mailboxes ({mailboxes.length})</TabsTrigger>
                <TabsTrigger value="errors">
                  Errors ({errors.length})
                </TabsTrigger>
              </TabsList>

              <div className="flex items-center gap-2">
                <div className="relative w-56">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter email…"
                    className="pl-8 h-8 text-xs"
                  />
                </div>
                <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => void handleExportErrors()}>
                  <Download className="w-3.5 h-3.5 mr-1.5" />
                  Error CSV
                </Button>
              </div>
            </div>

            <TabsContent value="mailboxes" className="mt-4">
              <Card>
                <CardContent className="pt-4">
                  <div className="flex gap-1.5 pb-3 flex-wrap">
                    {["all", "syncing", "synced", "failed", "paused"].map((f) => (
                      <Button
                        key={f}
                        size="sm"
                        variant={statusFilter === f ? "default" : "outline"}
                        className="h-7 text-[11px] capitalize"
                        onClick={() => setStatusFilter(f)}
                      >
                        {f}
                      </Button>
                    ))}
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Source → Target</TableHead>
                        <TableHead>Wave</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Progress</TableHead>
                        <TableHead>Messages</TableHead>
                        <TableHead>Size</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {mailboxes.map((m) => (
                        <TableRow key={m.id}>
                          <TableCell className="font-mono text-xs">
                            <div>{m.sourceEmail}</div>
                            <div className="text-muted-foreground">→ {m.targetEmail}</div>
                          </TableCell>
                          <TableCell className="text-xs">{m.wave}</TableCell>
                          <TableCell>
                            <MigrationStatusBadge status={m.status} />
                            {m.lastError && (
                              <p className="text-[11px] text-red-500 mt-1 max-w-xs truncate" title={m.lastError}>
                                {m.lastError}
                              </p>
                            )}
                          </TableCell>
                          <TableCell className="w-36">
                            <div className="space-y-1">
                              <div className="text-[11px] font-mono">{m.progress.percent}%</div>
                              <Progress value={m.progress.percent} className="h-1.5" />
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs">
                            {m.progress.migratedMessages.toLocaleString()}
                            {m.progress.failedMessages > 0 && (
                              <span className="text-red-500 ml-1">({m.progress.failedMessages} err)</span>
                            )}
                          </TableCell>
                          <TableCell className="font-mono text-xs">{formatBytes(m.progress.migratedBytes)}</TableCell>
                          <TableCell className="text-right space-x-1">
                            {!["completed", "cancelled", "paused"].includes(batch.status) && (
                              <>
                                {["queued", "syncing", "delta_syncing"].includes(m.status) ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs"
                                    disabled={busyMailboxId === m.id || busyAction !== null}
                                    onClick={() => void runMailboxAction(m.id, "pause")}
                                  >
                                    Pause
                                  </Button>
                                ) : m.status === "paused" ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs"
                                    disabled={busyMailboxId === m.id || busyAction !== null}
                                    onClick={() => void runMailboxAction(m.id, "resume")}
                                  >
                                    Resume
                                  </Button>
                                ) : m.status === "failed" ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs"
                                    disabled={busyMailboxId === m.id || busyAction !== null}
                                    onClick={() => void runMailboxAction(m.id, "retry_failed")}
                                  >
                                    Retry
                                  </Button>
                                ) : m.status === "synced" && batch.sourceType !== "archive" ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs"
                                    disabled={busyMailboxId === m.id || busyAction !== null}
                                    onClick={() => void runMailboxAction(m.id, "delta_sync")}
                                  >
                                    Delta
                                  </Button>
                                ) : null}
                              </>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {hasMore && (
                    <div className="pt-4 flex justify-center">
                      <Button variant="outline" size="sm" onClick={() => void loadMoreMailboxes()} disabled={loadingMore}>
                        {loadingMore && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                        Load More Mailboxes
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="errors" className="mt-4">
              <Card>
                <CardContent className="pt-4">
                  {errors.length === 0 ? (
                    <div className="py-10 text-center text-xs text-muted-foreground">
                      No per-message errors recorded in this batch.
                    </div>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Mailbox</TableHead>
                          <TableHead>Folder</TableHead>
                          <TableHead>Code</TableHead>
                          <TableHead>Details</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {errors.map((err) => (
                          <TableRow key={err.id}>
                            <TableCell className="font-mono text-xs">{err.sourceEmail}</TableCell>
                            <TableCell className="font-mono text-xs">{err.folder}</TableCell>
                            <TableCell className="font-mono text-xs text-red-500">{err.errorCode}</TableCell>
                            <TableCell className="text-xs max-w-md">{err.errorMessage}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </div>
      )}

      <StepUpMfaDialog
        open={pendingMfaAction !== null}
        onOpenChange={(open) => !open && setPendingMfaAction(null)}
        actionLabel={
          pendingMfaAction === "complete_and_purge"
            ? "Verify MFA to finalize the migration and permanently purge all source credentials."
            : "Verify MFA to cancel this migration and purge all source credentials."
        }
        onVerified={(token) => {
          const act = pendingMfaAction
          setPendingMfaAction(null)
          if (act) void runBatchAction(act, token)
        }}
      />
    </DashboardShell>
  )
}
