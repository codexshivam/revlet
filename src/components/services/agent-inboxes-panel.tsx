"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Bot,
  KeyRound,
  Mail,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Copy,
  Check,
  Pause,
  Play,
  Search,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Clock,
  Send,
  FileEdit,
  Eye,
  Ban,
  Inbox,
  XCircle,
  CheckCircle2,
  Code2,
  Webhook,
} from "lucide-react"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { FeatureErrorBoundary } from "@/components/ui/feature-error-boundary"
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { StepUpMfaDialog } from "@/components/security/step-up-mfa-dialog"
import {
  AGENT_SCOPES,
  type AgentActivityAction,
  type AgentActivityStatus,
  type AgentPolicy,
  type AgentScope,
} from "@/lib/agent-inboxes-policy"
import {
  approveAgentDraftAction,
  createAgentAction,
  createAgentApiKeyAction,
  createAgentInboxAction,
  createAgentPodAction,
  createAgentWebhookAction,
  deleteAgentAction,
  deleteAgentPodAction,
  deleteAgentWebhookAction,
  discardAgentDraftAction,
  getAgentInboxesOverviewAction,
  listAgentActivityAction,
  listAgentInboxMessagesAction,
  listAgentWebhookDeliveriesAction,
  replayAgentWebhookDeliveryAction,
  retireAgentInboxAction,
  revokeAgentApiKeyAction,
  testAgentWebhookAction,
  toggleAgentWebhookAction,
  updateAgentAction,
  updateAgentOrgSettingsAction,
} from "@/app/actions/agent-inboxes"
import type { AgentPodRecord } from "@/lib/email/agent-pods"
import type {
  AgentWebhookDeliveryRecord,
  AgentWebhookEvent,
  AgentWebhookRecord,
} from "@/lib/agent-webhooks"
import type {
  AgentActivityRecord,
  AgentApiKeyRecord,
  AgentFolderMessageSummary,
  AgentInboxRecord,
  AgentOrgSettings,
  AgentRecord,
} from "@/lib/email/agents"
import { cn } from "@/lib/utils"

const POLICY_COPY: Record<AgentPolicy, { label: string; detail: string }> = {
  "draft-only": {
    label: "Drafts only (safe mode)",
    detail: "Can read messages and prepare drafts for review. Cannot send emails.",
  },
  allow: {
    label: "Can send & manage",
    detail: "Can perform every allowed action, within approved domains and daily limits.",
  },
  disabled: {
    label: "Turned off",
    detail: "All access keys for this assistant are paused immediately.",
  },
}

const PERMISSION_COPY: Record<AgentScope, { title: string; detail: string }> = {
  "agent:inboxes": {
    title: "Create & retire email addresses",
    detail: "Open new addresses on your domain and remove old ones when finished.",
  },
  "agent:read": {
    title: "Read messages",
    detail: "Search and open emails inside this assistant’s own addresses.",
  },
  "agent:draft": {
    title: "Save drafts for review",
    detail: "Prepare replies for a teammate to check before sending.",
  },
  "agent:send": {
    title: "Send emails",
    detail: "Send messages automatically when sending is enabled for this assistant.",
  },
  "agent:write": {
    title: "Organize mail",
    detail: "Mark messages read, archive, or move them between folders.",
  },
}

const ACTION_OPTIONS: { value: AgentActivityAction; label: string }[] = [
  { value: "inbox.created", label: "Address created" },
  { value: "inbox.retired", label: "Address retired" },
  { value: "email.sent", label: "Email sent" },
  { value: "email.drafted", label: "Draft saved" },
  { value: "email.received", label: "Email received" },
  { value: "email.read", label: "Email opened" },
  { value: "email.updated", label: "Email updated" },
  { value: "key.created", label: "Access key created" },
  { value: "key.revoked", label: "Access key revoked" },
  { value: "policy.blocked", label: "Action blocked" },
  { value: "agent.created", label: "Assistant created" },
  { value: "agent.updated", label: "Settings updated" },
  { value: "agent.paused", label: "Assistant paused" },
  { value: "agent.resumed", label: "Assistant resumed" },
  { value: "agent.deleted", label: "Assistant removed" },
]

function actionIcon(action: AgentActivityAction) {
  switch (action) {
    case "inbox.created":
      return Inbox
    case "inbox.retired":
      return Trash2
    case "email.sent":
      return Send
    case "email.drafted":
      return FileEdit
    case "email.received":
      return Mail
    case "email.read":
      return Eye
    case "key.created":
      return KeyRound
    case "key.revoked":
      return Ban
    case "policy.blocked":
      return ShieldAlert
    case "agent.paused":
      return Pause
    case "agent.resumed":
      return Play
    case "agent.deleted":
      return Trash2
    default:
      return Bot
  }
}

function actionLabel(action: AgentActivityAction) {
  return ACTION_OPTIONS.find((o) => o.value === action)?.label || "Activity"
}

