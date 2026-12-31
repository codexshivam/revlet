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
  Activity,
} from "lucide-react"
import { useUser } from "@/firebase"
import { toast } from "@/hooks/use-toast"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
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
  createAgentAction,
  createAgentApiKeyAction,
  createAgentInboxAction,
  deleteAgentAction,
  getAgentInboxesOverviewAction,
  listAgentActivityAction,
  retireAgentInboxAction,
  revokeAgentApiKeyAction,
  updateAgentAction,
} from "@/app/actions/agent-inboxes"
import type {
  AgentActivityRecord,
  AgentApiKeyRecord,
  AgentInboxRecord,
  AgentRecord,
} from "@/lib/email/agents"
import { cn } from "@/lib/utils"

const POLICY_LABELS: Record<AgentPolicy, string> = {
  "draft-only": "Draft-Only",
  allow: "Allow All",
  disabled: "Disabled",
}

const SCOPE_DESCRIPTIONS: Record<AgentScope, string> = {
  "agent:inboxes": "Create, list, and retire agent email addresses",
  "agent:read": "Read messages and threads in owned inboxes",
  "agent:draft": "Create reply and compose drafts",
  "agent:send": "Send emails (subject to policy & domain allowlist)",
  "agent:write": "Update message flags, archive, or move",
}

const ACTION_OPTIONS: { value: AgentActivityAction; label: string }[] = [
  { value: "inbox.created", label: "Inbox created" },
  { value: "inbox.retired", label: "Inbox retired" },
  { value: "email.sent", label: "Email sent" },
  { value: "email.drafted", label: "Draft created" },
  { value: "email.received", label: "Email received" },
  { value: "email.read", label: "Email read" },
  { value: "key.created", label: "API key created" },
  { value: "key.revoked", label: "API key revoked" },
  { value: "policy.blocked", label: "Policy blocked" },
  { value: "agent.created", label: "Agent created" },
  { value: "agent.updated", label: "Agent updated" },
  { value: "agent.paused", label: "Agent paused" },
  { value: "agent.resumed", label: "Agent resumed" },
  { value: "agent.deleted", label: "Agent deleted" },
]

function actionMeta(action: AgentActivityAction) {
  switch (action) {
    case "inbox.created":
      return { icon: Inbox, label: "Inbox created", tone: "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10" }
    case "inbox.retired":
      return { icon: Trash2, label: "Inbox retired", tone: "text-amber-600 dark:text-amber-400 bg-amber-500/10" }
    case "email.sent":
      return { icon: Send, label: "Email sent", tone: "text-blue-600 dark:text-blue-400 bg-blue-500/10" }
    case "email.drafted":
      return { icon: FileEdit, label: "Draft created", tone: "text-indigo-600 dark:text-indigo-400 bg-indigo-500/10" }
    case "email.received":
      return { icon: Mail, label: "Email received", tone: "text-sky-600 dark:text-sky-400 bg-sky-500/10" }
    case "email.read":
      return { icon: Eye, label: "Email read", tone: "text-muted-foreground bg-muted" }
    case "key.created":
      return { icon: KeyRound, label: "Key created", tone: "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10" }
    case "key.revoked":
      return { icon: Ban, label: "Key revoked", tone: "text-rose-600 dark:text-rose-400 bg-rose-500/10" }
    case "policy.blocked":
      return { icon: ShieldAlert, label: "Policy blocked", tone: "text-rose-600 dark:text-rose-400 bg-rose-500/10" }
    case "agent.paused":
      return { icon: Pause, label: "Agent paused", tone: "text-amber-600 dark:text-amber-400 bg-amber-500/10" }
    case "agent.resumed":
      return { icon: Play, label: "Agent resumed", tone: "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10" }
    case "agent.deleted":
      return { icon: Trash2, label: "Agent deleted", tone: "text-rose-600 dark:text-rose-400 bg-rose-500/10" }
    default:
      return { icon: Bot, label: "Agent updated", tone: "text-foreground bg-muted" }
  }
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
  if (!ms) return "Never"
  const diff = Date.now() - ms
  if (diff < 60_000) return "Just now"
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return new Date(ms).toLocaleDateString()
}

