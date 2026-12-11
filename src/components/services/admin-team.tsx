"use client"

import { listPermissionGroups } from "@/app/actions/team"
import { PermissionGroups } from "@/components/services/permission-groups"
import { useState, useEffect, useCallback, useMemo, useRef } from "react"
import dynamic from "next/dynamic"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"

const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((m) => m.StepUpMfaDialog),
  { ssr: false }
)
import { TableSkeleton } from "@/components/ui/table-skeleton"
import { useUser } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import {
  listTeamManagementData,
  inviteTeamMember,
  resendTeamInvitation,
  updateTeamMemberStatus,
  updateTeamMemberAccess,
  deleteTeamMember,
} from "@/app/actions/team"
import {
  SERVICE_PERMISSION_OPTIONS,
  PERMISSION_GROUPS,
  ORG_ADMIN_PERMISSION,
  ADMIN_ALL_PERMISSIONS,
  RBAC_ROLE_PRESETS,
} from "@/lib/team-permissions"
import {
  Card,
  CardContent,
} from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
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
  Users,
  UserPlus,
  Trash2,
  Loader2,
  Building2,
  Pencil,
  ShieldCheck,
  SlidersHorizontal,
  RotateCw,
} from "lucide-react"
import { toast } from "@/hooks/use-toast"
import { cn } from "@/lib/utils"

interface TeamMember {
  id: string
  email: string
  organizationId?: string
  organizationIds?: string[]
  accessMode?: "admin" | "services"
  permissions?: string[]
  orgPermissions?: Record<string, string[]>
  status: "Active" | "Pending" | "Suspended"
  invitedBy?: string
}

type OrgAccessMap = Record<string, { mode: "admin" | "services"; permissions: string[] }>

interface Organization {
  id: string
  name: string
  domain?: string
  ownerId: string
}

function getMemberOrgIds(member: TeamMember): string[] {
  if (Array.isArray(member.organizationIds) && member.organizationIds.length > 0) {
    return member.organizationIds
  }
  if (member.organizationId) {
    return [member.organizationId]
  }
  return []
}

function isMemberAdmin(member: TeamMember): boolean {
  return (
    member.accessMode === "admin" ||
    (Array.isArray(member.permissions) && member.permissions.includes(ORG_ADMIN_PERMISSION))
  )
}

function StatusBadge({ status }: { status: TeamMember["status"] }) {
  const dotColor =
    status === "Active"
      ? "bg-emerald-600"
      : status === "Pending"
      ? "bg-amber-500"
      : "bg-input"

  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-mono text-foreground">
      <span className={`h-1.5 w-1.5 rounded-full ${dotColor}`} />
      {status}
    </span>
  )
}

