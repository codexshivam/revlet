"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import dynamic from "next/dynamic"
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  FolderArchive,
  Globe,
  Loader2,
  Mail,
  Plus,
  Server,
  ShieldCheck,
  Trash2,
  Upload,
  AlertCircle,
  ChevronDown,
  ChevronUp,
} from "lucide-react"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"
import { EmptyOrgState } from "@/components/services/empty-org-state"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import { toast } from "@/hooks/use-toast"
import {
  createAndLaunchMigrationBatchAction,
  discoverOrgMailboxesForMigrationAction,
  testImapConnectionAction,
  validateMigrationCsvAction,
  verifyGoogleDwdSetupAction,
  verifyMicrosoftMigrationAction,
} from "@/app/actions/mail-migration"
import {
  IMAP_PROVIDER_PRESETS,
  type CsvValidationResult,
  type MailboxMappingInput,
  type MigrationSourceType,
} from "@/lib/migrations/types"

const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)

const STEPS = [
  { id: 1, label: "Source" },
  { id: 2, label: "Connect" },
  { id: 3, label: "Map Mailboxes" },
  { id: 4, label: "Preflight & Launch" },
] as const

export default function NewMigrationWizardPage() {
  const { activeOrg } = useActiveOrg()
  const { user } = useUser()
  return <MigrationView key={JSON.stringify([activeOrg?.id, user?.uid])} />
}

