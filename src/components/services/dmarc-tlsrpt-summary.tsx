"use client"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import type { getGovernanceSnapshot } from "@/app/actions/governance-widgets"

type Snapshot = Awaited<ReturnType<typeof getGovernanceSnapshot>>

export function DmarcTlsrptSummary({ data }: { data: Snapshot }) {
  const reports = [
    { title: "DMARC alignment", unit: "messages", rows: data.dmarc, definition: "Both DKIM and SPF aligned with no policy action" },
    {
      title: "TLS delivery", unit: "sessions", definition: "Successful TLS sessions",
      rows: data.tls.map(row => ({ ...row, total: row.passed + row.failed })),
    },
  ]

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {reports.map(({ title, unit, rows, definition }) => {
        const total = rows.reduce((sum, row) => sum + row.total, 0)
        const passed = rows.reduce((sum, row) => sum + row.passed, 0)
        const rate = total ? (passed / total * 100).toFixed(1) : null
        return (
          <Card key={title} className="min-w-0 shadow-none">
            <CardHeader className="p-5">
              <CardTitle className="text-base">{title}</CardTitle>
              <CardDescription>
                {rows.length ? `${rows.at(-1)?.date} to ${rows[0].date} · ${rows.length} reporting days` : "No reports received yet."}
              </CardDescription>
            </CardHeader>
            {rate !== null && (
              <CardContent className="space-y-4 px-5 pb-5">
                <p className="text-3xl font-semibold tabular-nums">{rate}% <span className="text-sm font-normal text-muted-foreground">{definition}</span></p>
                <meter aria-label={`${title} pass rate`} min={0} max={100} value={Number(rate)} className="block h-2 w-full accent-foreground" />
                <p className="text-sm text-muted-foreground">
                  {passed.toLocaleString()} of {total.toLocaleString()} reported {unit}
                </p>
              </CardContent>
            )}
            {rows.length > 0 && rate === null && <CardContent>No {unit} counted in these reports.</CardContent>}
          </Card>
        )
      })}
    </div>
  )
}
