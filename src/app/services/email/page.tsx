"use client"


import { DashboardShell } from "@/components/layout/dashboard-shell"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Mail,
  Plus,
  MoreVertical,
  Search,
  KeyRound,
  UserPen,
  AtSign,
  Ban,
  Trash2,
  RotateCcw,
  Loader2,
  RefreshCw,
  Copy,
  Check,
  X,
  Edit2,
  Users,
  Filter,
  Upload,
  Download,
  AlertTriangle,
  Eye,
  EyeOff,
  ShieldOff,
  Inbox,
  CreditCard,
  Settings2,
  ShieldCheck,
} from "lucide-react"
import { useState, useEffect, useCallback, useMemo, useRef } from "react"
import { usePathname, useSearchParams } from "next/navigation"
import { toast } from "@/hooks/use-toast"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import { emailSlugToTab, emailTabToSlug, resolveEmailSection, SETTINGS_PANELS } from "@/lib/org-routes"
import { cn } from "@/lib/utils"
import dynamic from "next/dynamic"
import { BillingAttribution } from "@/components/services/billing-attribution"
import { PageHeader } from "@/components/layout/page-header"
import { EmptyOrgState } from "@/components/services/empty-org-state"
import { EmailDomainRecords } from "@/components/services/email-domain-records"
import { DnsPostureStrip, MailEndpointsStrip } from "@/components/services/email-settings-strips"

const EmailGovernancePanel = dynamic(
  () => import("@/components/services/email-governance-panel").then((m) => m.EmailGovernancePanel),
  { ssr: false }
)
const EmailBillingPanel = dynamic(
  () => import("@/components/services/email-billing-panel").then((m) => m.EmailBillingPanel),
  { ssr: false }
)
const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)
import {
  getOrganizationSecurityPolicy,
  setOrganizationEnforceMfa,
} from "@/app/actions/email-governance"
import { TablePagination } from "@/components/ui/table-pagination"
import {
  getMailServiceState,
  setMailImapPopPolicy,
  activateMailService,
  deactivateMailService,
  syncMailDnsRecords,
  updateMailCatchAll,
  listMailOrgUnits,
  createMailOrgUnit,
  deleteMailOrgUnit,
  listMailUsers,
  createMailUser,
  updateMailUserAccount,
  resetMailUserPassword,
  resetMailUserMfa,
  manageMailUserAlias,
  toggleMailUserSuspend,
  deleteMailUserAccount,
  recoverMailUserAccount,
  listMailGroups,
  createMailGroup,
  updateMailGroup,
  deleteMailGroup,
  bulkCreateMailUsers,
  type MailRequiredDnsRecord,
  type MailOrgUnit,
  type MailUserRecord,
  type MailGroupRecord,
  type BulkImportUserRow,
} from "@/app/actions/email-service"

function getDaysRemaining(recoverableUntil: string | null): number {
  if (!recoverableUntil) return 14
  const diff = new Date(recoverableUntil).getTime() - Date.now()
  return Math.max(1, Math.ceil(diff / (1000 * 60 * 60 * 24)))
}

const MailApiTools = dynamic(() => import("@/components/services/mail-api-tools").then(m => m.MailApiTools))

const EMAIL_SECTIONS = [
  { value: "users", label: "Users & Alias", icon: Mail },
  { value: "groups", label: "Groups", icon: Users },
  { value: "shared", label: "Shared Inboxes", icon: Inbox },
  { value: "suspended", label: "Paused & Deleted", icon: Ban },
  { value: "governance", label: "Security & Compliance", icon: ShieldCheck },
  { value: "billing", label: "Usage & Subscription", icon: CreditCard },
  { value: "settings", label: "Email Settings", icon: Settings2 },
] as const

