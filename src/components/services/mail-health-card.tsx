"use client"

import { useEffect, useState } from "react"
import { useUser } from "@/firebase"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { AlertTriangle, CheckCircle2, AlertCircle, TrendingUp, TrendingDown } from "lucide-react"

interface MailHealthCardProps {
  orgId: string
  className?: string
}

export function MailHealthCard({ orgId, className }: MailHealthCardProps) {
  const { user } = useUser()
  const [data, setData] = useState<{
    healthStatus: 'healthy' | 'warning' | 'critical'
    bounceRate: number
    complaintRate: number
    bounceRate7d: number
    complaintRate7d: number
    mailOutboundPaused: boolean
    monthlySent: number
    monthlyBounceCount: number
    monthlyComplaintCount: number
    stalwartQueue: { total: number; deferred: number; oldestAgeMs: number }
    warnings: string[]
    critical: string[]
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const loadData = async () => {
    const currentUser = user
    if (!currentUser) return
    
    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/queue-health?orgId=${orgId}`)
      const data = await res.json()
      if (data.ok) {
        setData(data.data)
      } else {
        setError(data.error || 'Failed to load mail health')
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load mail health')
    }
  }

  useEffect(() => {
    loadData()
    const interval = setInterval(loadData, 60000)
    return () => clearInterval(interval)
  }, [loadData])

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'healthy': return 'bg-emerald-100 text-emerald-800'
      case 'warning': return 'bg-amber-100 text-amber-800'
      case 'critical': return 'bg-rose-100 text-rose-800'
      default: return 'bg-slate-100 text-slate-800'
    }
  }

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'healthy': return <CheckCircle2 className="w-4 h-4 text-emerald-600" />
      case 'warning': return <AlertTriangle className="w-4 h-4 text-amber-600" />
      case 'critical': return <AlertCircle className="w-4 h-4 text-rose-600" />
      default: return <AlertTriangle className="w-4 h-4 text-slate-600" />
    }
  }

  const formatMs = (ms: number) => {
    if (ms < 60000) return `${Math.round(ms / 1000)}s`
    if (ms < 3600000) return `${Math.round(ms / 60000)}m`
    if (ms < 86400000) return `${Math.round(ms / 3600000)}h`
    return `${Math.round(ms / 86400000)}d`
  }

  return (
    <Card className="border-slate-200/80 shadow-none">
      <CardHeader>
        <CardTitle className="text-sm font-medium text-slate-900 flex items-center gap-2">
          <TrendingUp className="w-4 h-4 text-primary" />
          Mail Health & Queue
        </CardTitle>
        <CardDescription className="text-xs">
          Real-time bounce/complaint rates, Stalwart queue depth, and deliverability health.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <div className="text-xs text-rose-600 bg-rose-50 p-3 rounded-lg">
            {error}
            <Button variant="ghost" size="sm" className="mt-2" onClick={() => window.location.reload()}>
              Retry
            </Button>
          </div>
        )}

        {data && (
          <div className="space-y-3">
            <div className="flex items-center gap-3 rounded-lg border border-slate-200/80 bg-white p-3">
              <div className={`flex items-center gap-2 rounded-lg px-3 py-1.5 ${getStatusColor(data.healthStatus)}`}>
                {getStatusIcon(data.healthStatus)}
                <span className="text-xs font-semibold capitalize">{data.healthStatus}</span>
              </div>
              <div className="flex-1 flex items-center gap-4 text-xs text-slate-600">
                <div className="flex items-center gap-1">
                  <TrendingUp className="w-3 h-3 text-rose-600" />
                  <span>{data.bounceRate7d.toFixed(2)}% bounce (7d)</span>
                </div>
                <div className="flex items-center gap-1">
                  <TrendingDown className="w-3 h-3 text-rose-600" />
                  <span>{data.complaintRate7d.toFixed(2)}% complaint (7d)</span>
                </div>
                {data.mailOutboundPaused && (
                  <Badge variant="destructive" className="text-[10px]">Outbound Paused</Badge>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
                <p className="text-2xl font-bold text-slate-900">{data.stalwartQueue.total}</p>
                <p className="text-[10px] text-slate-500">Queued</p>
              </div>
              <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
                <p className="text-2xl font-bold text-amber-600">{data.stalwartQueue.deferred}</p>
                <p className="text-[10px] text-slate-500">Deferred</p>
              </div>
              <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
                <p className="text-2xl font-bold text-slate-900">{data.monthlySent.toLocaleString()}</p>
                <p className="text-[10px] text-slate-500">Sent (30d)</p>
              </div>
              <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
                <p className="text-2xl font-bold text-slate-900">{data.stalwartQueue.oldestAgeMs > 0 ? '0' : '—'}</p>
                <p className="text-[10px] text-slate-500">Oldest Age</p>
              </div>
            </div>

            {(data.warnings.length > 0 || data.critical.length > 0) && (
              <div className="space-y-1.5">
                {data.critical.map((msg, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs rounded-lg border border-rose-200 bg-rose-50 p-2 text-rose-700">
                    <span className="w-3.5 h-3.5 flex-shrink-0">⚠</span>
                    <span>{msg}</span>
                  </div>
                ))}
                {data.warnings.map((msg, i) => (
                  <div key={i} className="flex items-start gap-2 text-xs rounded-lg border border-amber-200 bg-amber-50 p-2 text-amber-700">
                    <span>⚠</span>
                    <span>{msg}</span>
                  </div>
                ))}
              </div>
            )}

            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => window.location.reload()}
            >
              Refresh
            </Button>
          </div>
        )}

        {loading && !data && (
          <div className="space-y-3">
            <div className="rounded-lg border border-slate-200/80 bg-white p-3">
              <Skeleton className="h-8 w-32" />
            </div>
            <div className="grid grid-cols-4 gap-2">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          </div>
        )}

        <p className="text-[10px] text-slate-500 text-center">
          Auto-refreshes every 60s · Data from SES + Stalwart JMAP
        </p>
      </CardContent>
    </Card>
  )
}