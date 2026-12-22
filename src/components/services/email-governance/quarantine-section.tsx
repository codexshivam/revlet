import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import type { QuarantineItemRecord } from "@/app/actions/email-governance"
import { CheckCircle2 } from "lucide-react"

interface QuarantineSectionProps {
  quarantineItems: QuarantineItemRecord[]
  busy: boolean
  onResolve: (id: string, resolution: "released" | "deleted") => void
}

export function QuarantineSection({ quarantineItems, busy, onResolve }: QuarantineSectionProps) {
  return (
    <Card className="border-border/80 shadow-none">
      <CardHeader>
        <CardTitle className="font-medium text-foreground">
          Held Messages ({quarantineItems.filter((q) => q.status === "quarantined").length} pending)
        </CardTitle>
        <CardDescription>
          Review messages held because they may contain unsafe content or sensitive information. Verify your identity to release or delete a message.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2.5">
        {quarantineItems.length === 0 ? (
          <p className="text-xs text-muted-foreground py-8 text-center">Quarantine queue is empty.</p>
        ) : (
          quarantineItems.map((item) => (
            <div key={item.id} className="p-3 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={item.status === "quarantined" ? "destructive" : "secondary"} className="text-[10px]">
                    {item.reason} ({item.score})
                  </Badge>
                  <span className="text-xs font-semibold truncate">{item.subject}</span>
                  <Badge variant="outline" className="text-[10px]">{item.status}</Badge>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  From: <span className="font-mono">{item.sender}</span> → {item.recipients.join(", ")} · Rule: {item.matchedRule}
                </p>
              </div>
              {(item.status === "quarantined" || item.status === "release_failed") && (
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !item.canRelease}
                    onClick={() => onResolve(item.id, "released")}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 mr-1 text-emerald-600 dark:text-emerald-400" />
                    {!item.canRelease ? "Release unavailable" : item.status === "release_failed" ? "Retry release" : "Release"}
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => onResolve(item.id, "deleted")}
                  >
                    Delete
                  </Button>
                </div>
              )}
            </div>
          ))
        )}
      </CardContent>
    </Card>
  )
}