export default function TeamManagementPage() {
  const { user } = useUser()
  const { activeOrgId, loading: isContextOrgsLoading } = useActiveOrg()

  const [members, setMembers] = useState<TeamMember[]>([])
  const [orgs, setOrgs] = useState<Organization[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [teamLoadError, setTeamLoadError] = useState<string | null>(null)
  const teamRequestRef = useRef(0)
  const [isSubmitting, setIsSubmitting] = useState(false)

  // Invite modal state
  const [groupData, setGroupData] = useState<{
    accountId: string
    result: Extract<Awaited<ReturnType<typeof listPermissionGroups>>, { success: true }>["data"]
  }>()
  const [inviteGroup, setInviteGroup] = useState("")
  const [inviteDomains, setInviteDomains] = useState<string[]>([])
  const activeGroups = groupData?.accountId === activeOrgId ? groupData.result : undefined
  const fetchGroups = useCallback(async () => {
    if (!user || !activeOrgId) return
    const result = await listPermissionGroups(await user.getIdToken(), activeOrgId)
    if (result.success) setGroupData({ accountId: activeOrgId, result: result.data })
  }, [user, activeOrgId])
  useEffect(() => {
    setInviteGroup("")
    setInviteDomains([])
    void fetchGroups().catch(() => {})
  }, [fetchGroups])

  const [isInviteOpen, setIsInviteOpen] = useState(false)
  const [inviteEmail, setInviteEmail] = useState("")
  const [inviteOrgIds, setInviteOrgIds] = useState<string[]>([])
  const [inviteOrgAccess, setInviteOrgAccess] = useState<OrgAccessMap>({})

  // Edit modal state
  const [memberToEdit, setMemberToEdit] = useState<TeamMember | null>(null)
  const [editOrgIds, setEditOrgIds] = useState<string[]>([])
  const [editOrgAccess, setEditOrgAccess] = useState<OrgAccessMap>({})

  // Delete modal state
  const [memberToDelete, setMemberToDelete] = useState<TeamMember | null>(null)

  const fetchTeamData = useCallback(async () => {
    const request = ++teamRequestRef.current
    if (!user) {
      setOrgs([])
      setMembers([])
      setIsLoading(false)
      return
    }

    setIsLoading(true)
    setTeamLoadError(null)
    try {
      const res = await listTeamManagementData(await user.getIdToken())
      if (request !== teamRequestRef.current) return
      if (!res.success || !res.data) throw new Error("Could not load authorized workspaces.")
      setOrgs(res.data.orgs)
      setMembers(res.data.members)
    } catch {
      if (request !== teamRequestRef.current) return
      setOrgs([])
      setMembers([])
      setTeamLoadError("Could not load team access. Try again before sending an invitation.")
    } finally {
      if (request === teamRequestRef.current) setIsLoading(false)
    }
  }, [user])

  useEffect(() => {
    void fetchTeamData()
    return () => { teamRequestRef.current++ }
  }, [fetchTeamData])

  // Support ?inviteOrg={orgId}&preset=dns-viewer shortcut from the DNS page
  const handledInviteParamRef = useRef(false)
  useEffect(() => {
    if (handledInviteParamRef.current || orgs.length === 0 || typeof window === "undefined") return
    const params = new URLSearchParams(window.location.search)
    const inviteOrg = params.get("inviteOrg")
    if (!inviteOrg) return
    const matched = orgs.find((o) => o.id === inviteOrg)
    if (!matched) return
    handledInviteParamRef.current = true
    setInviteEmail("")
    setInviteOrgIds([matched.id])
    setInviteOrgAccess({
      [matched.id]: {
        mode: "services",
        permissions: ["Email: Read"],
      },
    })
    setIsInviteOpen(true)
  }, [orgs])

  const orgMap = useMemo(() => {
    const map = new Map<string, Organization>()
    for (const o of orgs) map.set(o.id, o)
    return map
  }, [orgs])

  const toggleSelection = (list: string[], value: string): string[] =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value]

  const buildOrgPermissionsPayload = (orgIds: string[], accessMap: OrgAccessMap): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    for (const oid of orgIds) {
      const cfg = accessMap[oid] || { mode: "services", permissions: ["Email: Read"] }
      out[oid] = cfg.mode === "admin" ? [...ADMIN_ALL_PERMISSIONS] : cfg.permissions
    }
    return out
  }

  const isAccessMapValid = (orgIds: string[], accessMap: OrgAccessMap): boolean => {
    if (orgIds.length === 0) return false
    return orgIds.every((oid) => {
      const cfg = accessMap[oid]
      if (!cfg) return false
      return cfg.mode === "admin" || cfg.permissions.length > 0
    })
  }

  const handleOpenInvite = () => {
    setInviteEmail("")
    const initialIds = orgs.some((org) => org.id === activeOrgId) ? [activeOrgId] : []
    setInviteOrgIds(initialIds)
    const initialMap: OrgAccessMap = {}
    for (const oid of initialIds) {
      initialMap[oid] = { mode: "services", permissions: ["Email: Read"] }
    }
    setInviteOrgAccess(initialMap)
    setIsInviteOpen(true)
  }

  const [busyMemberId, setBusyMemberId] = useState<string | null>(null)
  const [pendingStepUp, setPendingStepUp] = useState<{
    label: string
    run: (token: string) => Promise<void>
  } | null>(null)

  const handleInvite = async (stepUpToken?: string) => {
    if (!user || !inviteEmail.trim() || (!inviteGroup && !isAccessMapValid(inviteOrgIds, inviteOrgAccess))) return

    setIsSubmitting(true)
    try {
      const idToken = await user.getIdToken()
      const orgPermissions = inviteGroup ? {} : buildOrgPermissionsPayload(inviteOrgIds, inviteOrgAccess)
      const flatPerms = Array.from(new Set(Object.values(orgPermissions).flat()))
      const hasAnyAdmin = flatPerms.includes(ORG_ADMIN_PERMISSION)

      const res = await inviteTeamMember(idToken, {
        email: inviteEmail.trim().toLowerCase(),
        organizationIds: inviteGroup ? [activeOrgId] : inviteOrgIds,
        roleGroupId: inviteGroup || undefined,
        domainIds: inviteGroup ? inviteDomains : undefined,
        accessMode: hasAnyAdmin ? "admin" : "services",
        permissions: flatPerms,
        orgPermissions,
        stepUpToken,
      })

      if (!res.success) {
        if (typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
          setPendingStepUp({
            label: "grant privileged workspace permissions",
            run: (token) => handleInvite(token),
          })
          return
        }
        toast({
          variant: "destructive",
          title: "Invitation failed",
          description: res.error || "Could not send invitation.",
        })
        return
      }

      const inviteUrl = res.data?.inviteUrl
      const emailSent = res.data?.emailSent
      let copiedToClipboard = false
      if (inviteUrl && typeof navigator !== "undefined" && navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(inviteUrl)
          copiedToClipboard = true
        } catch {
          copiedToClipboard = false
        }
      }
      toast({
        variant: emailSent === false ? "destructive" : "default",
        title: emailSent === false ? "Invitation created (email delivery failed)" : "Invitation sent",
        description:
          emailSent === false
            ? copiedToClipboard
              ? `Invitation created for ${inviteEmail.trim().toLowerCase()}, but email delivery failed. The invite link was copied to your clipboard — or use Resend.`
              : `Invitation created for ${inviteEmail.trim().toLowerCase()}, but email delivery failed. Use Resend to try sending the link again.`
            : copiedToClipboard
              ? `${inviteEmail.trim().toLowerCase()} has been emailed an invite link (also copied to clipboard).`
              : `${inviteEmail.trim().toLowerCase()} has been emailed an invite link.`,
      })

      setIsInviteOpen(false)
      await fetchTeamData()
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Invitation failed",
        description: error.message || "Could not send invitation.",
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleOpenEdit = (member: TeamMember) => {
    setMemberToEdit(member)
    const assignedIds = getMemberOrgIds(member)
    setEditOrgIds(assignedIds)
    const initialMap: OrgAccessMap = {}
    const fallbackAdmin = isMemberAdmin(member)
    const fallbackServicePerms = (member.permissions || []).filter((p) => p !== ORG_ADMIN_PERMISSION)
    for (const oid of assignedIds) {
      const rawPerms = member.orgPermissions?.[oid] || member.permissions || []
      const isOrgAdmin = member.orgPermissions?.[oid]
        ? rawPerms.includes(ORG_ADMIN_PERMISSION)
        : fallbackAdmin
      const servicePerms = rawPerms.filter((p) => p !== ORG_ADMIN_PERMISSION)
      initialMap[oid] = isOrgAdmin
        ? { mode: "admin", permissions: [...ADMIN_ALL_PERMISSIONS] }
        : {
            mode: "services",
            permissions:
              servicePerms.length > 0
                ? servicePerms
                : fallbackServicePerms.length > 0
                ? fallbackServicePerms
                : ["Email: Read"],
          }
    }
    setEditOrgAccess(initialMap)
  }

  const handleSaveEdit = async (stepUpToken?: string) => {
    if (!user || !memberToEdit || !isAccessMapValid(editOrgIds, editOrgAccess)) return

    setIsSubmitting(true)
    try {
      const idToken = await user.getIdToken()
      const orgPermissions = buildOrgPermissionsPayload(editOrgIds, editOrgAccess)
      const flatPerms = Array.from(new Set(Object.values(orgPermissions).flat()))
      const hasAnyAdmin = flatPerms.includes(ORG_ADMIN_PERMISSION)

      const res = await updateTeamMemberAccess(idToken, memberToEdit.id, {
        organizationIds: editOrgIds,
        accessMode: hasAnyAdmin ? "admin" : "services",
        permissions: flatPerms,
        orgPermissions,
        stepUpToken,
      })

      if (!res.success) {
        if (typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
          setPendingStepUp({
            label: `update privileged permissions for ${memberToEdit.email}`,
            run: (token) => handleSaveEdit(token),
          })
          return
        }
        toast({
          variant: "destructive",
          title: "Update failed",
          description: res.error || "Could not update member access.",
        })
        return
      }

      toast({
        title: "Access updated",
        description: `Updated organizations and access level for ${memberToEdit.email}.`,
      })
      setMemberToEdit(null)
      await fetchTeamData()
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Update failed",
        description: error.message || "Could not update member access.",
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleResendInvite = async (member: TeamMember) => {
    if (!user || busyMemberId === member.id) return
    setBusyMemberId(member.id)
    try {
      const idToken = await user.getIdToken()
      const res = await resendTeamInvitation(idToken, member.id)
      if (!res.success || !res.data) {
        throw new Error(res.error || "Could not resend invitation.")
      }
      let copiedToClipboard = false
      if (res.data.inviteUrl && typeof navigator !== "undefined" && navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(res.data.inviteUrl)
          copiedToClipboard = true
        } catch {
          copiedToClipboard = false
        }
      }
      toast({
        variant: res.data.emailSent ? "default" : "destructive",
        title: res.data.emailSent ? "Invitation resent" : "Link rotated (email delivery failed)",
        description: res.data.emailSent
          ? copiedToClipboard
            ? `Sent a fresh invitation link to ${member.email} (and copied it to clipboard).`
            : `Sent a fresh invitation link to ${member.email}.`
          : copiedToClipboard
            ? `Email delivery failed, but the fresh invite link for ${member.email} was copied to your clipboard.`
            : `Email delivery failed for ${member.email}. Please try resending again.`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Resend failed",
        description: err?.message || "Could not resend invitation.",
      })
    } finally {
      setBusyMemberId(null)
    }
  }

  const handleToggleStatus = async (member: TeamMember, stepUpToken?: string) => {
    if (!user || busyMemberId === member.id) return
    if (member.status === "Pending") {
      await handleResendInvite(member)
      return
    }

    const newStatus = member.status === "Active" ? "Suspended" : "Active"
    setBusyMemberId(member.id)
    try {
      const idToken = await user.getIdToken()
      const res = await updateTeamMemberStatus(idToken, member.id, newStatus, stepUpToken)
      if (!res.success) {
        if (typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
          setPendingStepUp({
            label: `${newStatus === "Suspended" ? "suspend" : "restore"} access for ${member.email}`,
            run: (token) => handleToggleStatus(member, token),
          })
          return
        }
        toast({
          variant: "destructive",
          title: "Status update failed",
          description: res.error || "Could not update member status.",
        })
        return
      }

      toast({
        title: `Access ${newStatus === "Active" ? "restored" : "suspended"}`,
        description: `${member.email} is now ${newStatus.toLowerCase()}.`,
      })
      await fetchTeamData()
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Update failed",
        description: error.message || "Could not update member status.",
      })
    } finally {
      setBusyMemberId(null)
    }
  }

  const handleDeleteMember = async (member: TeamMember, stepUpToken?: string) => {
    if (!user || busyMemberId === member.id) return
    setBusyMemberId(member.id)
    try {
      const idToken = await user.getIdToken()
      const res = await deleteTeamMember(idToken, member.id, stepUpToken)
      if (!res.success) {
        if (typeof res.error === "string" && res.error.includes("MFA_STEP_UP_REQUIRED")) {
          setPendingStepUp({
            label: `revoke workspace access for ${member.email}`,
            run: (token) => handleDeleteMember(member, token),
          })
          return
        }
        toast({
          variant: "destructive",
          title: "Removal failed",
          description: res.error || "Could not revoke access.",
        })
        return
      }

      toast({
        title: "Access revoked",
        description: `${member.email} has been removed from all assigned organizations.`,
      })
      setMemberToDelete(null)
      await fetchTeamData()
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Removal failed",
        description: error.message || "Could not revoke access.",
      })
    } finally {
      setBusyMemberId(null)
    }
  }

  const renderAccessForm = (
    selectedOrgIds: string[],
    setSelectedOrgIds: (ids: string[]) => void,
    orgAccessMap: OrgAccessMap,
    setOrgAccessMap: React.Dispatch<React.SetStateAction<OrgAccessMap>>,
    idPrefix: string
  ) => {
    const toggleOrg = (orgId: string) => {
      const nextIds = toggleSelection(selectedOrgIds, orgId)
      setSelectedOrgIds(nextIds)
      if (!selectedOrgIds.includes(orgId) && !orgAccessMap[orgId]) {
        setOrgAccessMap((prev) => ({
          ...prev,
          [orgId]: { mode: "services", permissions: ["Email: Read"] },
        }))
      }
    }

    const selectAllOrgs = () => {
      if (selectedOrgIds.length === orgs.length) {
        setSelectedOrgIds([])
        return
      }
      const allIds = orgs.map((o) => o.id)
      setSelectedOrgIds(allIds)
      setOrgAccessMap((prev) => {
        const next = { ...prev }
        for (const oid of allIds) {
          if (!next[oid]) {
            next[oid] = { mode: "services", permissions: ["Email: Read"] }
          }
        }
        return next
      })
    }

    return (
      <div className="space-y-5">
        {/* Organizations */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-medium text-foreground">
              Organizations ({selectedOrgIds.length} selected)
            </Label>
            {orgs.length > 1 && (
              <button
                type="button"
                onClick={selectAllOrgs}
                className="text-[11px] font-medium text-primary hover:underline"
              >
                {selectedOrgIds.length === orgs.length ? "Clear all" : "Select all"}
              </button>
            )}
          </div>
          <div className="max-h-36 overflow-y-auto rounded-lg border border-border divide-y divide-border bg-card">
            {orgs.map((org) => {
              const checked = selectedOrgIds.includes(org.id)
              return (
                <label
                  key={org.id}
                  htmlFor={`${idPrefix}-org-${org.id}`}
                  className="flex items-center gap-2.5 px-3 py-2 text-xs hover:bg-background cursor-pointer"
                >
                  <Checkbox
                    id={`${idPrefix}-org-${org.id}`}
                    checked={checked}
                    onCheckedChange={() => toggleOrg(org.id)}
                  />
                  <span className="font-medium text-foreground truncate">{org.name}</span>
                  {org.domain && (
                    <span className="font-mono text-[11px] text-muted-foreground ml-auto shrink-0">
                      {org.domain}
                    </span>
                  )}
                </label>
              )
            })}
          </div>
        </div>

        {/* Per-Organization Permission Level Settings */}
        {selectedOrgIds.length > 0 && (
          <div className="space-y-3">
            <Label className="text-xs font-medium text-foreground">
              Permission Level per Organization
            </Label>
            <div className="space-y-3">
              {selectedOrgIds.map((oid) => {
                const org = orgMap.get(oid)
                const cfg = orgAccessMap[oid] || { mode: "services", permissions: [] }
                const setOrgMode = (mode: "admin" | "services") => {
                  setOrgAccessMap((prev) => ({
                    ...prev,
                    [oid]: {
                      mode,
                      permissions:
                        mode === "admin"
                          ? [...ADMIN_ALL_PERMISSIONS]
                          : prev[oid]?.permissions.filter((p) => p !== ORG_ADMIN_PERMISSION) || [
                              "Email: Read",
                            ],
                    },
                  }))
                }
                const toggleOrgPerm = (permId: string) => {
                  setOrgAccessMap((prev) => {
                    const current = prev[oid]?.permissions || []
                    return {
                      ...prev,
                      [oid]: {
                        mode: "services",
                        permissions: toggleSelection(current, permId),
                      },
                    }
                  })
                }

                return (
                  <div
                    key={oid}
                    className="rounded-lg border border-border bg-background/40 p-3.5 space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Building2 className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                        <span className="text-xs font-semibold text-foreground truncate">
                          {org?.name || "Organization"}
                        </span>
                        {org?.domain && (
                          <span className="text-[11px] font-mono text-muted-foreground truncate">
                            {org.domain}
                          </span>
                        )}
                      </div>

                      <div className="inline-flex rounded-lg border border-border bg-card p-0.5 shrink-0 self-start sm:self-auto">
                        <button
                          type="button"
                          onClick={() => setOrgMode("admin")}
                          className={cn(
                            "px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors flex items-center gap-1",
                            cfg.mode === "admin"
                              ? "bg-primary text-primary-foreground"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <ShieldCheck className="w-3 h-3" />
                          Admin
                        </button>
                        <button
                          type="button"
                          onClick={() => setOrgMode("services")}
                          className={cn(
                            "px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors flex items-center gap-1",
                            cfg.mode === "services"
                              ? "bg-primary text-primary-foreground"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <SlidersHorizontal className="w-3 h-3" />
                          Assign Services
                        </button>
                      </div>
                    </div>

                    {cfg.mode === "admin" ? (
                      <p className="text-[11px] text-muted-foreground">
                        Full access to all services and team management for this organization (cannot delete organization).
                      </p>
                    ) : (
                      <div className="space-y-2.5 pt-1">
                        <div className="flex flex-wrap items-center gap-1.5 pb-1">
                          <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider mr-1">
                            Role Presets:
                          </span>
                          {RBAC_ROLE_PRESETS.filter((r) => r.id !== "ORG_ADMIN" && r.id !== "CUSTOM").map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() =>
                                setOrgAccessMap((prev) => ({
                                  ...prev,
                                  [oid]: {
                                    mode: "services",
                                    permissions: [...preset.permissions],
                                  },
                                }))
                              }
                              title={preset.description}
                              className="px-2 py-0.5 rounded border border-border bg-card hover:bg-muted text-[11px] font-medium text-foreground transition-colors"
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                        {PERMISSION_GROUPS.map((group) => {
                          const groupOptions = SERVICE_PERMISSION_OPTIONS.filter(
                            (opt) => opt.group === group
                          )
                          return (
                            <div key={group} className="space-y-1.5">
                              <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                                {group}
                              </p>
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                {groupOptions.map((opt) => {
                                  const checked = cfg.permissions.includes(opt.id)
                                  return (
                                    <label
                                      key={opt.id}
                                      htmlFor={`${idPrefix}-${oid}-perm-${opt.id}`}
                                      className={cn(
                                        "flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs cursor-pointer transition-colors",
                                        checked
                                          ? "border-primary/40 bg-card"
                                          : "border-border bg-card hover:border-input"
                                      )}
                                    >
                                      <Checkbox
                                        id={`${idPrefix}-${oid}-perm-${opt.id}`}
                                        checked={checked}
                                        className="mt-0.5"
                                        onCheckedChange={() => toggleOrgPerm(opt.id)}
                                      />
                                      <div className="space-y-0.5">
                                        <span className="text-foreground font-medium block">
                                          {opt.label}
                                        </span>
                                        <span className="text-[10px] text-muted-foreground leading-tight block">
                                          {opt.description}
                                        </span>
                                      </div>
                                    </label>
                                  )
                                })}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <DashboardShell>
      <div className="min-w-0 w-full space-y-6">
        {/* Header */}
        <PageHeader
          title="Invite & Permissions"
          className="pb-6"
          actions={
            orgs.length > 0 ? (
              <Dialog open={isInviteOpen} onOpenChange={setIsInviteOpen}>
                <DialogTrigger asChild>
                  <Button
                    onClick={handleOpenInvite}
                    className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg shrink-0"
                  >
                    <UserPlus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                    Invite member
                  </Button>
                </DialogTrigger>
                <DialogContent className="sm:max-w-2xl rounded-xl border border-border p-0 overflow-hidden bg-card flex flex-col max-h-[90dvh]">
                  <DialogHeader className="p-5 sm:p-6 pb-3 shrink-0 border-b border-border">
                    <DialogTitle className="font-headline font-semibold text-base text-foreground">
                      Invite Team Member
                    </DialogTitle>
                    <DialogDescription className="text-muted-foreground text-xs">
                      Assign organizations and configure Admin or service-level permissions per organization.
                    </DialogDescription>
                  </DialogHeader>
                  <div className="p-5 sm:p-6 space-y-5 flex-1 min-h-0 overflow-y-auto">
                    <div className="space-y-1.5">
                      <Label htmlFor="member-email" className="text-xs font-medium text-foreground">
                        Email Address
                      </Label>
                      <Input
                        id="member-email"
                        type="email"
                        placeholder="member@example.com"
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                        className="h-control border-border bg-card rounded-lg"
                      />
                    </div>
                    {activeGroups && <div className="space-y-2">
                      <Label htmlFor="invite-permission-group">Permission group</Label>
                      <select id="invite-permission-group" className="w-full rounded-md border border-input bg-background p-2 text-sm"
                        value={inviteGroup} onChange={event => { setInviteGroup(event.target.value); setInviteDomains([]) }}>
                        <option value="">Choose individual permissions</option>
                        {activeGroups.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
                      </select>
                      {inviteGroup && inviteGroup !== "SUPER_ADMIN" && <fieldset className="space-y-1">
                        <legend className="text-sm font-medium">Domain scope</legend>
                        <p className="text-sm text-muted-foreground">Leave all domains unchecked for workspace-wide access.</p>
                        {activeGroups.domains.map(domain => <label key={domain} className="flex gap-2 font-mono text-sm">
                          <input type="checkbox" checked={inviteDomains.includes(domain)}
                            onChange={event => setInviteDomains(current => event.target.checked ? [...current, domain] : current.filter(item => item !== domain))} />
                          {domain}
                        </label>)}
                      </fieldset>}
                    </div>}
                    {!inviteGroup && renderAccessForm(inviteOrgIds, setInviteOrgIds, inviteOrgAccess, setInviteOrgAccess, "invite")}
                    {!inviteGroup && inviteOrgIds.length > 0 && (
                      <div className="rounded-lg border border-border bg-background px-3.5 py-2.5 text-xs space-y-1">
                        <p className="font-semibold text-foreground">Effective access summary</p>
                        <p className="text-muted-foreground leading-relaxed">
                          <span className="font-mono text-foreground">
                            {inviteEmail.trim() || "invitee@company.com"}
                          </span>{" "}
                          will be invited as{" "}
                          <span className="font-medium text-foreground">Pending acceptance</span> to{" "}
                          {inviteOrgIds
                            .map((oid) => {
                              const o = orgMap.get(oid)
                              const cfg = inviteOrgAccess[oid]
                              const roleLabel =
                                cfg?.mode === "admin"
                                  ? "Organization Admin"
                                  : (cfg?.permissions || []).join(", ") || "No permissions"
                              return `${o?.name || o?.domain || oid} (${roleLabel})`
                            })
                            .join(" · ")}
                        </p>
                      </div>
                    )}
                  </div>
                  <DialogFooter className="bg-background p-4 border-t border-border flex flex-row justify-end gap-2 shrink-0">
                    <Button
                      variant="outline"
                      onClick={() => setIsInviteOpen(false)}
                      className="rounded-lg font-medium h-control px-4"
                    >
                      Cancel
                    </Button>
                    <Button
                      onClick={() => void handleInvite()}
                      disabled={
                        isSubmitting ||
                        !inviteEmail.trim() ||
                        (!inviteGroup && !isAccessMapValid(inviteOrgIds, inviteOrgAccess))
                      }
                      className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
                    >
                      {isSubmitting ? (
                        <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                      ) : (
                        "Send invitation"
                      )}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            ) : undefined
          }
        />

        <Card className="bg-card border border-border/80 shadow-none overflow-hidden rounded-xl">
          <CardContent className="p-0">
            {teamLoadError ? (
              <div role="alert" className="space-y-3 p-5 text-sm">
                <p>{teamLoadError}</p>
                <Button size="sm" variant="outline" onClick={() => void fetchTeamData()}>Retry</Button>
              </div>
            ) : isLoading || isContextOrgsLoading ? (
              <TableSkeleton rows={4} cols={5} />
            ) : members.length === 0 ? (
              <div className="py-20 text-center space-y-3 px-4 max-w-sm mx-auto">
                <div className="w-12 h-12 rounded-xl bg-background border border-border/80 flex items-center justify-center mx-auto text-muted-foreground">
                  <Users className="w-5 h-5" strokeWidth={1.5} />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-headline font-semibold text-foreground">
                    No team members invited
                  </h3>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {orgs.length > 0
                      ? "Invite team members to collaborate across your organizations."
                      : "Register your own organization in Account Home to invite team members."}
                  </p>
                </div>
              </div>
            ) : (
              <>
                {/* Desktop View */}
                <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-background/50 hover:bg-background/50 border-b border-border/80">
                        <TableHead className="text-xs font-medium py-3 pl-6 text-muted-foreground">
                          Team member
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                          Organizations
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                          Access
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                          Status
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-right pr-6 text-muted-foreground">
                          Actions
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {members.map((member) => {
                        const assignedIds = getMemberOrgIds(member)
                        const admin = isMemberAdmin(member)
                        const servicePerms = (member.permissions || []).filter(
                          (p) => p !== ORG_ADMIN_PERMISSION
                        )

                        return (
                          <TableRow
                            key={member.id}
                            className="border-b border-border last:border-0 hover:bg-background/60 transition-colors"
                          >
                            <TableCell className="pl-6 py-3.5 align-top">
                              <span className="text-xs font-mono text-foreground">
                                {member.email}
                              </span>
                            </TableCell>

                            <TableCell className="py-3.5 align-top">
                              <div className="flex flex-wrap gap-1.5">
                                {assignedIds.length === 0 ? (
                                  <span className="text-xs text-muted-foreground">None assigned</span>
                                ) : (
                                  assignedIds.map((oid) => (
                                    <span
                                      key={oid}
                                      className="inline-flex items-center gap-1 text-[11px] font-medium text-foreground bg-muted px-2 py-0.5 rounded-md"
                                    >
                                      <Building2 className="w-3 h-3 text-muted-foreground" strokeWidth={1.5} />
                                      {orgMap.get(oid)?.name || "Organization"}
                                    </span>
                                  ))
                                )}
                              </div>
                            </TableCell>

                            <TableCell className="py-3.5 align-top">
                              {admin ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-primary bg-primary/10 px-2 py-0.5 rounded-md">
                                  <ShieldCheck className="w-3 h-3" strokeWidth={1.75} />
                                  Admin
                                </span>
                              ) : (
                                <div className="flex flex-wrap gap-1">
                                  {servicePerms.length === 0 ? (
                                    <span className="text-[11px] text-muted-foreground">No permissions</span>
                                  ) : (
                                    servicePerms.map((p) => (
                                      <span
                                        key={p}
                                        className="text-[11px] font-mono text-muted-foreground bg-background border border-border/80 px-1.5 py-0.5 rounded"
                                      >
                                        {p}
                                      </span>
                                    ))
                                  )}
                                </div>
                              )}
                            </TableCell>

                            <TableCell className="py-3.5 align-top">
                              <StatusBadge status={member.status} />
                            </TableCell>

                            <TableCell className="text-right pr-6 py-3.5 align-top">
                              <div className="flex items-center justify-end gap-2">
                                {member.status === "Pending" ? (
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    disabled={busyMemberId === member.id}
                                    onClick={() => void handleResendInvite(member)}
                                    className="h-control-sm w-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors"
                                    title="Resend invitation"
                                    aria-label={`Resend invitation to ${member.email}`}
                                  >
                                    {busyMemberId === member.id ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} />
                                    ) : (
                                      <RotateCw className="w-3.5 h-3.5" strokeWidth={1.5} />
                                    )}
                                  </Button>
                                ) : (
                                  <Switch
                                    checked={member.status === "Active"}
                                    disabled={busyMemberId === member.id}
                                    aria-label={
                                      member.status === "Active"
                                        ? `Suspend access for ${member.email}`
                                        : `Restore access for ${member.email}`
                                    }
                                    onCheckedChange={() => void handleToggleStatus(member)}
                                    title={
                                      member.status === "Active"
                                        ? "Suspend access"
                                        : "Restore access"
                                    }
                                    className="scale-90"
                                  />
                                )}
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => handleOpenEdit(member)}
                                  className="h-control-sm w-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors"
                                  title="Edit organizations and access"
                                  aria-label={`Edit access for ${member.email}`}
                                >
                                  <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => setMemberToDelete(member)}
                                  className="h-control-sm w-8 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg transition-colors"
                                  title="Revoke access"
                                  aria-label={`Revoke access for ${member.email}`}
                                >
                                  <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>

                {/* Mobile View */}
                <div className="block md:hidden divide-y divide-border">
                  {members.map((member) => {
                    const assignedIds = getMemberOrgIds(member)
                    const admin = isMemberAdmin(member)
                    const servicePerms = (member.permissions || []).filter(
                      (p) => p !== ORG_ADMIN_PERMISSION
                    )

                    return (
                      <div key={member.id} className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-3">
                          <span className="text-xs font-mono text-foreground truncate">
                            {member.email}
                          </span>
                          <StatusBadge status={member.status} />
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {assignedIds.map((oid) => (
                            <span
                              key={oid}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-foreground bg-muted px-2 py-0.5 rounded-md"
                            >
                              <Building2 className="w-3 h-3 text-muted-foreground" strokeWidth={1.5} />
                              {orgMap.get(oid)?.name || "Organization"}
                            </span>
                          ))}
                        </div>

                        {admin ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-primary bg-primary/10 px-2 py-0.5 rounded-md">
                            <ShieldCheck className="w-3 h-3" strokeWidth={1.75} />
                            Admin
                          </span>
                        ) : (
                          servicePerms.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {servicePerms.map((p) => (
                                <span
                                  key={p}
                                  className="text-[10px] font-mono text-muted-foreground bg-background border border-border/80 px-1.5 py-0.5 rounded"
                                >
                                  {p}
                                </span>
                              ))}
                            </div>
                          )
                        )}

                        <div className="flex items-center justify-end gap-2 pt-1">
                          {member.status === "Pending" ? (
                            <Button
                              variant="ghost"
                              size="icon"
                              disabled={busyMemberId === member.id}
                              aria-label={`Resend invitation to ${member.email}`}
                              onClick={() => void handleResendInvite(member)}
                              className="h-control-sm w-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                            >
                              {busyMemberId === member.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} />
                              ) : (
                                <RotateCw className="w-3.5 h-3.5" strokeWidth={1.5} />
                              )}
                            </Button>
                          ) : (
                            <Switch
                              checked={member.status === "Active"}
                              disabled={busyMemberId === member.id}
                              aria-label={
                                member.status === "Active"
                                  ? `Suspend access for ${member.email}`
                                  : `Restore access for ${member.email}`
                              }
                              onCheckedChange={() => void handleToggleStatus(member)}
                              className="scale-90"
                            />
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Edit access for ${member.email}`}
                            onClick={() => handleOpenEdit(member)}
                            className="h-control-sm w-8 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg"
                          >
                            <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Revoke access for ${member.email}`}
                            onClick={() => setMemberToDelete(member)}
                            className="h-control-sm w-8 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-lg"
                          >
                            <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </CardContent>
        </Card>

        {/* Edit access dialog */}
        <Dialog open={!!memberToEdit} onOpenChange={(open) => !open && setMemberToEdit(null)}>
          <DialogContent className="sm:max-w-2xl rounded-xl border border-border p-0 overflow-hidden bg-card flex flex-col max-h-[90dvh]">
            <DialogHeader className="p-5 sm:p-6 pb-3 shrink-0 border-b border-border">
              <DialogTitle className="font-headline font-semibold text-base text-foreground">
                Edit Member Access
              </DialogTitle>
              <DialogDescription className="text-muted-foreground text-xs">
                Update organization allocations and per-organization permissions for{" "}
                <span className="font-mono text-foreground">{memberToEdit?.email}</span>.
              </DialogDescription>
            </DialogHeader>
            <div className="p-5 sm:p-6 flex-1 min-h-0 overflow-y-auto">
              {renderAccessForm(
                editOrgIds,
                setEditOrgIds,
                editOrgAccess,
                setEditOrgAccess,
                "edit"
              )}
            </div>
            <DialogFooter className="bg-background p-4 border-t border-border flex flex-row justify-end gap-2 shrink-0">
              <Button
                variant="outline"
                onClick={() => setMemberToEdit(null)}
                className="rounded-lg font-medium h-control px-4"
              >
                Cancel
              </Button>
              <Button
                onClick={() => void handleSaveEdit()}
                disabled={isSubmitting || !isAccessMapValid(editOrgIds, editOrgAccess)}
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
              >
                {isSubmitting ? (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                ) : (
                  "Save changes"
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Revoke confirmation dialog */}
        <AlertDialog
          open={!!memberToDelete}
          onOpenChange={(open) => !open && setMemberToDelete(null)}
        >
          <AlertDialogContent className="bg-card border border-border rounded-xl p-6 max-w-md">
            <AlertDialogHeader className="space-y-2 text-left">
              <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                Revoke team member access
              </AlertDialogTitle>
              <AlertDialogDescription className="text-muted-foreground text-xs leading-relaxed">
                Revoke administrative access for{" "}
                <span className="font-mono text-foreground">{memberToDelete?.email}</span> across all
                assigned organizations? They will immediately lose access.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="gap-2 pt-4">
              <AlertDialogCancel className="h-control px-4 font-medium rounded-lg">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={Boolean(memberToDelete && busyMemberId === memberToDelete.id)}
                onClick={() => memberToDelete && void handleDeleteMember(memberToDelete)}
                className="h-control px-4 font-medium bg-destructive hover:bg-destructive/90 text-white rounded-lg"
              >
                Revoke access
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {activeGroups && <PermissionGroups key={activeOrgId} accountId={activeOrgId}
          data={activeGroups} onChange={fetchGroups} requestStepUp={setPendingStepUp} />}

        <StepUpMfaDialog
          open={Boolean(pendingStepUp)}
          onOpenChange={(open) => {
            if (!open) setPendingStepUp(null)
          }}
          actionLabel={pendingStepUp?.label || "perform this administrative action"}
          onVerified={(token) => {
            const action = pendingStepUp
            setPendingStepUp(null)
            if (action) {
              void action.run(token)
            }
          }}
        />
      </div>
    </DashboardShell>
  )
}
