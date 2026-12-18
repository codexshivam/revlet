import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import type { QuarantineItemRecord } from "@/app/actions/email-governance"
import { CheckCircle2, ShieldCheck } from "lucide-react"

interface QuarantineSectionProps {
  quarantineItems: QuarantineItemRecord[]
  busy: boolean
  onResolve: (id: string, resolution: "released" | "deleted") => void
}

export function QuarantineSection({ quarantineItems, busy, onResolve }: QuarantineSectionProps) {
  const pendingCount = quarantineItems.filter((q) => q.status === "quarantined").length

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="border-b border-border p-5 sm:p-6 space-y-1">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold tracking-tight text-foreground">Held messages</h2>
          <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
            {pendingCount} pending
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          Review messages held because they may contain unsafe content or sensitive information. Verify your identity to release or delete a message.
        </p>
      </div>

      {quarantineItems.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-5 py-12 text-center sm:px-6">
          <div className="mb-3 flex size-10 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
            <ShieldCheck className="size-4" aria-hidden="true" />
          </div>
          <p className="text-sm font-semibold text-foreground">Quarantine queue is empty</p>
          <p className="mt-1 max-w-md text-xs text-muted-foreground">
            Messages flagged by protection policies will appear here for administrator review.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-border">
          {quarantineItems.map((item) => (
            <div key={item.id} className="p-4 sm:px-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={item.status === "quarantined" ? "destructive" : "secondary"} className="text-[10px]">
                    {item.reason} ({item.score})
                  </Badge>
                  <span className="text-xs font-semibold text-foreground truncate">{item.subject}</span>
                  <Badge variant="outline" className="text-[10px] font-mono">{item.status}</Badge>
                </div>
                <p className="text-[11px] text-muted-foreground break-all">
                  From: <span className="font-mono text-foreground">{item.sender}</span> → {item.recipients.join(", ")} · Rule: {item.matchedRule}
                </p>
              </div>
              {(item.status === "quarantined" || item.status === "release_failed") && (
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs"
                    disabled={busy}
                    onClick={() => onResolve(item.id, "released")}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 mr-1 text-emerald-600 dark:text-emerald-400" />
                    {item.status === "release_failed" ? "Retry release" : "Release"}
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-8 text-xs"
                    disabled={busy}
                    onClick={() => onResolve(item.id, "deleted")}
                  >
                    Delete
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
