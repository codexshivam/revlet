"use client"

import { useCallback, useState } from "react"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Shield, Loader2, Save, AlertTriangle } from "lucide-react"

interface QuarantineRetentionSelectorProps {
  orgId: string
  domain: string
  currentRetentionDays?: number
  className?: string
}

export function QuarantineRetentionSelector({ orgId, domain, currentRetentionDays = 90, className }: QuarantineRetentionSelectorProps) {
  const { user } = useUser()
  const [retentionDays, setRetentionDays] = useState<number>(currentRetentionDays)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const saveRetention = useCallback(async () => {
    if (!user) return
    setSaving(true)
    try {
      const idToken = await user.getIdToken()
      const res = await fetch(`/api/mail/v1/organization/${orgId}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${idToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ mailQuarantineRetentionDays: retentionDays })
      })
      
      const data = await res.json()
      if (data.success) {
        toast({ title: "Quarantine retention updated" })
        setSaved(true)
        setTimeout(() => setSaved(false), 3000)
      } else {
        toast({ variant: "destructive", title: "Failed", description: data.error })
      }
    } catch (err: any) {
      toast({ variant: "destructive", title: "Failed", description: err.message })
    } finally {
      setSaving(false)
    }
  }, [user, orgId, retentionDays])

  return (
    <div className="rounded-xl border border-slate-200/80 bg-white p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-medium text-slate-900">Quarantine Retention</h3>
          <p className="text-xs text-slate-500">
            How long flagged messages stay in quarantine before auto-deletion.
            Legal holds override this setting.
          </p>
        </div>
        {saving && (
          <span className="text-[10px] text-slate-500">Saving…</span>
        )}
      </div>

      <div className="flex items-center gap-3">
        <Select value={String(retentionDays)} onValueChange={(v) => setRetentionDays(Number(v))} disabled={saving}>
          <SelectTrigger className="w-36 min-h-10 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="30">30 days</SelectItem>
            <SelectItem value="60">60 days</SelectItem>
            <SelectItem value="90">90 days (default)</SelectItem>
            <SelectItem value="180">180 days</SelectItem>
          </SelectContent>
        </Select>
        <Button
          size="sm"
          disabled={saving}
          onClick={saveRetention}
          className="min-h-10 bg-primary hover:bg-primary/95 text-white text-sm font-medium px-4 py-2 rounded-lg"
        >
          Save
        </Button>
      </div>

      <p className="text-[10px] text-slate-500">
        Legal holds override this retention period. Messages under legal hold are never auto-deleted.
      </p>
    </div>
  )
}