function MigrationView() {
  const router = useRouter()
  const { user } = useUser()
  const { activeOrg, loading: orgLoading } = useActiveOrg()

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1)
  const [batchName, setBatchName] = useState("Mail Migration")
  const [sourceType, setSourceType] = useState<MigrationSourceType>("google_workspace")

  // Org discovery
  const [activeDomains, setActiveDomains] = useState<string[]>([])
  const [existingMailboxes, setExistingMailboxes] = useState<Array<{ id: string; primaryEmail: string; displayName: string }>>([])
  const [managedGoogleClientId, setManagedGoogleClientId] = useState<string | null>(null)
  const [googleScope, setGoogleScope] = useState("https://www.googleapis.com/auth/gmail.readonly")

  // Step 2: Connection state
  const [googleAuthMode, setGoogleAuthMode] = useState<"revlet_managed_dwd" | "byo_service_account">("revlet_managed_dwd")
  const [googleAdminEmail, setGoogleAdminEmail] = useState("")
  const [serviceAccountJson, setServiceAccountJson] = useState("")
  const [m365TenantId, setM365TenantId] = useState("")
  const [m365ClientSecret, setM365ClientSecret] = useState("")

  const [imapPresetId, setImapPresetId] = useState("zoho_global")
  const [imapHost, setImapHost] = useState("imap.zoho.com")
  const [imapPort, setImapPort] = useState(993)
  const [imapTlsMode, setImapTlsMode] = useState<"tls" | "starttls">("tls")
  const [imapAuthMode, setImapAuthMode] = useState<"per_user" | "master_user">("per_user")
  const [imapMasterUser, setImapMasterUser] = useState("")
  const [imapMasterPassword, setImapMasterPassword] = useState("")
  const [testUserEmail, setTestUserEmail] = useState("")
  const [testUserPassword, setTestUserPassword] = useState("")

  const [testingConn, setTestingConn] = useState(false)
  const [connVerified, setConnVerified] = useState(false)
  const [connMessage, setConnMessage] = useState<string | null>(null)
  const [connHint, setConnHint] = useState<string | null>(null)
  const [archiveUploading, setArchiveUploading] = useState(false)
  const [uploadedArchive, setUploadedArchive] = useState<{
    archiveId: string
    fileName: string
    sizeBytes: number
  } | null>(null)

  // Step 3: Mappings & Scope
  const [mappingMode, setMappingMode] = useState<"manual" | "csv">("manual")
  const [mappings, setMappings] = useState<MailboxMappingInput[]>([
    { sourceEmail: "", targetEmail: "", sourcePassword: "", wave: "Wave 1" },
  ])
  const [csvText, setCsvText] = useState("")
  const [csvResult, setCsvResult] = useState<CsvValidationResult | null>(null)
  const [validatingCsv, setValidatingCsv] = useState(false)

  const [datePreset, setDatePreset] = useState<"all" | "1y" | "2y" | "custom">("all")
  const [customStartDate, setCustomStartDate] = useState("")
  const [excludeSpam, setExcludeSpam] = useState(true)
  const [excludeTrash, setExcludeTrash] = useState(true)
  const [autoCreateMailboxes, setAutoCreateMailboxes] = useState(true)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [waveName, setWaveName] = useState("Wave 1")
  const skipNextCsvDebounceRef = useRef(false)

  // Step 4: Launch & MFA
  const [mfaOpen, setMfaOpen] = useState(false)
  const [launching, setLaunching] = useState(false)

  useEffect(() => {
    if (!user || !activeOrg?.id) return
    ;(async () => {
      const idToken = await user.getIdToken()
      const res = await discoverOrgMailboxesForMigrationAction(idToken, activeOrg.id)
      if (res.success) {
        setActiveDomains(res.data.activeDomains)
        setExistingMailboxes(res.data.existingMailboxes)
        setManagedGoogleClientId(res.data.googleDwd.clientId)
        setGoogleScope(res.data.googleDwd.scope)
      } else {
        toast({ title: "Unable to load organization mailboxes", description: res.error, variant: "destructive" })
      }
    })()
  }, [user, activeOrg?.id])

  // Reset stale connection verification feedback whenever connection parameters change
  useEffect(() => {
    setConnVerified(false)
    setConnMessage(null)
    setConnHint(null)
  }, [
    sourceType,
    googleAuthMode,
    googleAdminEmail,
    serviceAccountJson,
    m365TenantId,
    m365ClientSecret,
    imapHost,
    imapPort,
    imapTlsMode,
    imapAuthMode,
    imapMasterUser,
    imapMasterPassword,
    testUserEmail,
    testUserPassword,
  ])

  const canProceedStep2 = useMemo(() => {
    if (sourceType === "archive") {
      return uploadedArchive
        ? { ok: true, hint: null }
        : { ok: false, hint: "Upload an .mbox or .eml archive file to continue." }
    }
    if (sourceType === "google_workspace") {
      if (!googleAdminEmail.trim().includes("@")) {
        return { ok: false, hint: "Enter a valid Google Workspace Super Admin email to continue." }
      }
      if (googleAuthMode === "byo_service_account" && !serviceAccountJson.trim()) {
        return { ok: false, hint: "Paste your Google Cloud Service Account JSON key to continue." }
      }
      return { ok: true, hint: null }
    }
    if (sourceType === "microsoft_365") {
      if (!m365TenantId.trim() || !m365ClientSecret.trim()) {
        return { ok: false, hint: "Enter your Microsoft Entra Tenant ID and App Client Secret to continue." }
      }
      return { ok: true, hint: null }
    }
    if (sourceType === "imap") {
      if (!imapHost.trim()) {
        return { ok: false, hint: "Enter your IMAP server hostname to continue." }
      }
      if (imapAuthMode === "master_user" && (!imapMasterUser.trim() || !imapMasterPassword)) {
        return { ok: false, hint: "Enter Master Admin Username and Password to continue." }
      }
      return { ok: true, hint: null }
    }
    return { ok: true, hint: null }
  }, [
    sourceType,
    uploadedArchive,
    googleAdminEmail,
    googleAuthMode,
    serviceAccountJson,
    m365TenantId,
    m365ClientSecret,
    imapHost,
    imapAuthMode,
    imapMasterUser,
    imapMasterPassword,
  ])

  const selectedPreset = useMemo(
    () => IMAP_PROVIDER_PRESETS.find((p) => p.id === imapPresetId) || IMAP_PROVIDER_PRESETS[0],
    [imapPresetId]
  )

  const handleSelectPreset = (id: string) => {
    setImapPresetId(id)
    setConnVerified(false)
    setConnMessage(null)
    const p = IMAP_PROVIDER_PRESETS.find((item) => item.id === id)
    if (p && p.host) {
      setImapHost(p.host)
      setImapPort(p.port)
      setImapTlsMode(p.tlsMode)
    }
  }

  const copyText = (text: string, label: string) => {
    navigator.clipboard.writeText(text)
    toast({ title: `${label} copied` })
  }

  const handleTestConnection = async () => {
    if (!user || !activeOrg?.id) return
    setTestingConn(true)
    setConnMessage(null)
    setConnHint(null)
    try {
      const idToken = await user.getIdToken()
      if (sourceType === "imap") {
        const res = await testImapConnectionAction(idToken, activeOrg.id, {
          host: imapHost,
          port: Number(imapPort),
          tlsMode: imapTlsMode,
          username: testUserEmail || undefined,
          password: imapAuthMode === "master_user" ? imapMasterPassword : testUserPassword || undefined,
          masterUser: imapAuthMode === "master_user" ? imapMasterUser : undefined,
        })
        if (res.success) {
          const d = res.data
          setConnVerified(d.ok)
          if (d.ok) {
            setConnMessage(
              d.authenticated
                ? `Connected & authenticated to ${d.host}:${d.port} (${d.folderCount ?? 0} folders, ${d.inboxMessages ?? 0} INBOX messages).`
                : `TLS handshake succeeded with ${d.host}:${d.port}. Enter a test mailbox to verify login.`
            )
          } else {
            setConnMessage(d.error || "Connection failed.")
            setConnHint(d.hint || null)
          }
        } else {
          setConnVerified(false)
          setConnMessage(res.error)
        }
      } else if (sourceType === "google_workspace") {
        const res = await verifyGoogleDwdSetupAction(idToken, activeOrg.id, {
          mode: googleAuthMode,
          adminEmail: googleAdminEmail,
          serviceAccountJson: googleAuthMode === "byo_service_account" ? serviceAccountJson : undefined,
        })
        if (res.success) {
          setConnVerified(res.data.verified)
          setConnMessage(res.data.message)
        } else {
          setConnVerified(false)
          setConnMessage(res.error)
        }
      } else if (sourceType === "microsoft_365") {
        const res = await verifyMicrosoftMigrationAction(idToken, activeOrg.id, m365TenantId.trim(), m365ClientSecret)
        setConnVerified(res.success && res.verified)
        setConnMessage(!res.success ? res.error : res.verified
          ? "Microsoft accepted the app credentials. Mailbox permissions are checked during migration."
          : "Microsoft rejected the tenant or app credentials.")
      }
    } finally {
      setTestingConn(false)
    }
  }

  const handleValidateCsv = useCallback(async (text: string) => {
    if (!user || !activeOrg?.id || !text.trim()) {
      setCsvResult(null)
      return
    }
    setValidatingCsv(true)
    try {
      const idToken = await user.getIdToken()
      const requirePwd = sourceType === "imap" && imapAuthMode === "per_user"
      const res = await validateMigrationCsvAction(idToken, activeOrg.id, text, requirePwd)
      if (res.success) {
        setCsvResult(res.data)
      } else {
        toast({ title: "CSV validation failed", description: res.error, variant: "destructive" })
      }
    } finally {
      setValidatingCsv(false)
    }
  }, [user, activeOrg?.id, sourceType, imapAuthMode])

  // Debounce CSV validation when typing/pasting in textarea
  useEffect(() => {
    if (mappingMode !== "csv") return
    if (skipNextCsvDebounceRef.current) {
      skipNextCsvDebounceRef.current = false
      return
    }
    if (!csvText.trim()) {
      setCsvResult(null)
      return
    }
    const timer = setTimeout(() => {
      void handleValidateCsv(csvText)
    }, 600)
    return () => clearTimeout(timer)
  }, [csvText, mappingMode, handleValidateCsv])

  const downloadCsvTemplate = () => {
    const domain = activeDomains[0] || "yourdomain.com"
    const sample = [
      "source_email,target_email,source_password,wave",
      `alice@old-domain.com,alice@${domain},,Wave 1`,
      `bob@old-domain.com,bob@${domain},,Wave 1`,
    ].join("\n")
    const blob = new Blob([sample], { type: "text/csv;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = "revlet-migration-template.csv"
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleArchiveFileUpload = async (file: File) => {
    if (!user || !activeOrg?.id) return
    setArchiveUploading(true)
    setUploadedArchive(null)
    setConnVerified(false)
    setConnMessage(null)
    try {
      const idToken = await user.getIdToken()
      const fd = new FormData()
      fd.append("file", file)
      const res = await fetch("/api/migrations/archive-upload", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "x-revlet-org-id": activeOrg.id,
        },
        body: fd,
      })
      const json = await res.json()
      if (!res.ok || !json.ok) {
        setConnVerified(false)
        setConnMessage(json.error || "Archive upload failed.")
      } else {
        setUploadedArchive(json.archive)
        setConnVerified(true)
        setConnMessage(`Uploaded ${json.archive.fileName} (${Math.round(json.archive.sizeBytes / 1024)} KB)`)
      }
    } catch {
      setConnVerified(false)
      setConnMessage("Network error while uploading archive.")
    } finally {
      setArchiveUploading(false)
    }
  }

  const effectiveMappings: MailboxMappingInput[] = useMemo(() => {
    if (sourceType === "archive") {
      if (!uploadedArchive) return []
      const first = mappings.find((m) => m.sourceEmail.trim() && m.targetEmail.trim())
      if (!first) return []
      return [
        {
          ...first,
          sourceEmail: first.sourceEmail.trim().toLowerCase(),
          targetEmail: first.targetEmail.trim().toLowerCase(),
          wave: first.wave || waveName,
          archiveId: uploadedArchive.archiveId,
        },
      ]
    }
    if (mappingMode === "csv") {
      if (!csvResult || csvResult.globalErrors.length || csvResult.invalidRows) return []
      return csvResult.rows
        .filter((r) => r.valid)
        .map((r) => ({
          sourceEmail: r.sourceEmail,
          targetEmail: r.targetEmail,
          sourcePassword: r.sourcePassword,
          wave: r.wave || waveName,
        }))
    }
    return mappings
      .filter((m) => m.sourceEmail.trim() && m.targetEmail.trim())
      .map((m) => ({
        ...m,
        sourceEmail: m.sourceEmail.trim().toLowerCase(),
        targetEmail: m.targetEmail.trim().toLowerCase(),
        wave: m.wave || waveName,
      }))
  }, [mappingMode, csvResult, mappings, waveName, sourceType, uploadedArchive])

  const existingEmailSet = useMemo(
    () => new Set(existingMailboxes.map((m) => m.primaryEmail.toLowerCase())),
    [existingMailboxes]
  )

  const newAccountsToCreate = useMemo(
    () => effectiveMappings.filter((m) => !existingEmailSet.has(m.targetEmail)).length,
    [effectiveMappings, existingEmailSet]
  )

  const handleLaunchWithMfa = async (stepUpToken: string) => {
    if (!user || !activeOrg?.id) return
    setLaunching(true)
    try {
      const idToken = await user.getIdToken()
      let dateRangeStart: string | null = null
      if (datePreset === "1y") {
        dateRangeStart = new Date(Date.now() - 365 * 86400_000).toISOString()
      } else if (datePreset === "2y") {
        dateRangeStart = new Date(Date.now() - 730 * 86400_000).toISOString()
      } else if (datePreset === "custom" && customStartDate) {
        dateRangeStart = new Date(customStartDate).toISOString()
      }

      const res = await createAndLaunchMigrationBatchAction(
        idToken,
        activeOrg.id,
        {
          name: batchName.trim() || "Mail Migration",
          sourceType,
          waveName,
          sourceConfig: {
            ...(sourceType === "imap"
              ? {
                  host: imapHost,
                  port: Number(imapPort),
                  tlsMode: imapTlsMode,
                  providerPreset: imapPresetId,
                  imapAuthMode,
                  adminEmail: imapAuthMode === "master_user" ? imapMasterUser : undefined,
                }
              : {}),
            ...(sourceType === "google_workspace"
              ? {
                  adminEmail: googleAdminEmail,
                  googleAuthMode,
                }
              : {}),
            ...(sourceType === "microsoft_365"
              ? {
                  tenantId: m365TenantId,
                }
              : {}),
          },
          credentials: {
            ...(imapAuthMode === "master_user" && imapMasterPassword ? { masterPassword: imapMasterPassword } : {}),
            ...(googleAuthMode === "byo_service_account" && serviceAccountJson ? { serviceAccountJson } : {}),
            ...(m365ClientSecret ? { entraClientSecret: m365ClientSecret } : {}),
          },
          options: {
            dateRangeStart,
            dateRangeEnd: null,
            excludeSpam,
            excludeTrash,
            excludeFolders: [],
            autoCreateMailboxes,
            maxConcurrentMailboxes: 5,
          },
          mappings: effectiveMappings,
        },
        stepUpToken
      )

      if (res.success) {
        toast({ title: "Migration launched", description: "Workers are provisioning and syncing mailboxes." })
        router.push(`/migrations/${res.data.batchId}`)
      } else {
        toast({ title: "Launch failed", description: res.error, variant: "destructive" })
      }
    } finally {
      setLaunching(false)
    }
  }

  return (
    <DashboardShell>
      <PageHeader
        title="Guided Mail Migration"
        description="Connect your source, map mailboxes, and launch a zero-downtime migration."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/migrations">
              <ArrowLeft className="w-3.5 h-3.5 mr-1.5" />
              All Migrations
            </Link>
          </Button>
        }
      />

      {!orgLoading && !activeOrg ? (
        <EmptyOrgState
          icon={<Mail className="w-6 h-6 text-muted-foreground" />}
          description="Select or create an organization workspace before starting a mail migration."
        />
      ) : (
        <div className="space-y-6">
          {/* 4-Step Progress Rail */}
          <div className="grid grid-cols-4 gap-2">
            {STEPS.map((s) => {
              const active = step === s.id
              const done = step > s.id
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => s.id < step && setStep(s.id)}
                  className={`flex items-center gap-2 px-3 py-2.5 rounded-lg border text-left transition-colors ${
                    active
                      ? "border-foreground bg-card text-foreground font-semibold"
                      : done
                        ? "border-border bg-muted/50 text-foreground cursor-pointer"
                        : "border-border bg-background text-muted-foreground cursor-default"
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-full text-[11px] flex items-center justify-center shrink-0 ${
                      done
                        ? "bg-emerald-500/15 text-emerald-500"
                        : active
                          ? "bg-foreground text-background"
                          : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {done ? <Check className="w-3 h-3" /> : s.id}
                  </span>
                  <span className="text-xs truncate">{s.label}</span>
                </button>
              )
            })}
          </div>

          {/* STEP 1: Select Source */}
          {step === 1 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">1. Choose Your Source Platform</CardTitle>
                <CardDescription className="text-xs">
                  Select where you are migrating emails from. You can run multiple waves or sources into the same RevletMail account.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                <div className="space-y-2">
                  <Label htmlFor="batch-name">Migration Batch Name</Label>
                  <Input
                    id="batch-name"
                    value={batchName}
                    onChange={(e) => setBatchName(e.target.value)}
                    placeholder="e.g., Google Workspace — HQ Wave 1"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {[
                    {
                      id: "google_workspace" as const,
                      title: "Google Workspace / Gmail",
                      desc: "Passwordless Domain-Wide Delegation for teams, or BYO Service Account JSON. Supports delta sync.",
                      icon: Mail,
                      badge: "Enterprise Ready",
                    },
                    {
                      id: "microsoft_365" as const,
                      title: "Microsoft 365 / Exchange",
                      desc: "App-Only Microsoft Graph API via Entra ID admin consent. Preserves folders & delta links.",
                      icon: Globe,
                      badge: "Enterprise Ready",
                    },
                    {
                      id: "imap" as const,
                      title: "IMAP Mail Server",
                      desc: "Zoho, Fastmail, cPanel, Dovecot, Rackspace, Yahoo, iCloud, or any custom IMAP host.",
                      icon: Server,
                      badge: "Universal",
                    },
                    {
                      id: "archive" as const,
                      title: "Archive Files (.mbox / .eml)",
                      desc: "Import Google Takeout, Thunderbird, or legacy email exports directly.",
                      icon: FolderArchive,
                      badge: "MBOX / EML",
                    },
                  ].map((opt) => {
                    const selected = sourceType === opt.id
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setSourceType(opt.id)
                          setConnVerified(false)
                          setConnMessage(null)
                          setConnHint(null)
                          setUploadedArchive(null)
                          setCsvResult(null)
                          setMappingMode("manual")
                        }}
                        className={`p-4 rounded-xl border text-left transition-all space-y-2 ${
                          selected
                            ? "border-foreground bg-card ring-1 ring-foreground"
                            : "border-border bg-background hover:bg-muted/40"
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <opt.icon className="w-5 h-5 text-foreground" />
                          <Badge variant="outline" className="text-[10px]">
                            {opt.badge}
                          </Badge>
                        </div>
                        <div className="text-sm font-semibold">{opt.title}</div>
                        <p className="text-xs text-muted-foreground leading-relaxed">{opt.desc}</p>
                      </button>
                    )
                  })}
                </div>

                <div className="flex justify-end pt-2">
                  <Button onClick={() => setStep(2)}>
                    Continue to Connection <ArrowRight className="w-4 h-4 ml-1.5" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* STEP 2: Connect & Verify */}
          {step === 2 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">2. Connect &amp; Verify Source</CardTitle>
                <CardDescription className="text-xs">
                  Credentials are encrypted with AES-256-GCM and automatically purged when your migration completes.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                {sourceType === "google_workspace" && (
                  <div className="space-y-4">
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant={googleAuthMode === "revlet_managed_dwd" ? "default" : "outline"}
                        size="sm"
                        onClick={() => setGoogleAuthMode("revlet_managed_dwd")}
                      >
                        Revlet-Managed Client ID (1-Click)
                      </Button>
                      <Button
                        type="button"
                        variant={googleAuthMode === "byo_service_account" ? "default" : "outline"}
                        size="sm"
                        onClick={() => setGoogleAuthMode("byo_service_account")}
                      >
                        BYO Service Account JSON
                      </Button>
                    </div>

                    <div className="p-4 rounded-lg border border-border bg-muted/30 space-y-3 text-xs">
                      <p className="font-semibold text-foreground">
                        Google Workspace Admin Console → Security → API Controls → Domain-wide Delegation
                      </p>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">OAuth Client ID</Label>
                          <div className="flex gap-1.5">
                            <Input
                              readOnly
                              value={managedGoogleClientId || "Configure REVLET_GOOGLE_DWD_CLIENT_ID or use BYO JSON"}
                              className="font-mono text-xs h-8"
                            />
                            {managedGoogleClientId && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-8 px-2.5"
                                onClick={() => copyText(managedGoogleClientId, "Client ID")}
                              >
                                <Copy className="w-3.5 h-3.5" />
                              </Button>
                            )}
                          </div>
                        </div>
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">Required OAuth Scope</Label>
                          <div className="flex gap-1.5">
                            <Input readOnly value={googleScope} className="font-mono text-xs h-8" />
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 px-2.5"
                              onClick={() => copyText(googleScope, "OAuth Scope")}
                            >
                              <Copy className="w-3.5 h-3.5" />
                            </Button>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="google-admin-email">Google Workspace Super Admin Email (for verification)</Label>
                      <Input
                        id="google-admin-email"
                        type="email"
                        value={googleAdminEmail}
                        onChange={(e) => setGoogleAdminEmail(e.target.value)}
                        placeholder="admin@old-domain.com"
                        className="font-mono text-sm"
                      />
                    </div>

                    {googleAuthMode === "byo_service_account" && (
                      <div className="space-y-2">
                        <Label htmlFor="sa-json">Google Cloud Service Account JSON Key</Label>
                        <Textarea
                          id="sa-json"
                          rows={5}
                          value={serviceAccountJson}
                          onChange={(e) => setServiceAccountJson(e.target.value)}
                          placeholder='{"type": "service_account", "project_id": "...", ...}'
                          className="font-mono text-xs"
                        />
                      </div>
                    )}
                  </div>
                )}

                {sourceType === "microsoft_365" && (
                  <div className="space-y-4">
                    <div className="p-4 rounded-lg border border-border bg-muted/30 text-xs space-y-1.5">
                      <p className="font-semibold text-foreground">Microsoft Entra ID App Registration</p>
                      <p className="text-muted-foreground">
                        Grant Application permission <code className="font-mono">Mail.Read</code> with Admin Consent in Entra ID so Revlet can migrate all mailboxes without user passwords.
                      </p>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label htmlFor="m365-tenant">Entra Tenant ID</Label>
                        <Input
                          id="m365-tenant"
                          value={m365TenantId}
                          onChange={(e) => setM365TenantId(e.target.value)}
                          placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                          className="font-mono text-xs"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="m365-secret">App Client Secret</Label>
                        <Input
                          id="m365-secret"
                          type="password"
                          value={m365ClientSecret}
                          onChange={(e) => setM365ClientSecret(e.target.value)}
                          placeholder="Enter client secret"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {sourceType === "imap" && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <Label>Mail Provider Preset</Label>
                        <Select value={imapPresetId} onValueChange={handleSelectPreset}>
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {IMAP_PROVIDER_PRESETS.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                {p.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label>Authentication Mode</Label>
                        <Select
                          value={imapAuthMode}
                          onValueChange={(v) => setImapAuthMode(v as "per_user" | "master_user")}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="per_user">Per-User Passwords / App Passwords</SelectItem>
                            <SelectItem value="master_user">Admin Master User (SASL PLAIN Proxy)</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    <p className="text-xs text-muted-foreground bg-muted/40 p-2.5 rounded-md border border-border">
                      {selectedPreset.hint}
                    </p>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div className="space-y-1.5 md:col-span-2">
                        <Label htmlFor="imap-host">IMAP Hostname</Label>
                        <Input
                          id="imap-host"
                          value={imapHost}
                          onChange={(e) => setImapHost(e.target.value)}
                          placeholder="imap.yourdomain.com"
                          className="font-mono text-sm"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="imap-port">Port &amp; TLS</Label>
                        <Select
                          value={`${imapPort}:${imapTlsMode}`}
                          onValueChange={(v) => {
                            const [p, t] = v.split(":")
                            setImapPort(Number(p))
                            setImapTlsMode(t as "tls" | "starttls")
                          }}
                        >
                          <SelectTrigger id="imap-port">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="993:tls">993 (TLS / SSL)</SelectItem>
                            <SelectItem value="143:starttls">143 (STARTTLS)</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    {imapAuthMode === "master_user" ? (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                        <div className="space-y-1.5">
                          <Label htmlFor="master-user">Master Admin Username</Label>
                          <Input
                            id="master-user"
                            value={imapMasterUser}
                            onChange={(e) => setImapMasterUser(e.target.value)}
                            placeholder="migration-admin@old-domain.com"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="master-pass">Master Admin Password</Label>
                          <Input
                            id="master-pass"
                            type="password"
                            value={imapMasterPassword}
                            onChange={(e) => setImapMasterPassword(e.target.value)}
                            placeholder="••••••••••••"
                          />
                        </div>
                      </div>
                    ) : null}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 border-t border-border">
                      <div className="space-y-1.5">
                        <Label htmlFor="test-user">Test Mailbox Email (Optional)</Label>
                        <Input
                          id="test-user"
                          type="email"
                          value={testUserEmail}
                          onChange={(e) => setTestUserEmail(e.target.value)}
                          placeholder="alice@old-domain.com"
                          className="font-mono text-xs"
                        />
                      </div>
                      {imapAuthMode === "per_user" && (
                        <div className="space-y-1.5">
                          <Label htmlFor="test-pass">Test Mailbox Password</Label>
                          <Input
                            id="test-pass"
                            type="password"
                            value={testUserPassword}
                            onChange={(e) => setTestUserPassword(e.target.value)}
                            placeholder="App password for test"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {sourceType === "archive" && (
                  <div className="space-y-3">
                    <label className="flex flex-col items-center justify-center p-6 border border-dashed border-border rounded-lg cursor-pointer hover:bg-muted/30 transition-colors space-y-2">
                      {archiveUploading ? (
                        <Loader2 className="w-7 h-7 animate-spin text-muted-foreground" />
                      ) : (
                        <FolderArchive className="w-7 h-7 text-muted-foreground" />
                      )}
                      <span className="text-sm font-medium">
                        {uploadedArchive
                          ? `${uploadedArchive.fileName} (${Math.round(uploadedArchive.sizeBytes / 1024)} KB)`
                          : "Select an .mbox or .eml file (up to 50 MB)"}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        Files are validated, encrypted at rest, and bound strictly to your workspace.
                      </span>
                      <input
                        type="file"
                        accept=".mbox,.eml"
                        className="hidden"
                        disabled={archiveUploading}
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file) void handleArchiveFileUpload(file)
                        }}
                      />
                    </label>
                    {connMessage && (
                      <div
                        className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
                          connVerified
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300"
                        }`}
                      >
                        {connVerified ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
                        <span>{connMessage}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* Connection Test Action & Feedback */}
                {sourceType !== "archive" && (
                  <div className="space-y-3 pt-2">
                    <Button type="button" variant="outline" onClick={() => void handleTestConnection()} disabled={testingConn}>
                      {testingConn && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                      Test Connection
                    </Button>
                    {connMessage && (
                      <div
                        className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
                          connVerified
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300"
                        }`}
                      >
                        {connVerified ? (
                          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                        ) : (
                          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                        )}
                        <div className="space-y-1">
                          <p className="font-medium">{connMessage}</p>
                          {connHint && <p className="opacity-90">{connHint}</p>}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 pt-2 flex-wrap">
                  <Button type="button" variant="ghost" onClick={() => setStep(1)}>
                    <ArrowLeft className="w-4 h-4 mr-1.5" /> Back
                  </Button>
                  <div className="flex items-center gap-3">
                    {!canProceedStep2.ok && canProceedStep2.hint && (
                      <span className="text-xs text-muted-foreground">{canProceedStep2.hint}</span>
                    )}
                    <Button type="button" onClick={() => setStep(3)} disabled={!canProceedStep2.ok}>
                      Continue to Mapping <ArrowRight className="w-4 h-4 ml-1.5" />
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* STEP 3: Map Mailboxes & Scope */}
          {step === 3 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">3. Map Mailboxes &amp; Migration Scope</CardTitle>
                <CardDescription className="text-xs">
                  Add mailboxes individually or upload a CSV. Resolve all invalid rows before continuing.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                {sourceType !== "archive" && (
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={mappingMode === "manual" ? "default" : "outline"}
                        onClick={() => setMappingMode("manual")}
                      >
                        Quick List
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={mappingMode === "csv" ? "default" : "outline"}
                        onClick={() => setMappingMode("csv")}
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 mr-1.5" />
                        Bulk CSV (Enterprise)
                      </Button>
                    </div>
                    {mappingMode === "csv" && (
                      <Button type="button" variant="ghost" size="sm" onClick={downloadCsvTemplate}>
                        Download CSV Template
                      </Button>
                    )}
                  </div>
                )}

                {sourceType === "archive" ? (
                  <div className="space-y-3">
                    <div className="p-3 rounded-lg border border-border bg-muted/30 text-xs flex items-center gap-2">
                      <FolderArchive className="w-4 h-4 text-muted-foreground shrink-0" />
                      <span>
                        Archive <strong className="font-mono">{uploadedArchive?.fileName || "selected file"}</strong> will be imported into a single target mailbox below.
                      </span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="archive-source-email" className="text-xs">Original / Source Email</Label>
                        <Input
                          id="archive-source-email"
                          className="font-mono text-xs"
                          placeholder="source@old-domain.com"
                          value={mappings[0]?.sourceEmail || ""}
                          onChange={(e) => {
                            const first = mappings[0] || { sourceEmail: "", targetEmail: "", sourcePassword: "", wave: waveName }
                            setMappings([{ ...first, sourceEmail: e.target.value }])
                          }}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="archive-target-email" className="text-xs">Target RevletMail Mailbox</Label>
                        <Input
                          id="archive-target-email"
                          className="font-mono text-xs"
                          placeholder={`target@${activeDomains[0] || "revlet.me"}`}
                          value={mappings[0]?.targetEmail || ""}
                          onChange={(e) => {
                            const first = mappings[0] || { sourceEmail: "", targetEmail: "", sourcePassword: "", wave: waveName }
                            setMappings([{ ...first, targetEmail: e.target.value }])
                          }}
                        />
                      </div>
                    </div>
                  </div>
                ) : mappingMode === "manual" ? (
                  <div className="space-y-2.5">
                    {mappings.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center">
                        <Input
                          className="md:col-span-4 font-mono text-xs"
                          placeholder="source@old-domain.com"
                          value={row.sourceEmail}
                          onChange={(e) => {
                            const next = [...mappings]
                            next[idx] = { ...next[idx], sourceEmail: e.target.value }
                            setMappings(next)
                          }}
                        />
                        <Input
                          className="md:col-span-4 font-mono text-xs"
                          placeholder={`target@${activeDomains[0] || "revlet.me"}`}
                          value={row.targetEmail}
                          onChange={(e) => {
                            const next = [...mappings]
                            next[idx] = { ...next[idx], targetEmail: e.target.value }
                            setMappings(next)
                          }}
                        />
                        {sourceType === "imap" && imapAuthMode === "per_user" ? (
                          <Input
                            type="password"
                            className="md:col-span-3 text-xs"
                            placeholder="Source password"
                            value={row.sourcePassword || ""}
                            onChange={(e) => {
                              const next = [...mappings]
                              next[idx] = { ...next[idx], sourcePassword: e.target.value }
                              setMappings(next)
                            }}
                          />
                        ) : (
                          <Input
                            className="md:col-span-3 text-xs"
                            placeholder="Wave 1"
                            value={row.wave || "Wave 1"}
                            onChange={(e) => {
                              const next = [...mappings]
                              next[idx] = { ...next[idx], wave: e.target.value }
                              setMappings(next)
                            }}
                          />
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="md:col-span-1"
                          onClick={() => setMappings(mappings.filter((_, i) => i !== idx))}
                          disabled={mappings.length === 1}
                        >
                          <Trash2 className="w-4 h-4 text-muted-foreground" />
                        </Button>
                      </div>
                    ))}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setMappings([...mappings, { sourceEmail: "", targetEmail: "", sourcePassword: "", wave: waveName }])
                      }
                    >
                      <Plus className="w-3.5 h-3.5 mr-1.5" />
                      Add Mailbox
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center gap-3 flex-wrap">
                      <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-muted/40 hover:bg-muted cursor-pointer text-xs font-medium">
                        <Upload className="w-3.5 h-3.5" />
                        Upload CSV File
                        <input
                          type="file"
                          accept=".csv,text/csv"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0]
                            if (!file) return
                            file.text().then((txt) => {
                              skipNextCsvDebounceRef.current = true
                              setCsvText(txt)
                              void handleValidateCsv(txt)
                            })
                          }}
                        />
                      </label>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs"
                        disabled={validatingCsv || !csvText.trim()}
                        onClick={() => void handleValidateCsv(csvText)}
                      >
                        {validatingCsv && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                        Validate CSV
                      </Button>
                      {validatingCsv && <span className="text-xs text-muted-foreground">Validating CSV…</span>}
                    </div>
                    <Textarea
                      rows={5}
                      value={csvText}
                      onChange={(e) => {
                        setCsvText(e.target.value)
                        setCsvResult(null)
                      }}
                      placeholder={"source_email,target_email,source_password,wave\nalice@old.com,alice@new.com,,Wave 1"}
                      className="font-mono text-xs"
                    />
                    {csvResult && (
                      <div className="p-3 rounded-lg border border-border bg-muted/30 text-xs space-y-1.5">
                        <div className="flex items-center gap-3 font-medium">
                          <span>Total: {csvResult.totalRows}</span>
                          <span className="text-emerald-600 dark:text-emerald-400">Valid: {csvResult.validRows}</span>
                          {csvResult.invalidRows > 0 && (
                            <span className="text-red-500">Invalid: {csvResult.invalidRows}</span>
                          )}
                        </div>
                        {csvResult.globalErrors.map((g, i) => (
                          <p key={i} className="text-red-500">
                            {g}
                          </p>
                        ))}
                        {csvResult.rows
                          .filter((r) => !r.valid)
                          .slice(0, 5)
                          .map((r) => (
                            <p key={r.rowNumber} className="text-red-500 font-mono">
                              Row {r.rowNumber}: {r.errors.join(", ")}
                            </p>
                          ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Scope Controls */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-4 border-t border-border">
                  <div className="space-y-1.5">
                    <Label>Date Range</Label>
                    <Select value={datePreset} onValueChange={(v) => setDatePreset(v as any)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Email History (Recommended)</SelectItem>
                        <SelectItem value="2y">Last 2 Years</SelectItem>
                        <SelectItem value="1y">Last 1 Year</SelectItem>
                        <SelectItem value="custom">Custom Start Date</SelectItem>
                      </SelectContent>
                    </Select>
                    {datePreset === "custom" && (
                      <Input
                        type="date"
                        value={customStartDate}
                        onChange={(e) => setCustomStartDate(e.target.value)}
                        className="mt-2"
                      />
                    )}
                  </div>

                  <div className="space-y-3 pt-1">
                    <div className="flex items-center justify-between">
                      <Label className="text-xs font-normal">Skip Spam &amp; Trash folders</Label>
                      <Switch
                        checked={excludeSpam && excludeTrash}
                        onCheckedChange={(v) => {
                          setExcludeSpam(v)
                          setExcludeTrash(v)
                        }}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <Label className="text-xs font-normal">Auto-create missing RevletMail accounts</Label>
                      <Switch checked={autoCreateMailboxes} onCheckedChange={setAutoCreateMailboxes} />
                    </div>
                  </div>
                </div>

                {/* Collapsible Enterprise Options */}
                <div className="border border-border rounded-lg">
                  <button
                    type="button"
                    onClick={() => setShowAdvanced(!showAdvanced)}
                    className="w-full flex items-center justify-between px-4 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                  >
                    <span>Enterprise &amp; Performance Options</span>
                    {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                  {showAdvanced && (
                    <div className="px-4 pb-4 pt-2 border-t border-border">
                      <div className="space-y-1.5 max-w-sm">
                        <Label className="text-xs">Default Wave Label</Label>
                        <Input value={waveName} onChange={(e) => setWaveName(e.target.value)} />
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex justify-between pt-2">
                  <Button type="button" variant="ghost" onClick={() => setStep(2)}>
                    <ArrowLeft className="w-4 h-4 mr-1.5" /> Back
                  </Button>
                  <Button
                    type="button"
                    onClick={() => setStep(4)}
                    disabled={effectiveMappings.length === 0}
                  >
                    Review Preflight <ArrowRight className="w-4 h-4 ml-1.5" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* STEP 4: Preflight & Launch */}
          {step === 4 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">4. Pre-Flight Readiness &amp; Launch</CardTitle>
                <CardDescription className="text-xs">
                  Verify your configuration before starting background migration workers.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                <div className="space-y-2.5">
                  {[
                    {
                      ok: effectiveMappings.length > 0,
                      label: `${effectiveMappings.length} mailbox(es) mapped`,
                      detail:
                        newAccountsToCreate > 0
                          ? autoCreateMailboxes
                            ? `${newAccountsToCreate} missing RevletMail account(s) will be auto-created.`
                            : `${newAccountsToCreate} target mailbox(es) do not exist yet (enable auto-create or create them first).`
                          : "All target mailboxes exist in RevletMail.",
                    },
                    {
                      ok: activeDomains.length > 0,
                      label: "Target domain(s) verified",
                      detail: activeDomains.join(", ") || "No active domain found",
                    },
                    {
                      ok: true,
                      label: "Message imports",
                      detail: "Review the destination folders and message counts before switching delivery.",
                    },
                    {
                      ok: true,
                      label: "MX cutover",
                      detail: "Existing mail delivery is untouched until you switch MX records after historical sync.",
                    },
                  ].map((item, idx) => (
                    <div key={idx} className="flex items-start gap-3 p-3 rounded-lg border border-border bg-muted/20">
                      <CheckCircle2
                        className={`w-4 h-4 shrink-0 mt-0.5 ${item.ok ? "text-emerald-500" : "text-amber-500"}`}
                      />
                      <div className="space-y-0.5">
                        <p className="text-xs font-semibold">{item.label}</p>
                        <p className="text-xs text-muted-foreground">{item.detail}</p>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="flex justify-between pt-2">
                  <Button type="button" variant="ghost" onClick={() => setStep(3)}>
                    <ArrowLeft className="w-4 h-4 mr-1.5" /> Back
                  </Button>
                  <Button
                    type="button"
                    onClick={() => setMfaOpen(true)}
                    disabled={launching || effectiveMappings.length === 0}
                  >
                    {launching ? (
                      <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-4 h-4 mr-1.5" />
                    )}
                    Launch Migration
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      <StepUpMfaDialog
        open={mfaOpen}
        onOpenChange={setMfaOpen}
        actionLabel="Verify your identity to encrypt source credentials and start the migration batch."
        onVerified={(token) => void handleLaunchWithMfa(token)}
      />
    </DashboardShell>
  )
}
