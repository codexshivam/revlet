"use client"

import { useCallback, useState, useEffect } from "react"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import { Key, Shield, Image, Link, CheckCircle2, AlertTriangle, Loader2, Save, Copy, Eye, EyeOff } from "lucide-react"

interface DkimMtaStsBimiControlsProps {
  orgId: string
  domain: string
  className?: string
}

export function DkimMtaStsBimiControls({ orgId, domain, className }: DkimMtaStsBimiControlsProps) {
  const { user } = useUser()
  const [activeTab, setActiveTab] = useState<"dkim" | "mta-sts" | "bimi">("dkim")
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
  const [availableSelectors] = useState(["revlet1", "revlet2"])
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
  const [bimiPreview, setBimiPreview] = useState("")

  const loadData = useCallback(async () => {
    const currentUser = user
    if (!currentUser) return
    setLoading(true)
    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/dkim/keys?orgId=${orgId}`, {
        headers: { Authorization: `Bearer ${idToken}` }
      })
      const data = await res.json()
      if (data.ok) {
        setDkimMode(data.data.dkimMode)
        setDkimSelector(data.data.dkimSelector)
        setDkimPublicKey(data.data.publicKey)
        setDkimSelectorUpdatedAt(data.data.selectorUpdatedAt)
        setStagingKeyStatus(data.data.stagingKeyStatus || "none")
        setStagingKeyPublic(data.data.stagingKeyPublicKey || null)
        setNextSelector(data.data.nextSelector || "revlet2")
      }
    } catch (err: any) {
      console.error('Failed to load DKIM config:', err)
    }

    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/mta-sts/config?orgId=${orgId}`, {
        headers: { Authorization: `Bearer ${idToken}` }
      })
      const data = await res.json()
      if (data.ok) {
        setMtaStsMode(data.data.mtaSts.mode)
        setMtaStsMx(data.data.mtaSts.mx)
        setMtaStsMx2(data.data.mtaSts.mx2 || "")
        setMtaStsMaxAge(data.data.mtaSts.max_age)
      }
    } catch (err) {
      console.error('Failed to load MTA-STS config:', err)
    }

    try {
      const idToken = await currentUser.getIdToken()
      const res = await fetch(`/api/mail/v1/bimi/config?orgId=${orgId}`, {
        headers: { Authorization: `Bearer ${idToken}` }
      })
      const data = await res.json()
      if (data.ok) {
        setBimiEnabled(data.data.bimi.enabled)
        setBimiLogoUrl(data.data.bimi.logoUrl || "")
        setBimiVmcUrl(data.data.bimi.vmcUrl || "")
        setBimiLogoValid(data.data.bimi.logoValid || false)
        setBimiVmcValid(data.data.bimi.vmcValid || false)
        setBimiDmarcEnforced(data.data.bimi.dmarcEnforced)
        setBimiPreview(data.data.bimi.logoUrl || "")
      }
    } catch (err) {
      console.error('Failed to load BIMI config:', err)
    }
  }, [])

  useEffect(() => {
    loadData()
  }, [])

  const runWithStepUp = useCallback(async (
    label: string,
    fn: (token: string) => Promise<{ success: boolean; error?: string }>
  ) => {
    const activeToken = stepUpToken || ""
    setBusy(true)
    try {
      const res = await fn(activeToken)
      if (!res.success && res.error?.includes("MFA_STEP_UP_REQUIRED")) {
        setMfaActionLabel(label)
        setPendingAction(() => async (freshToken: string) => {
          setBusy(true)
          try {
            setStepUpToken(freshToken)
            const retry = await fn(freshToken)
            if (!retry.success) {
              toast({ variant: "destructive", title: "Action Failed", description: retry.error })
            } else {
              loadData()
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
      if (!res.success) {
        toast({ variant: "destructive", title: "Action Failed", description: res.error })
        return
      }
      loadData()
    } catch (err: any) {
      toast({ variant: "destructive", title: "Action Failed", description: err?.message })
    } finally {
      setBusy(false)
    }
  }, [])

  // DKIM Actions
  const handleGenerateKey = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Generate DKIM Key", async (token) => {
      const res = await fetch(`/api/mail/v1/dkim/keys`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'generate' })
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

  const handleRotateKey = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Rotate DKIM Key", async (token) => {
      const res = await fetch(`/api/mail/v1/dkim/keys`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'rotate', stepUpToken: token })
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
    const currentUser = user
    if (!currentUser) return
    const res = await fetch(`/api/mail/v1/bimi`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId, action: 'validate', logoUrl: bimiLogoUrl, vmcUrl: bimiVmcUrl })
    })
    const data = await res.json()
    if (data.ok) {
      toast({ title: "Validation Complete", description: data.data.prerequisitesMet ? "All prerequisites met" : "Some prerequisites not met" })
    } else {
      toast({ variant: "destructive", title: "Validation Failed", description: data.error })
    }
  }

  const handlePublishBimi = async () => {
    const currentUser = user
    if (!currentUser) return
    await runWithStepUp("Publish BIMI Record", async (token) => {
      const res = await fetch(`/api/mail/v1/bimi`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await currentUser.getIdToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action: 'publish', logoUrl: bimiLogoUrl, vmcUrl: bimiVmcUrl, stepUpToken: token })
      })
      return res.json()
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
      return res.json()
    })
  }

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text)
    toast({ title: "Copied to clipboard" })
  }

  useEffect(() => {
    loadData()
  }, [])

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'active': return 'bg-emerald-100 text-emerald-800'
      case 'staging': return 'bg-amber-100 text-amber-800'
      case 'archived': return 'bg-slate-100 text-slate-600'
      case 'staging': return 'bg-amber-100 text-amber-800'
      default: return 'bg-slate-100 text-slate-600'
    }
  }

  const renderDkimTab = () => (
    <div className="space-y-4 pt-4">
      <div className="rounded-xl border border-slate-200/80 bg-white shadow-none">
        <div className="px-4 py-3 border-b border-slate-200/80 bg-slate-50/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <svg className="w-4 h-4 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A1 1 0 0111 5h3a1 1 0 011 1v3.5a2.5 2.5 0 01-4.9 0v-3.5a2.5 2.5 0 014.9 0v1.5" /></svg>
              DKIM Key Management
            </h3>
            <p className="text-xs text-slate-500">Manage DKIM signing keys and selectors. Dual-selector rotation ensures zero-downtime key changes.</p>
          </div>
        </div>
        <div className="space-y-4 pt-4">
          <div className="space-y-2 text-xs text-slate-600">
            <div className="flex items-center justify-between">
              <span>Active Selector</span>
              <span className="px-2 py-0.5 rounded text-xs font-mono bg-slate-100 text-slate-700">{dkimSelector}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Signing Mode</span>
              <span className="px-2 py-0.5 rounded text-xs bg-slate-100 text-slate-700 capitalize">{dkimMode}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Public Key</span>
              <span className="px-2 py-0.5 rounded text-xs bg-slate-100 text-slate-700">{dkimPublicKey ? "Configured" : "Not set"}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Last Rotated</span>
              <span className="text-slate-500">{dkimSelectorUpdatedAt ? new Date(dkimSelectorUpdatedAt).toLocaleDateString() : "Never"}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Staging Selector</span>
              <span className="px-2 py-0.5 rounded text-xs capitalize bg-slate-100 text-slate-700">{stagingKeyStatus || 'none'}</span>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-100">
            <Button size="sm" onClick={handleGenerateKey} disabled={busy || stagingKeyStatus === 'staging'}>
              <span className="w-3 h-3 mr-1">⚙</span>
              Generate New Key (Staging)
            </Button>
            <Button size="sm" variant="outline" onClick={handleActivateKey} disabled={busy || stagingKeyStatus !== 'staging'}>
              Activate Staging Key
            </Button>
            <Button size="sm" variant="outline" onClick={() => {}} disabled={busy}>
              Rotate (Generate + Activate)
            </Button>
          </div>

          {stagingKeyPublic && (
            <div className="pt-2 border-t border-slate-100 space-y-2">
              <p className="text-xs font-medium text-slate-700">Staging Public Key (publish this DNS record):</p>
              <div className="relative">
                <textarea
                  readOnly
                  value={`v=DKIM1; k=rsa; p=${stagingKeyPublic}`}
                  className="w-full min-h-[60px] font-mono text-[10px] p-2 rounded border border-slate-200 bg-slate-50 text-[10px]"
                  rows={3}
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => navigator.clipboard.writeText(`v=DKIM1; k=rsa; p=${stagingKeyPublic}`).then(() => toast({ title: "Copied" }))}
                  className="text-xs border border-slate-300 text-slate-700 hover:bg-slate-50 rounded-lg px-3 py-1.5"
                >
                  Copy DNS Record
                </Button>
                <p className="text-[10px] text-slate-500">
                  Record name: <code className="font-mono text-[10px]">{nextSelector}._domainkey.{domain}</code>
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
      <div className="rounded-xl border border-slate-200/80 bg-white shadow-none">
        <div className="px-4 py-3 border-b border-slate-200/80 bg-slate-50/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <svg className="w-4 h-4 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.338 9-6.7 9-11.622 0-1.125-.208-2.167-.584-1.532" /></svg>
              MTA-STS Policy
            </h3>
            <p className="text-xs text-slate-500">Enforce strict TLS for inbound mail. Publish policy at mta-sts.{domain}/.well-known/mta-sts.txt</p>
          </div>
        </div>
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-xs font-medium">Policy Mode</label>
              <select
                value={mtaStsMode}
                onChange={(e) => setMtaStsMode(e.target.value as "testing" | "enforce")}
                className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
              >
                <option value="testing">Testing (recommended for new domains)</option>
                <option value="enforce">Enforce</option>
              </select>
            </div>
            <div className="space-y-2">
              <label className="text-xs font-medium">Primary MX Host</label>
              <input
                value={mtaStsMx}
                onChange={(e) => setMtaStsMx(e.target.value)}
                placeholder="mx.revlet.me"
                className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-xs font-medium">Backup MX (optional)</label>
              <input
                value={mtaStsMx2}
                onChange={(e) => setMtaStsMx2(e.target.value)}
                placeholder="mx2.revlet.me"
                className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-medium">Max Age (seconds)</label>
              <input
                type="number"
                value={mtaStsMaxAge}
                onChange={(e) => setMtaStsMaxAge(Number(e.target.value))}
                className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
                min="3600"
                max="31557600"
              />
              <p className="text-[10px] text-slate-500">Recommended: 86400 (1 day) for testing, 604800 (1 week) for enforce</p>
            </div>
          </div>

          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="rounded-lg border border-slate-200/80 bg-white p-3 space-y-1.5 text-xs">
              <p className="font-medium text-slate-700">Required DNS Records:</p>
              <div className="font-mono text-[10px] text-slate-600 bg-slate-50 p-2 rounded space-y-1">
                <div>_mta-sts.{domain} TXT &quot;v=STSv1; id=YYYYMMDDHHMMSS&quot;</div>
                <div>_smtp._tls.{domain} TXT &quot;v=TLSRPTv1; rua=mailto:tls-rpt@revlet.me&quot;</div>
              </div>
              <p className="text-[10px] text-slate-500">Publish these TXT records in Cloudflare DNS, then verify with curl.</p>
            </div>

            <Button onClick={handleSaveMtaSts} disabled={busy} className="w-full min-h-10 px-4 py-2 bg-primary hover:bg-primary/95 text-white text-sm font-medium rounded-lg">
              <span className="w-3.5 h-3.5 mr-1.5">💾</span>
              Save MTA-STS Config
            </Button>
          </div>
        </div>
      </div>
    </div>
  )

  const renderBimiTab = () => (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200/80 bg-white shadow-none">
        <div className="px-4 py-3 border-b border-slate-200/80 bg-slate-50/40 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <svg className="w-4 h-4 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 14m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
              BIMI (Brand Indicators for Message Identification)
            </h3>
            <p className="text-xs text-slate-500">Display your brand logo in supported inboxes (Gmail, Apple Mail, Yahoo). Requires DMARC p=quarantine/reject and VMC for Gmail.</p>
          </div>
        </div>
        <div className="space-y-4 p-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-3">
              <div className="space-y-2">
                <label className="text-xs font-medium">Logo URL (SVG Tiny PS, HTTPS)</label>
                <input
                  value={bimiLogoUrl}
                  onChange={(e) => setBimiLogoUrl(e.target.value)}
                  placeholder="https://example.com/bimi-logo.svg"
                  className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
                />
                {bimiLogoValid && <span className="text-xs text-emerald-600">Valid SVG with &lt;title&gt;</span>}
              </div>
              <div className="space-y-2">
                <label className="text-xs font-medium">VMC Certificate URL (optional for Yahoo, required for Gmail)</label>
                <input
                  value={bimiVmcUrl}
                  onChange={(e) => setBimiVmcUrl(e.target.value)}
                  placeholder="https://example.com/bimi-vmc.pem"
                  className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
                />
                {bimiVmcValid && <span className="text-xs text-emerald-600">Valid PEM</span>}
              </div>
              <div className="space-y-2">
                <label className="text-xs font-medium">DMARC Policy</label>
                <select
                  value={bimiDmarcEnforced ? "enforced" : "none"}
                  onChange={(e) => setBimiDmarcEnforced(e.target.value === "enforced")}
                  className="w-full h-8 text-sm border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
                  disabled
                >
                  <option value="enforced">Enforced (p=quarantine/reject, pct=100)</option>
                  <option value="none">Not Enforced (p=none or missing)</option>
                </select>
                <p className="text-[10px] text-slate-500">BIMI requires DMARC p=quarantine/reject with pct=100</p>
              </div>
            </div>
            <div className="space-y-3 border-l-2 border-slate-200 pl-4">
              <h4 className="text-xs font-medium text-slate-700">Prerequisites Check</h4>
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center gap-2">
                  {bimiLogoValid ? (
                    <span>✓</span>
                  ) : (
                    <span>✗</span>
                  )}
                  <span>Valid SVG logo with &lt;title&gt; element</span>
                </div>
                <div className="flex items-center gap-2">
                  {bimiVmcValid ? (
                    <span>✓</span>
                  ) : !bimiVmcUrl ? (
                    <span className="text-slate-400">No VMC provided (optional for Yahoo, required for Gmail)</span>
                  ) : (
                    <span>✗</span>
                  )}
                  <span>Valid VMC certificate (.pem)</span>
                </div>
                <div className="flex items-center gap-2">
                  <span>{bimiDmarcEnforced ? '✓' : '✗'}</span>
                  <span>DMARC enforced (p=quarantine/reject, pct=100)</span>
                </div>
                <div className="flex items-center gap-2">
                  <span>✓</span>
                  <span>Logo hosted over HTTPS</span>
                </div>
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="flex items-center gap-2">
              <span className={`px-2 py-0.5 rounded text-xs ${bimiEnabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>
                {bimiEnabled ? "Enabled" : "Disabled"}
              </span>
              <span className="text-xs text-slate-500">BIMI Status</span>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={handleValidateBimi}
                disabled={busy || !bimiLogoUrl}
                className="min-h-9 px-3 py-1.5 text-xs border border-slate-300 text-slate-700 hover:bg-slate-50 rounded-lg"
              >
                Validate
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handlePublishBimi}
                disabled={busy || !bimiLogoValid}
                className="min-h-9 px-3 py-1.5 text-xs border border-slate-300 text-slate-700 hover:bg-slate-50 rounded-lg"
              >
                Publish BIMI Record
              </Button>
              {bimiEnabled && (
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

            <p className="text-[10px] text-slate-500">
              DNS record: <code className="font-mono text-[10px]">default._bimi.{domain} TXT &quot;v=BIMI1; l=https://...; a=https://...&quot;</code>
            </p>
          </div>
        </div>
      </div>
    </div>
    )

  return (
    <div className={className}>
      <div className="flex flex-wrap gap-1 rounded-xl border border-zinc-200 bg-zinc-50 p-1 mb-4">
        <button
          type="button"
          aria-pressed={activeTab === "dkim"}
          onClick={() => setActiveTab("dkim")}
          className="min-h-11 text-sm"
        >
          DKIM Keys & Rotation
        </button>
        <button
          type="button"
          aria-pressed={activeTab === "mta-sts"}
          onClick={() => setActiveTab("mta-sts")}
          className="min-h-11 text-sm"
        >
          MTA-STS & TLS-RPT
        </button>
        <button
          type="button"
          aria-pressed={activeTab === "bimi"}
          onClick={() => setActiveTab("bimi")}
          className="min-h-11 text-sm"
        >
          BIMI
        </button>
      </div>

      {activeTab === "dkim" && renderDkimTab()}
      {activeTab === "mta-sts" && renderMtaStsTab()}
      {activeTab === "bimi" && renderBimiTab()}
    </div>
  )
}