function formatDayHeading(ms: number) {
  const date = new Date(ms)
  const today = new Date()
  const yesterday = new Date(Date.now() - 86_400_000)
  if (date.toDateString() === today.toDateString()) return "Today"
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday"
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

function formatRelativeTime(ms: number | null | undefined) {
  if (!ms) return "Never used"
  const diff = Date.now() - ms
  if (diff < 60_000) return "Just now"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return new Date(ms).toLocaleDateString()
}

const WEBHOOK_EVENT_COPY: { value: AgentWebhookEvent; label: string }[] = [
  { value: "email.received", label: "New email received" },
  { value: "email.sent", label: "Email sent" },
  { value: "email.drafted", label: "Draft saved" },
  { value: "inbox.created", label: "Email address created" },
  { value: "inbox.retired", label: "Email address retired" },
  { value: "policy.blocked", label: "Action blocked by policy" },
]

type PendingStepUp =
  | { type: "toggle_org"; enabled: boolean; defaultPolicy: AgentPolicy }
  | { type: "create_key"; agentId: string; name: string; scopes: AgentScope[]; days: 30 | 90 | 365 | null }
  | { type: "revoke_key"; keyId: string }
  | { type: "create_webhook"; agentId: string; url: string; events: AgentWebhookEvent[] }
  | { type: "delete_webhook"; webhookId: string }
  | { type: "approve_draft"; agentId: string; inboxId: string; draftId: string }
  | { type: "update_policy"; agentId: string; policy: AgentPolicy; allowedRecipientDomains: string[]; maxInboxes: number; dailySendLimit: number }
  | { type: "delete_agent"; agentId: string }

export function AgentInboxesPanel(props: { orgId: string; domain: string }) {
  return (
    <FeatureErrorBoundary key={props.orgId} label="Agent inboxes">
      <AgentInboxesContent {...props} />
    </FeatureErrorBoundary>
  )
}

function AgentInboxesContent({ orgId, domain }: { orgId: string; domain: string }) {
  const { user } = useUser()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [canManage, setCanManage] = useState(false)
  const [orgSettings, setOrgSettings] = useState<AgentOrgSettings>({
    enabled: true,
    defaultPolicy: "draft-only",
    updatedAt: null,
    updatedBy: null,
  })
  const [pods, setPods] = useState<AgentPodRecord[]>([])
  const [selectedPodId, setSelectedPodId] = useState<string>("all")
  const [newPodOpen, setNewPodOpen] = useState(false)
  const [podName, setPodName] = useState("")
  const [podDesc, setPodDesc] = useState("")
  const [agentPodId, setAgentPodId] = useState<string>("none")
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [keys, setKeys] = useState<AgentApiKeyRecord[]>([])
  const [inboxes, setInboxes] = useState<AgentInboxRecord[]>([])
  const [webhooks, setWebhooks] = useState<AgentWebhookRecord[]>([])
  const [events, setEvents] = useState<AgentActivityRecord[]>([])
  const [summary, setSummary] = useState({ activeAgents: 0, totalInboxes: 0, activeKeys: 0, events24h: 0 })

  const [selectedAgentId, setSelectedAgentId] = useState<string>("all")
  const [detailTab, setDetailTab] = useState<"timeline" | "inboxes" | "keys" | "webhooks" | "policy">("timeline")

  // Timeline filters
  const [filterInbox, setFilterInbox] = useState("")
  const [filterAction, setFilterAction] = useState<AgentActivityAction | "">("")
  const [filterStatus, setFilterStatus] = useState<AgentActivityStatus | "">("")
  const [filterWindow, setFilterWindow] = useState<"24h" | "7d" | "30d" | "all">("7d")
  const [filterQuery, setFilterQuery] = useState("")
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null)
  const [loadingTimeline, setLoadingTimeline] = useState(false)

  // Dialog states
  const [connectOpen, setConnectOpen] = useState(false)
  const [copiedEndpoint, setCopiedEndpoint] = useState(false)
  const [newAgentOpen, setNewAgentOpen] = useState(false)
  const [agentName, setAgentName] = useState("")
  const [agentDesc, setAgentDesc] = useState("")
  const [agentPolicy, setAgentPolicy] = useState<AgentPolicy>("draft-only")
  const [agentDomains, setAgentDomains] = useState("")
  const [agentMaxInboxes, setAgentMaxInboxes] = useState("10")
  const [agentDailyCap, setAgentDailyCap] = useState("100")

  const [newInboxOpen, setNewInboxOpen] = useState(false)
  const [inboxPrefix, setInboxPrefix] = useState("")
  const [inboxDisplayName, setInboxDisplayName] = useState("")
  const [inboxTtl, setInboxTtl] = useState("none")
  const [inboxUseSandbox, setInboxUseSandbox] = useState(() => !domain)
  const [retiringInbox, setRetiringInbox] = useState<AgentInboxRecord | null>(null)

  const [newKeyOpen, setNewKeyOpen] = useState(false)
  const [keyName, setKeyName] = useState("")
  const [keyDays, setKeyDays] = useState<"30" | "90" | "365" | "none">("90")
  const [keyScopes, setKeyScopes] = useState<AgentScope[]>(["agent:inboxes", "agent:read", "agent:draft"])
  const [revealedKey, setRevealedKey] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState(false)

  const [newWebhookOpen, setNewWebhookOpen] = useState(false)
  const [webhookUrl, setWebhookUrl] = useState("")
  const [webhookEvents, setWebhookEvents] = useState<AgentWebhookEvent[]>(["email.received", "policy.blocked"])
  const [revealedWebhookSecret, setRevealedWebhookSecret] = useState<string | null>(null)
  const [copiedSecret, setCopiedSecret] = useState(false)

  // Inbox & Draft Approval Viewer state
  const [viewingInbox, setViewingInbox] = useState<AgentInboxRecord | null>(null)
  const [viewerFolder, setViewerFolder] = useState<"drafts" | "inbox" | "sent">("drafts")
  const [viewerMessages, setViewerMessages] = useState<AgentFolderMessageSummary[]>([])
  const [viewerLoading, setViewerLoading] = useState(false)

  // Webhook Delivery Logs state
  const [deliveriesWebhook, setDeliveriesWebhook] = useState<AgentWebhookRecord | null>(null)
  const [deliveries, setDeliveries] = useState<AgentWebhookDeliveryRecord[]>([])
  const [deliveriesLoading, setDeliveriesLoading] = useState(false)

  // Policy edit state
  const [editPolicy, setEditPolicy] = useState<AgentPolicy>("draft-only")
  const [editDomains, setEditDomains] = useState("")
  const [editMaxInboxes, setEditMaxInboxes] = useState("10")
  const [editDailyCap, setEditDailyCap] = useState("100")

  const [pendingStepUp, setPendingStepUp] = useState<PendingStepUp | null>(null)

  const selectedAgent = useMemo(
    () => (selectedAgentId === "all" ? null : agents.find((a) => a.id === selectedAgentId) || null),
    [agents, selectedAgentId]
  )

  useEffect(() => {
    if (selectedAgent) {
      setEditPolicy(selectedAgent.policy)
      setEditDomains(selectedAgent.allowedRecipientDomains.join(", "))
      setEditMaxInboxes(String(selectedAgent.maxInboxes))
      setEditDailyCap(String(selectedAgent.dailySendLimit))
    }
  }, [selectedAgent])

  const loadOverview = useCallback(async () => {
    if (!user) return
    setLoading(true)
    try {
      const token = await user.getIdToken()
      const data = await getAgentInboxesOverviewAction(token, orgId)
      setPods(data.pods || [])
      setAgents(data.agents)
      setKeys(data.keys)
      setInboxes(data.inboxes)
      setWebhooks(data.webhooks || [])
      setEvents(data.events)
      setSummary(data.summary)
      setOrgSettings(data.orgSettings)
      setCanManage(Boolean(data.capabilities?.canManageAgents))
    } catch (err) {
      toast({
        title: "Could not load agent inboxes",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setLoading(false)
    }
  }, [orgId, user])

  useEffect(() => {
    void loadOverview()
  }, [loadOverview])

  const refreshTimeline = useCallback(
    async (overrides?: Partial<{
      agentId: string
      inboxEmail: string
      action: AgentActivityAction | ""
      status: AgentActivityStatus | ""
      window: "24h" | "7d" | "30d" | "all"
      query: string
    }>) => {
      if (!user) return
      setLoadingTimeline(true)
      try {
        const token = await user.getIdToken()
        const targetAgent = overrides?.agentId ?? selectedAgentId
        const win = overrides?.window ?? filterWindow
        const startMs =
          win === "24h"
            ? Date.now() - 86_400_000
            : win === "7d"
              ? Date.now() - 7 * 86_400_000
              : win === "30d"
                ? Date.now() - 30 * 86_400_000
                : undefined
        const res = await listAgentActivityAction(token, orgId, {
          agentId: targetAgent === "all" ? undefined : targetAgent,
          inboxEmail: (overrides?.inboxEmail ?? filterInbox).trim() || undefined,
          action: overrides?.action ?? filterAction,
          status: overrides?.status ?? filterStatus,
          startMs,
          query: (overrides?.query ?? filterQuery).trim() || undefined,
          limit: 120,
        })
        setEvents(res.events)
      } catch (err) {
        toast({
          title: "Could not refresh activity",
          description: err instanceof Error ? err.message : "Please try again.",
          variant: "destructive",
        })
      } finally {
        setLoadingTimeline(false)
      }
    },
    [filterAction, filterInbox, filterQuery, filterStatus, filterWindow, orgId, selectedAgentId, user]
  )

  const handleSelectAgent = (id: string) => {
    setSelectedAgentId(id)
    if (id === "all" && detailTab === "policy") setDetailTab("timeline")
    void refreshTimeline({ agentId: id })
  }

  const handleCreatePod = async () => {
    if (!user || !podName.trim()) return
    setBusy(true)
    try {
      const created = await createAgentPodAction(await user.getIdToken(), orgId, {
        name: podName.trim(),
        description: podDesc.trim() || undefined,
      })
      toast({ title: "Pod created", description: created.name })
      setNewPodOpen(false)
      setPodName("")
      setPodDesc("")
      await loadOverview()
      setSelectedPodId(created.id)
    } catch (err) {
      toast({
        title: "Could not create pod",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleDeletePod = async (pod: AgentPodRecord) => {
    if (!user) return
    setBusy(true)
    try {
      await deleteAgentPodAction(await user.getIdToken(), orgId, pod.id)
      toast({ title: "Pod deleted", description: pod.name })
      if (selectedPodId === pod.id) setSelectedPodId("all")
      await loadOverview()
    } catch (err) {
      toast({
        title: "Could not delete pod",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleCreateAgent = async () => {
    if (!user || !agentName.trim()) return
    setBusy(true)
    try {
      const token = await user.getIdToken()
      const created = await createAgentAction(token, orgId, {
        podId: agentPodId === "none" ? null : agentPodId,
        name: agentName.trim(),
        description: agentDesc.trim(),
        policy: agentPolicy,
        allowedRecipientDomains: agentDomains.split(",").map((d) => d.trim()).filter(Boolean),
        maxInboxes: Number(agentMaxInboxes) || 10,
        dailySendLimit: Number(agentDailyCap) || 100,
      })
      toast({ title: "Assistant created", description: `"${created.name}" is ready to use.` })
      setNewAgentOpen(false)
      setAgentName("")
      setAgentDesc("")
      setAgentDomains("")
      setAgentPodId("none")
      await loadOverview()
      setSelectedAgentId(created.id)
    } catch (err) {
      toast({
        title: "Could not create assistant",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleToggleAgentStatus = async (agent: AgentRecord) => {
    if (!user) return
    setBusy(true)
    try {
      const nextStatus = agent.status === "active" ? "paused" : "active"
      await updateAgentAction(await user.getIdToken(), orgId, agent.id, { status: nextStatus })
      toast({ title: nextStatus === "paused" ? "Assistant paused" : "Assistant resumed" })
      await loadOverview()
    } catch (err) {
      toast({
        title: "Update failed",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleCreateInbox = async () => {
    if (!user || !selectedAgent || !inboxPrefix.trim()) return
    setBusy(true)
    try {
      const created = await createAgentInboxAction(await user.getIdToken(), orgId, {
        agentId: selectedAgent.id,
        emailPrefix: inboxPrefix.trim(),
        displayName: inboxDisplayName.trim() || undefined,
        ttlDays: inboxTtl === "none" ? null : Number(inboxTtl),
        useSandbox: !domain || inboxUseSandbox,
      })
      toast({ title: "Email address created", description: created.primaryEmail })
      setNewInboxOpen(false)
      setInboxPrefix("")
      setInboxDisplayName("")
      setInboxTtl("none")
      await loadOverview()
    } catch (err) {
      toast({
        title: "Could not create email address",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleRetireInbox = async () => {
    if (!user || !retiringInbox) return
    const target = retiringInbox
    setRetiringInbox(null)
    setBusy(true)
    try {
      await retireAgentInboxAction(await user.getIdToken(), orgId, target.agentId, target.id)
      toast({ title: "Email address retired", description: target.primaryEmail })
      await loadOverview()
    } catch (err) {
      toast({
        title: "Could not retire email address",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const executeStepUp = async (stepUpToken: string) => {
    if (!user || !pendingStepUp) return
    const task = pendingStepUp
    setPendingStepUp(null)
    setBusy(true)
    try {
      const idToken = await user.getIdToken()
      if (task.type === "toggle_org") {
        await updateAgentOrgSettingsAction(
          idToken,
          orgId,
          { enabled: task.enabled, defaultPolicy: task.defaultPolicy },
          stepUpToken
        )
        toast({
          title: task.enabled ? "Agent access turned on" : "Agent access turned off",
          description: task.enabled
            ? "Active assistants can use their email addresses again."
            : "All automated assistant access keys are now blocked.",
        })
      } else if (task.type === "create_key") {
        const res = await createAgentApiKeyAction(
          idToken,
          orgId,
          { agentId: task.agentId, name: task.name, scopes: task.scopes, days: task.days },
          stepUpToken
        )
        setRevealedKey(res.key)
        setNewKeyOpen(false)
        setKeyName("")
        toast({ title: "Access key created", description: "Copy it now—it will not be shown again." })
      } else if (task.type === "revoke_key") {
        await revokeAgentApiKeyAction(idToken, orgId, task.keyId, stepUpToken)
        toast({ title: "Access key revoked" })
      } else if (task.type === "create_webhook") {
        const res = await createAgentWebhookAction(
          idToken,
          orgId,
          { agentId: task.agentId, url: task.url, events: task.events },
          stepUpToken
        )
        setRevealedWebhookSecret(res.secret)
        setNewWebhookOpen(false)
        setWebhookUrl("")
        toast({ title: "Webhook added", description: "Save the signing secret—it is shown only once." })
      } else if (task.type === "delete_webhook") {
        await deleteAgentWebhookAction(idToken, orgId, task.webhookId, stepUpToken)
        toast({ title: "Webhook removed" })
      } else if (task.type === "approve_draft") {
        await approveAgentDraftAction(idToken, orgId, task.agentId, task.inboxId, task.draftId, stepUpToken)
        toast({ title: "Draft approved & sent" })
        if (viewingInbox) void openInboxViewer(viewingInbox, viewerFolder)
      } else if (task.type === "update_policy") {
        await updateAgentAction(
          idToken,
          orgId,
          task.agentId,
          {
            policy: task.policy,
            allowedRecipientDomains: task.allowedRecipientDomains,
            maxInboxes: task.maxInboxes,
            dailySendLimit: task.dailySendLimit,
          },
          stepUpToken
        )
        toast({ title: "Permissions saved" })
      } else if (task.type === "delete_agent") {
        await deleteAgentAction(idToken, orgId, task.agentId, stepUpToken)
        toast({ title: "Assistant removed" })
        setSelectedAgentId("all")
      }
      await loadOverview()
    } catch (err) {
      toast({
        title: "Action could not be completed",
        description: err instanceof Error ? err.message : "Please verify your permissions and try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const visibleInboxes = useMemo(
    () => (selectedAgent ? inboxes.filter((i) => i.agentId === selectedAgent.id) : inboxes),
    [inboxes, selectedAgent]
  )

  const visibleKeys = useMemo(
    () => (selectedAgent ? keys.filter((k) => k.agentId === selectedAgent.id) : keys),
    [keys, selectedAgent]
  )

  const visibleWebhooks = useMemo(
    () => (selectedAgent ? webhooks.filter((w) => w.agentId === selectedAgent.id) : webhooks),
    [webhooks, selectedAgent]
  )

  const groupedEvents = useMemo(() => {
    const groups: { label: string; items: AgentActivityRecord[] }[] = []
    for (const ev of events) {
      const label = formatDayHeading(ev.createdAt)
      const last = groups[groups.length - 1]
      if (!last || last.label !== label) {
        groups.push({ label, items: [ev] })
      } else {
        last.items.push(ev)
      }
    }
    return groups
  }, [events])

  const openInboxViewer = async (inbox: AgentInboxRecord, folder: "drafts" | "inbox" | "sent" = "drafts") => {
    if (!user) return
    setViewingInbox(inbox)
    setViewerFolder(folder)
    setViewerLoading(true)
    try {
      const res = await listAgentInboxMessagesAction(await user.getIdToken(), orgId, inbox.agentId, inbox.id, folder)
      if (!res.ok) {
        setViewerMessages([])
        toast({
          title: "Could not load mailbox",
          description: res.error,
          variant: "destructive",
        })
        return
      }
      setViewerMessages(res.messages)
    } catch {
      setViewerMessages([])
      toast({
        title: "Could not load mailbox",
        description: "This inbox could not be loaded right now. Please try again.",
        variant: "destructive",
      })
    } finally {
      setViewerLoading(false)
    }
  }

  const openDeliveries = async (wh: AgentWebhookRecord) => {
    if (!user) return
    setDeliveriesWebhook(wh)
    setDeliveriesLoading(true)
    try {
      const rows = await listAgentWebhookDeliveriesAction(await user.getIdToken(), orgId, wh.id)
      setDeliveries(rows)
    } catch (err) {
      setDeliveries([])
      toast({
        title: "Could not load delivery logs",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setDeliveriesLoading(false)
    }
  }

  const apiEndpoint = "https://mail.revlet.me/api/agent/v1"

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-96 rounded-xl" />
      </div>
    )
  }

  return (
    <div className="w-full space-y-6 text-sm">
      {/* Main Header Card — matches Users & Alias and Shared Inboxes */}
      <div className="rounded-xl border border-border/80 bg-card overflow-hidden">
        <div className="flex flex-wrap items-start justify-between gap-3 p-4 sm:p-5">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">Agent Inboxes</h2>
            <p className="text-sm text-muted-foreground max-w-2xl">
              Create email addresses for automated assistants, choose what they can send, and follow every action on a timeline.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0 w-full sm:w-auto">
            <Button
              variant="outline"
              size="sm"
              className="min-h-control-lg px-3 rounded-lg"
              onClick={() => setConnectOpen(true)}
            >
              <Code2 className="h-4 w-4 mr-1.5" strokeWidth={1.5} />
              Connect an app
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="h-11 w-11 rounded-lg"
              onClick={() => void loadOverview()}
              disabled={busy}
              aria-label="Refresh agent inboxes"
            >
              <RefreshCw className={cn("h-4 w-4", busy && "animate-spin")} strokeWidth={1.5} />
            </Button>
            {canManage && (
              <Button
                className="min-h-control-lg flex-1 sm:flex-none rounded-lg"
                onClick={() => setNewAgentOpen(true)}
              >
                <Plus className="h-4 w-4 mr-2" strokeWidth={1.5} />
                New assistant
              </Button>
            )}
          </div>
        </div>

        {/* Toolbar row — matches Users & Alias */}
        <div className="p-4 border-y border-border/80 bg-background/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {(pods.length > 0 || canManage) && (
              <>
                <span className="text-xs font-medium text-muted-foreground mr-1">Group</span>
                <button
                  type="button"
                  onClick={() => setSelectedPodId("all")}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                    selectedPodId === "all"
                      ? "border-foreground/30 bg-card text-foreground font-medium"
                      : "border-border/70 bg-transparent text-muted-foreground hover:text-foreground"
                  )}
                >
                  All
                </button>
                {pods.map((pod) => (
                  <div
                    key={pod.id}
                    className={cn(
                      "inline-flex items-center rounded-lg border text-xs transition-colors",
                      selectedPodId === pod.id
                        ? "border-foreground/30 bg-card text-foreground font-medium"
                        : "border-border/70 bg-transparent text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedPodId(pod.id)}
                      className="px-2.5 py-1.5"
                    >
                      {pod.name}
                      <span className="ml-1.5 text-[11px] opacity-70 tabular-nums">
                        {pod.agentCount ?? 0}
                      </span>
                    </button>
                    {canManage && (pod.agentCount ?? 0) === 0 && (pod.inboxCount ?? 0) === 0 && (
                      <button
                        type="button"
                        title="Delete empty group"
                        aria-label={`Delete empty group ${pod.name}`}
                        onClick={() => void handleDeletePod(pod)}
                        className="pr-2 pl-0.5 py-1.5 text-muted-foreground hover:text-foreground"
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
                {canManage && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 px-2.5 text-xs rounded-lg bg-card"
                    onClick={() => setNewPodOpen(true)}
                  >
                    <Plus className="h-3.5 w-3.5 mr-1" />
                    New group
                  </Button>
                )}
              </>
            )}
          </div>

          {canManage && (
            <div className="flex items-center gap-2.5 shrink-0">
              <span className="text-xs font-medium text-foreground">
                {orgSettings.enabled ? "Assistants enabled" : "Assistants paused"}
              </span>
              <Switch
                checked={orgSettings.enabled}
                disabled={busy}
                aria-label="Toggle organization agent access"
                onCheckedChange={(checked) =>
                  setPendingStepUp({
                    type: "toggle_org",
                    enabled: checked,
                    defaultPolicy: orgSettings.defaultPolicy,
                  })
                }
              />
            </div>
          )}
        </div>

        {/* Summary Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-x divide-y lg:divide-y-0 bg-card">
          {[
            { label: "Active assistants", value: summary.activeAgents },
            { label: "Email addresses", value: summary.totalInboxes },
            { label: "Active access keys", value: summary.activeKeys },
            { label: "Actions (24h)", value: summary.events24h },
          ].map((stat) => (
            <div key={stat.label} className="px-4 sm:px-5 py-3.5">
              <p className="text-xs text-muted-foreground">{stat.label}</p>
              <p className="text-xl font-semibold text-foreground mt-0.5 tabular-nums">{stat.value}</p>
            </div>
          ))}
        </div>
      </div>

      {!orgSettings.enabled && (
        <div className="rounded-xl border border-border/80 bg-muted/50 px-4 py-3 flex items-center gap-3 text-xs sm:text-sm text-foreground">
          <ShieldAlert className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>
            Agent access is paused for this organization. Automated assistants cannot read or send email until you turn it back on.
          </span>
        </div>
      )}

      {!canManage && (
        <p className="text-xs text-muted-foreground">
          You have view-only access to Agent Inboxes. Contact an organization or email administrator to make changes.
        </p>
      )}

      {/* Split Workspace */}
      <div className="grid items-start gap-6 xl:grid-cols-[270px_minmax(0,1fr)]">
        {/* Left: Assistants List */}
        <aside className="rounded-xl border border-border/80 bg-card overflow-hidden">
          <div className="px-4 py-3 border-b border-border/80 bg-background/40 flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">Assistants</span>
            <span className="text-xs text-muted-foreground tabular-nums">{agents.length}</span>
          </div>
          <div className="divide-y divide-border/70">
            <button
              type="button"
              onClick={() => handleSelectAgent("all")}
              className={cn(
                "w-full text-left px-4 py-3 transition-colors hover:bg-muted/50",
                selectedAgentId === "all" && "bg-muted/70"
              )}
            >
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">All assistants</span>
                <span className="text-xs text-muted-foreground tabular-nums">{summary.totalInboxes}</span>
              </div>
              <p className="text-xs text-muted-foreground mt-0.5">Full organization timeline</p>
            </button>

            {agents.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground space-y-2.5">
                <p>No assistants yet.</p>
                {canManage && (
                  <Button size="sm" variant="outline" onClick={() => setNewAgentOpen(true)}>
                    Create first assistant
                  </Button>
                )}
              </div>
            ) : (
              agents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => handleSelectAgent(agent.id)}
                  className={cn(
                    "w-full text-left px-4 py-3 transition-colors hover:bg-muted/50",
                    selectedAgentId === agent.id && "bg-muted/70"
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground truncate">{agent.name}</span>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {agent.status === "active" ? "Active" : "Paused"}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-1 truncate">
                    {POLICY_COPY[agent.policy].label} · {agent.inboxCount ?? 0} address{(agent.inboxCount ?? 0) === 1 ? "" : "es"}
                  </p>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Right: Workspace Tabs */}
        <section className="rounded-xl border border-border/80 bg-card min-w-0 overflow-hidden">
          {selectedAgent && (
            <div className="px-4 sm:px-5 py-4 border-b border-border/80 bg-background/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-foreground truncate">{selectedAgent.name}</h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {selectedAgent.description || POLICY_COPY[selectedAgent.policy].detail}
                </p>
              </div>
              {canManage && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleToggleAgentStatus(selectedAgent)}
                  >
                    {selectedAgent.status === "active" ? (
                      <>
                        <Pause className="h-3.5 w-3.5 mr-1.5" />
                        Pause
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5 mr-1.5" />
                        Resume
                      </>
                    )}
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => setNewInboxOpen(true)}>
                    <Plus className="h-3.5 w-3.5 mr-1.5" />
                    Add email
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => setNewKeyOpen(true)}>
                    <KeyRound className="h-3.5 w-3.5 mr-1.5" />
                    New key
                  </Button>
                </div>
              )}
            </div>
          )}

          <Tabs value={detailTab} onValueChange={(v) => setDetailTab(v as typeof detailTab)} className="w-full">
            <div className="px-4 sm:px-5 pt-2 border-b border-border/80">
              <TabsList className="bg-transparent p-0 h-auto gap-5 overflow-x-auto max-w-full">
                {[
                  { id: "timeline", label: "Activity" },
                  { id: "inboxes", label: `Email addresses (${visibleInboxes.filter((i) => i.status === "active").length})` },
                  { id: "keys", label: `Access keys (${visibleKeys.filter((k) => k.revokedAt === null).length})` },
                  { id: "webhooks", label: `Webhooks (${visibleWebhooks.length})` },
                  ...(selectedAgent ? [{ id: "policy", label: "Permissions" }] : []),
                ].map((t) => (
                  <TabsTrigger
                    key={t.id}
                    value={t.id}
                    className="rounded-none border-b-2 border-transparent px-0.5 pb-2.5 pt-1.5 text-sm data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none"
                  >
                    {t.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>

            {/* Activity Timeline */}
            <TabsContent value="timeline" className="mt-0 p-4 sm:p-5 space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
                <div className="lg:col-span-2 relative">
                  <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                  <Input
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.target.value)}
                    placeholder="Search person, subject, or action…"
                    className="pl-8 h-9 text-xs"
                  />
                </div>
                <Input
                  value={filterInbox}
                  onChange={(e) => setFilterInbox(e.target.value)}
                  placeholder="Email address"
                  className="h-9 text-xs"
                />
                <Select
                  value={filterAction || "all"}
                  onValueChange={(v) => setFilterAction(v === "all" ? "" : (v as AgentActivityAction))}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue placeholder="All actions" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All actions</SelectItem>
                    {ACTION_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={filterStatus || "all"}
                  onValueChange={(v) => setFilterStatus(v === "all" ? "" : (v as AgentActivityStatus))}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue placeholder="All results" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All results</SelectItem>
                    <SelectItem value="ok">Completed</SelectItem>
                    <SelectItem value="blocked">Blocked</SelectItem>
                    <SelectItem value="error">Failed</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={filterWindow} onValueChange={(v) => setFilterWindow(v as typeof filterWindow)}>
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="24h">Last 24 hours</SelectItem>
                    <SelectItem value="7d">Last 7 days</SelectItem>
                    <SelectItem value="30d">Last 30 days</SelectItem>
                    <SelectItem value="all">All time</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={() => void refreshTimeline()} disabled={loadingTimeline}>
                  {loadingTimeline ? <RefreshCw className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Search className="h-3.5 w-3.5 mr-1.5" />}
                  Apply filters
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setFilterInbox("")
                    setFilterAction("")
                    setFilterStatus("")
                    setFilterWindow("7d")
                    setFilterQuery("")
                    void refreshTimeline({ inboxEmail: "", action: "", status: "", window: "7d", query: "" })
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                  Reset
                </Button>
              </div>

              {groupedEvents.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-1">
                  <Clock className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No activity yet</p>
                  <p className="text-xs">Created addresses, access keys, drafts, and sent emails appear here automatically.</p>
                </div>
              ) : (
                <div className="space-y-6">
                  {groupedEvents.map((group) => (
                    <div key={group.label} className="space-y-3">
                      <h4 className="text-xs font-semibold text-muted-foreground">{group.label}</h4>
                      <div className="relative pl-6 space-y-2.5 before:absolute before:left-[11px] before:top-2 before:bottom-2 before:w-px before:bg-border">
                        {group.items.map((ev) => {
                          const Icon = actionIcon(ev.action)
                          const expanded = expandedEventId === ev.id
                          const toValue = Array.isArray(ev.metadata?.to)
                            ? ev.metadata.to.join(", ")
                            : typeof ev.metadata?.to === "string"
                              ? ev.metadata.to
                              : null
                          return (
                            <div key={ev.id} className="relative">
                              <span className="absolute -left-6 top-2.5 h-6 w-6 rounded-full border border-border bg-card flex items-center justify-center text-muted-foreground ring-4 ring-card">
                                <Icon className="h-3 w-3" />
                              </span>
                              <div className="rounded-lg border border-border/80 bg-background p-3">
                                <button
                                  type="button"
                                  onClick={() => setExpandedEventId(expanded ? null : ev.id)}
                                  className="w-full text-left flex items-start justify-between gap-3"
                                >
                                  <div className="min-w-0 space-y-1">
                                    <p className="text-sm font-medium text-foreground break-words">{ev.summary}</p>
                                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                      <span className="font-medium text-foreground">{ev.agentName}</span>
                                      {ev.inboxEmail && <span>{ev.inboxEmail}</span>}
                                      <span className="tabular-nums">
                                        {new Date(ev.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                                      </span>
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <span
                                      className={cn(
                                        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                                        ev.status === "ok"
                                          ? "bg-muted text-foreground"
                                          : ev.status === "blocked"
                                            ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                                            : "bg-rose-500/10 text-rose-700 dark:text-rose-400"
                                      )}
                                    >
                                      {ev.status === "ok" ? (
                                        <CheckCircle2 className="h-3 w-3" />
                                      ) : (
                                        <XCircle className="h-3 w-3" />
                                      )}
                                      {ev.status === "ok" ? "Completed" : ev.status === "blocked" ? "Blocked" : "Failed"}
                                    </span>
                                    {expanded ? (
                                      <ChevronDown className="h-4 w-4 text-muted-foreground" />
                                    ) : (
                                      <ChevronRight className="h-4 w-4 text-muted-foreground" />
                                    )}
                                  </div>
                                </button>
                                {expanded && (
                                  <div className="mt-3 pt-3 border-t border-border/70 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-xs">
                                    <div><span className="text-muted-foreground">Action:</span> <span className="font-medium">{actionLabel(ev.action)}</span></div>
                                    <div><span className="text-muted-foreground">Assistant:</span> <span className="font-medium">{ev.agentName}</span></div>
                                    {ev.inboxEmail && (
                                      <div><span className="text-muted-foreground">Email address:</span> <span className="font-medium">{ev.inboxEmail}</span></div>
                                    )}
                                    {toValue && (
                                      <div><span className="text-muted-foreground">Recipient:</span> <span className="font-medium break-all">{toValue}</span></div>
                                    )}
                                    {typeof ev.metadata?.subject === "string" && ev.metadata.subject && (
                                      <div className="sm:col-span-2"><span className="text-muted-foreground">Subject:</span> <span className="font-medium">{ev.metadata.subject}</span></div>
                                    )}
                                    {ev.actorEmail && (
                                      <div><span className="text-muted-foreground">Performed by:</span> <span className="font-medium">{ev.actorEmail}</span></div>
                                    )}
                                    {typeof ev.metadata?.reason === "string" && (
                                      <div><span className="text-muted-foreground">Reason:</span> <span className="font-medium">{ev.metadata.reason.replaceAll("_", " ")}</span></div>
                                    )}
                                    <details className="sm:col-span-2 mt-1">
                                      <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Show technical IDs</summary>
                                      <pre className="mt-2 rounded-md bg-muted p-2.5 text-[11px] font-mono overflow-x-auto text-muted-foreground">
                                        {JSON.stringify({ eventId: ev.id, agentId: ev.agentId, apiKeyId: ev.apiKeyId, metadata: ev.metadata }, null, 2)}
                                      </pre>
                                    </details>
                                  </div>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            {/* Email Addresses Tab */}
            <TabsContent value="inboxes" className="mt-0 p-4 sm:p-5 space-y-4">
              {visibleInboxes.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-2">
                  <Inbox className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No email addresses yet</p>
                  <p className="text-xs">Select an assistant and add an address like onboarding@{domain || "your-domain.com"}.</p>
                </div>
              ) : (
                <div className="divide-y divide-border/70 rounded-lg border border-border/80">
                  {visibleInboxes.map((inbox) => (
                    <div key={inbox.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-medium text-foreground truncate">{inbox.primaryEmail}</p>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {inbox.displayName} · Created {new Date(inbox.createdAt).toLocaleDateString()}
                          {inbox.ttlExpiresAt ? ` · Auto-deletes ${new Date(inbox.ttlExpiresAt).toLocaleDateString()}` : " · Kept indefinitely"}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-foreground">
                          {inbox.status === "active" ? "Active" : "Retired"}
                        </span>
                        {inbox.status === "active" && (
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => void openInboxViewer(inbox, "drafts")}>
                            <Eye className="h-3.5 w-3.5 mr-1.5" />
                            Open inbox &amp; drafts
                          </Button>
                        )}
                        {canManage && inbox.status === "active" && (
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRetiringInbox(inbox)}>
                            <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                            Retire
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            {/* Access Keys Tab */}
            <TabsContent value="keys" className="mt-0 p-4 sm:p-5 space-y-4">
              {visibleKeys.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-2">
                  <KeyRound className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No access keys yet</p>
                  <p className="text-xs">Select an assistant to create a key so your app or automation can connect safely.</p>
                </div>
              ) : (
                <div className="divide-y divide-border/70 rounded-lg border border-border/80">
                  {visibleKeys.map((k) => {
                    const revoked = k.revokedAt !== null
                    const expired = k.expiresAt !== null && k.expiresAt <= Date.now()
                    return (
                      <div key={k.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">{k.name}</span>
                            <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono text-muted-foreground">{k.keyPrefix}</code>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {k.scopes.map((s) => PERMISSION_COPY[s]?.title || s).join(" · ")}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            Last used: {formatRelativeTime(k.lastUsedAt)} · Created {new Date(k.createdAt).toLocaleDateString()}
                            {k.expiresAt ? ` · Expires ${new Date(k.expiresAt).toLocaleDateString()}` : " · No expiration"}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            className={cn(
                              "rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                              revoked || expired
                                ? "bg-rose-500/10 text-rose-700 dark:text-rose-400"
                                : "bg-muted text-foreground"
                            )}
                          >
                            {revoked ? "Revoked" : expired ? "Expired" : "Active"}
                          </span>
                          {canManage && !revoked && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => setPendingStepUp({ type: "revoke_key", keyId: k.id })}
                            >
                              Revoke
                            </Button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </TabsContent>

            {/* Webhooks Tab */}
            <TabsContent value="webhooks" className="mt-0 p-4 sm:p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  Get instant HTTPS notifications whenever an assistant receives mail, sends a message, or hits a safety rule.
                </p>
                {canManage && selectedAgent && (
                  <Button size="sm" variant="outline" onClick={() => setNewWebhookOpen(true)}>
                    <Plus className="h-3.5 w-3.5 mr-1.5" />
                    Add webhook
                  </Button>
                )}
              </div>
              {visibleWebhooks.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-2">
                  <Webhook className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No webhooks yet</p>
                  <p className="text-xs">
                    {selectedAgent
                      ? "Add an HTTPS endpoint to receive real-time alerts."
                      : "Select an assistant first to add a webhook endpoint."}
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-border/70 rounded-lg border border-border/80">
                  {visibleWebhooks.map((wh) => (
                    <div key={wh.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <p className="font-medium text-foreground break-all">{wh.url}</p>
                        <p className="text-xs text-muted-foreground">
                          {wh.events.map((ev) => WEBHOOK_EVENT_COPY.find((e) => e.value === ev)?.label || ev).join(" · ")}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Secret <code className="font-mono">{wh.secretPrefix}</code>
                          {wh.lastDeliveryAt ? ` · Last delivery ${formatRelativeTime(wh.lastDeliveryAt)} (${wh.lastStatusCode ?? "failed"})` : " · No deliveries yet"}
                          {wh.failureCount > 0 ? ` · ${wh.failureCount} failed` : ""}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <span className="rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-medium text-foreground">
                          {wh.enabled ? "Active" : "Paused"}
                        </span>
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void openDeliveries(wh)}>
                          Deliveries
                        </Button>
                        {canManage && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={async () => {
                                if (!user) return
                                setBusy(true)
                                try {
                                  const res = await testAgentWebhookAction(await user.getIdToken(), orgId, wh.id)
                                  toast({
                                    title: res.ok ? "Test delivered" : "Test delivery failed",
                                    description: res.ok ? `Endpoint responded with ${res.statusCode}.` : (res.error || `Status ${res.statusCode ?? "unreachable"}.`),
                                    variant: res.ok ? "default" : "destructive",
                                  })
                                  await loadOverview()
                                } finally {
                                  setBusy(false)
                                }
                              }}
                            >
                              Send test
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={async () => {
                                if (!user) return
                                setBusy(true)
                                try {
                                  await toggleAgentWebhookAction(await user.getIdToken(), orgId, wh.id, !wh.enabled)
                                  await loadOverview()
                                } finally {
                                  setBusy(false)
                                }
                              }}
                            >
                              {wh.enabled ? "Pause" : "Resume"}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => setPendingStepUp({ type: "delete_webhook", webhookId: wh.id })}
                            >
                              Remove
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>

            {/* Permissions & Limits Tab */}
            {selectedAgent && (
              <TabsContent value="policy" className="mt-0 p-4 sm:p-5 space-y-6 max-w-2xl">
                {selectedAgent.autoPausedReason && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 text-sm text-amber-200 space-y-1">
                    <p className="font-medium">Assistant auto-paused for deliverability protection</p>
                    <p className="text-xs text-amber-200/90">
                      {selectedAgent.autoPausedReason}. Monthly stats:{" "}
                      {selectedAgent.reputation?.bounceRate ?? 0}% bounce ({selectedAgent.reputation?.bounces ?? 0}),{" "}
                      {selectedAgent.reputation?.complaintRate ?? 0}% complaint ({selectedAgent.reputation?.complaints ?? 0}).
                    </p>
                  </div>
                )}
                <div className="space-y-2.5">
                  <Label className="text-sm font-medium">What this assistant can do</Label>
                  <fieldset disabled={!canManage} className="divide-y divide-border/70 rounded-lg border border-border/80">
                    {(["draft-only", "allow", "disabled"] as const).map((mode) => (
                      <label key={mode} className="flex items-start gap-3 p-3.5 cursor-pointer">
                        <input
                          type="radio"
                          name="agent-policy"
                          value={mode}
                          checked={editPolicy === mode}
                          onChange={() => setEditPolicy(mode)}
                          className="mt-1 accent-foreground"
                        />
                        <span>
                          <span className="font-medium text-foreground">{POLICY_COPY[mode].label}</span>
                          <span className="block text-xs text-muted-foreground mt-0.5">{POLICY_COPY[mode].detail}</span>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="agent-allowlist">Approved recipient domains (optional)</Label>
                  <Input
                    id="agent-allowlist"
                    disabled={!canManage}
                    value={editDomains}
                    onChange={(e) => setEditDomains(e.target.value)}
                    placeholder="acme.com, partner.org"
                  />
                  <p className="text-xs text-muted-foreground">
                    Leave blank to allow sending to any domain. Add comma-separated domains to restrict outgoing mail.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="agent-max-inboxes">Maximum email addresses</Label>
                    <Input
                      id="agent-max-inboxes"
                      disabled={!canManage}
                      type="number"
                      min={1}
                      max={500}
                      value={editMaxInboxes}
                      onChange={(e) => setEditMaxInboxes(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="agent-daily-cap">Daily sending limit</Label>
                    <Input
                      id="agent-daily-cap"
                      disabled={!canManage}
                      type="number"
                      min={0}
                      max={5000}
                      value={editDailyCap}
                      onChange={(e) => setEditDailyCap(e.target.value)}
                    />
                  </div>
                </div>

                {canManage && (
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-border/80">
                    <Button
                      disabled={busy}
                      onClick={() =>
                        setPendingStepUp({
                          type: "update_policy",
                          agentId: selectedAgent.id,
                          policy: editPolicy,
                          allowedRecipientDomains: editDomains.split(",").map((d) => d.trim()).filter(Boolean),
                          maxInboxes: Number(editMaxInboxes) || 10,
                          dailySendLimit: Number(editDailyCap) || 100,
                        })
                      }
                    >
                      <ShieldCheck className="h-4 w-4 mr-1.5" />
                      Save changes
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={busy}
                      onClick={() => setPendingStepUp({ type: "delete_agent", agentId: selectedAgent.id })}
                    >
                      <Trash2 className="h-4 w-4 mr-1.5" />
                      Remove assistant
                    </Button>
                  </div>
                )}
              </TabsContent>
            )}
          </Tabs>
        </section>
      </div>

      {/* Connect an app (Developer quickstart tucked cleanly away) */}
      <Dialog open={connectOpen} onOpenChange={setConnectOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Connect an app or automation</DialogTitle>
            <DialogDescription>
              Share these details with your developer to create email addresses, read replies, and send mail using an assistant’s access key.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 text-xs">
            <div className="space-y-1.5">
              <p className="font-medium text-foreground">Base URL</p>
              <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2">
                <code className="flex-1 break-all font-mono">{apiEndpoint}</code>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Copy base URL"
                  onClick={async () => {
                    await navigator.clipboard.writeText(apiEndpoint)
                    setCopiedEndpoint(true)
                    setTimeout(() => setCopiedEndpoint(false), 2000)
                  }}
                >
                  {copiedEndpoint ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <p className="font-medium text-foreground">Example: create an email address</p>
              <pre className="rounded-lg bg-muted p-3 font-mono overflow-x-auto leading-relaxed">
{`curl -X POST ${apiEndpoint}/inboxes \\
  -H "Authorization: Bearer rv_ag_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"emailPrefix":"onboarding","ttlDays":30}'`}
              </pre>
            </div>
            <p className="text-muted-foreground">
              Available endpoints: <code className="font-mono">/inboxes</code>, <code className="font-mono">/inboxes/:id/messages?extract=codes</code>, <code className="font-mono">/inboxes/:id/messages/:msgId</code>, <code className="font-mono">/inboxes/:id/threads/:threadId</code>, <code className="font-mono">/inboxes/:id/drafts</code>, <code className="font-mono">/inboxes/:id/send</code>, and <code className="font-mono">/inboxes/:id/events</code>.
            </p>
            <p className="text-muted-foreground">
              OpenAPI 3.1 spec: <a href={`${apiEndpoint}/openapi.json`} target="_blank" rel="noopener noreferrer" className="underline text-foreground font-mono">{apiEndpoint}/openapi.json</a>
            </p>
          </div>
          <DialogFooter>
            <Button onClick={() => setConnectOpen(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create Assistant Dialog */}
      <Dialog open={newAgentOpen} onOpenChange={setNewAgentOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New assistant</DialogTitle>
            <DialogDescription>
              Set up a named profile to group email addresses, access keys, safety rules, and activity logs.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-agent-name">Name</Label>
              <Input
                id="new-agent-name"
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                placeholder="e.g. Onboarding Assistant"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-agent-desc">What it’s used for (optional)</Label>
              <Input
                id="new-agent-desc"
                value={agentDesc}
                onChange={(e) => setAgentDesc(e.target.value)}
                placeholder="Handles signup codes and prepares welcome replies"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Default permission</Label>
                <Select value={agentPolicy} onValueChange={(v) => setAgentPolicy(v as AgentPolicy)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="draft-only">Drafts only (safe mode)</SelectItem>
                    <SelectItem value="allow">Can send &amp; manage</SelectItem>
                    <SelectItem value="disabled">Turned off</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-agent-max">Max email addresses</Label>
                <Input id="new-agent-max" type="number" min={1} max={500} value={agentMaxInboxes} onChange={(e) => setAgentMaxInboxes(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="new-agent-cap">Daily sending limit</Label>
                <Input id="new-agent-cap" type="number" min={0} max={5000} value={agentDailyCap} onChange={(e) => setAgentDailyCap(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-agent-domains">Approved domains (optional)</Label>
                <Input id="new-agent-domains" value={agentDomains} onChange={(e) => setAgentDomains(e.target.value)} placeholder="acme.com, partner.org" />
              </div>
            </div>
            {pods.length > 0 && (
              <div className="space-y-1.5">
                <Label>Pod (optional)</Label>
                <Select value={agentPodId} onValueChange={setAgentPodId}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No pod (org-wide)</SelectItem>
                    {pods.map((pod) => (
                      <SelectItem key={pod.id} value={pod.id}>{pod.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewAgentOpen(false)}>Cancel</Button>
            <Button onClick={() => void handleCreateAgent()} disabled={busy || !agentName.trim()}>
              Create assistant
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* New Pod Dialog */}
      <Dialog open={newPodOpen} onOpenChange={setNewPodOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New pod</DialogTitle>
            <DialogDescription>
              Group assistants and email addresses by customer, tenant, or environment.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-pod-name">Pod name</Label>
              <Input
                id="new-pod-name"
                value={podName}
                onChange={(e) => setPodName(e.target.value)}
                placeholder="Acme Tenant"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-pod-desc">Description (optional)</Label>
              <Input
                id="new-pod-desc"
                value={podDesc}
                onChange={(e) => setPodDesc(e.target.value)}
                placeholder="Isolated inboxes for Acme Corp"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewPodOpen(false)}>Cancel</Button>
            <Button onClick={() => void handleCreatePod()} disabled={busy || !podName.trim()}>
              Create pod
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add Email Address Dialog */}
      <Dialog open={newInboxOpen} onOpenChange={setNewInboxOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add email address</DialogTitle>
            <DialogDescription>
              Create a dedicated address for {selectedAgent?.name}. Use the instant sandbox without DNS, or your verified custom domain.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label>Domain</Label>
              <Select
                value={!domain || inboxUseSandbox ? "sandbox" : "custom"}
                onValueChange={(v) => setInboxUseSandbox(v === "sandbox")}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {domain && (
                    <SelectItem value="custom">@{domain} (Custom domain)</SelectItem>
                  )}
                  <SelectItem value="sandbox">@agents.revlet.me (Instant sandbox · up to 3 addresses, 100/day)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="inbox-prefix">Address</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="inbox-prefix"
                  value={inboxPrefix}
                  onChange={(e) => setInboxPrefix(e.target.value)}
                  placeholder="onboarding"
                />
                <span className="text-xs text-muted-foreground shrink-0">
                  @{!domain || inboxUseSandbox ? "agents.revlet.me" : domain}
                </span>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="inbox-display">Sender name (optional)</Label>
              <Input
                id="inbox-display"
                value={inboxDisplayName}
                onChange={(e) => setInboxDisplayName(e.target.value)}
                placeholder="Onboarding Assistant"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Auto-delete after</Label>
              <Select value={inboxTtl} onValueChange={setInboxTtl}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Keep forever</SelectItem>
                  <SelectItem value="7">7 days</SelectItem>
                  <SelectItem value="30">30 days</SelectItem>
                  <SelectItem value="90">90 days</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewInboxOpen(false)}>Cancel</Button>
            <Button onClick={() => void handleCreateInbox()} disabled={busy || !inboxPrefix.trim()}>
              Create address
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create Access Key Dialog */}
      <Dialog open={newKeyOpen} onOpenChange={setNewKeyOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New access key</DialogTitle>
            <DialogDescription>
              Choose what {selectedAgent?.name} can do with this key. You will confirm with MFA before it is created.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="key-name">Label</Label>
              <Input
                id="key-name"
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="e.g. Live website signup helper"
              />
            </div>
            <div className="space-y-2">
              <Label>Permissions</Label>
              <div className="space-y-2.5 rounded-lg border border-border/80 p-3">
                {AGENT_SCOPES.map((scope) => {
                  const checked = keyScopes.includes(scope)
                  return (
                    <label key={scope} className="flex items-start gap-2.5 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setKeyScopes((prev) =>
                            checked ? prev.filter((s) => s !== scope) : [...prev, scope]
                          )
                        }
                        className="mt-0.5 accent-foreground"
                      />
                      <span>
                        <span className="font-medium text-foreground">{PERMISSION_COPY[scope].title}</span>
                        <span className="block text-muted-foreground">{PERMISSION_COPY[scope].detail}</span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Expires after</Label>
              <Select value={keyDays} onValueChange={(v) => setKeyDays(v as typeof keyDays)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="30">30 days</SelectItem>
                  <SelectItem value="90">90 days</SelectItem>
                  <SelectItem value="365">1 year</SelectItem>
                  <SelectItem value="none">Never</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewKeyOpen(false)}>Cancel</Button>
            <Button
              disabled={busy || !keyName.trim() || keyScopes.length === 0 || !selectedAgent}
              onClick={() =>
                selectedAgent &&
                setPendingStepUp({
                  type: "create_key",
                  agentId: selectedAgent.id,
                  name: keyName.trim(),
                  scopes: keyScopes,
                  days: keyDays === "none" ? null : (Number(keyDays) as 30 | 90 | 365),
                })
              }
            >
              Continue with MFA
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reveal Key Dialog */}
      <Dialog open={Boolean(revealedKey)} onOpenChange={(o) => { if (!o) { setRevealedKey(null); setCopiedKey(false) } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save your access key</DialogTitle>
            <DialogDescription>
              This key is only shown once. Store it somewhere safe and never share it in public code or chat.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 rounded-lg bg-muted p-3">
            <code className="text-xs font-mono break-all flex-1">{revealedKey}</code>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Copy access key"
              onClick={async () => {
                if (!revealedKey) return
                await navigator.clipboard.writeText(revealedKey)
                setCopiedKey(true)
                setTimeout(() => setCopiedKey(false), 2000)
              }}
            >
              {copiedKey ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => { setRevealedKey(null); setCopiedKey(false) }}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add Webhook Dialog */}
      <Dialog open={newWebhookOpen} onOpenChange={setNewWebhookOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add webhook</DialogTitle>
            <DialogDescription>
              Send signed HTTPS notifications for {selectedAgent?.name}. You will confirm with MFA before saving.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="webhook-url">HTTPS endpoint URL</Label>
              <Input
                id="webhook-url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://yourapp.com/webhooks/revlet"
              />
            </div>
            <div className="space-y-2">
              <Label>Events to notify</Label>
              <div className="space-y-2 rounded-lg border border-border/80 p-3">
                {WEBHOOK_EVENT_COPY.map((ev) => {
                  const checked = webhookEvents.includes(ev.value)
                  return (
                    <label key={ev.value} className="flex items-center gap-2.5 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setWebhookEvents((prev) =>
                            checked ? prev.filter((x) => x !== ev.value) : [...prev, ev.value]
                          )
                        }
                        className="accent-foreground"
                      />
                      <span className="font-medium text-foreground">{ev.label}</span>
                    </label>
                  )
                })}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewWebhookOpen(false)}>Cancel</Button>
            <Button
              disabled={busy || !webhookUrl.trim() || webhookEvents.length === 0 || !selectedAgent}
              onClick={() =>
                selectedAgent &&
                setPendingStepUp({
                  type: "create_webhook",
                  agentId: selectedAgent.id,
                  url: webhookUrl.trim(),
                  events: webhookEvents,
                })
              }
            >
              Continue with MFA
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reveal Webhook Secret Dialog */}
      <Dialog open={Boolean(revealedWebhookSecret)} onOpenChange={(o) => { if (!o) { setRevealedWebhookSecret(null); setCopiedSecret(false) } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save your webhook signing secret</DialogTitle>
            <DialogDescription>
              Use this secret to verify the <code className="font-mono">X-Revlet-Signature</code> header on incoming deliveries. It is shown only once.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 rounded-lg bg-muted p-3">
            <code className="text-xs font-mono break-all flex-1">{revealedWebhookSecret}</code>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Copy signing secret"
              onClick={async () => {
                if (!revealedWebhookSecret) return
                await navigator.clipboard.writeText(revealedWebhookSecret)
                setCopiedSecret(true)
                setTimeout(() => setCopiedSecret(false), 2000)
              }}
            >
              {copiedSecret ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => { setRevealedWebhookSecret(null); setCopiedSecret(false) }}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Inbox & Draft Approval Viewer Dialog */}
      <Dialog open={Boolean(viewingInbox)} onOpenChange={(o) => { if (!o) setViewingInbox(null) }}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{viewingInbox?.primaryEmail}</DialogTitle>
            <DialogDescription>
              Review pending drafts waiting for approval or browse recent messages for this assistant address.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="flex items-center gap-2 border-b border-border/80 pb-2">
              {([["drafts", "Pending drafts"], ["inbox", "Inbox"], ["sent", "Sent"]] as const).map(([key, label]) => (
                <Button
                  key={key}
                  size="sm"
                  variant={viewerFolder === key ? "default" : "ghost"}
                  onClick={() => viewingInbox && void openInboxViewer(viewingInbox, key)}
                >
                  {label}
                </Button>
              ))}
            </div>
            {viewerLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-16 rounded-lg" />
                <Skeleton className="h-16 rounded-lg" />
              </div>
            ) : viewerMessages.length === 0 ? (
              <div className="rounded-lg border border-dashed py-10 text-center text-xs text-muted-foreground">
                {viewerFolder === "drafts" ? "No drafts waiting for approval." : `No messages in ${viewerFolder}.`}
              </div>
            ) : (
              <div className="divide-y divide-border/70 rounded-lg border border-border/80">
                {viewerMessages.map((msg) => (
                  <div key={msg.id} className="p-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{msg.subject || "(No subject)"}</p>
                        <p className="text-xs text-muted-foreground truncate">
                          {viewerFolder === "inbox" ? `From: ${msg.from}` : `To: ${msg.to.join(", ") || "—"}`} · {msg.date ? new Date(msg.date).toLocaleString() : ""}
                        </p>
                      </div>
                      {viewerFolder === "drafts" && canManage && viewingInbox && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              setPendingStepUp({
                                type: "approve_draft",
                                agentId: viewingInbox.agentId,
                                inboxId: viewingInbox.id,
                                draftId: msg.id,
                              })
                            }
                          >
                            Approve &amp; send
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={async () => {
                              if (!user) return
                              setBusy(true)
                              try {
                                await discardAgentDraftAction(await user.getIdToken(), orgId, viewingInbox.agentId, viewingInbox.id, msg.id)
                                toast({ title: "Draft discarded" })
                                void openInboxViewer(viewingInbox, "drafts")
                              } finally {
                                setBusy(false)
                              }
                            }}
                          >
                            Discard
                          </Button>
                        </div>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground whitespace-pre-wrap break-words">
                      {msg.bodyText || msg.snippet || ""}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setViewingInbox(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Webhook Delivery Logs Dialog */}
      <Dialog open={Boolean(deliveriesWebhook)} onOpenChange={(o) => { if (!o) setDeliveriesWebhook(null) }}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Webhook deliveries</DialogTitle>
            <DialogDescription className="break-all">
              Recent delivery attempts for {deliveriesWebhook?.url}
            </DialogDescription>
          </DialogHeader>
          {deliveriesLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-14 rounded-lg" />
              <Skeleton className="h-14 rounded-lg" />
            </div>
          ) : deliveries.length === 0 ? (
            <div className="rounded-lg border border-dashed py-10 text-center text-xs text-muted-foreground">
              No deliveries recorded yet. Send a test event to verify your endpoint.
            </div>
          ) : (
            <div className="divide-y divide-border/70 rounded-lg border border-border/80">
              {deliveries.map((del) => (
                <div key={del.id} className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-medium text-foreground">{del.event}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono">
                        {del.statusCode ?? "ERR"}
                      </span>
                      <span className="text-muted-foreground">{new Date(del.createdAt).toLocaleString()}</span>
                    </div>
                    {del.error && <p className="text-xs text-rose-600 dark:text-rose-400">{del.error}</p>}
                  </div>
                  {canManage && deliveriesWebhook && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={async () => {
                        if (!user) return
                        setBusy(true)
                        try {
                          const res = await replayAgentWebhookDeliveryAction(
                            await user.getIdToken(),
                            orgId,
                            deliveriesWebhook.id,
                            del.id
                          )
                          toast({
                            title: res.ok ? "Replayed successfully" : "Replay failed",
                            description: res.ok ? `HTTP ${res.statusCode}` : (res.error || `HTTP ${res.statusCode ?? "ERR"}`),
                            variant: res.ok ? "default" : "destructive",
                          })
                          await openDeliveries(deliveriesWebhook)
                        } finally {
                          setBusy(false)
                        }
                      }}
                    >
                      Retry
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeliveriesWebhook(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Retire Inbox */}
      <AlertDialog open={Boolean(retiringInbox)} onOpenChange={(o) => { if (!o) setRetiringInbox(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Retire {retiringInbox?.primaryEmail}?</AlertDialogTitle>
            <AlertDialogDescription>
              This email address will stop receiving and sending mail right away. Activity history remains in your timeline.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleRetireInbox()}>Retire address</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <StepUpMfaDialog
        open={Boolean(pendingStepUp)}
        onOpenChange={(open) => { if (!open) setPendingStepUp(null) }}
        actionLabel={
          pendingStepUp?.type === "toggle_org"
            ? pendingStepUp.enabled
              ? "Turn on organization agent access"
              : "Turn off organization agent access"
            : pendingStepUp?.type === "create_key"
              ? "Create access key"
              : pendingStepUp?.type === "revoke_key"
                ? "Revoke access key"
                : pendingStepUp?.type === "create_webhook"
                  ? "Add webhook"
                  : pendingStepUp?.type === "delete_webhook"
                    ? "Remove webhook"
                    : pendingStepUp?.type === "approve_draft"
                      ? "Approve and send draft"
                      : pendingStepUp?.type === "delete_agent"
                        ? "Remove assistant"
                        : "Save assistant permissions"
        }
        onVerified={(token) => void executeStepUp(token)}
      />
    </div>
  )
}