export default function EmailServiceAdminPage() {
  const { user, loading: authLoading } = useUser()
  const { orgs, activeOrg: selectedOrg, activeOrgId: selectedOrgId, loading: isLoadingOrgs } = useActiveOrg()

  // Core service state
  const [isLoadingQuota, setIsLoadingQuota] = useState(true)
  const [isLoadingDirectory, setIsLoadingDirectory] = useState(true)
  const [hasLoadedDirectory, setHasLoadedDirectory] = useState(false)
  const [directoryError, setDirectoryError] = useState<string | null>(null)
  const [groupLoadError, setGroupLoadError] = useState<string | null>(null)
  const [credentialStepUp, setCredentialStepUp] = useState<{
    type: "password" | "mfa"
    orgId: string
  } | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const loadRequestSeqRef = useRef(0)
  const [isActivating, setIsActivating] = useState(false)
  const [isDeactivating, setIsDeactivating] = useState(false)
  const [deactivationChallengeOrg, setDeactivationChallengeOrg] = useState<string | null>(null)
  const lifecycleOrgRef = useRef(selectedOrgId)
  lifecycleOrgRef.current = selectedOrgId
  const [setupError, setSetupError] = useState<string | null>(null)
  const [lifecycleAccess, setLifecycleAccess] = useState<{
    orgId: string
    canManage: boolean
    canCreateAccounts: boolean
    releases: { at: number; count: number }[]
    usageMonth: string
    planExpiry: string | null
    assignedTier: "standard" | "pro" | null
    canDeactivate: boolean
  } | null>(null)
  const canCreateAccounts = lifecycleAccess?.orgId === selectedOrgId && lifecycleAccess?.canCreateAccounts
  const canManageMailService = lifecycleAccess?.orgId === selectedOrgId && lifecycleAccess?.canManage
  const canDeactivateMailService = lifecycleAccess?.orgId === selectedOrgId && lifecycleAccess?.canDeactivate
  useEffect(() => {
    setSetupError(null)
    setDirectoryError(null)
    setGroupLoadError(null)
    setPendingSecurityPolicy(null)
    setDeactivationChallengeOrg(null)
    setCredentialStepUp(null)
    setRequiredDnsRecords([])
  }, [selectedOrgId])
  const [isSyncingDns, setIsSyncingDns] = useState(false)

  const [serviceState, setServiceState] = useState<{ orgId: string; active: boolean } | null>(null)
  const isEffectiveServiceActive = serviceState?.orgId === selectedOrgId
    ? serviceState.active
    : Boolean(selectedOrg?.mailServiceActive)

  const [dnsServiceActive, setDnsServiceActive] = useState<boolean>(false)
  const [monthlyOutboundLimit, setMonthlyOutboundLimit] = useState<number>(() => selectedOrg?.mailMonthlyLimit ?? 1000)
  const [dailyOutboundLimit, setDailyOutboundLimit] = useState<number>(() => selectedOrg?.mailDailyLimit ?? 100)
  const [monthlySentCount, setMonthlySentCount] = useState<number>(() => selectedOrg?.mailMonthlySent ?? 0)
  const [dailySentCount, setDailySentCount] = useState<number>(() => selectedOrg?.mailDailySent ?? 0)
  const [catchAllUserId, setCatchAllUserId] = useState<string | null>(() => selectedOrg?.mailCatchAllUserId ?? null)
  const [catchAllEmail, setCatchAllEmail] = useState<string | null>(() => selectedOrg?.mailCatchAllEmail ?? null)
  const [requiredDnsRecords, setRequiredDnsRecords] = useState<MailRequiredDnsRecord[]>([])

  useEffect(() => {
    if (selectedOrg) {
      setDnsServiceActive(false)
      setMonthlyOutboundLimit(selectedOrg.mailMonthlyLimit ?? 1000)
      setDailyOutboundLimit(selectedOrg.mailDailyLimit ?? 100)
      setMonthlySentCount(selectedOrg.mailMonthlySent ?? 0)
      setDailySentCount(selectedOrg.mailDailySent ?? 0)
      setCatchAllUserId(selectedOrg.mailCatchAllUserId ?? null)
      setCatchAllEmail(selectedOrg.mailCatchAllEmail ?? null)
    }
  }, [selectedOrg])

  const coreDnsRecords = useMemo(
    () => requiredDnsRecords.filter((r) => r.required !== false && r.id !== "txt-spf" && r.id !== "txt-dmarc"),
    [requiredDnsRecords]
  )
  const verifiedCoreDnsCount = useMemo(
    () => coreDnsRecords.filter((r) => r.verified).length,
    [coreDnsRecords]
  )
  const areCoreRecordsVerified =
    coreDnsRecords.length > 0 && verifiedCoreDnsCount === coreDnsRecords.length

  // Directory collections
  const [orgUnits, setOrgUnits] = useState<MailOrgUnit[]>([])
  const [users, setUsers] = useState<MailUserRecord[]>([])
  const [groups, setGroups] = useState<MailGroupRecord[]>([])

  const emailPathname = usePathname()
  const emailSearchParams = useSearchParams()
  const pathSection =
    emailPathname.match(/^\/services\/email\/([^/]+)/)?.[1] ||
    emailPathname.match(/^\/orgs\/[^/]+\/email\/([^/]+)/)?.[1]
  const requestedTab = emailSlugToTab(pathSection || emailSearchParams.get("tab"))
  const { section: activeTab, settingsPanel } = resolveEmailSection(requestedTab, emailSearchParams.get("panel"))

  const resolvedActiveTab = activeTab === "governance" && monthlyOutboundLimit < 25000 ? "users" : activeTab
  const activeSectionTitle = EMAIL_SECTIONS.find((s) => s.value === resolvedActiveTab)?.label || "Users & Alias"

  // Legacy query-string navigation can switch sections without changing layouts.
  useEffect(() => {
    if (selectedOrgId && !isLoadingQuota) {
      document.title = (isEffectiveServiceActive ? activeSectionTitle : "Email Setup") + " | Revlet Admin Center"
    }
  }, [activeSectionTitle, isEffectiveServiceActive, selectedOrgId, isLoadingQuota])

  type OrgImapPopDefaults = {
    popStatus: 'disabled' | 'all' | 'from_now';
    popDeleteBehavior: 'keep' | 'mark_read' | 'archive' | 'delete';
    imapEnabled: boolean;
    imapAutoExpunge: boolean;
    imapExpungeAction: 'archive' | 'trash' | 'delete_forever';
    imapFolderSizeLimit: 'unlimited' | 1000 | 2000 | 5000 | 10000;
  };
  const [externalPolicy, setExternalPolicy] = useState<{ orgId: string; enabled: boolean; allowUserOverride: boolean; defaults: OrgImapPopDefaults } | null>(null)
  const [externalChallenge, setExternalChallenge] = useState<{ orgId: string; enabled: boolean; allowUserOverride?: boolean; defaults?: OrgImapPopDefaults } | null>(null)
  const [orgImapPopDefaults, setOrgImapPopDefaults] = useState<OrgImapPopDefaults>({
    popStatus: 'disabled',
    popDeleteBehavior: 'keep',
    imapEnabled: true,
    imapAutoExpunge: true,
    imapExpungeAction: 'archive',
    imapFolderSizeLimit: 'unlimited',
  })
  const [savingExternal, setSavingExternal] = useState(false)
  const [securityPolicy, setSecurityPolicy] = useState<{ orgId: string; enforceMfa: boolean } | null>(null)
  const [isUpdatingEnforceMfa, setIsUpdatingEnforceMfa] = useState(false)
  const [pendingSecurityPolicy, setPendingSecurityPolicy] = useState<{ orgId: string; enforceMfa: boolean } | null>(null)

  useEffect(() => {
    if (!user || !selectedOrgId) return
    let cancelled = false
    user.getIdToken()
      .then((token) => getOrganizationSecurityPolicy(token, selectedOrgId))
      .then((res) => {
        if (!cancelled && res.success && typeof res.enforceMfa === "boolean") {
          setSecurityPolicy({ orgId: selectedOrgId, enforceMfa: res.enforceMfa })
        }
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [user, selectedOrgId])

  const handleToggleEnforceMfa = async (nextVal: boolean, stepUpToken?: string) => {
    if (!user || !selectedOrgId) return
    setIsUpdatingEnforceMfa(true)
    try {
      const idToken = await user.getIdToken()
      const res = await setOrganizationEnforceMfa(idToken, selectedOrgId, nextVal, stepUpToken)
      if (lifecycleOrgRef.current !== selectedOrgId) return
      if (!res.success && typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
        setPendingSecurityPolicy({ orgId: selectedOrgId, enforceMfa: nextVal })
        return
      }
      if (!res.success) {
        toast({ variant: "destructive", title: "Policy update failed", description: res.error })
        return
      }
      setSecurityPolicy({ orgId: selectedOrgId, enforceMfa: Boolean(res.enforceMfa) })
      toast({
        title: res.enforceMfa ? "MFA Enforced" : "MFA Enforcement Disabled",
        description: res.enforceMfa
          ? "All organization users must verify or enroll MFA on sign-in."
          : "MFA is now optional for users who have not enrolled.",
      })
    } finally {
      setIsUpdatingEnforceMfa(false)
    }
  }

  const setActiveTab = (nextTab: string, nextPanel?: string) => {
    if (nextTab === activeTab && !nextPanel) return
    const url = new URL(window.location.href)
    url.pathname = `/services/email/${emailTabToSlug(nextTab)}`
    url.searchParams.delete("tab")
    if (nextPanel && nextPanel !== "domain") url.searchParams.set("panel", nextPanel)
    else url.searchParams.delete("panel")
    window.history.pushState(null, "", url.pathname + url.search + url.hash)
  }
  const [selectedUserOu, setSelectedUserOu] = useState<string>("ALL")
  const [userSearchQuery, setUserSearchQuery] = useState("")
  const [selectedGroupOu, setSelectedGroupOu] = useState<string>("ALL")
  const [groupSearchQuery, setGroupSearchQuery] = useState("")
  const [suspendedSearchQuery, setSuspendedSearchQuery] = useState("")

  // Copy helper state
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Dialog states
  const [isOuModalOpen, setIsOuModalOpen] = useState(false)
  const [newOuName, setNewOuName] = useState("")
  const [newOuDescription, setNewOuDescription] = useState("")
  const [isSavingOu, setIsSavingOu] = useState(false)

  const [isCreateUserOpen, setIsCreateUserOpen] = useState(false)
  const [createUserForm, setCreateUserForm] = useState({
    firstName: "",
    lastName: "",
    emailPrefix: "",
    password: "",
    orgUnitPath: "/",
  })
  const [showCreatePassword, setShowCreatePassword] = useState(false)
  const [createdMailboxHandoff, setCreatedMailboxHandoff] = useState<{
    displayName: string
    email: string
    password: string
  } | null>(null)
  const [showHandoffPassword, setShowHandoffPassword] = useState(true)

  const generateStrongPassword = () => {
    const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    const lower = "abcdefghijkmnopqrstuvwxyz"
    const digits = "23456789"
    const symbols = "!@#$%&*"
    const all = upper + lower + digits + symbols
    const randomIndex = (max: number) => {
      if (typeof window !== "undefined" && window.crypto?.getRandomValues) {
        const limit = Math.floor(0x100000000 / max) * max
        const arr = new Uint32Array(1)
        let value = limit
        while (value >= limit) {
          window.crypto.getRandomValues(arr)
          value = arr[0]
        }
        return value % max
      }
      return Math.floor(Math.random() * max)
    }
    const pick = (pool: string) => pool[randomIndex(pool.length)]
    const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)]
    while (chars.length < 14) chars.push(pick(all))
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomIndex(i + 1)
      ;[chars[i], chars[j]] = [chars[j], chars[i]]
    }
    setCreateUserForm((prev) => ({ ...prev, password: chars.join("") }))
    setShowCreatePassword(true)
  }

  const handleCopyLoginDetails = (handoff: {
    displayName: string
    email: string
    password: string
  }) => {
    const text = [
      `RevletMail Login Details for ${handoff.displayName}`,
      `Webmail: https://mail.revlet.me/login`,
      `Email: ${handoff.email}`,
      `Temporary Password: ${handoff.password}`,
    ].join("\n")
    copyToClipboard(text, "handoff-login-details")
  }
  const [isCreatingUser, setIsCreatingUser] = useState(false)

  const [editingUser, setEditingUser] = useState<MailUserRecord | null>(null)
  const [editUserForm, setEditUserForm] = useState({
    firstName: "",
    lastName: "",
    orgUnitPath: "/",
  })
  const [isUpdatingUser, setIsUpdatingUser] = useState(false)

  const [passwordTargetUser, setPasswordTargetUser] = useState<MailUserRecord | null>(null)
  const [newPasswordValue, setNewPasswordValue] = useState("")
  const [showResetPassword, setShowResetPassword] = useState(false)
  const [copiedResetPassword, setCopiedResetPassword] = useState(false)
  const [isResettingPassword, setIsResettingPassword] = useState(false)
  const [mfaResetTargetUser, setMfaResetTargetUser] = useState<MailUserRecord | null>(null)
  const [isResettingMfa, setIsResettingMfa] = useState(false)

  const [aliasTargetUser, setAliasTargetUser] = useState<MailUserRecord | null>(null)
  const [newAliasPrefix, setNewAliasPrefix] = useState("")
  const [editingAliasOriginal, setEditingAliasOriginal] = useState<string | null>(null)
  const [editingAliasPrefix, setEditingAliasPrefix] = useState("")
  const [isMutatingAlias, setIsMutatingAlias] = useState(false)

  const [deletingUser, setDeletingUser] = useState<MailUserRecord | null>(null)
  const [isDeletingUser, setIsDeletingUser] = useState(false)

  const [isCreateGroupOpen, setIsCreateGroupOpen] = useState(false)
  const [createGroupForm, setCreateGroupForm] = useState({
    name: "",
    emailPrefix: "",
    orgUnitPath: "/",
    memberEmails: [] as string[],
  })
  const [newGroupMemberInput, setNewGroupMemberInput] = useState("")
  const [isCreatingGroup, setIsCreatingGroup] = useState(false)

  const [editingGroup, setEditingGroup] = useState<MailGroupRecord | null>(null)
  const [editGroupForm, setEditGroupForm] = useState({
    name: "",
    orgUnitPath: "/",
  })
  const [isUpdatingGroup, setIsUpdatingGroup] = useState(false)

  const [membersTargetGroup, setMembersTargetGroup] = useState<MailGroupRecord | null>(null)
  const [groupMemberInput, setGroupMemberInput] = useState("")
  const [showGroupMemberSuggestions, setShowGroupMemberSuggestions] = useState(false)
  const [isUpdatingGroupMembers, setIsUpdatingGroupMembers] = useState(false)

  const [deletingGroup, setDeletingGroup] = useState<MailGroupRecord | null>(null)
  const [isDeletingGroup, setIsDeletingGroup] = useState(false)

  const [isUpdatingCatchAll, setIsUpdatingCatchAll] = useState(false)
  const [catchAllSyncStatus, setCatchAllSyncStatus] = useState<'active' | 'pending' | 'failed'>('active')
  const [isDeactivateConfirmOpen, setIsDeactivateConfirmOpen] = useState(false)
  const [mailPurgeScheduledAt, setMailPurgeScheduledAt] = useState<string | null>(null)

  // Bulk Import Users state
  const [isBulkImportOpen, setIsBulkImportOpen] = useState(false)
  const [bulkCsvText, setBulkCsvText] = useState("")
  const [bulkImportErrors, setBulkImportErrors] = useState<string[]>([])
  const [isBulkImporting, setIsBulkImporting] = useState(false)

  useEffect(() => {
    const anyOpen =
      isOuModalOpen ||
      isCreateUserOpen ||
      Boolean(editingUser) ||
      Boolean(passwordTargetUser) ||
      Boolean(mfaResetTargetUser) ||
      Boolean(aliasTargetUser) ||
      Boolean(deletingUser) ||
      Boolean(createdMailboxHandoff) ||
      Boolean(credentialStepUp) ||
      Boolean(deactivationChallengeOrg) ||
      Boolean(pendingSecurityPolicy) ||
      isCreateGroupOpen ||
      Boolean(editingGroup) ||
      Boolean(membersTargetGroup) ||
      Boolean(deletingGroup) ||
      isDeactivateConfirmOpen ||
      isBulkImportOpen
    if (!anyOpen && typeof document !== "undefined") {
      document.body.style.pointerEvents = ""
    }
  }, [
    isOuModalOpen,
    isCreateUserOpen,
    editingUser,
    passwordTargetUser,
    mfaResetTargetUser,
    aliasTargetUser,
    deletingUser,
    createdMailboxHandoff,
    credentialStepUp,
    deactivationChallengeOrg,
    pendingSecurityPolicy,
    isCreateGroupOpen,
    editingGroup,
    membersTargetGroup,
    deletingGroup,
    isDeactivateConfirmOpen,
    isBulkImportOpen,
  ])

  // Reset directory, dialogs, handoff secrets, and DNS state immediately when switching organizations
  useEffect(() => {
    if (!selectedOrgId) return
    loadRequestSeqRef.current += 1
    setUsers([])
    setOrgUnits([])
    setGroups([])
    setRequiredDnsRecords([])
    setMailPurgeScheduledAt(null)
    setSelectedUserOu("ALL")
    setSelectedGroupOu("ALL")
    setUserSearchQuery("")
    setGroupSearchQuery("")
    setSuspendedSearchQuery("")
    setCatchAllSyncStatus("active")
    setIsOuModalOpen(false)
    setIsCreateUserOpen(false)
    setEditingUser(null)
    setPasswordTargetUser(null)
    setMfaResetTargetUser(null)
    setAliasTargetUser(null)
    setDeletingUser(null)
    setCreatedMailboxHandoff(null)
    setCredentialStepUp(null)
    setDeactivationChallengeOrg(null)
    setPendingSecurityPolicy(null)
    setIsCreateGroupOpen(false)
    setEditingGroup(null)
    setMembersTargetGroup(null)
    setDeletingGroup(null)
    setIsDeactivateConfirmOpen(false)
    setIsBulkImportOpen(false)
    setHasLoadedDirectory(false)
    setIsLoadingDirectory(true)
    setIsLoadingQuota(true)
  }, [selectedOrgId])

  const loadAllMailData = useCallback(
    async (silent = false) => {
      if (authLoading || isLoadingOrgs) {
        return
      }
      if (!user || !selectedOrgId) {
        loadRequestSeqRef.current += 1
        setHasLoadedDirectory(false)
        setIsLoadingQuota(false)
        setIsLoadingDirectory(false)
        return
      }
      const requestSeq = ++loadRequestSeqRef.current
      if (!silent) {
        setIsLoadingDirectory(true)
      } else {
        setIsRefreshing(true)
      }

      try {
        const idToken = await user.getIdToken()
        if (loadRequestSeqRef.current !== requestSeq) {
          return
        }

        // Fetch directory collections (Users, OrgUnits, Groups) immediately in parallel
        setDirectoryError(null)
        setGroupLoadError(null)
        const dirPromise = Promise.all([
          listMailOrgUnits(idToken, selectedOrgId),
          listMailUsers(idToken, selectedOrgId),
          listMailGroups(idToken, selectedOrgId),
        ])
          .then(([ousRes, usersRes, groupsRes]) => {
            if (loadRequestSeqRef.current !== requestSeq) {
              return
            }
            const failures: string[] = []
            if (ousRes.success && ousRes.data) {
              setOrgUnits(ousRes.data)
            } else if (!ousRes.success) {
              failures.push(ousRes.error || "Could not load organizational units.")
            }
            if (usersRes.success && usersRes.data) {
              setUsers(usersRes.data)
            } else if (!usersRes.success) {
              failures.push(usersRes.error || "Could not load email accounts.")
            }
            if (groupsRes.success && groupsRes.data) {
              setGroups(groupsRes.data)
            } else if (!groupsRes.success) {
              setGroupLoadError(groupsRes.error || "Could not load groups.")
            }
            setDirectoryError(failures.length > 0 ? failures[0] : null)
            setHasLoadedDirectory(true)
          })
          .catch((err: any) => {
            if (loadRequestSeqRef.current !== requestSeq) {
              return
            }
            console.error("Failed to load mail directory:", err)
            setDirectoryError(err?.message || "Could not load email directory.")
            setGroupLoadError("Could not load groups.")
            setHasLoadedDirectory(true)
          })
          .finally(() => {
            if (loadRequestSeqRef.current === requestSeq) {
              setIsLoadingDirectory(false)
            }
          })

        // Fetch DNS status and quota state in parallel
        const statePromise = getMailServiceState(idToken, selectedOrgId)
          .then((stateRes) => {
            if (loadRequestSeqRef.current !== requestSeq) {
              return
            }
            if (stateRes.success && stateRes.data) {
              const nextDefaults: OrgImapPopDefaults = {
                popStatus: stateRes.data.mailImapPopDefaults?.popStatus || 'disabled',
                popDeleteBehavior: stateRes.data.mailImapPopDefaults?.popDeleteBehavior || 'keep',
                imapEnabled: stateRes.data.mailImapPopDefaults?.imapEnabled !== false,
                imapAutoExpunge: stateRes.data.mailImapPopDefaults?.imapAutoExpunge !== false,
                imapExpungeAction: stateRes.data.mailImapPopDefaults?.imapExpungeAction || 'archive',
                imapFolderSizeLimit: stateRes.data.mailImapPopDefaults?.imapFolderSizeLimit ?? 'unlimited',
              };
              setOrgImapPopDefaults(nextDefaults)
              setExternalPolicy({
                orgId: selectedOrgId,
                enabled: stateRes.data.mailImapPopEnabled,
                allowUserOverride: stateRes.data.mailImapPopAllowUserOverride !== false,
                defaults: nextDefaults,
              })
              setLifecycleAccess({
                orgId: selectedOrgId,
                releases: stateRes.data.releases,
                usageMonth: stateRes.data.usageMonth,
                planExpiry: stateRes.data.planExpiry,
                assignedTier: stateRes.data.assignedTier,
                canManage: stateRes.data.canManageMailService,
                canCreateAccounts: stateRes.data.canCreateMailAccounts,
                canDeactivate: stateRes.data.canDeactivateMailService,
              })
              setServiceState({ orgId: selectedOrgId, active: stateRes.data.mailServiceActive })
              setDnsServiceActive(stateRes.data.dnsServiceActive)
              setMonthlyOutboundLimit(stateRes.data.monthlyOutboundLimit)
              setDailyOutboundLimit(stateRes.data.dailyOutboundLimit)
              setMonthlySentCount(stateRes.data.monthlySentCount)
              setDailySentCount(stateRes.data.dailySentCount)
              setCatchAllUserId(stateRes.data.catchAllUserId)
              setCatchAllEmail(stateRes.data.catchAllEmail)
              setCatchAllSyncStatus(stateRes.data.catchAllSyncStatus)
              setMailPurgeScheduledAt(stateRes.data.mailPurgeScheduledAt || null)
              setRequiredDnsRecords(stateRes.data.requiredDnsRecords)
            } else {
              setLifecycleAccess(null)
              setSetupError(stateRes.error || "Could not load Email Service setup.")
            }
          })
          .catch((err) => {
            if (loadRequestSeqRef.current !== requestSeq) {
              return
            }
            setLifecycleAccess(null)
            setSetupError("Could not load Email Service settings. Try again.")
            console.error("Failed to load mail state:", err)
          })
          .finally(() => {
            if (loadRequestSeqRef.current === requestSeq) {
              setIsLoadingQuota(false)
            }
          })

        await Promise.all([dirPromise, statePromise])
      } catch (err: any) {
        if (loadRequestSeqRef.current === requestSeq) {
          setSetupError("Could not load Email Service settings. Try again.")
          setDirectoryError("Could not load your email directory. Try again.")
          setGroupLoadError("Could not load groups. Try again.")
          setHasLoadedDirectory(true)
          setIsLoadingDirectory(false)
          setIsLoadingQuota(false)
          toast({
            variant: "destructive",
            title: "Failed to load email service",
            description: err.message || "Could not retrieve organization mail configuration.",
          })
        }
      } finally {
        if (loadRequestSeqRef.current === requestSeq) {
          setIsRefreshing(false)
        }
      }
    },
    [user, selectedOrgId, authLoading, isLoadingOrgs]
  )

  const parsedBulkRows = useMemo<BulkImportUserRow[]>(() => {
    const parseCsvLine = (line: string): string[] => {
      const cells: string[] = []
      let current = ""
      let inQuotes = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (inQuotes) {
          if (ch === '"') {
            if (line[i + 1] === '"') {
              current += '"'
              i++
            } else {
              inQuotes = false
            }
          } else {
            current += ch
          }
        } else if (ch === '"') {
          inQuotes = true
        } else if (ch === ",") {
          cells.push(current.trim())
          current = ""
        } else {
          current += ch
        }
      }
      cells.push(current.trim())
      return cells
    }

    const lines = bulkCsvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) return []

    const firstCols = parseCsvLine(lines[0]).map((c) => c.toLowerCase())
    const startIdx = firstCols.some((c) => c.includes("emailprefix")) ? 1 : 0
    const rows: BulkImportUserRow[] = []
    for (let i = startIdx; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i])
      if (cols.length < 4) continue
      rows.push({
        firstName: cols[0] || "",
        lastName: cols[1] || "",
        emailPrefix: (cols[2] || "").replace(/@.*$/, "").toLowerCase(),
        password: cols[3] || "",
        orgUnitPath: cols[4] || "/",
      })
    }
    return rows
  }, [bulkCsvText])

  const handleDownloadCsvTemplate = () => {
    const csvContent = [
      "firstName,lastName,emailPrefix,password,orgUnitPath",
      "Alex,Morgan,alex,TempPass123!,/",
      "Jordan,Lee,jordan,TempPass456!,/",
    ].join("\n")
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = "revlet-email-users-template.csv"
    link.click()
    URL.revokeObjectURL(url)
  }

  const handleExportUsersCsv = () => {
    if (!selectedOrg) return
    const header = "firstName,lastName,primaryEmail,orgUnitPath,aliases,status"
    const escapeCsv = (value: string) => {
      const text = String(value || "")
      const safeText = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text
      return `"${safeText.replace(/"/g, '""')}"`
    }
    const lines = users.map((u) =>
      [
        escapeCsv(u.firstName),
        escapeCsv(u.lastName),
        escapeCsv(u.primaryEmail),
        escapeCsv(u.orgUnitPath),
        escapeCsv((u.aliases || []).join(";")),
        escapeCsv(u.status),
      ].join(",")
    )
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = `${selectedOrg.domain || "organization"}-email-users.csv`
    link.click()
    URL.revokeObjectURL(url)
    toast({
      title: "Users exported",
      description: `Exported ${users.length} email account${users.length === 1 ? "" : "s"} to CSV.`,
    })
  }

  const handleBulkCsvFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      setBulkCsvText(String(reader.result || ""))
      setBulkImportErrors([])
    }
    reader.readAsText(file)
    e.target.value = ""
  }

  const handleBulkImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!user || !selectedOrgId) return
    if (parsedBulkRows.length === 0) {
      toast({
        variant: "destructive",
        title: "No valid rows found",
        description: "Upload or paste CSV rows using the template format with a password column.",
      })
      return
    }
    setIsBulkImporting(true)
    setBulkImportErrors([])
    try {
      const idToken = await user.getIdToken()
      const res = await bulkCreateMailUsers(idToken, selectedOrgId, parsedBulkRows)
      if (!res.success || !res.data) {
        throw new Error(res.error || "Bulk import failed.")
      }
      if (res.data.createdUsers.length > 0) {
        setUsers((prev) =>
          [...prev, ...res.data!.createdUsers].sort((a, b) =>
            a.displayName.localeCompare(b.displayName)
          )
        )
      }
      if (res.data.errors.length > 0) {
        setBulkImportErrors(res.data.errors)
      }
      toast({
        title: "Bulk import completed",
        description: `Created ${res.data.createdCount} account(s)${
          res.data.skippedCount > 0 ? `, skipped ${res.data.skippedCount}` : ""
        }.`,
      })
      if (res.data.errors.length === 0) {
        setIsBulkImportOpen(false)
        setBulkCsvText("")
      }
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Import failed",
        description: err.message || "Could not import email accounts.",
      })
    } finally {
      setIsBulkImporting(false)
    }
  }

  useEffect(() => {
    if (!authLoading && !isLoadingOrgs) {
      loadAllMailData()
    }
  }, [authLoading, isLoadingOrgs, loadAllMailData])

  const copyToClipboard = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      toast({
        variant: "destructive",
        title: "Copy failed",
        description: "Clipboard access was denied. Please select and copy the text manually.",
      })
    }
  }

  // Service activation / deactivation / DNS sync
  const handleActivateService = async () => {
    if (!user || !selectedOrgId || !canManageMailService || isActivating || isSyncingDns) return
    setIsActivating(true)
    setSetupError(null)
    try {
      const res = await activateMailService(await user.getIdToken(), selectedOrgId)
      if (lifecycleOrgRef.current !== selectedOrgId) return
      if (!res.success) throw new Error(res.error)

      setServiceState({ orgId: selectedOrgId, active: true })
      window.dispatchEvent(new Event("revlet-orgs-refresh"))
      toast({
        title: "Email Service activated",
        description: `Mail is active for ${selectedOrg?.domain}.`,
      })
      await loadAllMailData(true)
    } catch (err: any) {
      if (lifecycleOrgRef.current === selectedOrgId) {
        setSetupError(err.message || "Could not activate Email Service.")
      }
    } finally {
      setIsActivating(false)
    }
  }

  const handleDeactivateService = async (stepUpToken?: string) => {
    if (!user || !selectedOrgId || !canDeactivateMailService) return
    setIsDeactivating(true)
    try {
      const idToken = await user.getIdToken()
      const res = await deactivateMailService(idToken, selectedOrgId, stepUpToken)
      if (lifecycleOrgRef.current !== selectedOrgId) return
      if (!res.success && res.error?.includes("MFA_STEP_UP_REQUIRED")) {
        setIsDeactivateConfirmOpen(false)
        setDeactivationChallengeOrg(selectedOrgId)
        return
      }
      if (!res.success) throw new Error(res.error)

      setServiceState({ orgId: selectedOrgId, active: false })
      setIsDeactivateConfirmOpen(false)
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("revlet-orgs-refresh"))
      }
      toast({
        title: "Email Service deactivated",
        description: "Email Service has been paused for this organization.",
      })
      await loadAllMailData(true)
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Deactivation failed",
        description: err.message || "Could not deactivate Email Service.",
      })
    } finally {
      setIsDeactivating(false)
    }
  }

  const handleSyncDnsRecords = async () => {
    if (!user || !selectedOrgId || !canManageMailService || isSyncingDns || isActivating) return
    setIsSyncingDns(true)
    setSetupError(null)
    try {
      const idToken = await user.getIdToken()
      const res = await syncMailDnsRecords(idToken, selectedOrgId)
      if (lifecycleOrgRef.current !== selectedOrgId) return
      if (!res.success) throw new Error(res.error)

      if (!dnsServiceActive) {
        toast({
          title: "DNS verification complete",
          description: `${res.data?.verifiedCount ?? 0} of ${res.data?.totalCount ?? requiredDnsRecords.length} required DNS records verified on ${selectedOrg?.domain}.`,
        })
      } else {
        toast({
          title: "DNS records checked at provider",
          description:
            res.data?.addedCount && res.data.addedCount > 0
              ? `Added ${res.data.addedCount} required record(s). Public DNS may take time to reflect the changes.`
              : `All required DNS records are present on ${selectedOrg?.domain}.`,
        })
      }
      await loadAllMailData(true)
    } catch (err: any) {
      if (lifecycleOrgRef.current !== selectedOrgId) return
      setSetupError(err.message || "Could not check DNS records.")
      toast({
        variant: "destructive",
        title: "DNS sync failed",
        description: err.message || "Could not synchronize DNS records.",
      })
    } finally {
      setIsSyncingDns(false)
    }
  }

  // Catch-all handlers
  const handleCatchAllTargetChange = async (nextUserId: string | null) => {
    if (!user || !selectedOrgId) return
    const targetOrgId = selectedOrgId
    setIsUpdatingCatchAll(true)
    try {
      const idToken = await user.getIdToken()
      const res = await updateMailCatchAll(idToken, targetOrgId, nextUserId)
      if (lifecycleOrgRef.current !== targetOrgId) return
      if (!res.success) throw new Error(res.error)

      setCatchAllUserId(res.data?.catchAllUserId ?? null)
      setCatchAllEmail(res.data?.catchAllEmail ?? null)
      setCatchAllSyncStatus("active")
      toast({
        title: nextUserId ? "Catch-all routing updated" : "Catch-all routing disabled",
        description: nextUserId
          ? `Unmatched mail to @${selectedOrg?.domain} routes to ${res.data?.catchAllEmail}.`
          : `Unmatched mail to @${selectedOrg?.domain} will be rejected.`,
      })
    } catch (err: any) {
      if (lifecycleOrgRef.current !== targetOrgId) return
      setCatchAllSyncStatus('failed')
      toast({
        variant: "destructive",
        title: "Update failed",
        description: err.message || "Could not update catch-all routing.",
      })
    } finally {
      setIsUpdatingCatchAll(false)
    }
  }

  // Organizational unit handlers
  const handleCreateOu = async () => {
    if (!user || !selectedOrgId || !newOuName.trim()) return
    setIsSavingOu(true)
    try {
      const idToken = await user.getIdToken()
      const res = await createMailOrgUnit(idToken, selectedOrgId, {
        name: newOuName,
        description: newOuDescription,
      })
      if (!res.success || !res.data) throw new Error(res.error)

      setOrgUnits((prev) => [...prev, res.data!].sort((a, b) => a.name.localeCompare(b.name)))
      setNewOuName("")
      setNewOuDescription("")
      toast({
        title: "Organizational unit created",
        description: `${res.data.path} is now available.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not create organizational unit",
        description: err.message || "Failed to create organizational unit.",
      })
    } finally {
      setIsSavingOu(false)
    }
  }

  const handleDeleteOu = async (ou: MailOrgUnit) => {
    if (!user || !selectedOrgId) return
    setIsSavingOu(true)
    try {
      const idToken = await user.getIdToken()
      const res = await deleteMailOrgUnit(idToken, selectedOrgId, ou.id)
      if (!res.success) throw new Error(res.error)

      setOrgUnits((prev) => prev.filter((item) => item.id !== ou.id))
      setUsers((prev) =>
        prev.map((u) => (u.orgUnitPath === ou.path ? { ...u, orgUnitPath: "/" } : u))
      )
      setGroups((prev) =>
        prev.map((g) => (g.orgUnitPath === ou.path ? { ...g, orgUnitPath: "/" } : g))
      )
      if (selectedUserOu === ou.path) setSelectedUserOu("ALL")
      if (selectedGroupOu === ou.path) setSelectedGroupOu("ALL")

      toast({
        title: "Organizational unit removed",
        description: `${ou.path} was removed and members were reassigned to /.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Failed to remove organizational unit",
        description: err.message || "Could not delete organizational unit.",
      })
    } finally {
      setIsSavingOu(false)
    }
  }

  // User directory handlers
  const handleCreateUser = async () => {
    if (!user || !selectedOrgId) return
    setIsCreatingUser(true)
    try {
      const submittedPassword = createUserForm.password
      const idToken = await user.getIdToken()
      const res = await createMailUser(idToken, selectedOrgId, createUserForm)
      if (!res.success || !res.data) throw new Error(res.error)

      setUsers((prev) =>
        [...prev, res.data!].sort((a, b) => a.displayName.localeCompare(b.displayName))
      )
      setIsCreateUserOpen(false)
      setShowCreatePassword(false)
      setCreateUserForm({
        firstName: "",
        lastName: "",
        emailPrefix: "",
        password: "",
        orgUnitPath: "/",
      })
      setShowHandoffPassword(true)
      setCreatedMailboxHandoff({
        displayName: res.data.displayName,
        email: res.data.primaryEmail,
        password: submittedPassword,
      })
      toast({
        title: "Email account created",
        description: `${res.data.primaryEmail} is ready for sign-in on Revlet Mail.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not create email account",
        description: err.message || "Failed to create user account.",
      })
    } finally {
      setIsCreatingUser(false)
    }
  }

  const handleUpdateUserAccount = async () => {
    if (!user || !selectedOrgId || !editingUser) return
    setIsUpdatingUser(true)
    try {
      const idToken = await user.getIdToken()
      const res = await updateMailUserAccount(
        idToken,
        selectedOrgId,
        editingUser.id,
        editUserForm
      )
      if (!res.success || !res.data) throw new Error(res.error)

      setUsers((prev) =>
        prev
          .map((u) =>
            u.id === editingUser.id
              ? {
                  ...u,
                  firstName: res.data!.firstName,
                  lastName: res.data!.lastName,
                  displayName: res.data!.displayName,
                  orgUnitPath: res.data!.orgUnitPath,
                  updatedAt: res.data!.updatedAt,
                }
              : u
          )
          .sort((a, b) => a.displayName.localeCompare(b.displayName))
      )
      setEditingUser(null)
      toast({
        title: "Account updated",
        description: "Account name and organizational unit saved.",
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Update failed",
        description: err.message || "Could not update user account.",
      })
    } finally {
      setIsUpdatingUser(false)
    }
  }

  const handleResetUserPassword = async (stepUpToken?: string) => {
    if (!user || !selectedOrgId || !passwordTargetUser) return
    setIsResettingPassword(true)
    try {
      const idToken = await user.getIdToken()
      const res = await resetMailUserPassword(
        idToken,
        selectedOrgId,
        passwordTargetUser.id,
        newPasswordValue,
        stepUpToken
      )
      if (!res.success) {
        if (res.error?.includes("MFA_STEP_UP_REQUIRED")) {
          setCredentialStepUp({ type: "password", orgId: selectedOrgId })
          return
        }
        throw new Error(res.error)
      }

      toast({
        title: "Password reset",
        description: `Sign-in password updated for ${passwordTargetUser.primaryEmail}.`,
      })
      setPasswordTargetUser(null)
      setNewPasswordValue("")
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Password reset failed",
        description: err.message || "Could not reset password.",
      })
    } finally {
      setIsResettingPassword(false)
    }
  }

  const handleResetUserMfa = async (stepUpToken?: string) => {
    if (!user || !selectedOrgId || !mfaResetTargetUser) return
    setIsResettingMfa(true)
    try {
      const idToken = await user.getIdToken()
      const res = await resetMailUserMfa(
        idToken,
        selectedOrgId,
        mfaResetTargetUser.id,
        stepUpToken
      )
      if (!res.success) {
        if (res.error?.includes("MFA_STEP_UP_REQUIRED")) {
          setCredentialStepUp({ type: "mfa", orgId: selectedOrgId })
          return
        }
        throw new Error(res.error)
      }

      toast({
        title: "MFA settings removed",
        description: `All 2-Step Verification factors cleared for ${mfaResetTargetUser.primaryEmail}.`,
      })
      setMfaResetTargetUser(null)
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Failed to remove MFA settings",
        description: err.message || "Could not remove MFA settings.",
      })
    } finally {
      setIsResettingMfa(false)
    }
  }

  const handleAliasAction = async (
    action: "add" | "update" | "remove",
    payload: { aliasPrefix?: string; targetAlias?: string; updatedAliasPrefix?: string }
  ) => {
    if (!user || !selectedOrgId || !aliasTargetUser) return
    setIsMutatingAlias(true)
    try {
      const idToken = await user.getIdToken()
      const res = await manageMailUserAlias(
        idToken,
        selectedOrgId,
        aliasTargetUser.id,
        action,
        payload
      )
      if (!res.success || !res.data) throw new Error(res.error)

      const updatedAliases = res.data.aliases
      setUsers((prev) =>
        prev.map((u) =>
          u.id === aliasTargetUser.id
            ? { ...u, aliases: updatedAliases, updatedAt: res.data!.updatedAt }
            : u
        )
      )
      setAliasTargetUser((prev) => (prev ? { ...prev, aliases: updatedAliases } : null))
      setNewAliasPrefix("")
      setEditingAliasOriginal(null)
      setEditingAliasPrefix("")

      toast({
        title:
          action === "add"
            ? "Email alias added"
            : action === "update"
            ? "Email alias updated"
            : "Email alias removed",
        description: `Updated aliases for ${aliasTargetUser.primaryEmail}.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Alias update failed",
        description: err.message || "Could not update email alias.",
      })
    } finally {
      setIsMutatingAlias(false)
    }
  }

  const handleSuspendOrReactivateUser = async (targetUser: MailUserRecord, suspend: boolean) => {
    if (!user || !selectedOrgId) return
    try {
      const idToken = await user.getIdToken()
      const res = await toggleMailUserSuspend(idToken, selectedOrgId, targetUser.id, suspend)
      if (!res.success || !res.data) throw new Error(res.error)

      setUsers((prev) =>
        prev.map((u) =>
          u.id === targetUser.id
            ? { ...u, status: res.data!.status as MailUserRecord["status"], updatedAt: res.data!.updatedAt }
            : u
        )
      )
      if (suspend && catchAllUserId === targetUser.id) {
        setCatchAllUserId(null)
        setCatchAllEmail(null)
      }

      toast({
        title: suspend ? "Account suspended" : "Account reactivated",
        description: suspend
          ? `${targetUser.primaryEmail} moved to Suspended accounts.`
          : `${targetUser.primaryEmail} is active again.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Status update failed",
        description: err.message || "Could not update account status.",
      })
    }
  }

  const handleConfirmDeleteUser = async () => {
    if (!user || !selectedOrgId || !deletingUser) return
    setIsDeletingUser(true)
    try {
      const idToken = await user.getIdToken()
      const res = await deleteMailUserAccount(idToken, selectedOrgId, deletingUser.id)
      if (!res.success || !res.data) throw new Error(res.error)

      setUsers((prev) =>
        prev.map((u) =>
          u.id === deletingUser.id
            ? {
                ...u,
                status: "deleted",
                deletedAt: res.data!.deletedAt,
                recoverableUntil: res.data!.recoverableUntil,
              }
            : u
        )
      )
      if (catchAllUserId === deletingUser.id) {
        setCatchAllUserId(null)
        setCatchAllEmail(null)
      }

      toast({
        title: "Account scheduled for deletion",
        description: `${deletingUser.primaryEmail} can be recovered within 14 days from Suspended accounts.`,
      })
      setDeletingUser(null)
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Deletion failed",
        description: err.message || "Could not delete email account.",
      })
    } finally {
      setIsDeletingUser(false)
    }
  }

  const handleRecoverDeletedUser = async (targetUser: MailUserRecord) => {
    if (!user || !selectedOrgId) return
    try {
      const idToken = await user.getIdToken()
      const res = await recoverMailUserAccount(idToken, selectedOrgId, targetUser.id)
      if (!res.success || !res.data) throw new Error(res.error)

      setUsers((prev) =>
        prev.map((u) =>
          u.id === targetUser.id
            ? {
                ...u,
                status: "active",
                deletedAt: null,
                recoverableUntil: null,
                updatedAt: res.data!.updatedAt,
              }
            : u
        )
      )

      toast({
        title: "Email account recovered",
        description: `${targetUser.primaryEmail} has been restored to active status.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Recovery failed",
        description: err.message || "Could not recover email account.",
      })
    }
  }

  // Group handlers
  const handleCreateGroup = async () => {
    if (!user || !selectedOrgId) return
    setIsCreatingGroup(true)
    try {
      const idToken = await user.getIdToken()
      const res = await createMailGroup(idToken, selectedOrgId, createGroupForm)
      if (!res.success || !res.data) throw new Error(res.error)

      setGroups((prev) => [...prev, res.data!].sort((a, b) => a.name.localeCompare(b.name)))
      setIsCreateGroupOpen(false)
      setCreateGroupForm({
        name: "",
        emailPrefix: "",
        orgUnitPath: "/",
        memberEmails: [],
      })
      setNewGroupMemberInput("")
      toast({
        title: "Group created",
        description: `${res.data.groupEmail} is now active.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not create group",
        description: err.message || "Failed to create group.",
      })
    } finally {
      setIsCreatingGroup(false)
    }
  }

  const handleUpdateGroupDetails = async () => {
    if (!user || !selectedOrgId || !editingGroup) return
    setIsUpdatingGroup(true)
    try {
      const idToken = await user.getIdToken()
      const res = await updateMailGroup(idToken, selectedOrgId, editingGroup.id, {
        name: editGroupForm.name,
        orgUnitPath: editGroupForm.orgUnitPath,
      })
      if (!res.success || !res.data) throw new Error(res.error)

      setGroups((prev) =>
        prev
          .map((g) =>
            g.id === editingGroup.id
              ? {
                  ...g,
                  name: res.data!.name,
                  orgUnitPath: res.data!.orgUnitPath,
                  updatedAt: res.data!.updatedAt,
                }
              : g
          )
          .sort((a, b) => a.name.localeCompare(b.name))
      )
      setEditingGroup(null)
      toast({
        title: "Group updated",
        description: "Group name and organizational unit saved.",
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Update failed",
        description: err.message || "Could not update group.",
      })
    } finally {
      setIsUpdatingGroup(false)
    }
  }

  const handleUpdateGroupMembersList = async (nextMembers: string[]) => {
    if (!user || !selectedOrgId || !membersTargetGroup) return
    setIsUpdatingGroupMembers(true)
    try {
      const idToken = await user.getIdToken()
      const res = await updateMailGroup(idToken, selectedOrgId, membersTargetGroup.id, {
        memberEmails: nextMembers,
      })
      if (!res.success || !res.data) throw new Error(res.error)

      const updatedList = res.data.memberEmails
      setGroups((prev) =>
        prev.map((g) =>
          g.id === membersTargetGroup.id
            ? { ...g, memberEmails: updatedList, updatedAt: res.data!.updatedAt }
            : g
        )
      )
      setMembersTargetGroup((prev) => (prev ? { ...prev, memberEmails: updatedList } : null))
      setGroupMemberInput("")
      toast({
        title: "Group members updated",
        description: `Updated recipients for ${membersTargetGroup.groupEmail}.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Failed to update group members",
        description: err.message || "Could not update members.",
      })
    } finally {
      setIsUpdatingGroupMembers(false)
    }
  }

  const handleConfirmDeleteGroup = async () => {
    if (!user || !selectedOrgId || !deletingGroup) return
    setIsDeletingGroup(true)
    try {
      const idToken = await user.getIdToken()
      const res = await deleteMailGroup(idToken, selectedOrgId, deletingGroup.id)
      if (!res.success) throw new Error(res.error)

      setGroups((prev) => prev.filter((g) => g.id !== deletingGroup.id))
      toast({
        title: "Group deleted",
        description: `${deletingGroup.groupEmail} was removed.`,
      })
      setDeletingGroup(null)
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Failed to delete group",
        description: err.message || "Could not delete group.",
      })
    } finally {
      setIsDeletingGroup(false)
    }
  }

  // Filtered views
  const activeUsers = useMemo(() => users.filter((u) => u.status === "active"), [users])
  const suspendedUsers = useMemo(() => users.filter((u) => u.status === "suspended"), [users])
  const deletedUsers = useMemo(() => users.filter((u) => u.status === "deleted"), [users])

  const filteredActiveUsers = useMemo(() => {
    return activeUsers.filter((u) => {
      if (selectedUserOu !== "ALL" && u.orgUnitPath !== selectedUserOu) return false
      if (!userSearchQuery.trim()) return true
      const q = userSearchQuery.toLowerCase().trim()
      return (
        u.displayName.toLowerCase().includes(q) ||
        u.primaryEmail.toLowerCase().includes(q) ||
        u.orgUnitPath.toLowerCase().includes(q) ||
        u.aliases.some((a) => a.toLowerCase().includes(q))
      )
    })
  }, [activeUsers, selectedUserOu, userSearchQuery])

  const filteredGroups = useMemo(() => {
    return groups.filter((g) => {
      if (selectedGroupOu !== "ALL" && g.orgUnitPath !== selectedGroupOu) return false
      if (!groupSearchQuery.trim()) return true
      const q = groupSearchQuery.toLowerCase().trim()
      return (
        g.name.toLowerCase().includes(q) ||
        g.groupEmail.toLowerCase().includes(q) ||
        g.orgUnitPath.toLowerCase().includes(q) ||
        g.memberEmails.some((m) => m.toLowerCase().includes(q))
      )
    })
  }, [groups, selectedGroupOu, groupSearchQuery])

  const filteredSuspendedUsers = useMemo(() => {
    if (!suspendedSearchQuery.trim()) return suspendedUsers
    const q = suspendedSearchQuery.toLowerCase().trim()
    return suspendedUsers.filter(
      (u) =>
        u.displayName.toLowerCase().includes(q) ||
        u.primaryEmail.toLowerCase().includes(q) ||
        u.orgUnitPath.toLowerCase().includes(q)
    )
  }, [suspendedUsers, suspendedSearchQuery])

  const filteredDeletedUsers = useMemo(() => {
    if (!suspendedSearchQuery.trim()) return deletedUsers
    const q = suspendedSearchQuery.toLowerCase().trim()
    return deletedUsers.filter(
      (u) =>
        u.displayName.toLowerCase().includes(q) ||
        u.primaryEmail.toLowerCase().includes(q) ||
        u.orgUnitPath.toLowerCase().includes(q)
    )
  }, [deletedUsers, suspendedSearchQuery])

  const allOuOptions = useMemo(() => {
    const paths = new Set<string>(["/"])
    orgUnits.forEach((ou) => paths.add(ou.path))
    return Array.from(paths)
  }, [orgUnits])

  const openCreateAccount = () => {
    setCreateUserForm({
      firstName: "",
      lastName: "",
      emailPrefix: "",
      password: "",
      orgUnitPath: selectedUserOu === "ALL" ? "/" : selectedUserOu,
    })
    setShowCreatePassword(false)
    setIsCreateUserOpen(true)
  }

  const openCreateGroup = () => {
    setCreateGroupForm({
      name: "",
      emailPrefix: "",
      orgUnitPath: selectedGroupOu === "ALL" ? "/" : selectedGroupOu,
      memberEmails: [],
    })
    setNewGroupMemberInput("")
    setIsCreateGroupOpen(true)
  }

  const [usersPage, setUsersPage] = useState(1)
  const [usersPageSize, setUsersPageSize] = useState(25)
  const [groupsPage, setGroupsPage] = useState(1)
  const [groupsPageSize, setGroupsPageSize] = useState(25)
  const [suspendedPage, setSuspendedPage] = useState(1)
  const [suspendedPageSize, setSuspendedPageSize] = useState(25)
  const [deletedPage, setDeletedPage] = useState(1)
  const [deletedPageSize, setDeletedPageSize] = useState(25)

  useEffect(() => {
    setUsersPage(1)
  }, [userSearchQuery, selectedUserOu, selectedOrg?.id])

  useEffect(() => {
    setGroupsPage(1)
  }, [groupSearchQuery, selectedGroupOu, selectedOrg?.id])

  useEffect(() => {
    setSuspendedPage(1)
    setDeletedPage(1)
  }, [suspendedSearchQuery, selectedOrg?.id])

  const paginatedActiveUsers = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(filteredActiveUsers.length / usersPageSize))
    const safePage = Math.min(usersPage, totalPages)
    return filteredActiveUsers.slice((safePage - 1) * usersPageSize, safePage * usersPageSize)
  }, [filteredActiveUsers, usersPage, usersPageSize])

  const paginatedGroups = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(filteredGroups.length / groupsPageSize))
    const safePage = Math.min(groupsPage, totalPages)
    return filteredGroups.slice((safePage - 1) * groupsPageSize, safePage * groupsPageSize)
  }, [filteredGroups, groupsPage, groupsPageSize])

  const paginatedSuspendedUsers = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(filteredSuspendedUsers.length / suspendedPageSize))
    const safePage = Math.min(suspendedPage, totalPages)
    return filteredSuspendedUsers.slice((safePage - 1) * suspendedPageSize, safePage * suspendedPageSize)
  }, [filteredSuspendedUsers, suspendedPage, suspendedPageSize])

  const paginatedDeletedUsers = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(filteredDeletedUsers.length / deletedPageSize))
    const safePage = Math.min(deletedPage, totalPages)
    return filteredDeletedUsers.slice((safePage - 1) * deletedPageSize, safePage * deletedPageSize)
  }, [filteredDeletedUsers, deletedPage, deletedPageSize])

  if (authLoading || (isLoadingOrgs && orgs.length === 0)) {
    return (
      <DashboardShell>
        <div className="space-y-5" aria-busy="true">
          <PageHeader title="Email Setup" description={<span role="status">Loading your workspace…</span>} />
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-52 w-full rounded-xl" />
        </div>
      </DashboardShell>
    )
  }

  if (orgs.length === 0 || !selectedOrg) {
    return (
      <DashboardShell>
        <EmptyOrgState
          icon={<Mail className="w-6 h-6" />}
          title="No Organization Selected"
          description="Register or select an organization on Account Home to configure domain email accounts and routing."
        />
      </DashboardShell>
    )
  }

  const missingDnsRecords = coreDnsRecords.filter((r) => !r.verified)
  const purgeDateLabel = mailPurgeScheduledAt
    ? new Date(mailPurgeScheduledAt).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : null

  const setupBusy = isLoadingQuota || isSyncingDns || isActivating || isRefreshing
  const hasDomainRecords = coreDnsRecords.length > 0
  const domainStatus = isLoadingQuota
    ? "Checking domain…"
    : !lifecycleAccess || lifecycleAccess.orgId !== selectedOrgId
      ? "Domain status unavailable"
      : areCoreRecordsVerified
        ? "Domain verified"
        : hasDomainRecords
          ? "Domain needs attention"
          : "Domain setup needed"

  if (!isEffectiveServiceActive) {
    const setupTitle = areCoreRecordsVerified
      ? "Turn On Email"
      : dnsServiceActive
        ? "Connect Your Domain"
        : hasDomainRecords
          ? "Add DNS Records at Your Domain Provider"
          : "Prepare Your Domain Records"

    const requiredPct = coreDnsRecords.length > 0
      ? Math.round((verifiedCoreDnsCount / coreDnsRecords.length) * 100)
      : 0

    return (
      <DashboardShell>
        <div className="space-y-5">
          <PageHeader title="Email Setup" description={<span className="break-all text-sm">{selectedOrg.domain}</span>} />

          {purgeDateLabel && (
            <div role="status" className="flex gap-3 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 text-sm text-amber-950 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-semibold">Email is paused. Deletion is scheduled for {purgeDateLabel}.</p>
                <p>Turn email back on before that date to keep your mailboxes and messages.</p>
              </div>
            </div>
          )}

          <section aria-labelledby="mail-setup-heading" aria-busy={setupBusy} className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="bg-primary p-5 text-primary-foreground dark:bg-muted dark:text-foreground sm:p-8">
              <h2 id="mail-setup-heading" className="text-xl font-semibold tracking-tight sm:text-2xl">Set Up Email for Your Domain</h2>
              <p className="mt-2 max-w-xl text-sm leading-relaxed opacity-85">
                Connect <span className="break-all font-medium">{selectedOrg.domain}</span> to RevletMail so your team can send and receive email at their work addresses.
              </p>
            </div>
            <ol aria-label="Setup Progress" className="grid gap-px border-b border-border bg-muted text-sm sm:grid-cols-3">
              {["Connect Your Domain", "Turn On Email", "Create Email Accounts"].map((step, index) => {
                const isCurrent = index === (areCoreRecordsVerified ? 1 : 0)
                const isDone = index === 0 && areCoreRecordsVerified
                return (
                  <li key={step} aria-current={isCurrent ? "step" : undefined} className="flex items-center gap-2.5 bg-background px-5 py-3.5 text-muted-foreground aria-[current=step]:bg-card aria-[current=step]:font-semibold aria-[current=step]:text-foreground">
                    <span className="grid size-6 shrink-0 place-items-center rounded-full border border-border bg-card text-xs tabular-nums">
                      {isDone ? (
                        <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-label="Complete" />
                      ) : isCurrent && setupBusy ? (
                        <Loader2 className="size-3.5 animate-spin text-foreground" aria-hidden="true" />
                      ) : (
                        index + 1
                      )}
                    </span>
                    {step}
                  </li>
                )
              })}
            </ol>
            <div className="space-y-5 p-5 sm:p-8">
              <div className="space-y-2">
                <h3 className="text-base font-semibold text-foreground">{setupTitle}</h3>
                <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
                  {areCoreRecordsVerified
                    ? "All required DNS records are verified. Turn on email to start creating accounts for your team."
                    : hasDomainRecords
                      ? "Open the DNS settings at your domain provider, add each required record shown below, and then click Check My Records."
                      : "Revlet Admin Center will prepare the DNS records you need to publish at your domain provider."}
                </p>
              </div>
              {hasDomainRecords && (
                <div className="rounded-lg border border-border bg-background/70 p-3.5 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-foreground">
                      {areCoreRecordsVerified ? "Domain DNS Verified" : "Required DNS Verification"}
                    </span>
                    <span className="font-mono font-semibold tabular-nums text-foreground">
                      {verifiedCoreDnsCount} / {coreDnsRecords.length} Verified
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-all duration-300",
                        areCoreRecordsVerified ? "bg-emerald-600" : "bg-primary"
                      )}
                      style={{ width: `${requiredPct}%` }}
                    />
                  </div>
                  {!areCoreRecordsVerified && (
                    <p role="status" className="text-xs text-muted-foreground">
                      DNS updates usually propagate within a few minutes. Click Check My Records once published.
                    </p>
                  )}
                </div>
              )}
              {setupError && <p role="alert" className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-3 text-sm text-red-900 dark:text-red-300">{setupError}</p>}
              {!isLoadingQuota && lifecycleAccess?.orgId === selectedOrgId && !canManageMailService && (
                <p className="text-sm text-muted-foreground">Ask an email administrator for this workspace to finish setup.</p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button onClick={areCoreRecordsVerified ? handleActivateService : handleSyncDnsRecords} disabled={!canManageMailService || setupBusy} className="min-h-control-lg w-full bg-primary text-primary-foreground hover:bg-primary/90 sm:w-auto">
                  {setupBusy && <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                  {isActivating ? "Turning On Email…" : isSyncingDns ? "Checking Domain…" : isLoadingQuota
                    ? "Loading Setup…" : areCoreRecordsVerified ? "Turn On Email" : hasDomainRecords ? "Check My Records" : "Prepare Records"}
                </Button>
                {!isLoadingQuota && !lifecycleAccess && (
                  <Button variant="outline" className="min-h-control-lg" onClick={() => loadAllMailData(true)} disabled={setupBusy}>Try Again</Button>
                )}
              </div>
              <EmailDomainRecords key={selectedOrgId} records={coreDnsRecords} domain={selectedOrg.domain} defaultOpen={!dnsServiceActive && !areCoreRecordsVerified} />
            </div>
          </section>
        </div>
      </DashboardShell>
    )
  }

  return (
    <DashboardShell>
      <div className="min-w-0 w-full space-y-6">
        <PageHeader
          title={activeSectionTitle}
          description={<span className="break-all text-sm">{selectedOrg.domain}</span>}
          actions={resolvedActiveTab === "billing" ? <BillingAttribution /> : undefined}
        />

        {activeTab !== "settings" && (missingDnsRecords.length > 0 || setupError) && !isLoadingQuota && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-sm text-amber-950 dark:text-amber-300">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <p>{setupError ? "We couldn’t check your email settings." : "Your domain needs attention. Sending or receiving email may be affected."}</p>
            </div>
            <Button variant="outline" className="min-h-control-lg bg-card" onClick={() => setActiveTab("settings")}>Review settings</Button>
          </div>
        )}

        <Tabs value={resolvedActiveTab} onValueChange={setActiveTab} activationMode="manual" className="space-y-4">
          {/* =====================================================================
              TAB 1: USERS DIRECTORY
          ===================================================================== */}
          <TabsContent value="users" className="mt-0">
            <section className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex flex-col gap-4 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold tracking-tight text-foreground">Users &amp; Alias</h2>
                    <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                      {activeUsers.length}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">Give each person their own address and inbox.</p>
                </div>
                {canCreateAccounts && (
                  <Button size="sm" className="h-9 w-full sm:w-auto shrink-0" onClick={openCreateAccount}>
                    <Plus className="mr-1.5 size-4" aria-hidden="true" /> Add Email Account
                  </Button>
                )}
              </div>
              <div className="flex flex-col gap-3 border-b border-border bg-muted/30 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  <div className="relative flex-1 sm:max-w-xs">
                    <Search
                      className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2"
                      strokeWidth={1.5}
                    />
                    <Input
                      value={userSearchQuery}
                      onChange={(e) => setUserSearchQuery(e.target.value)}
                      aria-label="Search email accounts"
                      placeholder="Search accounts..."
                      className="h-9 pl-9 border-border bg-card rounded-lg text-xs"
                    />
                  </div>

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        className={cn(
                          "h-9 px-3 text-xs font-medium rounded-lg shrink-0 gap-1.5",
                          selectedUserOu !== "ALL"
                            ? "border-foreground/40 bg-card text-foreground"
                            : "border-border bg-card text-muted-foreground hover:text-foreground"
                        )}
                        aria-label="Filter accounts by Organizational Unit"
                      >
                        <Filter className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span className="hidden sm:inline">
                          {selectedUserOu === "ALL" ? "Organizational Unit" : selectedUserOu === "/" ? (selectedOrg?.name || "Organization") : selectedUserOu.slice(1)}
                        </span>
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-56 bg-card border border-border shadow-md rounded-xl p-1">
                      <DropdownMenuItem
                        onSelect={() => setSelectedUserOu("ALL")}
                        className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground"
                      >
                        <Check className={cn("w-3.5 h-3.5", selectedUserOu === "ALL" ? "opacity-100" : "opacity-0")} />
                        <span className="flex-1">All Organizational Units</span>
                        <span className="font-mono text-[11px] opacity-70">{activeUsers.length}</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      {allOuOptions.map((ouPath) => {
                        const count = activeUsers.filter((u) => u.orgUnitPath === ouPath).length
                        return (
                          <DropdownMenuItem
                            key={ouPath}
                            onSelect={() => setSelectedUserOu(ouPath)}
                            className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground"
                          >
                            <Check className={cn("w-3.5 h-3.5", selectedUserOu === ouPath ? "opacity-100" : "opacity-0")} />
                            <span className="font-mono flex-1 truncate">{ouPath === "/" ? (selectedOrg?.name || "Organization") : ouPath.slice(1)}</span>
                            <span className="font-mono text-[11px] opacity-70">{count}</span>
                          </DropdownMenuItem>
                        )
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  {selectedUserOu !== "ALL" && (
                    <button
                      type="button"
                      onClick={() => setSelectedUserOu("ALL")}
                      className="inline-flex items-center gap-1 text-[11px] font-mono bg-muted hover:bg-muted text-foreground px-2 py-1 rounded-md shrink-0"
                      title="Clear filter"
                    >
                      <span>{selectedUserOu === "/" ? (selectedOrg?.name || "Organization") : selectedUserOu.slice(1)}</span>
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  {canCreateAccounts && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setBulkImportErrors([])
                        setIsBulkImportOpen(true)
                      }}
                      className="h-9 px-3 text-xs font-medium border-border bg-card hover:bg-muted text-foreground rounded-lg shrink-0"
                    >
                      <Upload className="w-3.5 h-3.5 mr-1.5 text-muted-foreground" strokeWidth={1.5} />
                      Import
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleExportUsersCsv}
                    disabled={users.length === 0}
                    className="h-9 px-3 text-xs font-medium border-border bg-card hover:bg-muted text-foreground rounded-lg shrink-0"
                  >
                    <Download className="w-3.5 h-3.5 mr-1.5 text-muted-foreground" strokeWidth={1.5} />
                    Export
                  </Button>
                </div>
              </div>

              {/* Users table */}
              {directoryError && (
                <div className="mx-6 my-4 rounded-lg border border-red-200 dark:border-red-800 bg-red-50/70 dark:bg-red-950/40 px-4 py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 text-sm text-red-800 dark:text-red-300">
                    <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" strokeWidth={1.75} />
                    <span>{directoryError}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-control-sm border-red-200 dark:border-red-800 bg-card text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 shrink-0"
                    onClick={() => loadAllMailData(false)}
                  >
                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.75} />
                    Retry
                  </Button>
                </div>
              )}
              {isLoadingDirectory || !hasLoadedDirectory ? (
                <Table>
                  <TableHeader>
                    <TableRow className="bg-card hover:bg-card border-b border-border/80">
                      <TableHead className="text-xs font-medium py-3 pl-6 text-muted-foreground">
                        Account Name
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Primary Address
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Aliases
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Organizational Unit
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-right pr-6 text-muted-foreground">
                        Actions
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[1, 2, 3, 4, 5].map((idx) => (
                      <TableRow key={idx} className="border-b border-border last:border-0">
                        <TableCell className="pl-6 py-3.5">
                          <div className="flex items-center gap-3">
                            <Skeleton className="h-8 w-8 rounded-full" />
                            <div className="space-y-1">
                              <Skeleton className="h-4 w-28" />
                              <Skeleton className="h-3 w-40" />
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="py-3.5">
                          <Skeleton className="h-4 w-36" />
                        </TableCell>
                        <TableCell className="py-3.5">
                          <Skeleton className="h-5 w-16 rounded-full" />
                        </TableCell>
                        <TableCell className="py-3.5">
                          <Skeleton className="h-4 w-24" />
                        </TableCell>
                        <TableCell className="text-right pr-6 py-3.5">
                          <Skeleton className="h-8 w-8 rounded-md ml-auto" />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : filteredActiveUsers.length === 0 ? (
                <div className="py-16 px-4 text-center space-y-2">
                  <p className="text-sm font-medium text-foreground">
                    {activeUsers.length === 0
                      ? "No email accounts yet"
                      : "No matching accounts"}
                  </p>
                  <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                    {activeUsers.length === 0
                      ? `Accounts created here can sign in to RevletMail with an @${selectedOrg.domain} address.`
                      : "Try another search or clear the organizational unit filter."}
                  </p>
                  {activeUsers.length === 0 && canCreateAccounts && !directoryError && (
                    <div className="pt-2">
                      <Button
                        size="sm"
                        onClick={openCreateAccount}
                        className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium min-h-control-lg px-4 rounded-lg"
                      >
                        <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                        Add email account
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {/* Desktop Table View */}
                  <div className="hidden md:block">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-card hover:bg-card border-b border-border/80">
                          <TableHead className="text-xs font-medium py-3 pl-6 text-muted-foreground">
                            Account Name
                          </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Primary Address
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Aliases
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Organizational Unit
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-right pr-6 text-muted-foreground">
                        Actions
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {paginatedActiveUsers.map((u) => (
                      <TableRow
                        key={u.id}
                        className="border-b border-border last:border-0 hover:bg-background/70 transition-colors"
                      >
                        <TableCell className="pl-6 py-3.5">
                          <span className="text-xs font-medium text-foreground">
                            {u.displayName}
                          </span>
                        </TableCell>

                        <TableCell className="py-3.5">
                          <span className="text-xs font-mono text-foreground">
                            {u.primaryEmail}
                          </span>
                        </TableCell>

                        <TableCell className="py-3.5">
                          {(u.aliases || []).length === 0 ? (
                            <button
                              type="button"
                              onClick={() => {
                                setAliasTargetUser(u)
                                setNewAliasPrefix("")
                                setEditingAliasOriginal(null)
                                setEditingAliasPrefix("")
                              }}
                              className="text-xs text-muted-foreground hover:text-muted-foreground transition-colors cursor-pointer"
                            >
                              0 Aliases
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setAliasTargetUser(u)
                                setNewAliasPrefix("")
                                setEditingAliasOriginal(null)
                                setEditingAliasPrefix("")
                              }}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium bg-muted hover:bg-muted/80 text-foreground transition-colors cursor-pointer"
                            >
                              <span className="font-mono tabular-nums font-semibold">{(u.aliases || []).length}</span>
                              <span>{(u.aliases || []).length === 1 ? "Alias" : "Aliases"}</span>
                            </button>
                          )}
                        </TableCell>

                        <TableCell className="py-3.5">
                          <span className="text-xs font-mono text-muted-foreground">
                            {u.orgUnitPath}
                          </span>
                        </TableCell>

                        <TableCell className="text-right pr-6 py-3.5">
                          {canManageMailService && <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Email item actions"
                                className="h-control-sm w-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                              >
                                <MoreVertical className="w-4 h-4" strokeWidth={1.5} />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="w-52 bg-card border border-border shadow-md rounded-xl p-1"
                            >
                              <DropdownMenuItem
                                onSelect={() => {
                                  setEditingUser(u)
                                  setEditUserForm({
                                    firstName: u.firstName,
                                    lastName: u.lastName,
                                    orgUnitPath: u.orgUnitPath || "/",
                                  })
                                }}
                                className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                              >
                                <UserPen className="w-4 h-4" strokeWidth={1.5} />
                                <span>Update Account Name</span>
                              </DropdownMenuItem>

                              <DropdownMenuItem
                                onSelect={() => {
                                  setPasswordTargetUser(u)
                                  setNewPasswordValue("")
                                }}
                                className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                              >
                                <KeyRound className="w-4 h-4" strokeWidth={1.5} />
                                <span>Reset Password</span>
                              </DropdownMenuItem>

                              <DropdownMenuItem
                                onSelect={() => setMfaResetTargetUser(u)}
                                className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-rose-600 focus:text-white data-[highlighted]:bg-rose-600 data-[highlighted]:text-white [&>svg]:text-muted-foreground [&>svg]:focus:text-white [&>svg]:data-[highlighted]:text-white"
                              >
                                <ShieldOff className="w-4 h-4" strokeWidth={1.5} />
                                <span>Remove MFA Settings</span>
                              </DropdownMenuItem>

                              <DropdownMenuItem
                                onSelect={() => {
                                  setAliasTargetUser(u)
                                  setNewAliasPrefix("")
                                  setEditingAliasOriginal(null)
                                  setEditingAliasPrefix("")
                                }}
                                className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                              >
                                <AtSign className="w-4 h-4" strokeWidth={1.5} />
                                <span className="flex-1">Manage Email Aliases</span>
                                <span className="font-mono text-muted-foreground group-focus:text-primary-foreground/80 group-data-[highlighted]:text-primary-foreground/80 tabular-nums">
                                  {u.aliases.length}
                                </span>
                              </DropdownMenuItem>

                              <DropdownMenuSeparator />

                              <DropdownMenuItem
                                onSelect={() => handleSuspendOrReactivateUser(u, true)}
                                className="group gap-2 py-2 text-xs text-amber-700 dark:text-amber-300 focus:bg-amber-500/15 focus:text-amber-700 dark:focus:text-amber-300 data-[highlighted]:bg-amber-500/15 data-[highlighted]:text-amber-700 dark:data-[highlighted]:text-amber-300 cursor-pointer rounded-md"
                              >
                                <Ban className="w-4 h-4" strokeWidth={1.5} />
                                <span>Suspend Account</span>
                              </DropdownMenuItem>

                              <DropdownMenuItem
                                onSelect={() => setDeletingUser(u)}
                                className="group gap-2 py-2 text-xs text-destructive focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground cursor-pointer rounded-md"
                              >
                                <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                                <span>Delete Email Account</span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                  </div>

                  {/* Mobile Card View */}
                  <div className="md:hidden divide-y divide-border">
                    {paginatedActiveUsers.map((u) => (
                      <div key={u.id} className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-semibold text-foreground truncate">
                              {u.displayName}
                            </div>
                            <div className="text-xs font-mono text-muted-foreground truncate mt-0.5">
                              {u.primaryEmail}
                            </div>
                          </div>
                          <span className="text-[11px] font-mono text-muted-foreground bg-muted px-2 py-0.5 rounded shrink-0">
                            {u.orgUnitPath}
                          </span>
                        </div>
                        {canManageMailService && (
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setAliasTargetUser(u)
                                setNewAliasPrefix("")
                                setEditingAliasOriginal(null)
                                setEditingAliasPrefix("")
                              }}
                              className="h-control-sm px-2.5 font-medium border-border text-foreground rounded-lg"
                            >
                              <AtSign className="w-3.5 h-3.5 mr-1 text-muted-foreground" strokeWidth={1.5} />
                              Aliases ({(u.aliases || []).length})
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setPasswordTargetUser(u)
                                setNewPasswordValue("")
                              }}
                              className="h-control-sm px-2.5 font-medium border-border text-foreground rounded-lg"
                            >
                              <KeyRound className="w-3.5 h-3.5 mr-1 text-muted-foreground" strokeWidth={1.5} />
                              Reset Password
                            </Button>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="outline"
                                  size="icon"
                                  aria-label="More account actions"
                                  className="h-control-sm w-8 ml-auto border-border text-muted-foreground rounded-lg"
                                >
                                  <MoreVertical className="w-4 h-4" strokeWidth={1.5} />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent
                                align="end"
                                className="w-52 bg-card border border-border shadow-md rounded-xl p-1"
                              >
                                <DropdownMenuItem
                                  onSelect={() => {
                                    setEditingUser(u)
                                    setEditUserForm({
                                      firstName: u.firstName,
                                      lastName: u.lastName,
                                      orgUnitPath: u.orgUnitPath || "/",
                                    })
                                  }}
                                  className="gap-2 py-2 text-xs cursor-pointer rounded-md"
                                >
                                  <UserPen className="w-4 h-4 text-muted-foreground" strokeWidth={1.5} />
                                  <span>Update Account Name</span>
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() => setMfaResetTargetUser(u)}
                                  className="gap-2 py-2 text-xs cursor-pointer rounded-md"
                                >
                                  <ShieldOff className="w-4 h-4 text-muted-foreground" strokeWidth={1.5} />
                                  <span>Remove MFA Settings</span>
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  onSelect={() => handleSuspendOrReactivateUser(u, true)}
                                  className="gap-2 py-2 text-xs text-amber-700 dark:text-amber-300 cursor-pointer rounded-md"
                                >
                                  <Ban className="w-4 h-4" strokeWidth={1.5} />
                                  <span>Suspend Account</span>
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() => setDeletingUser(u)}
                                  className="gap-2 py-2 text-xs text-destructive cursor-pointer rounded-md"
                                >
                                  <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                                  <span>Delete Email Account</span>
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
              <TablePagination
                totalItems={filteredActiveUsers.length}
                currentPage={usersPage}
                pageSize={usersPageSize}
                onPageChange={setUsersPage}
                onPageSizeChange={setUsersPageSize}
                itemLabel="users"
              />
            </section>
          </TabsContent>

          {/* =====================================================================
              TAB 2: GROUPS (Same Styling & Approach as Users Directory Tab)
          ===================================================================== */}
          <TabsContent value="groups" className="mt-0">
            <section className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex flex-col gap-4 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold tracking-tight text-foreground">Groups</h2>
                    <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                      {groups.length}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">Messages to a group address go to each member’s own inbox.</p>
                </div>
                {canManageMailService && (
                  <Button size="sm" className="h-9 w-full sm:w-auto shrink-0" onClick={openCreateGroup}>
                    <Plus className="mr-1.5 size-4" aria-hidden="true" /> Create Group
                  </Button>
                )}
              </div>
              <div className="flex flex-col gap-3 border-b border-border bg-muted/30 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                <Select value={selectedGroupOu} onValueChange={setSelectedGroupOu}>
                  <SelectTrigger aria-label="Filter groups by Organizational Unit" className="h-9 w-full sm:w-52 bg-card text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">All Organizational Units</SelectItem>
                    {allOuOptions.map((path) => (
                      <SelectItem key={path} value={path}>{path === "/" ? (selectedOrg?.name || "Organization") : path.slice(1)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <div className="relative w-full sm:w-64">
                  <Search
                    className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2"
                    strokeWidth={1.5}
                  />
                  <Input
                    value={groupSearchQuery}
                    onChange={(e) => setGroupSearchQuery(e.target.value)}
                    aria-label="Search groups"
                    placeholder="Search groups..."
                    className="h-9 pl-9 border-border bg-card rounded-lg text-xs"
                  />
                </div>
              </div>

              {isLoadingDirectory || !hasLoadedDirectory ? (
                <div className="space-y-3 p-5" aria-busy="true" aria-label="Loading groups">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : groupLoadError ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-3 p-5 text-sm text-red-800 dark:text-red-300">
                  <p>{groupLoadError}</p>
                  <Button variant="outline" onClick={() => loadAllMailData(false)}>Try again</Button>
                </div>
              ) : filteredGroups.length === 0 ? (
                <div className="py-16 px-4 text-center space-y-2">
                  <p className="text-sm font-medium text-foreground">
                    {groups.length === 0 ? "No groups yet" : "No matching groups"}
                  </p>
                  <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                    {groups.length === 0
                      ? `Create shared addresses on @${selectedOrg.domain} that deliver incoming messages to multiple members`
                      : "Try another search or clear the Organizational Unit filter."}
                  </p>
                  {groups.length === 0 && canManageMailService && (
                    <div className="pt-2">
                      <Button
                        size="sm"
                        onClick={openCreateGroup}
                        className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium min-h-control-lg px-4 rounded-lg"
                      >
                        <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                        Create Group
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {/* Desktop Groups Table */}
                  <div className="hidden md:block">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-card hover:bg-card border-b border-border/80">
                          <TableHead className="text-xs font-medium py-3 pl-6 text-muted-foreground">
                            Group Name
                          </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Group Address
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Members
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                        Organizational Unit
                      </TableHead>
                      <TableHead className="text-xs font-medium py-3 text-right pr-6 text-muted-foreground">
                        Actions
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {paginatedGroups.map((g) => (
                      <TableRow
                        key={g.id}
                        className="border-b border-border last:border-0 hover:bg-background/70 transition-colors"
                      >
                        <TableCell className="pl-6 py-3.5">
                          <span className="text-xs font-medium text-foreground">{g.name}</span>
                        </TableCell>

                        <TableCell className="py-3.5">
                          <span className="text-xs font-mono text-foreground">
                            {g.groupEmail}
                          </span>
                        </TableCell>

                        <TableCell className="py-3.5">
                          <button
                            type="button"
                            onClick={() => {
                              setMembersTargetGroup(g)
                              setGroupMemberInput("")
                            }}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium bg-muted hover:bg-muted/80 text-foreground transition-colors cursor-pointer"
                          >
                            <span className="font-mono tabular-nums font-semibold">{g.memberEmails.length}</span>
                            <span>{g.memberEmails.length === 1 ? "Member" : "Members"}</span>
                            {g.routingStatus === 'pending' && <span className="ml-1 text-amber-800 dark:text-amber-300">Sync pending</span>}
                            {g.routingStatus === 'failed' && <span className="ml-1 text-red-700 dark:text-red-300">Sync failed</span>}
                          </button>
                        </TableCell>

                        <TableCell className="py-3.5">
                          <span className="text-xs font-mono text-muted-foreground">
                            {g.orgUnitPath}
                          </span>
                        </TableCell>

                        <TableCell className="text-right pr-6 py-3.5">
                          {canManageMailService && <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Email item actions"
                                className="h-control-sm w-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                              >
                                <MoreVertical className="w-4 h-4" strokeWidth={1.5} />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="w-52 bg-card border border-border shadow-md rounded-xl p-1"
                            >
                              <DropdownMenuItem
                                onSelect={() => {
                                  setEditingGroup(g)
                                  setEditGroupForm({
                                    name: g.name,
                                    orgUnitPath: g.orgUnitPath || "/",
                                  })
                                }}
                                className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                              >
                                <Edit2 className="w-4 h-4" strokeWidth={1.5} />
                                <span>Update Group Name</span>
                              </DropdownMenuItem>

                              <DropdownMenuItem
                                onSelect={() => {
                                  setMembersTargetGroup(g)
                                  setGroupMemberInput("")
                                }}
                                className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                              >
                                <Users className="w-4 h-4" strokeWidth={1.5} />
                                <span className="flex-1">Manage Members</span>
                                <span className="font-mono text-muted-foreground group-focus:text-primary-foreground/80 group-data-[highlighted]:text-primary-foreground/80 tabular-nums">
                                  {g.memberEmails.length}
                                </span>
                              </DropdownMenuItem>

                              <DropdownMenuSeparator />

                              <DropdownMenuItem
                                onSelect={() => setDeletingGroup(g)}
                                className="group gap-2 py-2 text-xs text-destructive focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground cursor-pointer rounded-md"
                              >
                                <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                                <span>Delete Group</span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                  </div>

                  {/* Mobile Groups Card View */}
                  <div className="md:hidden divide-y divide-border">
                    {paginatedGroups.map((g) => (
                      <div key={g.id} className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-semibold text-foreground truncate">
                              {g.name}
                            </div>
                            <div className="text-xs font-mono text-muted-foreground truncate mt-0.5">
                              {g.groupEmail}
                            </div>
                          </div>
                          <span className="text-[11px] font-mono text-muted-foreground bg-muted px-2 py-0.5 rounded shrink-0">
                            {g.orgUnitPath}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setMembersTargetGroup(g)
                              setGroupMemberInput("")
                            }}
                            className="h-control-sm px-2.5 font-medium border-border text-foreground rounded-lg"
                          >
                            <Users className="w-3.5 h-3.5 mr-1 text-muted-foreground" strokeWidth={1.5} />
                            Members ({g.memberEmails.length})
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!canManageMailService}
                            onClick={() => {
                              setEditingGroup(g)
                              setEditGroupForm({
                                name: g.name,
                                orgUnitPath: g.orgUnitPath || "/",
                              })
                            }}
                            className="h-control-sm px-2.5 font-medium border-border text-foreground rounded-lg"
                          >
                            <Edit2 className="w-3.5 h-3.5 mr-1 text-muted-foreground" strokeWidth={1.5} />
                            Edit
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            aria-label="Delete group"
                            disabled={!canManageMailService}
                            onClick={() => setDeletingGroup(g)}
                            className="h-control-sm w-8 ml-auto border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg"
                          >
                            <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
              <div className="border-t border-border bg-muted/40">
                <TablePagination
                  totalItems={filteredGroups.length}
                  currentPage={groupsPage}
                  pageSize={groupsPageSize}
                  onPageChange={setGroupsPage}
                  onPageSizeChange={setGroupsPageSize}
                  itemLabel="groups"
                />
              </div>
            </section>
          </TabsContent>

          {/* =====================================================================
              TAB 3: SUSPENDED ACCOUNTS & 14-DAY DELETED RECOVERY
          ===================================================================== */}
          <TabsContent value="suspended" className="space-y-6 mt-0">
            {/* Paused accounts */}
            <section className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex flex-col gap-4 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold tracking-tight text-foreground">
                      Paused accounts
                    </h2>
                    <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                      {filteredSuspendedUsers.length}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    People with paused accounts can sign in again after an administrator restores access.
                  </p>
                </div>

                <div className="relative w-full sm:w-72 shrink-0">
                  <Search
                    className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2"
                    strokeWidth={1.5}
                  />
                  <Input
                    value={suspendedSearchQuery}
                    onChange={(e) => setSuspendedSearchQuery(e.target.value)}
                    aria-label="Search paused and deleted accounts"
                    placeholder="Search paused & deleted..."
                    className="h-9 pl-9 border-border bg-card rounded-lg text-xs"
                  />
                </div>
              </div>

              {isLoadingDirectory ? (
                <div className="p-5 sm:p-6">
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : filteredSuspendedUsers.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-5 py-12 text-center sm:px-6">
                  <div className="mb-3 flex size-10 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
                    <Ban className="size-4" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">
                    {suspendedSearchQuery.trim() ? "No matching paused accounts" : "No paused accounts"}
                  </p>
                  <p className="mt-1 max-w-md text-xs text-muted-foreground">
                    {suspendedSearchQuery.trim()
                      ? "Try adjusting your search query."
                      : "Paused accounts stop signing in while preserving all mailbox history until restored."}
                  </p>
                </div>
              ) : (
                <>
                  {/* Desktop Table View */}
                  <div className="hidden md:block overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="pl-6">Account Name</TableHead>
                          <TableHead>Primary Address</TableHead>
                          <TableHead>Organizational Unit</TableHead>
                          <TableHead className="text-right pr-6">Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {paginatedSuspendedUsers.map((u) => (
                          <TableRow key={u.id}>
                            <TableCell className="pl-6">
                              <div className="flex items-center gap-2.5">
                                <span className="h-2 w-2 rounded-full bg-amber-500 shrink-0" />
                                <span className="text-xs font-semibold text-foreground">
                                  {u.displayName}
                                </span>
                              </div>
                            </TableCell>
                            <TableCell className="text-xs font-mono text-foreground">
                              {u.primaryEmail}
                            </TableCell>
                            <TableCell className="text-xs font-mono text-muted-foreground">
                              {u.orgUnitPath}
                            </TableCell>
                            <TableCell className="text-right pr-6">
                              {canManageMailService && (
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      aria-label="Email item actions"
                                      className="size-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                                    >
                                      <MoreVertical className="w-4 h-4" strokeWidth={1.5} />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent
                                    align="end"
                                    className="w-48 bg-card border border-border shadow-md rounded-xl p-1"
                                  >
                                    <DropdownMenuItem
                                      onSelect={() => handleSuspendOrReactivateUser(u, false)}
                                      className="group gap-2 py-2 text-xs cursor-pointer rounded-md focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                                    >
                                      <RotateCcw className="w-4 h-4" strokeWidth={1.5} />
                                      <span>Reactivate Account</span>
                                    </DropdownMenuItem>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      onSelect={() => setDeletingUser(u)}
                                      className="group gap-2 py-2 text-xs text-destructive focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground cursor-pointer rounded-md"
                                    >
                                      <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                                      <span>Delete Email Account</span>
                                    </DropdownMenuItem>
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>

                  {/* Mobile Paused accounts Card View */}
                  <div className="md:hidden divide-y divide-border">
                    {paginatedSuspendedUsers.map((u) => (
                      <div key={u.id} className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="h-2 w-2 rounded-full bg-amber-500 shrink-0" />
                              <span className="text-sm font-semibold text-foreground truncate">
                                {u.displayName}
                              </span>
                            </div>
                            <div className="text-xs font-mono text-muted-foreground truncate mt-0.5">
                              {u.primaryEmail}
                            </div>
                          </div>
                          <span className="text-[11px] font-mono text-muted-foreground bg-muted px-2 py-0.5 rounded shrink-0">
                            {u.orgUnitPath}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!canManageMailService}
                            onClick={() => handleSuspendOrReactivateUser(u, false)}
                            className="h-9 px-3 text-xs font-medium border-border text-foreground rounded-lg"
                          >
                            <RotateCcw className="w-3.5 h-3.5 mr-1.5 text-muted-foreground" strokeWidth={1.5} />
                            Reactivate
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={!canManageMailService}
                            onClick={() => setDeletingUser(u)}
                            className="h-9 px-3 ml-auto text-xs font-medium border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg"
                          >
                            <Trash2 className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
                            Delete
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
              <div className="border-t border-border bg-muted/40">
                <TablePagination
                  totalItems={filteredSuspendedUsers.length}
                  currentPage={suspendedPage}
                  pageSize={suspendedPageSize}
                  onPageChange={setSuspendedPage}
                  onPageSizeChange={setSuspendedPageSize}
                  itemLabel="paused accounts"
                />
              </div>
            </section>

            {/* Deleted accounts — 14-day recovery */}
            <section className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="border-b border-border p-5 sm:p-6 space-y-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">
                    Deleted Accounts (14-Day Recovery)
                  </h2>
                  <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                    {filteredDeletedUsers.length}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Accounts can be restored for 14 days after deletion before permanent removal.
                </p>
              </div>

              {isLoadingDirectory ? (
                <div className="p-5 sm:p-6">
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : filteredDeletedUsers.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-5 py-12 text-center sm:px-6">
                  <div className="mb-3 flex size-10 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground">
                    <Trash2 className="size-4" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">
                    {suspendedSearchQuery.trim()
                      ? "No matching deleted accounts"
                      : "No deleted accounts in recovery"}
                  </p>
                  <p className="mt-1 max-w-md text-xs text-muted-foreground">
                    {suspendedSearchQuery.trim()
                      ? "Try adjusting your search query."
                      : "Deleted mailboxes appear here for 14 days so you can restore them if needed."}
                  </p>
                </div>
              ) : (
                <>
                  {/* Desktop Table View */}
                  <div className="hidden md:block overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="pl-6">Account Name</TableHead>
                          <TableHead>Primary Address</TableHead>
                          <TableHead>Recovery Window</TableHead>
                          <TableHead className="text-right pr-6">Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {paginatedDeletedUsers.map((u) => {
                          const daysLeft = getDaysRemaining(u.recoverableUntil)
                          return (
                            <TableRow key={u.id}>
                              <TableCell className="pl-6">
                                <div className="flex items-center gap-2.5">
                                  <span className="h-2 w-2 rounded-full bg-rose-600 shrink-0" />
                                  <span className="text-xs font-semibold text-foreground">
                                    {u.displayName}
                                  </span>
                                </div>
                              </TableCell>
                              <TableCell className="text-xs font-mono text-foreground">
                                {u.primaryEmail}
                              </TableCell>
                              <TableCell>
                                <span className="inline-flex items-center rounded-full border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-amber-800 dark:text-amber-300">
                                  {daysLeft} {daysLeft === 1 ? "Day" : "Days"} Remaining
                                </span>
                              </TableCell>
                              <TableCell className="text-right pr-6">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={!canManageMailService}
                                  onClick={() => handleRecoverDeletedUser(u)}
                                  className="h-8 px-3 text-xs font-medium border-border text-foreground hover:bg-muted rounded-lg"
                                >
                                  <RotateCcw className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
                                  Recover Account
                                </Button>
                              </TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>

                  {/* Mobile Deleted Accounts Card View */}
                  <div className="md:hidden divide-y divide-border">
                    {paginatedDeletedUsers.map((u) => {
                      const daysLeft = getDaysRemaining(u.recoverableUntil)
                      return (
                        <div key={u.id} className="p-4 space-y-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="h-2 w-2 rounded-full bg-rose-600 shrink-0" />
                                <span className="text-sm font-semibold text-foreground truncate">
                                  {u.displayName}
                                </span>
                              </div>
                              <div className="text-xs font-mono text-muted-foreground truncate mt-0.5">
                                {u.primaryEmail}
                              </div>
                            </div>
                            <span className="inline-flex items-center rounded-full border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-amber-800 dark:text-amber-300 shrink-0">
                              {daysLeft}d left
                            </span>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canManageMailService}
                            onClick={() => handleRecoverDeletedUser(u)}
                            className="h-9 px-3 text-xs font-medium border-border text-foreground hover:bg-muted rounded-lg w-full"
                          >
                            <RotateCcw className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
                            Recover Account
                          </Button>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
              <div className="border-t border-border bg-muted/40">
                <TablePagination
                  totalItems={filteredDeletedUsers.length}
                  currentPage={deletedPage}
                  pageSize={deletedPageSize}
                  onPageChange={setDeletedPage}
                  onPageSizeChange={setDeletedPageSize}
                  itemLabel="deleted accounts"
                />
              </div>
            </section>
          </TabsContent>

          {/* =====================================================================
              TAB 4: SETTINGS (Domain Catch-All Routing + Required DNS Records)
          ===================================================================== */}
          <TabsContent value="settings" className="mt-0">
            <Tabs value={settingsPanel} onValueChange={value => setActiveTab("settings", value)} activationMode="manual" className="space-y-6">
              <div className="overflow-x-auto pb-0.5">
                <TabsList aria-label="Email settings" className="inline-flex h-auto w-auto items-center gap-1 rounded-lg border border-border bg-muted/50 p-1">
                  {SETTINGS_PANELS.map(([value, label]) => (
                    <TabsTrigger
                      key={value}
                      value={value}
                      className="min-h-8 whitespace-nowrap rounded-md px-3.5 py-1.5 text-xs font-medium data-[state=active]:border data-[state=active]:border-border data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-none"
                    >
                      {label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>

              {/* DNS / Domain Setup */}
              <TabsContent value="domain" className="mt-0 space-y-6">
                {requiredDnsRecords.length > 0 && (
                  <DnsPostureStrip records={requiredDnsRecords} />
                )}

                <section aria-labelledby="email-domain-heading" className="overflow-hidden rounded-xl border border-border bg-card">
                  <div className="flex flex-col gap-4 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                    <div className="min-w-0 space-y-1">
                      <h2 id="email-domain-heading" className="text-base font-semibold tracking-tight text-foreground">
                        Domain Connection
                      </h2>
                      <p className="text-sm leading-relaxed text-muted-foreground">{domainStatus}</p>
                      {hasDomainRecords && !areCoreRecordsVerified && !isLoadingQuota && (
                        <p className="text-xs font-medium text-amber-700 dark:text-amber-300">
                          {verifiedCoreDnsCount} of {coreDnsRecords.length} required records verified
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <Button variant="outline" size="sm" className="h-9" onClick={() => loadAllMailData(true)} disabled={setupBusy}>
                        <RefreshCw className={cn("mr-1.5 size-3.5", isRefreshing && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
                        {isRefreshing ? "Refreshing…" : "Refresh status"}
                      </Button>
                      {canManageMailService && (
                        <Button size="sm" className="h-9" onClick={handleSyncDnsRecords} disabled={setupBusy}>
                          {isSyncingDns ? "Checking domain…" : dnsServiceActive ? "Add required records" : hasDomainRecords ? "Check my records" : "Prepare records"}
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="p-5 sm:p-6 space-y-4">
                    {setupError && (
                      <p role="alert" className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-3 text-sm text-red-900 dark:text-red-300">
                        {setupError}
                      </p>
                    )}
                    <EmailDomainRecords key={selectedOrgId} records={requiredDnsRecords} domain={selectedOrg.domain} defaultOpen />
                  </div>

                  <div className="flex flex-col gap-2 border-t border-border bg-muted/40 px-5 py-3.5 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
                    <span>DNS changes typically propagate within 5–30 minutes depending on your registrar.</span>
                    <a
                      href="https://revlet.me/docs/mailconfiguration"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium text-foreground underline underline-offset-4 hover:opacity-80 shrink-0"
                    >
                      View DNS setup guide →
                    </a>
                  </div>
                </section>
              </TabsContent>

              {/* IMAP & POP */}
              <TabsContent value="imap" className="mt-0 space-y-6">
                <MailEndpointsStrip />

                <section aria-labelledby="email-imap-pop-heading" className="overflow-hidden rounded-xl border border-border bg-card">
                  <div className="flex flex-col gap-4 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                    <div className="space-y-1">
                      <h2 id="email-imap-pop-heading" className="text-base font-semibold tracking-tight text-foreground">
                        IMAP &amp; POP Access
                      </h2>
                      <p className="text-sm text-muted-foreground">
                        Control organization-wide external mail client access (IMAP, POP3, SMTP) and default sync behavior.
                      </p>
                    </div>
                    <Button variant="outline" size="sm" asChild className="h-9 shrink-0 w-fit">
                      <a
                        href="https://revlet.me/docs/mailconfiguration"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Configuration docs
                      </a>
                    </Button>
                  </div>

                  {externalPolicy?.orgId === selectedOrgId && (
                    <>
                      {/* Section 1: Governance Toggles */}
                      <div className="divide-y divide-border border-b border-border">
                        <div className="flex items-center justify-between gap-6 p-5 sm:px-6">
                          <div className="max-w-prose space-y-0.5">
                            <h3 id="org-external-clients-label" className="text-sm font-medium text-foreground">
                              Allow external mail clients (IMAP &amp; POP)
                            </h3>
                            <p className="text-xs leading-relaxed text-muted-foreground">
                              When disabled, app passwords and external IMAP/POP/SMTP connections are blocked for all accounts in this organization.
                            </p>
                          </div>
                          <Switch
                            aria-labelledby="org-external-clients-label"
                            checked={externalPolicy.enabled}
                            disabled={!canManageMailService || savingExternal}
                            onCheckedChange={(checked) => {
                              if (!selectedOrgId) return
                              setExternalChallenge({
                                orgId: selectedOrgId,
                                enabled: checked,
                                allowUserOverride: externalPolicy.allowUserOverride,
                                defaults: orgImapPopDefaults,
                              })
                            }}
                          />
                        </div>

                        <div className="flex items-center justify-between gap-6 p-5 sm:px-6">
                          <div className="max-w-prose space-y-0.5">
                            <h3 id="org-imap-override-label" className="text-sm font-medium text-foreground">
                              Allow individual accounts to customize IMAP &amp; POP
                            </h3>
                            <p className="text-xs leading-relaxed text-muted-foreground">
                              Turn off to lock all accounts in RevletMail to your organization defaults below.
                            </p>
                          </div>
                          <Switch
                            aria-labelledby="org-imap-override-label"
                            checked={externalPolicy.allowUserOverride}
                            disabled={!canManageMailService || savingExternal || !externalPolicy.enabled}
                            onCheckedChange={(checked) => {
                              if (!selectedOrgId) return
                              setExternalChallenge({
                                orgId: selectedOrgId,
                                enabled: externalPolicy.enabled,
                                allowUserOverride: checked,
                                defaults: orgImapPopDefaults,
                              })
                            }}
                          />
                        </div>
                      </div>

                      {/* Section 2: Nested Recessed Protocol Sub-cards */}
                      <div className="space-y-5 p-5 sm:p-6">
                        {/* POP3 Protocol Defaults */}
                        <div className="rounded-lg border border-border bg-muted/40 p-4 sm:p-5 space-y-4">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold text-foreground">POP3 Protocol Defaults</h3>
                            <span className="inline-flex items-center rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                              {orgImapPopDefaults.popStatus === "disabled" ? "Disabled" : "Enabled"}
                            </span>
                          </div>
                          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                            <div className="space-y-1.5">
                              <Label className="text-xs font-medium text-foreground">Default POP download status</Label>
                              <Select
                                value={orgImapPopDefaults.popStatus}
                                disabled={!canManageMailService || !externalPolicy.enabled}
                                onValueChange={(val) => setOrgImapPopDefaults((prev) => ({ ...prev, popStatus: val as OrgImapPopDefaults['popStatus'] }))}
                              >
                                <SelectTrigger className="h-control bg-card">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="disabled">POP is disabled</SelectItem>
                                  <SelectItem value="all">Enable POP for all mail</SelectItem>
                                  <SelectItem value="from_now">Enable POP for mail arriving from now on</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>

                            <div className="space-y-1.5">
                              <Label className="text-xs font-medium text-foreground">When messages are accessed with POP</Label>
                              <Select
                                value={orgImapPopDefaults.popDeleteBehavior}
                                disabled={!canManageMailService || !externalPolicy.enabled || orgImapPopDefaults.popStatus === 'disabled'}
                                onValueChange={(val) => setOrgImapPopDefaults((prev) => ({ ...prev, popDeleteBehavior: val as OrgImapPopDefaults['popDeleteBehavior'] }))}
                              >
                                <SelectTrigger className="h-control bg-card">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="keep">Keep copy in Inbox</SelectItem>
                                  <SelectItem value="mark_read">Mark copy as read</SelectItem>
                                  <SelectItem value="archive">Archive copy</SelectItem>
                                  <SelectItem value="delete">Delete copy</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                        </div>

                        {/* IMAP Sync & Retention */}
                        <div className="rounded-lg border border-border bg-muted/40 p-4 sm:p-5 space-y-4">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold text-foreground">IMAP Sync &amp; Retention</h3>
                            <span className={cn(
                              "inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
                              orgImapPopDefaults.imapEnabled
                                ? "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300"
                                : "border-border bg-card text-muted-foreground"
                            )}>
                              {orgImapPopDefaults.imapEnabled ? "Enabled" : "Disabled"}
                            </span>
                          </div>
                          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                            <div className="space-y-1.5">
                              <Label className="text-xs font-medium text-foreground">Default IMAP access</Label>
                              <Select
                                value={orgImapPopDefaults.imapEnabled ? 'enabled' : 'disabled'}
                                disabled={!canManageMailService || !externalPolicy.enabled}
                                onValueChange={(val) => setOrgImapPopDefaults((prev) => ({ ...prev, imapEnabled: val === 'enabled' }))}
                              >
                                <SelectTrigger className="h-control bg-card">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="enabled">Enable IMAP</SelectItem>
                                  <SelectItem value="disabled">Disable IMAP</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>

                            <div className="space-y-1.5">
                              <Label className="text-xs font-medium text-foreground">IMAP Auto-Expunge</Label>
                              <Select
                                value={orgImapPopDefaults.imapAutoExpunge ? 'on' : 'off'}
                                disabled={!canManageMailService || !externalPolicy.enabled || !orgImapPopDefaults.imapEnabled}
                                onValueChange={(val) => setOrgImapPopDefaults((prev) => ({ ...prev, imapAutoExpunge: val === 'on' }))}
                              >
                                <SelectTrigger className="h-control bg-card">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="on">Auto-Expunge on (default)</SelectItem>
                                  <SelectItem value="off">Auto-Expunge off (wait for client)</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>

                            <div className="space-y-1.5">
                              <Label className="text-xs font-medium text-foreground">When expunged from last visible IMAP folder</Label>
                              <Select
                                value={orgImapPopDefaults.imapExpungeAction}
                                disabled={!canManageMailService || !externalPolicy.enabled || !orgImapPopDefaults.imapEnabled || orgImapPopDefaults.imapAutoExpunge}
                                onValueChange={(val) => setOrgImapPopDefaults((prev) => ({ ...prev, imapExpungeAction: val as OrgImapPopDefaults['imapExpungeAction'] }))}
                              >
                                <SelectTrigger className="h-control bg-card">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="archive">Archive the message (default)</SelectItem>
                                  <SelectItem value="trash">Move the message to Trash</SelectItem>
                                  <SelectItem value="delete_forever">Immediately delete forever</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>

                            <div className="space-y-1.5">
                              <Label className="text-xs font-medium text-foreground">IMAP folder size limit</Label>
                              <Select
                                value={String(orgImapPopDefaults.imapFolderSizeLimit)}
                                disabled={!canManageMailService || !externalPolicy.enabled || !orgImapPopDefaults.imapEnabled}
                                onValueChange={(val) => setOrgImapPopDefaults((prev) => ({
                                  ...prev,
                                  imapFolderSizeLimit: val === 'unlimited' ? 'unlimited' : (Number(val) as 1000 | 2000 | 5000 | 10000),
                                }))}
                              >
                                <SelectTrigger className="h-control bg-card">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="unlimited">Do not limit (default)</SelectItem>
                                  <SelectItem value="1000">1,000 messages</SelectItem>
                                  <SelectItem value="2000">2,000 messages</SelectItem>
                                  <SelectItem value="5000">5,000 messages</SelectItem>
                                  <SelectItem value="10000">10,000 messages</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Recessed Footer Action Bar */}
                      {canManageMailService && (
                        <div className="flex flex-col gap-3 border-t border-border bg-muted/40 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                          <span className="text-xs text-muted-foreground">
                            Changes require MFA verification and apply to all organization mailboxes.
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={savingExternal}
                              onClick={() =>
                                setOrgImapPopDefaults({
                                  popStatus: "disabled",
                                  popDeleteBehavior: "keep",
                                  imapEnabled: true,
                                  imapAutoExpunge: true,
                                  imapExpungeAction: "archive",
                                  imapFolderSizeLimit: "unlimited",
                                })
                              }
                            >
                              Reset to defaults
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              disabled={savingExternal}
                              onClick={() => {
                                if (!selectedOrgId) return
                                setExternalChallenge({
                                  orgId: selectedOrgId,
                                  enabled: externalPolicy.enabled,
                                  allowUserOverride: externalPolicy.allowUserOverride,
                                  defaults: orgImapPopDefaults,
                                })
                              }}
                            >
                              {savingExternal ? "Saving…" : "Save IMAP & POP policy"}
                            </Button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </section>
              </TabsContent>

              {/* MCP Tools */}
              <TabsContent value="mcp" className="mt-0">
                {selectedOrgId && <MailApiTools key={selectedOrgId} orgId={selectedOrgId} />}
              </TabsContent>

              {/* Advanced Settings */}
              <TabsContent value="advanced" className="mt-0">
                <div className="overflow-hidden rounded-xl border border-border bg-card divide-y divide-border">
                  <section className="space-y-3 p-5 sm:p-6">
                    <div className="space-y-1">
                      <h3 className="text-sm font-semibold text-foreground">Mail sent to unknown addresses</h3>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {catchAllEmail
                          ? `Messages to unknown @${selectedOrg.domain} addresses go to ${catchAllEmail}.`
                          : `Messages to unknown @${selectedOrg.domain} addresses are rejected.`}
                      </p>
                    </div>
                    {catchAllSyncStatus !== 'active' && (
                      <p className="text-xs text-amber-800 dark:text-amber-300" role="status">
                        {catchAllSyncStatus === 'pending' ? 'Updating mail routing…' : 'Routing could not be verified. Choose the target again to retry.'}
                      </p>
                    )}
                    <Select
                      value={catchAllUserId || "NONE"}
                      disabled={!canManageMailService || isUpdatingCatchAll || isLoadingDirectory || !hasLoadedDirectory}
                      onValueChange={(value) => handleCatchAllTargetChange(value === "NONE" ? null : value)}
                    >
                      <SelectTrigger aria-label="Where to send mail for unknown addresses" className="h-control w-full max-w-md text-left">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="NONE">Reject these messages</SelectItem>
                        {catchAllUserId && !activeUsers.some((account) => account.id === catchAllUserId) && (
                          <SelectItem value={catchAllUserId} disabled>{catchAllEmail || "Current mailbox unavailable"}</SelectItem>
                        )}
                        {activeUsers.map((account) => (
                          <SelectItem key={account.id} value={account.id}>{account.displayName} ({account.primaryEmail})</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </section>

                  {securityPolicy?.orgId === selectedOrgId && (
                    <section className="flex items-center justify-between gap-6 p-5 sm:p-6">
                      <div className="max-w-prose space-y-1">
                        <h3 id="email-two-step-label" className="text-sm font-semibold text-foreground">Require two-step verification</h3>
                        <p className="text-xs leading-relaxed text-muted-foreground">Require an extra sign-in check for people in this workspace.</p>
                      </div>
                      <Switch
                        aria-labelledby="email-two-step-label"
                        checked={securityPolicy.enforceMfa}
                        disabled={isUpdatingEnforceMfa}
                        onCheckedChange={(checked) => handleToggleEnforceMfa(checked)}
                      />
                    </section>
                  )}

                  <section className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6 bg-muted/20">
                    <div className="space-y-1">
                      <h3 className="text-sm font-semibold text-foreground">Turn off email</h3>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Pause email for this domain and schedule permanent deletion in 14 days.
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setIsDeactivateConfirmOpen(true)}
                      disabled={!canDeactivateMailService}
                      className="h-9 w-full sm:w-auto text-destructive hover:text-destructive border-destructive/30 hover:bg-destructive/10"
                    >
                      Deactivate email
                    </Button>
                  </section>
                </div>
              </TabsContent>
            </Tabs>
          </TabsContent>

          <TabsContent value="shared" className="mt-0">
            {selectedOrgId && (
              <EmailGovernancePanel key={selectedOrgId} orgId={selectedOrgId} domain={selectedOrg?.domain || ""} mode="shared" />
            )}
          </TabsContent>

          {monthlyOutboundLimit >= 25000 && (
            <TabsContent value="governance" className="mt-0">
              {selectedOrgId && (
                <EmailGovernancePanel key={`${selectedOrgId}-${monthlyOutboundLimit}`} orgId={selectedOrgId} domain={selectedOrg?.domain || ""} mode="quarantine" />
              )}
            </TabsContent>
          )}

          <TabsContent value="billing" className="mt-0 focus-visible:outline-none">
            {selectedOrgId && (
              <EmailBillingPanel
                key={selectedOrgId}
                orgId={selectedOrgId}
                orgName={selectedOrg?.name || selectedOrg?.domain || "Organization"}
                usage={lifecycleAccess?.orgId === selectedOrgId ? lifecycleAccess : null}
                assignedTier={lifecycleAccess?.orgId === selectedOrgId ? lifecycleAccess.assignedTier : null}
                dailySent={dailySentCount}
                dailyLimit={dailyOutboundLimit}
                monthlySent={monthlySentCount}
                monthlyLimit={monthlyOutboundLimit}
                canManage={Boolean(canManageMailService)}
                onPlanSynced={({ dailyLimit, monthlyLimit }) => {
                  setDailyOutboundLimit(dailyLimit)
                  setMonthlyOutboundLimit(monthlyLimit)
                }}
              />
            )}
          </TabsContent>
        </Tabs>

        <StepUpMfaDialog open={!!externalChallenge && externalChallenge.orgId === selectedOrgId}
          onOpenChange={open => { if (!open) setExternalChallenge(null) }} actionLabel="Change external mail client access"
          onVerified={async token => {
            const target = externalChallenge
            setExternalChallenge(null)
            if (!target || !user || target.orgId !== selectedOrgId) return
            setSavingExternal(true)
            try {
              const result = await setMailImapPopPolicy(
                await user.getIdToken(),
                target.orgId,
                target.enabled,
                token,
                {
                  ...(typeof target.allowUserOverride === 'boolean' ? { allowUserOverride: target.allowUserOverride } : {}),
                  ...(target.defaults ? { defaults: target.defaults } : {}),
                }
              )
              if (!result.success) throw new Error()
              if (lifecycleOrgRef.current === target.orgId) {
                setExternalPolicy({
                  orgId: target.orgId,
                  enabled: target.enabled,
                  allowUserOverride: target.allowUserOverride ?? externalPolicy?.allowUserOverride ?? true,
                  defaults: target.defaults ?? orgImapPopDefaults,
                })
                toast({ title: result.deviceSyncPending ? "Policy saved. Device access is synchronizing." : "IMAP & POP policy updated" })
              }
            } catch { toast({ variant: "destructive", title: "External client policy update failed" }) }
            finally { setSavingExternal(false) }
          }} />
        <StepUpMfaDialog
          open={Boolean(deactivationChallengeOrg)}
          onOpenChange={(open) => { if (!open) setDeactivationChallengeOrg(null) }}
          actionLabel="Deactivate Email Service"
          onVerified={async (token) => {
            if (deactivationChallengeOrg && lifecycleOrgRef.current === deactivationChallengeOrg) {
              await handleDeactivateService(token)
            }
            setDeactivationChallengeOrg(null)
          }}
        />

        <StepUpMfaDialog
          open={Boolean(credentialStepUp)}
          onOpenChange={(open) => { if (!open) setCredentialStepUp(null) }}
          actionLabel={
            credentialStepUp?.type === "mfa"
              ? "Reset Mailbox 2-Step Verification"
              : "Reset Mailbox Password"
          }
          onVerified={async (freshToken) => {
            const pending = credentialStepUp
            setCredentialStepUp(null)
            if (!pending || lifecycleOrgRef.current !== pending.orgId) return
            if (pending.type === "password") {
              await handleResetUserPassword(freshToken)
            } else {
              await handleResetUserMfa(freshToken)
            }
          }}
        />

        <StepUpMfaDialog
          open={pendingSecurityPolicy?.orgId === selectedOrgId}
          onOpenChange={(open) => { if (!open) setPendingSecurityPolicy(null) }}
          actionLabel="Update two-step verification requirements"
          onVerified={async (freshToken) => {
            const pending = pendingSecurityPolicy
            setPendingSecurityPolicy(null)
            if (pending && lifecycleOrgRef.current === pending.orgId) {
              await handleToggleEnforceMfa(pending.enforceMfa, freshToken)
            }
          }}
        />

        {/* =========================================================================
            DIALOGS
        ========================================================================= */}

        {/* 1. Organizational units dialog */}
        <Dialog open={isOuModalOpen} onOpenChange={setIsOuModalOpen}>
          <DialogContent className="max-w-lg bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Organizational Units
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Organize email accounts and groups by organizational unit.
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              <div className="space-y-3 bg-background/70 p-4 rounded-lg border border-border/80">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-foreground">Organizational Unit Name</Label>
                    <Input
                      value={newOuName}
                      onChange={(e) => setNewOuName(e.target.value)}
                      placeholder="Engineering"
                      className="h-control bg-card border-border rounded-lg"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs font-medium text-foreground">
                      Description (Optional)
                    </Label>
                    <Input
                      value={newOuDescription}
                      onChange={(e) => setNewOuDescription(e.target.value)}
                      placeholder="Product and platform team"
                      className="h-control bg-card border-border rounded-lg"
                    />
                  </div>
                </div>
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    onClick={handleCreateOu}
                    disabled={isSavingOu || !newOuName.trim()}
                    className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control-sm px-4 rounded-lg"
                  >
                    {isSavingOu && (
                      <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" strokeWidth={1.5} />
                    )}
                    Create Organizational Unit
                  </Button>
                </div>
              </div>

              <div className="space-y-2 max-h-60 overflow-y-auto">
                <div className="flex items-center justify-between p-3 rounded-lg border border-border/80 bg-card">
                  <div>
                    <div className="text-xs font-mono font-medium text-foreground">General</div>
                    <div className="text-xs text-muted-foreground">Default organizational unit for new accounts</div>
                  </div>
                  <span className="text-xs font-mono text-muted-foreground">Default</span>
                </div>

                {orgUnits.map((ou) => (
                  <div
                    key={ou.id}
                    className="flex items-center justify-between p-3 rounded-lg border border-border/80 bg-card"
                  >
                    <div>
                      <div className="text-xs font-mono font-medium text-foreground">{ou.path}</div>
                      {ou.description && (
                        <div className="text-xs text-muted-foreground">{ou.description}</div>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={isSavingOu}
                      onClick={() => handleDeleteOu(ou)}
                      className="h-control-sm w-8 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg"
                    >
                      <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                    </Button>
                  </div>
                ))}
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIsOuModalOpen(false)}
                className="h-control-sm px-4 font-medium rounded-lg"
              >
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 2. Create user dialog */}
        <Dialog open={isCreateUserOpen} onOpenChange={setIsCreateUserOpen}>
          <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Add email account
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                This person will use the new address and password to sign in to RevletMail.
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="createUserForm-firstName" className="text-sm font-medium text-foreground">First name</Label>
                  <Input
                    id="createUserForm-firstName"
                    value={createUserForm.firstName}
                    onChange={(e) =>
                      setCreateUserForm((prev) => ({ ...prev, firstName: e.target.value }))
                    }
                    placeholder="Alex"
                    className="min-h-control-lg border-border rounded-lg"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="createUserForm-lastName" className="text-sm font-medium text-foreground">Last name</Label>
                  <Input
                    id="createUserForm-lastName"
                    value={createUserForm.lastName}
                    onChange={(e) =>
                      setCreateUserForm((prev) => ({ ...prev, lastName: e.target.value }))
                    }
                    placeholder="Morgan"
                    className="min-h-control-lg border-border rounded-lg"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="createUserForm-emailPrefix" className="text-sm font-medium text-foreground">Email address</Label>
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-0">
                  <Input
                    id="createUserForm-emailPrefix"
                    value={createUserForm.emailPrefix}
                    onChange={(e) =>
                      setCreateUserForm((prev) => ({ ...prev, emailPrefix: e.target.value }))
                    }
                    placeholder="alex"
                    className="min-h-control-lg font-mono border-border rounded-lg sm:rounded-r-none"
                  />
                  <div className="min-h-11 px-3 bg-background border border-border rounded-lg sm:rounded-l-none sm:border-l-0 flex items-center text-xs font-mono text-muted-foreground">
                    @{selectedOrg.domain}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="createUserForm-password" className="text-sm font-medium text-foreground">Password</Label>
                  <button
                    type="button"
                    onClick={generateStrongPassword}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" strokeWidth={1.75} />
                    <span>Generate password</span>
                  </button>
                </div>
                <div className="relative">
                  <Input
                    type={showCreatePassword ? "text" : "password"}
                    id="createUserForm-password"
                    autoComplete="new-password"
                    aria-describedby="mailbox-password-rules"
                    value={createUserForm.password}
                    onChange={(e) =>
                      setCreateUserForm((prev) => ({ ...prev, password: e.target.value }))
                    }
                    className="min-h-control-lg pr-9 font-mono border-border rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCreatePassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                    aria-label={showCreatePassword ? "Hide password" : "Show password"}
                  >
                    {showCreatePassword ? (
                      <EyeOff className="w-4 h-4" strokeWidth={1.5} />
                    ) : (
                      <Eye className="w-4 h-4" strokeWidth={1.5} />
                    )}
                  </button>
                </div>
                <p id="mailbox-password-rules" className="text-sm text-muted-foreground">Use 8–128 characters, including a letter and a number or symbol.</p>
              </div>

              {orgUnits.length > 0 && (
                <details className="rounded-lg border border-border p-3">
                  <summary className="cursor-pointer text-sm font-medium text-foreground">Organizational Unit (Optional)</summary>
                  <Select
                    value={createUserForm.orgUnitPath}
                    onValueChange={(val) =>
                      setCreateUserForm((prev) => ({ ...prev, orgUnitPath: val }))
                    }
                  >
                    <SelectTrigger aria-label="Organizational Unit" className="mt-3 min-h-control-lg">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-card border-border">
                      {allOuOptions.map((ouPath) => (
                        <SelectItem key={ouPath} value={ouPath} className="text-xs font-mono">
                          {ouPath === "/" ? (selectedOrg?.name || "Organization") : ouPath.slice(1)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </details>
              )}
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIsCreateUserOpen(false)}
                className="h-control px-4 font-medium rounded-lg"
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleCreateUser}
                disabled={
                  isCreatingUser ||
                  !createUserForm.firstName.trim() ||
                  !createUserForm.emailPrefix.trim() ||
                  createUserForm.password.length < 8
                }
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
              >
                {isCreatingUser && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Create email account
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 2b. Post-creation Mailbox Handoff dialog */}
        <Dialog
          open={Boolean(createdMailboxHandoff)}
          onOpenChange={(open) => {
            if (!open) setCreatedMailboxHandoff(null)
          }}
        >
          <DialogContent className="w-[94vw] sm:w-full max-w-md bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-5 sm:p-6 border-b border-border">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                  <Check className="w-4 h-4" strokeWidth={2.25} />
                </div>
                <div className="min-w-0">
                  <DialogTitle className="font-headline font-semibold text-base text-foreground">
                    Mailbox Ready for Handoff
                  </DialogTitle>
                  <DialogDescription className="text-xs text-muted-foreground truncate">
                    Share these credentials with {createdMailboxHandoff?.displayName}
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>

            {createdMailboxHandoff && (
              <div className="p-5 sm:p-6 space-y-3 text-xs">
                <div className="rounded-lg border border-border bg-background/70 divide-y divide-border/70">
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <span className="text-muted-foreground font-medium shrink-0">Webmail URL</span>
                    <span className="font-mono text-foreground truncate">
                      https://mail.revlet.me/login
                    </span>
                  </div>
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <span className="text-muted-foreground font-medium shrink-0">Email</span>
                    <span className="font-mono font-semibold text-foreground truncate">
                      {createdMailboxHandoff.email}
                    </span>
                  </div>
                  <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                    <span className="text-muted-foreground font-medium shrink-0">Temp Password</span>
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-mono font-semibold text-foreground truncate">
                        {showHandoffPassword
                          ? createdMailboxHandoff.password
                          : "•".repeat(Math.min(createdMailboxHandoff.password.length, 12))}
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowHandoffPassword((v) => !v)}
                        className="text-muted-foreground hover:text-foreground shrink-0"
                        aria-label={showHandoffPassword ? "Hide password" : "Show password"}
                      >
                        {showHandoffPassword ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  The user can sign in immediately and change their password under RevletMail Settings.
                </p>
              </div>
            )}

            <DialogFooter className="p-4 bg-background border-t border-border flex-col sm:flex-row gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCreatedMailboxHandoff(null)}
                className="h-control px-4 font-medium rounded-lg w-full sm:w-auto"
              >
                Done
              </Button>
              {createdMailboxHandoff && (
                <Button
                  size="sm"
                  onClick={() => handleCopyLoginDetails(createdMailboxHandoff)}
                  className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg w-full sm:w-auto"
                >
                  {copiedKey === "handoff-login-details" ? (
                    <>
                      <Check className="w-3.5 h-3.5 mr-1.5" strokeWidth={2} />
                      Copied Login Details
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.75} />
                      Copy Login Details
                    </>
                  )}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 3. Update user account name / OU dialog */}
        <Dialog
          open={Boolean(editingUser)}
          onOpenChange={(open) => {
            if (!open) setEditingUser(null)
          }}
        >
          <DialogContent className="max-w-md bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Update Account Name
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Update name and organizational unit for{" "}
                <span className="font-mono text-foreground">{editingUser?.primaryEmail}</span>
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-foreground">First Name</Label>
                  <Input
                    value={editUserForm.firstName}
                    onChange={(e) =>
                      setEditUserForm((prev) => ({ ...prev, firstName: e.target.value }))
                    }
                    className="h-control sm:h-control border-border rounded-lg"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-foreground">Last Name</Label>
                  <Input
                    value={editUserForm.lastName}
                    onChange={(e) =>
                      setEditUserForm((prev) => ({ ...prev, lastName: e.target.value }))
                    }
                    className="h-control sm:h-control border-border rounded-lg"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium text-foreground">Organizational Unit</Label>
                <Select
                  value={editUserForm.orgUnitPath}
                  onValueChange={(val) =>
                    setEditUserForm((prev) => ({ ...prev, orgUnitPath: val }))
                  }
                >
                  <SelectTrigger className="h-control border-border bg-card rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-card border-border">
                    {allOuOptions.map((ouPath) => (
                      <SelectItem key={ouPath} value={ouPath} className="text-xs font-mono">
                        {ouPath}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setEditingUser(null)}
                className="h-control px-4 font-medium rounded-lg"
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleUpdateUserAccount}
                disabled={isUpdatingUser || !editUserForm.firstName.trim()}
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
              >
                {isUpdatingUser && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Save Changes
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 4. Reset user password dialog */}
        <Dialog
          open={Boolean(passwordTargetUser)}
          onOpenChange={(open) => {
            if (!open) {
              setPasswordTargetUser(null)
              setNewPasswordValue("")
              setShowResetPassword(false)
              setCopiedResetPassword(false)
            }
          }}
        >
          <DialogContent className="max-w-md bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Reset Password
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Set a new sign-in password for{" "}
                <span className="font-mono text-foreground">{passwordTargetUser?.primaryEmail}</span>
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs font-medium text-foreground">New Password</Label>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
                        const lower = "abcdefghijkmnopqrstuvwxyz"
                        const digits = "23456789"
                        const symbols = "!@#$%^&*"
                        const all = upper + lower + digits + symbols
                        const bytes = new Uint8Array(16)
                        crypto.getRandomValues(bytes)
                        const required = [
                          upper[bytes[0] % upper.length],
                          lower[bytes[1] % lower.length],
                          digits[bytes[2] % digits.length],
                          symbols[bytes[3] % symbols.length],
                        ]
                        const rest = Array.from(bytes.slice(4), (b) => all[b % all.length])
                        const pool = [...required, ...rest]
                        for (let i = pool.length - 1; i > 0; i--) {
                          const j = bytes[i % bytes.length] % (i + 1)
                          ;[pool[i], pool[j]] = [pool[j], pool[i]]
                        }
                        setNewPasswordValue(pool.join(""))
                        setShowResetPassword(true)
                      }}
                      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground gap-1"
                    >
                      <RefreshCw className="w-3 h-3" />
                      Generate
                    </Button>
                    {newPasswordValue && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          navigator.clipboard?.writeText(newPasswordValue)
                          setCopiedResetPassword(true)
                          setTimeout(() => setCopiedResetPassword(false), 1800)
                        }}
                        className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground gap-1"
                      >
                        {copiedResetPassword ? <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        {copiedResetPassword ? "Copied" : "Copy"}
                      </Button>
                    )}
                  </div>
                </div>
                <div className="relative">
                  <Input
                    type={showResetPassword ? "text" : "password"}
                    value={newPasswordValue}
                    onChange={(e) => setNewPasswordValue(e.target.value)}
                    placeholder="8+ chars, letter & number/symbol"
                    className="h-control border-border rounded-lg pr-9 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowResetPassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    aria-label={showResetPassword ? "Hide password" : "Show password"}
                  >
                    {showResetPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
                <div className="pt-1 space-y-1 text-[11px]">
                  <div className={cn("flex items-center gap-1.5", newPasswordValue.length >= 8 && newPasswordValue.length <= 128 ? "text-emerald-600" : "text-muted-foreground")}>
                    <Check className="w-3 h-3" />
                    <span>8–128 characters</span>
                  </div>
                  <div className={cn("flex items-center gap-1.5", /[A-Za-z]/.test(newPasswordValue) && /[\d\W_]/.test(newPasswordValue) ? "text-emerald-600" : "text-muted-foreground")}>
                    <Check className="w-3 h-3" />
                    <span>At least one letter and one number or symbol</span>
                  </div>
                </div>
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPasswordTargetUser(null)}
                className="h-control px-4 font-medium rounded-lg"
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={() => handleResetUserPassword()}
                disabled={
                  isResettingPassword ||
                  newPasswordValue.length < 8 ||
                  newPasswordValue.length > 128 ||
                  !/[A-Za-z]/.test(newPasswordValue) ||
                  !/[\d\W_]/.test(newPasswordValue)
                }
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
              >
                {isResettingPassword && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Update Password
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 4b. Remove user MFA settings confirmation dialog */}
        <AlertDialog
          open={Boolean(mfaResetTargetUser)}
          onOpenChange={(open) => {
            if (!open && !isResettingMfa) setMfaResetTargetUser(null)
          }}
        >
          <AlertDialogContent className="max-w-md bg-card rounded-xl border border-border">
            <AlertDialogHeader>
              <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                Reset two-step verification?
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                This will remove all enrolled 2-Step Verification methods (Authenticator App, Passkeys, Secondary Recovery Email, and Backup Codes) for{" "}
                <span className="font-mono font-semibold text-foreground">{mfaResetTargetUser?.primaryEmail}</span>.
                The user can re-enroll MFA from RevletMail Settings.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="gap-2">
              <AlertDialogCancel
                disabled={isResettingMfa}
                className="h-control px-4 font-medium rounded-lg"
              >
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault()
                  void handleResetUserMfa()
                }}
                disabled={isResettingMfa}
                className="bg-rose-600 hover:bg-rose-700 text-white h-control px-4 font-medium rounded-lg"
              >
                {isResettingMfa && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                Remove MFA Settings
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* 5. Manage user email aliases dialog */}
        <Dialog
          open={Boolean(aliasTargetUser)}
          onOpenChange={(open) => {
            if (!open) {
              setAliasTargetUser(null)
              setEditingAliasOriginal(null)
            }
          }}
        >
          <DialogContent className="max-w-lg bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Manage Email Aliases
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Add, update, or remove aliases for{" "}
                <span className="font-mono text-foreground">{aliasTargetUser?.primaryEmail}</span>
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium text-foreground">New Alias</Label>
                <div className="flex items-center gap-2">
                  <div className="flex items-center flex-1">
                    <Input
                      value={newAliasPrefix}
                      onChange={(e) => setNewAliasPrefix(e.target.value)}
                      placeholder="alias"
                      className="h-control font-mono border-border rounded-l-lg rounded-r-none"
                    />
                    <div className="h-9 px-3 bg-background border border-l-0 border-border rounded-r-lg flex items-center text-xs font-mono text-muted-foreground">
                      @{selectedOrg.domain}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    disabled={!canManageMailService || isMutatingAlias || !newAliasPrefix.trim()}
                    onClick={() =>
                      handleAliasAction("add", { aliasPrefix: newAliasPrefix.trim() })
                    }
                    className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg shrink-0"
                  >
                    Add Alias
                  </Button>
                </div>
              </div>

              <div className="space-y-2 max-h-60 overflow-y-auto">
                {aliasTargetUser?.aliases.length === 0 ? (
                  <div className="p-6 rounded-lg border border-dashed border-border text-center text-xs text-muted-foreground">
                    No aliases assigned to this account
                  </div>
                ) : (
                  aliasTargetUser?.aliases.map((alias) => {
                    const isEditingThis = editingAliasOriginal === alias
                    return (
                      <div
                        key={alias}
                        className="flex items-center justify-between gap-2 p-3 rounded-lg border border-border/80 bg-background/40"
                      >
                        {isEditingThis ? (
                          <div className="flex items-center gap-2 flex-1">
                            <div className="flex items-center flex-1">
                              <Input
                                value={editingAliasPrefix}
                                onChange={(e) => setEditingAliasPrefix(e.target.value)}
                                className="h-control-sm font-mono bg-card border-border rounded-l-lg rounded-r-none"
                              />
                              <div className="h-8 px-2.5 bg-muted border border-l-0 border-border rounded-r-lg flex items-center text-xs font-mono text-muted-foreground">
                                @{selectedOrg.domain}
                              </div>
                            </div>
                            <Button
                              size="sm"
                              disabled={!canManageMailService || isMutatingAlias || !editingAliasPrefix.trim()}
                              onClick={() =>
                                handleAliasAction("update", {
                                  targetAlias: alias,
                                  updatedAliasPrefix: editingAliasPrefix.trim(),
                                })
                              }
                              className="h-control-sm px-3 font-medium bg-primary !text-primary-foreground rounded-lg"
                            >
                              Save
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setEditingAliasOriginal(null)
                                setEditingAliasPrefix("")
                              }}
                              className="h-control-sm px-2 text-muted-foreground"
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <>
                            <span className="text-xs font-mono text-foreground">{alias}</span>
                            <div className="flex items-center gap-1">
                              <Button
                                variant="ghost"
                                size="icon"
                                disabled={!canManageMailService || isMutatingAlias}
                                onClick={() => {
                                  setEditingAliasOriginal(alias)
                                  setEditingAliasPrefix(alias.split("@")[0] || "")
                                }}
                                className="h-7 w-7 text-muted-foreground hover:text-foreground rounded-lg"
                                title="Update alias"
                              >
                                <Edit2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                disabled={!canManageMailService || isMutatingAlias}
                                onClick={() =>
                                  handleAliasAction("remove", { targetAlias: alias })
                                }
                                className="h-7 w-7 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg"
                                title="Remove alias"
                              >
                                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                              </Button>
                            </div>
                          </>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setAliasTargetUser(null)}
                className="h-control-sm px-4 font-medium rounded-lg"
              >
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 6. Delete user confirmation (14-day recovery) */}
        <AlertDialog
          open={Boolean(deletingUser)}
          onOpenChange={(open) => {
            if (!open) setDeletingUser(null)
          }}
        >
          <AlertDialogContent className="bg-card border border-border rounded-xl max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                Delete Email Account
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                <span className="font-mono text-foreground">{deletingUser?.primaryEmail}</span> will
                be moved to Deleted accounts and remain recoverable for 14 days before permanent removal.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="h-control font-medium rounded-lg">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault()
                  handleConfirmDeleteUser()
                }}
                disabled={isDeletingUser}
                className="h-control font-medium bg-destructive text-white hover:bg-destructive/90 rounded-lg"
              >
                {isDeletingUser && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Delete Account
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* 7. Create group dialog */}
        <Dialog open={isCreateGroupOpen} onOpenChange={setIsCreateGroupOpen}>
          <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-card p-0">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Create Group
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Email sent to this address is forwarded to each member. The group has no inbox or sign-in.
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="createGroupForm-name" className="text-sm font-medium text-foreground">Group name</Label>
                <Input
                  id="createGroupForm-name"
                    value={createGroupForm.name}
                  onChange={(e) =>
                    setCreateGroupForm((prev) => ({ ...prev, name: e.target.value }))
                  }
                  placeholder="Admissions"
                  className="min-h-control-lg border-border rounded-lg"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="createGroupForm-emailPrefix" className="text-sm font-medium text-foreground">Group address</Label>
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-0">
                  <Input
                    id="createGroupForm-emailPrefix"
                    value={createGroupForm.emailPrefix}
                    onChange={(e) =>
                      setCreateGroupForm((prev) => ({ ...prev, emailPrefix: e.target.value }))
                    }
                    placeholder="admissions"
                    className="min-h-control-lg font-mono border-border rounded-lg sm:rounded-r-none"
                  />
                  <div className="min-h-11 px-3 bg-background border border-border rounded-lg sm:rounded-l-none sm:border-l-0 flex items-center text-xs font-mono text-muted-foreground">
                    @{selectedOrg.domain}
                  </div>
                </div>
              </div>

              {orgUnits.length > 0 && (
                <details className="rounded-lg border border-border p-3">
                  <summary className="cursor-pointer text-sm font-medium text-foreground">Organizational Unit (Optional)</summary>
                  <Select
                    value={createGroupForm.orgUnitPath}
                    onValueChange={(val) =>
                      setCreateGroupForm((prev) => ({ ...prev, orgUnitPath: val }))
                    }
                  >
                    <SelectTrigger aria-label="Organizational Unit" className="mt-3 min-h-control-lg">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-card border-border">
                      {allOuOptions.map((ouPath) => (
                        <SelectItem key={ouPath} value={ouPath} className="text-xs font-mono">
                          {ouPath === "/" ? (selectedOrg?.name || "Organization") : ouPath.slice(1)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </details>
              )}

              <div className="space-y-2">
                <Label className="text-xs font-medium text-foreground">
                  Members (Optional)
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    value={newGroupMemberInput}
                    onChange={(e) => setNewGroupMemberInput(e.target.value)}
                    placeholder="member@example.com"
                    className="min-h-control-lg font-mono border-border rounded-lg"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      const clean = newGroupMemberInput.toLowerCase().trim()
                      if (clean && clean.includes("@")) {
                        setCreateGroupForm((prev) => ({
                          ...prev,
                          memberEmails: Array.from(new Set([...prev.memberEmails, clean])),
                        }))
                        setNewGroupMemberInput("")
                      }
                    }}
                    className="min-h-control-lg px-3 font-medium border-border rounded-lg"
                  >
                    Add
                  </Button>
                </div>
                {createGroupForm.memberEmails.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {createGroupForm.memberEmails.map((m) => (
                      <span
                        key={m}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-mono bg-muted text-foreground"
                      >
                        {m}
                        <button
                          type="button"
                          onClick={() =>
                            setCreateGroupForm((prev) => ({
                              ...prev,
                              memberEmails: prev.memberEmails.filter((item) => item !== m),
                            }))
                          }
                        >
                          <X className="w-3 h-3 text-muted-foreground hover:text-foreground" strokeWidth={1.5} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIsCreateGroupOpen(false)}
                className="h-control px-4 font-medium rounded-lg"
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleCreateGroup}
                disabled={
                  isCreatingGroup ||
                  !createGroupForm.name.trim() ||
                  !createGroupForm.emailPrefix.trim()
                }
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
              >
                {isCreatingGroup && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Create Group
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 8. Update group name / OU dialog */}
        <Dialog
          open={Boolean(editingGroup)}
          onOpenChange={(open) => {
            if (!open) setEditingGroup(null)
          }}
        >
          <DialogContent className="max-w-md bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Update Group Name
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Update name and organizational unit for{" "}
                <span className="font-mono text-foreground">{editingGroup?.groupEmail}</span>
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium text-foreground">Group Name</Label>
                <Input
                  value={editGroupForm.name}
                  onChange={(e) =>
                    setEditGroupForm((prev) => ({ ...prev, name: e.target.value }))
                  }
                  className="h-control border-border rounded-lg"
                />
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium text-foreground">Organizational Unit</Label>
                <Select
                  value={editGroupForm.orgUnitPath}
                  onValueChange={(val) =>
                    setEditGroupForm((prev) => ({ ...prev, orgUnitPath: val }))
                  }
                >
                  <SelectTrigger className="h-control border-border bg-card rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-card border-border">
                    {allOuOptions.map((ouPath) => (
                      <SelectItem key={ouPath} value={ouPath} className="text-xs font-mono">
                        {ouPath}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setEditingGroup(null)}
                className="h-control px-4 font-medium rounded-lg"
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleUpdateGroupDetails}
                disabled={isUpdatingGroup || !editGroupForm.name.trim()}
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
              >
                {isUpdatingGroup && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Save Changes
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 9. Manage group members dialog */}
        <Dialog
          open={Boolean(membersTargetGroup)}
          onOpenChange={(open) => {
            if (!open) setMembersTargetGroup(null)
          }}
        >
          <DialogContent className="max-w-lg bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Manage Group Members
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Add or remove recipient addresses for{" "}
                <span className="font-mono text-foreground">{membersTargetGroup?.groupEmail}</span>
              </DialogDescription>
            </DialogHeader>

            <div className="p-6 space-y-4">
              {canManageMailService && <div className="space-y-2">
                <Label className="text-xs font-medium text-foreground">Member Address</Label>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Input
                      value={groupMemberInput}
                      onFocus={() => setShowGroupMemberSuggestions(true)}
                      onBlur={() => setTimeout(() => setShowGroupMemberSuggestions(false), 150)}
                      onChange={(e) => {
                        setGroupMemberInput(e.target.value)
                        setShowGroupMemberSuggestions(true)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && groupMemberInput.trim().includes("@") && membersTargetGroup) {
                          e.preventDefault()
                          const clean = groupMemberInput.toLowerCase().trim()
                          const next = Array.from(new Set([...membersTargetGroup.memberEmails, clean]))
                          handleUpdateGroupMembersList(next)
                          setShowGroupMemberSuggestions(false)
                        }
                      }}
                      placeholder="Search directory user or enter email..."
                      className="h-control font-mono border-border rounded-lg w-full"
                    />
                    {showGroupMemberSuggestions && (() => {
                      const q = groupMemberInput.trim().toLowerCase()
                      const existing = new Set((membersTargetGroup?.memberEmails || []).map((m) => m.toLowerCase()))
                      const matches = activeUsers
                        .filter((u) => !existing.has(u.primaryEmail.toLowerCase()))
                        .filter(
                          (u) =>
                            !q ||
                            u.primaryEmail.toLowerCase().includes(q) ||
                            (u.displayName || "").toLowerCase().includes(q)
                        )
                        .slice(0, 6)
                      if (matches.length === 0) return null
                      return (
                        <div className="absolute left-0 right-0 top-full mt-1 z-50 bg-card border border-border rounded-lg shadow-lg max-h-44 overflow-y-auto divide-y divide-border">
                          {matches.map((u) => (
                            <button
                              key={u.id}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault()
                                if (!membersTargetGroup) return
                                const next = Array.from(
                                  new Set([...membersTargetGroup.memberEmails, u.primaryEmail.toLowerCase()])
                                )
                                handleUpdateGroupMembersList(next)
                                setShowGroupMemberSuggestions(false)
                              }}
                              className="w-full px-3 py-2 text-left hover:bg-background flex items-center justify-between gap-2"
                            >
                              <span className="text-xs font-medium text-foreground truncate">
                                {u.displayName || u.firstName || u.primaryEmail.split("@")[0]}
                              </span>
                              <span className="text-[11px] font-mono text-muted-foreground truncate">
                                {u.primaryEmail}
                              </span>
                            </button>
                          ))}
                        </div>
                      )
                    })()}
                  </div>
                  <Button
                    size="sm"
                    disabled={
                      isUpdatingGroupMembers ||
                      !groupMemberInput.trim() ||
                      !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(groupMemberInput.trim())
                    }
                    onClick={() => {
                      if (!membersTargetGroup) return
                      const clean = groupMemberInput.toLowerCase().trim()
                      const next = Array.from(
                        new Set([...membersTargetGroup.memberEmails, clean])
                      )
                      handleUpdateGroupMembersList(next)
                      setShowGroupMemberSuggestions(false)
                    }}
                    className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg shrink-0"
                  >
                    Add Member
                  </Button>
                </div>

                {activeUsers.length > 0 && (
                  <div className="flex items-center gap-1.5 flex-wrap pt-1">
                    <span className="text-xs text-muted-foreground mr-1">Directory:</span>
                    {activeUsers
                      .filter(
                        (u) => !membersTargetGroup?.memberEmails.includes(u.primaryEmail)
                      )
                      .slice(0, 5)
                      .map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          disabled={!canManageMailService || isUpdatingGroupMembers}
                          onClick={() => {
                            if (!membersTargetGroup) return
                            handleUpdateGroupMembersList([
                              ...membersTargetGroup.memberEmails,
                              u.primaryEmail,
                            ])
                          }}
                          className="text-xs font-mono px-2 py-0.5 rounded bg-muted hover:bg-muted/70 text-muted-foreground transition-colors"
                        >
                          + {u.primaryEmail}
                        </button>
                      ))}
                  </div>
                )}
              </div>}

              <div className="space-y-2 max-h-60 overflow-y-auto">
                {membersTargetGroup?.memberEmails.length === 0 ? (
                  <div className="p-6 rounded-lg border border-dashed border-border text-center text-xs text-muted-foreground">
                    No members assigned to this group
                  </div>
                ) : (
                  membersTargetGroup?.memberEmails.map((member) => (
                    <div
                      key={member}
                      className="flex items-center justify-between p-3 rounded-lg border border-border/80 bg-background/40"
                    >
                      <span className="text-xs font-mono text-foreground">{member}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={!canManageMailService || isUpdatingGroupMembers}
                        onClick={() => {
                          if (!membersTargetGroup) return
                          handleUpdateGroupMembersList(
                            membersTargetGroup.memberEmails.filter((m) => m !== member)
                          )
                        }}
                        className="h-7 w-7 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg"
                      >
                        <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>

            <DialogFooter className="p-4 bg-background border-t border-border">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setMembersTargetGroup(null)}
                className="h-control-sm px-4 font-medium rounded-lg"
              >
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 10. Delete group confirmation */}
        <AlertDialog
          open={Boolean(deletingGroup)}
          onOpenChange={(open) => {
            if (!open) setDeletingGroup(null)
          }}
        >
          <AlertDialogContent className="bg-card border border-border rounded-xl max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                Delete Group
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                Permanently remove the group{" "}
                <span className="font-mono text-foreground">{deletingGroup?.groupEmail}</span>.
                Member accounts will not be deleted.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="h-control font-medium rounded-lg">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault()
                  handleConfirmDeleteGroup()
                }}
                disabled={isDeletingGroup}
                className="h-control font-medium bg-destructive text-white hover:bg-destructive/90 rounded-lg"
              >
                {isDeletingGroup && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Delete Group
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* 11. Deactivate email service confirmation */}
        <AlertDialog
          open={isDeactivateConfirmOpen}
          onOpenChange={setIsDeactivateConfirmOpen}
        >
          <AlertDialogContent className="bg-card border border-border rounded-xl max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                Deactivate Email Service
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                Deactivating Email Service for{" "}
                <span className="font-mono text-foreground">{selectedOrg.domain}</span> will immediately pause mail delivery and schedule all mailboxes, aliases, groups, and stored email data for permanent deletion after 14 days. You can reactivate within 14 days to cancel deletion.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="h-control font-medium rounded-lg">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault()
                  handleDeactivateService()
                }}
                disabled={isDeactivating}
                className="h-control font-medium bg-destructive text-white hover:bg-destructive/90 rounded-lg"
              >
                {isDeactivating && (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                )}
                Deactivate Service
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* 12. Bulk Import Users Dialog */}
        <Dialog open={isBulkImportOpen} onOpenChange={setIsBulkImportOpen}>
          <DialogContent className="sm:max-w-xl bg-card p-0 overflow-hidden rounded-xl border border-border">
            <DialogHeader className="p-6 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Bulk Import Email Accounts
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Upload or paste a CSV file with columns:{" "}
                <span className="font-mono text-foreground">
                  firstName,lastName,emailPrefix,password,orgUnitPath
                </span>
              </DialogDescription>
            </DialogHeader>

            <form onSubmit={handleBulkImportSubmit} className="p-6 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 rounded-lg bg-background border border-border/80">
                <div className="space-y-0.5">
                  <p className="text-xs font-medium text-foreground">CSV Template</p>
                  <p className="text-[11px] text-muted-foreground">
                    Includes required <span className="font-mono">password</span> field (min 8 chars, letter + number/symbol).
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleDownloadCsvTemplate}
                  className="h-control-sm px-3 font-medium border-border bg-card hover:bg-background rounded-lg shrink-0"
                >
                  <Download className="w-3.5 h-3.5 mr-1.5 text-muted-foreground" />
                  Download Template
                </Button>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bulk-csv-file" className="text-xs font-medium text-foreground">
                  Upload CSV File
                </Label>
                <Input
                  id="bulk-csv-file"
                  type="file"
                  accept=".csv,text/csv"
                  onChange={handleBulkCsvFileUpload}
                  className="h-control border-border bg-card rounded-lg cursor-pointer"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="bulk-csv-text" className="text-xs font-medium text-foreground">
                    CSV Data
                  </Label>
                  <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
                    {parsedBulkRows.length} {parsedBulkRows.length === 1 ? "account" : "accounts"} detected
                  </span>
                </div>
                <textarea
                  id="bulk-csv-text"
                  value={bulkCsvText}
                  onChange={(e) => setBulkCsvText(e.target.value)}
                  placeholder={"firstName,lastName,emailPrefix,password,orgUnitPath\nAlex,Morgan,alex,TempPass123!,/"}
                  className="w-full min-h-[140px] rounded-lg border border-border bg-card p-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </div>

              {bulkImportErrors.length > 0 && (
                <div className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/40 p-3 space-y-1 max-h-32 overflow-y-auto">
                  <p className="text-xs font-semibold text-rose-900 dark:text-rose-300">
                    Skipped Rows ({bulkImportErrors.length})
                  </p>
                  {bulkImportErrors.map((err, idx) => (
                    <p key={idx} className="text-[11px] text-rose-800 dark:text-rose-300 font-mono">
                      {err}
                    </p>
                  ))}
                </div>
              )}

              {parsedBulkRows.length > 200 && (
                <p className="text-xs font-medium text-rose-700 dark:text-rose-300">
                  Bulk import is limited to 200 accounts per batch ({parsedBulkRows.length} rows detected). Split your CSV into smaller batches.
                </p>
              )}

              <DialogFooter className="pt-2 gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setIsBulkImportOpen(false)}
                  className="h-control font-medium rounded-lg"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={isBulkImporting || parsedBulkRows.length === 0 || parsedBulkRows.length > 200}
                  className="h-control px-4 bg-primary hover:bg-primary/95 text-primary-foreground font-medium rounded-lg"
                >
                  {isBulkImporting && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                  {isBulkImporting ? "Importing..." : `Import ${parsedBulkRows.length || ""} Accounts`}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </DashboardShell>
  )
}
