"use client"

import { MailProtection } from './mail-protection'
import { useState } from "react"
import { useUser } from "@/firebase"
import { reviewIncident, searchMailTrace } from "@/app/actions/mail-trace"
import { outcomes, channels } from "@/lib/mail-event-options"
import type { Source } from "@/lib/mail-trace"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Search,
  RotateCcw,
  AlertCircle,
  Clock,
  Filter,
  CheckCircle2,
  XCircle,
  ChevronDown,
  Shield,
  FileText,
  Send,
  Lock,
  ArrowRight,
  ExternalLink,
  ChevronRight,
  Loader2,
} from "lucide-react"

type Page = Awaited<ReturnType<typeof searchMailTrace>>

export function MailLogs({ orgId, pro }: { orgId: string; pro: boolean }) {
  const { user } = useUser()
  const [source, setSource] = useState<Source>("events")
  const [channel, setChannel] = useState("")
  const [status, setStatus] = useState("")
  const [start, setStart] = useState("")
  const [end, setEnd] = useState("")
  const [days, setDays] = useState(1)
  const [term, setTerm] = useState("")
  const [page, setPage] = useState<Page>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function search(cursor?: Page["cursor"], query = term, reset = false) {
    if (!user || busy) return
    setBusy(true)
    setError(false)
    try {
      const result = await searchMailTrace(
        await user.getIdToken(),
        orgId,
        source,
        query,
        reset ? (pro ? 30 : 7) : days,
        cursor,
        !reset && source === "events"
          ? {
              channel,
              status,
              start: start ? new Date(start).toISOString() : "",
              end: end ? new Date(new Date(end).getTime() + 59999).toISOString() : "",
            }
          : undefined
      )
      setPage(result)
    } catch {
      setPage(undefined)
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  async function review(id: string, newStatus: "Resolved" | "Dismissed") {
    if (!user || busy) return
    setBusy(true)
    try {
      await reviewIncident(await user.getIdToken(), orgId, id, newStatus)
      setPage((prev) =>
        prev ? { ...prev, rows: prev.rows.map((row) => (row.id === id ? { ...row, status: newStatus } : row)) } : prev
      )
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  function showTrace(id: string) {
    setDays(pro ? 30 : 7)
    setChannel("")
    setStatus("")
    setStart("")
    setEnd("")
    setTerm(id)
    void search(undefined, id, true)
  }

  const minAllowedDate = new Date(Date.now() - (pro ? 30 : 7) * 86400000).toISOString().slice(0, 16)

  return (
    <div className="w-full max-w-7xl mx-auto space-y-6">
      {/* Top Banner / Card Container */}
      <div className="rounded-xl border border-border/80 bg-card overflow-hidden shadow-xs">
        <div className="p-4 sm:p-5 border-b border-border/80 bg-card">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground tracking-tight">
                Email Log Search &amp; Audit Trail
              </h2>
              <p className="text-xs sm:text-sm text-muted-foreground leading-relaxed max-w-3xl">
                {source === "events"
                  ? "Search by sender, recipient, message ID, trace ID, channel or delivery status. Events appear newest first. Remote acceptance indicates MTA handoff."
                  : source === "outbound"
                  ? "Audit outbound mail submissions and rate quotas. Bcc recipients and confidential recipient lists remain redacted for compliance privacy."
                  : source === "security"
                  ? "Track sign-ins, device password creations, and suspicious authentication incidents across mail accounts."
                  : source === "audit"
                  ? "Review tenant administrative activity, policy changes, and moderation actions with full actor attribution."
                  : "Review filtered and held quarantine records without exposing private message payloads."}
              </p>
            </div>
            {source === "events" && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => showTrace("")}
                className="h-control-sm text-xs font-medium border-border hover:bg-muted self-start sm:self-auto shrink-0"
              >
                <RotateCcw className="size-3.5 mr-1.5 text-muted-foreground" aria-hidden="true" />
                Reset Filters
              </Button>
            )}
          </div>
        </div>

        {source === "security" && (
          <div className="border-b border-border/80 bg-muted/20 p-4 sm:p-5">
            <MailProtection key={orgId} orgId={orgId} />
          </div>
        )}

        {/* Filter Controls Form */}
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void search()
          }}
          className="p-4 sm:p-5 bg-background/50 border-b border-border/80"
        >
          <fieldset
            disabled={busy}
            className="space-y-4"
            onChange={() => {
              setPage(undefined)
              setError(false)
            }}
          >
            {/* Primary Search Controls Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
              {/* Log Type Selector */}
              <div className="sm:col-span-1 lg:col-span-3 space-y-1.5">
                <Label className="text-xs font-medium text-foreground">Log Type</Label>
                <Select
                  value={source}
                  onValueChange={(val) => {
                    setSource(val as Source)
                    setPage(undefined)
                    setError(false)
                  }}
                >
                  <SelectTrigger aria-label="Log type" className="w-full h-control rounded-lg border border-border bg-card px-3 text-xs sm:text-sm text-foreground">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="events">Delivery events</SelectItem>
                    <SelectItem value="outbound">Outbound submissions</SelectItem>
                    <SelectItem value="security">Security incidents &amp; sign-ins</SelectItem>
                    {pro && <SelectItem value="quarantine">Quarantine &amp; DLP holds</SelectItem>}
                    {pro && <SelectItem value="audit">Administrative audit log</SelectItem>}
                  </SelectContent>
                </Select>
              </div>

              {/* Search Query Input */}
              <div className="sm:col-span-1 lg:col-span-6 space-y-1.5">
                <Label className="text-xs font-medium text-foreground">Search Query</Label>
                <div className="relative">
                  <Search
                    className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    strokeWidth={1.5}
                  />
                  <Input
                    className="h-control pl-9 border-border bg-card text-xs sm:text-sm rounded-lg w-full"
                    aria-label="Exact address, status or record ID"
                    placeholder="Search address (e.g. billing@domain.com), status, or message ID..."
                    value={term}
                    maxLength={320}
                    onChange={(e) => setTerm(e.target.value)}
                  />
                </div>
              </div>

              {/* Time Range Selector */}
              <div className="sm:col-span-1 lg:col-span-3 space-y-1.5">
                <Label className="text-xs font-medium text-foreground">Time Horizon</Label>
                <Select
                  value={String(days)}
                  onValueChange={(val) => {
                    setDays(Number(val))
                    setPage(undefined)
                    setError(false)
                  }}
                >
                  <SelectTrigger aria-label="Time range" className="w-full h-control rounded-lg border border-border bg-card px-3 text-xs sm:text-sm text-foreground">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1">Last 24 hours</SelectItem>
                    <SelectItem value="3">Last 3 days</SelectItem>
                    <SelectItem value="7">Last 7 days</SelectItem>
                    {pro && <SelectItem value="14">Last 14 days</SelectItem>}
                    {pro && <SelectItem value="30">Last 30 days</SelectItem>}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Event Specific Sub-Filters */}
            {source === "events" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-border/40">
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium text-muted-foreground">Channel Protocol</Label>
                  <Select
                    value={channel || "ALL"}
                    onValueChange={(val) => {
                      setChannel(val === "ALL" ? "" : val)
                      setPage(undefined)
                      setError(false)
                    }}
                  >
                    <SelectTrigger aria-label="Channel" className="w-full h-control-sm rounded-md border border-border bg-card px-2.5 text-xs text-foreground">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ALL">All channels (SMTP, JMAP, MX)</SelectItem>
                      {channels.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium text-muted-foreground">Delivery Outcome</Label>
                  <Select
                    value={status || "ALL"}
                    onValueChange={(val) => {
                      setStatus(val === "ALL" ? "" : val)
                      setPage(undefined)
                      setError(false)
                    }}
                  >
                    <SelectTrigger aria-label="Event status" className="w-full h-control-sm rounded-md border border-border bg-card px-2.5 text-xs text-foreground">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ALL">All statuses (Delivered, Deferred, Rejected)</SelectItem>
                      {outcomes.map((s) => (
                        <SelectItem key={s} value={s}>
                          {s}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium text-muted-foreground">From Date (Local)</Label>
                  <Input
                    type="datetime-local"
                    min={minAllowedDate}
                    max={end}
                    value={start}
                    onChange={(e) => setStart(e.target.value)}
                    className="h-control-sm text-xs bg-card border-border rounded-md"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium text-muted-foreground">Through Date (Local)</Label>
                  <Input
                    type="datetime-local"
                    min={start || minAllowedDate}
                    value={end}
                    onChange={(e) => setEnd(e.target.value)}
                    className="h-control-sm text-xs bg-card border-border rounded-md"
                  />
                </div>
              </div>
            )}

            {/* Action Bar */}
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                type="submit"
                disabled={busy || !user}
                className="h-control px-4 bg-primary text-primary-foreground font-medium rounded-lg text-xs sm:text-sm hover:bg-primary/95 transition-colors"
              >
                {busy && <Loader2 className="size-3.5 mr-1.5 animate-spin" aria-hidden="true" />}
                {busy ? "Searching logs…" : "Execute Search"}
              </Button>
            </div>
          </fieldset>
        </form>

        {/* Error Alert Box */}
        {error && (
          <div role="alert" className="p-4 bg-rose-500/10 border-b border-rose-500/20 text-rose-600 dark:text-rose-400 text-xs sm:text-sm flex items-center gap-2">
            <AlertCircle className="size-4 shrink-0" />
            <span>Search unavailable or timed out. Check administrative permissions or retry in a moment.</span>
          </div>
        )}

        {/* Results Area */}
        {page && (
          <div aria-live="polite" className="divide-y divide-border/80">
            {!page.rows.length ? (
              <div className="p-10 text-center space-y-2">
                <Clock className="size-8 text-muted-foreground mx-auto stroke-1" />
                <p className="text-sm font-medium text-foreground">No matching email events found</p>
                <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                  {page.cursor
                    ? "No events matching your query were found in this temporal batch. Search older records to proceed."
                    : "No log records matched your query terms and filters within the selected time horizon."}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-border/80">
                {page.rows.map((row) => (
                  <details
                    key={row.eventKey || row.id}
                    className="group p-4 sm:p-5 hover:bg-muted/30 transition-colors focus-within:bg-muted/40 cursor-pointer"
                  >
                    <summary className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 list-none select-none">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold tracking-wide shrink-0 ${
                            row.status.toLowerCase().includes("delivered")
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20"
                              : row.status.toLowerCase().includes("reject") || row.status.toLowerCase().includes("failed")
                              ? "bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20"
                              : "bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20"
                          }`}
                        >
                          {row.status}
                        </span>
                        <span className="font-mono text-xs text-foreground truncate max-w-xs sm:max-w-md">
                          {row.sender || "System Service"}
                        </span>
                        <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90 shrink-0" />
                      </div>
                      <div className="flex items-center gap-3 text-xs text-muted-foreground shrink-0">
                        <span className="font-medium bg-muted px-1.5 py-0.5 rounded text-[11px]">{row.channel}</span>
                        <time dateTime={row.at} className="tabular-nums">
                          {new Date(row.at).toLocaleString()}
                        </time>
                      </div>
                    </summary>

                    {/* Detailed Metadata Disclosure */}
                    <div className="mt-4 pt-4 border-t border-border/60 space-y-3 cursor-default">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-mono text-muted-foreground bg-card border border-border px-2 py-1 rounded select-all break-all">
                          Trace ID: {row.id}
                        </span>
                        {row.eventKey && (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => showTrace(row.id)}
                            className="h-7 text-xs font-medium"
                          >
                            Isolate 7-Day Trace
                          </Button>
                        )}
                      </div>

                      {/* Evidence / Header Attributes */}
                      {row.evidence?.length ? (
                        <div className="rounded-lg bg-card border border-border/80 p-3 space-y-1.5 text-xs">
                          <p className="font-medium text-foreground text-[11px] uppercase tracking-wider text-muted-foreground">
                            Diagnostic Evidence
                          </p>
                          <dl className="grid grid-cols-1 sm:grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                            {row.evidence.map(([label, value]) => (
                              <div className="contents" key={label}>
                                <dt className="text-muted-foreground font-mono text-[11px]">{label}:</dt>
                                <dd className="font-mono text-[11px] text-foreground break-all select-all">{value}</dd>
                              </div>
                            ))}
                          </dl>
                        </div>
                      ) : null}

                      {/* Recipient Deliveries */}
                      <div className="space-y-1.5">
                        <p className="font-medium text-foreground text-[11px] uppercase tracking-wider text-muted-foreground">
                          Recipient Routing &amp; Timeline
                        </p>
                        <div className="rounded-lg border border-border/80 divide-y divide-border/60 overflow-hidden bg-card">
                          {row.recipients.map((r) => (
                            <div key={r.address} className="p-2.5 text-xs space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-foreground font-medium break-all">{r.address}</span>
                                <span className="text-[11px] text-muted-foreground font-medium shrink-0">{r.status}</span>
                              </div>
                              {r.events.map((event, i) => (
                                <p key={i} className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                                  <span className="size-1 rounded-full bg-muted-foreground/60 shrink-0" />
                                  <time dateTime={event.at} className="tabular-nums">
                                    {new Date(event.at).toLocaleTimeString()}
                                  </time>
                                  <span>·</span>
                                  <span>{event.label}</span>
                                </p>
                              ))}
                            </div>
                          ))}
                        </div>
                      </div>

                      {/* Security Review Actions */}
                      {source === "security" && row.status === "Open" && (
                        <div className="flex items-center gap-2 pt-2">
                          <Button
                            disabled={busy}
                            size="sm"
                            onClick={() => review(row.id, "Resolved")}
                            className="h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white font-medium"
                          >
                            <CheckCircle2 className="size-3.5 mr-1.5" />
                            Resolve Incident
                          </Button>
                          <Button
                            disabled={busy}
                            size="sm"
                            variant="outline"
                            onClick={() => review(row.id, "Dismissed")}
                            className="h-8 text-xs"
                          >
                            <XCircle className="size-3.5 mr-1.5 text-muted-foreground" />
                            Dismiss
                          </Button>
                        </div>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Pagination Footer */}
        {page?.cursor && (
          <div className="p-4 bg-muted/20 border-t border-border/80 flex items-center justify-between">
            <p className="text-xs text-muted-foreground">Showing 50 records in this batch window</p>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => search(page.cursor)}
              className="h-control-sm text-xs font-medium"
            >
              {busy ? "Loading older records…" : "Load Older Records"}
              <ArrowRight className="size-3.5 ml-1.5" />
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
