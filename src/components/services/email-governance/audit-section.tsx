import { useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import type { AuditLogRecord } from "@/app/actions/email-governance"
import { Download, Search } from "lucide-react"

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
      ? auditLogs.filter(log => `${log.action} ${log.actorEmail || ""} ${log.target}`.toLowerCase().includes(query))
      : auditLogs
  }, [auditFilter, auditLogs])
  return (
    <Card className="border-border/80 shadow-none">
      <CardHeader className="p-5 pb-4 border-b border-border">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <CardTitle className="font-medium text-foreground">
              Security activity log
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              Review recorded sign-ins, policy changes, held messages, and email administration activity.
            </CardDescription>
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
                className="h-control-sm pl-8 border-border bg-card rounded-lg"
              />
            </div>
            <div className="inline-flex items-center rounded-lg border border-border bg-background/60 p-0.5 shrink-0">
              {(["json", "ndjson", "csv", "cef"] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  className="inline-flex items-center gap-1 px-2.5 h-7 rounded-md text-[11px] font-medium uppercase text-foreground hover:bg-card hover:text-foreground hover:shadow-xs transition-all"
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
      </CardHeader>
      <CardContent className="p-5 space-y-1.5 max-h-[460px] overflow-y-auto">
        {filteredLogs.length === 0 ? (
          <p className="text-xs text-muted-foreground py-8 text-center">{auditFilter.trim() ? "No matching audit events." : "No audit events recorded yet."}</p>
        ) : (
          filteredLogs.map((log) => (
              <div key={log.id} className="p-2.5 rounded border bg-muted/20 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="font-mono text-[10px]">{log.action}</Badge>
                    <span className="font-medium truncate">{log.actorEmail || log.actorUid}</span>
                    <span className="text-muted-foreground font-mono truncate">→ {log.target}</span>
                  </div>
                </div>
                <span className="text-[11px] font-mono text-muted-foreground shrink-0">
                  {new Date(log.createdAt).toLocaleString()}
                </span>
              </div>
            ))
        )}
      </CardContent>
    </Card>
  )
}
