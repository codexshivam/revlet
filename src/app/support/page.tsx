"use client"

import * as React from "react"
import { useState, useEffect } from "react"
import { DashboardShell } from "@/components/layout/dashboard-shell"
import { PageHeader } from "@/components/layout/page-header"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Mail, Loader2, Copy, Check, ChevronRight, ShieldCheck, ArrowUpRight } from "lucide-react"
import Link from "next/link"
import { useUser, useFirestore } from "@/firebase"
import { useActiveOrg } from "@/hooks/use-active-org"
import { resolveOrgPlanTier } from "@/lib/revenuecat-plans"
import { TableRouteSkeleton } from "@/components/layout/route-skeleton"
import { collection, addDoc, query, where, getDocs, serverTimestamp } from "firebase/firestore"
import { stripScripts, containsMaliciousScript } from "@/lib/security/sanitize"
import { toast } from "@/hooks/use-toast"
import { errorEmitter } from "@/firebase/error-emitter"
import { FirestorePermissionError } from "@/firebase/errors"
import { cn } from "@/lib/utils"
import { PublicSupportView } from "@/components/public/public-support-view"
import { notifySupportTicketEvent } from "@/app/actions/support"

interface SupportTicket {
  id: string
  subject: string
  category: string
  description: string
  ownerId: string
  userEmail?: string
  userDisplayName?: string
  submittedAt?: { seconds: number; toDate?: () => Date }
  status?: string
}

function getStatusBadge(status?: string) {
  const norm = (status || "Open").toLowerCase()
  if (norm === "resolved" || norm === "closed") {
    return {
      dot: "bg-emerald-500",
      pill: "bg-emerald-50 text-emerald-700 dark:text-emerald-300 border-emerald-200/60 dark:border-emerald-800",
      label: status || "Resolved",
    }
  }
  if (norm === "in progress") {
    return {
      dot: "bg-blue-500",
      pill: "bg-blue-50 text-blue-700 dark:text-blue-300 border-blue-200/60 dark:border-blue-800",
      label: "In Progress",
    }
  }
  return {
    dot: "bg-amber-500",
    pill: "bg-amber-50 text-amber-700 dark:text-amber-300 border-amber-200/60 dark:border-amber-800",
    label: status || "Open",
  }
}

