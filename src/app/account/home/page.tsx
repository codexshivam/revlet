"use client"

import dynamic from "next/dynamic"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"

const SetupChecklist = dynamic(
  () => import("@/components/org/setup-checklist").then((mod) => mod.SetupChecklist),
  { ssr: false }
)
const PendingInvitationsBanner = dynamic(
  () =>
    import("@/components/org/pending-invitations-banner").then(
      (mod) => mod.PendingInvitationsBanner
    ),
  { ssr: false }
)
const StepUpMfaDialog = dynamic(
  () => import("@/components/security/step-up-mfa-dialog").then((mod) => mod.StepUpMfaDialog),
  { ssr: false }
)
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  MoreVertical,
  Plus,
  Building2,
  Edit2,
  LogOut,
  Globe,
  Loader2,
  Trash2,
  Settings,
} from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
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
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Separator } from "@/components/ui/separator"
import { useState, useEffect, useRef } from "react"
import { toast } from "@/hooks/use-toast"
import { useAuth, useUser } from "@/firebase"
import { updateProfile } from "firebase/auth"
import { useRouter } from "next/navigation"
import {
  createOrganizationWorkspace,
  updateOrganizationWorkspace,
  leaveOrganizationWorkspace,
  deleteOrganization,
} from "@/app/actions/organization"
import { syncAccountProfile } from "@/app/actions/account-privacy"
import { validateDomain } from "@/lib/domain-validation"
import { signOutSession } from "@/lib/session-signout"
import { cn } from "@/lib/utils"
import { useActiveOrg } from "@/hooks/use-active-org"
import { TableSkeleton } from "@/components/ui/table-skeleton"

interface Organization {
  id: string
  name: string
  address: string
  phone: string
  currentEmail: string
  domain: string
  contactName: string
  contactPhone: string
  contactEmail: string
  description: string
  code: string
  ownerId: string
  ownerName?: string
  status?: string
  cloudflareZoneId?: string
  mailServiceActive?: boolean
  mailMonthlyLimit?: number
  mailDailyLimit?: number
  mailMonthlySent?: number
  mailDailySent?: number
  createdAt: any
}

