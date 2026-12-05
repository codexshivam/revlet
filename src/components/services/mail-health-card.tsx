"use client"

import { useEffect, useState } from "react"
import { RefreshCw } from "lucide-react"
import { useUser } from "@/firebase"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

type Health = {
  healthStatus: "healthy" | "warning" | "critical"
  monthlySent: number
  bounceRate: number
  complaintRate?: number
  warnings: string[]
  critical: string[]
  stalwartQueue: { total: number; deferred: number; oldestAgeMs: number } | null
}

export function MailHealthCard({ orgId, className }: { orgId: string; className?: string }) {
  const { user } = useUser()
  const [data, setData] = useState<Health>()
  const [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    if (!user) return
    const controller = new AbortController()
    let pending = false
    async function load() {
      if (pending) return
      pending = true
      try {
        const response = await fetch(`/api/mail/v1/queue-health?orgId=${encodeURIComponent(orgId)}`, {
          headers: { Authorization: `Bearer ${await user!.getIdToken()}` },
          signal: controller.signal,
          cache: "no-store",
        })
        const result = await response.json()
        if (!response.ok || !result.ok) throw new Error()
        if (!controller.signal.aborted) {
          setData(result.data)
          setError(false)
        }
      } catch {
        if (!controller.signal.aborted) setError(true)
      } finally {
        pending = false
      }
    }
    void load()
    const timer = setInterval(load, 60_000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [user, orgId, refresh])

  const queue = data?.stalwartQueue

  return (
    <Card className={className}>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0 p-5">
        <div>
          <CardTitle className="text-base">Outbound mail health</CardTitle>
          <CardDescription className="mt-1">
            {data ? ({ healthy: "Healthy", warning: "Needs attention", critical: "Critical" })[data.healthStatus] : "Delivery and queue status"}
          </CardDescription>
        </div>
        <Button variant="outline" size="icon" aria-label="Refresh mail health" onClick={() => setRefresh(value => value + 1)}>
          <RefreshCw aria-hidden className="size-4" />
        </Button>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5">
        {error && <p role="status" className="text-sm text-destructive">{data ? "Refresh failed. Showing last successful results." : "Could not load mail health."}</p>}
        {!data && !error && <p role="status" className="text-sm text-muted-foreground">Loading mail health…</p>}
        {data && (
          <>
            <dl className="grid grid-cols-2 gap-4 border-y py-4 sm:grid-cols-3 xl:grid-cols-6">
              {[
                ["Sent this month", data.monthlySent.toLocaleString()],
                ["Bounce rate", `${data.bounceRate.toFixed(2)}%`],
                ["Complaint rate", data.complaintRate == null ? "—" : `${data.complaintRate.toFixed(2)}%`],
                ["Queued", queue?.total ?? "—"],
                ["Deferred", queue?.deferred ?? "—"],
                ["Oldest queued", queue?.oldestAgeMs ? `${Math.floor(queue.oldestAgeMs / 60_000)} min` : "—"],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="mt-1 text-xl font-semibold tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {!queue && <p className="text-sm text-muted-foreground">Queue metrics unavailable.</p>}
            {[...new Set([...data.critical, ...data.warnings])].map(message => (
              <p key={message} className="text-sm font-medium">{message}</p>
            ))}
          </>
        )}
      </CardContent>
    </Card>
  )
}
