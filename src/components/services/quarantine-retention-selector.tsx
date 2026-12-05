"use client"

import { useId, useState } from "react"
import { saveQuarantineRetention } from "@/app/actions/governance-widgets"
import { useUser } from "@/firebase"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

export function QuarantineRetentionSelector({ orgId, days, canEdit }: {
  orgId: string
  days: number
  canEdit: boolean
}) {
  const { user } = useUser()
  const id = useId()
  const [saved, setSaved] = useState(days)
  const [selected, setSelected] = useState(days)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")

  async function save() {
    if (!user || saving || selected === saved) return
    setSaving(true)
    setMessage("")
    try {
      const result = await saveQuarantineRetention(await user.getIdToken(), orgId, selected)
      if (!result.success) throw new Error()
      setSaved(selected)
      setMessage("Retention saved.")
    } catch {
      setMessage("Could not save retention. Try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="shadow-none">
      <CardHeader className="p-5">
        <CardTitle className="text-base">Quarantine retention</CardTitle>
        <CardDescription>Sets the expiry period for newly quarantined messages. Legal holds take precedence.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 px-5 pb-5">
        <p className="text-sm text-muted-foreground">Current policy <strong className="text-foreground">{saved} days</strong></p>
        {canEdit && (
          <form className="flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); void save() }}>
            <div className="space-y-1">
              <label htmlFor={id} className="block text-sm font-medium">Retention period</label>
              <select id={id} value={selected} disabled={saving} onChange={event => { setSelected(Number(event.target.value)); setMessage("") }}
                className="h-10 rounded-md border border-input bg-background px-3 text-sm">
                {[...new Set([30, 60, 90, 180, days])].sort((a, b) => a - b).map(value => (
                  <option key={value} value={value}>{value} days</option>
                ))}
              </select>
            </div>
            <Button type="submit" disabled={!user || saving || selected === saved || ![30, 60, 90, 180].includes(selected)}>
              {saving ? "Saving…" : "Save policy"}
            </Button>
          </form>
        )}
        {message && <p role="status" className="text-sm">{message}</p>}
      </CardContent>
    </Card>
  )
}
