"use client"

import { useEffect, useState } from "react"
import { useUser } from "@/firebase"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { TrendingUp, TrendingDown, CheckCircle2, AlertTriangle, ExternalLink } from "lucide-react"

interface DmarcTlsrptSummaryProps {
  orgId: string
  className?: string
}

export function DmarcTlsrptSummary({ orgId, className }: DmarcTlsrptSummaryProps) {
  const { user } = useUser()
  const [data, setData] = useState<{
    dmarc: {
      totalCount: number
      passCount: number
      failCount: number
      passRate: number
      recentReports: Array<{ date: string; count: number; passRate: number }>
    }
    tlsrpt: {
      totalSuccess: number
      totalFailures: number
      recentFailures: Array<{ date: string; failures: number }>
    }
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const loadData = async () => {
    const currentUser = user
    if (!currentUser) return

    try {
      const idToken = await currentUser.getIdToken()
      const [dmarcRes, tlsrptRes] = await Promise.all([
        fetch(`/api/mail/v1/dmarc-rua?orgId=${orgId}`, {
          headers: { Authorization: `Bearer ${idToken}` }
        }),
        fetch(`/api/mail/v1/tls-rpt?orgId=${orgId}`, {
          headers: { Authorization: `Bearer ${idToken}` }
        })
      ])

      if (!dmarcRes.ok || !tlsrptRes.ok) {
        throw new Error('Failed to load DMARC/TLS-RPT data')
      }

      const [dmarcData, tlsrptData] = await Promise.all([dmarcRes.json(), tlsrptRes.json()])
      
      // Process DMARC data
      const dmarcRecords = dmarcData.data || []
      const totalCount = dmarcRecords.reduce((sum: number, r: any) => sum + (r.totalCount || 0), 0)
      const passCount = dmarcRecords.reduce((sum: number, r: any) => sum + (r.passCount || 0), 0)
      const failCount = dmarcRecords.reduce((sum: number, r: any) => sum + (r.failCount || 0), 0)
      const passRate = totalCount > 0 ? (passCount / totalCount * 100).toFixed(1) : 0

      // Process TLS-RPT data
      const tlsrptRecords = tlsrptData.data || []
      const totalSuccess = tlsrptRecords.reduce((sum: number, r: any) => sum + (r.total_successful_sessions || 0), 0)
      const totalFailures = tlsrptRecords.reduce((sum: number, r: any) => sum + (r.total_failure_sessions || 0), 0)

      setData({
        dmarc: {
          totalCount,
          passCount,
          failCount,
          passRate: parseFloat(String(passRate)),
          recentReports: dmarcRecords.slice(-7).map((r: any) => ({
            date: r.date,
            count: r.totalCount || 0,
            passRate: r.totalCount > 0 ? ((r.passCount || 0) / r.totalCount * 100).toFixed(1) : 0
          }))
        },
        tlsrpt: {
          totalSuccess,
          totalFailures,
          recentFailures: tlsrptRecords.slice(-7).map((r: any) => ({
            date: r.date,
            failures: r.total_failure_sessions || 0
          }))
        }
      })
    } catch (err: any) {
      setError(err.message)
    }
  }

  useEffect(() => {
    loadData()
    const interval = setInterval(loadData, 300000) // 5 min
    return () => clearInterval(interval)
  }, [])

  const formatNumber = (n: number) => n.toLocaleString()

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* DMARC RUA Card */}
      <div className="rounded-xl border border-slate-200/80 bg-white shadow-none">
        <div className="px-4 py-3 border-b border-slate-200/80 bg-slate-50/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <span className="w-4 h-4 bg-emerald-100 text-emerald-800 rounded-full flex items-center justify-center">
                <span className="text-[10px] font-bold">DM</span>
              </span>
              DMARC Aggregate Reports
            </h3>
            <p className="text-xs text-slate-500">Aggregate DMARC reports from receiving domains.</p>
          </div>
        </div>
        <div className="p-4 space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
              <p className="text-2xl font-bold text-slate-900">{data?.dmarc.totalCount.toLocaleString() || '—'}</p>
              <p className="text-[10px] text-slate-500">Total Messages</p>
            </div>
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-center">
              <p className="text-2xl font-bold text-emerald-600">{data?.dmarc.passCount.toLocaleString() || '—'}</p>
              <p className="text-[10px] text-emerald-600">Passed</p>
            </div>
            <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-center">
              <p className="text-2xl font-bold text-rose-600">{data?.dmarc.failCount.toLocaleString() || '—'}</p>
              <p className="text-[10px] text-rose-600">Failed</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5 rounded-lg bg-emerald-50 px-2.5 py-1 text-xs">
              <span className="text-emerald-600 font-semibold">{data?.dmarc.passRate?.toFixed(1) || '0'}%</span>
              <span className="text-emerald-600">Pass Rate</span>
            </div>
            <span className="px-2 py-0.5 rounded text-xs bg-emerald-100 text-emerald-700">Healthy</span>
          </div>
          <div className="flex items-center justify-between pt-2 border-t border-slate-100">
            <span className="text-xs text-slate-500">Click to view detailed reports</span>
            <button className="text-xs text-primary hover:underline" onClick={() => window.open('/services/email/dmarc', '_blank')}>
              View Details
            </button>
          </div>
        </div>
      </div>

      {/* TLS-RPT Card */}
      <div className="rounded-xl border border-slate-200/80 bg-white shadow-none">
        <div className="px-4 py-3 border-b border-slate-200/80 bg-slate-50/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <span className="w-4 h-4 bg-blue-100 text-blue-800 rounded-full flex items-center justify-center">
                <span className="text-[10px] font-bold">TR</span>
              </span>
              TLS-RPT (TLS Reporting)
            </h3>
            <p className="text-xs text-slate-500">TLS negotiation failures from receiving MTAs.</p>
          </div>
        </div>
        <div className="p-4 space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
              <p className="text-2xl font-bold text-slate-900">{data?.tlsrpt.totalSuccess.toLocaleString() || '—'}</p>
              <p className="text-[10px] text-slate-500">Successful TLS</p>
            </div>
            <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-center">
              <p className="text-2xl font-bold text-rose-600">{data?.tlsrpt.totalFailures.toLocaleString() || '—'}</p>
              <p className="text-[10px] text-rose-600">Failures</p>
            </div>
            <div className="rounded-lg border border-slate-200/80 bg-white p-3 text-center">
              <p className="text-2xl font-bold text-slate-900">
                {data && data.tlsrpt.totalSuccess + data.tlsrpt.totalFailures > 0 
                  ? ((data.tlsrpt.totalSuccess / (data.tlsrpt.totalSuccess + data.tlsrpt.totalFailures)) * 100).toFixed(1) 
                  : '0'}%
              </p>
              <p className="text-[10px] text-slate-500">Success Rate</p>
            </div>
          </div>

          {(data?.tlsrpt.recentFailures?.length ?? 0) > 0 && (
            <div className="space-y-1 max-h-40 overflow-y-auto">
              {(data?.tlsrpt.recentFailures ?? []).slice(-5).map((f: any, i: number) => (
                <div key={i} className="flex items-center justify-between text-xs p-1.5 rounded border border-rose-100 bg-rose-50">
                  <span className="text-slate-600">{f.date}</span>
                  <span className="px-2 py-0.5 rounded text-[10px] bg-rose-100 text-rose-700">{f.failures} failures</span>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between pt-2 border-t border-slate-100">
            <span className="text-xs text-slate-500">Click to view detailed reports</span>
            <button className="text-xs text-primary hover:underline" onClick={() => window.open('/services/email/tls-rpt', '_blank')}>
              View Details
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}