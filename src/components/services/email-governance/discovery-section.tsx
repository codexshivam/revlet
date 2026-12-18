"use client"

import { useState } from "react"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import { createLegalHold, releaseLegalHold, exportEDiscoveryBundle, type LegalHoldRecord } from "@/app/actions/email-governance"
import { Download } from "lucide-react"
import type { GovernanceSectionProps } from "./section-props"

interface DiscoverySectionProps extends GovernanceSectionProps {
  legalHolds: LegalHoldRecord[]
  downloadFile: (filename: string, content: string, mime?: string) => void
}

export function DiscoverySection({ visible, user, orgId, legalHolds, downloadFile, runWithStepUp, busy }: DiscoverySectionProps) {
  // Legal Hold form
  const [holdMatter, setHoldMatter] = useState("")
  const [holdCustodians, setHoldCustodians] = useState("")
  const [holdAll, setHoldAll] = useState(false)
  const [holdReason, setHoldReason] = useState("")
  const [eDiscoveryQuery, setEDiscoveryQuery] = useState("")
  if (!visible) return null

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <Card className="lg:col-span-5 border-border shadow-none">
        <CardHeader>
          <CardTitle className="font-medium text-foreground">
            Place Litigation / Legal Hold
          </CardTitle>
          <CardDescription>
            Freezes matching mailboxes from the 21-day purge engine and organization deletion.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <Label className="text-xs">Matter / Case Name</Label>
            <Input value={holdMatter} onChange={(e) => setHoldMatter(e.target.value)} placeholder="Case #2026-041" className="h-control-sm mt-1" />
          </div>
          <div className="flex items-center justify-between">
            <Label className="text-xs">Hold All Org Mailboxes</Label>
            <Switch checked={holdAll} onCheckedChange={setHoldAll} />
          </div>
          {!holdAll && (
            <div>
              <Label className="text-xs">Email addresses to preserve (separated by commas)</Label>
              <Input
                value={holdCustodians}
                onChange={(e) => setHoldCustodians(e.target.value)}
                placeholder="alice@example.com, bob@example.com"
                className="h-control-sm mt-1"
              />
            </div>
          )}
          <div>
            <Label className="text-xs">Reason</Label>
            <Input value={holdReason} onChange={(e) => setHoldReason(e.target.value)} placeholder="Pending legal discovery" className="h-control-sm mt-1" />
          </div>
          <Button
            size="sm"
            className="w-full"
            onClick={() =>
              runWithStepUp("Place Legal Hold", async (tok) => {
                const idToken = await user!.getIdToken()
                const res = await createLegalHold(idToken, orgId, {
                  matterName: holdMatter,
                  holdAllMailboxes: holdAll,
                  custodianEmails: holdCustodians.split(",").map((s) => s.trim()).filter(Boolean),
                  reason: holdReason,
                }, tok)
                if (res.success) {
                  setHoldMatter("")
                  setHoldCustodians("")
                  setHoldReason("")
                  toast({ title: res.deviceSyncPending ? "Legal hold saved. Device suspension is pending." : "Legal Hold Activated" })
                }
                return res
              })
            }
          >
            Activate Legal Hold
          </Button>
        </CardContent>
      </Card>

      <Card className="lg:col-span-7 border-border shadow-none">
        <CardHeader className="border-b border-border pb-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="font-semibold text-foreground">
                Active Legal Holds &amp; Governance Metadata Export
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                Exports hold records, audit events (up to 500), and quarantined evidence (up to 200). Live mailbox contents are not included.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
              <Input
                value={eDiscoveryQuery}
                onChange={(e) => setEDiscoveryQuery(e.target.value)}
                placeholder="Filter eDiscovery query..."
                className="h-9 w-full sm:w-48 text-xs"
              />
              <Button
                size="sm"
                variant="outline"
                className="h-9 shrink-0"
                onClick={() =>
                  runWithStepUp("Export eDiscovery evidence bundle", async (tok) => {
                    const idToken = await user!.getIdToken()
                    const res = await exportEDiscoveryBundle(idToken, orgId, eDiscoveryQuery, tok)
                    if (res.success && res.data) {
                      downloadFile(`ediscovery-${orgId}-${Date.now()}.json`, JSON.stringify(res.data, null, 2))
                      toast({ title: "eDiscovery Bundle Exported" })
                    }
                    return res
                  })
                }
              >
                <Download className="w-3.5 h-3.5 mr-1.5" /> Export Bundle
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {legalHolds.length === 0 ? (
            <p className="text-xs text-muted-foreground py-6 text-center">No legal holds configured.</p>
          ) : (
            legalHolds.map((h) => (
              <div key={h.id} className="p-3 rounded-lg border flex items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold">{h.matterName}</span>
                    <Badge variant={h.status === "active" ? "destructive" : "secondary"} className="text-[10px]">
                      {h.status.toUpperCase()}
                    </Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {h.holdAllMailboxes ? "All organization mailboxes frozen" : `Protected addresses: ${h.custodianEmails.join(", ")}`} · {h.reason}
                  </p>
                </div>
                {h.status === "active" && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      runWithStepUp(`Release Legal Hold (${h.matterName})`, async (tok) => {
                        const idToken = await user!.getIdToken()
                        const result = await releaseLegalHold(idToken, orgId, h.id, tok)
                        if (result.success && result.deviceSyncPending) toast({ title: "Hold released. Device access is synchronizing." })
                        return result
                      })
                    }
                  >
                    Release Hold
                  </Button>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  )
}
