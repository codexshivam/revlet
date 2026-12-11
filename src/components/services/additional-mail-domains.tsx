"use client"

import { useCallback, useEffect, useState } from "react"
import { addAccountDomain, listAccountDomains, removeAccountDomain, verifyAdditionalAccountDomain } from "@/app/actions/email-service"
import { EmailDomainRecords } from "@/components/services/email-domain-records"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useUser } from "@/firebase"

type DomainResult = Awaited<ReturnType<typeof listAccountDomains>>
type DomainList = Extract<DomainResult, { success: true }>["data"]

export function AdditionalMailDomains({ accountId }: { accountId: string }) {
  const { user } = useUser()
  const [items, setItems] = useState<DomainList>([])
  const [canVerify, setCanVerify] = useState(false)
  const [canAdd, setCanAdd] = useState(false)
  const [name, setName] = useState("")
  const [role, setRole] = useState<"secondary" | "alias">("secondary")
  const [busy, setBusy] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<string | null>(null)
  const [feedback, setFeedback] = useState("")
  const load = useCallback(async () => {
    if (!user) return
    const result = await listAccountDomains(await user.getIdToken(), accountId)
    if (!result.success) throw new Error(result.error)
    setCanAdd(result.canAddDomains)
    setCanVerify(result.canVerifyDomains)
    setItems(result.data.filter(domain => domain.role !== "primary"))
  }, [accountId, user])
  useEffect(() => { void load().catch(() => setFeedback("Could not load workspace domains.")) }, [load])

  async function submit(domain?: string) {
    if (!user || busy) return
    setBusy(true)
    setFeedback("")
    try {
      const token = await user.getIdToken()
      if (domain) {
        const result = await verifyAdditionalAccountDomain(token, accountId, domain)
        if (!result.success || !result.data) throw new Error(result.error)
        setFeedback(result.data.ready ? "Mail records verified. The domain is active." : "Ownership verified. Publish and verify the remaining mail records.")
      } else {
        const result = await addAccountDomain(token, accountId, name, role)
        if (!result.success) throw new Error(result.error)
        setName("")
        setFeedback("Domain added. Publish the ownership TXT record to continue.")
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Could not update the domain.")
    } finally {
      await load().catch(() => {})
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="additional-domain-heading" aria-busy={busy} className="space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6">
      <h2 id="additional-domain-heading" className="font-semibold">Additional domains</h2>
      {canAdd && (
        <form className="flex flex-wrap items-end gap-3" onSubmit={event => { event.preventDefault(); void submit() }}>
          <div className="space-y-1">
            <Label htmlFor="additional-domain">Domain name</Label>
            <Input id="additional-domain" value={name} onChange={event => setName(event.target.value)} placeholder="example.com" required />
          </div>
          <div className="space-y-1">
            <Label htmlFor="additional-domain-role">Domain type</Label>
            <select id="additional-domain-role" value={role} onChange={event => setRole(event.target.value === "alias" ? "alias" : "secondary")}
              className="block h-control rounded-md border border-input bg-background px-2 text-sm">
              <option value="secondary">Secondary domain</option>
              <option value="alias">Alias domain</option>
            </select>
          </div>
          <Button type="submit" disabled={busy || !name.trim()}>Add domain</Button>
        </form>
      )}
      {feedback && <p role="status" className="text-sm text-muted-foreground">{feedback}</p>}
      {items.length === 0 && !feedback && <p className="text-sm text-muted-foreground">No additional domains.</p>}
      {items.map(item => (
        <div key={item.domain} className="space-y-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="break-all font-mono text-sm">{item.domain}</h3>
              <p className="text-sm text-muted-foreground">{item.role === "alias" ? "Alias domain" : "Secondary domain"} · {item.status === "pending_verification" ? "Pending ownership" : item.status === "verified" ? "Mail records pending" : item.status === "active" ? "Active" : "Suspended"}</p>
            </div>
            <div className="flex flex-wrap gap-2">
            {canVerify && item.status !== "suspended" && (
              <Button variant="outline" type="button" disabled={busy} onClick={() => void submit(item.domain)}>
                {item.status === "pending_verification" ? "Verify ownership" : "Verify mail records"}
              </Button>
            )}
            {canAdd && <Button variant="outline" type="button" disabled={busy} onClick={() => setRemoveTarget(item.domain)}>Remove</Button>}
            </div>
          </div>
          <EmailDomainRecords domain={item.domain} records={item.records} />
        </div>
      ))}
      <StepUpMfaDialog open={Boolean(removeTarget)} onOpenChange={open => { if (!open) setRemoveTarget(null) }}
        actionLabel={`remove ${removeTarget ?? "the domain"} from this workspace`} onVerified={token => {
          if (!user || !removeTarget) return
          const target = removeTarget
          setRemoveTarget(null)
          setBusy(true)
          void user.getIdToken().then(idToken => removeAccountDomain(idToken, accountId, target, token))
            .then(result => setFeedback(result.success ? "Domain removed." : result.error || "Could not remove the domain."))
            .catch(() => setFeedback("Could not remove the domain."))
            .finally(async () => { await load().catch(() => {}); setBusy(false) })
        }} />
    </section>
  )
}