export default function AccountHomePage() {
  const router = useRouter()
  const auth = useAuth()
  const { user, loading: authLoading } = useUser()
  const [pendingDeleteOrg, setPendingDeleteOrg] = useState<{ id: string; name: string } | null>(null)
  const [leavingOrgId, setLeavingOrgId] = useState<string | null>(null)
  const saveSubmittingRef = useRef(false)
  const {
    orgs: providerOrgs,
    loading: isLoadingOrgs,
    setActiveOrgId,
  } = useActiveOrg()

  const orgs = providerOrgs as Organization[]
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [isEditNameOpen, setIsEditNameOpen] = useState(false)
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false)
  const [isSignOutOpen, setIsSignOutOpen] = useState(false)
  const [isLoggingOut, setIsLoggingOut] = useState(false)
  const [editingOrg, setEditingOrg] = useState<Organization | null>(null)
  const [legalAccepted, setLegalAccepted] = useState(false)
  const [deleteConfirmName, setDeleteConfirmName] = useState("")
  const [errors, setErrors] = useState<Record<string, string>>({})

  // Form state
  const [formData, setFormData] = useState({
    name: "",
    address: "",
    phone: "",
    currentEmail: "",
    domain: "",
    contactName: "",
    contactPhone: "",
    contactEmail: "",
    description: "",
  })

  const [accountName, setAccountName] = useState("")
  const [localDisplayName, setLocalDisplayName] = useState("")
  const [isUpdatingAccount, setIsUpdatingAccount] = useState(false)

  const handleInputChange = (field: string, value: string) => {
    setFormData((prev) => ({ ...prev, [field]: value }))
    if (errors[field]) {
      setErrors((prev) => {
        const next = { ...prev }
        delete next[field]
        return next
      })
    }
  }

  const validateForm = () => {
    const tempErrors: Record<string, string> = {}

    if (!formData.name.trim()) {
      tempErrors.name = "Organization legal name is required"
    } else if (formData.name.trim().length < 3) {
      tempErrors.name = "Name must be at least 3 characters"
    }

    if (!editingOrg) {
      const domainCheck = validateDomain(formData.domain)
      if (!domainCheck.valid) {
        tempErrors.domain = domainCheck.error || "Enter a valid domain (e.g. example.com)"
      }
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!formData.contactEmail.trim()) {
      tempErrors.contactEmail = "Representative email is required"
    } else if (!emailRegex.test(formData.contactEmail.trim())) {
      tempErrors.contactEmail = "Enter a valid email address"
    }

    if (formData.currentEmail.trim() && !emailRegex.test(formData.currentEmail.trim())) {
      tempErrors.currentEmail = "Enter a valid email address"
    }

    if (!formData.contactName.trim()) {
      tempErrors.contactName = "Authorized contact name is required"
    }

    if (formData.contactPhone.trim()) {
      const phoneRegex = /^\+?[0-9\s\-()]{7,20}$/
      if (!phoneRegex.test(formData.contactPhone.trim())) {
        tempErrors.contactPhone = "Enter a valid phone number (7–20 digits)"
      }
    }

    setErrors(tempErrors)
    return Object.keys(tempErrors).length === 0
  }

  useEffect(() => {
    if (user) {
      setLocalDisplayName(user.displayName || "Administrative portal")
      setAccountName(user.displayName || "")
    }
  }, [user])

  useEffect(() => {
    // Restore pointer events whenever all dialogs close
    if (!isDialogOpen && !isDeleteDialogOpen && !isSignOutOpen && !isEditNameOpen) {
      if (typeof document !== "undefined") {
        document.body.style.pointerEvents = ""
      }
    }
  }, [isDialogOpen, isDeleteDialogOpen, isSignOutOpen, isEditNameOpen])

  useEffect(() => {
    if (authLoading) return
    if (!user) {
      router.replace("/login")
    }
  }, [user, authLoading, router])

  const handleOpenEdit = (org: Organization) => {
    setEditingOrg(org)
    setErrors({})
    setFormData({
      name: org.name || "",
      address: org.address || "",
      phone: org.phone || "",
      currentEmail: org.currentEmail || "",
      domain: org.domain || "",
      contactName: org.contactName || "",
      contactPhone: org.contactPhone || "",
      contactEmail: org.contactEmail || "",
      description: org.description || "",
    })
    setIsDialogOpen(true)
  }

  const handleOpenCreate = () => {
    setEditingOrg(null)
    setLegalAccepted(false)
    setErrors({})
    setFormData({
      name: "",
      address: "",
      phone: "",
      currentEmail: "",
      domain: "",
      contactName: "",
      contactPhone: "",
      contactEmail: "",
      description: "",
    })
    setIsDialogOpen(true)
  }

  const handleSaveOrg = async () => {
    if (!user || saveSubmittingRef.current) return

    if (!validateForm()) {
      toast({
        variant: "destructive",
        title: "Validation failed",
        description: "Please correct the highlighted fields before saving.",
      })
      return
    }

    saveSubmittingRef.current = true
    setIsSubmitting(true)
    try {
      const idToken = await user.getIdToken()
      if (editingOrg) {
        const updateRes = await updateOrganizationWorkspace(idToken, editingOrg.id, {
          name: formData.name.trim(),
          address: formData.address.trim(),
          phone: formData.phone.trim(),
          currentEmail: formData.currentEmail.trim(),
          contactName: formData.contactName.trim(),
          contactPhone: formData.contactPhone.trim(),
          contactEmail: formData.contactEmail.trim(),
          description: formData.description.trim(),
        })
        if (!updateRes.success) {
          throw new Error(updateRes.error || "Failed to update organization.")
        }
        toast({
          title: "Organization updated",
          description: "Changes have been saved successfully.",
        })
      } else {
        const domainCheck = validateDomain(formData.domain)
        const createRes = await createOrganizationWorkspace(idToken, {
          name: formData.name.trim(),
          domain: domainCheck.domain,
          address: formData.address.trim(),
          phone: formData.phone.trim(),
          currentEmail: formData.currentEmail.trim(),
          contactName: formData.contactName.trim(),
          contactPhone: formData.contactPhone.trim(),
          contactEmail: formData.contactEmail.trim(),
          description: formData.description.trim(),
          legalAccepted,
        })
        if (!createRes.success || !createRes.data?.id) {
          throw new Error(createRes.error || "Failed to register organization.")
        }
        setActiveOrgId(createRes.data.id)
        toast({
          title: "Organization registered",
          description: `${formData.name} has been added to your account.`,
        })
      }
      setIsDialogOpen(false)
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Operation failed",
        description: error.message || "An unexpected error occurred.",
      })
    } finally {
      saveSubmittingRef.current = false
      setIsSubmitting(false)
    }
  }

  const handleLeaveOrg = async (org: Organization) => {
    if (!user || leavingOrgId) return
    if (!window.confirm(`Leave "${org.name}"? You will lose access unless re-invited.`)) {
      return
    }
    setLeavingOrgId(org.id)
    try {
      const idToken = await user.getIdToken()
      const res = await leaveOrganizationWorkspace(idToken, org.id)
      if (!res.success) {
        throw new Error(res.error || "Could not leave organization.")
      }
      const remaining = orgs.filter((o) => o.id !== org.id)
      setActiveOrgId(remaining.length > 0 ? remaining[0].id : "")
      toast({
        title: "Left organization",
        description: `You have left "${org.name}".`,
      })
    } catch (err: any) {
      toast({
        variant: "destructive",
        title: "Could not leave organization",
        description: err?.message || "Please try again.",
      })
    } finally {
      setLeavingOrgId(null)
    }
  }

  const handleDeleteOrg = async (
    stepUpToken?: string,
    overrideTarget?: { id: string; name: string }
  ) => {
    const target = overrideTarget || (editingOrg ? { id: editingOrg.id, name: editingOrg.name } : null)
    if (!target || !user) return
    const targetOrgId = target.id
    const targetOrgName = target.name
    setIsSubmitting(true)

    try {
      const idToken = await user.getIdToken()
      const res = await deleteOrganization(idToken, targetOrgId, stepUpToken)

      if (!res.success) {
        if (res.error?.includes("MFA_STEP_UP_REQUIRED")) {
          // Close AlertDialog first to avoid Radix dialog stacking, preserving target independently
          setIsDeleteDialogOpen(false)
          setPendingDeleteOrg({ id: targetOrgId, name: targetOrgName })
          return
        }
        throw new Error(res.error || "Could not delete organization.")
      }

      toast({
        title: "Organization deleted",
        description: `"${targetOrgName}" has been permanently removed.`,
      })

      if (typeof window !== "undefined") {
        const remaining = orgs.filter((o) => o.id !== targetOrgId)
        const nextId = remaining.length > 0 ? remaining[0].id : ""
        setActiveOrgId(nextId)
      }

      setIsDeleteDialogOpen(false)
      setIsDialogOpen(false)
      setDeleteConfirmName("")
      setEditingOrg(null)
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Deletion failed",
        description: error.message || "Could not delete organization.",
      })
    } finally {
      setIsSubmitting(false)
      if (typeof document !== "undefined") {
        document.body.style.pointerEvents = ""
      }
    }
  }

  const handleUpdateAccountName = async () => {
    if (!user || !accountName.trim()) return
    setIsUpdatingAccount(true)
    try {
      await updateProfile(user, { displayName: accountName.trim() })
      try {
        const freshToken = await user.getIdToken(true)
        await syncAccountProfile(freshToken, { displayName: accountName.trim() })
      } catch {
        // Non-blocking Firestore profile sync
      }
      setLocalDisplayName(accountName.trim())
      setIsEditNameOpen(false)
      toast({
        title: "Account name updated",
        description: "Your display name has been saved.",
      })
    } catch {
      toast({
        variant: "destructive",
        title: "Update failed",
        description: "Could not update display name.",
      })
    } finally {
      setIsUpdatingAccount(false)
    }
  }

  const handleLogout = async () => {
    setIsLoggingOut(true)
    try {
      await signOutSession(auth)
      toast({
        title: "Signed out",
        description: "You have been signed out of your account.",
      })
      router.replace("/login")
    } catch {
      toast({
        variant: "destructive",
        title: "Sign out failed",
        description: "Please try again.",
      })
      setIsLoggingOut(false)
    }
  }

  if (authLoading) {
    return (
      <DashboardShell>
        <div className="flex flex-col items-center justify-center h-96 gap-3">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" strokeWidth={1.5} />
          <p className="text-xs text-muted-foreground">Initializing session</p>
        </div>
      </DashboardShell>
    )
  }

  return (
    <DashboardShell>
      <div className="min-w-0 w-full space-y-6">
        {/* Header */}
        <PageHeader
          title={localDisplayName}
          actions={
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label="Account actions"
                    className="h-control w-9 bg-card border-border hover:bg-background rounded-lg"
                  >
                    <MoreVertical className="w-4 h-4 text-muted-foreground" strokeWidth={1.5} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-52 bg-card border border-border shadow-md rounded-xl p-1"
                >
                  <DropdownMenuItem
                    onSelect={() => setIsEditNameOpen(true)}
                    className="group gap-2 py-2 text-xs cursor-pointer rounded-lg focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:text-muted-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground"
                  >
                    <Edit2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Update Account Name</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => setIsSignOutOpen(true)}
                    className="group gap-2 py-2 text-xs text-destructive focus:bg-primary focus:text-primary-foreground data-[highlighted]:bg-primary data-[highlighted]:text-primary-foreground [&>svg]:focus:text-primary-foreground [&>svg]:data-[highlighted]:text-primary-foreground cursor-pointer rounded-lg"
                  >
                    <LogOut className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>Sign Out</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Button
                onClick={handleOpenCreate}
                className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg transition-colors shadow-none"
              >
                <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                Register Organization
              </Button>
            </>
          }
        />

        <PendingInvitationsBanner />
        <SetupChecklist />

        {/* Organizations container */}
        <Card className="bg-card border border-border/80 shadow-none overflow-hidden rounded-xl">
          <CardContent className="p-0">
            {isLoadingOrgs ? (
              <TableSkeleton />
            ) : orgs.length === 0 ? (
              <div className="py-20 text-center space-y-3 px-4 max-w-sm mx-auto">
                <div className="w-12 h-12 rounded-xl bg-background border border-border/80 flex items-center justify-center mx-auto text-muted-foreground">
                  <Building2 className="w-5 h-5" strokeWidth={1.5} />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-headline font-semibold text-foreground">
                    No Organizations Registered
                  </h3>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Register your organization to manage domain routing, email accounts, and workspaces.
                  </p>
                </div>
                <div className="pt-1">
                  <Button
                    size="sm"
                    onClick={handleOpenCreate}
                    className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
                  >
                    <Plus className="w-4 h-4 mr-1.5" strokeWidth={1.5} />
                    Register Organization
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {/* Desktop table */}
                <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-background/50 hover:bg-background/50 border-b border-border/80">
                        <TableHead className="text-xs font-medium py-3 pl-6 text-muted-foreground">
                          Organization
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                          Managed Domain
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                          Activated Services
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-right pr-6 text-muted-foreground">
                          Actions
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {orgs.map((org) => (
                        <TableRow
                          key={org.id}
                          className="group border-b border-border last:border-0 hover:bg-background/60 transition-colors"
                        >
                          <TableCell className="pl-6 py-4">
                            <div className="flex items-center gap-3">
                              <div className="w-8 h-8 rounded-lg border border-border/80 bg-background flex items-center justify-center text-muted-foreground group-hover:text-foreground transition-colors shrink-0">
                                <Building2 className="w-4 h-4 group-hover:text-foreground transition-colors" strokeWidth={1.5} />
                              </div>
                              <div className="flex flex-col">
                                <span className="text-xs font-medium text-foreground">
                                  {org.name}
                                </span>
                                <div className="flex items-center gap-2 pt-0.5">
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {org.code}
                                  </span>
                                  {org.ownerId !== user?.uid && (
                                    <span className="text-[11px] text-muted-foreground">
                                      Managed by {org.ownerName || org.contactName || "Organization Owner"}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </TableCell>

                          <TableCell className="py-4">
                            <div className="flex items-center gap-2">
                              <Globe className="w-3.5 h-3.5 text-muted-foreground" strokeWidth={1.5} />
                              <span className="text-xs font-mono text-foreground">
                                {org.domain}
                              </span>
                            </div>
                          </TableCell>

                          <TableCell className="py-4">
                            {(() => {
                              const services: string[] = []
                              if (org.cloudflareZoneId) services.push("DNS Management")
                              if (org.mailServiceActive) services.push("Email Service")
                              return services.length > 0 ? (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {services.map((svc) => (
                                    <span
                                      key={svc}
                                      className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-muted text-foreground border border-border/80"
                                    >
                                      {svc}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="text-xs font-mono text-muted-foreground">—</span>
                              )
                            })()}
                          </TableCell>

                          <TableCell className="text-right pr-6 py-4">
                            {org.ownerId === user?.uid ? (
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-control-sm px-3 font-medium border-border hover:bg-background text-foreground rounded-lg transition-colors"
                                onClick={() => handleOpenEdit(org)}
                              >
                                Manage
                              </Button>
                            ) : (
                              <div className="inline-flex items-center gap-2">
                                <span className="text-xs font-mono text-muted-foreground">
                                  Member
                                </span>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={leavingOrgId === org.id}
                                  className="h-7 px-2 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-md"
                                  onClick={() => void handleLeaveOrg(org)}
                                >
                                  {leavingOrgId === org.id ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    "Leave"
                                  )}
                                </Button>
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                {/* Mobile view */}
                <div className="block md:hidden divide-y divide-border">
                  {orgs.map((org) => (
                    <div key={org.id} className="p-4 space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-lg border border-border/80 bg-background flex items-center justify-center text-muted-foreground shrink-0">
                            <Building2 className="w-4 h-4" strokeWidth={1.5} />
                          </div>
                          <div>
                            <div className="text-xs font-medium text-foreground">{org.name}</div>
                            <span className="font-mono text-[11px] text-muted-foreground">{org.code}</span>
                            {org.ownerId !== user?.uid && (
                              <div className="text-[11px] text-muted-foreground mt-0.5">
                                Managed by {org.ownerName || org.contactName || "Organization Owner"}
                              </div>
                            )}
                          </div>
                        </div>

                        {org.ownerId === user?.uid ? (
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Organization settings for ${org.name || org.domain}`}
                            className="h-control-sm w-8 text-muted-foreground hover:text-foreground rounded-lg"
                            onClick={() => handleOpenEdit(org)}
                          >
                            <Settings className="w-4 h-4" strokeWidth={1.5} />
                          </Button>
                        ) : (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="text-xs font-mono text-muted-foreground">Member</span>
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={leavingOrgId === org.id}
                              className="h-7 px-2 text-muted-foreground hover:text-destructive hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded-md"
                              onClick={() => void handleLeaveOrg(org)}
                            >
                              {leavingOrgId === org.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                "Leave"
                              )}
                            </Button>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-between text-xs font-mono text-muted-foreground bg-background p-2.5 rounded-lg">
                        <span className="flex items-center gap-2">
                          <Globe className="w-3.5 h-3.5 text-muted-foreground" strokeWidth={1.5} />
                          {org.domain}
                        </span>
                      </div>

                      {(() => {
                        const services: string[] = []
                        if (org.cloudflareZoneId) services.push("DNS Management")
                        if (org.mailServiceActive) services.push("Email Service")
                        if (services.length === 0) return null
                        return (
                          <div className="flex flex-wrap items-center gap-1.5 bg-background p-2.5 rounded-lg">
                            {services.map((svc) => (
                              <span
                                key={svc}
                                className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-card border border-border text-foreground"
                              >
                                {svc}
                              </span>
                            ))}
                          </div>
                        )
                      })()}
                    </div>
                  ))}
                </div>
              </>
            )}
          </CardContent>
        </Card>

        {/* Dialogs */}
        <div className="dialogs-portal">
          {/* Edit account name dialog */}
          <Dialog open={isEditNameOpen} onOpenChange={setIsEditNameOpen}>
            <DialogContent className="max-w-md bg-card p-0 overflow-hidden rounded-xl border border-border">
              <DialogHeader className="border-b border-border p-6">
                <DialogTitle className="font-headline font-semibold text-base text-foreground">
                  Update Account Name
                </DialogTitle>
              </DialogHeader>
              <div className="p-6 space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="acc-name" className="text-xs font-medium text-foreground">
                    Display Name
                  </Label>
                  <Input
                    id="acc-name"
                    value={accountName}
                    onChange={(e) => setAccountName(e.target.value)}
                    placeholder="Alex Morgan"
                    className="h-control border-border bg-card rounded-lg"
                  />
                </div>
              </div>
              <DialogFooter className="bg-background p-4 border-t border-border flex justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={() => setIsEditNameOpen(false)}
                  className="rounded-lg font-medium h-control px-4"
                >
                  Cancel
                </Button>
                <Button
                  onClick={handleUpdateAccountName}
                  disabled={isUpdatingAccount || !accountName.trim()}
                  className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-4 rounded-lg"
                >
                  {isUpdatingAccount ? (
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.5} />
                  ) : (
                    "Save Changes"
                  )}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Register / edit organization dialog */}
          <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
            <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col bg-card p-0 overflow-hidden rounded-xl border border-border">
              <DialogHeader className="border-b border-border p-6 shrink-0">
                <DialogTitle className="font-headline font-semibold text-base text-foreground">
                  {editingOrg ? "Edit Organization Details" : "Register Organization"}
                </DialogTitle>
              </DialogHeader>

              <div className="flex-1 min-h-0 overflow-y-auto">
                <div className="p-6 space-y-6">
                  {/* Organization core */}
                  <div className="space-y-4">
                    <div className="text-xs font-medium text-foreground">
                      Organization Details
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="org-name"
                          className={cn(
                            "text-xs font-medium text-foreground",
                            errors.name && "text-destructive"
                          )}
                        >
                          Legal Name *
                        </Label>
                        <Input
                          id="org-name"
                          placeholder="Example Company"
                          value={formData.name}
                          onChange={(e) => handleInputChange("name", e.target.value)}
                          className={cn(
                            "h-9 border-border bg-card rounded-lg text-xs",
                            errors.name && "border-destructive focus-visible:ring-destructive/20"
                          )}
                        />
                        {errors.name && (
                          <span className="text-[11px] text-destructive block">{errors.name}</span>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Label
                          htmlFor="org-domain"
                          className={cn(
                            "text-xs font-medium text-foreground",
                            errors.domain && "text-destructive"
                          )}
                        >
                          Managed Domain * {editingOrg && <span className="text-muted-foreground font-normal">(immutable)</span>}
                        </Label>
                        <Input
                          id="org-domain"
                          placeholder="example.com"
                          value={formData.domain}
                          onChange={(e) => handleInputChange("domain", e.target.value)}
                          disabled={!!editingOrg}
                          className={cn(
                            "h-9 font-mono border-border bg-card rounded-lg text-xs",
                            errors.domain && "border-destructive focus-visible:ring-destructive/20",
                            !!editingOrg && "bg-background text-muted-foreground cursor-not-allowed"
                          )}
                        />
                        {errors.domain && (
                          <span className="text-[11px] text-destructive block">{errors.domain}</span>
                        )}
                        {!editingOrg && (
                          <span className="text-[11px] text-amber-700 dark:text-amber-300 font-medium block">
                            This domain name cannot be changed later after registration.
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="org-email"
                          className={cn(
                            "text-xs font-medium text-foreground",
                            errors.currentEmail && "text-destructive"
                          )}
                        >
                          General Contact Email
                        </Label>
                        <Input
                          id="org-email"
                          type="email"
                          placeholder="info@example.com"
                          value={formData.currentEmail}
                          onChange={(e) => handleInputChange("currentEmail", e.target.value)}
                          className={cn(
                            "h-9 border-border bg-card rounded-lg text-xs",
                            errors.currentEmail && "border-destructive focus-visible:ring-destructive/20"
                          )}
                        />
                        {errors.currentEmail && (
                          <span className="text-[11px] text-destructive block">{errors.currentEmail}</span>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="org-address" className="text-xs font-medium text-foreground">
                          Physical Address
                        </Label>
                        <Input
                          id="org-address"
                          placeholder="Street, City, Country"
                          value={formData.address}
                          onChange={(e) => handleInputChange("address", e.target.value)}
                          className="h-control border-border bg-card rounded-lg"
                        />
                      </div>
                    </div>
                  </div>

                  <Separator />

                  {/* Representative contact */}
                  <div className="space-y-4">
                    <div className="text-xs font-medium text-foreground">
                      Authorized Representative
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="org-desc" className="text-xs font-medium text-foreground">
                        Description (Optional)
                      </Label>
                      <Textarea
                        id="org-desc"
                        placeholder="Brief description of the organization..."
                        value={formData.description}
                        onChange={(e) => handleInputChange("description", e.target.value)}
                        className="min-h-[72px] border-border bg-card rounded-lg"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label
                        htmlFor="contact-name"
                        className={cn(
                          "text-xs font-medium text-foreground",
                          errors.contactName && "text-destructive"
                        )}
                      >
                        Representative Name *
                      </Label>
                      <Input
                        id="contact-name"
                        placeholder="Contact name"
                        value={formData.contactName}
                        onChange={(e) => handleInputChange("contactName", e.target.value)}
                        className={cn(
                          "h-9 border-border bg-card rounded-lg text-xs",
                          errors.contactName && "border-destructive focus-visible:ring-destructive/20"
                        )}
                      />
                      {errors.contactName && (
                        <span className="text-[11px] text-destructive block">{errors.contactName}</span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="contact-phone"
                          className={cn(
                            "text-xs font-medium text-foreground",
                            errors.contactPhone && "text-destructive"
                          )}
                        >
                          Phone Number
                        </Label>
                        <Input
                          id="contact-phone"
                          placeholder="+1 555 0100"
                          value={formData.contactPhone}
                          onChange={(e) => handleInputChange("contactPhone", e.target.value)}
                          className={cn(
                            "h-9 border-border bg-card rounded-lg text-xs",
                            errors.contactPhone && "border-destructive focus-visible:ring-destructive/20"
                          )}
                        />
                        {errors.contactPhone && (
                          <span className="text-[11px] text-destructive block">{errors.contactPhone}</span>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Label
                          htmlFor="contact-email"
                          className={cn(
                            "text-xs font-medium text-foreground",
                            errors.contactEmail && "text-destructive"
                          )}
                        >
                          Direct Email *
                        </Label>
                        <Input
                          id="contact-email"
                          type="email"
                          placeholder="representative@example.com"
                          value={formData.contactEmail}
                          onChange={(e) => handleInputChange("contactEmail", e.target.value)}
                          className={cn(
                            "h-9 border-border bg-card rounded-lg text-xs",
                            errors.contactEmail && "border-destructive focus-visible:ring-destructive/20"
                          )}
                        />
                        {errors.contactEmail && (
                          <span className="text-[11px] text-destructive block">{errors.contactEmail}</span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Danger zone in edit mode */}
                  {editingOrg && (
                    <div className="space-y-3 pt-2">
                      <Separator />
                      <div className="p-4 bg-rose-50/50 dark:bg-rose-950/40 border border-rose-200/80 dark:border-rose-800 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="space-y-0.5">
                          <p className="text-xs font-medium text-rose-900 dark:text-rose-300">Delete Organization</p>
                        </div>
                        <Button
                          variant="destructive"
                          size="sm"
                          className="h-control-sm px-3 font-medium rounded-lg shrink-0"
                          onClick={() => {
                            setIsDialogOpen(false)
                            setIsDeleteDialogOpen(true)
                          }}
                        >
                          <Trash2 className="w-3.5 h-3.5 mr-1.5" strokeWidth={1.5} />
                          Delete
                        </Button>
                      </div>
                    </div>
                  )}
                  {!editingOrg && (
                    <div className="flex items-start gap-2 pt-2">
                      <input
                        type="checkbox"
                        id="register-org-legal-accept"
                        checked={legalAccepted}
                        onChange={(e) => setLegalAccepted(e.target.checked)}
                        required
                        className="mt-0.5 h-4 w-4 rounded border-input text-primary focus:ring-primary"
                      />
                      <label
                        htmlFor="register-org-legal-accept"
                        className="text-xs text-muted-foreground leading-relaxed cursor-pointer select-none"
                      >
                        I agree to the{" "}
                        <a
                          href="https://revlet.me/terms/"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-primary hover:underline font-medium"
                        >
                          Terms of Service
                        </a>{" "}
                        and{" "}
                        <a
                          href="https://revlet.me/privacy/"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-primary hover:underline font-medium"
                        >
                          Privacy Policy
                        </a>
                        .
                      </label>
                    </div>
                  )}
                </div>
              </div>

              <DialogFooter className="bg-background p-4 border-t border-border flex justify-end gap-2 shrink-0">
                <Button
                  variant="outline"
                  onClick={() => setIsDialogOpen(false)}
                  className="rounded-lg font-medium h-control px-4"
                >
                  Cancel
                </Button>
                <Button
                  onClick={handleSaveOrg}
                  disabled={isSubmitting || (!editingOrg && !legalAccepted)}
                  className="bg-primary hover:bg-primary/95 !text-primary-foreground font-medium h-control px-5 rounded-lg"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.5} />
                  ) : editingOrg ? (
                    "Save Changes"
                  ) : (
                    "Confirm Registration"
                  )}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Sign out confirmation dialog */}
          <AlertDialog open={isSignOutOpen} onOpenChange={setIsSignOutOpen}>
            <AlertDialogContent className="bg-card border-border rounded-xl max-w-md">
              <AlertDialogHeader>
                <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                  Sign Out
                </AlertDialogTitle>
                <AlertDialogDescription className="text-xs text-muted-foreground leading-relaxed">
                  Are you sure you want to sign out? You will need to log back in to access your organizations and services.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="gap-2 pt-2">
                <AlertDialogCancel
                  disabled={isLoggingOut}
                  className="h-control font-medium rounded-lg"
                >
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  onClick={handleLogout}
                  disabled={isLoggingOut}
                  className="h-control font-medium bg-destructive hover:bg-destructive/90 text-white rounded-lg"
                >
                  {isLoggingOut && (
                    <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                  )}
                  Sign Out
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* Organization deletion confirmation dialog */}
          <AlertDialog
            open={isDeleteDialogOpen}
            onOpenChange={(open) => {
              setIsDeleteDialogOpen(open)
              if (!open) {
                setDeleteConfirmName("")
                setEditingOrg(null)
                if (typeof document !== "undefined") {
                  document.body.style.pointerEvents = ""
                }
              }
            }}
          >
            <AlertDialogContent className="max-w-md bg-card border border-border rounded-xl">
              <AlertDialogHeader>
                <AlertDialogTitle className="font-headline font-semibold text-base text-foreground">
                  Confirm Organization Deletion
                </AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="space-y-3 text-xs text-muted-foreground pt-1">
                    <p className="leading-relaxed">
                      This will permanently delete <span className="font-medium text-foreground">&quot;{editingOrg?.name}&quot;</span>. All DNS records, website configurations, and team access will be decommissioned. This action cannot be undone.
                    </p>
                    <div className="space-y-1.5 pt-1">
                      <Label className="text-xs font-medium text-foreground">
                        Type &quot;{editingOrg?.name}&quot; to confirm:
                      </Label>
                      <Input
                        placeholder={editingOrg?.name || "Organization name"}
                        value={deleteConfirmName}
                        onChange={(e) => setDeleteConfirmName(e.target.value)}
                        className="h-control border-border rounded-lg"
                      />
                    </div>
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter className="gap-2 pt-2">
                <AlertDialogCancel
                  onClick={() => {
                    setDeleteConfirmName("")
                    setIsDeleteDialogOpen(false)
                    if (typeof document !== "undefined") {
                      document.body.style.pointerEvents = ""
                    }
                  }}
                  className="h-control font-medium rounded-lg"
                >
                  Cancel
                </AlertDialogCancel>
                <Button
                  variant="destructive"
                  onClick={() => handleDeleteOrg()}
                  disabled={deleteConfirmName.trim() !== editingOrg?.name?.trim() || isSubmitting}
                  className="h-control px-4 font-medium rounded-lg"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-4 h-4 mr-1.5 animate-spin" strokeWidth={1.5} />
                  ) : (
                    "Delete Organization"
                  )}
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <StepUpMfaDialog
            open={Boolean(pendingDeleteOrg)}
            onOpenChange={(open) => { if (!open) setPendingDeleteOrg(null) }}
            actionLabel="Permanently Delete Organization"
            onVerified={async (freshToken) => {
              const target = pendingDeleteOrg
              setPendingDeleteOrg(null)
              if (target) {
                await handleDeleteOrg(freshToken, target)
              }
            }}
          />
        </div>
      </div>
    </DashboardShell>
  )
}
