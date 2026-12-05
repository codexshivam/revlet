"use client"

import { useCallback, useState, useEffect, useId } from "react"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

interface DkimMtaStsBimiControlsProps {
  orgId: string
  domain: string
  className?: string
}

export function DkimMtaStsBimiControls({ orgId, domain, className }: DkimMtaStsBimiControlsProps) {
  const { user } = useUser()
  const fieldId = useId()
  const [activeTab, setActiveTab] = useState<"dkim" | "mta-sts" | "bimi">("dkim")
  const [loadFailed, setLoadFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [stepUpToken, setStepUpToken] = useState<string | null>(null)
  const [mfaPromptOpen, setMfaPromptOpen] = useState(false)
  const [mfaActionLabel, setMfaActionLabel] = useState("")
  const [pendingAction, setPendingAction] = useState<((token: string) => Promise<void>) | null>(null)

  // DKIM state
  const [dkimMode, setDkimMode] = useState<"easydkim" | "byodkim">("easydkim")
  const [dkimSelector, setDkimSelector] = useState("revlet1")
  const [dkimPublicKey, setDkimPublicKey] = useState<string | null>(null)
  const [dkimSelectorUpdatedAt, setDkimSelectorUpdatedAt] = useState<string | null>(null)
  const [nextSelector, setNextSelector] = useState("revlet2")
  const [stagingKeyStatus, setStagingKeyStatus] = useState<"none" | "staging" | "active">("none")
  const [stagingKeyPublic, setStagingKeyPublic] = useState<string | null>(null)

  // MTA-STS state
  const [mtaStsMode, setMtaStsMode] = useState<"testing" | "enforce">("testing")
  const [mtaStsMx, setMtaStsMx] = useState("mx.revlet.me")
  const [mtaStsMx2, setMtaStsMx2] = useState("")
  const [mtaStsMaxAge, setMtaStsMaxAge] = useState(86400)

  // BIMI state
  const [bimiEnabled, setBimiEnabled] = useState(false)
  const [bimiLogoUrl, setBimiLogoUrl] = useState("")
  const [bimiVmcUrl, setBimiVmcUrl] = useState("")
  const [bimiLogoValid, setBimiLogoValid] = useState(false)
  const [bimiVmcValid, setBimiVmcValid] = useState(false)
  const [bimiDmarcEnforced, setBimiDmarcEnforced] = useState(false)
  const [bimiDnsRecordPresent, setBimiDnsRecordPresent] = useState(false)
  const [bimiDnsVerified, setBimiDnsVerified] = useState(false)
  const [rotationRestricted, setRotationRestricted] = useState(false)
  const [policyDnsVerified, setPolicyDnsVerified] = useState(false)
  const [policyRecords, setPolicyRecords] = useState<Array<{ name: string; content: string }>>([])

  const loadData = useCallback(async () => {
    const currentUser = user
    if (!currentUser) return
    setLoading(true)
    setLoadFailed(false)
    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/dkim/keys?orgId=${orgId}`, {
        headers: { Authorization: `Bearer ${idToken}` }
      })
      const data = await res.json()
      if (!data.ok) throw new Error()
      if (data.ok) {
        setRotationRestricted(Boolean(data.data.rotationRestricted))
        setDkimMode(data.data.dkimMode)
        setDkimSelector(data.data.dkimSelector)
        setDkimPublicKey(data.data.publicKey)
        setDkimSelectorUpdatedAt(data.data.selectorUpdatedAt)
        setStagingKeyStatus(data.data.stagingKeyStatus || "none")
        setStagingKeyPublic(data.data.stagingKeyPublicKey || null)
        setNextSelector(data.data.nextSelector || "revlet2")
      }
    } catch (err: any) {
      setLoadFailed(true)
    }

    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/mta-sts/config?orgId=${orgId}`, {
        headers: { Authorization: `Bearer ${idToken}` }
      })
      const data = await res.json()
      if (!data.ok) throw new Error()
      if (data.ok) {
        setPolicyDnsVerified(Boolean(data.data.mtaSts.dnsVerified))
        setPolicyRecords(data.data.mtaSts.dnsRecords || [])
        setMtaStsMode(data.data.mtaSts.mode)
        setMtaStsMx(data.data.mtaSts.mx)
        setMtaStsMx2(data.data.mtaSts.mx2 || "")
        setMtaStsMaxAge(data.data.mtaSts.max_age)
      }
    } catch (err) {
      setLoadFailed(true)
    }

    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/bimi?orgId=${orgId}`, {
        headers: { Authorization: `Bearer ${idToken}` }
      })
      const data = await res.json()
      if (!data.ok) throw new Error()
      if (data.ok) {
        setBimiDnsRecordPresent(Boolean(data.data.bimi.dnsRecordPresent))
        setBimiDnsVerified(Boolean(data.data.bimi.dnsVerified))
        setBimiEnabled(data.data.bimi.enabled)
        setBimiLogoUrl(data.data.bimi.logoUrl || "")
        setBimiVmcUrl(data.data.bimi.vmcUrl || "")
        setBimiLogoValid(data.data.bimi.logoValid || false)
        setBimiVmcValid(data.data.bimi.vmcValid || false)
        setBimiDmarcEnforced(Boolean(data.data.dmarcStatus?.dmarcEnforced))
      }
    } catch (err) {
      setLoadFailed(true)
    }
    setLoading(false)
  }, [user, orgId])

  useEffect(() => {
    loadData()
  }, [loadData])

  const runWithStepUp = useCallback(async (
    label: string,
    fn: (token: string) => Promise<{ ok: boolean; error?: string; refresh?: boolean }>
  ) => {
    const activeToken = stepUpToken || ""
    setBusy(true)
    try {
      const res = await fn(activeToken)
      if (!res.ok && res.error?.includes("MFA_STEP_UP_REQUIRED")) {
        setMfaActionLabel(label)
        setPendingAction(() => async (freshToken: string) => {
          setBusy(true)
          try {
            setStepUpToken(freshToken)
            const retry = await fn(freshToken)
            if (!retry.ok) {
              toast({ variant: "destructive", title: "Action Failed", description: retry.error })
            } else {
              if (retry.refresh !== false) await loadData()
            }
          } catch (retryErr: any) {
            toast({ variant: "destructive", title: "Action Failed", description: retryErr?.message })
          } finally {
            setBusy(false)
          }
        })
        setMfaPromptOpen(true)
        return
      }
      if (!res.ok) {
        toast({ variant: "destructive", title: "Action Failed", description: res.error })
        return
      }
      if (res.refresh !== false) await loadData()
    } catch (err: any) {
      toast({ variant: "destructive", title: "Action Failed", description: err?.message })
    } finally {
      setBusy(false)
    }
  }, [loadData, stepUpToken])

  // DKIM Actions
  const handleGenerateKey = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Generate DKIM Key", async (token) => {
      const res = await fetch(`/api/mail/v1/dkim/keys`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'generate', stepUpToken: token })
      })
      return res.json()
    })
  }

  const handleActivateKey = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Activate DKIM Key", async (token) => {
      const res = await fetch(`/api/mail/v1/dkim/keys`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'activate', stepUpToken: token })
      })
      return res.json()
    })
  }

  // MTA-STS Actions
  const handleSaveMtaSts = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Save MTA-STS Config", async (token) => {
      const res = await fetch(`/api/mail/v1/mta-sts/config`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, mode: mtaStsMode, mx: mtaStsMx, mx2: mtaStsMx2, max_age: mtaStsMaxAge, stepUpToken: token })
      })
      return res.json()
    })
  }

  // BIMI Actions
  const handleValidateBimi = async () => {
    if (!user) return
    await runWithStepUp("Validate BIMI", async token => {
      const response = await fetch("/api/mail/v1/bimi", {
        method: "POST",
        headers: { Authorization: `Bearer ${await user.getIdToken()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ orgId, action: "validate", logoUrl: bimiLogoUrl, vmcUrl: bimiVmcUrl, stepUpToken: token }),
      })
      const result = await response.json()
      if (result.ok) {
        setBimiLogoValid(Boolean(result.data.logoValid))
        setBimiVmcValid(Boolean(result.data.vmcValid))
        setBimiDmarcEnforced(Boolean(result.data.dmarcEnforced))
        toast({ title: "BIMI validation complete", description: result.data.prerequisitesMet ? "DMARC and HTTPS URL checks passed." : "Review DMARC enforcement and asset URLs." })
      }
      return { ...result, refresh: false }
    })
  }

  const handlePublishBimi = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Save BIMI configuration", async (token) => {
      const res = await fetch(`/api/mail/v1/bimi`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'publish', logoUrl: bimiLogoUrl, vmcUrl: bimiVmcUrl, stepUpToken: token })
      })
      const result = await res.json()
      if (result.ok) toast({ title: "BIMI configuration updated", description: result.data.message })
      return result
    })
  }

  const handleDisableBimi = async () => {
    if (!confirm("Disable BIMI for this domain?")) return
    await runWithStepUp("Disable BIMI", async (token) => {
      const currentUser = user
      if (!currentUser) return
      const res = await fetch(`/api/mail/v1/bimi`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'disable', stepUpToken: token })
      })
      const result = await res.json()
      if (result.ok) toast({ title: "BIMI configuration updated", description: result.data.message })
      return result
    })
  }

  const renderDkimTab = () => (
    <div className="space-y-4 pt-4">
      <div className="rounded-xl border border-border bg-card shadow-none">
        <div className="px-4 py-3 border-b border-border bg-muted/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-foreground flex items-center gap-2">
              DKIM Key Management
            </h3>
            <p className="text-xs text-muted-foreground">Manage DKIM signing keys and selectors. Publish the staging selector in DNS before activating it.</p>
          </div>
        </div>
        <div className="space-y-4 p-5">
          <div className="space-y-2 text-xs text-muted-foreground">
            <div className="flex items-center justify-between">
              <span>Active Selector</span>
              <span className="px-2 py-0.5 rounded text-xs font-mono bg-muted text-foreground">{dkimSelector}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Signing Mode</span>
              <span className="px-2 py-0.5 rounded text-xs bg-muted text-foreground capitalize">{dkimMode}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Public Key</span>
              <span className="px-2 py-0.5 rounded text-xs bg-muted text-foreground">{dkimPublicKey ? "Configured" : "Not set"}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Last Rotated</span>
              <span className="text-muted-foreground">{dkimSelectorUpdatedAt ? new Date(dkimSelectorUpdatedAt).toLocaleDateString() : "Never"}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Staging Selector</span>
              <span className="px-2 py-0.5 rounded text-xs capitalize bg-muted text-foreground">{stagingKeyStatus || 'none'}</span>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 pt-2 border-t border-border">
            <Button size="sm" onClick={handleGenerateKey} disabled={busy || rotationRestricted || stagingKeyStatus === 'staging'}>
              Generate staging key
            </Button>
            <Button size="sm" variant="outline" onClick={() => { if (confirm("Activate this key after publishing its DNS record?")) void handleActivateKey() }} disabled={busy || rotationRestricted || stagingKeyStatus !== 'staging'}>
              Activate staging key
            </Button>
          </div>

          {rotationRestricted && <p className="text-sm text-muted-foreground">Active sending identities require a coordinated provider key migration.</p>}
          {stagingKeyPublic && (
            <div className="pt-2 border-t border-border space-y-2">
              <p className="text-xs font-medium text-foreground">Staging Public Key (publish this DNS record):</p>
              <div className="relative">
                <textarea
                  readOnly
                  aria-label="Staging DKIM TXT value"
                  value={`v=DKIM1; k=rsa; p=${stagingKeyPublic}`}
                  className="w-full min-h-[60px] font-mono text-xs p-2 rounded border border-slate-200 bg-muted text-xs"
                  rows={3}
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => navigator.clipboard.writeText(`v=DKIM1; k=rsa; p=${stagingKeyPublic}`).then(() => toast({ title: "Copied" }), () => toast({ variant: "destructive", title: "Could not copy DNS record" }))}
                  className="text-xs border border-input text-foreground hover:bg-muted rounded-lg px-3 py-1.5"
                >
                  Copy DNS Record
                </Button>
                <p className="text-xs text-muted-foreground">
                  Record name: <code className="font-mono text-xs">{nextSelector}._domainkey.{domain}</code>
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  const renderMtaStsTab = () => (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card shadow-none">
        <div className="px-4 py-3 border-b border-border bg-muted/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-foreground flex items-center gap-2">
              MTA-STS Policy
            </h3>
            <p className="text-xs text-muted-foreground">Enforce strict TLS for inbound mail. Publish policy at mta-sts.{domain}/.well-known/mta-sts.txt</p>
          </div>
        </div>
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label htmlFor={fieldId + "-mode"} className="text-xs font-medium">Policy Mode</label>
              <select id={fieldId + "-mode"}
                value={mtaStsMode}
                onChange={(e) => setMtaStsMode(e.target.value as "testing" | "enforce")}
                className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
              >
                <option value="testing">Testing (recommended for new domains)</option>
                <option value="enforce">Enforce</option>
              </select>
            </div>
            <div className="space-y-2">
              <label htmlFor={fieldId + "-mx"} className="text-xs font-medium">Primary MX Host</label>
              <input id={fieldId + "-mx"}
                value={mtaStsMx}
                onChange={(e) => setMtaStsMx(e.target.value)}
                placeholder="mx.revlet.me"
                className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label htmlFor={fieldId + "-mx2"} className="text-xs font-medium">Backup MX (optional)</label>
              <input id={fieldId + "-mx2"}
                value={mtaStsMx2}
                onChange={(e) => setMtaStsMx2(e.target.value)}
                placeholder="mx2.revlet.me"
                className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor={fieldId + "-age"} className="text-xs font-medium">Max Age (seconds)</label>
              <input id={fieldId + "-age"}
                type="number"
                value={mtaStsMaxAge}
                onChange={(e) => setMtaStsMaxAge(Number(e.target.value))}
                className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
                min="3600"
                max="31557600"
              />
              <p className="text-xs text-muted-foreground">Recommended: 86400 (1 day) for testing, 604800 (1 week) for enforce</p>
            </div>
          </div>

          <div className="pt-2 border-t border-border space-y-2">
            <div className="rounded-lg border border-border bg-card p-3 space-y-1.5 text-xs">
              <p className="font-medium text-foreground">Required DNS Records:</p>
              <div className="break-all font-mono text-xs text-muted-foreground bg-muted p-3 rounded space-y-1">
                {policyRecords.map(record => <div key={record.name}>{record.name} TXT {record.content}</div>)}
              </div>
              <p className="text-xs text-muted-foreground">
                {policyDnsVerified ? "The saved policy ID was found in DNS." : "The saved policy ID is pending in DNS."}
                {" "}Serve the saved policy over HTTPS at the policy host before enabling enforcement.
              </p>
              <a className="break-all underline underline-offset-4" href={`/api/mail/v1/mta-sts/${encodeURIComponent(domain)}/.well-known/mta-sts.txt`} target="_blank" rel="noreferrer">View saved policy text</a>
            </div>

            <Button onClick={handleSaveMtaSts} disabled={busy || !mtaStsMx.trim() || mtaStsMaxAge < 3600 || mtaStsMaxAge > 31557600 || !Number.isInteger(mtaStsMaxAge)}>
              Save MTA-STS Config
            </Button>
          </div>
        </div>
      </div>
    </div>
  )

  const renderBimiTab = () => (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card shadow-none">
        <div className="px-4 py-3 border-b border-border bg-muted/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-foreground flex items-center gap-2">
              BIMI (Brand Indicators for Message Identification)
            </h3>
            <p className="text-xs text-muted-foreground">Display your brand logo in supported inboxes (Gmail, Apple Mail, Yahoo). Requires DMARC p=quarantine/reject and VMC for Gmail.</p>
          </div>
        </div>
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-3">
              <div className="space-y-2">
                <label htmlFor={fieldId + "-logo"} className="text-xs font-medium">Logo URL (SVG Tiny PS, HTTPS)</label>
                <input id={fieldId + "-logo"}
                  value={bimiLogoUrl}
                  onChange={e => { setBimiLogoUrl(e.target.value); setBimiLogoValid(false) }}
                  placeholder="https://example.com/bimi-logo.svg"
                  className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
                />
                {bimiLogoValid && <span className="text-xs text-emerald-600">HTTPS logo URL accepted</span>}
              </div>
              <div className="space-y-2">
                <label htmlFor={fieldId + "-vmc"} className="text-xs font-medium">VMC Certificate URL (optional for Yahoo, required for Gmail)</label>
                <input id={fieldId + "-vmc"}
                  value={bimiVmcUrl}
                  onChange={e => { setBimiVmcUrl(e.target.value); setBimiVmcValid(false) }}
                  placeholder="https://example.com/bimi-vmc.pem"
                  className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
                />
                {bimiVmcValid && <span className="text-xs text-emerald-600">HTTPS certificate URL accepted</span>}
              </div>
              <div className="space-y-2">
                <label htmlFor={fieldId + "-dmarc"} className="text-xs font-medium">DMARC Policy</label>
                <select id={fieldId + "-dmarc"}
                  value={bimiDmarcEnforced ? "enforced" : "none"}

                  className="w-full h-10 text-sm border border-input rounded-lg px-3 py-1.5 text-sm bg-card"
                  disabled
                >
                  <option value="enforced">Enforced (p=quarantine/reject, pct=100)</option>
                  <option value="none">Enforcement unverified</option>
                </select>
                <p className="text-xs text-muted-foreground">BIMI requires DMARC p=quarantine/reject with pct=100</p>
              </div>
            </div>
            <div className="space-y-3 border-l-2 border-slate-200 pl-4">
              <h4 className="text-xs font-medium text-foreground">Prerequisites Check</h4>
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center gap-2">
                  {bimiLogoValid ? (
                    <span>✓</span>
                  ) : (
                    <span>✗</span>
                  )}
                  <span>HTTPS logo URL</span>
                </div>
                <div className="flex items-center gap-2">
                  {bimiVmcValid ? (
                    <span>✓</span>
                  ) : !bimiVmcUrl ? (
                    <span className="text-slate-400">No VMC provided (optional for Yahoo, required for Gmail)</span>
                  ) : (
                    <span>✗</span>
                  )}
                  <span>HTTPS certificate URL</span>
                </div>
                <div className="flex items-center gap-2">
                  <span>{bimiDmarcEnforced ? '✓' : '✗'}</span>
                  <span>DMARC enforced (p=quarantine/reject, pct=100)</span>
                </div>
                <div className="flex items-center gap-2">
                  <span>Logo URL must use HTTPS</span>
                </div>
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-border space-y-2">
            <div className="flex items-center gap-2">
              <span className={`px-2 py-0.5 rounded text-xs ${bimiEnabled ? 'bg-emerald-100 text-emerald-800' : 'bg-muted text-muted-foreground'}`}>
                {bimiEnabled ? (bimiDnsVerified ? "DNS verified" : "DNS pending") : (bimiDnsRecordPresent ? "DNS record still present" : "Disabled")}
              </span>
              <span className="text-xs text-muted-foreground">BIMI Status</span>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={handleValidateBimi}
                disabled={busy || !bimiLogoUrl.startsWith("https://") || (!!bimiVmcUrl && !bimiVmcUrl.startsWith("https://"))}
                className="min-h-9 px-3 py-1.5 text-xs border border-input text-foreground hover:bg-muted rounded-lg"
              >
                Check DNS and URLs
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handlePublishBimi}
                disabled={busy || !bimiDmarcEnforced || !bimiLogoValid || (!!bimiVmcUrl && !bimiVmcValid)}
                className="min-h-9 px-3 py-1.5 text-xs border border-input text-foreground hover:bg-muted rounded-lg"
              >
                Save BIMI configuration
              </Button>
              {(bimiEnabled || bimiDnsRecordPresent) && (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={handleDisableBimi}
                  disabled={busy}
                  className="min-h-9 px-3 py-1.5 text-xs bg-rose-600 hover:bg-rose-700 text-white rounded-lg"
                >
                  Disable BIMI
                </Button>
              )}
            </div>

            <p className="text-xs text-muted-foreground">
              DNS record: <code className="font-mono text-xs">default._bimi.{domain} TXT v=BIMI1; l={bimiLogoUrl || "https://…"}{bimiVmcUrl ? `; a=${bimiVmcUrl}` : ""}</code>
            </p>
          </div>
        </div>
      </div>
    </div>
    )

  return (
    <section className={className} aria-label="Domain mail security">
      <h3 className="mb-3 text-base font-semibold">Domain mail security</h3>
      {loading ? <p role="status" className="text-sm text-muted-foreground">Loading domain configuration…</p> : loadFailed ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border p-5">
          <p role="status" className="text-sm">Could not load domain configuration.</p>
          <Button variant="outline" onClick={() => void loadData()}>Retry</Button>
        </div>
      ) : (
        <Tabs value={activeTab} onValueChange={value => setActiveTab(value as typeof activeTab)}>
          <TabsList className="h-auto min-h-10 flex-wrap justify-start">
            <TabsTrigger value="dkim">DKIM</TabsTrigger>
            <TabsTrigger value="mta-sts">MTA-STS</TabsTrigger>
            <TabsTrigger value="bimi">BIMI</TabsTrigger>
          </TabsList>
          <TabsContent value="dkim">{renderDkimTab()}</TabsContent>
          <TabsContent value="mta-sts">{renderMtaStsTab()}</TabsContent>
          <TabsContent value="bimi">{renderBimiTab()}</TabsContent>
        </Tabs>
      )}
      <StepUpMfaDialog
        open={mfaPromptOpen}
        onOpenChange={open => {
          setMfaPromptOpen(open)
          if (!open) setPendingAction(null)
        }}
        actionLabel={mfaActionLabel}
        onVerified={async token => {
          await pendingAction?.(token)
          setPendingAction(null)
        }}
      />
    </section>
  )
}