type PendingStepUp =
  | { type: "create_key"; agentId: string; name: string; scopes: AgentScope[]; days: 30 | 90 | 365 | null }
  | { type: "revoke_key"; keyId: string }
  | { type: "update_policy"; agentId: string; policy: AgentPolicy; allowedRecipientDomains: string[]; maxInboxes: number; dailySendLimit: number }
  | { type: "delete_agent"; agentId: string }

export function AgentInboxesPanel({ orgId, domain }: { orgId: string; domain: string }) {
  const { user } = useUser()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [keys, setKeys] = useState<AgentApiKeyRecord[]>([])
  const [inboxes, setInboxes] = useState<AgentInboxRecord[]>([])
  const [events, setEvents] = useState<AgentActivityRecord[]>([])
  const [summary, setSummary] = useState({ activeAgents: 0, totalInboxes: 0, activeKeys: 0, events24h: 0 })

  const [selectedAgentId, setSelectedAgentId] = useState<string>("all")
  const [detailTab, setDetailTab] = useState<"timeline" | "inboxes" | "keys" | "policy">("timeline")

  // Timeline filters
  const [filterInbox, setFilterInbox] = useState("")
  const [filterAction, setFilterAction] = useState<AgentActivityAction | "">("")
  const [filterStatus, setFilterStatus] = useState<AgentActivityStatus | "">("")
  const [filterWindow, setFilterWindow] = useState<"24h" | "7d" | "30d" | "all">("7d")
  const [filterQuery, setFilterQuery] = useState("")
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null)
  const [loadingTimeline, setLoadingTimeline] = useState(false)

  // Dialog states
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

  const [newKeyOpen, setNewKeyOpen] = useState(false)
  const [keyName, setKeyName] = useState("")
  const [keyDays, setKeyDays] = useState<"30" | "90" | "365" | "none">("90")
  const [keyScopes, setKeyScopes] = useState<AgentScope[]>(["agent:inboxes", "agent:read", "agent:draft"])
  const [revealedKey, setRevealedKey] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState(false)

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
      setAgents(data.agents)
      setKeys(data.keys)
      setInboxes(data.inboxes)
      setEvents(data.events)
      setSummary(data.summary)
    } catch (err) {
      toast({
        title: "Failed to load agent inboxes",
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
          title: "Could not refresh activity timeline",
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
    void refreshTimeline({ agentId: id })
  }

  const handleCreateAgent = async () => {
    if (!user || !agentName.trim()) return
    setBusy(true)
    try {
      const token = await user.getIdToken()
      const created = await createAgentAction(token, orgId, {
        name: agentName.trim(),
        description: agentDesc.trim(),
        policy: agentPolicy,
        allowedRecipientDomains: agentDomains.split(",").map((d) => d.trim()).filter(Boolean),
        maxInboxes: Number(agentMaxInboxes) || 10,
        dailySendLimit: Number(agentDailyCap) || 100,
      })
      toast({ title: "Agent created", description: `"${created.name}" is ready for API keys and inboxes.` })
      setNewAgentOpen(false)
      setAgentName("")
      setAgentDesc("")
      setAgentDomains("")
      await loadOverview()
      setSelectedAgentId(created.id)
    } catch (err) {
      toast({
        title: "Failed to create agent",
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
      toast({ title: nextStatus === "paused" ? "Agent paused" : "Agent resumed" })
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
      })
      toast({ title: "Inbox created", description: created.primaryEmail })
      setNewInboxOpen(false)
      setInboxPrefix("")
      setInboxDisplayName("")
      setInboxTtl("none")
      await loadOverview()
    } catch (err) {
      toast({
        title: "Failed to create inbox",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      })
    } finally {
      setBusy(false)
    }
  }

  const handleRetireInbox = async (inbox: AgentInboxRecord) => {
    if (!user) return
    setBusy(true)
    try {
      await retireAgentInboxAction(await user.getIdToken(), orgId, inbox.agentId, inbox.id)
      toast({ title: "Inbox retired", description: inbox.primaryEmail })
      await loadOverview()
    } catch (err) {
      toast({
        title: "Failed to retire inbox",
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
      if (task.type === "create_key") {
        const res = await createAgentApiKeyAction(
          idToken,
          orgId,
          { agentId: task.agentId, name: task.name, scopes: task.scopes, days: task.days },
          stepUpToken
        )
        setRevealedKey(res.key)
        setNewKeyOpen(false)
        setKeyName("")
        toast({ title: "API key created", description: "Copy it now—it will not be shown again." })
      } else if (task.type === "revoke_key") {
        await revokeAgentApiKeyAction(idToken, orgId, task.keyId, stepUpToken)
        toast({ title: "API key revoked" })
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
        toast({ title: "Agent policy updated" })
      } else if (task.type === "delete_agent") {
        await deleteAgentAction(idToken, orgId, task.agentId, stepUpToken)
        toast({ title: "Agent deleted" })
        setSelectedAgentId("all")
      }
      await loadOverview()
    } catch (err) {
      toast({
        title: "Action failed",
        description: err instanceof Error ? err.message : "Please try again.",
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

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-24 rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-96 rounded-xl" />
      </div>
    )
  }

  return (
    <div className="space-y-6 text-sm">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold tracking-tight flex items-center gap-2">
            <Bot className="h-5 w-5 text-primary" />
            Agent Inboxes
          </h2>
          <p className="text-muted-foreground max-w-2xl">
            Manage autonomous agent identities, scoped API keys, and programmatic inboxes separately from MCP. Inspect every action in a filterable timeline.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="outline" size="sm" onClick={() => void loadOverview()} disabled={busy}>
            <RefreshCw className={cn("h-4 w-4 mr-2", busy && "animate-spin")} />
            Refresh
          </Button>
          <Button size="sm" onClick={() => setNewAgentOpen(true)}>
            <Plus className="h-4 w-4 mr-2" />
            New agent
          </Button>
        </div>
      </div>

      {/* Summary Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: "Active agents", value: summary.activeAgents, icon: Bot },
          { label: "Active inboxes", value: summary.totalInboxes, icon: Inbox },
          { label: "Active API keys", value: summary.activeKeys, icon: KeyRound },
          { label: "Events (24h)", value: summary.events24h, icon: Activity },
        ].map((stat) => (
          <div key={stat.label} className="rounded-xl border bg-card p-4 flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">{stat.label}</p>
              <p className="text-2xl font-semibold mt-1 tabular-nums">{stat.value}</p>
            </div>
            <div className="h-9 w-9 rounded-lg bg-muted flex items-center justify-center text-muted-foreground">
              <stat.icon className="h-4 w-4" />
            </div>
          </div>
        ))}
      </div>

      {/* Main Split View */}
      <div className="grid items-start gap-6 xl:grid-cols-[280px_minmax(0,1fr)]">
        {/* Left: Agent Directory */}
        <aside className="rounded-xl border bg-card overflow-hidden">
          <div className="px-4 py-3 border-b flex items-center justify-between">
            <span className="font-medium text-xs text-muted-foreground uppercase tracking-wider">Agents</span>
            <span className="text-xs text-muted-foreground">{agents.length}</span>
          </div>
          <div className="divide-y">
            <button
              type="button"
              onClick={() => handleSelectAgent("all")}
              className={cn(
                "w-full text-left px-4 py-3 transition-colors hover:bg-muted/60",
                selectedAgentId === "all" && "bg-muted/80"
              )}
            >
              <div className="flex items-center justify-between">
                <span className="font-medium">All agents</span>
                <span className="text-xs text-muted-foreground">{summary.totalInboxes} inboxes</span>
              </div>
              <p className="text-xs text-muted-foreground mt-0.5">Org-wide activity timeline</p>
            </button>

            {agents.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground space-y-2">
                <p>No agents created yet.</p>
                <Button size="sm" variant="outline" onClick={() => setNewAgentOpen(true)}>
                  Create first agent
                </Button>
              </div>
            ) : (
              agents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => handleSelectAgent(agent.id)}
                  className={cn(
                    "w-full text-left px-4 py-3 transition-colors hover:bg-muted/60",
                    selectedAgentId === agent.id && "bg-muted/80"
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium truncate">{agent.name}</span>
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium",
                        agent.status === "active"
                          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                          : "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                      )}
                    >
                      {agent.status === "active" ? "Active" : "Paused"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 mt-1.5 text-[11px] text-muted-foreground">
                    <span>{POLICY_LABELS[agent.policy]}</span>
                    <span>•</span>
                    <span>{agent.inboxCount ?? 0} inbox</span>
                    <span>•</span>
                    <span>{agent.activeKeyCount ?? 0} key</span>
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Right: Detail Tabs */}
        <section className="rounded-xl border bg-card min-w-0 overflow-hidden">
          {selectedAgent && (
            <div className="px-4 sm:px-6 py-4 border-b flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold">{selectedAgent.name}</h3>
                {selectedAgent.description && (
                  <p className="text-xs text-muted-foreground mt-0.5">{selectedAgent.description}</p>
                )}
              </div>
              <div className="flex items-center gap-2">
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
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setNewInboxOpen(true)}
                >
                  <Plus className="h-3.5 w-3.5 mr-1.5" />
                  Create inbox
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => setNewKeyOpen(true)}
                >
                  <KeyRound className="h-3.5 w-3.5 mr-1.5" />
                  Create API key
                </Button>
              </div>
            </div>
          )}

          <Tabs value={detailTab} onValueChange={(v) => setDetailTab(v as typeof detailTab)} className="w-full">
            <div className="px-4 sm:px-6 pt-3 border-b">
              <TabsList className="bg-transparent p-0 h-auto gap-4">
                {[
                  { id: "timeline", label: "Activity timeline" },
                  { id: "inboxes", label: `Inboxes (${visibleInboxes.filter((i) => i.status === "active").length})` },
                  { id: "keys", label: `API keys (${visibleKeys.filter((k) => k.revokedAt === null).length})` },
                  ...(selectedAgent ? [{ id: "policy", label: "Policy & guardrails" }] : []),
                ].map((t) => (
                  <TabsTrigger
                    key={t.id}
                    value={t.id}
                    className="rounded-none border-b-2 border-transparent px-1 pb-2.5 pt-1 text-sm data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none"
                  >
                    {t.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>

            {/* Timeline Tab */}
            <TabsContent value="timeline" className="mt-0 p-4 sm:p-6 space-y-5">
              {/* Filter Bar */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
                <div className="lg:col-span-2 relative">
                  <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                  <Input
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.target.value)}
                    placeholder="Search email, recipient, subject…"
                    className="pl-8 h-9 text-xs"
                  />
                </div>
                <Input
                  value={filterInbox}
                  onChange={(e) => setFilterInbox(e.target.value)}
                  placeholder="Filter by inbox address"
                  className="h-9 text-xs"
                />
                <Select
                  value={filterAction || "all"}
                  onValueChange={(v) => setFilterAction(v === "all" ? "" : (v as AgentActivityAction))}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue placeholder="All events" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All events</SelectItem>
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
                    <SelectValue placeholder="All outcomes" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All outcomes</SelectItem>
                    <SelectItem value="ok">OK</SelectItem>
                    <SelectItem value="blocked">Blocked</SelectItem>
                    <SelectItem value="error">Error</SelectItem>
                  </SelectContent>
                </Select>
                <Select
                  value={filterWindow}
                  onValueChange={(v) => setFilterWindow(v as typeof filterWindow)}
                >
                  <SelectTrigger className="h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="24h">Last 24h</SelectItem>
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
                    void refreshTimeline({
                      inboxEmail: "",
                      action: "",
                      status: "",
                      window: "7d",
                      query: "",
                    })
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                  Reset
                </Button>
              </div>

              {/* Timeline Feed */}
              {groupedEvents.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-1">
                  <Clock className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No matching activity</p>
                  <p className="text-xs">Agent inbox creations, API key events, and sent emails appear here in real time.</p>
                </div>
              ) : (
                <div className="space-y-6">
                  {groupedEvents.map((group) => (
                    <div key={group.label} className="space-y-3">
                      <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        {group.label}
                      </h4>
                      <div className="relative pl-6 space-y-3 before:absolute before:left-[11px] before:top-2 before:bottom-2 before:w-px before:bg-border">
                        {group.items.map((ev) => {
                          const meta = actionMeta(ev.action)
                          const Icon = meta.icon
                          const expanded = expandedEventId === ev.id
                          return (
                            <div key={ev.id} className="relative">
                              <span
                                className={cn(
                                  "absolute -left-6 top-2 h-6 w-6 rounded-full flex items-center justify-center ring-4 ring-card",
                                  meta.tone
                                )}
                              >
                                <Icon className="h-3 w-3" />
                              </span>
                              <div className="rounded-lg border bg-background p-3">
                                <button
                                  type="button"
                                  onClick={() => setExpandedEventId(expanded ? null : ev.id)}
                                  className="w-full text-left flex items-start justify-between gap-3"
                                >
                                  <div className="min-w-0 space-y-1">
                                    <p className="text-sm font-medium text-foreground break-words">
                                      {ev.summary}
                                    </p>
                                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                      <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                                        {ev.agentName}
                                      </span>
                                      {ev.inboxEmail && (
                                        <span className="font-mono text-[11px]">{ev.inboxEmail}</span>
                                      )}
                                      <span>{new Date(ev.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <span
                                      className={cn(
                                        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                                        ev.status === "ok"
                                          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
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
                                      {ev.status === "ok" ? "OK" : ev.status === "blocked" ? "Blocked" : "Error"}
                                    </span>
                                    {expanded ? (
                                      <ChevronDown className="h-4 w-4 text-muted-foreground" />
                                    ) : (
                                      <ChevronRight className="h-4 w-4 text-muted-foreground" />
                                    )}
                                  </div>
                                </button>
                                {expanded && (
                                  <pre className="mt-3 rounded-md bg-muted p-3 text-[11px] font-mono overflow-x-auto text-muted-foreground">
                                    {JSON.stringify(
                                      {
                                        id: ev.id,
                                        action: ev.action,
                                        agentId: ev.agentId,
                                        apiKeyId: ev.apiKeyId,
                                        actorEmail: ev.actorEmail,
                                        metadata: ev.metadata,
                                      },
                                      null,
                                      2
                                    )}
                                  </pre>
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

            {/* Inboxes Tab */}
            <TabsContent value="inboxes" className="mt-0 p-4 sm:p-6 space-y-4">
              {visibleInboxes.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-2">
                  <Inbox className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No agent inboxes yet</p>
                  <p className="text-xs">Select an agent and create a dedicated email address, or provision them via API.</p>
                </div>
              ) : (
                <div className="divide-y rounded-lg border">
                  {visibleInboxes.map((inbox) => (
                    <div key={inbox.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-mono text-sm font-medium truncate">{inbox.primaryEmail}</p>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {inbox.displayName} • Created {new Date(inbox.createdAt).toLocaleDateString()}
                          {inbox.ttlExpiresAt ? ` • Expires ${new Date(inbox.ttlExpiresAt).toLocaleDateString()}` : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            inbox.status === "active"
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : "bg-muted text-muted-foreground"
                          )}
                        >
                          {inbox.status === "active" ? "Active" : "Retired"}
                        </span>
                        {inbox.status === "active" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void handleRetireInbox(inbox)}
                          >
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

            {/* API Keys Tab */}
            <TabsContent value="keys" className="mt-0 p-4 sm:p-6 space-y-4">
              {visibleKeys.length === 0 ? (
                <div className="rounded-lg border border-dashed py-12 text-center text-muted-foreground space-y-2">
                  <KeyRound className="h-6 w-6 mx-auto opacity-50" />
                  <p className="font-medium text-foreground">No API keys created</p>
                  <p className="text-xs">Select an agent to generate a scoped <code className="font-mono">rv_ag_</code> bearer key.</p>
                </div>
              ) : (
                <div className="divide-y rounded-lg border">
                  {visibleKeys.map((k) => {
                    const revoked = k.revokedAt !== null
                    const expired = k.expiresAt !== null && k.expiresAt <= Date.now()
                    return (
                      <div key={k.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="font-medium">{k.name}</span>
                            <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono">{k.keyPrefix}</code>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {k.scopes.map((s) => (
                              <span key={s} className="rounded bg-muted/80 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
                                {s}
                              </span>
                            ))}
                          </div>
                          <p className="text-xs text-muted-foreground">
                            Last used: {formatRelativeTime(k.lastUsedAt)} • Created {new Date(k.createdAt).toLocaleDateString()}
                            {k.expiresAt ? ` • Expires ${new Date(k.expiresAt).toLocaleDateString()}` : " • No expiry"}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-[11px] font-medium",
                              revoked || expired
                                ? "bg-rose-500/10 text-rose-700 dark:text-rose-400"
                                : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                            )}
                          >
                            {revoked ? "Revoked" : expired ? "Expired" : "Active"}
                          </span>
                          {!revoked && (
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

            {/* Policy & Guardrails Tab */}
            {selectedAgent && (
              <TabsContent value="policy" className="mt-0 p-4 sm:p-6 space-y-6 max-w-2xl">
                <div className="space-y-3">
                  <Label className="text-sm font-medium">Execution policy</Label>
                  <div className="divide-y rounded-lg border">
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
                          <span className="font-medium">{POLICY_LABELS[mode]}</span>
                          <span className="block text-xs text-muted-foreground mt-0.5">
                            {mode === "draft-only"
                              ? "Allow reading and creating drafts. Block outbound sends and mailbox writes."
                              : mode === "allow"
                                ? "Allow all scopes granted to each API key, subject to recipient allowlists and send caps."
                                : "Block all API key access for this agent immediately."}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="agent-allowlist">Allowed recipient domains (optional)</Label>
                  <Input
                    id="agent-allowlist"
                    value={editDomains}
                    onChange={(e) => setEditDomains(e.target.value)}
                    placeholder="acme.com, partner.io"
                  />
                  <p className="text-xs text-muted-foreground">
                    Leave blank to allow all external domains. Comma-separated exact domains only.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="agent-max-inboxes">Max active inboxes</Label>
                    <Input
                      id="agent-max-inboxes"
                      type="number"
                      min={1}
                      max={500}
                      value={editMaxInboxes}
                      onChange={(e) => setEditMaxInboxes(e.target.value)}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="agent-daily-cap">Daily send cap</Label>
                    <Input
                      id="agent-daily-cap"
                      type="number"
                      min={0}
                      max={5000}
                      value={editDailyCap}
                      onChange={(e) => setEditDailyCap(e.target.value)}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between pt-2 border-t">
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
                    <ShieldCheck className="h-4 w-4 mr-2" />
                    Save policy
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={busy}
                    onClick={() => setPendingStepUp({ type: "delete_agent", agentId: selectedAgent.id })}
                  >
                    <Trash2 className="h-4 w-4 mr-2" />
                    Delete agent
                  </Button>
                </div>
              </TabsContent>
            )}
          </Tabs>
        </section>
      </div>

      {/* Create Agent Dialog */}
      <Dialog open={newAgentOpen} onOpenChange={setNewAgentOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create agent</DialogTitle>
            <DialogDescription>
              Each agent gets its own API keys, email inboxes, policy guardrails, and activity timeline.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="new-agent-name">Agent name</Label>
              <Input
                id="new-agent-name"
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                placeholder="e.g. Onboarding Bot"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-agent-desc">Description (optional)</Label>
              <Input
                id="new-agent-desc"
                value={agentDesc}
                onChange={(e) => setAgentDesc(e.target.value)}
                placeholder="Handles signup verification and welcome drafts"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Default policy</Label>
                <Select value={agentPolicy} onValueChange={(v) => setAgentPolicy(v as AgentPolicy)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="draft-only">Draft-Only</SelectItem>
                    <SelectItem value="allow">Allow All</SelectItem>
                    <SelectItem value="disabled">Disabled</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-agent-max">Max inboxes</Label>
                <Input id="new-agent-max" type="number" min={1} max={500} value={agentMaxInboxes} onChange={(e) => setAgentMaxInboxes(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="new-agent-cap">Daily send cap</Label>
                <Input id="new-agent-cap" type="number" min={0} max={5000} value={agentDailyCap} onChange={(e) => setAgentDailyCap(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-agent-domains">Allowed domains</Label>
                <Input id="new-agent-domains" value={agentDomains} onChange={(e) => setAgentDomains(e.target.value)} placeholder="Optional CSV" />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewAgentOpen(false)}>Cancel</Button>
            <Button onClick={() => void handleCreateAgent()} disabled={busy || !agentName.trim()}>
              Create agent
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create Inbox Dialog */}
      <Dialog open={newInboxOpen} onOpenChange={setNewInboxOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create agent inbox</DialogTitle>
            <DialogDescription>
              Provision a dedicated email address on {domain || "your verified domain"} for {selectedAgent?.name}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="inbox-prefix">Address prefix</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="inbox-prefix"
                  value={inboxPrefix}
                  onChange={(e) => setInboxPrefix(e.target.value)}
                  placeholder="ops-bot"
                />
                <span className="text-xs font-mono text-muted-foreground shrink-0">@{domain || "domain.com"}</span>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="inbox-display">Display name (optional)</Label>
              <Input
                id="inbox-display"
                value={inboxDisplayName}
                onChange={(e) => setInboxDisplayName(e.target.value)}
                placeholder="Onboarding Bot"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Auto-expire (TTL)</Label>
              <Select value={inboxTtl} onValueChange={setInboxTtl}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Never</SelectItem>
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
              Create inbox
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create API Key Dialog */}
      <Dialog open={newKeyOpen} onOpenChange={setNewKeyOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create API key</DialogTitle>
            <DialogDescription>
              Scoped bearer key for {selectedAgent?.name}. You will verify MFA before the key is issued.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="key-name">Key label</Label>
              <Input
                id="key-name"
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="Production worker"
              />
            </div>
            <div className="space-y-2">
              <Label>Scopes</Label>
              <div className="space-y-2 rounded-lg border p-3">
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
                        <span className="font-mono font-medium">{scope}</span>
                        <span className="block text-muted-foreground">{SCOPE_DESCRIPTIONS[scope]}</span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Expiration</Label>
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

      {/* Reveal Key Dialog (shown once) */}
      <Dialog open={Boolean(revealedKey)} onOpenChange={(o) => { if (!o) { setRevealedKey(null); setCopiedKey(false) } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy your new API key</DialogTitle>
            <DialogDescription>
              This key will only be shown once. Store it securely in your secret manager.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 rounded-lg bg-muted p-3">
            <code className="text-xs font-mono break-all flex-1">{revealedKey}</code>
            <Button
              size="icon-sm"
              variant="ghost"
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

      <StepUpMfaDialog
        open={Boolean(pendingStepUp)}
        onOpenChange={(open) => { if (!open) setPendingStepUp(null) }}
        actionLabel={
          pendingStepUp?.type === "create_key"
            ? "Create agent API key"
            : pendingStepUp?.type === "revoke_key"
              ? "Revoke agent API key"
              : pendingStepUp?.type === "delete_agent"
                ? "Delete agent"
                : "Update agent policy"
        }
        onVerified={(token) => void executeStepUp(token)}
      />
    </div>
  )
}
