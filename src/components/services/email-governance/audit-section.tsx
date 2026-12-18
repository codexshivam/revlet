import { useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import type { AuditLogRecord } from "@/app/actions/email-governance"
import { Activity, Download, Search } from "lucide-react"

type AuditFormat = "json" | "ndjson" | "csv" | "cef"

interface AuditSectionProps {
  auditLogs: AuditLogRecord[]
  busy: boolean
  onExport: (format: AuditFormat) => void
}

export function AuditSection({ auditLogs, busy, onExport }: AuditSectionProps) {
  const [auditFilter, setAuditFilter] = useState("")
  const filteredLogs = useMemo(() => {
    const query = auditFilter.trim().toLowerCase()
    return query
      ? auditLogs.filter((log) => `${log.action} ${log.actorEmail || ""} ${log.target}`.toLowerCase().includes(query))
      : auditLogs
  }, [auditFilter, auditLogs])

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-col gap-4 border-b border-border p-5 lg:flex-row lg:items-center lg:justify-between sm:p-6">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">Security activity log</h2>
            <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
              {filteredLogs.length}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Review recorded sign-ins, policy changes, held messages, and email administration activity.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 shrink-0">
          <div className="relative w-full sm:w-56">
            <Search
              className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2"
              strokeWidth={1.5}
            />
            <Input
              value={auditFilter}
              onChange={(e) => setAuditFilter(e.target.value)}
              aria-label="Filter security activity"
              placeholder="Filter actor or action..."
              className="h-9 pl-8 border-border bg-card rounded-lg text-xs"
            />
          </div>
          <div className="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5 shrink-0 overflow-x-auto">
            {(["json", "ndjson", "csv", "cef"] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                className="inline-flex items-center gap-1 px-2.5 h-8 rounded-md text-[11px] font-medium uppercase text-foreground hover:bg-card transition-colors"
                disabled={busy}
                onClick={() => onExport(fmt)}
              >
                <Download className="w-3 h-3 text-muted-foreground" />
                <span>{fmt}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {filteredLogs.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-5 py-12 text-center sm:px-6">
          <div className="mb-3 flex size-10 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
            <Activity className="size-4" aria-hidden="true" />
          </div>
          <p className="text-sm font-semibold text-foreground">
            {auditFilter.trim() ? "No matching audit events" : "No audit events recorded yet"}
          </p>
          <p className="mt-1 max-w-md text-xs text-muted-foreground">
            {auditFilter.trim()
              ? "Try a different actor, action, or target filter."
              : "Administrative actions and security events will be logged here automatically."}
          </p>
        </div>
      ) : (
        <div className="divide-y divide-border max-h-[480px] overflow-y-auto">
          {filteredLogs.map((log) => (
            <div
              key={log.id}
              className="px-5 py-3 sm:px-6 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between text-xs hover:bg-muted/20 transition-colors"
            >
              <div className="min-w-0 flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="font-mono text-[10px] rounded">
                  {log.action}
                </Badge>
                <span className="font-medium text-foreground truncate">{log.actorEmail || log.actorUid}</span>
                <span className="text-muted-foreground font-mono truncate">→ {log.target}</span>
              </div>
              <span className="text-[11px] font-mono tabular-nums text-muted-foreground shrink-0">
                {new Date(log.createdAt).toLocaleString()}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