export default function SupportPage() {
  const { user, loading: authLoading } = useUser()
  const { activeOrg } = useActiveOrg()
  const db = useFirestore()
  const isProTier = activeOrg ? resolveOrgPlanTier(activeOrg) === "pro" : false

  const [subject, setSubject] = useState("")
  const [category, setCategory] = useState("Email Service")
  const [message, setMessage] = useState("")
  const [isSubmitting, setIsSubmitting] = useState(false)

  const [tickets, setTickets] = useState<SupportTicket[]>([])
  const [isLoadingTickets, setIsLoadingTickets] = useState(true)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [expandedTicketId, setExpandedTicketId] = useState<string | null>(null)

  useEffect(() => {
    if (authLoading || !user) return

    const q = query(
      collection(db, "supportTickets"),
      where("ownerId", "==", user.uid)
    )

    const fetchTickets = async () => {
      try {
        const snap = await getDocs(q)
        const fetched: SupportTicket[] = snap.docs.map((doc) => ({
          id: doc.id,
          ...(doc.data() as Omit<SupportTicket, "id">),
        }))

        fetched.sort((a, b) => {
          const tA = a.submittedAt?.seconds || 0
          const tB = b.submittedAt?.seconds || 0
          return tB - tA
        })

        setTickets(fetched)
      } catch (error) {
        console.error("Error loading support tickets:", error)
      } finally {
        setIsLoadingTickets(false)
      }
    }

    fetchTickets()
  }, [user, authLoading, db])

  const handleCopyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(id)
      toast({ title: "Copied", description: "Ticket ID copied to clipboard." })
      setTimeout(() => setCopiedId(null), 2000)
    } catch {
      toast({
        variant: "destructive",
        title: "Copy failed",
        description: "Unable to access clipboard. Please copy the ticket ID manually.",
      })
    }
  }

  const handleSubmitTicket = async () => {
    if (!user) {
      toast({
        variant: "destructive",
        title: "Session required",
        description: "You must be signed in to submit a support ticket.",
      })
      return
    }

    if (!subject.trim() || !category.trim() || !message.trim()) {
      toast({
        variant: "destructive",
        title: "Missing information",
        description: "Please fill out all support ticket fields.",
      })
      return
    }

    if (containsMaliciousScript(subject) || containsMaliciousScript(message)) {
      toast({
        variant: "destructive",
        title: "Disallowed content",
        description: "Executable scripts and HTML tags are blocked in support requests.",
      })
      return
    }

    const cleanSubject = stripScripts(subject, { maxLength: 200 })
    const cleanMessage = stripScripts(message, { maxLength: 4000 })

    setIsSubmitting(true)
    try {
      const ticketsRef = collection(db, "supportTickets")
      const userEmail = user.email || ""
      const userDisplayName = user.displayName || user.email?.split("@")[0] || "User"
      const docRef = await addDoc(ticketsRef, {
        subject: cleanSubject,
        category: category.trim(),
        description: cleanMessage,
        ownerId: user.uid,
        userEmail,
        userDisplayName,
        submittedAt: serverTimestamp(),
        status: "Open",
      })

      const newTicket: SupportTicket = {
        id: docRef.id,
        subject: cleanSubject,
        category: category.trim(),
        description: cleanMessage,
        ownerId: user.uid,
        userEmail,
        userDisplayName,
        submittedAt: { seconds: Math.floor(Date.now() / 1000) },
        status: "Open",
      }

      setTickets((prev) => [newTicket, ...prev])

      try {
        const idToken = await user.getIdToken()
        await notifySupportTicketEvent(idToken, {
          ticketId: docRef.id,
          event: "created",
          subject: cleanSubject,
          category: category.trim(),
          orgId: activeOrg?.id,
          messagePreview: cleanMessage,
        })
      } catch {
        // Non-blocking email notification
      }

      toast({
        title: "Ticket created",
        description: isProTier
          ? "Your Pro Priority support request has been routed to our engineering queue."
          : "Your support request has been registered. Our team will review it shortly.",
      })

      setSubject("")
      setMessage("")
      setCategory("Email Service")
    } catch (error: any) {
      if (error?.code === "permission-denied") {
        const permissionError = new FirestorePermissionError({
          path: "supportTickets",
          operation: "create",
          requestResourceData: { subject, category, message },
        })
        errorEmitter.emit("permission-error", permissionError)
        return
      }

      toast({
        variant: "destructive",
        title: "Submission failed",
        description: error.message || "Failed to submit your support ticket.",
      })
    } finally {
      setIsSubmitting(false)
    }
  }

  // Render PublicSupportView during SSR and for unauthenticated visitors so search engines
  // receive the full support portal and FAQ markup instead of a loading spinner.
  if (!user) {
    return <PublicSupportView />
  }

  if (authLoading) {
    return (
      <div className="min-h-screen min-h-[100dvh] bg-background flex items-center justify-center p-4">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <DashboardShell>
      <div className="min-w-0 w-full space-y-6">
        <PageHeader
          title="Support"
          actions={
            <Button asChild variant="outline">
              <a href="mailto:hello@revlet.me">
                <Mail aria-hidden="true" />
                hello@revlet.me
              </a>
            </Button>
          }
        />

        {/* Free vs Pro Tier Support Banner */}
        <Card className="bg-card border-border shadow-none rounded-xl">
          <CardContent className="p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Badge
                  variant="outline"
                  className={
                    isProTier
                      ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20"
                      : "bg-muted text-muted-foreground border-border"
                  }
                >
                  {isProTier ? "Priority Support · Pro Plan" : "Standard Support · Standard Plan"}
                </Badge>
                <span className="text-xs font-mono text-muted-foreground">
                  {isProTier ? "SLA: < 4 business hours" : "Response: 24–48 business hours"}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {isProTier
                  ? "Your workspace has priority queue routing, migration engineering assistance, and deliverability escalation."
                  : "Free workspaces include self-service documentation and standard best-effort ticket support."}
              </p>
            </div>
            {!isProTier && (
              <Button asChild size="sm" variant="outline">
                <Link href="/services/email/billing">
                  Upgrade to Pro <ArrowUpRight className="w-3.5 h-3.5 ml-1" />
                </Link>
              </Button>
            )}
          </CardContent>
        </Card>

        {/* Ticket Submission Card */}
        <Card className="bg-card border-border shadow-none rounded-xl">
          <CardHeader className="border-b border-border px-6 py-5">
            <CardTitle className="font-semibold text-foreground flex items-center gap-2">
              {isProTier && <ShieldCheck className="w-4 h-4 text-emerald-500" />}
              Open a support ticket
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {isProTier
                ? "Priority queue enabled. Our engineering team responds within 4 business hours."
                : "Describe your issue in detail. Our team typically responds within 24–48 business hours."}
            </CardDescription>
          </CardHeader>
          <CardContent className="p-6 space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-2">
                <Label htmlFor="subject" className="text-xs font-medium text-foreground">
                  Ticket Subject
                </Label>
                <Input
                  id="subject"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="e.g. Google Workspace migration or SPF/DKIM verification"
                  className="h-control border-border focus-visible:ring-primary/20 bg-card rounded-lg"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="category" className="text-xs font-medium text-foreground">
                  Category
                </Label>
                <Select value={category} onValueChange={(v) => setCategory(v)}>
                  <SelectTrigger id="category" className="h-control font-normal border-border bg-card rounded-lg">
                    <SelectValue placeholder="Select a category" />
                  </SelectTrigger>
                  <SelectContent className="rounded-lg">
                    <SelectItem value="Email Service" className="text-xs">
                      Email Service
                    </SelectItem>
                    <SelectItem value="Data Migration" className="text-xs">
                      Data Migration
                    </SelectItem>
                    {isProTier && (
                      <>
                        <SelectItem value="Deliverability & Incident Escalation" className="text-xs">
                          Deliverability &amp; Incident Escalation (Pro)
                        </SelectItem>
                        <SelectItem value="Security & Compliance" className="text-xs">
                          Security &amp; Compliance (Pro)
                        </SelectItem>
                      </>
                    )}
                    <SelectItem value="Account & Team Access" className="text-xs">
                      Account &amp; Team Access
                    </SelectItem>
                    <SelectItem value="Bug Report" className="text-xs">
                      Bug Report
                    </SelectItem>
                    <SelectItem value="General Inquiry" className="text-xs">
                      General Inquiry
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="message" className="text-xs font-medium text-foreground">
                Detailed Description
              </Label>
              <Textarea
                id="message"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Include affected domain names, relevant record types, and steps to reproduce..."
                className="min-h-[140px] border-border focus-visible:ring-primary/20 bg-card rounded-lg p-3 resize-y"
              />
            </div>

            <div className="flex justify-end pt-4 border-t border-border">
              <Button
                onClick={handleSubmitTicket}
                loading={isSubmitting}
                className="h-control px-5 bg-primary hover:bg-primary/90 text-primary-foreground font-medium rounded-lg shadow-none flex items-center justify-center gap-2"
              >
                {isSubmitting ? "Submitting..." : "Submit Ticket"}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Tickets History Card */}
        <Card className="bg-card border-border shadow-none rounded-xl">
          <CardHeader className="border-b border-border px-6 py-4 flex flex-row items-center justify-between gap-4">
            <div className="space-y-0.5">
              <CardTitle className="font-semibold text-foreground">
                Support Tickets
              </CardTitle>
              <CardDescription className="text-muted-foreground">
                History and status of your submitted inquiries.
              </CardDescription>
            </div>
            <Badge
              variant="outline"
              className="text-xs font-normal tabular-nums text-muted-foreground bg-background border-border px-2 py-0.5 rounded"
            >
              {tickets.length} {tickets.length === 1 ? "ticket" : "tickets"}
            </Badge>
          </CardHeader>
          <CardContent className="p-0 min-h-[180px]">
            {isLoadingTickets ? (
              <div className="flex flex-col items-center justify-center py-16 gap-3">
                <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                <p className="text-xs text-muted-foreground">Loading support history...</p>
              </div>
            ) : tickets.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-16 text-center px-4">
                <p className="text-sm font-medium text-foreground">No Support Tickets Found</p>
              </div>
            ) : (
              <>
                {/* Desktop Table View */}
                <div className="hidden md:block">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-b border-border bg-background/50 hover:bg-background/50">
                        <TableHead className="text-xs font-medium py-3 pl-6 text-muted-foreground w-[160px]">
                          Ticket ID
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground">
                          Subject
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground w-[180px]">
                          Category
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground w-[130px]">
                          Date Opened
                        </TableHead>
                        <TableHead className="text-xs font-medium py-3 text-muted-foreground w-[140px]">
                          Status
                        </TableHead>
                        <TableHead className="w-[40px] pr-6" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {tickets.map((t) => {
                        const isExpanded = expandedTicketId === t.id
                        const statusConfig = getStatusBadge(t.status)
                        const formattedDate =
                          t.submittedAt?.toDate?.()?.toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          }) ||
                          (t.submittedAt?.seconds
                            ? new Date(t.submittedAt.seconds * 1000).toLocaleDateString(undefined, {
                                year: "numeric",
                                month: "short",
                                day: "numeric",
                              })
                            : "—")

                        return (
                          <React.Fragment key={t.id}>
                            <TableRow
                              role="button"
                              tabIndex={0}
                              aria-expanded={isExpanded}
                              className={cn(
                                "cursor-pointer transition-colors border-b border-border last:border-0 hover:bg-background/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                                isExpanded && "bg-background/60"
                              )}
                              onClick={() => setExpandedTicketId(isExpanded ? null : t.id)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault()
                                  setExpandedTicketId(isExpanded ? null : t.id)
                                }
                              }}
                            >
                              <TableCell className="py-3.5 pl-6 font-mono text-xs text-muted-foreground">
                                <div
                                  className="flex items-center gap-1.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <span>#{t.id.slice(0, 8)}</span>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label="Copy full ticket ID"
                                    className="h-6 w-6 text-muted-foreground hover:text-foreground transition-colors"
                                    onClick={() => handleCopyId(t.id)}
                                    title="Copy full ticket ID"
                                  >
                                    {copiedId === t.id ? (
                                      <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                                    ) : (
                                      <Copy className="w-3 h-3" />
                                    )}
                                  </Button>
                                </div>
                              </TableCell>
                              <TableCell className="text-xs font-medium text-foreground max-w-[280px]">
                                <span className="truncate block">{t.subject}</span>
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground">
                                {t.category}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground tabular-nums">
                                {formattedDate}
                              </TableCell>
                              <TableCell>
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium border",
                                    statusConfig.pill
                                  )}
                                >
                                  <span
                                    className={cn("w-1.5 h-1.5 rounded-full", statusConfig.dot)}
                                  />
                                  {statusConfig.label}
                                </span>
                              </TableCell>
                              <TableCell className="pr-6 text-right">
                                <ChevronRight
                                  className={cn(
                                    "w-4 h-4 text-muted-foreground transition-transform duration-150 inline-block",
                                    isExpanded && "rotate-90 text-foreground"
                                  )}
                                />
                              </TableCell>
                            </TableRow>
                            {isExpanded && (
                              <TableRow className="border-b border-border bg-background/40 hover:bg-background/40">
                                <TableCell colSpan={6} className="px-6 py-4">
                                  <div className="p-4 bg-card border border-border rounded-lg space-y-1.5">
                                    <p className="text-xs font-medium text-muted-foreground">
                                      Ticket description
                                    </p>
                                    <p className="whitespace-pre-wrap text-xs text-foreground leading-relaxed">
                                      {t.description}
                                    </p>
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </React.Fragment>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>

                {/* Mobile Card List View */}
                <div className="block md:hidden divide-y divide-border">
                  {tickets.map((t) => {
                    const isExpanded = expandedTicketId === t.id
                    const statusConfig = getStatusBadge(t.status)
                    const formattedDate =
                      t.submittedAt?.toDate?.()?.toLocaleDateString(undefined, {
                        year: "numeric",
                        month: "short",
                        day: "numeric",
                      }) ||
                      (t.submittedAt?.seconds
                        ? new Date(t.submittedAt.seconds * 1000).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "—")

                    return (
                      <div
                        key={t.id}
                        role="button"
                        tabIndex={0}
                        aria-expanded={isExpanded}
                        className={cn(
                          "p-4 transition-colors cursor-pointer space-y-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                          isExpanded ? "bg-background/60" : "hover:bg-background/40"
                        )}
                        onClick={() => setExpandedTicketId(isExpanded ? null : t.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault()
                            setExpandedTicketId(isExpanded ? null : t.id)
                          }
                        }}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <h4 className="text-sm font-medium text-foreground leading-snug">
                            {t.subject}
                          </h4>
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium border shrink-0",
                              statusConfig.pill
                            )}
                          >
                            <span
                              className={cn("w-1.5 h-1.5 rounded-full", statusConfig.dot)}
                            />
                            {statusConfig.label}
                          </span>
                        </div>

                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>{t.category}</span>
                          <span className="tabular-nums">{formattedDate}</span>
                        </div>

                        <div className="flex items-center justify-between pt-2 border-t border-border text-xs">
                          <div
                            className="flex items-center gap-1 font-mono text-muted-foreground"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <span>#{t.id.slice(0, 8)}</span>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label="Copy full ticket ID"
                              className="h-6 w-6 text-muted-foreground hover:text-foreground"
                              onClick={() => handleCopyId(t.id)}
                            >
                              {copiedId === t.id ? (
                                <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </Button>
                          </div>
                          <span className="text-muted-foreground flex items-center gap-1">
                            {isExpanded ? "Hide details" : "View details"}
                            <ChevronRight
                              className={cn(
                                "w-3.5 h-3.5 text-muted-foreground transition-transform duration-150",
                                isExpanded && "rotate-90 text-foreground"
                              )}
                            />
                          </span>
                        </div>

                        {isExpanded && (
                          <div className="p-3 bg-card border border-border rounded-lg space-y-1 mt-2">
                            <p className="text-xs font-medium text-muted-foreground">
                              Ticket description
                            </p>
                            <p className="whitespace-pre-wrap text-xs text-foreground leading-relaxed">
                              {t.description}
                            </p>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </DashboardShell>
  )
}
